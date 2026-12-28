// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type Link,
  type ServiceCell,
  type ServiceHome,
  type ServiceHomeStation,
  type ServiceWork,
  type TodayFleet,
  type TodayLine,
  type TodayMemberStation,
  todayMembers,
  type ViewSnapshot,
} from "@spi-code/contracts";
import { type FocusEvent, type ReactNode, useEffect, useId, useLayoutEffect, useRef } from "react";
import { useOpenSelection } from "../../app/navigation.js";
import { gapNames } from "../../components/evidence/today-gaps.js";
import { Icon, type IconName } from "../../components/icons/Icon.js";
import { plainTitle } from "../../text.js";
import { usePendingRequests } from "../../threads/PendingRequests.js";
import { onFork, type PendingRequest } from "../../threads/request-ownership.js";
import { dayClock } from "../../time.js";
import { type CardGroup, type CardLine, RowCard } from "./Card.js";
import { forksWord, gapSelection, STATION_LABELS, templateRunning } from "./fleet.js";
import { figure } from "./Lower.js";
import { GapMark } from "./marks.js";
import { ageInOneUnit, ForkName, relative, StateChip } from "./parts.js";
import "./forks.css";

const DOORS = {
  template: "Template",
  release: "Release",
  dependabot: "Dependabot",
  other: "Other PRs",
} as const;
const COLUMNS = {
  ...STATION_LABELS,
  template: DOORS.template,
  release: DOORS.release,
  backlog: "Backlog",
} as const;
type Column = keyof typeof COLUMNS;
type Door = keyof typeof DOORS;
const HEAD_ICONS: Partial<Record<Column, IconName>> = {
  template: "layers",
  release: "tag",
  backlog: "inbox",
};

function stationUnread(station: ServiceHomeStation | undefined, notRead: boolean) {
  const word = station?.word.trim();
  return (
    notRead ||
    !station ||
    !!station.notRead ||
    station.state === "unread" ||
    !word ||
    /^not read$/i.test(word)
  );
}

function doorUnread(id: Door, home: ServiceHome | undefined) {
  const door = home?.doors.find((entry) => entry.id === id);
  const release = home?.releasePr;
  return (
    door?.count == null ||
    (id === "release" && !release?.age && (release !== undefined || door.count > 0))
  );
}

const isPutOff = (fleet: TodayFleet, fork: string) => fleet.putOff?.includes(fork) ?? false;

/** A fork's open pull requests, when its pulls and every one of its PR doors were read, or a put-off read kept them. */
function heldPulls(fleet: TodayFleet, fork: string, home: ServiceHome | undefined) {
  if (isPutOff(fleet, fork)) return home?.openPrTotal;
  const unread =
    fleet.gaps?.some((gap) => gap.fork === fork && gap.parts.some((part) => part === "pulls")) ||
    [...fleet.stations, ...fleet.doors].some(
      ({ id, notRead }) => id !== "upstream" && id !== "main" && notRead.includes(fork),
    ) ||
    (Object.keys(DOORS) as Door[]).some(
      (id) => home?.doors.find((door) => door.id === id)?.count == null,
    );
  return unread ? undefined : home?.openPrTotal;
}

/** "19" when every fork proves its own total, "19+" when some do or a read was put off, "?" when none does. */
export function pullsTotal(snapshot: Pick<ViewSnapshot, "services">, fleet: TodayFleet) {
  const forks = new Set([...fleet.forks.yours, ...fleet.forks.rest.forks]);
  const totals = [...forks].map((fork) =>
    heldPulls(fleet, fork, snapshot.services?.find(({ service }) => service === fork)?.home),
  );
  const held = totals.filter((total) => total !== undefined);
  return figure(
    held.reduce((n, total) => n + total, 0),
    held.length < totals.length || !!fleet.putOff?.length,
  );
}

/** The forks a rollout row owes work that it holds no member for. */
const owedBy = ({ rollout, forks, members }: TodayLine) =>
  rollout ? (forks ?? []).filter((fork) => !members.some((member) => member.fork === fork)) : [];

/** Which of a fork's stations and doors were not read, and whether any part of it was not. */
export function readFork(fleet: TodayFleet, fork: string, home: ServiceHome | undefined) {
  const stations = new Map(
    (Object.keys(STATION_LABELS) as ServiceHomeStation["id"][]).map((id) => [
      id,
      stationUnread(
        home?.stations.find((station) => station.id === id),
        fleet.stations.some((figure) => figure.id === id && figure.notRead.includes(fork)),
      ),
    ]),
  );
  const unread =
    !home ||
    (home.forks ?? home.mark.kind) === "unread" ||
    fleet.doors.some((figure) => figure.notRead.includes(fork)) ||
    [...stations.values()].some(Boolean) ||
    (Object.keys(DOORS) as Door[]).some((id) => doorUnread(id, home));
  return { stations, unread };
}

type IssueFigure = { n: number; atLeast: boolean } | null;

/**
 * A fork's open issues: human-required and other, each null when its zero is not proved.
 * `retained` figures are an earlier read's, kept with their bounds.
 */
export type ForkIssues = {
  source: "read" | "retained" | "unread";
  human: IssueFigure;
  sync: IssueFigure;
  other: IssueFigure;
  partial: boolean;
  at?: string;
};

export function forkIssues(work: ServiceWork | undefined, putOff = false): ForkIssues {
  const issues = work?.issues;
  const split = issues?.split;
  if (!issues || issues.read === undefined || !split)
    return { source: "unread", human: null, sync: null, other: null, partial: true };
  const partial = issues.partial || split.unclassified > 0 || putOff;
  const figure = (n: number): IssueFigure =>
    partial ? (n > 0 ? { n, atLeast: true } : null) : { n, atLeast: false };
  // A snapshot from before the sync count holds its upstream-sync issues in other.
  const sync =
    split.sync ??
    Math.min(
      split.other,
      issues.rows.filter(({ state, labels }) => state === "open" && issueKind(labels) === "sync")
        .length,
    );
  return {
    source: issues.read && !putOff ? "read" : "retained",
    human: figure(split.human),
    sync: figure(sync),
    other: figure(split.sync === undefined ? split.other - sync : split.other),
    partial,
    ...(issues.at ? { at: issues.at } : {}),
  };
}

/** A human-required issue seen on this sweep's read holds the fork. */
const issuesHold = ({ source, human }: ForkIssues) => source === "read" && (human?.n ?? 0) > 0;

/** Any issue seen on this sweep's read sorts the fork with the forks that hold something. */
const issuesHeld = ({ source, human, sync, other }: ForkIssues) =>
  source === "read" && (human?.n ?? 0) + (sync?.n ?? 0) + (other?.n ?? 0) > 0;

/** Only this sweep's whole read, with no open issue, lets a fork go quiet. */
const issuesQuiet = ({ source, partial, human, sync, other }: ForkIssues) =>
  source === "read" && !partial && human?.n === 0 && sync?.n === 0 && other?.n === 0;

const QUIET = new Set<ServiceHomeStation["state"]>(["green", "ready"]);

/** Work or a state that is not quiet anywhere but the Release door. */
function holdsWork(home: ServiceHome) {
  return (
    (home.forks ?? home.mark.kind) === "count" ||
    home.stations.some(({ state, pr }) => !QUIET.has(state) || pr !== undefined) ||
    home.doors.some(
      ({ id, count, prs }) => id !== "release" && ((count ?? 0) > 0 || prs.length > 0),
    )
  );
}

/**
 * The sheet's forks in order. Only a fork proven to hold nothing but its release PR is quiet and
 * goes last; one not read, or with no home, is not.
 */
export function sortForks(
  snapshot: Pick<ViewSnapshot, "briefing" | "services">,
  fleet: TodayFleet,
) {
  const { yours, rest } = fleet.forks;
  const homes = new Map(snapshot.services?.map(({ service, home }) => [service, home]));
  const works = new Map(snapshot.services?.map(({ service, work }) => [service, work]));
  const members = new Set([
    ...todayMembers(snapshot.briefing).map(({ member }) => member.fork),
    ...(snapshot.briefing.lines ?? []).flatMap(owedBy),
  ]);
  const readings = new Map(
    [...yours, ...rest.forks].map((fork) => [fork, readFork(fleet, fork, homes.get(fork))]),
  );
  const holding: string[] = [];
  const unread: string[] = [];
  const quiet: string[] = [];
  for (const fork of rest.forks) {
    const home = homes.get(fork);
    const issues = forkIssues(works.get(fork), isPutOff(fleet, fork));
    if (issuesHold(issues)) holding.push(fork);
    else if (!home || readings.get(fork)?.unread) unread.push(fork);
    else if (members.has(fork) || holdsWork(home) || issuesHeld(issues)) holding.push(fork);
    else if (!issuesQuiet(issues)) unread.push(fork);
    else quiet.push(fork);
  }
  return { homes, readings, yours, holding, unread, quiet };
}

type Chip = {
  /** line is an outlined amber chip: a routine step a step below a filled amber one. */
  tone?: "ok" | "warn" | "line" | "bad" | "work" | undefined;
  glyph?: string;
  text: string;
  /** Red, but its row is under To do, so the tab's blocked badge leaves it out. */
  todo?: true;
};

const RUNNING: Chip = { tone: "work", glyph: "◐", text: "Running" };
const BLOCKED: Chip = { tone: "bad", glyph: "✕", text: "Blocked" };
const FAILING: Chip = { tone: "bad", glyph: "✕", text: "Failing", todo: true };
const MAIN_FAILING: Chip = { tone: "bad", glyph: "✕", text: "Failing" };
const LATEST: Chip = { tone: "ok", glyph: "✓", text: "Latest" };
const MISSED = wordChip("didn't start", false);

/** A Today row's word as a Forks cell: a blocked row is Blocked; a to-do verb drops its "to". */
function wordChip(word: string, blocked: boolean): Chip {
  if (blocked) return BLOCKED;
  if (word === "failing") return FAILING;
  const verb = /^to\s+/i.test(word);
  const plain = verb ? word.replace(/^to\s+/i, "") : word;
  return { tone: verb ? "line" : "warn", text: plain.charAt(0).toUpperCase() + plain.slice(1) };
}

/** Each fork's action per column, in the words of its row on Yours; the first row wins. */
function actionWords(lines: readonly TodayLine[]) {
  const words = new Map<string, Chip>();
  for (const line of lines) {
    const blocked = line.section === "blocked";
    const word = line.status?.[0]?.word ?? (blocked ? "blocked" : "to do");
    const cells = line.rollout
      ? (line.forks ?? []).map((fork) => `${fork}/template`)
      : line.members.flatMap(({ fork, station }) => (station ? [`${fork}/${station}`] : []));
    for (const cell of cells) {
      if (words.has(cell)) continue;
      const chip = { ...wordChip(word, blocked) };
      if (word === "waiting" || word === "held") chip.tone = undefined;
      words.set(cell, chip);
    }
  }
  return words;
}

/** One kind a Backlog cell counts: Dependabot PRs, other PRs, then its issues by label. */
export type BacklogPart = {
  kind: "dependabot" | "other" | "human" | "sync" | "issue";
  text: string;
  pending?: boolean;
};

const PART_ICONS: Readonly<Record<BacklogPart["kind"], IconName>> = {
  dependabot: "bot",
  other: "pr",
  human: "user",
  sync: "upstream",
  issue: "circleDot",
};
const PART_WORDS: Readonly<Record<BacklogPart["kind"], [string, string]>> = {
  dependabot: ["Dependabot PR", "Dependabot PRs"],
  other: ["other PR", "other PRs"],
  human: ["human-required issue", "human-required issues"],
  sync: ["upstream sync issue", "upstream sync issues"],
  issue: ["other issue", "other issues"],
};
const ISSUE_KINDS: ReadonlySet<BacklogPart["kind"]> = new Set(["human", "sync", "issue"]);
const BACKLOG_ORDER: readonly BacklogPart["kind"][] = [
  "dependabot",
  "other",
  "human",
  "sync",
  "issue",
];

/** A Backlog part in words, as "3 Dependabot PRs" or "1 human-required issue". */
export const partWords = ({ kind, text, pending }: BacklogPart) =>
  `${text} ${PART_WORDS[kind][text === "1" ? 0 : 1]}${pending ? ", pending, not yet in a sweep" : ""}`;

export type ForkCell = {
  /** A state or an action, coloured. */
  chip?: Chip;
  /** A plain value: a count, or a state with nothing to act on. */
  value?: string;
  quiet?: boolean;
  age?: string | undefined;
  unread: boolean;
  title?: string | undefined;
  /** What was not read, where the column's own source does not say. */
  gap?: string;
  /** The flow figure a gap names and selects, where it is not the column's own. */
  gapFigure?: "dependabot" | "other";
  /** Requests threads opened that no sweep has read yet. */
  pending?: boolean;
  /** The osdu-spi commit a fork not on the latest template is on. */
  sha?: boolean;
  /** Backlog's kinds, each with its count. */
  parts?: readonly BacklogPart[];
};

function stationCell(
  id: ServiceHomeStation["id"],
  station: ServiceHomeStation | undefined,
  unread: boolean,
  action: Chip | undefined,
  waiting: boolean,
  flow: ServiceCell | undefined,
  putOff: boolean,
): ForkCell {
  const chip = (held: Chip): ForkCell => ({ chip: held, unread });
  const stopped = station?.state === "stopped";
  if (id === "upstream" && stopped) return chip(BLOCKED);
  if (id === "main" && stopped) return chip(MAIN_FAILING);
  if (id !== "upstream" && id !== "main") {
    if (action?.text === MISSED.text && flow?.unread) return { value: "?", unread: true };
    if (!action && flow?.value === MISSED.text) return chip(MISSED);
    if (action) return chip(action);
    if (stopped) return chip(station?.pr ? FAILING : BLOCKED);
  }
  if (!unread && station?.state === "in-progress") return chip(RUNNING);
  const word = station?.word.trim() ?? "";
  const behind = id === "upstream" && putOff && /^[1-9]\d*(?= behind)/.exec(word)?.[0];
  if (behind) return { value: `${behind}+ behind`, unread: true };
  if (unread || !station) return { value: station?.pr ? "1+" : "?", unread: true };
  if (id === "upstream") {
    const value = /^sync current$/i.test(word)
      ? "0 behind"
      : (/^\d+ behind/.exec(word)?.[0] ?? word);
    return { value, quiet: !/^[1-9]\d* behind$/.test(value), unread };
  }
  if (id === "main")
    return station.state === "green"
      ? chip({ tone: "ok", glyph: "✓", text: "Passing" })
      : { value: word, quiet: true, unread };
  if (station.pr) return { value: "1", unread, title: word };
  return waiting ? { value: "Waiting", quiet: true, unread } : { value: "0", quiet: true, unread };
}

function doorCell(id: Door, home: ServiceHome | undefined, unread: boolean): ForkCell {
  const door = home?.doors.find((entry) => entry.id === id);
  const count = door?.count ?? door?.prs.length ?? 0;
  const partial = unread || doorUnread(id, home);
  if (partial) {
    const exact = !unread && door?.count != null && count > 0;
    return { value: String(exact ? count : figure(count, true)), unread: true };
  }
  if (!count) return { value: "0", quiet: true, unread: false };
  return {
    value: String(count),
    unread: false,
    ...(door?.red ? { title: `${door.red} failed` } : {}),
  };
}

/** The forks with a Blocked cell or a failing Main, as the Forks tab's badge counts them. */
export function blockedForks(
  snapshot: Pick<ViewSnapshot, "briefing" | "services">,
  fleet: TodayFleet,
) {
  return [...fleet.forks.yours, ...fleet.forks.rest.forks].filter((fork) =>
    Object.values(forkCells(snapshot, fleet, fork)).some(
      ({ chip }) => chip?.tone === "bad" && !chip.todo,
    ),
  );
}

/** Template: the rollout's step or a sync when there is one, else ✓ Latest or the commit it is on. */
function templateCell(
  fork: string,
  home: ServiceHome | undefined,
  unread: boolean,
  action: Chip | undefined,
  running: boolean,
): ForkCell {
  const partial = unread || !home || home.template === "unknown";
  if (action) return { chip: action, unread: partial };
  if (running && !partial) return { chip: RUNNING, unread: false };
  if (partial || !home) return { value: "?", unread: true, gap: `${fork}'s template position` };
  const at = home.templateAt;
  const target = at?.target ? ` ${at.target.slice(0, 7)}` : "";
  if (at ? at.behind === 0 : home.template === "current")
    return { chip: LATEST, unread: false, title: `On osdu-spi${target}, the latest template` };
  if (!at) return { value: "?", unread: true, gap: `${fork}'s template position` };
  const sha = at.sha.slice(0, 7);
  return {
    value: sha,
    sha: true,
    unread: false,
    title: `On osdu-spi ${sha}, ${at.behind} ${at.behind === 1 ? "commit" : "commits"} behind${target}`,
  };
}

/** Release: the version its open release PR would cut, and how long it has been open. */
function releaseCell(home: ServiceHome | undefined, unread: boolean): ForkCell {
  const cell = doorCell("release", home, unread);
  if (cell.unread || cell.quiet) return cell;
  const pr = home?.doors.find(({ id }) => id === "release")?.prs[0];
  const age = ageInOneUnit(home?.releasePr?.age);
  const titled = home?.releasePr?.title?.match(/\brelease\s+v?(\d+\.\d+\.\d+[\w.-]*)/iu)?.[1];
  const version = home?.releasePr ? (home.next ?? titled ?? "Open") : "Open";
  return {
    value: version,
    unread: false,
    age,
    title: `${pr ? `Release PR #${pr.number}` : "Release PR"}${age ? ` open ${age}` : ""}`,
  };
}

/** Issue parts in the order Backlog draws them: human-required, upstream sync, then the rest. */
function issueParts(fork: string, issues: ForkIssues): Pick<ForkCell, "unread" | "gap" | "parts"> {
  if (issues.source === "unread")
    return { unread: true, gap: `${fork}'s issues`, parts: [{ kind: "issue", text: "?" }] };
  const text = ({ n, atLeast }: { n: number; atLeast: boolean }) => `${n}${atLeast ? "+" : ""}`;
  const parts = (
    [
      ["human", issues.human],
      ["sync", issues.sync],
      ["issue", issues.other],
    ] as const
  ).flatMap(([kind, count]) => (count?.n ? [{ kind, text: text(count) }] : []));
  if (issues.source === "retained")
    return {
      unread: true,
      gap: `${fork}'s issues this sweep; shown as read ${issues.at ? dayClock(issues.at) : "before"}`,
      parts: parts.length ? parts : [{ kind: "issue", text: "?" }],
    };
  return issues.partial
    ? { unread: true, gap: `all of ${fork}'s issues`, parts }
    : { unread: false, parts };
}

/** Backlog: the Dependabot and other PRs, then the issues, each kind with its count. */
function backlogCell(
  fork: string,
  home: ServiceHome | undefined,
  notRead: (id: "dependabot" | "other") => boolean,
  issues: ForkIssues,
): ForkCell {
  const pulls = (["dependabot", "other"] as const).map((id) => ({
    id,
    cell: doorCell(id, home, notRead(id)),
  }));
  const parts: BacklogPart[] = pulls.flatMap(({ id, cell }) =>
    cell.quiet ? [] : [{ kind: id, text: cell.value ?? "?" }],
  );
  const listed = issueParts(fork, issues);
  parts.push(...(listed.parts ?? []));
  const missed = pulls.find(({ cell }) => cell.unread);
  const unread = !!missed || listed.unread;
  return {
    ...(parts.length ? { parts } : { value: "0", quiet: true }),
    unread,
    ...(missed ? { gapFigure: missed.id } : listed.gap ? { gap: listed.gap } : {}),
  };
}

/** What each of a fork's cells reads. */
export function forkCells(
  snapshot: Pick<ViewSnapshot, "briefing" | "services">,
  fleet: TodayFleet,
  fork: string,
): Readonly<Record<Column, ForkCell>> {
  const { home, view, work } = snapshot.services?.find(({ service }) => service === fork) ?? {};
  const { stations } = readFork(fleet, fork, home);
  const actions = actionWords(snapshot.briefing.lines ?? []);
  const running = templateRunning(snapshot).includes(fork);
  const waiting =
    fleet.stations.find(({ id }) => id === "integration")?.waitingOnClock.includes(fork) ?? false;
  const station = (id: ServiceHomeStation["id"]) =>
    stationCell(
      id,
      home?.stations.find((entry) => entry.id === id),
      stations.get(id) === true,
      actions.get(`${fork}/${id}`),
      id === "integration" && waiting,
      view?.cells.find((cell) => cell.id === id),
      isPutOff(fleet, fork),
    );
  const notRead = (id: Door) =>
    !!fleet.doors.find((figure) => figure.id === id)?.notRead.includes(fork);
  const integration = station("integration");
  const age = integration.chip && forkPulls(snapshot, fork).integration?.[0]?.note;
  return {
    upstream: station("upstream"),
    sync: station("sync"),
    integration: typeof age === "string" ? { ...integration, age } : integration,
    main: station("main"),
    template: templateCell(
      fork,
      home,
      notRead("template"),
      actions.get(`${fork}/template`),
      running,
    ),
    release: releaseCell(home, notRead("release")),
    backlog: backlogCell(fork, home, notRead, forkIssues(work, isPutOff(fleet, fork))),
  };
}

function ChipWords({ chip }: { chip: Chip }) {
  return (
    <StateChip tone={chip.tone}>
      {chip.glyph && (
        <span className="forks-glyph" aria-hidden="true">
          {chip.glyph}{" "}
        </span>
      )}
      {chip.text}
    </StateChip>
  );
}

/** Backlog's kinds: the PRs, a divider, then the issues; each names itself in words. */
function BacklogWords({ parts }: { parts: readonly BacklogPart[] }) {
  const spoken = parts.map(partWords).join(", ");
  const part = (entry: BacklogPart) => (
    <span
      key={entry.kind}
      className="forks-part"
      data-kind={entry.kind}
      data-pending={entry.pending || undefined}
      title={partWords(entry)}
      aria-hidden="true"
    >
      <Icon name={PART_ICONS[entry.kind]} size={14} stroke={2} />
      {entry.text}
    </span>
  );
  const prs = parts.filter(({ kind }) => !ISSUE_KINDS.has(kind));
  const issues = parts.filter(({ kind }) => ISSUE_KINDS.has(kind));
  return (
    <span className="forks-backlog">
      <span className="visually-hidden">{spoken}</span>
      {prs.map(part)}
      {prs.length > 0 && issues.length > 0 && <span className="forks-divider" aria-hidden="true" />}
      {issues.map(part)}
    </span>
  );
}

/** A cell as words, for the name of the card it opens. */
function cellWords({ chip, value, parts, age }: ForkCell): string {
  const words = chip ? chip.text : parts ? parts.map(partWords).join(", ") : (value ?? "");
  return age ? `${words} · ${age}` : words;
}

function Cell({
  column,
  fork,
  fleet,
  cell,
  groups,
  services,
  above,
}: {
  column: Column;
  fork: string;
  fleet: TodayFleet;
  cell: ForkCell;
  groups: readonly CardGroup[] | undefined;
  services: ReadonlySet<string>;
  above: boolean;
}) {
  const { chip, value, quiet, age, unread, title, gap } = cell;
  let words: ReactNode = chip ? (
    <ChipWords chip={chip} />
  ) : cell.parts ? (
    <BacklogWords parts={cell.parts} />
  ) : (
    <span
      className={
        quiet
          ? "forks-quiet"
          : cell.sha
            ? "forks-sha"
            : !unread && /[1-9]/.test(value ?? "")
              ? "forks-count"
              : undefined
      }
      title={title}
    >
      {value}
      {value === "0" && <span className="visually-hidden"> open</span>}
    </span>
  );
  if (age && !unread && !quiet)
    words = (
      <span className="forks-aged" title={chip ? undefined : title}>
        {words}
        <span className="forks-quiet"> · {age}</span>
      </span>
    );
  if (groups?.length)
    words = (
      <RowCard
        trigger={words}
        name={`${fork} · ${CARD_WORDS[column] ?? column}: ${cellWords(cell)}`}
        groups={groups}
        services={services}
        above={above}
        end={END_COLUMNS.has(column)}
        pullRequests
      />
    );
  if (!unread) return words;
  const figureId = cell.gapFigure ?? (column === "backlog" ? undefined : column);
  return (
    <span className="forks-unread">
      {figureId ? (
        <GapMark
          what={gap ?? gapNames(figureId, [fork])}
          selection={gapSelection(fleet, figureId, [fork])}
        />
      ) : (
        <GapMark what={gap ?? `${fork}'s issues`} />
      )}
      {words}
    </span>
  );
}

type PullColumn = "sync" | "integration" | "release" | "dependabot" | "other";
type Pull = CardLine;

const PULL_WORDS: Readonly<Record<PullColumn, string>> = {
  sync: "sync PR",
  integration: "integration PR",
  release: "release PR",
  dependabot: "Dependabot",
  other: "other PRs",
};
const CARD_WORDS: Partial<Record<Column, string>> = {
  sync: PULL_WORDS.sync,
  integration: PULL_WORDS.integration,
  release: PULL_WORDS.release,
  backlog: "backlog",
};
const END_COLUMNS: ReadonlySet<Column> = new Set(["backlog"]);

const DOOR_COLUMNS = ["release", "dependabot", "other"] as const;

/**
 * Integration's card: the station's open PR and its age, then the run or issue its stop names,
 * then any other integration move Today lists.
 */
function integrationLines(
  snapshot: Pick<ViewSnapshot, "briefing">,
  home: ServiceHome | undefined,
  work: ServiceWork | undefined,
  members: ReturnType<typeof todayMembers>,
): Pull[] {
  const station = home?.stations.find(({ id }) => id === "integration");
  const integration = members.filter(({ member }) => member.station === "integration");
  const lines: Pull[] = [];
  const shown = new Set<string>();
  const pr = station?.pr;
  if (pr) {
    const row = work?.pulls.rows.find(({ url }) => url === pr.url);
    const today = integration.find(({ member }) => member.primary?.url === pr.url);
    const sweptAt = snapshot.briefing.sweptAt;
    const opened =
      row?.createdAt && sweptAt
        ? relative(row.createdAt, Date.parse(sweptAt)).replace(/ ago$/, "")
        : undefined;
    lines.push({
      key: pr.url,
      links: [{ kind: "pr", label: `PR #${pr.number}`, url: pr.url }],
      what: today
        ? plainTitle(today.member.steps[0] ?? today.line.steps[0] ?? today.line.headline)
        : row
          ? plainTitle(row.title)
          : undefined,
      note: opened ?? ageInOneUnit(today?.member.age),
    });
    shown.add(pr.url);
  }
  const stop = station?.row ? home?.overview.find(({ id }) => id === station.row) : undefined;
  const evidence = stop?.links.filter(({ url }) => !shown.has(url)) ?? [];
  if (stop && evidence.length) {
    lines.push({
      key: stop.id,
      links: evidence,
      what: plainTitle(stop.steps[0] ?? stop.headline),
      note: ageInOneUnit(stop.age),
    });
    for (const { url } of evidence) shown.add(url);
  }
  for (const { line, member } of integration)
    if (member.primary && !shown.has(member.primary.url)) {
      lines.push({
        key: member.id,
        links: [member.primary],
        what: plainTitle(member.steps[0] ?? line.steps[0] ?? line.headline),
        note: ageInOneUnit(member.age),
      });
      shown.add(member.primary.url);
    }
  return lines;
}

/** A fork's PRs by column, as its cards list them: each PR, what it is and its age. */
export function forkPulls(
  snapshot: Pick<ViewSnapshot, "briefing" | "services">,
  fork: string,
): Partial<Record<PullColumn, Pull[]>> {
  const members = todayMembers(snapshot.briefing).filter(
    ({ member }) => member.fork === fork && member.primary,
  );
  const pulls: Partial<Record<PullColumn, Pull[]>> = {};
  const { home, work } = snapshot.services?.find(({ service }) => service === fork) ?? {};
  const integration = integrationLines(snapshot, home, work, members);
  if (integration.length) pulls.integration = integration;
  for (const station of ["sync"] as const) {
    const lines = members.flatMap(({ line, member }) =>
      member.station === station && member.primary
        ? [
            {
              key: member.id,
              links: [member.primary],
              what: [plainTitle(member.steps[0] ?? line.steps[0] ?? line.headline), member.brings]
                .filter(Boolean)
                .join(" · "),
              note: ageInOneUnit(member.age),
            },
          ]
        : [],
    );
    if (lines.length) pulls[station] = lines;
  }
  const held = new Map<string, { kind: PullColumn; pull: Pull }>();
  for (const cause of snapshot.briefing.today?.causes?.rows ?? []) {
    if (cause.repository || cause.kind === "issue" || cause.kind === "alert") continue;
    for (const object of cause.forks.find((entry) => entry.fork === fork)?.objects ?? [])
      held.set(object.url, {
        kind: cause.kind,
        pull: {
          key: object.id,
          links: [{ kind: "pr", label: object.label, url: object.url } satisfies Link],
          what: object.what,
          note: ageInOneUnit(object.age),
        },
      });
  }
  for (const column of DOOR_COLUMNS) {
    const lines: Pull[] = [];
    for (const pr of home?.doors.find(({ id }) => id === column)?.prs ?? []) {
      const backlog = held.get(pr.url);
      if (backlog) {
        held.delete(pr.url);
        lines.push(backlog.pull);
        continue;
      }
      const today = members.find(({ member }) => member.primary?.url === pr.url);
      const release = column === "release" && home?.releasePr?.url === pr.url;
      lines.push({
        key: pr.url,
        links: [{ kind: "pr", label: `PR #${pr.number}`, url: pr.url }],
        what: today ? plainTitle(today.member.cause) : undefined,
        note: ageInOneUnit(today?.member.age ?? (release ? home?.releasePr?.age : undefined)),
      });
    }
    for (const [url, { kind, pull }] of held)
      if (kind === column) {
        held.delete(url);
        lines.push(pull);
      }
    if (column === "release")
      for (const line of lines) {
        const url = line.links[0]?.url;
        const title = home?.releasePr?.url === url ? home?.releasePr?.title : undefined;
        const today = members.find(({ member }) => member.primary?.url === url);
        // Today's cause names the PR again ("Release PR #89 fails …"); the card keeps what follows.
        const failure = today
          ? plainTitle(today.member.cause)
              .replace(/^Release PR #\d+\s*/i, "")
              .replace(/\.$/, "")
          : undefined;
        if (title) line.what = failure ? `${plainTitle(title)} · ${failure}` : plainTitle(title);
        else if (!line.what) line.what = "Release PR";
      }
    if (lines.length) pulls[column] = lines;
  }
  return pulls;
}

/** An open issue's kind, as Backlog counts it. */
function issueKind(labels: readonly string[]): BacklogPart["kind"] {
  if (labels.includes("human-required")) return "human";
  return labels.includes("upstream-sync") ? "sync" : "issue";
}

/** The cards a fork's cells open, each a list of groups. */
function cellGroups(
  snapshot: Pick<ViewSnapshot, "briefing" | "services">,
  fork: string,
  pulls: Partial<Record<PullColumn, Pull[]>>,
): Partial<Record<Column, CardGroup[]>> {
  const one = (column: PullColumn) => {
    const lines = pulls[column];
    return lines?.length ? [{ label: `${fork} · ${PULL_WORDS[column]}`, lines }] : undefined;
  };
  const work = snapshot.services?.find(({ service }) => service === fork)?.work;
  const order: BacklogPart["kind"][] = ["human", "sync", "issue"];
  const issues = (work?.issues.rows ?? [])
    .filter(({ state }) => state === "open")
    .map((row) => ({ row, kind: issueKind(row.labels) }))
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
    .map(
      ({ row, kind }): Pull => ({
        key: row.url,
        links: [{ kind: "issue", label: `#${row.number}`, url: row.url }],
        what: (
          <span className="forks-issue" data-kind={kind}>
            <Icon name={PART_ICONS[kind]} size={13} stroke={2} />
            {plainTitle(row.title)}
          </span>
        ),
      }),
    );
  const backlog = [
    ...(pulls.dependabot?.length ? [{ label: "Dependabot", lines: pulls.dependabot }] : []),
    ...(pulls.other?.length ? [{ label: "Other PRs", lines: pulls.other }] : []),
    ...(issues.length ? [{ label: "Issues", lines: issues }] : []),
  ];
  const groups: Partial<Record<Column, CardGroup[]>> = {};
  for (const column of ["sync", "integration", "release"] as const) {
    const held = one(column);
    if (held) groups[column] = held;
  }
  if (backlog.length) groups.backlog = backlog;
  return groups;
}

/** The control last focused on the sheet, focused again when a sweep moves its fork's row. */
type HeldFocus = {
  element: HTMLElement;
  fork: string;
  column: string | undefined;
  href: string | null;
};

/** A fork's requests threads opened that no sweep has read yet, as dashed lines on its Other PRs card. */
function pendingLines(
  snapshot: ViewSnapshot,
  fork: string,
  pending: readonly PendingRequest[],
): Pull[] {
  return pending
    .filter(
      ({ thread, request }) => thread.thread.scope === fork && onFork(snapshot, fork, request),
    )
    .map(({ key, thread, request }) => {
      const github = request.forge === "github";
      return {
        key,
        links: [
          {
            kind: github ? "pr" : "mr",
            label: `${github ? "PR #" : "MR !"}${request.requestNumber}`,
            url: request.url,
          },
        ],
        what: `${plainTitle(thread.thread.title ?? "Untitled thread")} · pending, not yet in a sweep`,
        data: { "data-state": "pending", "data-request": request.url },
      };
    });
}

/** A pull request routed to its fork's row, focused the next time Forks marks that row. */
let pendingPull: { fork: string; url: string } | null = null;

export function focusForkPull(fork: string, url: string) {
  pendingPull = { fork, url };
}

/** The pull requests a fork's cards list. */
export function openForkLinks(snapshot: Pick<ViewSnapshot, "briefing">, fork: string) {
  return Object.values(forkPulls(snapshot, fork)).flatMap((pulls) =>
    pulls.flatMap(({ links }) => links.map(({ url }) => url)),
  );
}

export function Forks({
  snapshot,
  fleet,
  station,
}: {
  snapshot: ViewSnapshot;
  fleet: TodayFleet | undefined;
  station: TodayMemberStation | undefined;
}) {
  const id = useId();
  const selection = useOpenSelection();
  const section = useRef<HTMLElement>(null);
  const open = selection?.kind === "fork" ? selection.id : undefined;
  const focused = useRef<string | undefined>(undefined);
  const requested = usePendingRequests(snapshot);
  useEffect(() => {
    if (!open) {
      focused.current = undefined;
      return;
    }
    if (focused.current === open && pendingPull?.fork !== open) return;
    const row = section.current?.querySelector<HTMLElement>(`tr[data-fork="${CSS.escape(open)}"]`);
    if (!row) return;
    focused.current = open;
    const target = pendingPull?.fork === open ? pendingPull : null;
    pendingPull = null;
    const holder = target
      ? [...row.querySelectorAll<HTMLElement>(".row-card")].find((card) =>
          [...card.querySelectorAll("[href]")].some(
            (link) => link.getAttribute("href") === target.url,
          ),
        )
      : undefined;
    const control =
      holder?.querySelector<HTMLElement>(".row-card-trigger") ??
      row.querySelector<HTMLElement>(".today-fork-name");
    control?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    control?.focus({ preventScroll: true });
  });
  const held = useRef<HeldFocus | null>(null);
  useLayoutEffect(() => {
    const at = held.current;
    if (!at || at.element.isConnected) return;
    held.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const row = section.current?.querySelector(`tr[data-fork="${CSS.escape(at.fork)}"]`);
    const place = at.column
      ? row?.querySelector(`td[data-column="${CSS.escape(at.column)}"]`)
      : row?.querySelector("th");
    const link = at.href
      ? place?.querySelector<HTMLElement>(`[href="${CSS.escape(at.href)}"]`)
      : null;
    const trigger =
      place?.querySelector<HTMLElement>(".row-card-trigger") ??
      place?.querySelector<HTMLElement>("button, a[href]");
    if (!trigger && !link) return;
    if (!link || link === trigger) return trigger?.focus({ preventScroll: true });
    trigger?.focus({ preventScroll: true });
    queueMicrotask(() => {
      if (link.isConnected) link.focus({ preventScroll: true });
    });
  });
  const remember = ({ target }: FocusEvent<HTMLElement>) => {
    const fork = target.closest<HTMLElement>("tr[data-fork]")?.dataset.fork;
    held.current = fork
      ? {
          element: target,
          fork,
          column: target.closest<HTMLElement>("td[data-column]")?.dataset.column,
          href: target.getAttribute("href"),
        }
      : null;
  };
  const forget = ({ target, relatedTarget }: FocusEvent<HTMLElement>) => {
    if (relatedTarget instanceof Node && section.current?.contains(relatedTarget)) return;
    setTimeout(() => {
      if (
        held.current?.element === target &&
        target.isConnected &&
        document.activeElement !== target
      )
        held.current = null;
    });
  };
  if (!fleet) return <p className="today-not-read">The forks were not read.</p>;

  const { readings, yours, holding, unread: unreadForks, quiet } = sortForks(snapshot, fleet);
  const { rest } = fleet.forks;
  const services = new Set([...yours, ...rest.forks]);
  const order = [...yours, ...holding, ...unreadForks, ...quiet];
  const props = (column: Column) => ({
    "data-column": column,
    "data-dim": station !== undefined && station !== column ? "" : undefined,
  });
  const row = (fork: string) => {
    const reading = readings.get(fork);
    if (!reading) return null;
    const { unread } = reading;
    const pending = pendingLines(snapshot, fork, requested);
    const counted = forkCells(snapshot, fleet, fork);
    const parts = counted.backlog.parts ?? [];
    const cells =
      pending.length && !parts.some(({ kind }) => kind === "other")
        ? {
            ...counted,
            backlog: {
              unread: counted.backlog.unread,
              ...(counted.backlog.gap ? { gap: counted.backlog.gap } : {}),
              ...(counted.backlog.gapFigure ? { gapFigure: counted.backlog.gapFigure } : {}),
              parts: [
                ...parts,
                { kind: "other" as const, text: String(pending.length), pending: true },
              ].sort((x, y) => BACKLOG_ORDER.indexOf(x.kind) - BACKLOG_ORDER.indexOf(y.kind)),
            },
          }
        : counted;
    const pulls = forkPulls(snapshot, fork);
    if (pending.length) pulls.other = [...(pulls.other ?? []), ...pending];
    const groups = cellGroups(snapshot, fork, pulls);
    const marked = Object.values(cells).some((cell) => cell.unread);
    const above = order.indexOf(fork) >= order.length / 2;
    return (
      <tr key={fork} data-fork={fork} data-open={fork === open || undefined}>
        <th className="forks-name-cell" scope="row">
          <span className="forks-name">
            <ForkName fork={fork} services={services} />
            {unread && !marked && <GapMark what={`${fork}'s rows`} />}
          </span>
        </th>
        {(Object.keys(COLUMNS) as Column[]).map((column) => (
          <td key={column} {...props(column)}>
            <Cell
              column={column}
              fork={fork}
              fleet={fleet}
              cell={cells[column]}
              groups={groups[column]}
              services={services}
              above={above}
            />
          </td>
        ))}
      </tr>
    );
  };
  return (
    <section
      data-section="forks"
      aria-labelledby={id}
      ref={section}
      onFocus={remember}
      onBlur={forget}
    >
      <h2 className="forks-head" id={id}>
        {forksWord(services.size)}
        <span className="forks-total">{pullsTotal(snapshot, fleet)} open pull requests</span>
      </h2>
      <div className="forks-scroll">
        <table>
          <thead>
            <tr>
              <th className="forks-name-cell" scope="col">
                Fork
              </th>
              {Object.entries(COLUMNS).map(([column, label]) => (
                <th key={column} scope="col" {...props(column as Column)}>
                  {HEAD_ICONS[column as Column] && (
                    <Icon
                      name={HEAD_ICONS[column as Column] as IconName}
                      size={13}
                      stroke={2}
                      className="forks-head-icon"
                    />
                  )}
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody data-fork-group="yours">{yours.map(row)}</tbody>
          <tbody data-fork-group="holding">{holding.map(row)}</tbody>
          <tbody data-fork-group="unread">{unreadForks.map(row)}</tbody>
          <tbody data-fork-group="quiet">{quiet.map(row)}</tbody>
        </table>
      </div>
    </section>
  );
}
