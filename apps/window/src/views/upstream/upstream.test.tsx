// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { UpstreamPlace, UpstreamRow, ViewSnapshot } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import {
  leaveEvidence,
  navigate,
  type OpenSelection,
  openSelection,
  parseRoute,
  relaunch,
  setOpenSelection,
} from "../../app/navigation.js";
import { Shell } from "../../app/Shell.js";
import { PINS_STORAGE_KEY } from "../../store/pins.js";
import { watchStore } from "../../store/watch.js";
import { fixtureLoader, installSpi } from "../../test-utils/harness.js";
import { threadStore } from "../../threads/store.js";
import Upstream from "./index.js";
import { upstreamSession } from "./session.js";
import { shown } from "./words.js";

const loadFixture = fixtureLoader(readFixture);
const initial = watchStore.getState();
const initialThreads = threadStore.getState();
let host: HTMLDivElement;
let unmount: () => Promise<void>;

async function render(body: ViewSnapshot | null, reading = false, node = <Upstream />) {
  watchStore.setState({
    snapshot: body && { cursor: body.cursor, body },
    sweepRequest: reading ? { id: "r", previousSweep: null } : null,
  } as Partial<typeof initial>);
  await act(async () => root.render(node));
}

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  window.location.hash = "#upstream";
  installSpi();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
});
afterEach(async () => {
  await unmount();
  watchStore.setState(initial, true);
  threadStore.setState(initialThreads, true);
  upstreamSession.setState({ lens: "fork" }, true);
  setOpenSelection(null);
  relaunch();
  window.location.hash = "";
});

const row = (change: Partial<UpstreamRow>): UpstreamRow => ({
  id: "row",
  icon: "upstream",
  where: { fork: "search" },
  what: { count: { n: 9, atLeast: true }, word: "commits" },
  status: [
    { count: { n: 1, atLeast: false }, word: "failed", section: "blocked" },
    { count: { n: 0, atLeast: true }, word: "to upgrade", section: "waiting" },
  ],
  ...change,
});

function snapshotOf(change: (place: UpstreamPlace) => void = () => {}) {
  const body = structuredClone(loadFixture("snapshot-1106.json"));
  if (!body.upstreamPlace) throw new Error("The fixture has no Upstream place");
  change(body.upstreamPlace);
  return body;
}

const queued = (change: Partial<UpstreamRow> = {}) =>
  snapshotOf((place) => {
    const { queued } = place.stages;
    queued.cell = {
      tone: "bad",
      value: { count: { n: 3, atLeast: false }, word: "stopped" },
      sub: [{ count: { n: 59, atLeast: true }, word: "commits" }],
      gaps: [],
    };
    queued.chips = { blocked: { n: 3, atLeast: false }, todo: { n: 5, atLeast: true } };
    queued.notes = ["Waiting for cascade on search."];
    queued.fork = { sections: [{ id: "blocked", label: "Blocked", rows: [row(change)] }] };
    place.opens = "queued";
  });

const text = (selector: string) =>
  [...host.querySelectorAll(selector)].map((node) => node.textContent);
const pressed = () =>
  [...host.querySelectorAll(".fleet-hit")].map((node) => node.getAttribute("aria-pressed"));
const item = (id: string): OpenSelection => ({ kind: "item", id });
const unmountPage = () => act(async () => root.render(null));
const click = (selector: string) =>
  act(async () => host.querySelector<HTMLElement>(selector)?.click());

it.each([
  [0, false, "0"],
  [0, true, "?"],
  [12, false, "12"],
  [12, true, "12+"],
])("draws %d, at least %s, as %s", (n, atLeast, drawn) => {
  expect(shown({ n, atLeast })).toBe(drawn);
});

it("names and starts its tab row's Program draft on Upstream", async () => {
  await render(queued());
  expect(host.querySelector(".place-header .ask-in")).toBeNull();
  const control = host.querySelector<HTMLButtonElement>(".today-tabrow > .ask-in");
  expect(control?.getAttribute("aria-label")).toBe("New thread on Upstream");
  expect(control?.getAttribute("title")).toBe("New thread on Upstream");
  expect(control?.textContent).toBe("");
  await act(async () => control?.click());
  expect(threadStore.getState().draft).toMatchObject({
    scope: "program",
    from: { label: "Upstream", route: { kind: "upstream" } },
  });
  await act(async () =>
    threadStore.getState().sendDraft({ words: "Why is it queued?", chipOnly: false }, () => {}),
  );
  expect(vi.mocked(window.spi.postMessage).mock.calls.map(([message]) => message)).toContainEqual(
    expect.objectContaining({
      type: "thread.start",
      payload: expect.objectContaining({
        scope: "program",
        title: "Why is it queued?",
        startedOn: "upstream",
      }),
    }),
  );
});

it("opens on the place's stage and draws another stage's sheet when its cell is chosen", async () => {
  await render(queued());
  expect(pressed()).toEqual(["false", "true", "false"]);
  expect(text(".yours-head h2")).toEqual(["Blocked"]);
  expect(text(".today-filter-note")).toEqual(["Waiting for cascade on search."]);
  expect(text(".today-tab-count")).toEqual(["3 blocked", "5+ to do"]);
  await click('[data-station="open"] .fleet-hit');
  expect(pressed()).toEqual(["true", "false", "false"]);
  expect(text(".yours-head h2")).toEqual(["In review", "Backlog"]);
  expect(text(".today-tab-count")).toEqual([]);
  expect(text(".today-filter-note")).toEqual([]);
});

it("draws a row's counts, pairs and mark through Today's row", async () => {
  await render(queued({ gaps: [{ id: "g", text: "search's upstream queue" }] }));
  expect(text(".yours-what")).toEqual(["9+ commits"]);
  expect(text(".yours-n1")).toEqual(["1failed"]);
  expect(text(".yours-n2")).toEqual(["?to upgrade"]);
  expect(host.querySelector(".yours-status .today-gap")?.getAttribute("data-tip")).toBe(
    "Not read: search's upstream queue",
  );
});

it("draws a queued row's one state as a weighted chip, with its not-read mark after it", async () => {
  const chip = (tone: "bad" | "warn" | "line" | "work" | "quiet", word: string) =>
    row({ id: word, status: [{ count: { n: 1, atLeast: false }, word, chip: tone }] });
  const body = queued();
  if (!body.upstreamPlace) throw new Error("The fixture has no Upstream place");
  body.upstreamPlace.stages.queued.fork.sections = [
    {
      id: "waiting",
      label: "To do",
      rows: [
        chip("bad", "Failing"),
        chip("warn", "Upgrade"),
        { ...chip("line", "Review"), gaps: [{ id: "g", text: "search's runs" }] },
        chip("work", "Syncing"),
        chip("quiet", "Queued"),
      ],
    },
  ];
  await render(body);
  expect(
    [...host.querySelectorAll<HTMLElement>(".yours-status .yours-chip")].map((node) => [
      node.dataset.tone,
      node.textContent,
    ]),
  ).toEqual([
    ["bad", "Failing"],
    ["warn", "Upgrade"],
    ["line", "Review"],
    ["work", "Syncing"],
    ["quiet", "Queued"],
  ]);
  expect(host.querySelectorAll(".yours-n1, .yours-n2")).toHaveLength(0);
  expect(
    host
      .querySelector('[data-upstream-row="Review"] .yours-chip + .today-gap')
      ?.getAttribute("data-tip"),
  ).toBe("Not read: search's runs");
});

it.each([
  ["2026-11-06T16:30:00.000Z", /^in \d/],
  ["2026-11-06T14:00:00.000Z", /^due (?:\d\d-\d\d )?\d\d:\d\d$/],
])("says once, in the section's heading, when the next sync of %s runs", async (at, words) => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-06T15:00:00.000Z"));
  const body = queued();
  if (!body.upstreamPlace) throw new Error("The fixture has no Upstream place");
  body.upstreamPlace.stages.queued.fork.sections = [
    { id: "next", label: "Next sync", at, rows: [row({})] },
  ];
  await render(body);
  expect(text(".yours-head time")).toEqual([expect.stringMatching(words)]);
  vi.restoreAllMocks();
});

it("counts forks alike in one pill whose card names each with its last sync and run", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-06T15:00:00.000Z"));
  const run = {
    kind: "run" as const,
    label: "Run 7",
    url: "https://github.com/o/legal/actions/runs/7",
  };
  await render(
    queued({
      icon: "tick",
      where: { figure: { count: { n: 2, atLeast: false }, word: "forks" } },
      what: "Up to date",
      status: [],
      card: {
        tone: "ok",
        lines: [
          {
            fork: "legal",
            syncedAt: new Date(2026, 10, 4, 12).toISOString(),
            run,
            at: "2026-11-06T12:00:00.000Z",
          },
          { fork: "search" },
        ],
      },
    }),
  );
  const pill = host.querySelector<HTMLButtonElement>(".row-card-pill");
  expect([pill?.textContent, pill?.dataset.tone, pill?.getAttribute("aria-label")]).toEqual([
    "2 forks",
    "ok",
    "2 forks, Up to date",
  ]);
  await act(async () => pill?.click());
  expect(pill?.getAttribute("aria-expanded")).toBe("true");
  expect(text(".row-card-line .row-card-name")).toEqual(["Fork", "legal", "search"]);
  expect(text(".row-card-line .row-card-what")).toEqual(["Last synced", "4 Nov", ""]);
  expect(text(".row-card-line .row-card-note")).toEqual(["Last run", "3h ago ↗", ""]);
  await click(".row-card-note a");
  expect(window.spi.openExternal).toHaveBeenCalledWith(run.url);
  vi.restoreAllMocks();
});

it("puts the not-read mark in the icon's place on a row of forks no source answered for", async () => {
  await render(
    queued({
      icon: "alert",
      status: [],
      gaps: [{ id: "g", text: "search's upstream queue" }],
    }),
  );
  expect(host.querySelectorAll("[data-upstream-row] .today-gap")).toHaveLength(1);
  expect(host.querySelector(".yours-status .today-gap")).toBeNull();
});

it("opens one row at a time, and only a row with something under it", async () => {
  const item = {
    id: "mr",
    title: "Fix the cache key",
    detail: "near merge",
    at: "2026-11-01T00:00:00Z",
  };
  const rows = [
    row({ id: "one", what: "Fix the cache key", groups: [{ id: "open", items: [item] }] }),
    row({
      id: "two",
      groups: [
        { id: "action", label: "Needs action", items: [{ ...item, lead: "To rule" }] },
        { id: "merges", label: "Merge commits", count: { n: 6, atLeast: true }, items: [] },
      ],
      rest: "4 drafts",
    }),
    row({ id: "three" }),
  ];
  await render(
    snapshotOf((place) => {
      place.stages.queued.fork = { sections: [{ id: "blocked", label: "Blocked", rows }] };
      place.opens = "queued";
    }),
  );
  const openRow = (id: string) => click(`[data-upstream-row="${id}"] .yours-head-button`);
  expect(text(".yours-head-button")).toHaveLength(2);
  await openRow("one");
  expect(text(".upstream-item")).toEqual(["near merge"]);
  await openRow("two");
  expect(text(".upstream-opened h3")).toEqual(["Needs action ", "Merge commits 6+"]);
  expect(text(".upstream-item-title")).toEqual(["Fix the cache keynear merge"]);
  expect(text(".upstream-item--rest")).toEqual(["Backlog4 drafts"]);
  await openRow("two");
  expect(text(".upstream-opened")).toEqual([]);
});

it("marks a stage that was not read and says nothing was proved", async () => {
  await render(
    snapshotOf(({ stages: { synced } }) => {
      synced.cell = {
        value: { count: { n: 0, atLeast: true }, word: "synced" },
        sub: [],
        gaps: [{ id: "g", text: "search's pull requests" }],
      };
      synced.fork = { calm: "partial", sections: [] };
    }),
  );
  await click('[data-station="synced"] .fleet-hit');
  expect(text('[data-station="synced"] .fleet-value')).toEqual(["? not read"]);
  expect(text(".today-calm")).toEqual(["No action found partial read"]);
});

it.each([
  ["a first read", null, true, ["Reading the fleet."]],
  [
    "a snapshot saved before the place",
    (({ upstreamPlace: _, ...old }) => old)(snapshotOf()),
    false,
    ["No action found partial read"],
  ],
] as const)("draws one line for %s", async (_, body, reading, line) => {
  await render(body, reading);
  expect(text(".today-calm")).toEqual(line);
  expect(host.querySelector(".fleet")).toBeNull();
});

const synced: UpstreamRow = row({ id: "upstream:synced:search", icon: "merge" });
const change = row({
  id: "change:os-core-common",
  ids: ["upstream:synced:search"],
  where: { text: "os-core-common" },
  groups: [{ id: "forks", items: [{ id: "commit:1", title: "os-core-common 10.0.0" }] }],
});
/** Queued holds a Today member, Synced another by a row's ids, and By change an item. */
const homes = (opens: UpstreamPlace["opens"] = "open") =>
  snapshotOf((place) => {
    const { open, queued, synced: last } = place.stages;
    open.fork = { sections: [] };
    queued.fork = {
      sections: [
        {
          id: "blocked",
          label: "Blocked",
          rows: [
            row({
              id: "conflict:search",
              ids: ["halt:search"],
              groups: [{ id: "g", items: [{ id: "commit:2", title: "Fix" }] }],
            }),
          ],
        },
      ],
    };
    queued.change = { sections: [{ id: "waiting", label: "To do", rows: [change] }] };
    last.fork = { sections: [{ id: "history", label: "Activity", rows: [synced] }] };
    place.opens = opens;
  });
const rowsOpen = () =>
  [...host.querySelectorAll<HTMLElement>("[data-open]")].map((each) => each.dataset.upstreamRow);
const stageNow = () => ["open", "queued", "synced"][pressed().indexOf("true")];
const tab = () => text('[role="tab"][aria-selected="true"]')[0]?.replace(/\d.*/, "");
const select = (open: OpenSelection) => act(async () => setOpenSelection(open));

it("keeps the stage and tab chosen this session, and a new sweep moves neither", async () => {
  await render(homes("queued"));
  expect(stageNow()).toBe("queued");
  await render(homes("synced"));
  expect(stageNow()).toBe("queued");
  await unmountPage();
  await render(homes("synced"));
  expect(stageNow()).toBe("synced");
  await click('[data-station="queued"] .fleet-hit');
  await click('[role="tab"][aria-selected="false"]');
  expect([stageNow(), tab()]).toEqual(["queued", "By change"]);
  await unmountPage();
  await render(homes("synced"));
  expect([stageNow(), tab()]).toEqual(["queued", "By change"]);
  await click('[data-station="open"] .fleet-hit');
  expect([stageNow(), tab()]).toEqual(["open", "By fork"]);
});

it.each([
  ["Today's cell opens Queued", "#upstream/queued", "queued", "By fork"],
  ["the place itself keeps what was chosen", "#upstream", "synced", "By change"],
  ["an unknown stage opens the place", "#upstream/ports", "synced", "By change"],
])("%s", async (_, hash, stage, lens) => {
  upstreamSession.setState({ stage: "synced", lens: "change" });
  window.location.hash = hash;
  await render(homes(), false, <Shell />);
  expect([stageNow(), tab()]).toEqual([stage, lens]);
  expect(parseRoute(window.location.hash)).toEqual({ kind: "upstream" });
});

it("opens from its row under Today, with no pin stored, on the stage last chosen", async () => {
  localStorage.setItem(PINS_STORAGE_KEY, "[]");
  window.location.hash = "#today";
  upstreamSession.setState({ stage: "synced" });
  await render(homes(), false, <Shell />);
  await click('[data-sidebar-row="upstream"]');
  expect(host.querySelector("main header h1")?.textContent ?? null).toBe("Upstream");
  expect(stageNow()).toBe("synced");
  localStorage.removeItem(PINS_STORAGE_KEY);
});

it.each<[string, OpenSelection, string, string, string[]]>([
  ["a row's own id", item("conflict:search"), "queued", "By fork", ["conflict:search"]],
  ["another id of a row", item("halt:search"), "queued", "By fork", ["conflict:search"]],
  ["a change under a row", item("commit:2"), "queued", "By fork", ["conflict:search"]],
  [
    "an id By change also holds, on its own row first",
    item("upstream:synced:search"),
    "synced",
    "By fork",
    ["upstream:synced:search"],
  ],
  ["a change under By change", item("commit:1"), "queued", "By change", ["change:os-core-common"]],
  ["a legacy port id", item("port:legal"), "open", "By fork", []],
  ["an old theme id", { kind: "theme", id: "port" }, "open", "By fork", []],
  ["an old theme item's id", item("theme:port"), "open", "By fork", []],
])("opens %s", async (_, selection, stage, lens, open) => {
  await select(selection);
  await render(homes());
  expect([stageNow(), tab()]).toEqual([stage, lens]);
  expect(rowsOpen()).toEqual(open);
});

it("keeps an open row over a sweep, follows none that left, and lets go by hand or Escape", async () => {
  await select(item("conflict:search"));
  await render(homes());
  await render(homes("synced"));
  expect([stageNow(), ...rowsOpen()]).toEqual(["queued", "conflict:search"]);
  const moved = homes();
  const { queued: left, synced: to } = moved.upstreamPlace?.stages ?? {};
  if (!left || !to) throw new Error("The fixture has no Upstream place");
  [left.fork, to.fork] = [{ sections: [] }, left.fork];
  await render(moved);
  expect([stageNow(), ...rowsOpen()]).toEqual(["queued"]);
  await render(homes());
  expect(rowsOpen()).toEqual(["conflict:search"]);
  await act(async () =>
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })),
  );
  expect([openSelection(), ...rowsOpen()]).toEqual([null]);
  await click('[data-upstream-row="conflict:search"] .yours-head-button');
  expect(openSelection()).toEqual(item("conflict:search"));
  await click('[data-station="synced"] .fleet-hit');
  expect([openSelection(), ...rowsOpen()]).toEqual([null]);
});

it("follows an id when a sweep first brings its row, unless a stage was chosen by hand first", async () => {
  const before = homes();
  if (before.upstreamPlace) before.upstreamPlace.stages.queued.fork = { sections: [] };
  await select(item("conflict:search"));
  await render(before);
  expect([stageNow(), ...rowsOpen()]).toEqual(["open"]);
  await render(homes());
  expect([stageNow(), ...rowsOpen()]).toEqual(["queued", "conflict:search"]);
  await unmountPage();
  upstreamSession.setState({ lens: "fork" }, true);
  await select(item("conflict:search"));
  await render(before);
  await click('[data-station="synced"] .fleet-hit');
  await render(homes());
  expect([stageNow(), ...rowsOpen()]).toEqual(["synced"]);
});

it("reopens on Evidence's Back the row saved under a stage's link, and a link alone opens none", async () => {
  window.location.hash = "#evidence?from=upstream%2Fqueued&open=item%7Econflict%3Asearch";
  await render(homes(), false, <Shell />);
  const route = parseRoute(window.location.hash);
  if (route?.kind !== "evidence") throw new Error("Evidence did not open");
  await act(async () => leaveEvidence(route));
  expect([window.location.hash, stageNow(), ...rowsOpen()]).toEqual([
    "#upstream",
    "queued",
    "conflict:search",
  ]);
  await act(async () => navigate({ kind: "upstream", stage: "queued" }));
  expect([window.location.hash, openSelection(), ...rowsOpen()]).toEqual(["#upstream", null]);
});

const OLD = "2026-11-05T00:00:00Z";
const NEW = "2026-11-06T13:00:00Z";
it.each([
  ["one that shares a word", { failed: 2 }, { a: OLD, b: NEW }, ["a", "b"], 1],
  [
    "one past the two pairs drawn",
    { stopped: 1, failed: 1 },
    { a: OLD, b: OLD, c: NEW },
    ["a", "b", "c"],
    1,
  ],
  ["none of them", { failed: 2 }, { a: OLD, b: OLD }, ["a", "b"], 0],
  ["only one it does not count", { failed: 1 }, { a: OLD, b: NEW }, ["a"], 0],
])(
  "draws the new dot from every member a row counts: %s",
  async (_, status, sinces, members, dots) => {
    const body = queued({
      id: "a",
      ids: ["b", "c"],
      members,
      status: Object.entries(status).map(([word, n], at) => ({
        count: { n, atLeast: false },
        word,
        section: "blocked",
        member: ["a", "b"][at],
      })),
    });
    const [one] = body.briefing.lines ?? [];
    const member = one?.members[0];
    if (!one || !member || !body.briefing.today) throw new Error("The fixture has no Today line");
    body.briefing.lines = [
      { ...one, members: Object.entries(sinces).map(([id, since]) => ({ ...member, id, since })) },
    ];
    body.briefing.today.newFrom = "2026-11-06T00:00:00Z";
    await render(body);
    expect(text(".yours-new")).toHaveLength(dots);
  },
);

it.each([
  ["a row's mark", ".yours-status .today-gap", ["b"]],
  ["a cell's mark", '[data-station="queued"] .today-gap', ["a"]],
  ["the header's pill", ".today-read-gap", []],
])("opens Evidence on the place's sources from %s, and Back returns", async (_, mark, current) => {
  const gaps = [
    { id: "a", text: "search's upstream queue" },
    { id: "b", text: "file's commit diffs" },
  ];
  const body = homes("queued");
  const place = body.upstreamPlace;
  const shownRow = place?.stages.queued.fork.sections[0]?.rows[0];
  if (!place || !shownRow) throw new Error("The fixture has no Upstream place");
  place.gaps = gaps;
  place.stages.queued.cell.gaps = gaps;
  shownRow.gaps = gaps.slice(1);
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  await render(body, false, <Shell />);
  await click(mark);
  expect(text(".evidence-not-read li")).toEqual([
    "⌀ search's upstream queue",
    "⌀ file's commit diffs",
  ]);
  expect(
    [...host.querySelectorAll(".evidence-not-read [aria-current]")].map(({ id }) => id),
  ).toEqual(current.map((id) => `today-gap-${id}`));
  const route = parseRoute(window.location.hash);
  if (route?.kind !== "evidence") throw new Error("Evidence did not open");
  await act(async () => leaveEvidence(route));
  expect(stageNow()).toBe("queued");
  vi.restoreAllMocks();
});

it.each(["snapshot-1106.json", "snapshot-59d6895.json"] as const)(
  "opens every Today member in its scope on one row: %s",
  async (name) => {
    const body = loadFixture(name);
    const forks = new Set(body.stations.map(({ service }) => service));
    const members = (body.briefing.lines ?? [])
      .flatMap((line) => line.members)
      .filter(
        ({ station, fork }) =>
          forks.has(fork) && ["upstream", "sync", "integration"].includes(station ?? ""),
      );
    expect(members.length).toBeGreaterThan(0);
    const place = body.upstreamPlace;
    if (!place) throw new Error("The fixture has no Upstream place");
    await render(body);
    for (const { id } of members) {
      const homes = Object.values(place.stages).flatMap(({ fork }) =>
        fork.sections.flatMap(({ rows }) =>
          rows.filter((each) => each.id === id || each.ids?.includes(id)),
        ),
      );
      expect(homes, id).toHaveLength(1);
      await select(item(id));
      expect(rowsOpen(), id).toEqual([homes[0]?.id]);
      await act(async () => navigate({ kind: "upstream" }));
    }
  },
);
