// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Message, PROTOCOL_VERSION } from "@spi-code/contracts";
import { expect, it } from "vitest";
import { hostMessage } from "../../test-utils/harness.js";
import { createChangesStore } from "./changes-store.js";

const HEAD = "b".repeat(40);

function host() {
  const posted: Message[] = [];
  const store = createChangesStore((message) => posted.push(message));
  const reply = (type: string, payload: unknown, kind = "response", id = posted.at(-1)?.id) =>
    store.getState().receive(hostMessage({ version: PROTOCOL_VERSION, id, kind, type, payload }));
  return { store, posted, reply };
}

it("reads the changes again when the host restarts", () => {
  const { store, posted, reply } = host();
  store.getState().refresh("t1");
  reply("thread.changes.result", {
    threadId: "t1",
    changes: { state: "read", head: HEAD, ahead: 0, uncommitted: true, files: [] },
  });
  reply("host.hello", { pid: 2 }, "event");
  expect(posted.map(({ type }) => type)).toEqual(["thread.changes", "thread.changes"]);
});

it("reads nothing more once the host has gone away, and says so", () => {
  const { store, posted, reply } = host();
  store.getState().refresh("t1");
  const asked = posted.length;
  const gone = { code: "host_unavailable", message: "The host stopped." };
  reply("error", gone);
  reply("error", gone);
  expect(posted).toHaveLength(asked);
  expect(store.getState().changes.t1).toEqual({ state: "not read", reason: "The host stopped." });
});

it("says why the worktree was not read when the host answers with an error", () => {
  const { store, reply } = host();
  store.getState().refresh("t1");
  reply("error", { code: "thread_failed", message: "Git is unavailable." });
  expect(store.getState().changes.t1).toEqual({
    state: "not read",
    reason: "Git is unavailable.",
  });
});

it("keeps the newest Refresh and drops an older status or diff reply that arrives after it", () => {
  const { store, posted, reply } = host();
  const read = (uncommitted: boolean) => ({
    threadId: "t1",
    changes: { state: "read", head: HEAD, ahead: 0, uncommitted, files: [] },
  });
  store.getState().readDiff("t1", "a.txt");
  const oldDiff = posted.at(-1)?.id;
  store.getState().refresh("t1");
  const older = posted.at(-1)?.id;
  store.getState().refresh("t1");
  const newer = posted.at(-1)?.id;
  reply("thread.changes.result", read(true), "response", newer);
  reply("thread.changes.result", read(false), "response", older);
  expect(store.getState().changes.t1).toMatchObject({ uncommitted: true });
  const patch = { state: "read", patch: "+old\n", truncated: false };
  reply("thread.diff.result", { threadId: "t1", path: "a.txt", diff: patch }, "response", oldDiff);
  expect(store.getState().diffs).toEqual({});
});
