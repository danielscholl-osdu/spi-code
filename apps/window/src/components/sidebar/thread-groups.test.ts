// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { JobNamed } from "@spi-code/contracts";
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
  [
    "a request it opened for review, before a sweep",
    row({ ...opened, request: { ...opened.request, draft: false } }),
    {},
    "PR #301 · Open",
  ],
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
  expect(threadState(thread, reads)?.words).toBe(words);
});

const wait: JobNamed = {
  kind: "wait",
  argv: [],
  wait: { forge: "github", repository: "Azure/osdu-spi-storage", number: 301, head: "a" },
};
const command: JobNamed = { kind: "command", argv: ["test", "storage"] };
const runs = { status: "Waiting on a job", jobRunning: true } as const;

it.each<[string, ThreadSummary, ThreadReads, ReturnType<typeof threadState>]>([
  [
    "a command, then the failed check",
    row(opened, runs),
    { jobs: [wait, command], failed: 1 },
    {
      words: "Running spi test storage",
      tone: "work",
      failed: "1 failed",
      title: "Running spi test storage · PR #301: 1 check failed",
    },
  ],
  ["a wait", row(opened, runs), { jobs: [wait] }, { words: "Waiting on checks", tone: "work" }],
  ["work it cannot name", row({}, runs), {}, { words: "A job is running", tone: "work" }],
  [
    "a failed check once nothing runs, over its changes",
    row(joined),
    { files: 2, failed: 2, request: "open" },
    { words: "PR #301 · 2 checks failed", tone: "error" },
  ],
  [
    "no failure of a request that finished",
    row(opened),
    { failed: 1, request: "finished" },
    { words: "PR #301 · Finished" },
  ],
  [
    "an approval, over what runs",
    row(opened, { status: "Waiting on you", jobRunning: true }),
    { jobs: [command], failed: 1 },
    { words: "Needs approval" },
  ],
])("leads with %s", (_, thread, reads, state) => {
  expect(threadState(thread, reads)).toEqual(state);
});

it("names the scope only where the group does not", () => {
  const waiting = { status: "Waiting on you" } as const;
  expect(threadSub(row({}, waiting), "service/storage")?.words).toBe("Needs approval");
  expect(threadSub(row({ scope: "program" }), "today")).toBeUndefined();
  expect(threadSub(row({ scope: "template" }, waiting), "today")?.words).toBe(
    "Template · Needs approval",
  );
  expect(threadSub(row({ scope: "template" }, runs), "today", { jobs: [command] })).toMatchObject({
    words: "Running spi test storage",
    title: "Running spi test storage · Template",
  });
});
