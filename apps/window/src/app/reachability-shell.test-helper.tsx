// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { selectionStore } from "../panels/selection.js";
import { watchStore } from "../store/watch.js";
import { fixtureLoader, installSpi } from "../test-utils/harness.js";
import type { Read } from "../test-utils/watch-fixtures.test-helper.js";
import { navigate, relaunch, routeHash } from "./navigation.js";
import {
  AT_PLACE,
  briefingItems,
  coverage,
  EXEMPTIONS,
  type Home,
  memberRow,
  openerCases,
  type Reach,
  reachCases,
  type Selector,
  tableCases,
} from "./reachability.test-helper.js";
import { Shell } from "./Shell.js";

let recordedSnapshot: ViewSnapshot;
export let calmSnapshot: ViewSnapshot;
export let busySnapshot: ViewSnapshot;
export let badSnapshot: ViewSnapshot;
export const fixture = () => structuredClone(recordedSnapshot);
export let cases: Reach[];
export let drawn: Reach[];
let homes: Home[];
export const pairs = new Map<string, { first: Reach; row: Reach; group: Reach[] }[]>();

/** The recorded mornings and their cases, read through the calling test file's reader. */
function load(read: Read) {
  const loadFixture = fixtureLoader(read);
  recordedSnapshot = loadFixture("snapshot-1106.json");
  calmSnapshot = loadFixture("snapshot-calm.json");
  busySnapshot = loadFixture("snapshot-busy.json");
  badSnapshot = loadFixture("snapshot-bad.json");
  cases = reachCases(fixture());
  drawn = cases.filter(({ exempt }) => !exempt);
  homes = [...new Map(drawn.map(({ home }) => [home.name, home])).values()];
  const groups = new Map<string, Reach[]>();
  for (const row of drawn) groups.set(row.pointer, [...(groups.get(row.pointer) ?? []), row]);
  const shared = [...groups.values()].filter((group) => group.length > 1);
  for (const group of shared) {
    const [first, ...rest] = group;
    if (!first) continue;
    for (const row of rest) {
      const name = `${first.home.name} and ${row.home.name}`;
      pairs.set(name, [...(pairs.get(name) ?? []), { first, row, group }]);
    }
  }
}

vi.hoisted(() => {
  process.env.TZ = "UTC";
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-11-06T14:02:00Z") });
});

const previous = watchStore.getState();
let harness: ReturnType<typeof installSpi>;
export let container: HTMLDivElement;
let root: Root | undefined;

export function shellHooks(read: Read) {
  load(read);
  beforeEach(() => {
    visibleAncestors = new WeakSet();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-11-06T14:02:00Z") });
    relaunch();
    localStorage.clear();
    window.location.hash = "#today";
    harness = installSpi();
    selectionStore.getState().clear();
    container = document.createElement("div");
    document.body.append(container);
    root = undefined;
  });

  afterEach(async () => {
    if (root) {
      const mounted = root;
      root = undefined;
      await act(async () => mounted.unmount());
    }
    container.remove();
    selectionStore.getState().clear();
    watchStore.setState(previous, true);
    harness.restore();
    relaunch();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
}

const findIn = (root: ParentNode, selector: Selector) =>
  (typeof selector === "string" ? root.querySelector(selector) : selector(root)) ?? null;

/** The page, then a repository menu it opened, which draws outside it. */
const find = (selector: Selector) => {
  const menu = document.querySelector("[data-repository-menu]");
  return findIn(container, selector) ?? (menu && findIn(menu, selector));
};

// Ancestors already confirmed visible in the current render (cleared on start/click/beforeEach).
let visibleAncestors = new WeakSet<Element>();

/** Fails unless a person could see the element: no closed details, hidden or undisplayed ancestor. */
function visible(element: Element | null, where: string) {
  expect(element, where).not.toBeNull();
  const checked: Element[] = [];
  let sawClosedDetails = false;
  for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
    if (visibleAncestors.has(ancestor)) break;
    if (ancestor instanceof HTMLDetailsElement && !ancestor.open) {
      if (!ancestor.querySelector(":scope > summary")?.contains(element)) {
        expect(ancestor.open, where).toBe(true);
      }
      sawClosedDetails = true;
    }
    expect(ancestor.hasAttribute("hidden"), where).toBe(false);
    const style = getComputedStyle(ancestor);
    expect(style.display, where).not.toBe("none");
    expect(style.visibility, where).not.toBe("hidden");
    if (!sawClosedDetails) checked.push(ancestor);
  }
  if (!sawClosedDetails) {
    for (const node of checked) visibleAncestors.add(node);
  }
  return element as Element;
}

export async function start(home: Home, body = fixture()) {
  visibleAncestors = new WeakSet();
  root ??= createRoot(container);
  const mounted = root;
  await act(async () => mounted.render(null));
  if (home.clock !== undefined) vi.useFakeTimers({ toFake: ["Date"], now: home.clock });
  selectionStore.getState().clear();
  await act(async () => {
    watchStore.setState({ snapshot: { cursor: body.cursor, body }, setup: null });
    navigate(home.start.route);
    mounted.render(<Shell />);
  });
}

/** One click on a target a person can see; an open disclosure's summary needs none. */
export async function click(selector: Selector, where: string) {
  const target = visible(find(selector), `${where}: click ${String(selector)}`);
  if (target.tagName === "SUMMARY" && target.closest("details")?.open) return 0;
  visibleAncestors = new WeakSet();
  await act(async () => (target as HTMLElement).click());
  if (target.tagName === "SUMMARY") expect(target.closest("details")?.open, where).toBe(true);
  return 1;
}

/** The home's start, then at most its one click. */
export async function openHome(home: Home, body = fixture()) {
  await start(home, body);
  const clicks = home.step ? await click(home.step, home.name) : 0;
  expect(clicks, home.name).toBeLessThanOrEqual(1);
}

const shown = (row: Reach) => visible(find(row.selector), `${row.pointer} at ${row.home.name}`);

const raw = (row: Reach, element: Element) =>
  row.read?.(element) ??
  (row.attribute ? element.getAttribute(row.attribute) : element.textContent) ??
  "";

export function assertReach(row: Reach) {
  const value = raw(row, shown(row));
  const where = `${row.pointer} at ${row.home.name}`;
  if (row.contains) expect(value, where).toContain(row.value);
  else expect(value, where).toBe(row.blank ? "" : row.value);
}

export const ITEM_HOME = /^\/briefing\/(focus|rest)\/\d+\/(scope|origin)$/;
export const itemHomeCases = (body: ViewSnapshot) =>
  tableCases(body).filter(({ pointer }) => ITEM_HOME.test(pointer));

/** Each Today row that holds an item, as [item id, the row's selector]. */
function itemHomes({ briefing }: ViewSnapshot): [string, string][] {
  const ids = new Set(briefingItems(briefing).map(([, { id }]) => id));
  return (briefing.lines ?? []).flatMap((line, index) =>
    line.members.flatMap((member, at) => {
      const row = memberRow(`/briefing/lines/${index}`, at, line.members.length === 1);
      return [...new Set([member.id, ...member.ids])]
        .filter((id) => ids.has(id))
        .map((id) => [id, row] as [string, string]);
    }),
  );
}

export const inside = (row: Reach, container: string) =>
  [row.selector, row.opens?.click].some(
    (selector) => typeof selector === "string" && selector.startsWith(container),
  );

/** Homes that hold an item yet register none of its scope or origin cases. */
export function missingHomes(body: ViewSnapshot, rows: readonly Reach[]) {
  const ids = new Map<string, string>(
    briefingItems(body.briefing).map(([pointer, { id }]) => [pointer, id]),
  );
  const itemOf = (pointer: string) => ids.get(pointer.replace(/\/(scope|origin)$/, ""));
  return itemHomes(body)
    .filter(
      ([id, container]) =>
        !rows.some((row) => itemOf(row.pointer) === id && inside(row, container)),
    )
    .map(([id, container]) => `${id} at ${container}`);
}

/** One click on a shared opener, after checking every field it draws. */
export async function assertOpens(rows: readonly Reach[], body: ViewSnapshot) {
  const row = rows[0];
  expect(row).toBeDefined();
  if (!row) return;
  const where = `${row.pointer} at ${row.home.name}`;
  expect(row.opens, where).toBeDefined();
  if (!row.opens) return;
  await openHome(row.home, body);
  for (const row of rows) assertReach(row);
  expect(await click(row.opens.click, where)).toBe(1);
  if ("opened" in row.opens) {
    expect(container.querySelector(row.opens.opened), where).not.toBeNull();
  } else expect(window.location.hash, where).toBe(routeHash(row.opens.place));
}

/** Every `of`th entry from `part`, so a block split over files runs each case in exactly one. */
export const dealt =
  (part: number, of: number) =>
  <T,>(items: readonly T[]) =>
    items.filter((_, index) => index % of === part);

/** How many files the sweepFields and itemHomesOn blocks are each dealt over. */
export const DEALS = 3;
const DEALT_BLOCKS = { fields: "sweepFields", "item-homes": "itemHomesOn" } as const;

/**
 * Where test file sources (by name) break the deal: each part of each block must run exactly once,
 * in reachability.<block>-<part + 1>.test.tsx.
 */
export function dealProblems(sources: Readonly<Record<string, string>>): string[] {
  const calls = Object.entries(sources).flatMap(([file, source]) =>
    [...source.matchAll(/\b(sweepFields|itemHomesOn)\(\s*(?:dealt\((\d+),\s*(\d+)\))?/g)].map(
      ([text, call, part, of]) => ({ file, text, call, part: Number(part), of: Number(of) }),
    ),
  );
  const problems = calls
    .filter(({ part, of }) => !(of === DEALS && part >= 0 && part < DEALS))
    .map(({ file, text }) => `${file}: ${text} is not dealt as one of ${DEALS} parts`);
  for (const [block, call] of Object.entries(DEALT_BLOCKS))
    for (let part = 0; part < DEALS; part++) {
      const file = `reachability.${block}-${part + 1}.test.tsx`;
      const at = calls
        .filter((entry) => entry.call === call && entry.part === part && entry.of === DEALS)
        .map((entry) => entry.file);
      if (!(file in sources)) problems.push(`${file} is missing`);
      if (at.length !== 1 || at[0] !== file)
        problems.push(`${call} part ${part} runs in [${at.join(", ")}], not ${file}`);
    }
  return problems;
}

export function sweepFields(deal: ReturnType<typeof dealt>, read: Read) {
  shellHooks(read);
  const homeReadings = new Map<string, Map<Reach, string>>();
  const record = (row: Reach, value: string, target: Map<Reach, string>) => {
    target.set(row, row.contains && !row.read && value.includes(row.value) ? row.value : value);
  };
  const readHome = async (home: Home) => {
    const cached = homeReadings.get(home.name);
    if (cached) return cached;
    await openHome(home, recordedSnapshot);
    const map = new Map<Reach, string>();
    for (const row of drawn) {
      if (row.home.name !== home.name) continue;
      record(row, raw(row, shown(row)), map);
    }
    homeReadings.set(home.name, map);
    return map;
  };
  describe("every Briefing and Releases field the 6 Nov sweep carries", () => {
    it.each(deal(homes).map((home) => [home.name, home] as const))(
      "is reachable at %s within one click",
      async (_name, home) => {
        await openHome(home, recordedSnapshot);
        const map = new Map<Reach, string>();
        for (const row of drawn) {
          if (row.home.name !== home.name) continue;
          const value = raw(row, shown(row));
          const where = `${row.pointer} at ${row.home.name}`;
          if (row.contains) expect(value, where).toContain(row.value);
          else expect(value, where).toBe(row.blank ? "" : row.value);
          record(row, value, map);
        }
        homeReadings.set(home.name, map);
      },
    );

    it.each(deal([...pairs]))("shows the same shared values at %s", async (_name, pairs) => {
      const readings = new Map<Reach, string>();
      const rows = [...new Set(pairs.flatMap(({ first, row }) => [first, row]))];
      const reached = [...new Map(rows.map(({ home }) => [home.name, home])).values()];
      for (const home of reached) {
        const map = await readHome(home);
        for (const row of rows) {
          if (row.home.name !== home.name) continue;
          const value = map.get(row);
          expect(value, `${row.pointer} at ${row.home.name}`).toBeDefined();
          readings.set(row, value ?? "");
        }
      }
      for (const { first, row, group } of pairs) {
        const canon = (value: string) =>
          group.reduce((folded, { canon }) => (canon ? canon(folded) : folded), value);
        const a = canon(readings.get(first) ?? "");
        const b = canon(readings.get(row) ?? "");
        expect(
          b,
          `${first.pointer}: ${first.home.name} shows ${a} but ${row.home.name} shows ${b}`,
        ).toBe(a);
      }
    });
  });
}

export const bad = () => structuredClone(badSnapshot);
export const ITEM_MORNINGS = {
  "6 Nov": fixture,
  calm: () => structuredClone(calmSnapshot),
  busy: () => structuredClone(busySnapshot),
  bad,
};

export function itemHomesOn(deal: ReturnType<typeof dealt>, read: Read) {
  shellHooks(read);
  describe("every focus and rest item's scope and origin, at its home on Today", () => {
    describe.each(deal(Object.entries(ITEM_MORNINGS)))("%s morning", (_name, morning) => {
      const body = morning();
      const rows = itemHomeCases(body);
      it("has a scope and origin case at every item home", () => {
        const { uncovered } = coverage(body, rows, { ...EXEMPTIONS, ...AT_PLACE });
        expect(uncovered.filter((pointer) => ITEM_HOME.test(pointer))).toEqual([]);
        expect(missingHomes(body, rows)).toEqual([]);
      });
      it.each(openerCases(rows).map(({ name, rows }) => [name, rows] as const))(
        "opens %s within one click",
        async (_name, rows) => {
          await assertOpens(rows, body);
        },
      );
    });
  });
}
