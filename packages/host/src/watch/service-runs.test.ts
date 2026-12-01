// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow, ServiceView } from "@spi-code/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  attempt,
  clear,
  cutRecent,
  type Fork,
  forkOf,
  type History,
  headRun,
  type RunsFact,
  recordedRuns,
  redMain,
  sweep1116Input,
  unreadBy,
  unreadWorkflow,
  withRuns,
} from "../../test/watch/service-fixture.js";
import { projectWatch, type WatchInput } from "./project.js";

const ZONES = ["UTC", "Pacific/Kiritimati"];
const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

type Page = NonNullable<ServiceView["runs"]>;
type Edit = (entry: Fork) => WatchInput | undefined;

function view(fork: string, edit: Edit): ServiceView {
  const entry = forkOf(sweep1116Input(), fork);
  const input = edit(entry) ?? entry.input;
  const found = projectWatch(input).services?.find(({ service }) => service === fork)?.view;
  if (!found) throw new Error(`No view for ${fork}`);
  return found;
}

function page(fork: string, edit: Edit): Page {
  const { runs } = view(fork, edit);
  if (!runs) throw new Error("No Runs page");
  return runs;
}

const section = ({ sections }: Page, id: "failed" | "workflows") =>
  sections.find((found) => (found.id === "workflows") === (id === "workflows"));
const all = (found: Page["sections"][number] | undefined): ServiceRow[] =>
  found ? [...found.rows, ...(found.held ?? []).flatMap(({ rows }) => rows)] : [];
const row = (runs: Page, id: string) =>
  runs.sections.flatMap(all).find((found) => found.id === id || found.part === id);
const strip = (runs: Page, part: string) =>
  all(section(runs, "workflows")).find((found) => found.part === part);

/** "bad main:search Attempt 1: Environment timeout | 1 failing", held rows in brackets. */
const line = (found: ServiceRow) => {
  const status = found.status.map(({ count, word }) => `${count.n} ${word}`).join(", ");
  const text = `${found.tone ?? "grey"} ${found.id} ${found.link?.label}: ${found.what} | ${status}`;
  return found.held ? `[${text}]` : text;
};
const failed = (runs: Page) => all(section(runs, "failed")).map(line);
/** The bare word, with the triangle and what runs on main now. */
const word = (runs: Page, part: string) => {
  const found = strip(runs, part);
  const text = [found?.result, found?.gaps && "⚠", found?.running?.text].filter(Boolean).join(" ");
  return found?.held ? `[${text}]` : text;
};
const bars = (runs: Page, part: string) =>
  strip(runs, part)?.bars?.map(({ id, state, on }) => `${id} ${state} ${on}`);
const chip = ({ chip: { blocked, other, atLeast } }: Page) =>
  `${blocked} red, ${other} grey${atLeast ? "+" : ""}`;

const FLYING = { status: "in_progress", createdAt: "2026-11-17T01:03:00Z" };
const HELD_AT = "2026-11-17T00:52:00Z";
const MAIN = 42747639175;
const RED = `bad main:search Attempt 1: Environment timeout | 1 failing`;
const SYNC = `bad sync-run:search Run: Sync failed | 1 failed`;

type Change = (history: History, fact: RunsFact, entry: Fork) => void;
/** search with a red Main and a failed sync, its history edited. */
const red =
  (
    change: Change = () => undefined,
    more: (entry: Fork) => ReturnType<typeof attempt>[] = () => [],
  ): Edit =>
  (entry) => {
    redMain(entry);
    withRuns(entry, [...recordedRuns(entry), ...more(entry)], (fact, history) =>
      change(history, fact, entry),
    );
  };
/** file with nothing failing, its history edited. */
const green =
  (
    change: Change = () => undefined,
    more: (entry: Fork) => ReturnType<typeof attempt>[] = () => [],
  ): Edit =>
  (entry) => {
    clear(entry);
    withRuns(entry, [...recordedRuns(entry), ...more(entry)], (fact, history) =>
      change(history, fact, entry),
    );
  };
const state = (history: History, id: number) => {
  const found = history.workflows?.find((workflow) => workflow.id === id);
  if (!found) throw new Error(`No workflow ${id}`);
  return found;
};
/** A workflow's standing failure, as its state and the failures list hold it. */
function standing(history: History, run: ReturnType<typeof attempt>, cause: object = {}) {
  state(history, run.workflowId).result = run;
  history.failures.push({ run, ...cause });
}
const without =
  (id: number): Edit =>
  (entry) => {
    redMain(entry);
    withRuns(
      entry,
      recordedRuns(entry).filter((run) => run.workflowId !== id),
      (_, history) => {
        history.workflows = history.workflows?.filter((workflow) => workflow.id !== id) ?? [];
      },
    );
  };

describe("Failed and its chip", () => {
  it("is core's standing failures and Overview's Main failure, one row per run and attempt", () => {
    const runs = page("search", red());
    expect(failed(runs)).toEqual([RED, SYNC]);
    expect(chip(runs)).toBe("2 red, 0 grey");
    expect(runs.sections.map(({ id }) => id)).toEqual(["blocked", "workflows"]);
    expect(row(runs, "main:search")).toMatchObject({
      tabs: ["overview"],
      item: "main:search",
      at: "2026-11-17T00:46:00Z",
      link: { url: `https://github.com/Azure/osdu-spi-search/actions/runs/${MAIN}/attempts/1` },
      groups: [
        {
          id: "jobs",
          tone: "bad",
          items: [{ lead: "Deploy and Test", title: "Prove", detail: "Attempt 1 · Environment" }],
        },
      ],
    });
    expect(row(runs, "sync-run:search")).toMatchObject({
      notes: [{ text: "sync-upstream · Merge upstream" }],
      groups: [
        { items: [{ lead: "sync-upstream", title: "Merge upstream", detail: "Attempt 1" }] },
      ],
    });
  });

  it.each<[what: string, edit: Edit, rows: string[], chip: string, gap: string | undefined]>([
    ["no fact", (entry) => redMain(entry), [RED], "1 red, 0 grey+", "workflows"],
    [
      "a read that failed with none before",
      red((_, fact) => {
        delete fact.history;
        Object.assign(fact.read, { failure: "HTTP 504" });
      }),
      [RED],
      "1 red, 0 grey+",
      "workflows",
    ],
    ["Main's workflow not among those read", without(1), [RED, SYNC], "1 red, 0 grey+", undefined],
    [
      "Main's workflow known by its path alone",
      red((history) => {
        history.runs = history.runs.filter(({ workflowId }) => workflowId !== 1);
        history.failures = history.failures.filter(({ run }) => run.workflowId !== 1);
        delete state(history, 1).result;
      }),
      [RED, SYNC],
      "2 red, 0 grey",
      undefined,
    ],
  ])("draws Main's failure with %s", (_, edit, rows, total, gap) => {
    const runs = page("search", edit);
    expect(failed(runs)).toEqual(rows);
    expect(chip(runs)).toBe(total);
    expect(section(runs, "workflows")?.gap).toBe(gap);
  });

  it("counts a Main whose workflow is unknown once beside a failure it could be", () => {
    const runs = page("search", (entry) => {
      without(1)(entry);
      const history = entry.input.facts.serviceRuns?.[entry.repo]?.history;
      if (!history) throw new Error("No history");
      history.failures = [];
      standing(history, attempt(entry, 2, 43985013653, { attempt: 2, conclusion: "failure" }));
    });
    expect(failed(runs)).toHaveLength(2);
    expect(chip(runs)).toBe("1 red, 0 grey+");
  });

  it("is grey, with no link or Ask, when Overview's row is held or for another attempt", () => {
    const kept = page("search", (entry) => {
      red((history, fact) => {
        cutRecent(fact);
        unreadWorkflow(history, 1, "2026-11-17T00:40:00Z");
      })(entry);
      return unreadBy(entry, "runs");
    });
    expect(failed(kept)).toEqual([
      "grey run:43985013653#1 Run: Merge upstream | 1 failed",
      "[grey main:search Attempt 1: Environment timeout | 1 failing]",
    ]);
    expect(section(kept, "failed")?.held?.map(({ at }) => at)).toEqual(["2026-11-17T00:40:00Z"]);
    expect(chip(kept)).toBe("0 red, 1 grey+");
    expect(kept.sections[0]?.id).toBe("failed");
    expect(row(kept, "main:search")?.groups?.[0]?.items[0]?.detail).toBe("Attempt 1 · Environment");
    for (const { tabs, item, groups } of all(kept.sections[0])) {
      expect([tabs, item, groups?.[0]?.tone]).toEqual([undefined, undefined, undefined]);
    }
    expect(word(kept, "Validation")).toBe("[failing ⚠]");
    expect(strip(kept, "Validation")?.tone).toBeUndefined();

    const attempts = page(
      "search",
      red(
        (history, _, entry) =>
          standing(history, attempt(entry, 1, MAIN, { attempt: 2, conclusion: "failure" })),
        (entry) => [attempt(entry, 1, MAIN, { attempt: 2, conclusion: "failure" })],
      ),
    );
    expect(failed(attempts)).toEqual([
      RED,
      SYNC,
      `grey run:${MAIN}#2 Attempt 2: Cause not read | 1 failed`,
    ]);
    expect(chip(attempts)).toBe("2 red, 0 grey");
    expect(row(attempts, `run:${MAIN}#2`)?.at).toBeUndefined();
  });

  it("is held at Main's own read when only Overview holds it", () => {
    const runs = page("search", (entry) => {
      redMain(entry);
      return unreadBy(entry, "runs");
    });
    expect(failed(runs)).toEqual(["[grey main:search Attempt 1: Environment timeout | 1 failing]"]);
    expect(section(runs, "failed")?.held?.[0]).toMatchObject({
      text: "Runs not read",
      at: HELD_AT,
    });
    expect(chip(runs)).toBe("0 red, 0 grey+");
  });

  it("keeps every workflow under its read when the sweep's runs failed", () => {
    const runs = page("search", (entry) => {
      red()(entry);
      entry.input.facts.runs.error = "HTTP 504";
    });
    expect(failed(runs).every((text) => text.startsWith("[grey"))).toBe(true);
    expect(chip(runs)).toBe("0 red, 0 grey+");
    expect(section(runs, "workflows")?.rows).toEqual([]);
  });

  it.each<[what: string, change: Change, red: string, green: string]>([
    ["nothing", () => undefined, "2 red, 0 grey", "0 red, 0 grey"],
    [
      "a workflow's first read",
      (history) => unreadWorkflow(history, 5),
      "2 red, 0 grey+",
      "0 red, 0 grey+",
    ],
    [
      "a workflow kept from an older read",
      (history) => unreadWorkflow(history, 5, HELD_AT),
      "2 red, 0 grey+",
      "0 red, 0 grey+",
    ],
    [
      "an attempt",
      (history) => {
        state(history, 5).unread = true;
      },
      "2 red, 0 grey+",
      "0 red, 0 grey+",
    ],
    [
      "an attempt that is gone",
      (history) => {
        delete state(history, 5).result;
        state(history, 5).missingAttempts = ["9#1"];
      },
      "2 red, 0 grey+",
      "0 red, 0 grey+",
    ],
    [
      "which branch a workflow ran on",
      (history, _, entry) => {
        delete state(history, 5).scope;
        const { event: _event, ...run } = attempt(entry, 5, 9001);
        history.runs.push(run);
      },
      "2 red, 0 grey+",
      "0 red, 0 grey+",
    ],
    [
      "the list",
      (_, fact) => {
        for (const read of fact.workflowReads ?? []) Object.assign(read, { failure: "HTTP 504" });
      },
      "2 red, 0 grey+",
      "0 red, 0 grey+",
    ],
    [
      "the rest of the list",
      (_, fact) => {
        for (const read of fact.workflowReads ?? [])
          Object.assign(read, {
            completeness: { kind: "cut", reason: "limited", read: 100, total: 120 },
          });
      },
      "2 red, 0 grey+",
      "0 red, 0 grey+",
    ],
    [
      "the recent runs",
      (_, fact) => {
        Object.assign(fact.read, { failure: "HTTP 504" });
      },
      "2 red, 0 grey+",
      "0 red, 0 grey+",
    ],
    [
      "a workflow's whole page",
      (_, fact) => {
        fact.workflowReads?.push({
          ...fact.read,
          object: "repos/r/actions/workflows/5/runs?branch=main&per_page=30",
          completeness: { kind: "cut", reason: "limited", read: 20, total: 30 },
        });
      },
      "2 red, 0 grey+",
      "0 red, 0 grey+",
    ],
    [
      "a counted workflow's whole page",
      (history, fact) => {
        if (state(history, 2).result?.conclusion !== "failure") return;
        fact.workflowReads?.push({
          ...fact.read,
          object: "repos/r/actions/workflows/2/runs?branch=main&per_page=30",
          completeness: { kind: "cut", reason: "limited", read: 20, total: 30 },
        });
      },
      "2 red, 0 grey",
      "0 red, 0 grey",
    ],
    [
      "older history",
      (history) => {
        history.cut = true;
        state(history, 5).wholeSince = "2026-11-12T00:00:00Z";
      },
      "2 red, 0 grey",
      "0 red, 0 grey",
    ],
    [
      "main's history whole, nothing decided on it,",
      (history) => {
        delete state(history, 5).result;
        state(history, 5).wholeSince = "2026-11-12T00:00:00Z";
      },
      "2 red, 0 grey+",
      "0 red, 0 grey+",
    ],
    [
      "how far back a workflow with nothing decided was",
      (history) => {
        delete state(history, 5).result;
        delete state(history, 5).wholeSince;
      },
      "2 red, 0 grey+",
      "0 red, 0 grey+",
    ],
    [
      "a counted workflow's attempt",
      (history) => {
        if (state(history, 2).result?.conclusion === "failure") state(history, 2).unread = true;
      },
      "2 red, 0 grey",
      "0 red, 0 grey",
    ],
    [
      "a cause",
      (history) => {
        history.failures = history.failures.map(({ run }) => ({ run }));
      },
      "2 red, 0 grey",
      "0 red, 0 grey",
    ],
  ])("counts with %s not read", (_, change, proved, none) => {
    expect(chip(page("search", red(change)))).toBe(proved);
    expect(chip(page("file", green(change)))).toBe(none);
  });
});

describe("a workflow's own read failed", () => {
  const failure = (entry: Fork) => attempt(entry, 5, 9001, { ...RECENT, conclusion: "failure" });
  const RECENT = { createdAt: "2026-11-17T00:30:00Z", updatedAt: "2026-11-17T00:40:00Z" };
  const NOW_FAILED = ["grey run:9001#1 Run: Cause not read | 1 failed"];
  const HELD_FAILED = ["[grey run:9001#1 Run: Cause not read | 1 failed]"];
  it.each<
    [
      what: string,
      lastReadAt: string | undefined,
      more: (entry: Fork) => ReturnType<typeof attempt>[],
      edit: (fact: RunsFact) => void,
      rows: string[],
      chip: string,
    ]
  >([
    ["kept", HELD_AT, () => [], () => undefined, NOW_FAILED, "0 red, 1 grey"],
    ["never read", undefined, () => [], () => undefined, NOW_FAILED, "0 red, 1 grey"],
    [
      "kept, the recent runs not read",
      HELD_AT,
      () => [],
      (fact) => Object.assign(fact.read, { failure: "HTTP 504" }),
      HELD_FAILED,
      "0 red, 0 grey+",
    ],
    ["kept, the recent runs cut", HELD_AT, () => [], cutRecent, HELD_FAILED, "0 red, 0 grey+"],
    [
      "kept, a later pass on the page",
      HELD_AT,
      (entry) => [attempt(entry, 5, 9002, { createdAt: "2026-11-17T00:50:00Z" })],
      () => undefined,
      HELD_FAILED,
      "0 red, 0 grey+",
    ],
    [
      "kept, its re-run on the page",
      HELD_AT,
      (entry) => [attempt(entry, 5, 9001, { ...FLYING, attempt: 2 })],
      () => undefined,
      HELD_FAILED,
      "0 red, 0 grey+",
    ],
    [
      "kept, its failure older than the page",
      HELD_AT,
      (entry) =>
        Array.from({ length: 60 }, (_, at) =>
          attempt(entry, 6, 9100 + at, { createdAt: "2026-11-17T01:00:00Z" }),
        ),
      () => undefined,
      HELD_FAILED,
      "0 red, 0 grey+",
    ],
  ])("says what the recent page proves: %s", (_, lastReadAt, more, edit, rows, total) => {
    const runs = page(
      "file",
      green(
        (history, fact, entry) => {
          unreadWorkflow(history, 5, lastReadAt);
          standing(history, failure(entry));
          edit(fact);
        },
        (entry) => [failure(entry), ...more(entry)],
      ),
    );
    expect(failed(runs)).toEqual(rows);
    expect(chip(runs)).toBe(total);
  });
});

it("says no running on a Main row kept from an older read", () => {
  const runs = page("search", (entry) => {
    red(
      (history) => {
        history.failures = [];
        delete state(history, 1).result;
      },
      (own) => [attempt(own, 1, MAIN, { ...FLYING, attempt: 2 })],
    )(entry);
    return unreadBy(entry, "runs");
  });
  expect(failed(runs)).toEqual(["[grey main:search Attempt 1: Environment timeout | 1 failing]"]);
  expect(row(runs, "main:search")?.retry).toBeUndefined();
});

it("holds a failure carried from before its workflow's first read, in no count", () => {
  const runs = page(
    "file",
    green((history, _, entry) => {
      unreadWorkflow(history, 5);
      history.failures.push({ run: attempt(entry, 5, 9001, { conclusion: "failure" }) });
      history.workflows?.push({
        ...{
          id: 22,
          name: "OpenSSF Scorecard",
          path: ".github/workflows/scorecard.yml",
          state: "active",
        },
        unread: true,
      });
      const other = attempt(entry, 22, 9022, { name: "OpenSSF Scorecard", conclusion: "failure" });
      history.failures.push({ run: other });
    }),
  );
  expect(failed(runs)).toEqual([
    "[grey run:9001#1 Run: Cause not read | 1 failed]",
    "[grey run:9022#1 Run: Cause not read | 1 failed]",
  ]);
  expect(section(runs, "failed")?.held).toMatchObject([{ text: "Runs not read" }]);
  expect(section(runs, "failed")?.held?.[0]?.at).toBeUndefined();
  expect(chip(runs)).toBe("0 red, 0 grey+");
  expect(word(runs, "OpenSSF Scorecard")).toBe("⚠");
  expect(row(runs, "workflows:folded")?.part).toBe("3 more workflows");
});

it("matches a failed sync on its exact attempt", () => {
  const runs = page(
    "search",
    red((history, _, entry) => {
      history.failures = history.failures.filter(({ run }) => run.workflowId === 1);
      standing(history, attempt(entry, 2, 43985013653, { attempt: 2, conclusion: "failure" }));
    }),
  );
  expect(failed(runs)).toEqual([
    RED,
    "grey run:43985013653#2 Attempt 2: Cause not read | 1 failed",
  ]);
  expect(chip(runs)).toBe("1 red, 1 grey");
});

it.each<
  [what: string, completedAt: string | undefined, held: string | undefined, at: string | undefined]
>([
  ["its failed job's", "2026-11-17T00:43:00Z", undefined, "2026-11-17T00:43:00Z"],
  ["none when that was not read", undefined, undefined, undefined],
  ["its failed job's, held", "2026-11-17T00:43:00Z", "fork", "2026-11-17T00:43:00Z"],
  [
    "its failed job's, the retry's record kept",
    "2026-11-17T00:43:00Z",
    "area",
    "2026-11-17T00:43:00Z",
  ],
  ["none when only the retry's record is kept", undefined, "area", undefined],
])("gives a re-running Main's failed attempt its own time: %s", (_, completedAt, held, at) => {
  const { runs, overview } = view("search", (entry) => {
    redMain(entry);
    const jobs = entry.runs.mainRunJobs?.[MAIN] ?? [];
    for (const job of jobs) {
      if (completedAt) job.completedAt = completedAt;
      else delete job.completedAt;
    }
    headRun(entry, { status: "in_progress", attempt: 2, updatedAt: "2026-11-17T01:05:00Z" });
    entry.runs.mainRunJobs = { [`${MAIN}#1`]: jobs };
    if (held === "area") entry.input.facts.runs.error = "HTTP 504";
    return held === "fork" ? unreadBy(entry, "runs") : undefined;
  });
  if (!runs) throw new Error("No Runs page");
  expect(row(runs, "main:search")).toMatchObject({ link: { label: "Attempt 1" } });
  expect(row(runs, "main:search")?.at).toBe(at);
  expect(row(runs, "main:search")?.retry?.label).toBe(held ? undefined : "Attempt 2");
  expect(row(runs, "main:search")?.status.map(({ word }) => word)).toEqual(
    held ? ["failing"] : ["failing", "running"],
  );
  if (held) return;
  const red = overview.sections.flatMap(({ rows }) => rows).find(({ id }) => id === "main:search");
  const url = `https://github.com/Azure/osdu-spi-search/actions/runs/${MAIN}/attempts`;
  expect([red?.link, red?.retry]).toEqual([
    { label: "Attempt 1", url: `${url}/1`, kind: "run" },
    { label: "Attempt 2", url: `${url}/2`, kind: "run" },
  ]);
  expect(red?.also?.map((link) => link.url) ?? []).not.toContain(`${url}/2`);
});

it.each(["main:search", `run:9001#1`])("gives %s the time its attempt's own run holds", (id) => {
  const updatedAt = "2026-11-17T00:41:00Z";
  const runs = page("search", (entry) => {
    redMain(entry);
    for (const job of entry.runs.mainRunJobs?.[MAIN] ?? []) delete job.completedAt;
    entry.runs.mainRunJobs = { [`${MAIN}#1`]: entry.runs.mainRunJobs?.[MAIN] ?? [] };
    headRun(entry, { status: "in_progress", attempt: 2, updatedAt: "2026-11-17T01:05:00Z" });
    const failure = { conclusion: "failure", createdAt: "2026-11-17T00:20:00Z" };
    const own = [attempt(entry, 1, MAIN, failure), attempt(entry, 5, 9001, failure)];
    withRuns(
      entry,
      own.map((run) => ({ ...run, updatedAt })),
      (_, history) => {
        history.failures = own.slice(1).map((run) => ({ run }));
      },
    );
  });
  expect(row(runs, id)?.at).toBe(updatedAt);
});

it("prefers a workflow's current result to a Main row kept from an older read", () => {
  const runs = page("search", (entry) => {
    red((history, _, own) => {
      history.failures = [];
      state(history, 1).result = attempt(own, 1, 9001, { createdAt: "2026-11-17T01:00:00Z" });
    })(entry);
    return unreadBy(entry, "runs");
  });
  expect(word(runs, "Validation")).toBe("passed");
});

describe("a retry in flight", () => {
  const retry = (entry: Fork) =>
    attempt(entry, 1, MAIN, { ...FLYING, attempt: 2, startedAt: "2026-11-17T01:04:00Z" });

  it("keeps the proved failure, its own time, and both attempts' links", () => {
    const runs = page(
      "search",
      red(undefined, (entry) => [retry(entry)]),
    );
    expect(failed(runs)).toEqual([`${RED}, 1 running`, SYNC]);
    expect(row(runs, "main:search")?.retry).toMatchObject({ label: "Attempt 2" });
    expect(word(runs, "Validation")).toBe("failing running");
    expect(strip(runs, "Validation")?.running?.at).toBe("2026-11-17T01:04:00Z");
    expect(strip(runs, "Validation")?.at).toBe("2026-11-17T00:46:00Z");
    expect(bars(runs, "Validation")?.slice(-2)).toEqual([
      `${MAIN}#1 failed main`,
      `${MAIN}#2 running main`,
    ]);
  });

  it("is not running once its workflow's read is kept", () => {
    const runs = page(
      "search",
      red(
        (history) => unreadWorkflow(history, 1, HELD_AT),
        (entry) => [retry(entry)],
      ),
    );
    expect(failed(runs)).toEqual([RED, SYNC]);
    expect(word(runs, "Validation")).toBe("[failing ⚠]");
    expect(bars(runs, "Validation")?.at(-1)).toBe(`${MAIN}#2 other main`);
  });

  it("makes no bar or word for a first attempt that was not read", () => {
    const runs = page(
      "file",
      green(
        (history) => {
          delete state(history, 5).result;
          state(history, 5).unread = true;
        },
        (entry) => [attempt(entry, 5, 9001, { ...FLYING, attempt: 2 })],
      ),
    );
    expect(word(runs, "CodeQL Analysis")).toBe("⚠ running");
    expect(strip(runs, "CodeQL Analysis")?.running).toEqual({ text: "running" });
    expect(strip(runs, "CodeQL Analysis")?.at).toBeUndefined();
    expect(bars(runs, "CodeQL Analysis")?.slice(-1)).toEqual(["9001#2 running main"]);
    const passed = green((history) => {
      state(history, 5).unread = true;
    });
    expect(word(page("file", passed), "CodeQL Analysis")).toBe("passed ⚠");
    expect(chip(runs)).toBe("0 red, 0 grey+");
  });

  it.each([
    ["9001#1", "failed ⚠ running"],
    ["8999#1", "failed running"],
  ])("marks its workflow when %s is gone, and counts the failure once", (gone, drawn) => {
    const runs = page(
      "file",
      green(
        (history, _, entry) => {
          standing(history, attempt(entry, 5, 9000, { conclusion: "failure" }));
          state(history, 5).missingAttempts = [gone];
        },
        (entry) => [attempt(entry, 5, 9001, { ...FLYING, attempt: 2 })],
      ),
    );
    expect(word(runs, "CodeQL Analysis")).toBe(drawn);
    expect(chip(runs)).toBe("0 red, 1 grey");
  });

  it("opens the attempt each bar names, re-run since or not", () => {
    const runs = page(
      "file",
      green(undefined, (entry) => [attempt(entry, 5, 9001, { createdAt: FLYING.createdAt })]),
    );
    expect(strip(runs, "CodeQL Analysis")?.bars?.at(-1)?.url).toBe(
      "https://github.com/Azure/osdu-spi-file/actions/runs/9001/attempts/1",
    );
  });

  it("draws an unfinished attempt a newer one superseded as not read", () => {
    const runs = page(
      "file",
      green(undefined, (entry) => [
        attempt(entry, 5, 9001, FLYING),
        attempt(entry, 5, 9001, { attempt: 2, createdAt: FLYING.createdAt }),
      ]),
    );
    expect(strip(runs, "CodeQL Analysis")?.bars?.slice(-2)).toMatchObject([
      { state: "other", result: "result not read", attempt: 1 },
      { state: "passed", attempt: 2 },
    ]);
    expect(strip(runs, "CodeQL Analysis")?.bars?.at(-2)?.at).toBeUndefined();
    expect(word(runs, "CodeQL Analysis")).toBe("passed");
  });
});

describe("a workflow's row", () => {
  const branchFailure = (entry: Fork) =>
    attempt(entry, 5, 9001, {
      branch: "release-0.28",
      conclusion: "failure",
      updatedAt: "2026-11-16T21:00:00Z",
    });

  it("keeps a branch's failure and names it after the workflow starts on main", () => {
    const runs = page(
      "file",
      green(
        (history, _, entry) =>
          standing(history, branchFailure(entry), { job: "Analyze", step: "Perform" }),
        (entry) => [branchFailure(entry), attempt(entry, 5, 9002, FLYING)],
      ),
    );
    expect(failed(runs)).toEqual(["grey run:9001#1 Run: Perform | 1 failed"]);
    expect(row(runs, "run:9001#1")?.notes).toEqual([{ text: "Analyze" }, { text: "release-0.28" }]);
    expect(chip(runs)).toBe("0 red, 1 grey");
    expect(word(runs, "CodeQL Analysis")).toBe("failed running");
    expect(strip(runs, "CodeQL Analysis")?.notes).toEqual([{ text: "release-0.28" }]);
    expect(bars(runs, "CodeQL Analysis")?.some((bar) => bar.startsWith("9001"))).toBe(false);
    expect(section(runs, "workflows")?.rows[0]?.part).toBe("CodeQL Analysis");
  });

  const pull = { event: "pull_request", branch: "main" };
  it.each<
    [
      what: string,
      edit: Parameters<typeof attempt>[3],
      notes: string[],
      bars: string[],
      read: boolean | "cut",
    ]
  >([
    ["finished", { ...pull, prNumber: 112, conclusion: "failure" }, [], [], true],
    ["in flight, the recent runs cut", { ...FLYING, ...pull, prNumber: 112 }, [], [], "cut"],
    [
      "in flight",
      { ...FLYING, ...pull, prNumber: 112 },
      ["running on PR #112"],
      ["9001#1 running PR #112"],
      true,
    ],
    [
      "in flight, its number not read",
      { ...FLYING, ...pull },
      ["running on a pull request"],
      ["9001#1 running a pull request"],
      true,
    ],
    ["in flight, the recent runs not read", { ...FLYING, ...pull, prNumber: 112 }, [], [], false],
    ["on a branch", { ...FLYING, branch: "dev" }, ["running on dev"], ["9001#1 running dev"], true],
    [
      "queued",
      { ...FLYING, ...pull, status: "queued", prNumber: 112 },
      ["queued on PR #112"],
      ["9001#1 running PR #112"],
      true,
    ],
  ])("with only a run elsewhere, %s, has no result", (_, edit, notes, drawn, read) => {
    const runs = page("file", (entry) => {
      clear(entry);
      const kept = recordedRuns(entry).filter(({ workflowId }) => workflowId !== 5);
      withRuns(entry, [...kept, attempt(entry, 5, 9001, edit)], (fact) => {
        if (!read) Object.assign(fact.read, { failure: "HTTP 504" });
        if (read === "cut") cutRecent(fact);
      });
    });
    expect(failed(runs)).toEqual([]);
    expect(word(runs, "CodeQL Analysis")).toBe("⚠");
    expect(strip(runs, "CodeQL Analysis")?.notes?.map(({ text }) => text) ?? []).toEqual(notes);
    expect(bars(runs, "CodeQL Analysis")).toEqual(drawn);
  });

  it("does not draw a run elsewhere older than the recent runs read", () => {
    const runs = page(
      "file",
      green(undefined, (entry) => [
        attempt(entry, 5, 9001, { ...FLYING, ...pull, createdAt: "2026-11-05T00:00:00Z" }),
        ...Array.from({ length: 60 }, (_, at) =>
          attempt(entry, 6, 9100 + at, { createdAt: "2026-11-17T01:00:00Z" }),
        ),
      ]),
    );
    expect(strip(runs, "CodeQL Analysis")?.notes).toBeUndefined();
  });

  it.each(["cancelled", "skipped"])(
    "with only %s runs has the triangle and no result",
    (conclusion) => {
      const runs = page("file", (entry) => {
        clear(entry);
        const kept = recordedRuns(entry).filter(({ workflowId }) => workflowId !== 5);
        withRuns(entry, [...kept, attempt(entry, 5, 9001, { conclusion })]);
      });
      expect(word(runs, "CodeQL Analysis")).toBe("⚠");
      expect(strip(runs, "CodeQL Analysis")?.at).toBeUndefined();
      expect(bars(runs, "CodeQL Analysis")).toEqual(["9001#1 other main"]);
      expect(chip(runs)).toBe("0 red, 0 grey");
    },
  );

  it("sits under its own read's time when kept, and in place with the triangle when never read", () => {
    const runs = page(
      "file",
      green(
        (history) => {
          unreadWorkflow(history, 5, HELD_AT);
          unreadWorkflow(history, 6, "2026-11-16T20:00:00Z");
          unreadWorkflow(history, 3);
        },
        (entry) => [attempt(entry, 5, 9001, FLYING)],
      ),
    );
    expect(
      section(runs, "workflows")?.held?.map(({ text, at, rows }) => [text, at, rows[0]?.part]),
    ).toEqual([
      ["Runs not read", HELD_AT, "CodeQL Analysis"],
      ["Runs not read", "2026-11-16T20:00:00Z", "Release Management"],
    ]);
    expect(word(runs, "CodeQL Analysis")).toBe("[passed ⚠]");
    expect(bars(runs, "CodeQL Analysis")?.at(-1)).toBe("9001#1 other main");
    expect(word(runs, "Sync Template")).toBe("⚠");
    expect(word(runs, "Validation")).toBe("passed");
  });

  it("stays with no bars while a failure older than the window stands", () => {
    const runs = page("file", (entry) => {
      clear(entry);
      const old = attempt(entry, 5, 77, {
        conclusion: "failure",
        createdAt: "2026-10-20T00:00:00Z",
        updatedAt: "2026-10-20T01:00:00Z",
      });
      const kept = recordedRuns(entry).filter(({ workflowId }) => workflowId !== 5);
      withRuns(entry, kept, (_, history) => standing(history, old));
    });
    expect(failed(runs)).toEqual(["grey run:77#1 Run: Cause not read | 1 failed"]);
    expect(word(runs, "CodeQL Analysis")).toBe("failed");
    expect(bars(runs, "CodeQL Analysis")).toEqual([]);
    expect(strip(runs, "CodeQL Analysis")?.at).toBe("2026-10-20T01:00:00Z");
    expect(chip(runs)).toBe("0 red, 1 grey");
  });

  it("has no time when the attempt's own was not read", () => {
    const runs = page("file", (entry) => {
      clear(entry);
      const kept = recordedRuns(entry).filter(({ workflowId }) => workflowId !== 5);
      withRuns(entry, [...kept, attempt(entry, 5, 9001)]);
    });
    expect(word(runs, "CodeQL Analysis")).toBe("passed");
    expect(strip(runs, "CodeQL Analysis")?.at).toBeUndefined();
    expect(strip(runs, "CodeQL Analysis")?.bars?.[0]?.at).toBeUndefined();
  });
});

it("orders the workflows below the failing ones, then any other by name, then the fold", () => {
  const more: Change = (history) => {
    const others = ["Publish docs", "Build and Test", "Build docs"];
    const { result: _, ...base } = state(history, 5);
    for (const [at, name] of others.entries())
      history.workflows?.push({ ...base, id: 50 + at, name, path: `.github/workflows/w${at}.yml` });
  };
  const parts = (runs: Page) => section(runs, "workflows")?.rows.map(({ part }) => part);
  const rest = [
    "Build and Test",
    "CodeQL Analysis",
    "Release Management",
    "Build docs",
    "Publish docs",
    "4 more workflows",
  ];
  expect(parts(page("file", green(more)))).toEqual([
    "Sync Upstream",
    "Sync Template",
    "Cascade Integration",
    "Validation",
    ...rest,
  ]);
  expect(parts(page("search", red(more)))).toEqual([
    "Validation",
    "Sync Upstream",
    "Sync Template",
    "Cascade Integration",
    ...rest,
  ]);
});

describe("housekeeping", () => {
  it("folds to one row with no Status", () => {
    const fold = row(page("file", green()), "workflows:folded");
    expect(fold).toMatchObject({
      part: "4 more workflows",
      what: "Cascade Monitor, GHCR Retention, OpenSSF Scorecard, Settings Apply",
      status: [],
    });
    expect(fold?.groups?.[0]?.items[0]).toEqual({
      id: "20",
      lead: "Cascade Monitor",
      title: "passed",
      at: "2026-11-17T01:06:12.682Z",
    });
  });

  const housekept = (id: number, name: string, conclusion: string) =>
    green((history, _, entry) => {
      const run = attempt(entry, id, 9022, { name, conclusion });
      const path = `.github/workflows/workflow-${id}.yml`;
      history.workflows?.push({ ...state(history, 5), id, name, path, result: run });
      if (conclusion === "failure") history.failures.push({ run });
    });

  it.each([
    [22, "OpenSSF Scorecard", "4 more workflows", "3 more workflows"],
    [24, "Dependabot Validation", "5 more workflows", "4 more workflows"],
  ])("folds %i, %s, unless its failure stands", (id, name, folded, others) => {
    const cleared = page("file", housekept(id, name, "success"));
    expect(row(cleared, "workflows:folded")?.part).toBe(folded);
    expect(strip(cleared, name)).toBeUndefined();

    const runs = page("file", housekept(id, name, "failure"));
    expect(row(runs, "workflows:folded")?.part).toBe(others);
    expect(word(runs, name)).toBe("failed");
    expect(failed(runs)).toEqual(["grey run:9022#1 Run: Cause not read | 1 failed"]);
  });

  const pullRun = { event: "pull_request", branch: "dev", conclusion: "failure" };
  it.each<
    [
      what: string,
      edits: Parameters<typeof attempt>[3][],
      kept: "read" | "unread" | "cut" | undefined,
      title: string,
      at: string | undefined,
    ]
  >([
    ["only skipped", [{ conclusion: "skipped" }], undefined, "skipped", HELD_AT],
    ["a cancelled one", [{ conclusion: "cancelled" }, FLYING], undefined, "cancelled", HELD_AT],
    ["one in flight", [FLYING], undefined, "running", undefined],
    ["a pull request's alone", [pullRun], undefined, "No result", undefined],
    ["none, its own read made", [], "read", "No result", undefined],
    ["none, its own read failed", [], "unread", "Result not read", undefined],
    [
      "only skipped, its own read failed",
      [{ conclusion: "skipped" }],
      "unread",
      "Result not read",
      undefined,
    ],
    [
      "only skipped, the page cut",
      [{ conclusion: "skipped" }],
      "cut",
      "Result not read",
      undefined,
    ],
  ])("says of a folded workflow's runs, %s, what was read", (_, edits, kept, title, at) => {
    const id = 24;
    const runs = page("file", (entry) => {
      const own = edits.map((edit, n) =>
        attempt(entry, id, 9300 + n, {
          name: "Dependabot Validation",
          ...edit,
          ...(edit?.conclusion && !edit.event ? { updatedAt: HELD_AT } : {}),
        }),
      );
      green(
        (history, fact) => {
          if (kept === "cut") cutRecent(fact);
          if (kept !== "read" && kept !== "unread") return;
          const { result: _, ...base } = state(history, 5);
          const path = ".github/workflows/dependabot.yml";
          history.workflows?.push({ ...base, id, name: "Dependabot Validation", path });
          if (kept === "unread") unreadWorkflow(history, id, HELD_AT);
        },
        () => own,
      )(entry);
    });
    const items = row(runs, "workflows:folded")?.groups?.[0]?.items;
    expect(items?.find(({ lead }) => lead === "Dependabot Validation")).toEqual({
      id: `${id}`,
      lead: "Dependabot Validation",
      title,
      ...(at ? { at } : {}),
    });
  });

  it("is held at the recent runs' older read", () => {
    const runs = page(
      "file",
      green((_, fact) => Object.assign(fact.read, { failure: "HTTP 504", retainedFrom: HELD_AT })),
    );
    expect(section(runs, "workflows")?.held).toMatchObject([
      { at: HELD_AT, rows: [{ id: "workflows:folded" }] },
    ]);
    expect(section(runs, "workflows")?.gap).toBe("recent runs");
  });
});

describe.each(ZONES)("the Workflows window in TZ=%s", (tz) => {
  it.each<[what: string, change: Change, window: string | undefined]>([
    ["every workflow whole", () => undefined, "14d"],
    [
      "one whole a minute short",
      (history) => {
        state(history, 5).wholeSince = "2026-11-03T01:07:12.682Z";
      },
      "12d",
    ],
    ["one never read", (history) => unreadWorkflow(history, 5), "12d"],
    ["one kept", (history) => unreadWorkflow(history, 5, HELD_AT), "12d"],
    [
      "the oldest run at the edge",
      (history, _, entry) => {
        delete state(history, 5).wholeSince;
        history.runs.push(attempt(entry, 5, 1, { createdAt: "2026-11-03T01:06:13Z" }));
      },
      "13d",
    ],
    [
      "hours of history",
      (history, _, entry) => {
        delete state(history, 5).wholeSince;
        history.runs = [attempt(entry, 5, 1, { createdAt: "2026-11-16T20:10:00Z" })];
      },
      "4h",
    ],
    [
      "no run held",
      (history) => {
        delete state(history, 5).wholeSince;
        history.runs = [];
      },
      undefined,
    ],
  ])("%s", (_, change, window) => {
    process.env.TZ = tz;
    expect(section(page("file", green(change)), "workflows")?.window).toBe(window);
  });
});

it("claims nothing from facts saved before each workflow had its own read", () => {
  const runs = page("search", (entry) => {
    redMain(entry);
    headRun(entry, { conclusion: "failure" });
    withRuns(entry, recordedRuns(entry), (fact, history) => {
      delete history.workflows;
      delete fact.workflowReads;
    });
  });
  expect(failed(runs)).toEqual([RED, "[grey run:43985013653#1 Run: Merge upstream | 1 failed]"]);
  expect(chip(runs)).toBe("1 red, 0 grey+");
  expect(section(runs, "workflows")).toMatchObject({ gap: "workflow list" });
  expect(word(runs, "Cascade Integration")).toBe("⚠");
  expect(word(runs, "Validation")).toBe("failing ⚠");
});
