// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type CheckRow, checkCounts, type JobSummary } from "@spi-code/contracts";
import { expect, it } from "vitest";
import type { JobLog } from "../../threads/jobs-store.js";
import { checkGroups, hasLog, logBlocks, logStanding, readWords } from "./job-tab.js";

const row = (name: string, group: CheckRow["group"]): CheckRow => ({ name, group, link: null });

it("groups every kept check once, failed first, with no empty group", () => {
  const rows = [
    row("Deploy", "skipped"),
    row("CodeQL", "passed"),
    row("Lint", "failed"),
    row("Build", "running"),
    row("Lint", "failed"),
  ];
  const groups = checkGroups(rows);
  expect(groups.map(({ label, rows }) => [label, rows.length])).toEqual([
    ["Failed", 2],
    ["Running", 1],
    ["Passed", 1],
    ["Skipped", 1],
  ]);
  const { failed, running, done } = checkCounts(rows);
  expect(groups.reduce((sum, { rows }) => sum + rows.length, 0)).toBe(failed + running + done);
  expect(checkGroups([row("CodeQL", "passed")]).map(({ group }) => group)).toEqual(["passed"]);
  expect(checkGroups([])).toEqual([]);
});

it("never says a read with an unfinished source is done or has no checks", () => {
  const read = (rows: CheckRow[], settled: boolean) =>
    readWords({ state: "read", at: 0, head: "a".repeat(40), rows, settled });
  const passed = row("CodeQL", "passed");
  expect(read([], true)).toBe("No checks");
  expect(read([], false)).toBe("Running");
  expect(read([passed], true)).toBe("1 done");
  expect(read([passed], false)).toBe("1 done · running");
  expect(read([passed, row("Build", "running")], false)).toBe("1 running · 1 done");
});

const base = { threadId: "t1", jobId: "j1", argv: ["test", "legal"], startedAt: 0, elapsedMs: 1 };
const running: JobSummary = { ...base, state: "running" };
const ended: JobSummary = {
  ...base,
  state: "ended",
  endedAt: 1,
  outcome: "succeeded",
  exitCode: 0,
};
const log = (over: Partial<JobLog> = {}): JobLog => ({
  text: "",
  nextOffset: 0,
  eof: true,
  reading: false,
  ...over,
});
const final = (text = "") => log({ text, final: true });

it.each<[string, JobSummary, (JobLog | undefined)[], string]>([
  ["read to its end after the job ended", ended, [final("done"), final()], "complete"],
  ["no text, which a missing file also reads as", ended, [final(), final()], "nothing_kept"],
  [
    "a log file that is gone",
    ended,
    [final("part"), log({ gone: true, final: true })],
    "not_available",
  ],
  [
    "one stream unavailable while it runs",
    running,
    [log({ text: "a" }), log({ gone: true })],
    "not_available",
  ],
  ["an end read while the job still ran", ended, [log({ text: "a" }), final()], "reading"],
  ["one stream not read yet", ended, [final("done"), undefined], "reading"],
  ["a page that failed", ended, [final("done"), log({ reason: "Gone." })], "not_read"],
  ["caught up while the job runs", running, [log(), log()], "following"],
  ["more pages to read while it runs", running, [log({ eof: false }), log()], "reading"],
  ["a command waiting its turn", { ...base, state: "queued" }, [], "queued"],
  [
    "a process that never ran",
    { ...ended, outcome: "failed", exitCode: null, ending: "could_not_start" },
    [],
    "never_ran",
  ],
])("says how much of the log it holds: %s", (_, job, streams, standing) => {
  expect(logStanding(job, streams)).toBe(standing);
  expect(hasLog(job)).toBe(!["queued", "never_ran"].includes(standing));
});

it("keeps every line and its number across blocks, and marks the warnings", () => {
  const lines = Array.from({ length: 450 }, (_, at) => (at === 210 ? "[WARNING] slow" : `l${at}`));
  const blocks = logBlocks(`${lines.join("\n")}\n`);
  expect(blocks.map(({ from }) => from)).toEqual([0, 200, 400]);
  expect(blocks.flatMap(({ parts }) => parts.map(({ text }) => text)).join("")).toBe(
    `${lines.join("\n")}\n`,
  );
  expect(blocks.flatMap(({ parts }) => parts.filter(({ warning }) => warning))).toEqual([
    { warning: true, text: "[WARNING] slow\n" },
  ]);
});
