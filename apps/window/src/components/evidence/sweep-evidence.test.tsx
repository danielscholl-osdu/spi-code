// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import {
  AREAS,
  type AreaEnvelope,
  type AreaName,
  type Envelope,
  type InspectResult,
  type ReadRecord,
  type SweepProgress,
  SweepProgressSchema,
  SweepReasonCodeSchema,
  type SweepStatus,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { clockTime } from "../../time.js";
import { sweepSegment } from "../capsule/sweep.js";
import { applyContainerRules } from "../sweep/container-rules.test-helper.js";
import { midSweep } from "../sweep/test-helper.js";
import { EnvelopeBadge } from "./EnvelopeBadge.js";
import { EvidencePage } from "./EvidencePage.js";
import { SelectionEvidenceChip, SweepEvidence } from "./EvidenceTab.js";
import { readFork } from "./FailedReads.js";
import { expectEvidenceMarks, expectNoEvidenceMarks } from "./marks.test-helper.js";
import { SectionEvidence } from "./SectionEvidence.js";
import { SweepLine, type SweepLineSnapshot } from "./SweepLine.js";
import { AREA_NAMES, freshnessGlyph, sweepLine, sweepSources } from "./words.js";

const sweepSchedule = {
  sweepMs: 300_000,
  gitlabMs: 1_800_000,
  securityMs: 1_800_000,
  releasesMs: 3_600_000,
};

const now = Date.parse("2026-11-05T12:00:00Z");
const minutes = (n: number) => new Date(now - n * 60_000).toISOString();
const sweptAt = minutes(2);
const nextSyncAt = new Date(now + 3 * 3_600_000).toISOString();

type Change = Partial<Record<AreaName, Partial<Envelope>>>;
const areas = (change: Change = {}, base: Partial<Envelope> = {}): AreaEnvelope[] =>
  AREAS.map((area) => ({
    area,
    envelope: {
      source: area,
      state: "fresh",
      observedAt: sweptAt,
      completeness: { kind: "complete" },
      ...base,
      ...change[area],
    } as Envelope,
  }));
const cut = {
  state: "incomplete",
  completeness: { kind: "cut", reason: "job_log_char_limit", read: 48_000, total: 71_250 },
} as const;
const snapshot = (list: AreaEnvelope[]): SweepLineSnapshot & { reads: ReadRecord[] } => ({
  areas: list,
  provenance: [],
  sweptAt,
  briefing: { nextSyncAt },
  reads: [],
});

const sourceRows = (container: Element) =>
  [
    ...container.querySelectorAll(
      '[aria-label="Sources"] .sweep-row, [aria-label="More sources"] .sweep-row',
    ),
  ].map((row) => [
    row.querySelector(".sweep-name")?.textContent,
    row.getAttribute("data-tone"),
    row.querySelector(".sweep-outcome")?.textContent,
  ]);

const failedRows = (container: Element) => [
  ...container.querySelectorAll<HTMLElement>('ul[aria-label="Failed reads"] .evidence-failure'),
];

async function render(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  return {
    container,
    rows: (label: string) =>
      [...container.querySelectorAll(`table[aria-label="${label}"] tr`)].map((row) => [
        row.querySelector("th")?.textContent,
        row.querySelector("td[data-state]")?.getAttribute("data-state"),
        row.querySelector("td:last-child")?.textContent,
      ]),
    async cleanup() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

it.each([
  ["fresh", areas(), "all fresh", "fresh"],
  [
    "failed",
    areas({ github: { state: "failed" }, runs: { state: "stale" }, security: cut }),
    "1 area failed · 1 incomplete · 1 stale",
    "bad",
  ],
  ["cut", areas({ security: cut }), "1 area incomplete", "warn"],
  [
    "stale",
    areas({ radar: { state: "stale" }, upstream: { state: "stale" } }),
    "2 areas stale",
    "warn",
  ],
  ["all-inferred", areas({}, { inferred: true }), "inferred", "inferred"],
  ["one-inferred", areas({ fleet: { inferred: true } }), "all fresh", "fresh"],
  [
    "stale and all inferred",
    areas({ auth: { state: "stale" } }, { inferred: true }),
    "1 area stale · inferred",
    "warn",
  ],
  ["unread", areas().filter(({ area }) => area !== "details"), "1 area not read yet", "muted"],
] as const)(
  "says the %s sweep in the Evidence sentence with the worst tone",
  async (_, list, text, tone) => {
    const sources = sweepSources(snapshot([...list])).map(({ envelope }) => envelope);
    expect(sweepLine({ sources })).toEqual({ text, tone });
  },
);

it.each([
  ["fresh", areas(), "", "all areas read", "fresh"],
  [
    "failed, incomplete and stale",
    areas({
      github: { state: "failed" },
      security: { state: "incomplete" },
      runs: { state: "stale" },
    }),
    " · 3",
    "1 failed, 1 incomplete, 1 stale",
    "bad",
  ],
  ["cut", areas({ security: cut }), " · 1", "1 incomplete", "warn"],
  [
    "two failed reads",
    areas({ github: { state: "failed" }, runs: { state: "failed" } }),
    " · 2",
    "2 failed",
    "bad",
  ],
  ["two cut reads", areas({ github: cut, security: cut }), " · 2", "2 incomplete", "warn"],
  [
    "three incomplete reads",
    areas({
      github: { state: "incomplete" },
      runs: { state: "incomplete" },
      security: { state: "incomplete" },
    }),
    " · 3",
    "3 incomplete",
    "warn",
  ],
  [
    "two stale reads",
    areas({ upstream: { state: "stale" }, radar: { state: "stale" } }),
    " · 2",
    "2 stale",
    "warn",
  ],
  [
    "incomplete and stale",
    areas({ security: { state: "incomplete" }, runs: { state: "stale" } }),
    " · 2",
    "1 incomplete, 1 stale",
    "warn",
  ],
  [
    "cut and other incomplete reads counted together",
    areas({
      github: { state: "failed" },
      security: cut,
      upstream: { state: "incomplete" },
      runs: { state: "stale" },
    }),
    " · 4",
    "1 failed, 2 incomplete, 1 stale",
    "bad",
  ],
  [
    "a failed cut read counted once",
    areas({ security: { ...cut, state: "failed" } }),
    " · 1",
    "1 failed",
    "bad",
  ],
  ["unread", areas().filter(({ area }) => area !== "details"), "", "1 not read yet", "muted"],
  [
    "two unread areas",
    areas({ auth: { state: "unread" }, details: { state: "unread" } }),
    "",
    "2 not read yet",
    "muted",
  ],
  [
    "mixed multi-count states",
    areas({
      runs: { state: "failed" },
      approvals: { state: "failed" },
      github: cut,
      security: cut,
      template: { state: "incomplete" },
      upstream: { state: "stale" },
      radar: { state: "stale" },
      auth: { state: "unread" },
      details: { state: "unread" },
    }),
    " · 7",
    "2 failed, 3 incomplete, 2 stale, 2 not read yet",
    "bad",
  ],
  ["all inferred", areas({}, { inferred: true }), "", "all areas read · inferred", "inferred"],
] as const)(
  "shows a compact %s freshness field with a matching worst tone and named counts",
  async (_, list, tail, counts, tone) => {
    const body = snapshot([...list]);
    const sources = sweepSources(body).map(({ envelope }) => envelope);
    const name = `Swept ${clockTime(sweptAt)} · ${counts}`;
    expect(freshnessGlyph({ sources, sweptAt })).toMatchObject({ text: name, tail, tone });
    const capsule = tone === "bad" || tone === "warn" ? tone : "fine";
    const segment = sweepSegment(body, null, null, Date.now());
    expect(segment).toMatchObject({
      tone: capsule,
      icon: capsule === "fine" ? "refresh" : "alert",
      sentence: [`Last read ${clockTime(sweptAt)}`, counts.replace(/^all areas read(?: · )?/, "")]
        .filter(Boolean)
        .join(" · "),
    });
    expect(segment.text === undefined).toBe(capsule === "fine");
    const onOpen = vi.fn();
    const view = await render(<SweepLine snapshot={body} onOpen={onOpen} />);
    try {
      const line = view.container.querySelector<HTMLButtonElement>("[data-sweep-line]");
      expect(line?.querySelector("[data-sweep-display]")?.textContent).toBe(
        `${clockTime(sweptAt)}${tail}`,
      );
      expect(line?.getAttribute("data-tone")).toBe(tone);
      expect(
        document.getElementById(line?.getAttribute("aria-labelledby") ?? "")?.textContent,
      ).toBe(name);
      expect(line?.title).toBe(name);
      expect(line?.getAttribute("data-field")).toBe("freshness");
      expect(line?.querySelector(".evidence-dot")?.getAttribute("data-tone")).toBe(tone);
      await act(async () => line?.click());
      expect(onOpen).toHaveBeenCalledOnce();
    } finally {
      await view.cleanup();
    }
  },
);

it.each([
  ["eleven fresh areas", areas(), "release lines read failed", " · 1"],
  [
    "a stale area",
    areas({ runs: { state: "stale" } }),
    "1 area stale · release lines read failed",
    " · 2",
  ],
] as const)(
  "names a failed supplemental source apart from the area counts beside %s, worst tone kept",
  async (_, list, text, glyph) => {
    const releases: Envelope = {
      source: "releases",
      state: "failed",
      completeness: { kind: "complete" },
    };
    const body = {
      ...snapshot([...list]),
      briefing: { nextSyncAt: sweptAt },
      provenance: [
        {
          path: "/releases/lines/0",
          areas: ["fleet" as const],
          envelope: { ...releases, state: "fresh", observedAt: sweptAt } as Envelope,
        },
        { path: "/releases/lines/1", areas: ["fleet" as const], envelope: releases },
      ],
    };
    const sources = sweepSources(body);
    expect(sources.at(-1)).toMatchObject({ key: "releases", name: "Release lines" });
    expect(sweepLine({ sources: sources.map(({ envelope }) => envelope) })).toEqual({
      text,
      tone: "bad",
    });
    const view = await render(<SweepLine snapshot={body} onOpen={() => {}} />);
    try {
      const line = view.container.querySelector("[data-sweep-line]");
      expect(line?.querySelector("[data-sweep-display]")?.textContent).toBe(
        `${clockTime(sweptAt)}${glyph}`,
      );
      expect(line?.getAttribute("data-tone")).toBe("bad");
    } finally {
      await view.cleanup();
    }
  },
);

it.each([
  [
    "an item read worse than its area",
    { kind: "cut", reason: "page_limit", read: 60, total: 471 },
    "incomplete",
  ],
  ["an item read no worse than its area", { kind: "complete" }, "fresh"],
] as const)("lists each source once, %s", (_, completeness, state) => {
  const runs = {
    source: "runs",
    state: completeness.kind === "cut" ? "incomplete" : "fresh",
    observedAt: sweptAt,
    completeness,
  } as Envelope;
  const body = {
    ...snapshot(areas()),
    provenance: [{ path: "/forks/0/runs", areas: ["runs" as const], envelope: runs }],
  };
  const sources = sweepSources(body);
  expect(sources.filter(({ key }) => key === "runs")).toHaveLength(1);
  expect(sources.find(({ key }) => key === "runs")?.envelope.state).toBe(state);
  expect(sources).toHaveLength(11);
});

it("waits in muted words before the first sweep", async () => {
  const view = await render(<SweepLine snapshot={null} onOpen={() => {}} />);
  try {
    const line = view.container.querySelector("[data-sweep-line]");
    expect(line?.querySelector("[data-sweep-display]")?.textContent).toBe(
      "waiting for the first sweep",
    );
    expect(line?.getAttribute("data-tone")).toBe("muted");
  } finally {
    await view.cleanup();
  }
});

it("lists every source of the sweep once in plain words with state, age and completeness", async () => {
  const sweep: SweepStatus = {
    remaining: 1_234,
    floor: 500,
    resetAt: new Date(now + 40 * 60_000).toISOString(),
    deferredAreas: [{ area: "security", reason: "budget_floor" }],
    nextSweepAt: null,
    schedule: sweepSchedule,
    lastSweep: null,
  };
  const body = {
    ...snapshot(
      areas({
        github: { state: "failed", observedAt: minutes(25) },
        runs: { state: "stale", observedAt: minutes(23) },
        security: { ...cut, observedAt: minutes(5) },
      }).filter(({ area }) => area !== "details"),
    ),
    reads: [
      {
        source: "gitlab",
        object: "osdu/platform/system/partition",
        observedAt: minutes(1),
        completeness: { kind: "complete" },
        failure: "http_502",
        retainedFrom: minutes(30),
      },
      {
        source: "github",
        object: "Azure/osdu-spi-partition",
        observedAt: minutes(1),
        completeness: { kind: "complete" },
      },
    ] satisfies ReadRecord[],
  };
  const view = await render(<SweepEvidence snapshot={body} sweep={sweep} now={now} />);
  try {
    const sweepView = view.container.querySelector('[data-evidence="sweep"]');
    expect(sweepView?.querySelector(".evidence-line")?.textContent).toBe(
      "1 area failed · 1 incomplete · 1 stale · 1 not read yet",
    );
    expect(view.container.querySelector("table[aria-label='Areas']")).toBeNull();
    const rows = sourceRows(view.container);
    expect(rows.map(([name]) => name)).toEqual(AREAS.map((area) => AREA_NAMES[area]));
    expect(rows.map(([name]) => name)).toContain("GitHub issues and PRs");
    const row = (area: AreaName) => rows[AREAS.indexOf(area)];
    expect(row("github")).toEqual([
      "GitHub issues and PRs",
      "bad",
      "read failed, showing data from 25\u00a0min ago",
    ]);
    expect(row("runs")?.slice(1)).toEqual(["warn", "stale, last read 23\u00a0min ago, complete"]);
    expect(row("security")?.slice(1)).toEqual([
      "warn",
      "cut, last read 5\u00a0min ago, 48,000 of 71,250 read",
    ]);
    expect(row("details")?.slice(1)).toEqual(["wait", "not read yet"]);
    expect(row("fleet")?.slice(1)).toEqual(["ok", "fresh, complete"]);
    expect(failedRows(view.container).map((row) => row.textContent)).toEqual([
      "✕Upstream GitLabGitLab unavailable · partition",
    ]);
    expect(
      failedRows(view.container)[0]?.querySelector("[title]")?.getAttribute("title"),
    ).toContain("http_502");
    expect(sweepView?.textContent).not.toContain("http 502");
  } finally {
    await view.cleanup();
  }
  const empty = await render(<SweepEvidence snapshot={null} sweep={null} now={now} />);
  try {
    expect(empty.container.textContent).toContain("Waiting for the first sweep.");
  } finally {
    await empty.cleanup();
  }
});

it.each([
  ["before the first sweep", null],
  ["after a sweep", "swept"],
] as const)("shows no API budget on the Evidence page %s", async (_, swept) => {
  const sweep: SweepStatus = {
    remaining: 1_234,
    floor: 500,
    resetAt: new Date(now + 40 * 60_000).toISOString(),
    deferredAreas: [{ area: "security", reason: "budget_floor" }],
    nextSweepAt: null,
    schedule: sweepSchedule,
    lastSweep: null,
  };
  const body = swept ? { ...snapshot(areas()), briefing: { nextSyncAt, lines: [] } } : null;
  const view = await render(
    <EvidencePage route={{ kind: "evidence" }} snapshot={body} sweep={sweep} now={now} />,
  );
  try {
    const page = view.container.querySelector("[data-evidence-page]");
    expect(page?.querySelector('[data-evidence="sweep"]')).not.toBeNull();
    expect(page?.querySelector("[data-budget], [data-deferred]")).toBeNull();
    expect(page?.textContent).not.toMatch(/budget|requests left|reserve|waits for the next sweep/i);
  } finally {
    await view.cleanup();
  }
});

it("leaves out the kicker and an empty Failed reads", async () => {
  const sweep: SweepStatus = {
    remaining: 4_800,
    floor: 500,
    resetAt: new Date(now - 60_000).toISOString(),
    deferredAreas: [],
    nextSweepAt: null,
    schedule: sweepSchedule,
    lastSweep: null,
  };
  const view = await render(<SweepEvidence snapshot={snapshot(areas())} sweep={sweep} now={now} />);
  try {
    const article = view.container.querySelector('[data-evidence="sweep"]') as HTMLElement;
    expect(article.querySelector(".inspector-kicker")).toBeNull();
    expect([...article.querySelectorAll("h3")].map((h) => h.textContent)).toEqual(["Sources"]);
    expect(failedRows(article)).toHaveLength(0);
  } finally {
    await view.cleanup();
  }
  const empty = await render(<SweepEvidence snapshot={null} sweep={null} now={now} />);
  try {
    expect(empty.container.querySelector(".inspector-kicker")).toBeNull();
  } finally {
    await empty.cleanup();
  }
});

const coreCut = (reason: string, read: number, total: number, at: string): Partial<Envelope> => ({
  state: "incomplete",
  observedAt: at,
  completeness: { kind: "cut", reason, read, total },
});
const firstSweep = () => ({
  ...snapshot(
    areas({
      lifecycle: coreCut("Job log character limit", 64_000, 92_438, minutes(6)),
      radar: coreCut(
        "14 reads cut in entitlements, file, partition: GitLab omitted oversized or collapsed classification hunks",
        1_607,
        1_696,
        minutes(5),
      ),
    }),
  ),
  provenance: [
    {
      path: "/releases/lines/0",
      areas: ["fleet" as const],
      envelope: {
        source: "releases",
        state: "fresh",
        observedAt: minutes(3),
        completeness: { kind: "complete" },
      } as Envelope,
    },
  ],
  reads: [
    {
      source: "gitlab",
      object: "osdu/platform/system/partition",
      observedAt: minutes(4),
      completeness: { kind: "complete" },
      failure: "http_502",
    },
  ] satisfies ReadRecord[],
});
// The committed sweep began before the snapshot it wrote.
const ran = (seconds: number) => new Date(Date.parse(minutes(10)) + seconds * 1000).toISOString();
const committed = () =>
  SweepProgressSchema.parse({
    sweep: "sweep-1",
    startedAt: ran(0),
    first: true,
    usualMs: null,
    outcome: "committed",
    nextAttemptAt: null,
    sources: [...AREAS, "releases"].map((source, index) =>
      source === "lifecycle" || source === "radar"
        ? {
            source,
            state: "cut",
            startedAt: ran(index),
            endedAt: ran(index + 1),
            code: "limit",
            reason: "GitLab omitted oversized or collapsed classification hunks",
            incomplete: { count: 2, total: 9 },
          }
        : { source, state: "read", startedAt: ran(index), endedAt: ran(index + 1) },
    ),
  });
const NAMES = [...AREAS.map((area) => AREA_NAMES[area]), "Release lines"];

it.each(["signin", "timeout", "save", "cancelled"] as const)(
  "shows a stopped first sweep without a snapshot in Evidence: %s",
  async (code) => {
    const retryAt = new Date(now + 5 * 60_000).toISOString();
    const progress = SweepProgressSchema.parse({
      ...midSweep(),
      sources: [{ source: "runs", state: "reading", startedAt: minutes(1) }],
      ...(code === "cancelled"
        ? { outcome: "cancelled" }
        : {
            outcome: "failed",
            code,
            failure: "The read stopped.",
            ...(code === "save" ? {} : { source: "runs" }),
            nextAttemptAt: retryAt,
          }),
    });
    const onRequestSweep = vi.fn();
    const onOpenSettings = vi.fn();
    const view = await render(
      <SweepEvidence
        snapshot={null}
        sweep={{
          remaining: null,
          resetAt: null,
          deferredAreas: [],
          nextSweepAt: retryAt,
          schedule: sweepSchedule,
          lastSweep: null,
        }}
        progress={progress}
        onRequestSweep={onRequestSweep}
        onOpenSettings={onOpenSettings}
        now={now}
      />,
    );
    try {
      expect(view.container.querySelector("h2")?.textContent).toBe("The first sweep stopped.");
      const reason = view.container.querySelector(".today-first-sub");
      expect(reason?.textContent).toContain(
        code === "cancelled" ? "The sweep was cancelled." : "The read stopped.",
      );
      expect(reason?.querySelector("time")?.dateTime).toBe(retryAt);
      expect(view.container.textContent).not.toContain("Waiting for the first sweep");
      expect(view.container.querySelectorAll(".sweep-row")).toHaveLength(1);
      const actions = [
        ...view.container.querySelectorAll<HTMLButtonElement>(".today-first-actions button"),
      ];
      expect(actions.map((action) => action.textContent)).toEqual(
        code === "signin" ? ["Try again", "Open Settings"] : ["Try again"],
      );
      await act(async () => actions[0]?.click());
      expect(onRequestSweep).toHaveBeenCalledOnce();
      if (code === "signin") {
        await act(async () => actions[1]?.click());
        expect(onOpenSettings).toHaveBeenCalledOnce();
      }
    } finally {
      await view.cleanup();
    }
  },
);

it.each(["failed", "cancelled"] as const)(
  "never promises an expired next attempt for a %s first sweep in Evidence",
  async (outcome) => {
    const progress = SweepProgressSchema.parse({
      ...midSweep(),
      sources: [],
      outcome,
      ...(outcome === "failed"
        ? { code: "timeout", failure: "GitHub did not answer in time.", nextAttemptAt: minutes(1) }
        : {}),
    });
    const view = await render(
      <SweepEvidence
        snapshot={null}
        sweep={{
          remaining: null,
          resetAt: null,
          deferredAreas: [],
          nextSweepAt: minutes(1),
          schedule: sweepSchedule,
          lastSweep: null,
        }}
        progress={progress}
        now={now}
      />,
    );
    try {
      expect(view.container.querySelector("h2")?.textContent).toBe("The first sweep stopped.");
      expect(view.container.querySelector(".today-first-sub time")).toBeNull();
      expect(view.container.querySelector(".today-first-sub")?.textContent).not.toContain(
        "tries again at",
      );
    } finally {
      await view.cleanup();
    }
  },
);

it("shows a new first sweep's live progress in Evidence before any snapshot", async () => {
  const view = await render(
    <SweepEvidence snapshot={null} sweep={null} progress={midSweep()} now={now} />,
  );
  try {
    expect(view.container.querySelector("h2")?.textContent).toBe(
      "First sweep is reading the program.",
    );
    expect(view.container.querySelectorAll(".sweep-row")).toHaveLength(12);
    expect(view.container.querySelector(".sweep-meta")).not.toBeNull();
    expect(view.container.querySelector(".today-first-actions")).toBeNull();
    expect(view.container.textContent).not.toContain("Waiting for the first sweep");
  } finally {
    await view.cleanup();
  }
});

it.each([true, false])(
  "keeps last-read hours inseparable in 360 px Evidence with a retained list: %s",
  async (retained) => {
    const body = firstSweep();
    const list = committed();
    const resumeAt = new Date(now + 10 * 60_000).toISOString();
    list.sources = list.sources.map((source) =>
      source.source === "details"
        ? {
            source: "details",
            state: "deferred",
            code: "budget",
            reason: "GitHub budget is low.",
            resumeAt,
          }
        : source,
    );
    const view = await render(
      <SweepEvidence
        snapshot={{
          ...body,
          areas: areas({ details: { observedAt: minutes(60) } }),
        }}
        sweep={null}
        completed={retained ? list : null}
        now={now}
      />,
    );
    view.container.style.width = "360px";
    try {
      const outcome = view.container.querySelector(
        '.sweep-row[data-source="details"] .sweep-outcome',
      )?.textContent;
      expect(outcome).toContain("last read 1\u00a0h ago");
      expect(outcome).not.toMatch(/\d[ \t]+h\b/);
      if (retained)
        expect(outcome).toBe(
          `waits for GitHub budget · after ${clockTime(resumeAt, { now, hint: false })} · last read 1\u00a0h ago`,
        );
    } finally {
      await view.cleanup();
    }
  },
);

it.each([
  ["after the first sweep", committed()],
  ["after a relaunch, with no list kept", null],
] as const)(
  "shows each source once in window words %s, a last read only when older than the sweep, then failed reads",
  async (_, list) => {
    const body = firstSweep();
    const sweep: SweepStatus = {
      remaining: 4_800,
      floor: 500,
      resetAt: null,
      deferredAreas: [],
      nextSweepAt: null,
      schedule: sweepSchedule,
      lastSweep: null,
    };
    const view = await render(
      <SweepEvidence snapshot={body} sweep={sweep} completed={list} now={now} />,
    );
    try {
      const article = view.container.querySelector('[data-evidence="sweep"]') as HTMLElement;
      const rows = sourceRows(article);
      expect(rows.map(([name]) => name).sort()).toEqual([...NAMES].sort());
      const sourceSection = article.querySelector('section[aria-label="Sources"]');
      for (const name of NAMES)
        expect(sourceSection?.textContent?.split(name).length, name).toBe(2);
      const older = new Set(["Stack lifecycle runs", "Upstream radar", "Release lines"]);
      for (const [name, , outcome] of rows)
        if (older.has(name ?? ""))
          expect(outcome, name ?? "").toMatch(/last read \d+\u00a0min ago/);
        else expect(outcome, name ?? "").not.toContain("last read");
      expect(article.textContent).not.toMatch(/GitLab omitted|Job log character limit|hunks/);
      expect(article.querySelector("table[aria-label='Areas']")).toBeNull();
      expect([...article.querySelectorAll("h3")].map((h) => h.textContent)).toEqual([
        "Sources",
        "Failed reads",
      ]);
      expect(failedRows(article)).toHaveLength(1);
    } finally {
      await view.cleanup();
    }
  },
);

const recorded1119 = JSON.parse(
  readFileSync("apps/window/src/components/evidence/fixtures/sweep-1119.json", "utf8"),
) as {
  now: string;
  snapshot: unknown;
  progress: unknown;
};
const sweep1119 = () => {
  const view = ViewSnapshotSchema.shape;
  const body = recorded1119.snapshot as SweepLineSnapshot & { reads: ReadRecord[] };
  return {
    body: {
      ...body,
      areas: view.areas.parse(body.areas),
      provenance: view.provenance.parse(body.provenance),
    },
    list: SweepProgressSchema.parse(recorded1119.progress),
    now: Date.parse(recorded1119.now),
  };
};

it("keeps not-due sources neutral and says a read reused older data, in the 11:19 sweep", async () => {
  const { body, list, now: at } = sweep1119();
  const view = await render(
    <SweepEvidence snapshot={body} sweep={null} completed={list} now={at} />,
  );
  try {
    const article = view.container.querySelector('[data-evidence="sweep"]') as HTMLElement;
    expect(article.querySelector(".evidence-line")?.textContent).toBe("2 areas incomplete");
    expect(sourceRows(article)).toEqual([
      ["Sign-in", "ok", "read · 2\u00a0s"],
      ["Fleet membership", "ok", "read · <1\u00a0s · cached from 14\u00a0min ago"],
      ["GitHub issues and PRs", "ok", "read · 9\u00a0s"],
      ["Workflow runs", "ok", "read · 14\u00a0s · cached from 14\u00a0min ago"],
      ["Run approvals", "ok", "read · 6\u00a0s"],
      [
        "Stack lifecycle runs",
        "warn",
        "read · 3\u00a0s · 1 job log cut short; rest read · cached from 13\u00a0min ago",
      ],
      ["Template", "ok", "read · <1\u00a0s · cached from 13\u00a0min ago"],
      ["Run details", "ok", "read · <1\u00a0s · cached from 8\u00a0min ago"],
      ["Upstream GitLab", "idle", "not due · last read 13\u00a0min ago"],
      [
        "Upstream radar",
        "warn",
        "not due · 14 diffs cut short; rest read · last read 13\u00a0min ago",
      ],
      ["Security alerts", "idle", "not due · last read 11\u00a0min ago"],
      ["Release lines", "idle", "not due · last read 11\u00a0min ago"],
    ]);
    expect(
      [...article.querySelectorAll(".sweep-segment")].map((s) => s.getAttribute("data-tone")),
    ).toEqual(["ok", "ok", "ok", "ok", "ok", "warn", "ok", "ok", "idle", "warn", "idle", "idle"]);
  } finally {
    await view.cleanup();
  }
});

it("splits the Evidence page's sources into read this sweep and not, a cut read never checked", async () => {
  const { body, list, now: at } = sweep1119();
  const cut = { kind: "cut", reason: "page_limit", read: 60, total: 471 } as const;
  const areas = body.areas.map((entry) =>
    entry.area === "runs"
      ? {
          ...entry,
          envelope: { ...entry.envelope, state: "incomplete", completeness: cut } as Envelope,
        }
      : entry,
  );
  const view = await render(
    <SweepEvidence snapshot={{ ...body, areas }} sweep={null} completed={list} now={at} observed />,
  );
  try {
    const article = view.container.querySelector('[data-evidence="sweep"]') as HTMLElement;
    const group = (label: string) =>
      [...article.querySelectorAll(`ul[aria-label="${label}"] .sweep-row`)].map((row) => [
        row.getAttribute("data-source"),
        row.querySelector(".sweep-mark")?.textContent,
        row.querySelector(".sweep-outcome")?.textContent,
      ]);
    expect(group("Read this sweep").map(([source]) => source)).toEqual([
      "auth",
      "fleet",
      "github",
      "runs",
      "approvals",
      "lifecycle",
      "template",
      "details",
    ]);
    expect(
      group("Read this sweep")
        .find(([source]) => source === "runs")
        ?.slice(1),
    ).toEqual(["⚠", expect.stringMatching(/60 of 471 read/)]);
    const carried = group("Not read this sweep");
    expect(carried.map(([source]) => source)).toEqual([
      "upstream",
      "radar",
      "security",
      "releases",
    ]);
    expect(carried.every(([, , outcome]) => /^last read \d\d:\d\d/.test(outcome ?? ""))).toBe(true);
    expect(article.querySelector(".evidence-band [data-caveat=runs]")?.textContent).toBe(
      "⚠Workflow runs was read only in part: 60 of 471; items from it may be missing.",
    );
  } finally {
    await view.cleanup();
  }
});

it.each([
  [
    false,
    ["details"],
    [
      "auth",
      "fleet",
      "github",
      "runs",
      "approvals",
      "lifecycle",
      "template",
      "upstream",
      "radar",
      "security",
      "releases",
    ],
  ],
  [true, [], []],
] as const)(
  "puts a deferred source under not read this sweep, and keeps a first sweep (%s) in one list in sweep order",
  async (first, notRead, read) => {
    const { body, now: at } = sweep1119();
    const begun = midSweep({ first });
    const list = {
      ...begun,
      outcome: "committed",
      sources: begun.sources.map((source) =>
        source.source === "radar"
          ? { source: "radar", state: "skipped", reason: "not due" }
          : source.state === "reading" || source.state === "waiting"
            ? {
                source: source.source,
                state: "read",
                startedAt: begun.startedAt,
                endedAt: begun.startedAt,
              }
            : source,
      ),
    } as SweepProgress;
    const view = await render(
      <SweepEvidence snapshot={body} sweep={null} completed={list} now={at} observed />,
    );
    try {
      const article = view.container.querySelector('[data-evidence="sweep"]') as HTMLElement;
      const keys = (label: string) =>
        [...article.querySelectorAll(`ul[aria-label="${label}"] .sweep-row`)].map((row) =>
          row.getAttribute("data-source"),
        );
      if (first) {
        expect(keys("Sources")).toEqual(list.sources.map(({ source }) => source));
        expect(keys("Read this sweep")).toEqual([]);
      } else {
        expect(keys("Read this sweep")).toEqual(read.filter((key) => key !== "radar"));
        expect(keys("Not read this sweep")).toEqual([...notRead, "radar"]);
      }
    } finally {
      await view.cleanup();
    }
  },
);

it.each([
  [
    "the sweep that supplied the snapshot",
    -60_000,
    "warn",
    "⚠Template was read only in part; items from it may be missing.",
  ],
  [
    "a later sweep that never saved",
    60_000,
    "bad",
    "✕Template read failed; items from it may be missing.",
  ],
] as const)(
  "words and tones a failed read partial in the band only from %s",
  async (_, offset, tone, band) => {
    const { body, now: at } = sweep1119();
    const areas = body.areas.map((entry) =>
      entry.area === "template"
        ? {
            ...entry,
            envelope: {
              source: "template",
              state: "failed",
              completeness: { kind: "complete" },
            } as Envelope,
          }
        : entry,
    );
    const progress = {
      ...midSweep({
        first: false,
        startedAt: new Date(Date.parse(body.sweptAt) + offset).toISOString(),
      }),
      outcome: "failed",
      code: "timeout",
      failure: "GitLab did not answer in time.",
      source: "radar",
      nextAttemptAt: null,
    } as SweepProgress;
    const view = await render(
      <SweepEvidence
        snapshot={{ ...body, areas }}
        sweep={null}
        progress={progress}
        now={at}
        observed
      />,
    );
    try {
      expect(
        view.container.querySelector(".evidence-band [data-caveat=template]")?.textContent,
      ).toBe(band);
      expect(view.container.querySelector(".evidence-band")?.getAttribute("data-tone")).toBe(tone);
    } finally {
      await view.cleanup();
    }
  },
);

it.each([
  ["failed", "bad", "not due · last read failed · showing data from 13\u00a0min ago"],
  ["incomplete", "warn", "not due · last read cut short · last read 13\u00a0min ago"],
  ["stale", "warn", "not due · stale, last read 13\u00a0min ago"],
] as const)(
  "tones a not-due source by its last read when that read %s",
  async (state, tone, outcome) => {
    const { body, list, now: at } = sweep1119();
    const areas = body.areas.map((entry) =>
      entry.area === "upstream"
        ? { ...entry, envelope: { ...entry.envelope, state } as Envelope }
        : entry,
    );
    const view = await render(
      <SweepEvidence snapshot={{ ...body, areas }} sweep={null} completed={list} now={at} />,
    );
    try {
      const upstream = sourceRows(view.container).find(([name]) => name === "Upstream GitLab");
      expect(upstream?.slice(1)).toEqual([tone, outcome]);
    } finally {
      await view.cleanup();
    }
  },
);

it("adds no last read to a listed source whose area has not been read yet", async () => {
  const body = firstSweep();
  const view = await render(
    <SweepEvidence
      snapshot={{ ...body, areas: body.areas.filter(({ area }) => area !== "approvals") }}
      sweep={null}
      completed={committed()}
      now={now}
    />,
  );
  try {
    const outcome = view.container.querySelector(
      '.sweep-row[data-source="approvals"] .sweep-outcome',
    )?.textContent;
    expect(outcome).toMatch(/^read · \d+\u00a0s$/);
  } finally {
    await view.cleanup();
  }
});

it("keeps every source name on one line in a 360 px panel, two columns and no table", async () => {
  const style = document.createElement("style");
  style.textContent = [
    "apps/window/src/components/sweep/sweep.css",
    "apps/window/src/components/evidence/evidence.css",
  ]
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  document.head.append(style);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    let node: HTMLElement | null = this;
    while (node && !node.style.width) node = node.parentElement;
    const w = Number.parseFloat(node?.style.width ?? "") || 0;
    return { x: 0, y: 0, left: 0, top: 0, right: w, bottom: 0, width: w, height: 0 } as DOMRect;
  });
  const frame = document.createElement("div");
  frame.style.cssText = "container-type: inline-size; width: 1440px";
  const panel = document.createElement("aside");
  panel.style.width = "360px";
  frame.append(panel);
  document.body.append(frame);
  const root = createRoot(panel);
  try {
    for (const list of [committed(), null]) {
      await act(async () =>
        root.render(
          <SweepEvidence
            snapshot={{
              ...firstSweep(),
              reads: ["storage", "indexer", "search", "workflow", "indexer-queue"].map((service) =>
                failedRead(`Azure/osdu-spi-${service}`),
              ),
            }}
            sweep={null}
            completed={list}
            now={now}
          />,
        ),
      );
      applyContainerRules(style.sheet as CSSStyleSheet);
      expect(panel.querySelectorAll(".sweep-row")).toHaveLength(NAMES.length);
      const rows = [...panel.querySelectorAll<HTMLElement>(".sweep-row, .evidence-failure")];
      expect(rows).toHaveLength(NAMES.length + 1);
      for (const row of rows) {
        expect(getComputedStyle(row).gridTemplateColumns).toBe("16px minmax(0, 1fr)");
        const what = row.querySelector(".sweep-what");
        if (what) expect(getComputedStyle(what).display).toBe("none");
      }
      expect(panel.querySelector('table[aria-label="Failed reads"]')).toBeNull();
      expect(
        getComputedStyle(failedRows(panel)[0]?.querySelector(".sweep-outcome") as Element)
          .gridColumn,
      ).toBe("2");
      for (const table of panel.querySelectorAll("table"))
        for (const name of NAMES) expect(table.textContent).not.toContain(name);
    }
  } finally {
    await act(async () => root.unmount());
    frame.remove();
    style.remove();
    vi.restoreAllMocks();
  }
});

const gatewayFailure =
  "gh api graphql: GitHub answered HTTP 504 twice (54881 bytes of HTML, a gateway error rather than a GraphQL reply)";
const failedRead = (object: string, failure = gatewayFailure, source = "github"): ReadRecord => ({
  source,
  object,
  observedAt: minutes(1),
  completeness: { kind: "complete" },
  failure,
});

// Literal read sources in core's collect/* and sweep/{areas,sweeper}, plus repo-backed reads.
it.each([
  ...AREAS.map((source) => [source, AREA_NAMES[source], ""]),
  ["releases", "Release lines", ""],
  ["gh", "Sign-in", ""],
  ["glab", "Sign-in", ""],
  ["gitlab", "Upstream GitLab", ""],
  ["file", "Fleet membership", ""],
  ["github-releases", "Release lines", ""],
  ["github-created", "Release lines", ""],
  ["github-pins", "Release lines", ""],
  ["persist", "Local state", ""],
  ["ledger-state", "Local state", ""],
  ["release-state", "Local state", ""],
  ["Azure/osdu-spi-unit", "GitHub issues and PRs", "unit"],
  ["osdu/platform/system/indexer-service", "Upstream GitLab", "indexer"],
  ["osdu/platform/system/lib/core/os-core-common", "Upstream GitLab", ""],
  ["osdu/platform/system/lib/cloud/azure/os-core-lib-azure", "Upstream GitLab", ""],
  ["osdu/platform", "Upstream GitLab", ""],
  ["a-future-source", "Other reads", ""],
  ["future/source/cache", "Other reads", ""],
])("maps recorded source %s to the window's %s row", async (source, name, service) => {
  const view = await render(
    <SweepEvidence
      snapshot={{ ...snapshot(areas()), reads: [failedRead("load", "other", source)] }}
      sweep={null}
      now={now}
    />,
  );
  try {
    const row = failedRows(view.container)[0];
    expect(row?.querySelector(".sweep-name")?.textContent).toBe(name);
    expect(row?.querySelector(".sweep-outcome")?.textContent).toBe(
      service ? `read failed · ${service}` : "read failed",
    );
  } finally {
    await view.cleanup();
  }
});

it.each([
  ["GitHub", "Azure/osdu-spi-partition", "GitHub timed out"],
  ["GitLab", "osdu/platform/system/indexer-service", "GitLab timed out"],
] as const)("groups a failed radar %s read by its collecting area", async (_, source, words) => {
  const record = { ...failedRead("read", "timeout", source), area: "radar" as const };
  const view = await render(
    <SweepEvidence snapshot={{ ...snapshot(areas()), reads: [record] }} sweep={null} now={now} />,
  );
  try {
    const row = failedRows(view.container)[0];
    expect(row?.dataset.source).toBe("radar");
    expect(row?.querySelector(".sweep-name")?.textContent).toBe("Upstream radar");
    expect(row?.querySelector(".sweep-outcome")?.textContent).toBe(
      `${words} · ${source.startsWith("Azure") ? "partition" : "indexer"}`,
    );
  } finally {
    await view.cleanup();
  }
});

it("keeps non-radar failures in the source group", async () => {
  const record = {
    ...failedRead("fork-runs", "timeout", "Azure/osdu-spi-partition"),
    area: "runs" as const,
  };
  const view = await render(
    <SweepEvidence snapshot={{ ...snapshot(areas()), reads: [record] }} sweep={null} now={now} />,
  );
  try {
    const row = failedRows(view.container)[0];
    expect(row?.dataset.source).toBe("github");
    expect(row?.querySelector(".sweep-name")?.textContent).toBe("GitHub issues and PRs");
    expect(row?.querySelector(".sweep-outcome")?.textContent).toBe("GitHub timed out · partition");
  } finally {
    await view.cleanup();
  }
});

it("owns a failed fork-runs read from its source", () => {
  expect(
    readFork({
      ...failedRead("fork-runs", "HTTP 504", "Azure/osdu-spi-partition"),
      area: "runs",
    }),
  ).toEqual({ forge: "github", fork: "partition" });
});

it("keeps local saves and dropped caches out of forge groups and service lists", async () => {
  const fixture = ViewSnapshotSchema.parse(
    JSON.parse(readFileSync("fixtures/watch/snapshot-1106.json", "utf8")),
  );
  const view = await render(
    <SweepEvidence
      snapshot={{
        ...snapshot(areas()),
        reads: [
          ...fixture.reads.filter((record) => record.failure),
          failedRead("save", "other", "persist"),
          failedRead("load", "other", "ledger-state"),
          failedRead("load", "other", "release-state"),
          ...[
            "pr-files-cache",
            "template",
            "detail-cache",
            "lifecycle-cache",
            "repos/Azure/osdu-spi/compare/base...head",
          ].map((key) => failedRead(key, "other", "persist")),
        ],
      }}
      sweep={null}
      now={now}
    />,
  );
  try {
    expect(
      failedRows(view.container).map((row) => [
        row.querySelector(".sweep-name")?.textContent,
        row.querySelector(".sweep-outcome")?.textContent,
      ]),
    ).toEqual([
      ["Upstream radar", "read failed · unit, crs-catalog, crs-conversion"],
      ["Local state", "read failed"],
      ["Saved reads", "read failed"],
    ]);
  } finally {
    await view.cleanup();
  }
});

it("groups release reads under Release lines and strips the pin version from fleet ids", async () => {
  const view = await render(
    <SweepEvidence
      snapshot={{
        ...snapshot(areas()),
        reads: [
          failedRead("Azure/osdu-spi-unit", "timeout", "github-releases"),
          failedRead("Azure/osdu-spi-unit", "timeout", "github-created"),
          failedRead("Azure/osdu-spi-unit@v0.28.0", "timeout", "github-pins"),
          failedRead("Azure/osdu-spi-stack", "timeout", "github-releases"),
          failedRead("Azure/osdu-spi-core-lib-azure", "timeout", "github-releases"),
        ],
      }}
      sweep={null}
      now={now}
    />,
  );
  try {
    const rows = failedRows(view.container);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.getAttribute("aria-label")).toBe("Release lines · GitHub timed out · unit");
    expect(rows[0]?.textContent).not.toContain("@");
  } finally {
    await view.cleanup();
  }
});

it("groups repo-backed pom failures under a window source name with the three fleet ids", async () => {
  const fixture = ViewSnapshotSchema.parse(
    JSON.parse(readFileSync("fixtures/watch/snapshot-1106.json", "utf8")),
  );
  const view = await render(
    <SweepEvidence
      snapshot={{ ...snapshot(areas()), reads: fixture.reads.filter((record) => record.failure) }}
      sweep={null}
      now={now}
    />,
  );
  try {
    const rows = failedRows(view.container);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.querySelector(".sweep-name")?.textContent).toBe("Upstream radar");
    expect(rows[0]?.querySelector(".sweep-outcome")?.textContent).toBe(
      "read failed · unit, crs-catalog, crs-conversion",
    );
    expect(rows[0]?.textContent).not.toContain("Azure/");
  } finally {
    await view.cleanup();
  }
});

it("names GitLab repo-backed failures by fleet id rather than upstream project name", async () => {
  const view = await render(
    <SweepEvidence
      snapshot={{
        ...snapshot(areas()),
        reads: [
          "osdu/platform/system/indexer-service",
          "osdu/platform/system/search-service",
          "osdu/platform/data-flow/ingestion/ingestion-workflow",
          "osdu/platform/system/reference/crs-catalog-service",
        ].map((source) => failedRead("master", "timeout", source)),
      }}
      sweep={null}
      now={now}
    />,
  );
  try {
    const rows = failedRows(view.container);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.querySelector(".sweep-name")?.textContent).toBe("Upstream GitLab");
    expect(rows[0]?.querySelector(".sweep-outcome")?.textContent).toBe(
      "GitLab timed out · indexer, search, workflow, crs-catalog",
    );
    expect(rows[0]?.textContent).not.toMatch(/osdu\/|indexer-service|crs-catalog-service/);
  } finally {
    await view.cleanup();
  }
});

it("keeps core diagnostics out of the row's accessible name and description", async () => {
  const view = await render(
    <SweepEvidence
      snapshot={{ ...snapshot(areas()), reads: [failedRead("Azure/osdu-spi-storage")] }}
      sweep={null}
      now={now}
    />,
  );
  try {
    const row = failedRows(view.container)[0];
    expect(row?.getAttribute("aria-label")).toBe(
      "GitHub issues and PRs · GitHub timed out · storage",
    );
    expect(row?.hasAttribute("title")).toBe(false);
    expect(row?.hasAttribute("aria-description")).toBe(false);
    const diagnostics = [...(row?.querySelectorAll("[title]") ?? [])];
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.getAttribute("title")).toContain(gatewayFailure);
    for (const diagnostic of diagnostics)
      expect(diagnostic.closest('[aria-hidden="true"]')).not.toBeNull();
  } finally {
    await view.cleanup();
  }
});

it("groups five gateway failures by source and cause, naming services once without core text inline", async () => {
  const services = ["storage", "indexer", "search", "workflow", "indexer-queue"];
  const reads = services.map((service, index) =>
    failedRead(`Azure/osdu-spi-${service}`, gatewayFailure.replace("54881", String(54881 + index))),
  );
  const list = committed();
  list.sources = list.sources.map((source) =>
    source.source === "github"
      ? {
          source: "github",
          state: "cut",
          incomplete: { count: 0, total: 14, failed: 5 },
          failure: `Reads failed for 5 services: ${services.join(", ")}.`,
        }
      : source,
  );
  const view = await render(
    <SweepEvidence
      snapshot={{ ...snapshot(areas()), reads: [...reads, ...reads] }}
      completed={list}
      sweep={null}
      now={now}
    />,
  );
  try {
    const rows = failedRows(view.container);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.querySelector(".sweep-name")?.textContent).toBe("GitHub issues and PRs");
    expect(rows[0]?.querySelector(".sweep-outcome")?.textContent).toBe(
      `GitHub timed out · ${services.join(", ")}`,
    );
    expect(rows[0]?.getAttribute("data-tone")).toBe("bad");
    expect(rows[0]?.querySelector("[title]")?.getAttribute("title")).toContain(gatewayFailure);
    expect(view.container.textContent).not.toMatch(
      /gh api graphql|HTTP 504|bytes of HTML|gateway error/,
    );
    expect(view.container.querySelector('[data-source="github"] .sweep-why')?.textContent).toBe(
      `Reads failed for 5 services: ${services.join(", ")}.`,
    );
  } finally {
    await view.cleanup();
  }
});

const failureWords = {
  signin: "signed out",
  budget: "waits for GitHub budget",
  throttled: "GitHub asked to slow down",
  cadence: "not due this sweep",
  limit: "read limit reached",
  unavailable: "GitHub unavailable",
  timeout: "GitHub timed out",
  save: "could not save the sweep",
  other: "read failed",
};

it.each([
  ...SweepReasonCodeSchema.options.map((code) => [code, failureWords[code]]),
  ["NOT_FOUND", "not found"],
  ["http_401", "signed out"],
  ["http_403", "access denied"],
  ["gh: HTTP 403: You have exceeded a secondary rate limit.", "GitHub asked to slow down"],
  ["http_404", "not found"],
  ["http_429", "GitHub asked to slow down"],
  ["http_503", "GitHub unavailable"],
  ["a future failure code", "read failed"],
])("uses window words for failure %s", async (failure, words) => {
  const view = await render(
    <SweepEvidence
      snapshot={{ ...snapshot(areas()), reads: [failedRead("Azure/osdu-spi-storage", failure)] }}
      sweep={null}
      now={now}
    />,
  );
  try {
    expect(failedRows(view.container)[0]?.querySelector(".sweep-outcome")?.textContent).toBe(
      `${words} · storage`,
    );
  } finally {
    await view.cleanup();
  }
});

it.each([
  ["security", "unavailable", "unavailable"],
  ["runs", "timeout", "timed out"],
  ["gitlab", "budget", "waits for GitLab budget"],
])("uses window wording for %s failure %s", async (source, failure, words) => {
  const view = await render(
    <SweepEvidence
      snapshot={{
        ...snapshot(areas()),
        reads: [failedRead("Azure/osdu-spi-storage", failure, source)],
      }}
      sweep={null}
      now={now}
    />,
  );
  try {
    expect(failedRows(view.container)[0]?.querySelector(".sweep-outcome")?.textContent).toBe(
      `${words} · storage`,
    );
  } finally {
    await view.cleanup();
  }
});

it("keeps distinct sources and causes separate and two-column even in a wide panel", async () => {
  const style = document.createElement("style");
  style.textContent = readFileSync("apps/window/src/components/evidence/evidence.css", "utf8");
  document.head.append(style);
  const view = await render(
    <SweepEvidence
      snapshot={{
        ...snapshot(areas()),
        reads: [
          failedRead("Azure/osdu-spi-storage"),
          failedRead("Azure/osdu-spi-indexer", "NOT_FOUND"),
          failedRead("osdu/platform/system/search", "timeout", "gitlab"),
        ],
      }}
      sweep={null}
      now={now}
    />,
  );
  try {
    const rows = failedRows(view.container);
    expect(rows.map((row) => row.querySelector(".sweep-outcome")?.textContent)).toEqual([
      "GitHub timed out · storage",
      "not found · indexer",
      "GitLab timed out · search",
    ]);
    for (const row of rows)
      expect(getComputedStyle(row).gridTemplateColumns).toBe("16px minmax(0, 1fr)");
  } finally {
    await view.cleanup();
    style.remove();
  }
});

it("tones the freshness dot of the first sweep by its worst source: cut is warn, failed is bad, all fresh is green", () => {
  const glyph = (body: ReturnType<typeof firstSweep>) =>
    freshnessGlyph({
      sources: sweepSources(body).map(({ envelope }) => envelope),
      sweptAt,
    });
  const cutOnly = firstSweep();
  expect(glyph(cutOnly)).toMatchObject({ tail: " · 2", tone: "warn" });
  const failed = {
    ...cutOnly,
    areas: cutOnly.areas.map((entry) =>
      entry.area === "github"
        ? (areas({ github: { state: "failed" } }).find(({ area }) => area === "github") ?? entry)
        : entry,
    ),
  };
  expect(glyph(failed)).toMatchObject({ tail: " · 3", tone: "bad" });
  expect(glyph({ ...cutOnly, areas: areas() })).toMatchObject({ tail: "", tone: "fresh" });
});

const inspected = (patch: Partial<InspectResult>): InspectResult => ({
  id: "halt:partition",
  title: "partition",
  class: "HALT",
  cause: "",
  effect: "",
  next: "",
  why: "",
  evidence: [],
  related: [],
  approval: null,
  actions: [],
  ...patch,
});
const read = (inferred: boolean): ReadRecord => ({
  source: "github",
  object: "Azure/osdu-spi-partition",
  observedAt: minutes(4),
  completeness: { kind: "cut", reason: "page_limit", read: 40, total: 52 },
  inferred,
});

it.each([
  ["fresh", areas(), [read(false)], null],
  [
    "stale",
    areas({ runs: { state: "stale", observedAt: minutes(23) } }),
    [read(false)],
    "stale · 23\u00a0min",
  ],
  ["inferred", areas({}, { inferred: true }), [read(true)], "inferred · every source"],
] as const)(
  "shows the selection chip for a %s selection only when it has news",
  async (_, list, evidence, text) => {
    const onOpen = vi.fn();
    const result = inspected({
      areas: [...list],
      provenance: [{ path: "/cause", areas: ["runs"] }],
      evidence: [...evidence],
    });
    const view = await render(<SelectionEvidenceChip result={result} onOpen={onOpen} now={now} />);
    try {
      const chip = view.container.querySelector<HTMLButtonElement>("[data-selection-evidence]");
      expect(chip?.textContent ?? null).toBe(text);
      await act(async () => chip?.click());
      expect(onOpen).toHaveBeenCalledTimes(text === null ? 0 : 1);
    } finally {
      await view.cleanup();
    }
  },
);

it.each([
  ["all fresh", {}, {}, null, undefined],
  ["one inferred", { github: { inferred: true } }, {}, null, undefined],
  ["stale", { github: { state: "stale" } }, {}, "GitHub issues and PRs stale", "warn"],
  [
    "failed",
    { runs: { state: "failed" }, github: { state: "stale" } },
    {},
    "Workflow runs read failed · 1 more",
    "bad",
  ],
  ["cut", { github: cut }, {}, "GitHub issues and PRs cut", "warn"],
  ["all inferred", {}, { inferred: true }, "inferred", "inferred"],
  [
    "stale and all inferred",
    { runs: { state: "stale" } },
    { inferred: true },
    "Workflow runs stale · inferred",
    "warn",
  ],
] as const)("gives a section header one line when %s", async (_, change, base, text, tone) => {
  const list = areas(change as Change, base as Partial<Envelope>);
  const evidence = {
    areas: list,
    provenance: [
      { path: "/briefing/focus/0", areas: ["github", "runs"] as AreaName[] },
      { path: "/briefing/facts/0", areas: ["fleet"] as AreaName[] },
    ],
  };
  const view = await render(
    <SectionEvidence evidence={evidence} prefixes={["/briefing/focus"]} now={now} />,
  );
  try {
    const line = view.container.querySelector('[data-section-evidence="/briefing/focus"]');
    expect(line?.textContent?.trim() ?? null).toBe(text);
    expect(line?.getAttribute("data-tone") ?? undefined).toBe(tone);
    if (line) {
      expect(line.getAttribute("title")).toContain("GitHub issues and PRs ·");
      expect(line.getAttribute("title")).not.toContain("Fleet membership");
    }
  } finally {
    await view.cleanup();
  }
});

it("fails both evidence guards when a value carries an ordinary envelope badge", async () => {
  const fresh = areas()[0]?.envelope;
  if (!fresh || fresh.inferred === true) throw new Error("Expected a plain fresh envelope");
  const view = await render(
    <p data-pointer="/briefing/headline">
      Headline <EnvelopeBadge envelope={fresh} now={now} />
    </p>,
  );
  try {
    expect(view.container.querySelector("[data-inferred]")).toBeNull();
    expect(() => expectNoEvidenceMarks(view.container)).toThrow(/per-value envelope badges/);
    expect(() =>
      expectEvidenceMarks(view.container, { areas: areas(), provenance: [] }, { sections: [] }),
    ).toThrow(/per-value envelope badges/);
  } finally {
    await view.cleanup();
  }
});

// The window has no dependency on core or the host; this test drives their real sweep and feed by
// path so the row reads what a later sweep actually reports.
type Area = {
  name: AreaName;
  read: (input: { clock: { now: () => Date } }) => Promise<{ data: unknown; reads: ReadRecord[] }>;
};
type SweeperModule = {
  Sweeper: new (
    options: Record<string, unknown>,
  ) => { sweep(options: { force: boolean }): Promise<void> };
};
type CoreModule = {
  factsSchema: unknown;
  cacheSchema: unknown;
  createContext(input: { clock: { now: () => Date } }): unknown;
  emptyCache(): unknown;
};
type FeedModule = {
  SweepProgressFeed: new (options: {
    now: () => number;
    timers: { after(ms: number, callback: () => void): () => void };
    onError: (error: unknown) => void;
  }) => {
    latest: unknown;
    begin(first: boolean, usualMs: number | null): void;
    report(event: unknown): void;
  };
};
const load = <T,>(path: string) => import(/* @vite-ignore */ path) as Promise<T>;

it("says a live later sweep's cached read reused older reads and pairs no old age with a fresh read", async () => {
  const [{ Sweeper }, core, { SweepProgressFeed }] = await Promise.all([
    load<SweeperModule>("../../../../../packages/core/src/sweep/sweeper.js"),
    load<CoreModule>("../../../../../packages/core/src/index.js"),
    load<FeedModule>("../../../../../packages/host/src/sweep/progress.js"),
  ]);
  const earlier = "2026-11-09T17:08:54.524Z";
  let clock = Date.parse("2026-11-09T17:24:54.524Z");
  const now = () => new Date(clock);
  const record = (object: string, observedAt: string): ReadRecord => ({
    source: "danielscholl-osdu/partition",
    object,
    observedAt,
    completeness: { kind: "complete" },
  });
  const feed = new SweepProgressFeed({
    now: () => clock,
    timers: { after: () => () => {} },
    onError: (error) => {
      throw error;
    },
  });
  feed.begin(false, 60_000);
  const areaRead =
    (cached: boolean): Area["read"] =>
    async ({ clock: sweepClock }) => {
      clock += 9_000;
      return {
        data: {},
        reads: cached
          ? [record("jobs/101/logs", earlier), record("runs", sweepClock.now().toISOString())]
          : [record("runs/waiting", sweepClock.now().toISOString())],
      };
    };
  const areasRead: Area[] = [
    { name: "runs", read: areaRead(true) },
    { name: "approvals", read: areaRead(false) },
  ];
  await new Sweeper({
    ctx: core.createContext({ clock: { now } }),
    exec: {
      runJSON: async () => ({ ok: false, error: "offline", code: 1 }),
      runText: async () => ({ ok: true, data: "" }),
    },
    factsSchema: core.factsSchema,
    cacheSchema: core.cacheSchema,
    emptyCache: core.emptyCache,
    persist: { load: async () => undefined, save: async () => {} },
    progress: (event: unknown) => feed.report(event),
    areas: areasRead,
  }).sweep({ force: true });
  const live = SweepProgressSchema.parse(feed.latest);
  expect(live.outcome).toBe("running");
  const older = {
    ...snapshot(areas({}, { observedAt: earlier })),
    sweptAt: earlier,
  };
  const view = await render(
    <SweepEvidence snapshot={older} sweep={null} progress={live} now={clock} />,
  );
  try {
    const rows = new Map(sourceRows(view.container).map(([name, , outcome]) => [name, outcome]));
    expect(rows.get("Workflow runs")).toBe("read · 9\u00a0s · cached from 16\u00a0min ago");
    expect(rows.get("Run approvals")).toBe("read · 9\u00a0s");
  } finally {
    await view.cleanup();
  }
});
