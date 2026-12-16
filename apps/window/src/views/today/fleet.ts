// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  fleetLines,
  type TodayFleet,
  type TodayLine,
  type TodayMemberStation,
  type ViewSnapshot,
} from "@spi-code/contracts";
import {
  type DoorFilter,
  type EvidenceSelection,
  FORKS,
  isDoorFilter,
  type Route,
  routeHash,
  type TodayFilter,
} from "../../app/navigation.js";
import { and, fleetFlowGaps, forksWord, gapNames } from "../../components/evidence/today-gaps.js";
import type { IconName } from "../../components/icons/Icon.js";
import { newIn, newWords } from "./fresh.js";
import type { Tone } from "./marks.js";

export { forksWord };

type StationFigure = TodayFleet["stations"][number];
type DoorFigure = TodayFleet["doors"][number];
export type FigureId = StationFigure["id"] | DoorFigure["id"] | "environment";
export type { Tone };

export const FILTER_NAMES: Readonly<Record<TodayFilter, string>> = {
  upstream: "Upstream",
  sync: "Sync PR",
  integration: "Integration",
  template: "Template",
  main: "Main",
  release: "Release",
  dependabot: "Dependabot",
  other: "Other PRs",
};

export const STATION_LABELS: Readonly<Record<StationFigure["id"], string>> = {
  upstream: "Upstream",
  sync: "Sync PR",
  integration: "Integration",
  main: "Main",
};

const DOOR_LABELS: Readonly<Record<DoorFigure["id"], string>> = {
  template: "Template",
  release: "Release",
  dependabot: "Dependabot",
  other: "Other PRs",
};

export const FIGURE_ICONS: Readonly<Record<FigureId, IconName>> = {
  upstream: "upstream",
  sync: "syncPr",
  integration: "merge",
  main: "branch",
  template: "layers",
  release: "tag",
  dependabot: "bot",
  other: "pr",
  environment: "server",
};

export const cascadeWaits = (figure: StationFigure) => [
  ...figure.waitingOnPerson,
  ...figure.waitingOnClock,
];

function forksTitle(lists: readonly [string, readonly string[] | undefined][]): string | undefined {
  const named = lists.flatMap(([word, forks]) =>
    forks?.length ? [`${word}: ${forks.join(", ")}`] : [],
  );
  return named.length ? [...new Set(named)].join("\n") : undefined;
}

const GAP_SOURCES = {
  upstream: ["upstream", "pulls", "runs", "Upstream"],
  sync: ["pulls", "runs", "Sync PR", "Sync PRs"],
  integration: ["pulls", "runs", "Integration", "Integration PRs"],
  main: ["runs", "Main"],
  template: ["pulls", "Template PRs"],
  release: ["pulls", "Release PRs"],
  dependabot: ["pulls", "Dependabot PRs"],
  other: ["pulls", "Other PRs"],
  environment: ["deployment"],
} as const;

const COUNTED: Readonly<Record<StationFigure["id"], string>> = {
  upstream: "Stopped",
  sync: "Open",
  integration: "Open",
  main: "Passing",
};

export function gapSelection(
  fleet: TodayFleet,
  id: FigureId,
  forks: readonly string[],
): EvidenceSelection | null {
  const gap = fleet.gaps?.find(
    ({ fork, parts }) =>
      forks.includes(fork) &&
      parts.some((part) => (GAP_SOURCES[id] as readonly string[]).includes(part)),
  );
  return gap ? { kind: "gap", id: gap.id } : null;
}

export function gapOf(
  fleet: TodayFleet,
  id: FigureId,
  forks: readonly string[],
  text = gapNames(id as Exclude<FigureId, "environment">, forks),
) {
  return forks.length ? { text, selection: gapSelection(fleet, id, forks) } : undefined;
}

export type FlowCell = {
  id: FigureId;
  label: string;
  icon: IconName;
  tone?: Tone | undefined;
  boxed: boolean;
  value: string;
  unknown?: boolean | undefined;
  unknownWords?: string | undefined;
  spoken?: string | undefined;
  more?: string | undefined;
  sub?: string | undefined;
  /** The parts of `sub` between its dots, for a place that drops the last ones whole. */
  parts?: readonly string[] | undefined;
  title?: string | undefined;
  gap?: { text: string; selection: EvidenceSelection | null } | undefined;
  filter?: TodayFilter | undefined;
  pressed?: boolean | undefined;
  open?: (() => void) | undefined;
  href?: string | undefined;
  target?: string | undefined;
  /** What opened since the last look on an earlier day, which draws the tile's dot. */
  fresh?: string | undefined;
};

export type FleetCells = {
  label: string;
  stations: FlowCell[];
  doors: FlowCell[];
  main: FlowCell;
  environment: FlowCell;
};

function flowGap(fleet: TodayFleet, id: string, text: string): FlowCell["gap"] {
  return {
    text,
    selection: fleet.gaps === undefined ? null : { kind: "gap", id },
  };
}

type Link = { open: () => void; href: string; says: string };
const withTitle = (title: string | undefined, says: string) => (title ? `${title}\n${says}` : says);

export type Open = {
  filter(station: TodayFilter): void;
  go(route: Route): void;
  cause(row: string): void;
};

const heldTone = (held: readonly TodayLine[]): "bad" | "warn" | undefined =>
  held.some(({ section }) => section === "blocked") ? "bad" : held.length ? "warn" : undefined;

const plus = (n: number, atLeast: boolean) => `${n}${atLeast ? "+" : ""}`;

function reading(figure: {
  red?: string | undefined;
  value?: string | undefined;
  running?: number | undefined;
  clear: string;
  proven?: boolean;
  partial: boolean;
}): { value: string; tone?: Tone; unknown?: boolean } {
  if (figure.red) return { value: figure.red, tone: "bad" };
  if (figure.value) return { value: figure.value };
  if (figure.running)
    return { value: `${plus(figure.running, figure.partial)} running`, tone: "work" };
  if (figure.partial) return { value: "?", unknown: true };
  return {
    value: figure.clear,
    ...(figure.proven === false ? {} : { tone: "ok" as const }),
  };
}

function finish(
  cell: FlowCell,
  held: readonly TodayLine[],
  filter: TodayMemberStation,
  pressed: TodayFilter | undefined,
  link: Link | undefined,
  on: Open,
  fixed = false,
): FlowCell {
  const tone = cell.tone === "bad" ? "bad" : heldTone(held);
  if (tone && held.length > 0) {
    const pressedNow = pressed === filter;
    const members = new Set(held.flatMap(({ members }) => members.map(({ id }) => id))).size;
    const empty = /^(0( |$)|\?)/.test(cell.value);
    const reading = {
      ...cell,
      ...(empty
        ? {
            value: `${members}${cell.gap ? "+" : ""} ${tone === "bad" ? "blocked" : "to do"}`,
            unknown: false,
            spoken: undefined,
          }
        : {}),
      tone,
      ...(!fixed
        ? {
            filter,
            pressed: pressedNow,
            open: () => on.filter(filter),
            title: withTitle(
              cell.title,
              pressedNow ? "Press again to show all" : `Shows ${cell.label} in Overview`,
            ),
          }
        : {}),
    };
    if (fixed && link)
      return {
        ...reading,
        open: link.open,
        href: link.href,
        title: withTitle(cell.title, link.says),
      };
    return reading;
  }
  if ((!fixed && cell.unknown) || !link) return cell;
  return { ...cell, open: link.open, href: link.href, title: withTitle(cell.title, link.says) };
}

function toPlace(route: Route, on: Open, name: string): Link {
  return { open: () => on.go(route), href: routeHash(route), says: `Opens ${name}` };
}

function stationTitle(figure: StationFigure) {
  return forksTitle([
    [COUNTED[figure.id], figure.forks],
    ["Behind", figure.behind],
    ["Stopped", figure.id === "main" ? undefined : figure.stopped],
    ["Failing", figure.id === "main" ? figure.stopped : figure.red],
    ["Running", figure.inProgress],
    ["Waiting on you", figure.waitingOnPerson],
    ["Waiting on time", figure.waitingOnClock],
  ]);
}

function stationCell(
  fleet: TodayFleet,
  figure: StationFigure,
  lines: readonly TodayLine[],
  pressed: TodayFilter | undefined,
  on: Open,
): FlowCell {
  const id = figure.id as Exclude<StationFigure["id"], "main">;
  const partial = figure.notRead.length > 0;
  const held = fleetLines(lines, id);
  const running = figure.inProgress.length;
  const behindUnknown = id === "upstream" && figure.behind === undefined;
  let read: ReturnType<typeof reading>;
  let more: string | undefined;
  let spoken: string | undefined;
  let link: Link | undefined;
  if (id === "upstream") {
    const behind = figure.behind?.length;
    read = reading({
      red: figure.stopped.length ? `${plus(figure.stopped.length, partial)} stopped` : undefined,
      value: behind ? `${plus(behind, partial)} behind` : undefined,
      running,
      clear: "0 behind",
      partial: partial || behindUnknown,
    });
    link = toPlace({ kind: "upstream", stage: "queued" }, on, "Upstream");
  } else {
    const waits = id === "integration" ? cascadeWaits(figure).length : 0;
    const countShown =
      figure.count > running || (held.length > 0 && figure.count > 0) || figure.red.length > 0;
    read = reading({
      value: countShown
        ? plus(figure.count, partial)
        : waits
          ? `${plus(waits, partial)} waiting`
          : undefined,
      running,
      clear: "0",
      partial,
    });
    if (countShown || read.value === "0") spoken = " open";
    if (figure.red.length) more = `· ${plus(figure.red.length, partial)} failing`;
    link = figure.count ? toPlace(FORKS, on, "Forks") : undefined;
  }
  const dataGap =
    id === "upstream"
      ? fleetFlowGaps(fleet).find(({ id: gapId }) => gapId === "upstream:behind")
      : undefined;
  const gap =
    gapOf(fleet, id, figure.notRead) ??
    (dataGap ? flowGap(fleet, "upstream:behind", dataGap.text) : undefined);
  return finish(
    {
      id,
      label: STATION_LABELS[id],
      icon: FIGURE_ICONS[id],
      boxed: true,
      ...read,
      ...(more ? { more } : {}),
      ...(spoken ? { spoken } : {}),
      title: stationTitle(figure),
      ...(gap
        ? { gap }
        : behindUnknown
          ? { gap: { text: "how far each fork is behind", selection: null } }
          : {}),
    },
    held,
    id,
    pressed,
    read.tone === "ok" && id !== "upstream" ? undefined : link,
    on,
    id === "upstream",
  );
}

export const templateRunning = (snapshot: Pick<ViewSnapshot, "briefing">): string[] => [
  ...new Set(
    (snapshot.briefing.today?.moving ?? [])
      .filter(({ place, at, fork }) => place === "engineering" && !at && fork)
      .map(({ fork }) => fork as string),
  ),
];

function mainCell(
  fleet: TodayFleet,
  figure: StationFigure,
  forks: number,
  pressed: TodayFilter | undefined,
  on: Open,
): FlowCell {
  const partial = figure.notRead.length > 0;
  const base = {
    id: "main" as const,
    label: STATION_LABELS.main,
    icon: FIGURE_ICONS.main,
    boxed: true,
    title: stationTitle(figure),
    ...(gapOf(fleet, "main", figure.notRead) ? { gap: gapOf(fleet, "main", figure.notRead) } : {}),
  };
  const passing = `${plus(figure.count, partial)} passing`;
  if (figure.stopped.length) {
    const pressedNow = pressed === "main";
    return {
      ...base,
      tone: "bad",
      value: `${plus(figure.stopped.length, partial)} failing`,
      ...(figure.count ? { sub: passing } : {}),
      filter: "main",
      pressed: pressedNow,
      open: () => on.filter("main"),
      title: withTitle(
        base.title,
        pressedNow ? "Press again to show all" : "Shows Main in Overview",
      ),
    };
  }
  const running = figure.inProgress.length;
  if (running)
    return {
      ...base,
      tone: "work",
      value: figure.count ? passing : `${plus(running, partial)} running`,
      ...(figure.count ? { sub: `${plus(running, partial)} running` } : {}),
    };
  if (figure.count)
    return {
      ...base,
      value: passing,
      ...(forks && figure.count === forks && !partial ? { tone: "ok" as const } : {}),
    };
  return partial ? { ...base, value: "?", unknown: true } : { ...base, value: "0 passing" };
}

export function environmentGap(fleet: TodayFleet): FlowCell["gap"] | undefined {
  const { state, lanes, notRead, resetsNotRead } = fleet.environment;
  if (resetsNotRead) return flowGap(fleet, "environment:resets", "the environment's resets");
  if (state === "unread")
    return {
      text: "the environment's readiness",
      selection: { kind: "gap", id: "environment:readiness" },
    };
  if (notRead?.length) {
    const text =
      notRead.length > 4
        ? `deployments on ${forksWord(notRead.length)}`
        : `${and(notRead)}'s deployment`;
    return { text, selection: gapSelection(fleet, "environment", notRead) };
  }
  if (state === "ready" && (lanes === undefined || notRead === undefined))
    return flowGap(fleet, "environment:use", "the environment's use");
  return undefined;
}

function environmentCell(fleet: TodayFleet, on: Open): FlowCell {
  const { state, version, lanes } = fleet.environment;
  const gap = environmentGap(fleet);
  const base = {
    id: "environment" as const,
    label: "Environment",
    icon: FIGURE_ICONS.environment,
    boxed: true,
    ...(gap ? { gap } : {}),
  };
  const link = toPlace({ kind: "environment" }, on, "Environment");
  const go = { open: link.open, href: link.href, title: link.says };
  if (state === "unread")
    return { ...base, ...go, value: "?", unknown: true, unknownWords: " Not read" };
  if (state === "maintenance")
    return {
      ...base,
      ...go,
      tone: "warn",
      value: "Maintenance",
      ...(version ? { sub: version } : {}),
    };
  if (!gap && !lanes && version)
    return { ...base, ...go, tone: "ok", value: version, spoken: ", Ready" };
  const sub = [version, lanes ? `${lanes} busy` : undefined].filter(Boolean).join(" · ");
  return {
    ...base,
    ...go,
    value: "Ready",
    ...(sub ? { sub } : {}),
    ...(gap ? {} : lanes ? { tone: "work" as const } : { tone: "ok" as const }),
  };
}

function doorLink(figure: DoorFigure, on: Open): Link | undefined {
  const { target } = figure;
  if (figure.id === "template") return toPlace({ kind: "engineering-system" }, on, "Template");
  if (!target) return undefined;
  if (target.kind === "cause")
    return {
      open: () => on.cause(target.row),
      href: routeHash({ kind: "today" }),
      says: `Shows the ${DOOR_LABELS[figure.id]} row in Backlog`,
    };
  return toPlace({ kind: "engineering-system" }, on, "Template");
}

function doorCell(
  fleet: TodayFleet,
  figure: DoorFigure,
  snapshot: Pick<ViewSnapshot, "briefing">,
  lines: readonly TodayLine[],
  pressed: TodayFilter | undefined,
  on: Open,
): FlowCell {
  const { id } = figure;
  const coverage = id === "template" ? figure.coverage : undefined;
  const coverageGap = coverage?.read === false;
  const partial = figure.notRead.length > 0 || coverageGap;
  const gap =
    gapOf(fleet, id, figure.notRead) ??
    (coverageGap ? flowGap(fleet, "template:coverage", "Template coverage not read") : undefined);
  const base = {
    id,
    label: DOOR_LABELS[id],
    icon: FIGURE_ICONS[id],
    boxed: false,
    ...(gap ? { gap } : {}),
    ...(figure.target?.kind === "cause" ? { target: figure.target.row } : {}),
  };
  const title = forksTitle([
    ["Open", figure.forks],
    ["Not read", figure.notRead],
  ]);
  const link = doorLink(figure, on);
  if (id !== "template") {
    const { causes, newFrom } = snapshot.briefing.today ?? {};
    const opened = (causes?.rows ?? []).filter(({ kind }) => kind === id);
    const fresh = newWords(
      opened.reduce((sum, { forks }) => sum + newIn(forks, newFrom, ["fork"]), 0),
      newFrom,
    );
    const read = reading({
      value: figure.count ? plus(figure.count, partial) : undefined,
      clear: "0",
      partial,
    });
    if (!read.unknown && figure.count > 0) {
      const pressedNow = pressed === id;
      return {
        ...base,
        ...read,
        spoken: " open",
        ...(fresh ? { fresh } : {}),
        filter: id,
        pressed: pressedNow,
        open: () => on.filter(id),
        title:
          [fresh, title, pressedNow ? "Press again to show all" : "Shows each PR in Overview"]
            .filter(Boolean)
            .join("\n") || undefined,
      };
    }
    return {
      ...base,
      ...read,
      ...(read.unknown ? {} : { spoken: " open" }),
      ...(fresh ? { fresh } : {}),
      title: [fresh, title, link?.says].filter(Boolean).join("\n") || undefined,
      ...(!read.unknown && link ? { open: link.open, href: link.href } : {}),
    };
  }
  const running = templateRunning(snapshot);
  const held = fleetLines(lines, "template");
  const owed = figure.owed;
  const value = owed?.dispatch
    ? `${plus(owed.dispatch, partial)} to dispatch`
    : owed?.review
      ? `${plus(owed.review, partial)} to review`
      : figure.count > running.length
        ? plus(figure.count, partial)
        : undefined;
  const proven = coverage?.complete === true;
  const read = reading({
    value,
    running: running.length,
    clear: "0",
    proven,
    partial,
  });
  const coverageTitle = coverage
    ? `${coverage.merged} merged, ${coverage.checking} checking of ${coverage.of} on ${coverage.target}; coverage ${coverage.read ? "read" : "not read"}, ${coverage.complete ? "complete" : "incomplete"}`
    : undefined;
  return finish(
    {
      ...base,
      ...read,
      ...(!heldTone(held) && (owed?.dispatch || owed?.review) ? { tone: "warn" as const } : {}),
      ...(read.value === "0" || value === plus(figure.count, partial) ? { spoken: " open" } : {}),
      title: [title, running.length ? `Running: ${running.join(", ")}` : undefined, coverageTitle]
        .filter(Boolean)
        .join("\n"),
    },
    held,
    "template",
    pressed,
    read.value === "0" && read.tone === "ok" && id !== "template" ? undefined : link,
    on,
    true,
  );
}

export function fleetCells(
  fleet: TodayFleet,
  snapshot: Pick<ViewSnapshot, "briefing">,
  pressed: TodayFilter | undefined,
  on: Open,
): FleetCells {
  const lines = snapshot.briefing.lines ?? [];
  const forks = fleet.forks.yours.length + fleet.forks.rest.forks.length;
  const main = fleet.stations.find(({ id }) => id === "main");
  return {
    label: `How code is reaching main across the ${forksWord(forks)}`,
    stations: fleet.stations.flatMap((figure) =>
      figure.id === "main" ? [] : [stationCell(fleet, figure, lines, pressed, on)],
    ),
    doors: fleet.doors.map((figure) => doorCell(fleet, figure, snapshot, lines, pressed, on)),
    main: main
      ? mainCell(fleet, main, forks, pressed, on)
      : {
          id: "main",
          label: STATION_LABELS.main,
          icon: FIGURE_ICONS.main,
          boxed: true,
          value: "?",
          unknown: true,
          gap: { text: "main on every fork", selection: null },
        },
    environment: environmentCell(fleet, on),
  };
}

const INERT: Open = { filter() {}, go() {}, cause() {} };

/** The flow's cells as read, with nothing to press. */
export function flowCells(snapshot: Pick<ViewSnapshot, "briefing">): FleetCells | undefined {
  const fleet = snapshot.briefing.today?.fleet;
  return fleet && fleetCells(fleet, snapshot, undefined, INERT);
}

const isMainLine = (line: Pick<TodayLine, "headline" | "members">) =>
  /^Main build failed$/i.test(line.headline) ||
  line.members.some(({ id, ids }) => [id, ...ids].some((item) => item.startsWith("main:")));

export function filterLines(
  lines: readonly TodayLine[],
  station: TodayFilter | undefined,
): TodayLine[] {
  if (!station) return [...lines];
  if (isDoorFilter(station)) return [];
  return station === "main" ? lines.filter(isMainLine) : fleetLines(lines, station);
}

/** A PR door's open count as its filter's scope words: "Dependabot · 15 open". */
export function doorScope(fleet: TodayFleet | undefined, door: DoorFilter): string {
  const figure = fleet?.doors.find(({ id }) => id === door);
  const n = figure ? plus(figure.count, figure.notRead.length > 0) : "?";
  return `${FILTER_NAMES[door]} · ${n} open`;
}

export function filterFigure(
  fleet: TodayFleet | undefined,
  station: TodayFilter,
): { notRead: readonly string[]; cascade: readonly string[] } {
  if (station === "main")
    return {
      notRead: fleet?.stations.find(({ id }) => id === "main")?.notRead ?? [],
      cascade: [],
    };
  if (station === "template" || isDoorFilter(station)) {
    const door = fleet?.doors.find(({ id }) => id === station);
    return { notRead: door?.notRead ?? [], cascade: [] };
  }
  const figure = fleet?.stations.find(({ id }) => id === station);
  return {
    notRead: figure?.notRead ?? [],
    cascade: figure && station === "integration" ? cascadeWaits(figure) : [],
  };
}
