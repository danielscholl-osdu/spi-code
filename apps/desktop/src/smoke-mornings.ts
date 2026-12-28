// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";

export const MORNINGS = ["calm", "busy", "bad"] as const;
export type Morning = (typeof MORNINGS)[number];

export const MORNING_FIXTURES: Readonly<Record<Morning, string>> = {
  calm: "snapshot-calm.json",
  busy: "snapshot-busy.json",
  bad: "snapshot-bad.json",
};

/**
 * Independent count of Today's Blocked and Waiting rows from a snapshot's lines,
 * matching Today's Status count rule without calling todayCounts().
 */
export function snapshotTodayCount(
  lines: readonly {
    section: string;
    subject?: string | undefined;
    what?: string | undefined;
    forks?: readonly string[] | undefined;
    status?: readonly { n: number }[] | undefined;
    members: readonly { id: string; fork: string }[];
  }[] = [],
): number {
  const seen = new Set<string>();
  let total = 0;
  for (const line of lines) {
    if (line.section !== "blocked" && line.section !== "waiting") continue;
    const operation = line.status
      ? line.what === "Provider changes" || (line.what === "Alert" && (line.forks?.length ?? 0) > 1)
      : line.subject === "Template" || line.subject === "Upstream" || line.subject === "Security";
    if (!line.status && operation) {
      for (const member of line.members) seen.add(member.id);
      total += 1;
      continue;
    }
    const fresh = line.members.filter((member) => {
      if (seen.has(member.id)) return false;
      seen.add(member.id);
      return true;
    });
    if (!fresh.length) continue;
    if (line.status) {
      if (operation) {
        total += 1;
        continue;
      }
      const sum = line.status.reduce((acc, pair) => acc + pair.n, 0);
      if (line.forks && sum === line.forks.length && fresh.length !== line.members.length) {
        const removed = new Set(
          line.members.filter((member) => !fresh.includes(member)).map(({ fork }) => fork),
        );
        total += line.forks.filter((fork) => !removed.has(fork)).length;
        continue;
      }
      total += sum;
      continue;
    }
    const oldRollout = /^(\d+) forks?$/.exec(line.subject ?? "")?.[1];
    if (
      oldRollout &&
      line.members.length === 1 &&
      line.members[0]?.id === "rollout" &&
      fresh.length === 1
    ) {
      total += Number(oldRollout);
      continue;
    }
    total += fresh.length;
  }
  return total;
}

/** The sidebar's Today count, "+" where a source it counts was not read. */
export function expectedSidebarCount(count: number, partial: boolean): string {
  return count > 0 ? `${count}${partial ? "+" : ""}` : "";
}

export const TODAY_SECTIONS = ["blocked", "waiting"] as const;

/** Each section's member ids as "blocked <ids> · waiting <ids>", in the order Today lists them. */
export function membersText(members: Readonly<Record<string, readonly string[]>>): string {
  return TODAY_SECTIONS.map((section) => [section, ...(members[section] ?? [])].join(" ")).join(
    " · ",
  );
}

/** The members of core's lines, by section. */
export function lineMembersText(
  lines: readonly { section: string; members: readonly { id: string }[] }[] | undefined,
): string {
  return membersText(
    Object.fromEntries(
      TODAY_SECTIONS.map((section) => [
        section,
        (lines ?? [])
          .filter((line) => line.section === section)
          .flatMap((line) => line.members.map(({ id }) => id)),
      ]),
    ),
  );
}

/**
 * In the window: each section's member ids as its rows carry them, a single line's item id or a
 * group's `data-member-ids`; a group's members are lines on its card, checked by the group capture.
 */
export const DRAWN_MEMBERS = `Object.fromEntries(${JSON.stringify(TODAY_SECTIONS)}.map(section => [section,
  [...document.querySelectorAll(".today [data-section=" + section + "] .yours-row")].flatMap(row => row.dataset.itemId ? [row.dataset.itemId] : (row.dataset.memberIds || "").split(" ").filter(Boolean))]))`;

/** Throws unless Today's collapsed rows carry exactly the members of core's lines, each in its section. */
export function assertDrawnMembers(drawn: unknown, members: unknown, label: string): void {
  assert(
    typeof members === "string" && members !== membersText({}),
    `Missing line members: ${label}`,
  );
  assert.equal(drawn, members, `Today draws "${drawn}", not core's "${members}": ${label}`);
}

/** Today's blocks top to bottom, as the frame draws them; each capture names the ones it holds. */
export const TODAY_BLOCKS = [
  "flow",
  "calm",
  "blocked",
  "waiting",
  "pending",
  "moving",
  "can-wait",
  "history",
] as const;
export type TodayBlock = (typeof TODAY_BLOCKS)[number];

/** What a capture shows under the flow: Yours, or Yours with the Sync PR station pressed. */
export type TodayView = "yours" | "sync";
export const TODAY_HASHES: Readonly<Record<TodayView, string>> = {
  yours: "#today",
  sync: "#today/yours/sync",
};

const LOWER = ["moving", "history"] as const;
const required: Readonly<Record<Morning, readonly TodayBlock[]>> = {
  calm: ["flow", "waiting", ...LOWER],
  busy: ["flow", "blocked", "waiting", "can-wait", ...LOWER],
  bad: ["flow", "blocked", "waiting", "can-wait", ...LOWER],
};
const absent: Readonly<Record<Morning, readonly TodayBlock[]>> = {
  calm: ["calm", "blocked", "can-wait"],
  busy: ["calm"],
  bad: ["calm"],
};
const viewBlocks: Readonly<
  Record<Exclude<TodayView, "yours">, { required: TodayBlock[]; absent: TodayBlock[] }>
> = {
  sync: { required: ["flow"], absent: ["calm", "can-wait", ...LOWER] },
};

export const MORNING_SURFACES = [
  ...MORNINGS.flatMap((morning) => [
    {
      id: `today-${morning}`,
      morning,
      view: "yours" as TodayView,
      open: false,
      widths: morning === "busy" ? [1440, 1000, 740] : [1440, 740],
    },
    {
      id: `today-${morning}-open`,
      morning,
      view: "yours" as TodayView,
      open: true,
      widths: [1440],
    },
  ]),
  { id: "today-busy-centre", morning: "busy", view: "yours", open: false, widths: [752] },
  { id: "today-busy-sync", morning: "busy", view: "sync", open: false, widths: [1440, 752] },
] satisfies {
  id: string;
  morning: Morning;
  view: TodayView;
  open: boolean;
  widths: number[];
}[];
export type MorningSurface = (typeof MORNING_SURFACES)[number];

const DESIGN = {
  flow: "design/spi-code-today.md, The fleet flow: Upstream, Sync PR, Integration and Main with the doors and Environment",
  yours:
    "design/spi-code-today.md, Overview: Blocked, To do, pending, Automation, Backlog and Activity in one six-column table",
  rows: "design/spi-code-today.md, Overview: icon, Where, What, Status, Open and When",
  filter:
    "design/spi-code-today.md, Where a cell leads: Sync PR pressed keeps only its members, names its scope beside Show all, and hides pending, Automation, Backlog and Activity",
  bad: "design/spi-code-today.md, Not read: what the sweep did not read opens Evidence",
  narrow: "design/spi-code-today.md, Narrow window: two-line rows at a narrow centre",
  open: "design/spi-code-today.md, Rows: a click on a row's What or Where pins its card; no row opens in place",
} as const;

/** The design/spi-code-today.md rules a reviewer checks this capture against. */
export function morningSections(
  morning: Morning,
  open: boolean,
  width: number,
  view: TodayView = "yours",
): string[] {
  return [
    DESIGN.flow,
    DESIGN.yours,
    DESIGN.rows,
    ...(view === "sync" ? [DESIGN.filter] : []),
    ...(morning === "bad" ? [DESIGN.bad] : []),
    ...(width < 1440 ? [DESIGN.narrow] : []),
    ...(open ? [DESIGN.open] : []),
  ];
}

export interface MorningBlock {
  name: TodayBlock;
  top: number;
  height: number;
}

/** DOM evidence for one Today capture: the whole frame, measured in the full-page layout. */
export interface MorningEvidence {
  morning: Morning;
  fixture: string;
  open: boolean;
  view: TodayView;
  sections: string[];
  /** The sentence Today draws in place of its rows; none on a morning whose lines core sends. */
  headline: string;
  /** The member rows Blocked and Waiting on you draw, and the members of the fixture's lines. */
  members: string;
  lineMembers: string;
  /** With a station pressed, the members of the fixture's lines at that station. */
  filtered?: string;
  /** The selected tab and the pressed station or door, empty when none is. */
  tab: string;
  pressed: string;
  /** The sidebar's Today count, empty when it draws none. */
  todayCount: string;
  /** The count core's Status rules derive. */
  coreTodayCount: number;
  /** The count read independently from this fixture's Blocked and Waiting lines. */
  expectedTodayCount: number;
  viewportHeight: number;
  scrollHeight: number;
  clientHeight: number;
  pageHeight: number;
  blocks: MorningBlock[];
  /** The name of the row card the capture pins open. */
  opened?: string;
}

/** Throws unless the capture holds Today's whole frame for its morning, every block inside it. */
export function assertMorningEvidence(
  surface: MorningSurface,
  shot: {
    viewportWidth: number;
    width: number;
    height: number;
    qualifiers: unknown;
    morning?: unknown;
  },
): void {
  const label = `${surface.id}/${shot.viewportWidth}`;
  const evidence = shot.morning as Partial<MorningEvidence> | undefined;
  assert(evidence && typeof evidence === "object", `Missing morning evidence: ${label}`);
  assert.equal(evidence.morning, surface.morning, `Wrong morning: ${label}`);
  assert.equal(evidence.fixture, MORNING_FIXTURES[surface.morning], `Wrong fixture: ${label}`);
  assert.equal(evidence.open, surface.open, `Wrong opened state: ${label}`);
  assert.equal(evidence.view, surface.view, `Wrong view: ${label}`);
  assert.equal(evidence.tab, "yours", `Wrong tab selected: ${label}`);
  assert.equal(evidence.pressed, surface.view === "sync" ? "sync" : "", `Wrong pressed: ${label}`);
  assert.deepEqual(
    evidence.sections,
    morningSections(surface.morning, surface.open, shot.viewportWidth, surface.view),
    `Wrong decision sections: ${label}`,
  );
  assert.equal(evidence.headline, "", `Wrong headline: ${label}`);
  const { members, lineMembers, filtered, todayCount, coreTodayCount, expectedTodayCount } =
    evidence;
  if (surface.view === "sync") {
    assertDrawnMembers(filtered, filtered, `${label} filtered`);
    assert.notEqual(filtered, lineMembers, `Filter keeps every row: ${label}`);
    assertDrawnMembers(members, filtered, label);
  } else assertDrawnMembers(members, lineMembers, label);
  assert(
    typeof todayCount === "string" && /^(?:\d+\+?)?$/.test(todayCount),
    `Missing Today count: ${label}`,
  );
  assert(
    typeof expectedTodayCount === "number" &&
      Number.isInteger(expectedTodayCount) &&
      expectedTodayCount > 0,
    `Missing expected Today count: ${label}`,
  );
  assert(
    typeof coreTodayCount === "number" && Number.isInteger(coreTodayCount) && coreTodayCount >= 0,
    `Missing core Today count: ${label}`,
  );
  assert.equal(
    todayCount,
    expectedSidebarCount(expectedTodayCount, surface.morning === "bad"),
    `Sidebar Today count differs from snapshot Status: ${label}`,
  );
  assert.equal(
    coreTodayCount,
    expectedTodayCount,
    `Core Today count differs from snapshot Status: ${label}`,
  );
  const qualifiers = shot.qualifiers;
  assert(
    Array.isArray(qualifiers) && qualifiers.every((text) => typeof text === "string"),
    `Missing qualifiers: ${label}`,
  );
  assert(/last read/i.test(qualifiers[0] ?? ""), `Missing sweep qualifier: ${label}`);
  if (surface.morning === "bad")
    assert(
      /^Not read: .+pull requests/.test(qualifiers[1] ?? ""),
      `Missing not-read chip qualifier: ${label} (${qualifiers[1]})`,
    );
  else assert.equal(qualifiers[1], "", `Unexpected not-read chip: ${label}`);
  const { viewportHeight, scrollHeight, clientHeight, pageHeight, blocks } = evidence;
  for (const value of [viewportHeight, scrollHeight, clientHeight, pageHeight])
    assert(typeof value === "number" && value > 0, `Missing page height: ${label}`);
  assert(viewportHeight && scrollHeight && clientHeight && pageHeight);
  assert(
    pageHeight >= viewportHeight + Math.max(0, scrollHeight - clientHeight) - 0.5,
    `Capture stops above the fold: ${label}`,
  );
  assert(
    Math.abs(shot.height / shot.width - pageHeight / shot.viewportWidth) < 0.01,
    `Image is not the full page: ${label}`,
  );
  assert(Array.isArray(blocks), `Missing blocks: ${label}`);
  const names = blocks.map(({ name }) => name);
  assert.deepEqual(
    names,
    TODAY_BLOCKS.filter((name) => names.includes(name)),
    `Blocks out of order: ${label}`,
  );
  const blocksFor =
    surface.view === "yours"
      ? { required: required[surface.morning], absent: absent[surface.morning] }
      : viewBlocks[surface.view];
  for (const name of blocksFor.required)
    assert(names.includes(name), `Missing block ${name}: ${label}`);
  for (const name of blocksFor.absent)
    assert(!names.includes(name), `Unexpected block ${name}: ${label}`);
  for (const { name, top, height } of blocks)
    assert(
      typeof top === "number" &&
        typeof height === "number" &&
        top >= 0 &&
        height > 0 &&
        top + height <= pageHeight + 0.5,
      `Block ${name} outside the capture: ${label}`,
    );
  if (surface.open)
    assert(
      typeof evidence.opened === "string" && /\p{L}/u.test(evidence.opened),
      `Missing pinned row card: ${label}`,
    );
  else assert.equal(evidence.opened, undefined, `Unexpected opened row: ${label}`);
}
