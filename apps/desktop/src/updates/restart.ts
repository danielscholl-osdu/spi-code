// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import semver from "semver";
import type { DownloadedUpdate } from "./controller.js";
import type { RestartUpdateRequest, RestartUpdateResult } from "./state.js";

function restartRequest(input: unknown): RestartUpdateRequest | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input) || !("confirmed" in input))
    return undefined;
  const keys = Object.keys(input);
  if (!keys.includes("confirmed")) return undefined;
  if (input.confirmed === false && keys.length === 1) return { confirmed: false };
  if (
    input.confirmed === true &&
    keys.length === 2 &&
    keys.includes("version") &&
    "version" in input &&
    typeof input.version === "string" &&
    semver.valid(input.version) === input.version &&
    !semver.prerelease(input.version)
  )
    return { confirmed: true, version: input.version };
}

export function createRestartHandler({
  contents,
  prepare,
  countTurns,
  isQuitting,
  restart,
  warn = console.warn,
}: {
  contents: Pick<Electron.WebContents, "mainFrame">;
  prepare(version?: string): DownloadedUpdate | undefined;
  countTurns(): Promise<number | undefined> | undefined;
  isQuitting(): boolean;
  restart(update: DownloadedUpdate): boolean | Promise<boolean>;
  warn?(message: string): void;
}) {
  const refused = { status: "refused" } as const;
  const restarting = { status: "restarting" } as const;
  let restartingVersion: string | undefined;
  let pending: Promise<RestartUpdateResult> | undefined;
  return async (
    event: Pick<Electron.IpcMainInvokeEvent, "sender" | "senderFrame">,
    ...args: unknown[]
  ): Promise<RestartUpdateResult> => {
    const frame = event.senderFrame;
    const request = args.length === 1 ? restartRequest(args[0]) : undefined;
    if (event.sender !== contents || !frame || frame !== contents.mainFrame || !request) {
      warn("Updates: refused invalid restart request");
      return refused;
    }
    const expected = request.confirmed ? request.version : undefined;
    if (restartingVersion)
      return !expected || expected === restartingVersion ? (pending ?? restarting) : refused;
    if (isQuitting()) return refused;
    let update = prepare(expected);
    if (!update) return refused;
    if (!request.confirmed) {
      const version = update.version;
      let count: number | undefined;
      try {
        count = await countTurns();
      } catch {
        // A broken host connection is an unknown count.
      }
      if (frame !== contents.mainFrame) return refused;
      if (restartingVersion)
        return restartingVersion === version ? (pending ?? restarting) : refused;
      if (isQuitting()) return refused;
      update = prepare(version);
      if (!update) return refused;
      if (count !== 0) return { status: "needs-confirmation", version, count: count ?? null };
    }
    const accepted = restart(update);
    if (!accepted) return refused;
    restartingVersion = update.version;
    if (typeof accepted !== "boolean") {
      pending = accepted.then((confirmed) => (confirmed ? restarting : refused));
      let confirmed = false;
      try {
        const result = await pending;
        confirmed = result === restarting;
        return result;
      } finally {
        if (!confirmed) restartingVersion = undefined;
        pending = undefined;
      }
    }
    return restarting;
  };
}
