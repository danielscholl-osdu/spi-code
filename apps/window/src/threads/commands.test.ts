// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type JobSummary, partsText } from "@spi-code/contracts";
import { describe, expect, it } from "vitest";
import {
  type CommandState,
  capped,
  commandState,
  countParts,
  cutLines,
  endParts,
  firstLine,
  foldParts,
  footParts,
  groupParts,
  lineParts,
  oneLineJson,
  recoveredOf,
  turnTone,
} from "./commands.js";
import { type CommandRow, type TimelineRow, type TurnRow, timelineRows } from "./rows.js";
import type { JobEntry, TimelineEntry } from "./types.js";

const threadId = "t1";
const base = { threadId, argv: [] as string[], startedAt: 1_000, elapsedMs: 1 };
type Ended = Extract<JobSummary, { state: "ended" }>;
const ended = (jobId: string, more: Partial<Ended> = {}): Ended => ({
  ...base,
  jobId,
  state: "ended",
  endedAt: 2_000,
  outcome: "succeeded",
  exitCode: 0,
  ending: "exited",
  ...more,
});
const failed = (jobId: string, exitCode = 1) =>
  ended(jobId, { outcome: "failed", exitCode, ending: "exited" });
const running = (jobId: string): JobSummary => ({ ...base, jobId, state: "running" });
const queued = (jobId: string): JobSummary => ({ ...base, jobId, state: "queued" });

describe("a command's state and words", () => {
  const cases: [string, JobSummary, CommandState, string][] = [
    ["exit 0", ended("a"), "ok", ""],
    ["exit N", failed("a", 2), "failed", "exit 2"],
    [
      "could not start",
      ended("a", { ending: "could_not_start", outcome: "failed", exitCode: null }),
      "notStarted",
      "Could not start",
    ],
    [
      "interrupted",
      ended("a", {
        ending: "interrupted",
        outcome: "failed",
        exitCode: null,
        reason: "The command was ended by SIGKILL.",
      }),
      "interrupted",
      "Interrupted · SIGKILL",
    ],
    [
      "stopped",
      ended("a", { ending: "stopped", outcome: "cancelled", exitCode: null }),
      "stopped",
      "Stopped",
    ],
    [
      "cancelled before it ran",
      ended("a", { ending: "cancelled", outcome: "cancelled", exitCode: null }),
      "cancelled",
      "Cancelled · never ran",
    ],
    [
      "cut off at quit",
      ended("a", { ending: "quit", outcome: "cancelled", exitCode: null }),
      "cutOff",
      "Cut off at quit · effects unknown",
    ],
    ["running", running("a"), "running", "Running"],
    ["queued", queued("a"), "queued", "Queued"],
  ];
  it.each(cases)("%s", (_, job, state, words) => {
    expect(commandState(job)).toBe(state);
    expect(partsText(endParts(state, job))).toBe(words);
  });

  it("says Stopping and Cancelling after a Stop, and State unknown while the host is away", () => {
    expect(commandState(running("a"), { stopping: true })).toBe("stopping");
    expect(commandState(queued("a"), { stopping: true })).toBe("cancelling");
    expect(commandState(running("a"), { lost: true })).toBe("unknown");
    expect(commandState(ended("a"), { lost: true })).toBe("ok");
    expect(partsText(endParts("unknown"))).toBe("State unknown · reconnecting");
    expect(commandState(undefined)).toBe("unread");
  });

  it("succeeds only on exit 0, whatever an old record's outcome says", () => {
    expect(commandState(ended("a", { ending: undefined, outcome: "failed", exitCode: 1 }))).toBe(
      "failed",
    );
    expect(commandState(ended("a", { ending: undefined, outcome: "cancelled" }))).toBe("stopped");
    expect(commandState(ended("a", { ending: undefined }))).toBe("ok");
  });

  it("cuts a long or multi-line command to one line, a multi-line one always with …", () => {
    expect(firstLine("kubectl get pods -A \\\n  -o wide")).toBe("kubectl get pods -A \\…");
    expect(firstLine("gh pr view 1")).toBe("gh pr view 1");
  });

  it("writes the job line of a command that outlasted its turn with its times", () => {
    const clock = (at: number) => `t${at}`;
    const now = 33_000;
    expect(partsText(lineParts("running", running("a"), { now, clock }))).toBe(
      "Running · t1000 · 32s",
    );
    const done = ended("a", { endedAt: 61_000 });
    expect(partsText(lineParts("ok", done, { now, clock }))).toBe("t1000 · 1m 00s · exit 0");
    expect(partsText(lineParts("ok", done, { now, clock, gone: true }))).toBe(
      "t1000 · 1m 00s · exit 0 · Output not kept",
    );
    expect(partsText(lineParts("unknown", running("a"), { now, clock }))).toBe(
      "State unknown · reconnecting",
    );
    expect(partsText(footParts("running", running("a"), { now: 10_000, clock }))).toBe(
      "t1000 · running 9s",
    );
    expect(partsText(footParts("failed", failed("a"), { now, clock }))).toBe("t1000 · 1s · exit 1");
    expect(footParts("cancelled", ended("a", { ending: "cancelled" }), { now, clock })).toEqual([]);
  });
});

describe("counts", () => {
  const each = (state: CommandState, recovered = false) => ({ state, recovered });

  it("counts failed, stopped, cancelled and cut off, then what still runs, in that order", () => {
    const all = [
      each("failed"),
      each("notStarted"),
      each("interrupted"),
      each("stopped"),
      each("cancelled"),
      each("cutOff"),
      each("ok"),
    ];
    expect(partsText(foldParts(all))).toBe(
      "7 commands · 3 failed · 1 stopped · 1 cancelled · 1 cut off",
    );
    expect(countParts(all).map(({ tone }) => tone)).toEqual([
      "error",
      undefined,
      undefined,
      "warning",
    ]);
    expect(
      partsText(
        countParts([each("stopping"), each("cancelling"), each("running"), each("queued")]),
      ),
    ).toBe("1 stopping · 1 cancelling · 1 running · 1 queued");
  });

  it("puts State unknown · reconnecting in place of the live counts while the host is away", () => {
    expect(partsText(groupParts([each("ok"), each("unknown"), each("unknown")]))).toBe(
      "3 commands · State unknown · reconnecting",
    );
  });

  it("says Ran only when every command started", () => {
    expect(partsText(groupParts([each("ok"), each("ok"), each("failed")]))).toBe(
      "Ran 3 commands · 1 failed",
    );
    expect(partsText(groupParts([each("ok"), each("cancelled")]))).toBe("2 commands · 1 cancelled");
    expect(partsText(groupParts([each("ok"), each("notStarted")]))).toBe("2 commands · 1 failed");
    expect(partsText(groupParts([each("ok"), each("running"), each("queued")]))).toBe(
      "3 commands · 1 running · 1 queued",
    );
    expect(partsText(groupParts([each("ok"), each("stopping")]))).toBe(
      "Ran 2 commands · 1 stopping",
    );
  });

  it("adds no count for a recovered failure, and gives the turn's line its tone", () => {
    expect(partsText(foldParts([each("failed", true), each("ok")]))).toBe("2 commands");
    expect(turnTone([each("failed", true), each("ok")])).toBeUndefined();
    expect(turnTone([each("cutOff"), each("ok")])).toBe("warning");
    expect(turnTone([each("cutOff"), each("interrupted")])).toBe("error");
    expect(foldParts([])).toEqual([]);
  });

  it("recovers a failure only by a later exit 0 of the same words", () => {
    expect(
      recoveredOf([
        { command: "gh pr view 1", state: "failed" },
        { command: "gh pr view 1 ", state: "ok" },
        { command: "gh pr view 2", state: "notStarted" },
        { command: "gh pr view 2", state: "ok" },
        { command: "gh pr view 3", state: "ok" },
        { command: "gh pr view 3", state: "failed" },
        { command: "grep x", state: "failed" },
        { command: "grep x", state: "failed" },
      ]),
    ).toEqual([false, false, true, false, false, false, false, false]);
  });
});

describe("cuts", () => {
  it("shows the first ten lines on success and Show more reaches 200", () => {
    expect(cutLines(37, "head", false)).toEqual({ from: 0, to: 10, more: 27, rest: 0 });
    expect(cutLines(37, "head", true)).toEqual({ from: 0, to: 37, more: 0, rest: 0 });
    expect(cutLines(500, "head", false)).toEqual({ from: 0, to: 10, more: 190, rest: 0 });
    expect(cutLines(500, "head", true)).toEqual({ from: 0, to: 200, more: 0, rest: 300 });
    expect(cutLines(4, "head", false)).toEqual({ from: 0, to: 4, more: 0, rest: 0 });
  });

  it("shows the last ten lines on failure or while it runs", () => {
    expect(cutLines(37, "tail", false)).toEqual({ from: 27, to: 37, more: 27, rest: 0 });
    expect(cutLines(500, "tail", true)).toEqual({ from: 300, to: 500, more: 0, rest: 300 });
  });

  it("takes only one printed line of JSON, with nothing on stderr, as JSON", () => {
    expect(oneLineJson('{"body":"a\\nb","files":[]}\n', "")).toBe(true);
    expect(oneLineJson('{\n  "a": 1\n}\n', "")).toBe(false);
    expect(oneLineJson('{"a":1}', "warning")).toBe(false);
    expect(oneLineJson("{not json", "")).toBe(false);
    expect(oneLineJson("42", "")).toBe(false);
  });

  it("keeps ten rows of a group and every row that needs the operator, and counts the rest", () => {
    const rows = Array.from({ length: 50 }, (_, at) => at);
    const shown = capped(rows, (row) => row === 36, false);
    expect(shown.filter((item) => "row" in item)).toHaveLength(11);
    expect(shown.filter((item) => "hidden" in item)).toEqual([
      { hidden: 26, at: 10 },
      { hidden: 13, at: 37 },
    ]);
    expect(capped(rows, () => false, true)).toHaveLength(50);
  });
});

/* Timelines in the shape threadEntries gives them. */
let sequence = 0;
const user = (): TimelineEntry => ({ kind: "user", id: `m${++sequence}`, text: "Go" });
const turn = (
  turnId: string,
  more: Partial<Extract<TimelineEntry, { kind: "turn" }>> = {},
): TimelineEntry => ({
  kind: "turn",
  id: `turn:${turnId}`,
  turnId,
  since: 0,
  startedAt: 0,
  ...(more.state === "running" ? {} : { end: 5_000 }),
  state: "completed",
  files: 0,
  agents: 0,
  ...more,
});
const job = (turnId: string, jobId: string, label = `gh pr view ${jobId}`): JobEntry => ({
  kind: "job",
  id: `job:${jobId}`,
  turnId,
  threadId,
  jobId,
  argv: [],
  label,
});
const said = (turnId: string, text = "Done."): TimelineEntry => ({
  kind: "assistant",
  id: `a${++sequence}`,
  turnId,
  text,
});
const step = (turnId: string): TimelineEntry => ({
  kind: "call",
  id: `c${++sequence}`,
  turnId,
  name: "read_guide",
  words: { busy: "Reading", done: "Read the guide" },
  status: "done",
});

const kinds = (rows: readonly TimelineRow[]) =>
  rows.map((row) =>
    row.kind === "command"
      ? `${row.place}:${row.entry.jobId}`
      : row.kind === "commands"
        ? `${row.id} ${partsText(row.parts)}`
        : row.kind === "more"
          ? `more ${row.hidden}`
          : row.kind,
  );
const turnOf = (rows: readonly TimelineRow[]) =>
  rows.find((row): row is TurnRow => row.kind === "turn");

describe("the fold", () => {
  const four = [
    user(),
    turn("u1"),
    job("u1", "1"),
    job("u1", "2"),
    job("u1", "3"),
    job("u1", "4"),
    said("u1"),
  ];
  const jobs = ["1", "2", "3", "4"].map((id) => ended(id));

  it("folds commands that ended in their turn into its line, and nothing prints after the answer", () => {
    const rows = timelineRows(four, new Set(), { jobs });
    expect(kinds(rows)).toEqual(["user", "turn", "answer"]);
    const line = turnOf(rows);
    expect(line?.folds).toBe(true);
    expect(partsText(line?.commands ?? [])).toBe("4 commands");
    expect(line?.tone).toBeUndefined();
  });

  it("groups commands next to each other, and a step between two breaks the group", () => {
    const open = new Set(["turn:u1", "cmds:1"]);
    expect(kinds(timelineRows(four, open, { jobs }))).toEqual([
      "user",
      "turn",
      "cmds:1 Ran 4 commands",
      "child:1",
      "child:2",
      "child:3",
      "child:4",
      "answer",
    ]);
    const broken = [
      user(),
      turn("u1"),
      job("u1", "1"),
      job("u1", "2"),
      step("u1"),
      job("u1", "3"),
      said("u1"),
    ];
    expect(kinds(timelineRows(broken, new Set(["turn:u1"]), { jobs }))).toEqual([
      "user",
      "turn",
      "cmds:1 Ran 2 commands",
      "call",
      "alone:3",
      "answer",
    ]);
  });

  it("keeps an unrecovered failure outside the fold, and folds one a later exit 0 made good", () => {
    const failing = [
      user(),
      turn("u1"),
      job("u1", "1"),
      job("u1", "2", "spi test register"),
      said("u1"),
    ];
    const rows = timelineRows(failing, new Set(), { jobs: [ended("1"), failed("2")] });
    expect(kinds(rows)).toEqual(["user", "turn", "alone:2", "answer"]);
    expect(partsText(turnOf(rows)?.commands ?? [])).toBe("2 commands · 1 failed");
    expect(turnOf(rows)?.tone).toBe("error");

    const retried = [
      user(),
      turn("u1"),
      job("u1", "1", "gh x"),
      job("u1", "2", "gh x"),
      said("u1"),
    ];
    const again = timelineRows(retried, new Set(), { jobs: [failed("1"), ended("2")] });
    expect(kinds(again)).toEqual(["user", "turn", "answer"]);
    expect(partsText(turnOf(again)?.commands ?? [])).toBe("2 commands");
    const opened = timelineRows(retried, new Set(["turn:u1", "cmds:1"]), {
      jobs: [failed("1"), ended("2")],
    });
    expect(opened.find((row): row is CommandRow => row.kind === "command")).toMatchObject({
      state: "failed",
      recovered: true,
    });
  });

  it("keeps a cut-off outside the fold with an amber line", () => {
    const rows = timelineRows([user(), turn("u1"), job("u1", "1"), said("u1")], new Set(), {
      jobs: [ended("1", { ending: "quit", outcome: "cancelled", exitCode: null })],
    });
    expect(kinds(rows)).toEqual(["user", "turn", "alone:1", "answer"]);
    expect(turnOf(rows)?.tone).toBe("warning");
  });

  it("collapses more than three unrecovered failures outside the fold to one line, capped at ten", () => {
    const ids = Array.from({ length: 50 }, (_, at) => `${at}`);
    const many = [user(), turn("u1"), ...ids.map((id) => job("u1", id, `grep ${id}`)), said("u1")];
    const listed = ids.map((id) => (Number(id) < 48 ? failed(id) : ended(id)));
    const closed = timelineRows(many, new Set(), { jobs: listed });
    expect(kinds(closed)).toEqual(["user", "turn", "fails:u1 48 failed commands", "answer"]);
    expect(partsText(turnOf(closed)?.commands ?? [])).toBe("50 commands · 48 failed");
    const open = kinds(timelineRows(many, new Set(["fails:u1"]), { jobs: listed }));
    expect(open.filter((row) => row.startsWith("child:"))).toHaveLength(10);
    expect(open).toContain("more 38");
    const three = timelineRows(many.slice(0, 5).concat(said("u1")), new Set(), { jobs: listed });
    expect(kinds(three)).toEqual(["user", "turn", "alone:0", "alone:1", "alone:2", "answer"]);
  });

  it("shows an opened group's first ten rows and every row that needs the operator", () => {
    const ids = Array.from({ length: 50 }, (_, at) => `${at}`);
    const big = [user(), turn("u1"), ...ids.map((id) => job("u1", id)), said("u1")];
    const listed = ids.map((id) => (id === "36" ? failed(id) : ended(id)));
    const rows = kinds(
      timelineRows(big, new Set(["turn:u1", "cmds:0", "cmd:44"]), { jobs: listed }),
    );
    expect(rows.slice(2)).toEqual([
      "cmds:0 Ran 50 commands · 1 failed",
      ...ids.slice(0, 10).map((id) => `child:${id}`),
      "more 26",
      "child:36",
      "more 7",
      "child:44",
      "more 5",
      "answer",
    ]);
    const all = timelineRows(big, new Set(["turn:u1", "cmds:0", "all:cmds:0"]), { jobs: listed });
    expect(all.filter(({ kind }) => kind === "command")).toHaveLength(50);
  });

  it("keeps a working turn's commands in its open fold, with what runs and waits in view", () => {
    const working = [
      user(),
      turn("u1", { state: "running" }),
      job("u1", "1"),
      job("u1", "2"),
      job("u1", "3"),
    ];
    const facts = { jobs: [ended("1"), running("2"), queued("3")] };
    expect(kinds(timelineRows(working, new Set(), facts))).toEqual([
      "user",
      "turn",
      "cmds:1 3 commands · 1 running · 1 queued",
      "child:1",
      "child:2",
      "child:3",
    ]);
    expect(kinds(timelineRows(working, new Set(["shut:cmds:1"]), facts))).toEqual([
      "user",
      "turn",
      "cmds:1 3 commands · 1 running · 1 queued",
    ]);
  });

  it("draws a command that outlasted its turn on its job line, after the answer and above its footer", () => {
    const outlasts = [user(), turn("u1"), job("u1", "1", "sleep 60 && echo done"), said("u1")];
    const rows = timelineRows(outlasts, new Set(), { jobs: [running("1")] });
    expect(kinds(rows)).toEqual(["user", "turn", "answer"]);
    const answer = rows.find((row) => row.kind === "answer");
    expect(answer?.kind === "answer" && answer.after?.map((row) => row.id)).toEqual(["cmd:1"]);
    expect(turnOf(rows)?.commands).toBeUndefined();
    const later = timelineRows(outlasts, new Set(), { jobs: [ended("1", { endedAt: 61_000 })] });
    const ended1 = later.find((row) => row.kind === "answer");
    expect(ended1?.kind === "answer" && ended1.after?.[0]).toMatchObject({
      place: "line",
      state: "ok",
    });
  });

  it("never folds a command still running when its turn was stopped", () => {
    const stopped = [user(), turn("u1", { state: "stopped" }), job("u1", "1", "spi test legal")];
    expect(kinds(timelineRows(stopped, new Set(), { jobs: [running("1")] }))).toEqual([
      "user",
      "turn",
      "line:1",
    ]);
  });

  it("leaves a check wait on its own line, never folded", () => {
    const waits = [user(), turn("u1"), job("u1", "w"), said("u1")];
    const wait: JobSummary = { ...ended("w"), kind: "wait", ending: "passed" };
    const rows = timelineRows(waits, new Set(), { jobs: [wait] });
    const answer = rows.find((row) => row.kind === "answer");
    expect(answer?.kind === "answer" && answer.after?.map((row) => row.kind)).toEqual(["job"]);
    expect(turnOf(rows)?.commands).toBeUndefined();
  });

  it("keeps a card opened while the turn worked in view when the turn ends", () => {
    const four = ["1", "2", "3", "4"].map((id) => job("u1", id));
    const working = [user(), turn("u1", { state: "running" }), ...four];
    const done = [user(), turn("u1"), ...four, said("u1")];
    const listed = four.map(({ jobId }) => ended(jobId));
    const card = new Set(["cmd:2"]);
    const during = timelineRows(working, card, { jobs: listed });
    expect(kinds(during)).toContain("child:2");
    const after = timelineRows(done, card, { jobs: listed });
    expect(turnOf(after)?.open).toBe(true);
    expect(kinds(after)).toContain("child:2");
    expect(after.find((row) => row.id === "cmd:2")).toMatchObject({ open: true });
    // The operator's close still closes the group, and the fold.
    expect(
      kinds(timelineRows(done, new Set([...card, "shut:cmds:1"]), { jobs: listed })),
    ).not.toContain("child:2");
    expect(
      turnOf(timelineRows(done, new Set([...card, "shut:turn:u1"]), { jobs: listed }))?.open,
    ).toBe(false);
  });

  it("keeps a card opened while the turn worked in view behind the failures line", () => {
    const four = ["1", "2", "3", "4"].map((id) => job("u1", id));
    const done = [user(), turn("u1"), ...four, said("u1")];
    const listed = four.map(({ jobId }) => failed(jobId));
    const rows = timelineRows(done, new Set(["cmd:2"]), { jobs: listed });
    expect(rows.find((row) => row.id === "fails:u1")).toMatchObject({ open: true });
    expect(rows.find((row) => row.id === "cmd:2")).toMatchObject({ open: true, place: "child" });
    const shut = timelineRows(done, new Set(["cmd:2", "shut:fails:u1"]), { jobs: listed });
    expect(shut.find((row) => row.id === "cmd:2")).toBeUndefined();
  });

  it("keeps an opened card in view when the job list catches up after the turn ended", () => {
    const four = ["1", "2", "3", "4"].map((id) => job("u1", id));
    const done = [user(), turn("u1"), ...four, said("u1")];
    const card = new Set(["cmd:2"]);
    const stale = [ended("1"), running("2"), queued("3"), queued("4")];
    const first = timelineRows(done, card, { jobs: stale });
    const answer = first.find((row) => row.kind === "answer");
    expect(answer?.kind === "answer" && answer.after?.map((row) => row.id)).toContain("cmd:2");
    const caught = timelineRows(done, card, { jobs: four.map(({ jobId }) => ended(jobId)) });
    expect(turnOf(caught)?.open).toBe(true);
    expect(caught.find((row) => row.id === "cmd:2")).toMatchObject({ open: true, place: "child" });
  });

  it("keeps closed after the turn ends a group the operator closed while it worked", () => {
    const four = ["1", "2", "3"].map((id) => job("u1", id));
    const done = [user(), turn("u1"), ...four, said("u1")];
    const listed = four.map(({ jobId }) => ended(jobId));
    const rows = timelineRows(done, new Set(["turn:u1", "shut:cmds:1"]), { jobs: listed });
    expect(rows.find((row) => row.id === "cmds:1")).toMatchObject({ open: false });
  });
});
