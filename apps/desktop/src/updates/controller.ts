// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT
//
// Copyright (c) 2026 T3 Tools Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import { accessSync, constants, lstatSync } from "node:fs";
import type { UpdateState } from "./state.js";

export const FIRST_CHECK_MS = 60_000;
export const CHECK_INTERVAL_MS = 4 * 60 * 60_000;
export const CHECK_TIMEOUT_MS = 60_000;
export const DOWNLOAD_TIMEOUT_MS = 120_000;

export class UpdateFailure extends Error {
  constructor(
    reason: string,
    readonly keepDownloaded = true,
    readonly detail?: string,
  ) {
    super(reason);
  }
}

export interface UpdateAttempt {
  signal: AbortSignal;
  latest(version: string): void;
  available(version: string): void;
  transfer(receivedBytes?: boolean): void;
  progress(percent: number): void;
}

export type DownloadedUpdate = { version: string; path: string; sha512: string };
export type UpdateResult = { kind: "current" } | ({ kind: "downloaded" } & DownloadedUpdate);

export interface UpdateDriver {
  check(attempt: UpdateAttempt): Promise<UpdateResult>;
}

export function requireUpdateFile(path: string): void {
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.size === 0) throw new Error();
    accessSync(path, constants.R_OK);
  } catch {
    throw new UpdateFailure("downloaded update file is unavailable");
  }
}

type Schedule = (ms: number, callback: () => void) => () => void;
const scheduleTimer: Schedule = (ms, callback) => {
  const timer = setTimeout(callback, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

export function createUpdateController({
  initial,
  driver,
  send,
  warn = console.warn,
  now = () => new Date(),
  schedule = scheduleTimer,
}: {
  initial: UpdateState;
  driver?: UpdateDriver;
  send(state: UpdateState): void;
  warn?(message: string): void;
  now?(): Date;
  schedule?: Schedule;
}) {
  let state = initial;
  let downloaded: DownloadedUpdate | undefined;
  let stopped = false;
  let active: Promise<void> | undefined;
  let stopAttempt: (() => void) | undefined;
  let stopSchedule: (() => void) | undefined;

  const publish = (next: UpdateState) => {
    if (stopped) return;
    state = next;
    send(next);
  };

  async function run(driver: UpdateDriver) {
    const previous = state;
    const abort = new AbortController();
    let version: string | undefined;
    let cancelDeadline: (() => void) | undefined;
    const fail = (reason: string, keepDownloaded = true, detail?: string) => {
      if (stopped) return;
      warn(detail ? `Updates: ${reason} (${detail})` : `Updates: ${reason}`);
      if (keepDownloaded && version === undefined && state.status === "downloaded") return;
      publish({ status: "error", reason });
    };
    const deadline = (ms: number, reason: string) => {
      cancelDeadline?.();
      cancelDeadline = schedule(ms, () => {
        abort.abort();
        fail(reason);
      });
    };
    const downloadDeadline = () => deadline(DOWNLOAD_TIMEOUT_MS, "download did not progress");
    stopAttempt = () => {
      cancelDeadline?.();
      abort.abort();
    };
    if (previous.status !== "downloaded") publish({ status: "checking" });
    deadline(CHECK_TIMEOUT_MS, "check did not answer");
    try {
      const result = await driver.check({
        signal: abort.signal,
        latest(latestVersion) {
          if (abort.signal.aborted || !downloaded || latestVersion === downloaded.version) return;
          downloaded = undefined;
          publish({ status: "checking" });
        },
        available(updateVersion) {
          if (abort.signal.aborted) return;
          version = updateVersion;
          if (previous.status !== "downloaded" || previous.updateVersion !== version)
            publish({ status: "available", updateVersion });
          downloadDeadline();
        },
        transfer(receivedBytes) {
          if (version === undefined || abort.signal.aborted) return;
          if (state.status !== "downloading")
            publish({ status: "downloading", updateVersion: version, percent: 0 });
          if (receivedBytes) downloadDeadline();
        },
        progress(percent) {
          if (state.status !== "downloading" || abort.signal.aborted) return;
          if (Number.isFinite(percent) && percent > state.percent) {
            publish({ ...state, percent: Math.min(100, percent) });
          }
        },
      });
      if (abort.signal.aborted) return;
      if (result.kind === "current") {
        downloaded = undefined;
        publish({ status: "up-to-date", checkedAt: now().toISOString() });
      } else {
        const { version, path, sha512 } = result;
        downloaded = { version, path, sha512 };
        if (state.status !== "downloaded" || state.updateVersion !== result.version) {
          publish({ status: "downloaded", updateVersion: result.version });
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        if (error instanceof UpdateFailure) fail(error.message, error.keepDownloaded, error.detail);
        else fail("update check failed");
      }
    } finally {
      cancelDeadline?.();
      stopAttempt = undefined;
    }
  }

  function check(): Promise<void> {
    if (stopped || !driver) return Promise.resolve();
    active ??= Promise.resolve()
      .then(() => {
        if (!stopped) return run(driver);
      })
      .finally(() => {
        active = undefined;
      });
    return active;
  }

  function ready() {
    if (!driver || stopped || stopSchedule) return;
    const tick = () => {
      stopSchedule = schedule(CHECK_INTERVAL_MS, tick);
      void check();
    };
    stopSchedule = schedule(FIRST_CHECK_MS, tick);
  }

  return {
    state: () => state,
    prepareInstall(version?: string) {
      if (
        stopped ||
        active ||
        state.status !== "downloaded" ||
        !downloaded ||
        downloaded.version !== state.updateVersion ||
        (version !== undefined && version !== downloaded.version)
      )
        return undefined;
      try {
        requireUpdateFile(downloaded.path);
        return downloaded;
      } catch (error) {
        const reason = (error as UpdateFailure).message;
        warn(`Updates: ${reason}`);
        publish({ status: "error", reason });
        return undefined;
      }
    },
    check,
    ready,
    stop() {
      if (stopped) return;
      stopped = true;
      stopSchedule?.();
      stopAttempt?.();
    },
  };
}
