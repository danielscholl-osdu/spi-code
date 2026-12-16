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
import { plainTitle } from "../../text.js";
import { usePendingRequests } from "../../threads/PendingRequests.js";
import { onFork, type PendingRequest } from "../../threads/request-ownership.js";
import { dayClock } from "../../time.js";
import { type CardLine, RowCard } from "./Card.js";
import { forksWord, gapSelection, STATION_LABELS, templateRunning } from "./fleet.js";
import { figure } from "./Lower.js";
import { GapMark } from "./marks.js";
import { ageInOneUnit, ForkName } from "./parts.js";
import "./forks.css";

const DOORS = {
  template: "Template",
  release: "Release",
  dependabot: "Dependabot",
  other: "Other PRs",
} as const;
const COLUMNS = { ...STATION_LABELS, ...DOORS, issues: "Issues" } as const;
type Column = keyof typeof COLUMNS;
type Door = keyof typeof DOORS;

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

/** A fork's open pull requests, when its pulls and every one of its PR doors were read. */
function provenPulls(fleet: TodayFleet, fork: string, home: ServiceHome | undefined) {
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

/** "19" when every fork proves its own total, "19+" when some do, "?" when none does. */
export function pullsTotal(snapshot: Pick<ViewSnapshot, "services">, fleet: TodayFleet) {
  const forks = new Set([...fleet.forks.yours, ...fleet.forks.rest.forks]);
  const totals = [...forks].map((fork) =>
    provenPulls(fleet, fork, snapshot.services?.find(({ service }) => service === fork)?.home),
  );
  const proven = totals.filter((total) => total !== undefined);
  return figure(
    proven.reduce((n, total) => n + total, 0),
    proven.length < totals.length,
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
  other: IssueFigure;
  partial: boolean;
  at?: string;
};

export function forkIssues(work: ServiceWork | undefined): ForkIssues {
  const issues = work?.issues;
  const split = issues?.split;
  if (!issues || issues.read === undefined || !split)
    return { source: "unread", human: null, other: null, partial: true };
  const partial = issues.partial || split.unclassified > 0;
  const figure = (n: number): IssueFigure =>
    partial ? (n > 0 ? { n, atLeast: true } : null) : { n, atLeast: false };
  return {
    source: issues.read ? "read" : "retained",
    human: figure(split.human),
    other: figure(split.other),
    partial,
    ...(issues.at ? { at: issues.at } : {}),
  };
}

/** A human-required issue seen on this sweep's read holds the fork. */
const issuesHold = ({ source, human }: ForkIssues) => source === "read" && (human?.n ?? 0) > 0;

/** Only this sweep's whole read, with no human-required issue, lets a fork go quiet. */
const issuesQuiet = ({ source, partial, human }: ForkIssues) =>
  source === "read" && !partial && human?.n === 0;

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
 * The sheet's forks in order. Only a fork proven to hold nothing, or nothing but release PRs and
 * issues no person is asked for, is quiet and goes last; one not read, or with no home, is not.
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
    const issues = forkIssues(works.get(fork));
    if (issuesHold(issues)) holding.push(fork);
    else if (!home || readings.get(fork)?.unread) unread.push(fork);
    else if (members.has(fork) || holdsWork(home)) holding.push(fork);
    else if (!issuesQuiet(issues)) unread.push(fork);
    else quiet.push(fork);
  }
  return { homes, readings, yours, holding, unread, quiet };
}

type Chip = { tone?: "ok" | "warn" | "bad" | "work" | undefined; glyph?: string; text: string };

const RUNNING: Chip = { tone: "work", glyph: "◐", text: "Running" };
const STOPPED: Chip = { tone: "bad", glyph: "✕", text: "Stopped" };
const MISSED = wordChip("didn't start", false);

function wordChip(word: string, blocked: boolean): Chip {
  const text = word.charAt(0).toUpperCase() + word.slice(1);
  if (blocked) return { tone: "bad", glyph: "✕", text };
  return { tone: "warn", ...(word === "failing" ? { glyph: "!" } : {}), text };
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
      const chip = wordChip(word, blocked);
      if (word === "waiting" || word === "held") chip.tone = undefined;
      words.set(cell, chip);
    }
  }
  return words;
}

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
  /** Requests threads opened that no sweep has read yet. */
  pending?: boolean;
};

function stationCell(
  id: ServiceHomeStation["id"],
  station: ServiceHomeStation | undefined,
  unread: boolean,
  action: Chip | undefined,
  waiting: boolean,
  flow: ServiceCell | undefined,
): ForkCell {
  const chip = (held: Chip): ForkCell => ({ chip: held, unread });
  const stopped = station?.state === "stopped";
  if (id === "upstream" && stopped) return chip(STOPPED);
  if (id === "main" && stopped) return chip(wordChip("failing", true));
  if (id !== "upstream" && id !== "main") {
    if (action?.text === MISSED.text && flow?.unread) return { value: "?", unread: true };
    if (!action && flow?.value === MISSED.text) return chip(MISSED);
    if (action) return chip(action);
    if (stopped) return chip(wordChip("failing", false));
  }
  if (!unread && station?.state === "in-progress") return chip(RUNNING);
  if (unread || !station) return { value: station?.pr ? "1+" : "?", unread: true };
  const word = station.word.trim();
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

function doorCell(
  id: Door,
  home: ServiceHome | undefined,
  unread: boolean,
  action: Chip | undefined,
  running: boolean,
): ForkCell {
  const door = home?.doors.find((entry) => entry.id === id);
  const count = door?.count ?? door?.prs.length ?? 0;
  const partial = unread || doorUnread(id, home);
  if (id === "template" && action) return { chip: action, unread: partial };
  if (id === "template" && running && !partial) return { chip: RUNNING, unread: false };
  if (partial) {
    const exact = !unread && door?.count != null && count > 0;
    return { value: String(exact ? count : figure(count, true)), unread: true };
  }
  if (!count) return { value: "0", quiet: true, unread: false };
  const pr = door?.prs[0];
  const age = id === "release" ? ageInOneUnit(home?.releasePr?.age) : undefined;
  return {
    value: String(count),
    unread: false,
    ...(id === "release"
      ? {
          age,
          title: `${pr ? `Release PR #${pr.number}` : "Release PR"}${age ? ` open ${age}` : ""}`,
        }
      : door?.red
        ? { title: `${door.red} failed` }
        : {}),
  };
}

function issuesCell(fork: string, issues: ForkIssues): ForkCell {
  if (issues.source === "unread") return { value: "?", unread: true, gap: `${fork}'s issues` };
  const retained = issues.source === "retained";
  const text = (figure: IssueFigure) =>
    figure && (figure.n || !retained) ? `${figure.n}${figure.atLeast ? "+" : ""}` : "?";
  const none = !issues.partial && !issues.human?.n && !issues.other?.n;
  if (none)
    return retained
      ? { value: "?", unread: true, gap: `${fork}'s issues this sweep` }
      : { value: "0", quiet: true, unread: false };
  return {
    value: `${text(issues.human)} · ${text(issues.other)}`,
    unread: retained || issues.partial,
    ...(retained
      ? {
          gap: `${fork}'s issues this sweep; shown as read ${issues.at ? dayClock(issues.at) : "before"}`,
        }
      : issues.partial
        ? { gap: `all of ${fork}'s issues` }
        : {}),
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
    );
  const door = (id: Door) =>
    doorCell(
      id,
      home,
      !!fleet.doors.find((figure) => figure.id === id)?.notRead.includes(fork),
      actions.get(`${fork}/${id}`),
      running,
    );
  return {
    upstream: station("upstream"),
    sync: station("sync"),
    integration: station("integration"),
    main: station("main"),
    template: door("template"),
    release: door("release"),
    dependabot: door("dependabot"),
    other: door("other"),
    issues: issuesCell(fork, forkIssues(work)),
  };
}

function Cell({
  column,
  fork,
  fleet,
  cell,
  pulls,
  services,
  above,
}: {
  column: Column;
  fork: string;
  fleet: TodayFleet;
  cell: ForkCell;
  pulls: readonly Pull[] | undefined;
  services: ReadonlySet<string>;
  above: boolean;
}) {
  const { chip, value, quiet, age, unread, title, gap } = cell;
  let words: ReactNode = chip ? (
    <span className="forks-chip" data-tone={chip.tone}>
      {chip.glyph && (
        <span className="forks-glyph" aria-hidden="true">
          {chip.glyph}{" "}
        </span>
      )}
      {chip.text}
    </span>
  ) : (
    <span
      className={
        quiet ? "forks-quiet" : !unread && /[1-9]/.test(value ?? "") ? "forks-count" : undefined
      }
      title={title}
    >
      {value}
      {value === "0" && <span className="visually-hidden"> open</span>}
    </span>
  );
  if (cell.pending)
    words = (
      <span className="forks-pending" title="Opened by a thread, not yet in a sweep">
        {value}
      </span>
    );
  if (column === "release" && age && !chip && !unread && !quiet)
    words = (
      <span className="forks-count" title={title}>
        {value}
        <span className="forks-quiet"> · {age}</span>
      </span>
    );
  if (pulls?.length)
    words = (
      <RowCard
        trigger={words}
        name={`${fork} · ${PULL_WORDS[column as PullColumn]}${cell.pending ? `, ${value} pending, not yet in a sweep` : ""}`}
        groups={[{ label: `${fork} · ${PULL_WORDS[column as PullColumn]}`, lines: pulls }]}
        services={services}
        above={above}
        end={END_COLUMNS.has(column)}
        pullRequests
      />
    );
  if (!unread) return words;
  return (
    <span className="forks-unread">
      {column === "issues" ? (
        <GapMark what={gap ?? `${fork}'s issues`} />
      ) : (
        <GapMark
          what={gap ?? gapNames(column, [fork])}
          selection={gapSelection(fleet, column, [fork])}
        />
      )}
      {words}
    </span>
  );
}

type PullColumn = "sync" | "release" | "dependabot" | "other";
type Pull = CardLine;

const PULL_WORDS: Readonly<Record<PullColumn, string>> = {
  sync: "sync PR",
  release: "release PR",
  dependabot: "Dependabot",
  other: "other PRs",
};
const END_COLUMNS: ReadonlySet<Column> = new Set(["dependabot", "other", "issues"]);

const DOOR_COLUMNS = ["release", "dependabot", "other"] as const;

/** A fork's PRs by column, as its cards list them: each PR, what it is and its age. */
export function forkPulls(
  snapshot: Pick<ViewSnapshot, "briefing" | "services">,
  fork: string,
): Partial<Record<PullColumn, Pull[]>> {
  const members = todayMembers(snapshot.briefing).filter(
    ({ member }) => member.fork === fork && member.primary,
  );
  const sync = members.flatMap(({ line, member }) =>
    member.station === "sync" && member.primary
      ? [
          {
            key: member.id,
            links: [member.primary],
            what: plainTitle(member.steps[0] ?? line.steps[0] ?? line.headline),
            note: ageInOneUnit(member.age),
          },
        ]
      : [],
  );
  const pulls: Partial<Record<PullColumn, Pull[]>> = sync.length ? { sync } : {};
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
  const home = snapshot.services?.find(({ service }) => service === fork)?.home;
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
    const cells =
      pending.length && counted.other.quiet
        ? { ...counted, other: { value: String(pending.length), unread: false, pending: true } }
        : counted;
    const pulls = forkPulls(snapshot, fork);
    if (pending.length) pulls.other = [...(pulls.other ?? []), ...pending];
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
              pulls={column in PULL_WORDS ? pulls[column as PullColumn] : undefined}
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
                  {label}
                  {column === "issues" && <small className="forks-col-sub">human · other</small>}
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
