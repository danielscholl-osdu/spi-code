// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type FocusItem,
  type Since,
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
import Today from "../today/index.js";

const loadFixture = fixtureLoader(readFixture);
type Engineering = NonNullable<ViewSnapshot["briefing"]["places"]>[number];
const sweep1116: { visual: Engineering["visual"]; since: Since; item: Partial<FocusItem> } =
  JSON.parse(readFileSync(resolve("apps/window/src/views/template/rollout-1116.json"), "utf8"));
const opened1116 = JSON.parse(
  readFileSync(resolve("apps/window/src/components/opened-body/sweep-1116.json"), "utf8"),
) as { lines: NonNullable<ViewSnapshot["briefing"]["lines"]> };
/** An illustrative mid-rollout projection on the 16 Nov forks: the canvas board's shape. */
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
  await act(async () => root.unmount());
  container.remove();
  harness.restore();
});

/** The Nov 6 snapshot carrying core's rollout fields from the 16 Nov sweep behind the mock. */
function snapshot1116(): ViewSnapshot {
  const body = structuredClone(loadFixture("snapshot-1106.json"));
  const engineering = body.briefing.places?.find(({ place }) => place === "engineering");
  if (!engineering) throw new Error("No engineering place in snapshot-1106.json");
  engineering.visual = structuredClone(sweep1116.visual);
  body.briefing.since = structuredClone(sweep1116.since);
  body.provenance =
    body.provenance?.filter(({ path }) => !path.startsWith("/briefing/lines/")) ?? [];
  body.briefing.lines = body.briefing.lines?.map((line) =>
    structuredClone(
      opened1116.lines.find((next) => next.id === line.id && next.id === "waiting:rollout") ?? line,
    ),
  );
  const replace = (items: typeof body.briefing.focus) =>
    items.map((item) =>
      item.id === "rollout" ? { ...item, ...structuredClone(sweep1116.item) } : item,
    );
  body.briefing.focus = replace(body.briefing.focus);
  body.briefing.rest = replace(body.briefing.rest);
  return ViewSnapshotSchema.parse(body);
}

async function mount(body: ViewSnapshot) {
  const selection = createSelectionStore({ postMessage: vi.fn() });
  const store = createWatchStore(vi.fn(), selection);
  store.setState({ snapshot: { cursor: body.cursor, body } });
  await act(async () => root.render(<Today store={store} tab="template" />));
  return selection;
}

const rungs = () =>
  [...container.querySelectorAll<HTMLElement>(".rollout-rung")].map((rung) => ({
    service: rung.querySelector("b")?.textContent,
    stage: rung.dataset.stage,
    member: rung.dataset.member !== undefined,
  }));
const services = (stage: string) =>
  rungs()
    .filter((rung) => rung.stage === stage)
    .map(({ service }) => service);
const stageBoxes = () =>
  [...container.querySelectorAll<HTMLElement>(".rollout-stage")].map((box) => [
    box.querySelector(".rollout-stage-word")?.textContent,
    Number(box.querySelector(".rollout-stage-count")?.textContent),
  ]);

it("ladders the 16 Nov rollout from an older sweep's slots: 1 verified, 5 merged and verifying, 7 to dispatch with the dot", async () => {
  await mount(snapshot1116());
  expect(container.querySelector(".rollout-title")?.textContent).toBe(
    "Rollout of osdu-spi commit 1a4730d ↗",
  );
  expect(rungs()).toHaveLength(13);
  expect(services("verified")).toEqual(["file"]);
  expect(services("merged-verifying")).toEqual([
    "partition",
    "entitlements",
    "legal",
    "schema",
    "storage",
  ]);
  const todo = [
    "indexer",
    "search",
    "workflow",
    "indexer-queue",
    "unit",
    "crs-catalog",
    "crs-conversion",
  ];
  expect(services("to-dispatch")).toEqual(todo);
  expect(
    rungs()
      .filter(({ member }) => member)
      .map(({ service }) => service),
  ).toEqual(todo);
  expect(stageBoxes()).toEqual([
    ["To dispatch", 7],
    ["Merged · verifying", 5],
    ["Verified", 1],
  ]);
  expect(container.querySelector(".rollout-batch, .rollout-positions")).toBeNull();
  expect(container.querySelector(".rollout-member")?.textContent).toBe(
    "on Today: the 7 forks the template hasn't reached",
  );
});

it("shows not read, never merged, for an occupied fork whose Sync Template result was not read", async () => {
  const unread = snapshot1116();
  const row = unread.briefing.since?.rows.find(({ workflow }) => workflow === "template");
  const partition = row?.slots.find(({ service }) => service === "partition");
  if (!partition) throw new Error("No partition slot in the template row");
  partition.state = "unknown";
  await mount(unread);
  expect(services("unread")).toEqual(["partition"]);
  expect(services("merged-verifying")).toEqual(["entitlements", "legal", "schema", "storage"]);

  const noSince = snapshot1116();
  delete noSince.briefing.since;
  await mount(noSince);
  expect(services("merged-verifying")).toEqual([]);
  expect(services("unread")).toEqual(["partition", "entitlements", "legal", "schema", "storage"]);
  expect(services("verified")).toEqual(["file"]);
});

it("draws no member dot when the dispatch is not the operator's move", async () => {
  const body = snapshot1116();
  for (const item of [...body.briefing.focus, ...body.briefing.rest])
    if (item.id === "rollout") delete item.actor;
  await mount(body);
  expect(services("to-dispatch")).toHaveLength(7);
  expect(rungs().some(({ member }) => member)).toBe(false);
  expect(container.querySelector(".rollout-member")).toBeNull();
});

const clickRung = async (service: string) => {
  const button = container.querySelector<HTMLButtonElement>(`[data-rung="${service}"]`);
  if (!button) throw new Error(`Missing rung ${service}`);
  await act(async () => button.click());
  return button;
};
const dialog = () => container.querySelector<HTMLElement>('[role="dialog"]');

it("opens indexer's dispatch member with its deadline, all seven forks and template change", async () => {
  await mount(snapshot1116());
  const button = await clickRung("indexer");
  expect(dialog()?.querySelector("time")?.dateTime).toBe("2026-11-17T08:00:00.000Z");
  expect(dialog()?.textContent).toContain(
    "The template hasn't reached 7 forks: indexer, search, workflow, indexer-queue, unit, crs-catalog, crs-conversion.",
  );
  expect(dialog()?.querySelector('[data-kind="compare"]')?.getAttribute("href")).toContain(
    `/compare/`,
  );
  expect(dialog()?.querySelectorAll("button")).toHaveLength(1);
  expect(openSelection()).toEqual({ kind: "rung", id: "indexer" });
  expect(document.activeElement).toBe(dialog());
  await act(async () =>
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })),
  );
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(button);
});

it("opens a merged partition rung with the read result, pending verification and its latest template run", async () => {
  const body = snapshot1116();
  const runs = body.services?.find(({ service }) => service === "partition")?.runs;
  if (!runs) throw new Error("No partition runs");
  const source = "https://github.com/Azure/osdu-spi-partition/actions/runs/123456";
  runs.push({
    id: "run:template-new",
    workflow: "Sync Template",
    result: "success",
    time: "2026-11-16T23:00:00Z",
    url: source,
  });
  runs.push({
    id: "run:template-old",
    workflow: "Sync Template",
    result: "failure",
    time: "2026-11-15T23:00:00Z",
    url: `${source}0`,
  });
  await mount(body);
  await clickRung("partition");
  expect(dialog()?.textContent).toContain("partition has merged v1.4.0 +94.");
  expect(dialog()?.textContent).toContain(
    "Verification of the new template on main has not been read as green yet.",
  );
  expect(dialog()?.querySelector('[data-kind="run"]')?.getAttribute("href")).toBe(source);
  expect(dialog()?.querySelector('[data-kind="compare"]')).not.toBeNull();
  expect(dialog()?.querySelector(".opened-body-place")).toBeNull();
  await act(async () => dialog()?.querySelector<HTMLAnchorElement>('[data-kind="run"]')?.click());
  expect(harness.spi.openExternal).toHaveBeenCalledWith(source);
});

it("opens a verified rung without claiming unread merges or inventing a run", async () => {
  const body = snapshot1116();
  delete body.briefing.since;
  const file = body.services?.find(({ service }) => service === "file");
  if (file) file.runs = [];
  await mount(body);
  await clickRung("file");
  expect(dialog()?.textContent).toContain("No Sync Template result was read.");
  expect(dialog()?.textContent).not.toContain("has merged");
  expect(dialog()?.querySelector('[data-kind="run"]')).toBeNull();
  await act(async () => document.body.click());
  expect(dialog()).toBeNull();
});

const dialogs = () =>
  [...container.querySelectorAll<HTMLElement>('[role="dialog"]')].map(
    ({ dataset }) => dataset.selection,
  );

it("reopens a rung from its selection and anchors a stepped dispatch member at a pending fork", async () => {
  setOpenSelection({ kind: "rung", id: "partition" });
  await mount(snapshot1116());
  expect(dialogs()).toEqual(["rung~partition"]);
  await act(async () => setOpenSelection(null));
  const item = container.querySelector<HTMLButtonElement>(
    '.place-item-content[data-selection-id="rollout"]',
  );
  await act(async () => item?.click());
  expect(dialogs()).toEqual(["item~rollout"]);
  expect(container.querySelector('[data-rung="indexer"]')?.getAttribute("aria-expanded")).toBe(
    "true",
  );
});

/** The 16 Nov sweep carrying core's projection and osdu-spi's runs, edited per case. */
function projected(
  edit: (projection: TemplateProjection, runs: TemplateRuns) => void = () => {},
): ViewSnapshot {
  const body = snapshot1116();
  const visual = body.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  if (visual?.kind !== "rollout") throw new Error("No rollout visual");
  const { projection, runs } = structuredClone(projection1116);
  edit(projection, runs);
  visual.projection = projection;
  visual.runs = runs;
  return ViewSnapshotSchema.parse(body);
}

const fork = (projection: TemplateProjection, service: string) => {
  const found = projection.forks.find((fork) => fork.service === service);
  if (!found) throw new Error(`No ${service} in the projection`);
  return found;
};
const positionRows = () =>
  [...container.querySelectorAll(".rollout-position")].map((li) => [
    li.querySelector(".rollout-position-marker")?.textContent,
    li.querySelector(".rollout-position-behind")?.textContent,
    [...li.querySelectorAll("[data-fork]")].map((chip) => chip.textContent),
  ]);
const batchLine = () => {
  const line = container.querySelector(".rollout-batch");
  return [
    line?.querySelector("strong")?.textContent,
    ...[...(line?.querySelectorAll("span") ?? [])].map((span) => span.textContent),
  ];
};
const notes = (service: string) =>
  [...container.querySelectorAll(`[data-rung="${service}"] .rollout-note`)].map(
    (note) => note.textContent,
  );

it("draws each fork under core's own stage and word, whatever stage core gives it", async () => {
  const stages = [
    "to-dispatch",
    "waiting",
    "dispatching",
    "pr-open",
    "checking",
    "merged-verifying",
    "verified",
    "current",
    "failed",
    "unread",
  ] as const;
  await mount(
    projected((projection) => {
      projection.forks.forEach((fork, at) => {
        fork.stage = stages[at % stages.length] ?? "unread";
      });
    }),
  );
  expect(stageBoxes()).toEqual([
    ["To dispatch", 2],
    ["Waiting", 2],
    ["Dispatching", 2],
    ["PR open", 1],
    ["Checking", 1],
    ["Merged · verifying", 1],
    ["Verified", 1],
    ["Current", 1],
    ["Failed", 1],
    ["Not read", 1],
  ]);
  expect(services("unread")).toEqual(["indexer-queue"]);
  expect(container.querySelector('[data-rung="indexer-queue"]')?.getAttribute("aria-label")).toBe(
    "indexer-queue: not read",
  );
});

it("says not read, never to dispatch, for a fork core could not read", async () => {
  await mount(
    projected((projection) => {
      const indexer = fork(projection, "indexer");
      indexer.stage = "unread";
      indexer.nextBatch = false;
      delete indexer.behind;
      delete indexer.adopted;
      indexer.detail = "template position not read";
      const [, moved] = projection.groups;
      if (moved) moved.services = ["search", "workflow"];
      projection.groups.push({ services: ["indexer"] });
    }),
  );
  expect(services("unread")).toEqual(["indexer"]);
  expect(services("to-dispatch")).toEqual(["search", "workflow"]);
  expect(notes("indexer")).toEqual(["template position not read"]);
  expect(positionRows().at(-1)).toEqual(["not read", "", ["indexer"]]);
});

it("groups forks by the marker core proved, two markers at the same distance on two rows", async () => {
  await mount(projected());
  expect(positionRows()).toEqual([
    [
      "1a4730d head",
      "on the head",
      ["partition", "entitlements", "legal", "schema", "file", "storage"],
    ],
    ["d3ddff5", "2 behind", ["indexer", "search", "workflow"]],
    ["9e21b07", "2 behind", ["indexer-queue", "unit", "crs-catalog", "crs-conversion"]],
  ]);
});

it("groups forks by how far behind only where core proved no marker: 0, 2 and 5", async () => {
  await mount(
    projected((projection) => {
      for (const fork of projection.forks) {
        delete fork.adopted;
        fork.behind = fork.stage === "to-dispatch" ? 2 : fork.stage === "waiting" ? 5 : 0;
      }
      projection.groups = [{ behind: 0, services: projection.forks.map(({ service }) => service) }];
    }),
  );
  expect(positionRows()).toEqual([
    [
      "marker not read",
      "on the head",
      ["partition", "entitlements", "legal", "schema", "file", "storage"],
    ],
    ["marker not read", "2 behind", ["indexer", "search", "workflow"]],
    ["marker not read", "5 behind", ["indexer-queue", "unit", "crs-catalog", "crs-conversion"]],
  ]);
});

it("names the next batch and its size where it is smaller than the forks the template hasn't reached", async () => {
  await mount(projected());
  expect(stageBoxes().slice(0, 2)).toEqual([
    ["To dispatch", 3],
    ["Waiting", 4],
  ]);
  const box = container.querySelector('.rollout-stage[data-stage="to-dispatch"]');
  expect(box?.querySelector(".rollout-batch")).not.toBeNull();
  expect(batchLine()).toEqual([
    "Next batch: 3 forks",
    "Sync all forks · indexer, search, workflow · 4 wait",
  ]);
  expect(container.querySelector(".rollout-batch")?.getAttribute("title")).toBe(
    "indexer, search, workflow",
  );
  expect(
    container.querySelector(".rollout-batch button, .rollout-stage button.rollout-dispatch"),
  ).toBeNull();
});

it.each([
  [
    "held, with a target not read",
    (batch: TemplateProjection["batch"]) => {
      batch.state = "held";
      batch.reason = "the environment holds the lanes";
      batch.unreadTargets = 1;
    },
    [
      "Next batch held: 3 forks",
      "Sync all forks · indexer, search, workflow · 4 wait",
      "the environment holds the lanes",
      "1 not read",
    ],
  ],
  [
    "unavailable, with unread forks left out",
    (batch: TemplateProjection["batch"]) => {
      Object.assign(batch, {
        state: "unavailable",
        label: "Sync all forks · 0",
        count: 0,
        targets: [],
        excludedUnread: 13,
        reason: "every fork is on v1.4.0 +80 or its PR carries it",
      });
    },
    [
      "No batch to dispatch",
      "every fork is on v1.4.0 +80 or its PR carries it",
      "13 forks not read, left out",
    ],
  ],
])("words a batch %s as core gives it", async (_case, edit, words) => {
  await mount(projected(({ batch }) => edit(batch)));
  expect(batchLine()).toEqual(words);
});

it.each([
  ["an open PR on an older target", { stage: "pr-open", prTarget: "older" }, ["older target"]],
  [
    "an open PR whose target was not read",
    { stage: "pr-open", prTarget: "unread" },
    ["target not read"],
  ],
  ["an open PR on the current target", { stage: "pr-open", prTarget: "current" }, []],
  [
    "new commits that change no synced file",
    { stage: "current", detail: "8 commits, none synced" },
    ["8 commits, none synced"],
  ],
  ["runs not read", { stage: "unread", detail: "runs not read" }, ["runs not read"]],
] as const)("notes %s on the fork", async (_case, change, words) => {
  await mount(
    projected((projection) => {
      Object.assign(fork(projection, "crs-catalog"), change);
    }),
  );
  expect(services(change.stage)).toContain("crs-catalog");
  expect(notes("crs-catalog")).toEqual(words);
});

it("says a proved marker's distance is not read when core could not read it now", async () => {
  await mount(
    projected((projection) => {
      for (const service of ["indexer", "search", "workflow"]) {
        const found = fork(projection, service);
        found.stage = "unread";
        delete found.behind;
      }
      const group = projection.groups[1];
      if (group) delete group.behind;
    }),
  );
  expect(positionRows()[1]).toEqual([
    "d3ddff5",
    "distance not read",
    ["indexer", "search", "workflow"],
  ]);
});

it.each([
  ["a fresh fork first", ["search", "workflow", "indexer"], 2],
  ["the retained fork first", ["indexer", "search", "workflow"], undefined],
])(
  "gives each fork in a marker group its own distance, with %s",
  async (_case, members, groupBehind) => {
    await mount(
      projected((projection) => {
        const indexer = fork(projection, "indexer");
        indexer.stage = "unread";
        delete indexer.behind;
        const group = projection.groups[1];
        if (!group) throw new Error("No d3ddff5 group");
        group.services = members;
        if (groupBehind === undefined) delete group.behind;
        else group.behind = groupBehind;
      }),
    );
    const rows = [...container.querySelectorAll(".rollout-position")];
    expect(rows.filter((row) => row.querySelector("code")?.textContent === "d3ddff5")).toHaveLength(
      1,
    );
    const distances = Object.fromEntries(
      [...(rows[1]?.querySelectorAll("[data-fork]") ?? [])].map((chip) => [
        chip.textContent,
        chip.closest(".rollout-position-forks")?.previousElementSibling?.textContent,
      ]),
    );
    expect(distances).toEqual({
      search: "2 behind",
      workflow: "2 behind",
      indexer: "distance not read",
    });
  },
);

const runRows = () =>
  [...container.querySelectorAll<HTMLElement>(".template-runs [data-run]")].map((row) => [
    row.querySelector(".yours-where")?.textContent,
    row.querySelector(".yours-what")?.textContent,
    row.querySelector(".yours-n1")?.textContent,
    row.querySelector(".yours-open a")?.getAttribute("href"),
  ]);
const runsQuiet = () =>
  [...container.querySelectorAll(".template-runs-quiet")].map((line) => line.textContent);

it.each([
  ["read", [], 2],
  ["partial", ["⌀ Older runs were not read."], 2],
  ["empty", ["No runs on osdu-spi."], 0],
  ["not-read", ["⌀ osdu-spi's runs were not read."], 0],
] as const)("draws osdu-spi's runs %s as core read them", async (state, quiet, rows) => {
  await mount(
    projected((_projection, runs) => {
      runs.state = state;
      if (!rows) runs.rows = [];
    }),
  );
  expect(container.querySelector(".template-runs")?.getAttribute("data-state")).toBe(state);
  expect(runsQuiet()).toEqual(quiet);
  expect(runRows()).toEqual(
    rows
      ? [
          [
            "Validate",
            "feat: carry the lane cap into Sync Template",
            "success",
            "https://github.com/Azure/osdu-spi/actions/runs/48100000002",
          ],
          [
            "Release",
            "chore: release 1.5.0",
            "failure",
            "https://github.com/Azure/osdu-spi/actions/runs/48100000001",
          ],
        ]
      : [],
  );
});
