// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type ServiceCell,
  type ServiceHome,
  type ServiceHomeDoor,
  type ServiceHomeStation,
  type ServiceWork,
  type TodayFleet,
  type TodayLine,
  type TodayMemberStation,
  todayMembers,
  type ViewSnapshot,
} from "@spi-code/contracts";
import { Fragment, type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  navigate,
  openEvidence,
  setOpenSelection,
  useOpenSelection,
} from "../../app/navigation.js";
import { gapNames } from "../../components/evidence/today-gaps.js";
import { Icon } from "../../components/icons/Icon.js";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { plainTitle } from "../../text.js";
import { PendingRequests } from "../../threads/PendingRequests.js";
import { RequestOwner } from "../../threads/RequestOwner.js";
import { dayClock } from "../../time.js";
import { forksWord, gapSelection, STATION_LABELS, templateRunning } from "./fleet.js";
import { figure } from "./Lower.js";
import { GapMark } from "./marks.js";
import { ageInOneUnit, ForkName, MemberPill } from "./parts.js";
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

/** Only this sweep's whole read, with no human-required issue, lets a fork fold. */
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

const AGE_UNIT_SECONDS: Record<string, number> = { d: 86400, h: 3600, m: 60, s: 1 };

/** Core's ages ("40s", "25m", "21h", "4d", "4d 12h") in seconds; anything else is unknown. */
function ageInSeconds(age: string | undefined) {
  if (!age || !/^(?:\d+d(?: \d+h)?|\d+[hms])$/.test(age)) return undefined;
  let seconds = 0;
  for (const [, count, unit] of age.matchAll(/(\d+)([dhms])/g))
    seconds += Number(count) * (AGE_UNIT_SECONDS[unit ?? ""] ?? 0);
  return seconds;
}

/**
 * Which forks the sheet shows and which it folds. Only a fork proven to hold nothing, or nothing
 * but release PRs and issues no person is asked for, folds; one not read, or with no home, stays shown.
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
  const folded: string[] = [];
  const releaseOnly: { fork: string; age: string | undefined }[] = [];
  for (const fork of rest.forks) {
    const home = homes.get(fork);
    const issues = forkIssues(works.get(fork));
    if (issuesHold(issues)) holding.push(fork);
    else if (!home || readings.get(fork)?.unread) unread.push(fork);
    else if (members.has(fork) || holdsWork(home)) holding.push(fork);
    else if (!issuesQuiet(issues)) unread.push(fork);
    else {
      folded.push(fork);
      const release = home.doors.find(({ id }) => id === "release");
      if (home.releasePr || (release?.count ?? 0) > 0)
        releaseOnly.push({ fork, age: home.releasePr?.age });
    }
  }
  return { homes, readings, yours, holding, unread, folded, releaseOnly };
}

function foldHeadline({ folded, releaseOnly }: ReturnType<typeof sortForks>) {
  if (!folded.length || releaseOnly.length !== folded.length) return undefined;
  const ages = releaseOnly.map(({ age }) => ageInSeconds(age));
  const known = ages.every((seconds) => seconds !== undefined);
  const oldest = known ? releaseOnly[ages.indexOf(Math.max(...(ages as number[])))] : undefined;
  return (
    <>
      <span className="forks-fold-name">
        {folded.length} release-only {folded.length === 1 ? "fork" : "forks"}
      </span>
      {oldest && ` · oldest ${ageInOneUnit(oldest.age)} on ${oldest.fork}`}
    </>
  );
}

type Chip = { tone: "ok" | "warn" | "bad" | "work"; glyph?: string; text: string };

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
      if (word === "waiting" || word === "held") Reflect.deleteProperty(chip, "tone");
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
          title: `${pr ? `Release PR #${pr.number}` : "Release PR"}${age ? ` open ${age}` : ""} · opens Releases`,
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
  cell: { chip, value, quiet, age, unread, title, gap },
}: {
  column: Column;
  fork: string;
  fleet: TodayFleet;
  cell: ForkCell;
}) {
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
  if (column === "release" && !unread && !quiet)
    words = (
      <button
        type="button"
        className="forks-go"
        title={title}
        onClick={() => navigate({ kind: "releases" })}
      >
        {value}
        <span className="forks-quiet">
          {age && ` · ${age}`} <span aria-hidden="true">›</span>
        </span>
      </button>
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

function Reading({ line }: { line: TodayLine }) {
  const blocked = line.section === "blocked";
  return (
    <span className="forks-reading" data-state={blocked ? "stopped" : "waiting-on-person"}>
      <span className="visually-hidden">{blocked ? "Blocked: " : "To do: "}</span>
      {plainTitle(line.headline)}
    </span>
  );
}

/** What a fork's opened row lists: its rows on Yours, the dispatches owed it, and its Backlog. */
function openParts(snapshot: Pick<ViewSnapshot, "briefing">, fork: string) {
  return {
    yours: todayMembers(snapshot.briefing).filter(({ member }) => member.fork === fork),
    owed: (snapshot.briefing.lines ?? []).filter((line) => owedBy(line).includes(fork)),
    causes:
      snapshot.briefing.today?.causes?.rows.flatMap((cause) =>
        cause.forks.filter((entry) => entry.fork === fork).map((entry) => ({ cause, entry })),
      ) ?? [],
  };
}

/** A pull request routed to its fork's row, focused the next time Forks shows that row open. */
let pendingPull: { fork: string; url: string } | null = null;

export function focusForkPull(fork: string, url: string) {
  pendingPull = { fork, url };
}

/** The links a fork's opened row draws as pills. */
export function openForkLinks(snapshot: Pick<ViewSnapshot, "briefing">, fork: string) {
  const { yours, causes } = openParts(snapshot, fork);
  return [
    ...yours.flatMap(({ member }) => (member.primary ? [member.primary.url] : [])),
    ...causes.flatMap(({ cause, entry }) =>
      cause.kind === "release" ? entry.objects.map(({ url }) => url) : [],
    ),
  ];
}

function OpenFork({
  snapshot,
  fork,
  unread,
}: {
  snapshot: ViewSnapshot;
  fork: string;
  unread: boolean;
}) {
  const { yours, owed, causes } = openParts(snapshot, fork);
  return (
    <>
      {!yours.length && !owed.length && !unread && <p>Nothing to do.</p>}
      {unread && (
        <p className="today-not-read">
          Not read on {fork}.{" "}
          <button type="button" onClick={() => openEvidence(null)}>
            Evidence ›
          </button>
        </p>
      )}
      {(yours.length > 0 || owed.length > 0) && (
        <ul className="forks-work" aria-label="Yours">
          {yours.map(({ line, member }) => (
            <li key={member.id} data-member={member.id}>
              <Reading line={line} />
              {member.primary && (
                <>
                  <MemberPill member={member} link={member.primary} />
                  <RequestOwner url={member.primary.url} compact />
                </>
              )}
              {member.age && <span>{ageInOneUnit(member.age)}</span>}
            </li>
          ))}
          {owed.map((line) => (
            <li key={line.id} data-line={line.id}>
              <Reading line={line} />
            </li>
          ))}
        </ul>
      )}
      <PendingRequests sweep={snapshot} scope={fork} />
      {causes.length > 0 && (
        <div className="forks-can-wait">
          <strong>Backlog</strong>
          <ul className="forks-work">
            {causes.map(({ cause, entry }) => (
              <li key={cause.id}>
                <span>{plainTitle(cause.headline)}</span>
                {entry.count > 1 && <span>{entry.count}</span>}
                {cause.kind === "release"
                  ? entry.objects.map((object) => (
                      <Fragment key={object.id}>
                        <LinkPill link={{ label: object.label, url: object.url, kind: "pr" }} />
                        <RequestOwner url={object.url} compact />
                        {object.age && <span>open {ageInOneUnit(object.age)}</span>}
                      </Fragment>
                    ))
                  : (cause.kind === "dependabot" || cause.kind === "other") &&
                    entry.objects.map(({ id, url }) => <RequestOwner key={id} url={url} compact />)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

const HOLD_WORDS = {
  template: ["template sync PR", "template sync PRs"],
  release: ["release PR", "release PRs"],
  other: ["other PR", "other PRs"],
  dependabot: ["Dependabot PR", "Dependabot PRs"],
} as const;

function foldWords(
  rest: TodayFleet["forks"]["rest"],
  forks: readonly string[],
  doorOf: (fork: string, id: ServiceHomeDoor["id"]) => ServiceHomeDoor | undefined,
) {
  const known = new Set(forks);
  const holds = rest.doors.flatMap(({ id, count, forks: holding }) => {
    const total =
      known.size === rest.forks.length
        ? count
        : holding.reduce((sum, fork) => {
            if (!known.has(fork)) return sum;
            const door = doorOf(fork, id);
            return sum + (door?.count ?? door?.prs.length ?? 0);
          }, 0);
    return total ? [{ id, word: `${total} ${HOLD_WORDS[id][total === 1 ? 0 : 1]}` }] : [];
  });
  return holds.length
    ? holds.map(({ id, word }, index) => (
        <Fragment key={id}>
          {index > 0 && " · "}
          <span data-hold={id}>{word}</span>
        </Fragment>
      ))
    : "no open PRs";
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
  const [unfolded, setUnfolded] = useState(false);
  const selection = useOpenSelection();
  const section = useRef<HTMLElement>(null);
  const open = selection?.kind === "fork" ? selection.id : undefined;
  useEffect(() => {
    const target = pendingPull;
    const rows = section.current?.querySelectorAll<HTMLElement>(
      "tr[data-fork], tr[data-open-fork]",
    );
    if (!target || target.fork !== open || !rows) return;
    const row = [...rows].find(({ dataset }) => dataset.fork === target.fork);
    if (!row) return;
    pendingPull = null;
    const body = [...rows].find(({ dataset }) => dataset.openFork === target.fork);
    const pull = [...(body?.querySelectorAll<HTMLElement>("[href]") ?? [])].find(
      (link) => link.getAttribute("href") === target.url,
    );
    const control = pull ?? row.querySelector<HTMLElement>(".forks-toggle");
    control?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    control?.focus({ preventScroll: true });
  });
  if (!fleet) return <p className="today-not-read">The forks were not read.</p>;

  const sorted = sortForks(snapshot, fleet);
  const { homes, readings, yours, holding, unread: unreadForks, folded } = sorted;
  const { rest } = fleet.forks;
  const services = new Set([...yours, ...rest.forks]);
  const showFolded = unfolded || (open !== undefined && folded.includes(open));
  const headline = foldHeadline(sorted);
  const props = (column: Column) => ({
    "data-column": column,
    "data-dim": station !== undefined && station !== column ? "" : undefined,
  });
  const row = (fork: string) => {
    const reading = readings.get(fork);
    if (!reading) return null;
    const { unread } = reading;
    const cells = forkCells(snapshot, fleet, fork);
    const marked = Object.values(cells).some((cell) => cell.unread);
    const expanded = fork === open;
    const detailId = `${id}-${fork}`;
    return (
      <Fragment key={fork}>
        <tr data-fork={fork} data-open={expanded || undefined}>
          <td className="forks-toggle-cell">
            <button
              type="button"
              className="forks-toggle"
              aria-label={`Expand ${fork} details`}
              aria-expanded={expanded}
              aria-controls={expanded ? detailId : undefined}
              onClick={() => setOpenSelection(expanded ? null : { kind: "fork", id: fork })}
            >
              <Icon name={expanded ? "chevD" : "chevR"} size={13} />
            </button>
          </td>
          <th className="forks-name-cell" scope="row">
            <span className="forks-name">
              <ForkName fork={fork} services={services} />
              {unread && !marked && <GapMark what={`${fork}'s rows`} />}
            </span>
          </th>
          {(Object.keys(COLUMNS) as Column[]).map((column) => (
            <td key={column} {...props(column)}>
              <Cell column={column} fork={fork} fleet={fleet} cell={cells[column]} />
            </td>
          ))}
        </tr>
        {expanded && (
          <tr className="forks-open" data-open-fork={fork}>
            <td colSpan={11} id={detailId}>
              <div className="forks-open-body">
                <OpenFork snapshot={snapshot} fork={fork} unread={unread} />
              </div>
            </td>
          </tr>
        )}
      </Fragment>
    );
  };
  return (
    <section data-section="forks" aria-labelledby={id} ref={section}>
      <h2 className="forks-head" id={id}>
        {forksWord(services.size)}
        <span className="forks-total">{pullsTotal(snapshot, fleet)} open pull requests</span>
      </h2>
      <div className="forks-scroll">
        <table>
          <thead>
            <tr>
              <th className="forks-toggle-cell" scope="col" aria-label="Fork details" />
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
          {showFolded && <tbody data-fork-group="quiet">{folded.map(row)}</tbody>}
          {folded.length > 0 && (
            <tbody>
              <tr>
                <td colSpan={11}>
                  <button
                    type="button"
                    className="forks-fold"
                    aria-expanded={showFolded}
                    title={folded.join(", ")}
                    onClick={() => {
                      if (showFolded && open && folded.includes(open)) setOpenSelection(null);
                      setUnfolded(!showFolded);
                    }}
                  >
                    <Icon name={showFolded ? "chevD" : "chevR"} size={13} />
                    {headline ?? (
                      <>
                        {forksWord(folded.length)} with nothing to do ·{" "}
                        {foldWords(rest, folded, (fork, id) =>
                          homes.get(fork)?.doors.find((door) => door.id === id),
                        )}
                      </>
                    )}
                  </button>
                </td>
              </tr>
            </tbody>
          )}
        </table>
      </div>
    </section>
  );
}
