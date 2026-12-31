// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import {
  chipJobs,
  chipParts,
  isUnreported,
  jobNews,
  jobView,
  nowJobs,
  partsText,
  runningWords,
  sidebarJobWords,
} from "./job-words.js";
import type { JobSummary } from "./jobs.js";
import { type CheckRead, type CheckRow, type JobEnding, JobEndingSchema } from "./jobs.js";

type Ended = Extract<JobSummary, { state: "ended" }>;

const HEAD = "3f9c2ab".padEnd(40, "0");
const MOVED = "7d2e9f1".padEnd(40, "0");
const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** 09:04, as the clock below draws it. */
const START = Date.UTC(2026, 11, 30, 9, 4);
const clock = (at: number) => new Date(at).toISOString().slice(11, 16);
const context = { now: START + 130 * SECOND, clock };
const wait = { forge: "github", repository: "Azure/osdu-spi-legal", number: 132, head: HEAD };
const own = { repository: "azure/osdu-spi-legal", number: 132 };

const command = {
  threadId: "t",
  jobId: "c",
  argv: ["test", "legal"] as string[],
  startedAt: START,
  elapsedMs: 0,
  kind: "command",
} as const;
const waiting = { ...command, jobId: "w", argv: [], kind: "wait", wait } as unknown as Extract<
  JobSummary,
  { state: "running" }
>;
const running = { ...command, state: "running" } as JobSummary;
const runningWait = { ...waiting, state: "running" } as JobSummary;
const rows = (failed: number, unfinished: number, done: number): CheckRow[] => [
  ...Array.from({ length: failed }, (_, at) => ({
    name: at ? `CodeQL ${at}` : "Check Code Quality",
    group: "failed" as const,
    link: null,
  })),
  ...Array.from({ length: unfinished }, () => ({
    name: "Build",
    group: "running" as const,
    link: null,
  })),
  ...Array.from({ length: done }, () => ({ name: "Lint", group: "passed" as const, link: null })),
];
const read = (of: CheckRow[], settled = true): CheckRead => ({
  state: "read",
  at: START,
  head: HEAD,
  settled,
  rows: of,
});
const ended = (over: Partial<Ended>, of: object = command): Ended =>
  ({
    ...of,
    state: "ended",
    endedAt: START + 224 * SECOND,
    outcome: "succeeded",
    exitCode: null,
    delivery: "reported",
    ...over,
  }) as Ended;
const words = (job: JobSummary, over: object = {}) => {
  const view = jobView(job, { ...context, own, ...over });
  return {
    tone: view.tone,
    now: partsText(view.state),
    detail: view.detail?.text,
    opens: view.opens,
    line: partsText(view.line.parts),
    mark: view.line.mark,
    red: view.line.parts.filter(({ tone }) => tone === "error").map(({ text }) => text),
  };
};

describe("what an ended job says", () => {
  const six = START + 362 * SECOND;
  const table: [string, Ended, ReturnType<typeof words>][] = [
    [
      "exited with 0",
      ended({ ending: "exited", exitCode: 0, lastLine: "Tests run: 86" }),
      {
        tone: "quiet",
        now: "Ended · exit 0 · ran 3m 44s · 09:07",
        detail: "Tests run: 86",
        opens: "log",
        line: "Ran spi test legal · 09:04 · 3m 44s · exit 0",
        mark: "command",
        red: [],
      },
    ],
    [
      "exited with 1",
      ended({ ending: "exited", outcome: "failed", exitCode: 1, lastLine: "ERROR refused" }),
      {
        tone: "error",
        now: "Failed · exit 1 · ran 3m 44s · 09:07",
        detail: "ERROR refused",
        opens: "log",
        line: "Ran spi test legal · 09:04 · 3m 44s · failed · exit 1",
        mark: "failed",
        red: ["failed · exit 1"],
      },
    ],
    [
      "could_not_start",
      ended({ ending: "could_not_start", outcome: "failed", reason: "no service named legl." }),
      {
        tone: "error",
        now: "Could not start · no service named legl",
        detail: undefined,
        opens: undefined,
        line: "spi test legal · 09:04 · could not start · no service named legl",
        mark: "failed",
        red: ["could not start"],
      },
    ],
    [
      "interrupted",
      ended({ ending: "interrupted", outcome: "failed", reason: "It ended on SIGKILL." }),
      {
        tone: "error",
        now: "Interrupted · ran 3m 44s · 09:07",
        detail: "It ended on SIGKILL",
        opens: "log",
        line: "Ran spi test legal · 09:04 · 3m 44s · interrupted · It ended on SIGKILL",
        mark: "failed",
        red: ["interrupted"],
      },
    ],
    [
      "stopped",
      ended({ ending: "stopped", outcome: "cancelled" }),
      {
        tone: "quiet",
        now: "Stopped · ran 3m 44s · 09:07",
        detail: undefined,
        opens: "log",
        line: "Ran spi test legal · 09:04 · stopped after 3m 44s",
        mark: "stopped",
        red: [],
      },
    ],
    [
      "cancelled",
      ended({ ending: "cancelled", outcome: "cancelled" }),
      {
        tone: "quiet",
        now: "Cancelled before it ran · 09:07",
        detail: undefined,
        opens: undefined,
        line: "spi test legal · 09:04 · cancelled before it ran",
        mark: "stopped",
        red: [],
      },
    ],
    [
      "quit",
      ended({ ending: "quit", outcome: "cancelled" }),
      {
        tone: "quiet",
        now: "Stopped when SPI Code quit · effects unknown",
        detail: undefined,
        opens: "log",
        line: "Ran spi test legal · 09:04 · stopped when SPI Code quit · effects unknown",
        mark: "stopped",
        red: [],
      },
    ],
    [
      "a wait that passed",
      ended({ ending: "passed", endedAt: six, checks: read(rows(0, 0, 15)) }, waiting),
      {
        tone: "ok",
        now: "Passed on 3f9c2ab · waited 6m 02s",
        detail: undefined,
        opens: "checks",
        line: "PR #132's checks · 09:04 · passed on 3f9c2ab · waited 6m 02s",
        mark: "passed",
        red: [],
      },
    ],
    [
      "a wait that failed",
      ended(
        { ending: "failed", outcome: "failed", endedAt: six, checks: read(rows(2, 0, 13)) },
        waiting,
      ),
      {
        tone: "error",
        now: "2 failed on 3f9c2ab · waited 6m 02s",
        detail: "Check Code Quality and 1 more",
        opens: "checks",
        line: "PR #132's checks · 09:04 · 2 failed on 3f9c2ab · waited 6m 02s",
        mark: "failed",
        red: ["2 failed on 3f9c2ab"],
      },
    ],
    [
      "a wait that found no checks",
      ended({ ending: "no_checks", checks: read([]) }, waiting),
      {
        tone: "quiet",
        now: "No checks on 3f9c2ab",
        detail: undefined,
        opens: "checks",
        line: "PR #132's checks · 09:04 · no checks on 3f9c2ab",
        mark: "wait",
        red: [],
      },
    ],
    [
      "a wait that could not read",
      ended(
        { ending: "not_read", outcome: "failed", reason: "GitHub said: rate limited" },
        waiting,
      ),
      {
        tone: "warning",
        now: "Couldn't read the checks · 09:07",
        detail: "GitHub said: rate limited",
        opens: undefined,
        line: "PR #132's checks · 09:04 · couldn't read the checks · 09:07",
        mark: "unread",
        red: [],
      },
    ],
    [
      "a wait that was stopped",
      ended(
        { ending: "stopped", outcome: "cancelled", checks: read(rows(1, 6, 8), false) },
        waiting,
      ),
      {
        tone: "quiet",
        now: "1 failed · 6 unfinished on 3f9c2ab when you stopped · 09:07",
        detail: "waited 3m 44s",
        opens: "checks",
        line: "PR #132's checks · 09:04 · 1 failed · 6 unfinished on 3f9c2ab when you stopped · 09:07",
        mark: "wait",
        red: ["1 failed"],
      },
    ],
    [
      "a wait that ran out of time",
      ended(
        {
          ending: "timed_out",
          outcome: "cancelled",
          endedAt: START + 10 * MINUTE,
          checks: read(rows(1, 6, 8), false),
        },
        waiting,
      ),
      {
        tone: "quiet",
        now: "1 failed · 6 unfinished on 3f9c2ab after 10 min · 09:14",
        detail: undefined,
        opens: "checks",
        line: "PR #132's checks · 09:04 · 1 failed · 6 unfinished on 3f9c2ab after 10 min · 09:14",
        mark: "wait",
        red: ["1 failed"],
      },
    ],
    [
      "a wait whose head moved",
      ended({ ending: "head_moved", outcome: "cancelled", movedTo: MOVED }, waiting),
      {
        tone: "quiet",
        now: "Head moved to 7d2e9f1",
        detail: undefined,
        opens: undefined,
        line: "PR #132's checks · 09:04 · head moved to 7d2e9f1 · waited on 3f9c2ab",
        mark: "wait",
        red: [],
      },
    ],
    [
      "a wait stopped by quitting",
      ended({ ending: "quit", outcome: "cancelled" }, waiting),
      {
        tone: "quiet",
        now: "Stopped waiting on 3f9c2ab when SPI Code quit",
        detail: undefined,
        opens: undefined,
        line: "PR #132's checks · 09:04 · stopped waiting on 3f9c2ab when SPI Code quit",
        mark: "wait",
        red: [],
      },
    ],
  ];
  it.each(table)("%s", (_, job, said) => expect(words(job)).toEqual(said));

  it("covers every ending in the contract", () => {
    const covered = new Set<JobEnding | undefined>(table.map(([, { ending }]) => ending));
    expect(JobEndingSchema.options.filter((ending) => !covered.has(ending))).toEqual([]);
  });

  it("draws a record written before endings by its outcome and exit code", () => {
    const old = (over: Partial<Ended>) => {
      const { kind: _, ...before } = command;
      const { delivery: __, ...job } = ended(over, before);
      return words(job as Ended);
    };
    expect(old({ exitCode: 0 })).toMatchObject({ tone: "quiet", mark: "command" });
    expect(old({ outcome: "failed", exitCode: 2 })).toMatchObject({
      tone: "error",
      line: "Ran spi test legal · 09:04 · 3m 44s · failed · exit 2",
    });
    expect(old({ outcome: "cancelled" }).line).toBe(
      "Ran spi test legal · 09:04 · stopped after 3m 44s",
    );
  });

  it("gives an old wait with no ending or no request no verdict, whatever its outcome says", () => {
    const { wait: _, ...unnamed } = waiting;
    const neutral = {
      tone: "quiet",
      now: "Ended · waited 3m 44s",
      detail: undefined,
      opens: undefined,
      mark: "wait",
      red: [],
    };
    for (const outcome of ["succeeded", "failed", "cancelled"] as const) {
      const old = { outcome, exitCode: outcome === "failed" ? 1 : null, lastLine: "x" };
      expect(words(ended(old, waiting))).toEqual({ ...neutral, line: "PR #132's checks · 09:04" });
      expect(words(ended(old, unnamed))).toEqual({ ...neutral, line: "PR checks · 09:04" });
      expect(words(ended({ ...old, ending: "quit" }, unnamed)).line).toBe("PR checks · 09:04");
    }
    const live = { ...unnamed, state: "running" } as JobSummary;
    expect(words(live)).toMatchObject({ detail: undefined, opens: undefined });
  });

  it("claims no counts for a wait stopped before it read, nor done while something is unfinished", () => {
    const stopped = (checks?: CheckRead) =>
      words(
        ended({ ending: "stopped", outcome: "cancelled", ...(checks ? { checks } : {}) }, waiting),
      );
    expect(stopped()).toMatchObject({
      now: "Stopped waiting on 3f9c2ab · 09:07",
      opens: undefined,
    });
    expect(stopped(read(rows(0, 0, 3), false)).now).toBe(
      "Unfinished on 3f9c2ab when you stopped · 09:07",
    );
  });

  it("says when Copilot reads an ending it was not given", () => {
    const view = jobView(ended({ ending: "exited", exitCode: 0, lastLine: "x" }), {
      ...context,
      unreported: true,
    });
    const note = "Copilot reads this when you next send";
    expect([view.detail?.text, view.note, view.line.note]).toEqual([note, undefined, note]);
    const failed = ended(
      { ending: "failed", outcome: "failed", checks: read(rows(1, 0, 14)), delivery: "held" },
      waiting,
    );
    expect(jobView(failed, { ...context, own, unreported: true })).toMatchObject({
      detail: { text: "Check Code Quality", tone: "error" },
      note,
      line: { note },
    });
    const unnamed = { ...failed, checks: read([]) };
    expect(jobView(unnamed, { ...context, own, unreported: true }).detail?.text).toBe(note);
  });
});

describe("what a job that has not ended says", () => {
  const controls = (job: JobSummary, over: object = {}) => {
    const { control, live } = jobView(job, { ...context, own, ...over });
    return [control, live];
  };
  it("names the job by its label, its time and its one control", () => {
    expect(
      words({ ...running, label: "spi test legal --fast", lastLine: "[INFO] 3" }),
    ).toMatchObject({
      now: "Running · 2m 10s",
      detail: "[INFO] 3",
      line: "Running spi test legal --fast · 09:04 · 2m 10s",
    });
    expect(controls(running)).toEqual(["Stop", true]);
    expect(words(runningWait)).toMatchObject({
      now: "Waiting · 2m 10s",
      detail: "head 3f9c2ab",
      line: "Waiting on PR #132's checks · 09:04 · 2m 10s",
    });
    expect(controls(runningWait)).toEqual(["Stop waiting", true]);
    expect(words(runningWait, { own: undefined }).detail).toBe(
      "Azure/osdu-spi-legal · head 3f9c2ab",
    );
  });

  it("offers no control twice while it stops, and Cancel on a queued command", () => {
    expect(words(running, { stopping: true }).now).toBe("Stopping… · 2m 10s");
    expect(controls(running, { stopping: true })).toEqual([undefined, true]);
    const queued = { ...running, state: "queued" } as JobSummary;
    expect(words(queued)).toMatchObject({
      now: "queued 09:04",
      line: "Queued spi test legal · 09:04",
    });
    expect(controls(queued)).toEqual(["Cancel", false]);
  });

  it("claims no state, time or control while its host is away, and keeps an ending", () => {
    expect(words(running, { lost: true })).toMatchObject({
      now: "State unknown · reconnecting",
      line: "spi test legal · 09:04 · state unknown · reconnecting",
    });
    expect(controls(running, { lost: true })).toEqual([undefined, false]);
    expect(words(ended({ ending: "exited", exitCode: 0 }), { lost: true }).tone).toBe("quiet");
  });
});

describe("the now block", () => {
  const ids = (jobs: JobSummary[], head?: string) =>
    nowJobs(jobs, head ? { ...own, head } : undefined).map(({ jobId }) => jobId);
  const done = (over: Partial<Ended> = {}) =>
    ended({ ending: "exited", exitCode: 0, delivery: "held", ...over });
  const passed = (over: Partial<Ended> = {}) =>
    ended({ ending: "passed", delivery: "held", checks: read(rows(0, 0, 1)), ...over }, waiting);

  it("holds a job until the turn that reports it ends, and never an old record", () => {
    expect(ids([running])).toEqual(["c"]);
    expect(ids([done()])).toEqual(["c"]);
    expect(ids([done({ delivery: "given" })])).toEqual(["c"]);
    expect(ids([done({ delivery: "reported" })])).toEqual([]);
    const { delivery: _, ...old } = done();
    expect(ids([old as Ended])).toEqual([]);
  });

  it("drops a wait at once when the head it waited on is no longer the request's", () => {
    expect(ids([passed({ ending: "head_moved" })])).toEqual([]);
    expect(ids([passed()], HEAD)).toEqual(["w"]);
    expect(ids([passed()], MOVED)).toEqual([]);
    expect(ids([passed()])).toEqual(["w"]);
    const other = passed({ wait: { ...wait, number: 88 } as never });
    expect(ids([other], MOVED)).toEqual(["w"]);
    expect(ids([runningWait], MOVED)).toEqual(["w"]);
  });

  it("puts a queued command after what runs", () => {
    const queued = { ...running, jobId: "q", state: "queued", startedAt: 0 } as JobSummary;
    expect(ids([queued, running])).toEqual(["c", "q"]);
  });

  it("says no turn read it only while it is held, no turn runs and none is about to", () => {
    const later = done().endedAt + MINUTE;
    expect(isUnreported(done(), false, later)).toBe(true);
    expect(isUnreported(done(), true, later)).toBe(false);
    expect(isUnreported(done(), false, done().endedAt + SECOND)).toBe(false);
    expect(isUnreported(done({ delivery: "given" }), false, later)).toBe(false);
    expect(isUnreported(running, false, later)).toBe(false);
  });
});

describe("the chip above the composer", () => {
  const none = { card: false, lines: new Set<string>() };
  const jobs = [runningWait, running];
  const shown = (seen: Partial<Parameters<typeof chipJobs>[1]>, of: JobSummary[] = [running]) =>
    chipJobs(of, { ...none, ...seen }).map(({ jobId }) => jobId);

  it("hides while the job's now block, own log tab or line is on screen, never for another's", () => {
    expect(shown({})).toEqual(["c"]);
    expect(shown({ card: true })).toEqual([]);
    expect(shown({ tab: "log:c" })).toEqual([]);
    expect(shown({ lines: new Set(["c"]) })).toEqual([]);
    expect(shown({ tab: "log:older", lines: new Set(["older"]) })).toEqual(["c"]);
    expect(shown({}, [ended({ ending: "exited", exitCode: 0, delivery: "held" })])).toEqual([]);
    expect(shown({}, [{ ...running, state: "queued" } as JobSummary])).toEqual([]);
  });

  it("is one chip for two jobs, the command first", () => {
    expect(shown({}, jobs)).toEqual(["c", "w"]);
    const text = (of: JobSummary[]) =>
      chipParts(of, context.now)
        .map((part) => part.text)
        .join("");
    expect(text(chipJobs(jobs, none))).toBe("2 running · spi test legal, PR #132's checks");
    expect(text([running])).toBe("spi test legal running · 2m 10s");
    expect(text([runningWait])).toBe("Waiting on PR #132's checks · 2m 10s");
    expect(runningWords(chipJobs(jobs, none))).toBe("2 running: spi test legal, PR #132's checks");
  });
});

it("leads a sidebar row with the command, else the wait", () => {
  const wait = { kind: "wait", label: "PR #132" } as const;
  const command = { kind: "command", label: "spi test legal" } as const;
  expect(sidebarJobWords([wait, command])).toBe("Running spi test legal");
  expect(sidebarJobWords([wait])).toBe("Waiting on checks");
  expect(sidebarJobWords([])).toBe("A job is running");
});

it("announces a start and an ending once, and never the time between", () => {
  const failed = ended({ ending: "exited", outcome: "failed", exitCode: 1 });
  expect(jobNews([], [running], clock)).toEqual(["spi test legal started"]);
  expect(jobNews([running], [{ ...running, elapsedMs: 9, lastLine: "x" }], clock)).toEqual([]);
  expect(jobNews([running], [failed], clock)).toEqual([
    "Ran spi test legal · 09:04 · 3m 44s · failed · exit 1",
  ]);
  expect(jobNews([failed], [failed], clock)).toEqual([]);
});

it("opens an ended command's log only once the host holds it, and says when it is gone", () => {
  const ended = { ...command, state: "ended", endedAt: START + MINUTE, exitCode: 0 } as const;
  const job: JobSummary = { ...ended, outcome: "succeeded", ending: "exited" };
  const view = (log?: "asked" | "gone") => jobView(job, { ...context, log });
  expect(view()).toMatchObject({ opens: "log" });
  expect(view()).not.toHaveProperty("gone");
  expect(view("asked").opens).toBeUndefined();
  expect(view("asked")).not.toHaveProperty("gone");
  expect(view("gone")).toMatchObject({ opens: undefined, gone: "Output not kept" });
});
