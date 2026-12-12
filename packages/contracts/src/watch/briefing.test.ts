// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BriefingSchema,
  fleetLines,
  TemplateProjectionSchema,
  type TodayLine,
  type TodayMember,
  TodaySummarySchema,
  todayCounts,
} from "./briefing.js";

const frozen = JSON.parse(
  readFileSync(
    new URL("../../../../fixtures/rib-59d6895/oracle/briefing.json", import.meta.url),
    "utf8",
  ),
);
// SPI retired the rib's Today tiles, n-more count and ready lines; the rib's upgrade is in flight.
const { facts: _facts, more: _more, ready: _ready, ...current } = frozen;
const oracle = { ...current, environment: { ...current.environment, deployable: "no" } };
const briefing = BriefingSchema.parse(oracle);
const focus = briefing.focus[0];
const lane = briefing.environment.lanes[0];
if (!focus || !lane) throw new Error("The Briefing oracle must include focus and lanes");

const templateProjection = {
  forks: [],
  groups: [],
  batch: {
    state: "unavailable",
    verb: "sync-template",
    count: 0,
    targets: [],
    excludedUnread: 0,
  },
};

describe("Briefing contract", () => {
  it("round-trips the frozen rib Briefing without dropping fields", () => {
    expect(briefing).toEqual(oracle);
  });
  it.each(["facts", "more", "ready"])("rejects the retired %s field", (key) => {
    expect(BriefingSchema.safeParse({ ...briefing, [key]: frozen[key] }).success).toBe(false);
  });
  it("rejects an environment without its deployable state", () => {
    const { deployable: _deployable, ...environment } = briefing.environment;
    expect(BriefingSchema.safeParse({ ...briefing, environment }).success).toBe(false);
  });
  it("keeps an additive origin on base briefing items", () => {
    const withOrigin = { ...briefing, focus: [{ ...focus, origin: "upstream" }] };
    expect(BriefingSchema.parse(withOrigin)).toEqual(withOrigin);
  });
  it("keeps an additive age and blocks chip on base briefing items", () => {
    const withChips = {
      ...briefing,
      focus: [{ ...focus, age: "2h", blocks: { count: 3, text: "blocks 3" } }],
    };
    expect(BriefingSchema.parse(withChips)).toEqual(withChips);
  });
  it("keeps older Template move words valid and accepts rollout stages, gates and new words", () => {
    expect(TemplateProjectionSchema.parse(templateProjection)).toEqual(templateProjection);
    const current = {
      ...templateProjection,
      stages: [{ service: "legal", stage: "Review" }],
      gates: [{ service: "legal", gates: ["needs review"] }],
      move: {
        next: "review",
        headline: "Approve 1 template PR on GitHub",
        line: "0 of 1 approved",
        count: 1,
        forks: ["legal"],
        atLeast: false,
        status: { n: 1, word: "to do" },
      },
    };
    expect(TemplateProjectionSchema.parse(current)).toEqual(current);
    for (const word of [
      "to review",
      "to merge",
      "to dispatch",
      "not read",
      "waiting",
      "held",
    ] as const) {
      const next = {
        ...current,
        move: { ...current.move, status: { ...current.move.status, word } },
      };
      expect(TemplateProjectionSchema.parse(next)).toEqual(next);
    }
    const drawn = {
      ...current,
      move: { ...current.move, links: [{ label: "legal #110 files", url: "https://x/110" }] },
      status: { state: "rolling", since: "2026-12-09T02:00:00Z" },
      head: { sha: "abc1234", tag: "v2.0.0", ahead: 8 },
      target: { sha: "abc1233", label: "v2.0.0 +7" },
      lanes: { borrows: false, busy: 0, cap: null },
      changes: [{ step: "+7", title: "fix", reaches: [{ text: "workflows", tone: "hot" }] }],
      sections: [{ stage: "Review", note: "from v1.5.0 +11" }],
      rows: [
        { service: "legal", tag: { text: "from +6", reason: "own group", off: false } },
        { service: "file", mainRun: "not-read" },
      ],
    };
    expect(TemplateProjectionSchema.parse(drawn)).toEqual(drawn);
  });
  it.each([
    { borrows: true, busy: 0, cap: 4294967296 },
    { borrows: true, busy: 4294967296, cap: null },
  ])("bounds a Template projection's lanes: %o", (lanes) => {
    expect(TemplateProjectionSchema.safeParse({ ...templateProjection, lanes }).success).toBe(
      false,
    );
  });
  it("rejects a Template move whose count disagrees with its forks", () => {
    expect(
      TemplateProjectionSchema.safeParse({
        ...templateProjection,
        move: {
          next: "merge",
          headline: "Merge 2 approved template PRs",
          line: "All checks green",
          count: 2,
          forks: ["legal"],
          atLeast: false,
        },
      }).success,
    ).toBe(false);
  });
  it.each([
    { ...focus, blocks: { count: 0, text: "blocks 0" } },
    { ...focus, blocks: { count: 2 } },
    { ...focus, age: 2 },
    { ...focus, rung: 3 },
    { ...focus, origin: "gitlab" },
    { ...focus, cls: "OTHER" },
    { ...focus, cause: undefined },
    { ...focus, evidence: [{ label: "run", url: 42 }] },
    { ...focus, more: [{ label: "Plan", text: "Review", extra: true }] },
  ])("rejects a planted invalid focus item in focus and rest", (item) => {
    for (const key of ["focus", "rest"]) {
      expect(BriefingSchema.safeParse({ ...briefing, [key]: [item] }).success).toBe(false);
    }
  });
  it.each([
    { ...lane, id: "deploy" },
    { ...lane, extra: true },
    {
      ...lane,
      events: [{ id: "run", start: "yesterday", state: "running", label: "", detail: "" }],
    },
    {
      ...lane,
      events: [
        {
          id: "run",
          start: briefing.environment.from,
          state: "unknown",
          label: "",
          detail: "",
        },
      ],
    },
  ])("rejects a planted invalid environment lane", (invalid) => {
    expect(
      BriefingSchema.safeParse({
        ...briefing,
        environment: { ...briefing.environment, lanes: [invalid] },
      }).success,
    ).toBe(false);
  });
  it.each([
    { ...briefing, extra: true },
    { ...briefing, doctor: { ...briefing.doctor, extra: true } },
    { ...briefing, environment: { ...briefing.environment, deployable: "maybe" } },
    { ...briefing, horizon: { headline: "", extra: true } },
    {
      ...briefing,
      repositories: {
        ...briefing.repositories,
        template: { label: "", figure: "", sub: "", tone: "neutral", extra: true },
      },
    },
    {
      ...briefing,
      themes: [{ ...briefing.themes[0], certain: [{ fork: "", state: "", extra: true }] }],
    },
  ])("rejects unknown keys and invalid values in nested sections", (invalid) => {
    expect(BriefingSchema.safeParse(invalid).success).toBe(false);
  });
});

describe("since observation time", () => {
  it("requires asOf for stale rows", () => {
    expect(
      BriefingSchema.safeParse({
        ...briefing,
        since: { basis: "stale", from: briefing.environment.from, rows: [] },
      }).success,
    ).toBe(false);
    expect(
      BriefingSchema.safeParse({
        ...briefing,
        since: {
          basis: "stale",
          from: briefing.environment.from,
          asOf: briefing.environment.to,
          rows: [],
        },
      }).success,
    ).toBe(true);
  });
  it.each(["seen", "fallback", "history-short"])("forbids asOf for %s rows", (basis) => {
    const since = { basis, from: briefing.environment.from, rows: [] };
    expect(BriefingSchema.safeParse({ ...briefing, since }).success).toBe(true);
    expect(
      BriefingSchema.safeParse({ ...briefing, since: { ...since, asOf: briefing.environment.to } })
        .success,
    ).toBe(false);
  });
});

describe("Today count", () => {
  const member = (id: string, fork: string, station?: TodayMember["station"]): TodayMember => ({
    id,
    ids: [id],
    fork,
    ...(station ? { station } : {}),
    cause: "",
    effect: "",
    steps: [],
    evidence: { areas: [], attributed: "item", notRead: [] },
  });
  const line = (
    id: string,
    subject: string,
    members: TodayMember[],
    section: TodayLine["section"] = "waiting",
  ): TodayLine => ({
    id,
    section,
    subject,
    headline: subject,
    cause: "",
    effect: "",
    steps: [],
    members,
  });

  it.each([
    [
      "n forks",
      line(
        "group",
        "3 forks",
        ["a", "b", "c"].map((id) => member(id, id)),
      ),
      3,
    ],
    [
      "review rollout",
      line(
        "review",
        "2 forks",
        ["one", "two"].map((id) => member(`rollout:${id}`, id)),
      ),
      2,
    ],
    [
      "dispatch rollout",
      line(
        "dispatch",
        "Template",
        ["rollout:a"].map((id) => member(id, id)),
      ),
      1,
    ],
    [
      "security operation",
      line("security", "Security", [member("security:dependabot:fixture-library", "13 forks")]),
      1,
    ],
    ["port", line("port", "Upstream", [member("port", "fleet")]), 1],
    ["single fork", line("single", "partition", [member("main", "partition")]), 1],
  ])("counts %s as %i", (_name, row, expected) => {
    expect(todayCounts({ lines: [row] })).toEqual({
      total: expected,
      blocked: 0,
      waiting: expected,
    });
  });

  it("deduplicates a member on two lines and splits the remaining total by section", () => {
    const a = member("a", "a");
    const b = member("b", "b");
    const result = todayCounts({
      lines: [line("blocked", "1 fork", [a], "blocked"), line("waiting", "2 forks", [a, b])],
    });
    expect(result).toEqual({ total: 2, blocked: 1, waiting: 1 });
    expect(todayCounts({ lines: [] })).toEqual({ total: 0, blocked: 0, waiting: 0 });
  });

  it("counts in line order, so an operation's member on a later line is not counted again", () => {
    const shared = member("shared", "shared");
    expect(
      todayCounts({
        lines: [
          line("operation", "Template", [shared], "blocked"),
          line("fork", "1 fork", [shared]),
        ],
      }),
    ).toEqual({ total: 1, blocked: 1, waiting: 0 });
    expect(
      todayCounts({
        lines: [
          line("fork", "1 fork", [shared], "blocked"),
          line("operation", "Template", [shared]),
        ],
      }),
    ).toEqual({ total: 2, blocked: 1, waiting: 1 });
  });

  it.each([
    [
      "template status",
      {
        ...line("template", "Template", [member("rollout", "fleet")]),
        what: "Template sync",
        status: [{ n: 7, word: "to dispatch" }],
        forks: ["partition", "legal", "file", "search", "unit", "workflow", "indexer"],
      },
      7,
    ],
    [
      "provider operation",
      {
        ...line("provider", "12 forks", [member("port:search", "12 forks")]),
        what: "Provider changes",
        status: [{ n: 23, word: "to port" }],
        forks: ["search", "legal"],
      },
      1,
    ],
    [
      "cross-fork alert",
      {
        ...line("alert", "Security", [member("security:critical", "13 forks")]),
        what: "Alert",
        status: [{ n: 1, word: "critical" }],
        forks: ["partition", "search", "unit"],
      },
      1,
    ],
  ])("counts %s from row words", (_name, row, expected) => {
    expect(todayCounts({ lines: [row] })).toEqual({
      total: expected,
      blocked: 0,
      waiting: expected,
    });
  });

  it("keeps an old rollout's proven fork count when row words and tally are absent", () => {
    const old = line("waiting:rollout", "7 forks", [member("rollout", "fleet")]);
    expect(old).not.toHaveProperty("rollout");
    expect(old).not.toHaveProperty("status");
    expect(todayCounts({ lines: [old] }).total).toBe(7);
  });

  it("counts a fork thing with new row words once across lines", () => {
    const shared = member("same", "same");
    const words = {
      what: "Unknown",
      status: [{ n: 1, word: "to do" }],
      forks: ["same"],
    };
    expect(
      todayCounts({
        lines: [
          { ...line("one", "same", [shared]), ...words },
          { ...line("two", "same", [shared]), ...words },
        ],
      }).total,
    ).toBe(1);
  });

  it("recomputes one row's Status from the members left by a station filter", () => {
    const mixed = {
      ...line("mixed", "2 forks", [
        member("sync", "search", "sync"),
        member("integration", "legal", "integration"),
      ]),
      what: "Pull requests",
      status: [{ n: 2, word: "to review" }],
      forks: ["search", "legal"],
    };
    const [filtered] = fleetLines([mixed], "sync");
    expect(filtered).toMatchObject({
      members: [expect.objectContaining({ id: "sync" })],
      forks: ["search"],
      status: [{ n: 1, word: "to review" }],
    });
    expect(todayCounts({ lines: [filtered as TodayLine] }).total).toBe(1);
  });

  it("counts grouped and operation rows whole and under each station filter", () => {
    const group = line("group", "2 forks", [
      member("sync", "sync", "sync"),
      member("integration", "integration", "integration"),
    ]);
    const operation = line("operation", "Template", [
      member("rollout:one", "one", "template"),
      member("rollout:two", "two", "sync"),
    ]);
    expect(todayCounts({ lines: [group, operation] }).total).toBe(3);
    expect(todayCounts({ lines: fleetLines([group, operation], "sync") }).total).toBe(2);
    expect(todayCounts({ lines: fleetLines([group, operation], "integration") }).total).toBe(1);
    expect(todayCounts({ lines: fleetLines([group, operation], "template") }).total).toBe(1);
  });

  it("caps scheduled moving rows without cutting proven in-flight rows", () => {
    const row = (index: number, at?: string) => ({
      id: `moving-${index}`,
      label: "Main run",
      place: "line" as const,
      time: at ? at : "Now",
      ...(at ? { at } : {}),
      count: 1,
      names: ["partition"],
    });
    const summary = {
      canWait: [],
      moving: [row(0), row(1), row(2), row(3), row(4)],
      history: {
        basis: "fallback",
        from: "2026-11-16T00:00:00.000Z",
        rows: [],
      },
    };
    expect(TodaySummarySchema.safeParse(summary).success).toBe(true);
    expect(
      TodaySummarySchema.safeParse({
        ...summary,
        moving: [0, 1, 2, 3].map((index) =>
          row(index, `2026-11-${String(17 + index).padStart(2, "0")}T00:00:00.000Z`),
        ),
      }).success,
    ).toBe(false);
  });
});
