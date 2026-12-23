// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import type { ThreadSummary } from "../../threads/store.js";
import { type ThreadReads, threadState, threadSub } from "./thread-groups.js";

const request = {
  forge: "github",
  repository: "Azure/osdu-spi-storage",
  requestNumber: 301,
  url: "https://github.com/Azure/osdu-spi-storage/pull/301",
} as const;
const branch = { branch: "spi/t1", baseRef: "refs/remotes/origin/main", worktree: "/w" };
const row = (thread: object = {}, more: Partial<ThreadSummary> = {}) =>
  ({ id: "t1", status: "Open", ...more, thread: { scope: "storage", ...thread } }) as ThreadSummary;
const opened = { landsIn: { target: "fork-main", ...branch }, request };
const joined = { landsIn: { target: "request", ...branch, ...request }, request };

it.each<[string, ThreadSummary, ThreadReads, string | undefined]>([
  ["one that only asks", row(), {}, undefined],
  [
    "an approval, over everything else",
    row(opened, { status: "Waiting on you" }),
    {},
    "Needs approval",
  ],
  ["running agents", row({}, { agents: 1 }), {}, "1 agent"],
  ["code that was not copied", row({}, { codeNotCopied: true }), { files: 0 }, "Sweep only"],
  ["changes not pushed", row({ landsIn: opened.landsIn }), { files: 2 }, "2 files changed"],
  ["a request it opened, before a sweep", row(opened), { files: 2 }, "PR #301 · Draft"],
  ["a request it opened, as the sweep has it", row(opened), { request: "open" }, "PR #301 · Open"],
  ["a request that closed", row(opened), { request: "finished" }, "PR #301 · Finished"],
  ["a request it was started from", row(joined), {}, "PR #301 · Open"],
  ["its own changes to that request", row(joined), { files: 1 }, "1 file changed"],
  [
    "those changes once pushed",
    row({ ...joined, pushedHead: "a".repeat(40) }),
    { files: 1 },
    "PR #301 · Open",
  ],
])("says %s", (_, thread, reads, words) => {
  expect(threadState(thread, reads)).toBe(words);
});

it("names the scope only where the group does not", () => {
  const waiting = { status: "Waiting on you" } as const;
  expect(threadSub(row({}, waiting), "service/storage")).toBe("Needs approval");
  expect(threadSub(row({ scope: "program" }), "today")).toBe("");
  expect(threadSub(row({ scope: "template" }, waiting), "today")).toBe("Template · Needs approval");
});
