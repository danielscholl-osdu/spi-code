// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type SweepProgress, type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import november6 from "../../../../../fixtures/watch/snapshot-1106.json?raw";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { EvidencePage } from "../../components/evidence/EvidencePage.js";
import { todayGaps } from "../../components/evidence/today-gaps.js";
import { midSweep, savedSweep } from "../../components/sweep/test-helper.js";
import { createSelectionStore } from "../../panels/selection.js";
import { createWatchStore } from "../../store/watch.js";
import { watchFixtureText } from "../../test-utils/watch-fixtures.test-helper.js";
import { threadStore } from "../../threads/store.js";
import { clockTime, dayLine } from "../../time.js";
import { CALM, CALM_PARTIAL, calmLine as makeCalmLine, todayCalm } from "./calm.js";
import Today from "./index.js";

const bad = watchFixtureText("snapshot-bad.json", readFixture);
const busy = watchFixtureText("snapshot-busy.json", readFixture);
const calm = watchFixtureText("snapshot-calm.json", readFixture);

const MORNINGS = {
  calm: ViewSnapshotSchema.parse(JSON.parse(calm)),
  busy: ViewSnapshotSchema.parse(JSON.parse(busy)),
  "snapshot-1106": ViewSnapshotSchema.parse(JSON.parse(november6)),
  bad: ViewSnapshotSchema.parse(JSON.parse(bad)),
} as const;
type Morning = keyof typeof MORNINGS;
const morning = (name: Morning) => structuredClone(MORNINGS[name]);
const NAMES = Object.keys(MORNINGS) as Morning[];
const BAD_GAP_TIP =
  "Not read: partition's pull requests, entitlements's pull requests, legal's pull requests, schema's pull requests, file's pull requests, storage's pull requests, indexer's pull requests, search's pull requests, workflow's pull requests, indexer-queue's pull requests, unit's pull requests, crs-catalog's pull requests, crs-conversion's pull requests";
const BAD_PROGRAM_GAPS =
  "osdu-spi's pull requests and issues not read, osdu-spi-stack's pull requests and issues not read";
const GAP_EXPECTATIONS = {
  calm: null,
  busy: null,
  "snapshot-1106": {
    count: 4,
    tip: "Not read: Run approvals not read, Upstream radar read failed, Security alerts not read, Releases not read",
  },
  bad: {
    count: 16,
    tip: `${BAD_GAP_TIP}, Template coverage not read, ${BAD_PROGRAM_GAPS}`,
  },
} as const;
const cleanups: (() => Promise<void>)[] = [];

async function mount(
  body: ViewSnapshot,
  completed: SweepProgress | null = null,
  tab?: "forks" | "template" | "stack" | "releases" | "security",
) {
  const port = { postMessage: vi.fn() };
  const send = vi.fn();
  const store = createWatchStore(send, createSelectionStore(port));
  store.setState({ snapshot: { cursor: body.cursor, body }, completed });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onOpenSettings = vi.fn();
  const onOpenEvidence = vi.fn();
  await act(async () =>
    root.render(
      <Today
        store={store}
        tab={tab}
        onOpenSettings={onOpenSettings}
        onOpenEvidence={onOpenEvidence}
      />,
    ),
  );
  cleanups.push(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  return { container, onOpenSettings, onOpenEvidence, store, send };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const clock = (at: string) => clockTime(at, { hint: false });

describe.each(NAMES)("on the %s morning", (name) => {
  it("dates the page by its sweep only and keeps the frame in briefing order", async () => {
    const body = morning(name);
    const { container } = await mount(body);
    const date = container.querySelector(".place-header .today-date");
    expect(date?.getAttribute("dateTime")).toBe(body.sweptAt);
    expect(date?.textContent).toBe(dayLine(body.sweptAt));
    expect(date?.textContent).toMatch(/^[A-Z][a-z]+day \d{1,2} [A-Z][a-z]{2}$/);
    const frame = container.querySelector(".today .place-reading.today-frame");
    expect(frame).not.toBeNull();
    const fleet = body.briefing.today?.fleet;
    expect(
      [...(frame?.children ?? [])].map((child) => child.className || child.getAttribute("role")),
    ).toEqual([...(fleet ? ["fleet"] : []), "today-tabrow", "tabpanel"]);
    expect(frame?.querySelector(".fleet > .today-not-read")).toBeNull();
    const unreadFigures =
      [...(fleet?.stations ?? []), ...(fleet?.doors ?? [])].filter(
        ({ notRead }) => notRead.length > 0,
      ).length + (fleet?.environment.notRead?.length ? 1 : 0);
    if (unreadFigures > 0)
      expect(frame?.querySelectorAll(".fleet .today-gap")).toHaveLength(unreadFigures);
    const order = ["blocked", "waiting", "moving", "can-wait", "history"];
    const sections = [...(frame?.querySelectorAll<HTMLElement>(".yours-section") ?? [])].map(
      ({ dataset }) => dataset.section ?? "",
    );
    expect(sections.length).toBeGreaterThan(0);
    expect(sections).toEqual(order.filter((id) => sections.includes(id)));
  });
});

const calmLine = (container: Element) =>
  container.querySelector(".today-calm")?.textContent ?? null;
const chip = (container: Element) => container.querySelector<HTMLButtonElement>(".today-read-gap");
const REQUEST = {
  id: "r1",
  sweep: null,
  previousSweep: null,
  afterCursor: 0,
  joined: false,
} as const;

describe("the header and the empty line", () => {
  it.each([
    [undefined, "New All services thread", "program"],
    ["forks", "New All services thread", "program"],
    ["template", "New thread in Template", "template"],
    ["stack", "New thread in Stack", "environment"],
    ["releases", "New All services thread", "program"],
    ["security", "New All services thread", "program"],
  ] as const)(
    "ends the tab row with the Copilot mark alone for %s, named and starting its scope",
    async (tab, label, scope) => {
      const initial = threadStore.getState();
      const { container } = await mount(morning("calm"), null, tab);
      const control = container.querySelector<HTMLButtonElement>(".today-tabrow > .ask-in");
      expect(control?.getAttribute("aria-label")).toBe(label);
      expect(control?.getAttribute("title")).toBe(label);
      expect(control?.textContent).toBe("");
      expect(control?.querySelector('[data-octicon="copilot"]')).not.toBeNull();
      expect(container.querySelectorAll(".ask-in")).toHaveLength(1);
      expect(container.querySelector(".place-header .ask-in")).toBeNull();
      try {
        await act(async () => control?.click());
        expect(threadStore.getState().draft?.scope).toBe(scope);
      } finally {
        threadStore.setState(initial, true);
      }
    },
  );

  it.each([
    ["read complete", "busy", null, false, () => "No action needed"],
    [
      "reading again",
      "busy",
      midSweep({ first: false }),
      false,
      (at: string) => `No action needed as of ${at}`,
    ],
    ["partly read", "bad", null, false, () => "No action found partial read"],
    [
      "partly read while reading",
      "bad",
      midSweep({ first: false }),
      false,
      () => "No action found partial read",
    ],
    [
      "a re-read with no progress yet",
      "busy",
      savedSweep(),
      true,
      (at: string) => `No action needed as of ${at}`,
    ],
  ] as const)("%s", async (_, name, progress, requested, expected) => {
    const body = morning(name);
    body.briefing.lines = [];
    const { container, store } = await mount(body);
    await act(async () => store.setState({ progress, sweepRequest: requested ? REQUEST : null }));
    expect(calmLine(container)).toBe(expected(clock(body.sweptAt)));
    expect(chip(container) !== null).toBe(name === "bad");
  });

  it.each(NAMES)("on the %s morning the chip names every gap Today can prove", async (name) => {
    const body = morning(name);
    const { container } = await mount(body);
    const expected = GAP_EXPECTATIONS[name];
    if (!expected) {
      expect(chip(container)).toBeNull();
      expect(container.querySelector(".place-header")?.textContent).not.toMatch(
        /not read|read failed|in part|⌀/,
      );
      return;
    }
    expect(chip(container)?.textContent).toBe(`${expected.count} not read`);
    expect(chip(container)?.getAttribute("data-tip")).toBe(expected.tip);
  });

  it("names each failed or partly read area in the chip's title and opens Evidence", async () => {
    const body = morning("bad");
    const radar = body.areas.find(({ area }) => area === "radar");
    const security = body.areas.find(({ area }) => area === "security");
    if (!radar || !security) throw new Error("bad carries no radar or security area");
    radar.envelope = {
      source: "radar",
      state: "incomplete",
      observedAt: body.sweptAt,
      completeness: { kind: "cut", read: 6, total: 13, reason: "budget" },
    };
    security.envelope = { source: "security", state: "unread" };
    const { container, onOpenEvidence } = await mount(body);
    const gap = chip(container);
    expect(gap?.textContent).toBe("18 not read");
    expect(gap?.getAttribute("data-tip")).toBe(
      `${BAD_GAP_TIP}, Upstream radar read only in part, Security alerts not read, Template coverage not read, ${BAD_PROGRAM_GAPS}`,
    );
    expect(gap?.getAttribute("aria-label")).toContain("Opens Evidence for the whole sweep");
    await act(async () => gap?.click());
    expect(onOpenEvidence).toHaveBeenCalledOnce();
  });

  it("counts the bad fixture's 15 merged gaps once in the pill and Evidence", async () => {
    const body = morning("bad");
    const { container } = await mount(body);
    expect(chip(container)?.textContent).toBe("16 not read");
    const evidence = document.createElement("div");
    document.body.append(evidence);
    const root = createRoot(evidence);
    await act(async () =>
      root.render(
        <EvidencePage route={{ kind: "evidence" }} snapshot={body} sweep={null} now={Date.now()} />,
      ),
    );
    cleanups.push(async () => {
      await act(async () => root.unmount());
      evidence.remove();
    });
    const rows = [...evidence.querySelectorAll(".evidence-not-read li")];
    expect(rows).toHaveLength(16);
    expect(rows.map(({ textContent }) => textContent?.trim())).toEqual([
      ...(body.briefing.today?.fleet?.notRead?.map((text) => `⌀ ${text}`) ?? []),
      "⌀ Template coverage not read",
      "⌀ osdu-spi's pull requests and issues not read",
      "⌀ osdu-spi-stack's pull requests and issues not read",
    ]);
  });

  it("counts one pull-request fork, an independent runs failure and one deployment as three distinct gaps", () => {
    const body = morning("calm");
    const fleet = body.briefing.today?.fleet;
    const runs = body.areas.find(({ area }) => area === "runs");
    if (!fleet || !runs) throw new Error("calm has its fleet and runs");
    fleet.notRead = ["search's pull requests", "partition's deployment"];
    fleet.gaps = [
      {
        id: "search",
        fork: "search",
        parts: ["pulls"],
        text: "search's pull requests",
      },
      {
        id: "partition",
        fork: "partition",
        parts: ["deployment"],
        text: "partition's deployment",
      },
    ];
    runs.envelope = {
      source: "runs",
      state: "failed",
      observedAt: body.sweptAt,
      completeness: { kind: "complete" },
    };
    expect(todayGaps(body, true).map(({ text }) => text)).toEqual([
      "search's pull requests",
      "partition's deployment",
      "Workflow runs read failed",
    ]);
    expect(new Set(todayGaps(body, true).map(({ text }) => text)).size).toBe(3);
  });

  it("keeps one covered Stack deployment gap while adding its independent program PR list", () => {
    const body = morning("calm");
    const fleet = body.briefing.today?.fleet;
    const github = body.areas.find(({ area }) => area === "github");
    const causes = body.briefing.today?.causes;
    if (!fleet || !github || !causes) throw new Error("calm has its fleet and GitHub source");
    fleet.environment = { state: "ready", lanes: 0, notRead: ["partition"] };
    fleet.gaps = [
      {
        id: "partition:deployment",
        fork: "partition",
        parts: ["pulls", "deployment"],
        text: "partition's pull requests and deployment",
      },
    ];
    causes.rows.push({
      id: "issue:Azure/osdu-spi-stack",
      kind: "issue",
      headline: "Issues",
      count: 0,
      forkCount: 0,
      repository: "Azure/osdu-spi-stack",
      home: "environment",
      forks: [
        {
          fork: "osdu-spi-stack",
          count: 0,
          group: "program",
          notRead: true,
          objects: [],
        },
      ],
    });
    const gaps = todayGaps(body, true);
    expect(
      gaps.filter(({ text }) => text === "partition's pull requests and deployment"),
    ).toHaveLength(1);
    expect(gaps.filter(({ text }) => text === "partition's deployment")).toHaveLength(0);
    expect(
      gaps.filter(({ id }) => id === "program:osdu-spi-stack:pulls").map(({ text }) => text),
    ).toEqual(["osdu-spi-stack's pull requests and issues not read"]);
  });

  it("does not add a Stack deployment gap when every unread fork is already covered", () => {
    const body = morning("calm");
    const fleet = body.briefing.today?.fleet;
    if (!fleet) throw new Error("calm has its fleet");
    const forks = ["a", "b", "c", "d", "e"];
    fleet.environment = { state: "ready", lanes: 0, notRead: forks };
    fleet.gaps = forks.map((fork) => ({
      id: `${fork}:deployment`,
      fork,
      parts: ["deployment"],
      text: `${fork}'s deployment`,
    }));
    expect(todayGaps(body, true).map(({ text }) => text)).toEqual(
      forks.map((fork) => `${fork}'s deployment`),
    );
  });

  it("adds only Stack deployment gaps not covered by the flow", () => {
    const body = morning("calm");
    const fleet = body.briefing.today?.fleet;
    if (!fleet) throw new Error("calm has its fleet");
    fleet.environment = { state: "ready", lanes: 0, notRead: ["a", "b"] };
    fleet.gaps = [
      {
        id: "a:deployment",
        fork: "a",
        parts: ["deployment"],
        text: "a's deployment",
      },
    ];
    expect(todayGaps(body, true).map(({ text }) => text)).toEqual([
      "a's deployment",
      "b's deployment",
    ]);
  });

  it("does not mark program PR lists unread from a fork's cut GitHub read", () => {
    const body = morning("calm");
    const github = body.areas.find(({ area }) => area === "github");
    if (!github) throw new Error("calm has its GitHub source");
    github.envelope = {
      source: "github",
      state: "incomplete",
      observedAt: body.sweptAt,
      completeness: { kind: "cut", read: 1, total: 2, reason: "budget" },
    };
    expect(todayGaps(body, true).filter(({ id }) => id?.startsWith("program:"))).toEqual([]);
  });

  it("names gaps for every flow triangle whose data was not sent", () => {
    const body = morning("calm");
    const fleet = body.briefing.today?.fleet;
    const upstream = fleet?.stations.find(({ id }) => id === "upstream");
    const template = fleet?.doors.find(({ id }) => id === "template");
    if (!fleet || !upstream || !template?.coverage)
      throw new Error("calm has Upstream and Template coverage");
    delete upstream.behind;
    upstream.notRead = [];
    template.notRead = [];
    template.coverage.read = false;
    delete fleet.environment.lanes;
    delete fleet.environment.notRead;
    expect(
      todayGaps(body, true).filter(({ id }) =>
        ["upstream:behind", "template:coverage", "environment:use"].includes(id ?? ""),
      ),
    ).toEqual([
      { id: "upstream:behind", text: "how far each fork is behind" },
      { id: "template:coverage", text: "Template coverage not read" },
      { id: "environment:use", text: "the environment's use" },
    ]);
  });

  it.each([
    ["no lines", undefined, [], null, false],
    ["a zero-Status action", "action", [], null, false],
    ["one gap", "clean", [{ id: "file", text: "file's upstream" }], CALM_PARTIAL, false],
    ["first read", "first", [], null, false],
    ["clean read", "clean", [], CALM, true],
  ] as const)(
    "the page and predicate agree on %s",
    (_, state, gaps, expectedLine, expectedCalm) => {
      const body = morning("calm");
      if (state === undefined) delete body.briefing.lines;
      else if (state === "clean" || state === "first") body.briefing.lines = [];
      else {
        const [line] = morning("busy").briefing.lines ?? [];
        if (!line) throw new Error("busy has an action line");
        body.briefing.lines = [{ ...line, status: [{ n: 0, word: "to review" }] }];
      }
      const read = {
        sweptAt: state === "first" ? null : body.sweptAt,
        reading: false,
        gaps: [...gaps],
      };
      expect(todayCalm(state === "first" ? null : body, read)).toBe(expectedCalm);
      expect(makeCalmLine(state === "first" ? null : body, read)?.text ?? null).toBe(expectedLine);
    },
  );

  it("focuses and scrolls a proven gap row, but focuses no row without an identity", async () => {
    const body = morning("bad");
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const evidence = document.createElement("div");
    document.body.append(evidence);
    const root = createRoot(evidence);
    await act(async () =>
      root.render(
        <EvidencePage
          route={{ kind: "evidence", selection: { kind: "gap", id: "partition" } }}
          snapshot={body}
          sweep={null}
          now={Date.now()}
        />,
      ),
    );
    const selected = evidence.querySelector<HTMLElement>('[aria-current="true"]');
    expect(selected?.textContent).toContain("partition's pull requests");
    expect(document.activeElement).toBe(selected);
    expect(scroll).toHaveBeenCalledWith({ block: "center" });
    await act(async () =>
      root.render(
        <EvidencePage
          route={{ kind: "evidence", selection: { kind: "gap", id: "missing" } }}
          snapshot={body}
          sweep={null}
          now={Date.now()}
        />,
      ),
    );
    expect(evidence.querySelector('[aria-current="true"]')).toBeNull();
    expect(document.activeElement).not.toBe(selected);
    await act(async () => root.unmount());
    evidence.remove();
    scroll.mockRestore();
  });
});

it.each(NAMES)(
  "draws no verdict, horizon, place cards, releases or In motion on the %s morning, with or without lines",
  async (name) => {
    const gone =
      ".today-head, .today-verdict, .today-headline, .kit-mark, .today-horizon, .today-place, .today-releases, .today-motion, .today-canwait, [data-today-slot]";
    const body = morning(name);
    const { container } = await mount(body);
    expect(container.querySelector(gone)).toBeNull();
    const older = morning(name);
    delete older.briefing.lines;
    const { container: before } = await mount(older);
    expect(before.querySelector(gone)).toBeNull();
    expect(before.querySelector(".today-frame")).not.toBeNull();
  },
);

it.each(NAMES)(
  "draws no tile, fold, deadline group or capped item list on the %s morning",
  async (name) => {
    const body = morning(name);
    const { container } = await mount(body);
    const today = container.querySelector(".today");
    expect(
      today?.querySelector(
        ".place-tiles, .place-tile, details, summary, .today-folded, .place-group, .place-item",
      ),
    ).toBeNull();
    expect(today?.textContent).not.toMatch(
      /Before next sync|\bOwned\b|\bNew\b|\d+ more\b(?! in (Blocked|To do))/,
    );
    const members = new Set(
      body.briefing.lines?.flatMap(({ members }) => members.map(({ id }) => id)),
    );
    for (const item of [...body.briefing.focus, ...body.briefing.rest])
      expect(
        today?.querySelectorAll(
          `.yours-row[data-item-id="${item.id}"], .yours-row[data-member-ids~="${item.id}"]`,
        ),
      ).toHaveLength(members.has(item.id) ? 1 : 0);
  },
);

it.each(["yours", "forks", "template", "stack", "releases", "security"] as const)(
  "gives every tab a labelled tabpanel to control before the first sweep on the %s tab",
  async (tab) => {
    const store = createWatchStore(vi.fn(), createSelectionStore({ postMessage: vi.fn() }));
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    cleanups.push(async () => {
      await act(async () => root.unmount());
      container.remove();
    });
    await act(async () =>
      root.render(<Today store={store} tab={tab === "yours" ? undefined : tab} />),
    );
    const tabs = [...container.querySelectorAll('[role="tab"]')];
    expect(tabs).toHaveLength(6);
    const selected = container.querySelector('[role="tab"][aria-selected="true"]');
    expect(selected?.getAttribute("data-today-tab")).toBe(tab);
    for (const each of tabs) {
      const panel = document.getElementById(each.getAttribute("aria-controls") ?? "");
      expect(panel?.getAttribute("role")).toBe("tabpanel");
      expect(panel?.getAttribute("aria-labelledby")).toBe(selected?.id);
    }
  },
);

it.each([
  ["template", "osdu-spi"],
  ["stack", "osdu-spi-stack"],
  ["releases", undefined],
  ["security", undefined],
] as const)(
  "before the first sweep the %s tab names its repository as plain text beside the waiting line",
  async (tab, repository) => {
    const store = createWatchStore(vi.fn(), createSelectionStore({ postMessage: vi.fn() }));
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    cleanups.push(async () => {
      await act(async () => root.unmount());
      container.remove();
    });
    await act(async () => root.render(<Today store={store} tab={tab} />));
    const panel = container.querySelector("[data-before-sweep]");
    const first = panel?.firstElementChild;
    if (repository) {
      expect(first?.className).toBe("place-tab-actions");
      expect(first?.textContent).toBe(repository);
      expect(first?.nextElementSibling?.className).toBe("place-before-sweep");
    } else expect(first?.className).toBe("place-before-sweep");
    expect(panel?.querySelector(".place-before-sweep")?.textContent).not.toBe("");
    expect(panel?.querySelector("button, a, [aria-haspopup]")).toBeNull();
  },
);
