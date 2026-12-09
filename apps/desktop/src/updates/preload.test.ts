// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import type { UpdateSnapshot } from "./state.js";

interface Bridge {
  checkForUpdates(...args: unknown[]): Promise<boolean>;
  openThirdPartyNotices(...args: unknown[]): Promise<boolean>;
  restartToUpdate(...args: unknown[]): Promise<unknown>;
  onUpdateState(listener: (state: UpdateSnapshot) => void): () => void;
}

function preload() {
  const handlers = new Map<string, (event: unknown, input: unknown) => void>();
  const exposeInMainWorld = vi.fn<(name: string, bridge: Bridge) => void>();
  const invoke = vi.fn(async (): Promise<boolean> => true);
  runInNewContext(readFileSync(new URL("../preload.cjs", import.meta.url), "utf8"), {
    require: () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: {
        invoke,
        on: (channel: string, handler: (event: unknown, input: unknown) => void) =>
          handlers.set(channel, handler),
      },
    }),
    process: { argv: [] },
  });
  const bridge = exposeInMainWorld.mock.calls[0]?.[1];
  if (!bridge) throw new Error("Missing update bridge");
  return { bridge, invoke, send: (input: unknown) => handlers.get("updates:state")?.({}, input) };
}

const build = { version: "1.0.0", commit: "123abcd", dev: false };
const ready = { ...build, status: "downloaded", updateVersion: "1.1.0" };

it("delivers every valid update state and replays the latest to a late subscriber", () => {
  const { bridge, send } = preload();
  const listener = vi.fn();
  const unsubscribe = bridge.onUpdateState(listener);
  const states = [
    { ...build, status: "idle" },
    { ...build, status: "checking" },
    { ...build, status: "up-to-date", checkedAt: "2026-12-07T15:19:02.000Z" },
    { ...build, status: "available", updateVersion: "1.1.0" },
    { ...build, status: "downloading", updateVersion: "1.1.0", percent: 50 },
    { ...build, status: "error", reason: "download checksum mismatch" },
    { ...build, status: "error", reason: "macOS update staging timed out", updateVersion: "1.1.0" },
    { ...build, status: "disabled", reason: "smoke", version: "0.0.0", dev: true },
    ready,
  ];
  for (const state of states) send(state);
  expect(listener.mock.calls).toEqual(states.map((state) => [state]));
  unsubscribe();
  const late = vi.fn();
  bridge.onUpdateState(late);
  expect(late).toHaveBeenCalledExactlyOnceWith(ready);
  send({ ...build, status: "idle" });
  expect(listener).toHaveBeenCalledTimes(states.length);
});

it("drops malformed update shapes and extra fields before exposing them", () => {
  const { bridge, send } = preload();
  const listener = vi.fn();
  bridge.onUpdateState(listener);
  for (const input of [
    null,
    [],
    { ...ready, status: "installable" },
    { ...ready, status: "constructor" },
    { ...ready, commit: "../git" },
    { ...ready, dev: "false" },
    { ...ready, updateVersion: "1.1.0-beta.1" },
    { ...ready, path: "/tmp/installer" },
    { ...ready, status: "downloading", percent: NaN },
    { ...ready, status: "downloading", percent: 101 },
    { ...build, status: "up-to-date", checkedAt: "2026-02-30T00:00:00.000Z" },
    { ...build, status: "disabled", reason: "other" },
    { ...build, status: "error", reason: {} },
    { ...build, status: "error", reason: "failed", updateVersion: "../1.1.0" },
    { ...build, status: "error", reason: "failed", updateVersion: 1 },
  ])
    send(input);
  expect(listener).not.toHaveBeenCalled();
  send(ready);
  expect(listener).toHaveBeenCalledExactlyOnceWith(ready);
});

it("invokes fixed update channels and preserves the restart body for validation in main", async () => {
  const { bridge, invoke } = preload();
  await bridge.checkForUpdates("https://example.com", { channel: "prerelease" });
  await bridge.openThirdPartyNotices("/tmp/other.md");
  const restart = { confirmed: true, version: "1.1.0" };
  await bridge.restartToUpdate(restart);
  expect(invoke.mock.calls).toEqual([
    ["updates:check"],
    ["updates:notices"],
    ["updates:restart", restart],
  ]);
});
