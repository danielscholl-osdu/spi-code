// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type TemplateProjection,
  type TemplateRuns,
  type ViewSnapshot,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { openSelection, setOpenSelection } from "../../app/navigation.js";
import { createSelectionStore } from "../../panels/selection.js";
import { createWatchStore } from "../../store/watch.js";
import { fixtureLoader, installSpi } from "../../test-utils/harness.js";
import { clockTime } from "../../time.js";
import Today from "../today/index.js";

const loadFixture = fixtureLoader(readFixture);
type Engineering = NonNullable<ViewSnapshot["briefing"]["places"]>[number];
type State = Partial<TemplateProjection> & { noPr?: string[] };
/** The mock's six states on the 6 Nov fleet, with every optional field the tab draws. */
const states: { states: Record<string, State> } = JSON.parse(
  readFileSync(resolve("apps/window/src/views/template/states-1210.json"), "utf8"),
);
const sweep1116: { visual: Engineering["visual"] } = JSON.parse(
  readFileSync(resolve("apps/window/src/views/template/rollout-1116.json"), "utf8"),
);
const projection1116 = JSON.parse(
  readFileSync(resolve("apps/window/src/views/template/projection-1116.json"), "utf8"),
) as { projection: TemplateProjection; runs: TemplateRuns };
let harness: ReturnType<typeof installSpi>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setOpenSelection(null);
  harness = installSpi({ openExternal: async () => true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => setOpenSelection(null));
  await act(async () => root.unmount());
  container.remove();
  harness.restore();
});

/** The 6 Nov snapshot with one of the mock's states as core's projection. */
function inState(name: string, edit: (projection: TemplateProjection) => void = () => {}) {
  const body = structuredClone(loadFixture("snapshot-1106.json"));
  const visual = body.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  if (visual?.kind !== "rollout" || !visual.projection) throw new Error("6 Nov has a projection");
  const { noPr = [], ...state } = structuredClone(states.states[name] ?? {});
  visual.projection = { ...visual.projection, ...state };
  edit(visual.projection);
  for (const service of body.services ?? [])
    if (noPr.includes(service.service))
      for (const door of service.home?.doors ?? []) if (door.id === "template") door.prs = [];
  for (const line of body.briefing.lines ?? [])
    for (const member of line.rollout ? line.members : [])
      if (noPr.includes(member.fork)) delete member.primary;
  return ViewSnapshotSchema.parse(body);
}

async function mount(body: ViewSnapshot) {
  const selection = createSelectionStore({ postMessage: vi.fn() });
  const store = createWatchStore(vi.fn(), selection);
  store.setState({ snapshot: { cursor: body.cursor, body } });
  await act(async () => root.render(<Today store={store} tab="template" />));
}

it("keys stepless changes with the same title by their sha", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const body = inState("waves", (projection) => {
    const [change] = projection.changes ?? [];
    if (!change) throw new Error("The waves projection has changes");
    projection.changes = [
      { ...change, sha: "first", step: undefined, title: "chore(deps): bump shared package" },
      { ...change, sha: "second", step: undefined, title: "chore(deps): bump shared package" },
    ];
  });
  try {
    await mount(body);
    expect(container.querySelectorAll(".rollout-change")).toHaveLength(2);
    expect(errors.mock.calls.filter(([message]) => String(message).includes("same key"))).toEqual(
      [],
    );
  } finally {
    errors.mockRestore();
  }
});

function asOldSnapshot(body: ViewSnapshot): ViewSnapshot {
  const old = structuredClone(body);
  const visual = old.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  if (visual?.kind !== "rollout" || !visual.projection) throw new Error("6 Nov has a projection");
  delete visual.projection.status;
  delete visual.projection.head;
  delete visual.projection.target;
  delete visual.projection.lanes;
  delete visual.projection.changes;
  delete visual.projection.sections;
  delete visual.projection.rows;
  if (visual.projection.move) delete visual.projection.move.links;
  return ViewSnapshotSchema.parse(old);
}

const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const section = (stage: string) =>
  container.querySelector<HTMLElement>(`.rollout-forks section[data-stage="${stage}"]`);
const rowsIn = (stage: string) =>
  [...(section(stage)?.querySelectorAll<HTMLElement>(".rollout-row") ?? [])].map(
    ({ dataset }) => dataset.fork,
  );
const focusable = (element: Element) =>
  element instanceof HTMLButtonElement ||
  element instanceof HTMLAnchorElement ||
  element.getAttribute("tabindex") === "0";

it("lets the keyboard reach each status fact and track segment, each with its words", async () => {
  await mount(inState("waves"));
  const facts = all(".rollout-fact");
  expect(facts.map(({ dataset }) => dataset.fact)).toEqual(["sync", "lanes", "target"]);
  for (const fact of facts) expect(focusable(fact)).toBe(true);
  expect(facts.map((fact) => fact.getAttribute("aria-label"))).toEqual([
    expect.stringMatching(/^Next sync \w{3} \d\d:\d\d\. Sync Template re-pushes/),
    "Lanes: 0 of 5 busy",
    "Target v2.0.0 +9",
  ]);
  expect(facts[0]?.hasAttribute("data-hot")).toBe(true);
  const segments = all(".rollout-seg");
  expect(segments.map((segment) => segment.getAttribute("aria-label"))).toEqual([
    "1 Deliver: crs-conversion",
    "7 Review: storage, indexer, search, workflow, indexer-queue, unit, crs-catalog",
    "5 Current: partition, entitlements, legal, schema, file",
  ]);
  for (const segment of segments) expect(focusable(segment)).toBe(true);
  await act(async () => segments[1]?.click());
  expect(document.activeElement).toBe(section("Review")?.querySelector("[data-head]"));
  expect(segments[2]?.getAttribute("role")).toBe("note");
  expect(segments[2]).not.toBeInstanceOf(HTMLButtonElement);
});

it("caps the drawn lane pips and keeps the real count in the words", async () => {
  await mount(
    inState("waves", (projection) => {
      projection.lanes = { borrows: true, busy: 3, cap: 50 };
    }),
  );
  const lanes = container.querySelector<HTMLElement>('[data-fact="lanes"]');
  expect(lanes?.querySelectorAll(".rollout-pips i")).toHaveLength(10);
  expect(lanes?.textContent).toBe("3/50");
  expect(lanes?.getAttribute("aria-label")).toBe("Lanes: 3 of 50 busy");
});

it("draws the track and section totals as at least while core could not read every fork", async () => {
  await mount(
    inState("waves", (projection) => {
      if (projection.move) projection.move.atLeast = true;
      projection.stages = projection.stages?.map((stage) =>
        stage.service === "unit" ? { service: "unit", stage: "Not read" } : stage,
      );
    }),
  );
  expect(all(".rollout-seg").map((segment) => segment.getAttribute("aria-label"))).toEqual([
    "At least 1 Deliver: crs-conversion",
    "At least 6 Review: storage, indexer, search, workflow, indexer-queue, crs-catalog",
    "At least 5 Current: partition, entitlements, legal, schema, file",
    "1 Not read: unit",
  ]);
  expect(all(".rollout-seg b").map(({ textContent }) => textContent)).toEqual([
    "1+",
    "6+",
    "5+",
    "1",
  ]);
  const count = (stage: string) => section(stage)?.querySelector(".rollout-count");
  expect(count("Review")?.querySelector("[aria-hidden]")?.textContent).toBe("6+");
  expect(count("Review")?.querySelector(".visually-hidden")?.textContent).toBe("at least 6");
  expect(count("Not read")?.textContent).toBe("1");
  expect(section("Current")).toBeNull();
  expect(container.querySelector(".rollout-all-current")).toBeNull();
});

it("names every row icon by its word, and marks the wave an ordering rule holds", async () => {
  await mount(inState("stop"));
  const marks = all(".rollout-forks .rollout-mark");
  expect(marks.length).toBeGreaterThan(0);
  for (const mark of marks) {
    expect(mark.getAttribute("role")).toBe("img");
    expect(mark.getAttribute("aria-label")).toBe(mark.getAttribute("title"));
    expect(mark.getAttribute("aria-label")).toBeTruthy();
  }
  const words = (fork: string) =>
    all(`.rollout-row[data-fork="${fork}"] .rollout-mark`).map((mark) => mark.title);
  expect(words("storage")).toEqual(["Main red", "Merged"]);
  expect(words("indexer")).toEqual(["Main running"]);
  expect(words("search")).toEqual(["Required checks green", "Needs review"]);
  for (const [mainRun, word] of [
    ["not-read", "Main not read"],
    [undefined, undefined],
  ] as const) {
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount(
      inState("stop", (projection) => {
        for (const row of projection.rows ?? [])
          if (row.service === "indexer") {
            if (mainRun) row.mainRun = mainRun;
            else delete row.mainRun;
          }
      }),
    );
    expect(words("indexer")).toEqual(word ? [word] : []);
  }
  expect(words("crs-conversion")).toEqual([]);
  await act(async () => root.unmount());
  root = createRoot(container);
  await mount(inState("waves"));
  const wave = container.querySelector<HTMLElement>('[data-fork="search"] .rollout-wave');
  expect(wave?.hasAttribute("data-after")).toBe(true);
  expect(wave?.getAttribute("aria-label")).toBe(
    "Wave 3: merges after storage and indexer are settled",
  );
  expect(
    container.querySelector('[data-fork="storage"] .rollout-wave')?.getAttribute("aria-label"),
  ).toBe("Wave 2");
});

const MERGED_AT = "2026-11-06T08:00:00Z";
const verifyRow = (
  service: string,
  number: number,
  verify: NonNullable<NonNullable<TemplateProjection["rows"]>[number]["verify"]>,
) => ({
  service,
  merged: {
    number,
    url: `https://github.com/Azure/osdu-spi-${service}/pull/${number}`,
    at: MERGED_AT,
  },
  verify,
});

it("draws a Verify row as its merged PR, one tag and its age, and says why a filtered merge runs no CI", async () => {
  const run = "https://github.com/Azure/osdu-spi-indexer/actions/runs/7";
  await mount(
    inState("stop", (projection) => {
      projection.stages = projection.stages?.map((stage) =>
        stage.service === "search" ? { service: "search", stage: "Verify" } : stage,
      );
      projection.rows = [
        ...(projection.rows ?? []).filter(
          ({ service }) => !["indexer", "workflow", "indexer-queue", "search"].includes(service),
        ),
        verifyRow("indexer", 70, { state: "running", run }),
        verifyRow("workflow", 88, {
          state: "filtered",
          until: "2026-11-06T08:10:00Z",
          folders: [".github/"],
        }),
        verifyRow("indexer-queue", 78, { state: "awaiting", until: "2026-11-06T08:10:00Z" }),
        verifyRow("search", 61, { state: "held", reason: "Main's runs were not read" }),
      ];
    }),
  );
  expect(section("Verify")?.querySelector(".rollout-section-note")).toBeNull();
  expect(all('.rollout-row[data-stage="Verify"] .rollout-mark')).toHaveLength(0);
  const tag = (fork: string) =>
    container.querySelector<HTMLElement>(`.rollout-row[data-fork="${fork}"] .rollout-tag`);
  expect(
    ["indexer", "workflow", "indexer-queue", "search"].map((fork) => [
      tag(fork)?.textContent,
      tag(fork)?.dataset.tone,
    ]),
  ).toEqual([
    ["CI running", "run"],
    ["no CI run", undefined],
    ["CI not started", undefined],
    ["can't read CI", "warn"],
  ]);
  expect(tag("search")?.title).toBe("Main's runs were not read");
  const pr = container.querySelector<HTMLAnchorElement>('[data-fork="workflow"] .rollout-pr a');
  expect([pr?.textContent, pr?.hasAttribute("data-merged")]).toEqual(["#88", true]);
  expect(container.querySelector('[data-fork="workflow"] .rollout-age')?.textContent).toMatch(
    /ago$/,
  );
  const open = async (fork: string) =>
    act(async () =>
      container.querySelector<HTMLButtonElement>(`.rollout-fork[data-rung="${fork}"]`)?.click(),
    );
  const sources = () =>
    all(".rollout-body .opened-body-sources a").map(({ textContent }) => textContent ?? "");
  await open("workflow");
  expect(container.querySelector(".rollout-body .opened-body-effect")?.textContent).toBe(
    "Only .github/ files changed, and CI skips those.",
  );
  expect(sources()).toEqual(["Sync Template run↗"]);
  await open("indexer");
  expect(container.querySelector(".rollout-body .opened-body-effect")).toBeNull();
  expect(sources()).toEqual(["CI run↗", "Sync Template run↗"]);
  expect(container.querySelector(".rollout-body .rollout-pull")).toBeNull();
});

it("draws a failed Verify run as its tag and CI link, and an unread merge with no PR", async () => {
  const run = "https://github.com/Azure/osdu-spi-workflow/actions/runs/8";
  await mount(
    inState("stop", (projection) => {
      projection.rows = [
        { ...verifyRow("workflow", 88, { state: "failed", run }), wave: { n: 2 } },
        {
          service: "indexer",
          verify: { state: "held", reason: "The fork's merge history was not read" },
        },
      ];
    }),
  );
  const tag = container.querySelector<HTMLElement>('[data-fork="workflow"] .rollout-tag');
  expect([tag?.textContent, tag?.dataset.tone]).toEqual(["CI failed", "bad"]);
  expect(container.querySelector('[data-fork="workflow"] .rollout-wave')).toBeNull();
  expect(container.querySelector('[data-fork="indexer"] .rollout-pr')?.textContent).toBe("");
  await act(async () =>
    container.querySelector<HTMLButtonElement>('.rollout-fork[data-rung="workflow"]')?.click(),
  );
  expect(
    all(".rollout-body .opened-body-sources a").map(({ textContent }) => textContent),
  ).toContain("CI run↗");
});

it("says only that CI skips the files when a filtered merge's folders were not read", async () => {
  await mount(
    inState("stop", (projection) => {
      projection.rows = [verifyRow("workflow", 88, { state: "filtered" })];
    }),
  );
  await act(async () =>
    container.querySelector<HTMLButtonElement>('.rollout-fork[data-rung="workflow"]')?.click(),
  );
  expect(container.querySelector(".rollout-body .opened-body-effect")?.textContent).toBe(
    "Only files CI skips changed.",
  );
});

it.each([
  [
    "2 forks count as current",
    { word: "at", at: "2026-11-06T08:10:00Z" },
    "2 forks count as current at ",
  ],
  [
    "1 fork counts as current",
    { word: "at", at: "2026-11-06T08:10:00Z" },
    "1 fork counts as current at ",
  ],
  ["Waiting on CI", undefined, "Waiting on CI"],
  ["Waiting on CI", { word: "until", at: "2026-11-06T08:10:00Z" }, "Waiting on CI until "],
  ["Can't check CI", undefined, "Can't check CI"],
] as const)("titles the wait card %s, ending on its local time", async (headline, clock, lead) => {
  await mount(
    inState("stop", (projection) => {
      projection.move = {
        next: "wait",
        headline,
        line: "",
        count: 0,
        forks: [],
        atLeast: false,
        ...(clock ? { clock } : {}),
      };
    }),
  );
  const title = container.querySelector(".rollout-move h3")?.textContent ?? "";
  if (clock) expect(title).toBe(`${lead}${clockTime(clock.at, { hint: false })}`);
  else expect(title).toBe(lead);
  expect(title).not.toMatch(/\(in /);
  expect(container.querySelector(".rollout-move p")).toBeNull();
});

it("draws a section's shared note once on its header, not on each row", async () => {
  await mount(
    inState("deliver", (projection) => {
      projection.sections = [{ stage: "Deliver", note: "PR carries +6" }];
    }),
  );
  const head = section("Deliver")?.querySelector(".rollout-section-note");
  expect(head?.textContent).toBe("PR carries +6");
  expect(all('.rollout-row[data-stage="Deliver"] .rollout-tag')).toHaveLength(0);
  await act(async () => root.unmount());
  root = createRoot(container);
  await mount(inState("stop"));
  expect(section("Review")?.querySelector(".rollout-section-note")?.textContent).toBe(
    "held by the stop",
  );
  expect(
    section("Review")
      ?.querySelector(".rollout-section-note [role=img]")
      ?.getAttribute("aria-label"),
  ).toBe("Held");
  expect(
    all('.rollout-row[data-stage="Review"] .rollout-tag').map(({ textContent }) => textContent),
  ).toEqual(["own diff"]);
});

it("says all forks current in one line and tallies Current's notes on its segment", async () => {
  await mount(inState("current"));
  expect(container.querySelector(".rollout-forks .rollout-box")?.textContent).toBe(
    "All forks current",
  );
  expect(all(".rollout-forks .rollout-row")).toHaveLength(0);
  const current = container.querySelector<HTMLElement>('.rollout-seg[data-stage="Current"]');
  expect(current?.querySelector("b")?.textContent).toBe("13");
  expect(current?.title).toBe("10 no CI run · 3 nothing to take");
  expect(current?.getAttribute("aria-label")).toMatch(
    /^13 Current, 10 no CI run · 3 nothing to take: \w/,
  );
  expect(container.querySelector(".rollout-none")?.textContent).toBe(
    "Nothing past the forks' markers",
  );
  expect(container.querySelector(".rollout-move h3")?.textContent).toBe("Rollout done");
  expect(container.querySelector(".rollout-move button.btn, .rollout-move [disabled]")).toBeNull();
});

it("sits a fork core could not read in Not read, never in Current", async () => {
  await mount(
    inState("current", (projection) => {
      projection.stages = projection.stages?.map((stage) =>
        stage.service === "legal"
          ? { service: "legal", stage: "Not read", note: "Evidence" }
          : stage,
      );
    }),
  );
  expect(rowsIn("Not read")).toEqual(["legal"]);
  const current = container.querySelector<HTMLElement>('.rollout-seg[data-stage="Current"]');
  expect(current?.getAttribute("aria-label")).not.toContain("legal");
  expect(current?.querySelector("b")?.textContent).toBe("12");
  expect(container.querySelector(".rollout-all-current")).toBeNull();
  expect(container.querySelector('[data-fork="legal"] .rollout-tag')?.textContent).toBe(
    "not read · Evidence ›",
  );
});

it("draws an old snapshot without the optional facts and without errors", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const old = asOldSnapshot(loadFixture("snapshot-1106.json"));
  await mount(old);
  expect(container.querySelector(".rollout-status")).toBeNull();
  expect(container.querySelector(".template-version")).toBeNull();
  expect(container.querySelector(".rollout-changes")).toBeNull();
  expect(rowsIn("Review")).toHaveLength(13);
  expect(container.querySelector(".rollout-move h3")?.textContent).toBe(
    "Held: partition, merge history not read",
  );
  expect(container.querySelector('[data-fork="legal"] .rollout-pr a')?.textContent).toBe("#66");
  await act(async () => root.unmount());
  root = createRoot(container);
  const body = structuredClone(old);
  const engineering = body.briefing.places?.find(({ place }) => place === "engineering");
  if (!engineering) throw new Error("6 Nov has the engineering place");
  const visual = structuredClone(sweep1116.visual);
  engineering.visual = visual;
  await mount(ViewSnapshotSchema.parse(body));
  expect(container.querySelector(".rollout-move")).toBeNull();
  expect(rowsIn("Not read")).toEqual(["partition", "entitlements", "legal", "schema", "storage"]);
  const count = (stage: string) => section(stage)?.querySelector(".rollout-count");
  expect(count("Deliver")?.querySelector("[aria-hidden]")?.textContent).toBe("7+");
  expect(count("Not read")?.textContent).toBe("5");
  if (visual?.kind !== "rollout") throw new Error("16 Nov is a rollout");
  visual.projection = structuredClone(projection1116.projection);
  for (const fork of visual.projection.forks) {
    if (fork.service === "partition") Object.assign(fork, { stage: "pr-open", prTarget: "older" });
    if (fork.service === "entitlements")
      Object.assign(fork, { stage: "pr-open", prTarget: "current" });
  }
  await act(async () => root.unmount());
  root = createRoot(container);
  await mount(ViewSnapshotSchema.parse(body));
  expect(rowsIn("Deliver")).toEqual(expect.arrayContaining(["partition", "indexer", "unit"]));
  expect(rowsIn("Review")).toEqual(["entitlements"]);
  expect(count("Deliver")?.textContent).toBe(String(rowsIn("Deliver").length));
  expect(
    all('.rollout-row[data-fork="indexer"], .rollout-row[data-fork="storage"]').map((row) =>
      [...row.querySelectorAll(".rollout-mark")].map((mark) => mark.getAttribute("title")),
    ),
  ).toEqual([[], []]);
  expect(container.querySelector(".template-own")).not.toBeNull();
  expect(errors).not.toHaveBeenCalled();
  errors.mockRestore();
});

it("draws a retained step, marks a target without one, and leaves any other absent step cell empty", async () => {
  await mount(
    inState("waves", (projection) => {
      const target = projection.changes?.[0];
      if (!target?.target) throw new Error("waves has a target change");
      delete target.step;
      const other = { ...structuredClone(target), title: "docs: other", target: false };
      projection.changes = [target, other, { ...structuredClone(target), step: "+7" }];
    }),
  );

  const cells = all(".rollout-step").map((cell) => ({
    step: cell.textContent,
    marks: [...cell.querySelectorAll(".rollout-mark")].map((mark) => mark.getAttribute("title")),
  }));
  expect(cells).toEqual([
    { step: "", marks: ["The target"] },
    { step: "", marks: [] },
    { step: "+7", marks: ["The target"] },
  ]);
});

/** The 6 Nov snapshot with 16 Nov's slots, and with them 16 Nov's projection when asked. */
function sweep16Nov(withProjection: boolean) {
  const body = structuredClone(loadFixture("snapshot-1106.json"));
  const engineering = body.briefing.places?.find(({ place }) => place === "engineering");
  if (!engineering) throw new Error("6 Nov has the engineering place");
  const visual = structuredClone(sweep1116.visual);
  if (visual?.kind !== "rollout") throw new Error("16 Nov is a rollout");
  if (withProjection) visual.projection = structuredClone(projection1116.projection);
  engineering.visual = visual;
  return ViewSnapshotSchema.parse(body);
}

it.each([
  ["the mock's waves", () => inState("waves"), "partition"],
  ["16 Nov's slots alone", () => sweep16Nov(false), "file"],
  ["16 Nov's projection", () => sweep16Nov(true), "file"],
])(
  "focuses the track's Current segment for an old rung route on %s's Current fork",
  async (_name, snapshot, fork) => {
    setOpenSelection({ kind: "rung", id: fork });
    await mount(snapshot());
    const current = container.querySelector<HTMLElement>('.rollout-seg[data-stage="Current"]');
    expect(current?.getAttribute("aria-label")).toContain(fork);
    expect(document.activeElement).toBe(current);
    expect(container.querySelector(`.rollout-fork[data-rung="${fork}"]`)).toBeNull();
    expect(container.querySelector(".rollout-body")).toBeNull();
    expect(openSelection()).toBeNull();
  },
);

it("opens no row when the Current fork a rung route named later leaves Current", async () => {
  setOpenSelection({ kind: "rung", id: "partition" });
  await mount(inState("waves"));
  await mount(
    inState("waves", (projection) => {
      projection.stages = projection.stages?.map((stage) =>
        stage.service === "partition" ? { service: "partition", stage: "Review" } : stage,
      );
    }),
  );
  expect(container.querySelector('.rollout-fork[data-rung="partition"]')).not.toBeNull();
  expect(container.querySelector(".rollout-body")).toBeNull();
});

it.each([
  ["the mock's waves", () => inState("waves"), "indexer"],
  ["16 Nov's slots alone", () => sweep16Nov(false), "indexer"],
  ["16 Nov's projection", () => sweep16Nov(true), "indexer"],
])(
  "opens an old rung route on %s at that fork's row in place, and gives focus back when it closes",
  async (_name, snapshot, fork) => {
    setOpenSelection({ kind: "rung", id: fork });
    await mount(snapshot());
    const head = container.querySelector<HTMLElement>(`.rollout-fork[data-rung="${fork}"]`);
    expect(head?.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(head);
    expect(container.querySelector(".rollout-body")?.previousElementSibling).toBe(
      head?.closest(".rollout-row"),
    );
    expect(container.querySelectorAll(".popover")).toHaveLength(0);
    await act(async () =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    expect(openSelection()).toBeNull();
    expect(container.querySelector(".rollout-body")).toBeNull();
    expect(document.activeElement).toBe(head);
  },
);

it("opens a row to its PR's body", async () => {
  setOpenSelection({ kind: "rung", id: "indexer" });
  await mount(inState("waves"));
  expect(container.querySelector(".rollout-body .rollout-pull dd code")?.textContent).toBeTruthy();
});

it("draws the move with its links and Ask about this, and no button before M4", async () => {
  await mount(inState("stop"));
  const move = container.querySelector(".rollout-move");
  expect(move?.querySelector("h3")?.textContent).toBe("Fix storage forward in osdu-spi");
  expect(move?.querySelector("p")?.textContent).toBe(
    "Deploy and Test failed in storage's own suite",
  );
  expect([...(move?.querySelectorAll("a") ?? [])].map(({ href }) => href)).toEqual([
    "https://github.com/Azure/osdu-spi-storage/actions/runs/1",
    "https://github.com/Azure/osdu-spi-storage/commit/1a2b3c4",
  ]);
  expect([...(move?.querySelectorAll("a") ?? [])].map(({ textContent }) => textContent)).toEqual([
    "Failed run↗",
    "Last good main↗",
  ]);
  expect(
    [...(move?.querySelectorAll("button") ?? [])].map(({ textContent }) => textContent),
  ).toEqual(["Ask"]);
  expect(all(".rollout-seg[data-move]").map(({ dataset }) => dataset.stage)).toEqual(["Stopped"]);
  await act(async () => setOpenSelection({ kind: "item", id: "rollout" }));
  expect(move?.hasAttribute("data-selected")).toBe(true);
  expect(container.querySelectorAll(".popover")).toHaveLength(0);
});

it("links Stack from a held move card and draws no button but Ask about this", async () => {
  await mount(inState("held"));
  const card = container.querySelector(".rollout-move");
  expect(card?.querySelector("h3")?.textContent).toBe("Held: the environment is in maintenance");
  expect(card?.querySelector<HTMLAnchorElement>("a.rollout-place")?.getAttribute("href")).toBe(
    "#today/stack",
  );
  expect(
    [...(card?.querySelectorAll("button") ?? [])].every((button) =>
      button.classList.contains("ask-about"),
    ),
  ).toBe(true);
});

it("carries osdu-spi main's SHA in the repository menu, as on the version line's hover", async () => {
  await mount(inState("waves"));
  const sha = "9a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
  expect(container.querySelector(".template-version")?.getAttribute("title")).toBe(sha);
  await act(async () => container.querySelector<HTMLElement>(".repo-menu-trigger")?.click());
  expect(document.querySelector(".template-menu-head code")?.textContent).toBe(sha);
  await act(async () =>
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
});
