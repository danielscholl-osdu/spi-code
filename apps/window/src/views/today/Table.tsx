// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  Briefing,
  CanWaitCauses,
  FocusItem,
  Link,
  TodayDeadline,
  TodayLine,
  TodayMember,
  ViewSnapshot,
} from "@spi-code/contracts";
import { todayCounts } from "@spi-code/contracts";
import { type ReactNode, useEffect, useRef } from "react";
import {
  type EvidenceSelection,
  isDoorFilter,
  navigate,
  setOpenSelection,
  type TodayFilter,
  useOpenSelection,
} from "../../app/navigation.js";
import { linkPillText } from "../../components/kit/LinkPill.js";
import {
  type BodyPlace,
  restatesHeadline,
  todayContent,
} from "../../components/opened-body/content.js";
import { askTarget } from "../../components/opened-body/OpenedBody.js";
import { plainTitle } from "../../text.js";
import { useAskAbout } from "../../threads/AskAboutThis.js";
import { usePendingRequests } from "../../threads/PendingRequests.js";
import { RequestOwner } from "../../threads/RequestOwner.js";
import { onRepository, type PendingRequest } from "../../threads/request-ownership.js";
import { PROGRAM } from "../../threads/scopes.js";
import { clockTime, timedText } from "../../time.js";
import { CanWait, holdsCauses, type OwnRepository } from "./CanWait.js";
import { type CardLine, RowCard } from "./Card.js";
import { YoursCalm } from "./calm.js";
import { FIGURE_ICONS, filterLines, forksWord } from "./fleet.js";
import { isNew } from "./fresh.js";
import { ActivityWindow, activityRows, automationRows } from "./Lower.js";
import {
  Age,
  Ago,
  ageInOneUnit,
  Due,
  ForkName,
  focusRow,
  GateStatus,
  gateNeedsRead,
  MemberPill,
  NewDot,
  PlaceLink,
  Row as RowBox,
  rowWhere,
  Section,
  Status,
} from "./parts.js";
import "./table.css";

const SECTIONS = [
  { id: "blocked", label: "Blocked" },
  { id: "waiting", label: "To do" },
] as const;

export { ageInOneUnit };

const TODAY: BodyPlace = { label: "Today", destination: { kind: "today" } };

const distinct = (gaps: readonly string[]) => [...new Set(gaps)];

type Row = {
  key: string;
  selection: EvidenceSelection;
  fork: string;
  where: string;
  headline?: { text: string; pointer: string };
  pill?: Link | undefined;
  age?: string | undefined;
  deadline?: TodayDeadline | undefined;
  gaps: string[];
  sub: boolean;
  pointer: string;
  line: TodayLine;
  member?: TodayMember;
};

/**
 * A line's one row, or under a filter one row per member. A filtered line keeps the pointers of the
 * line and members it was cut from.
 */
function rowsOf(line: TodayLine, index: number, whole: TodayLine = line, flat = false): Row[] {
  const pointer = `/briefing/lines/${index}`;
  const [one, ...others] = line.members;
  const single = one && others.length === 0 && !line.rollout ? one : undefined;
  const lineGaps = distinct(line.members.flatMap((m) => m.evidence.notRead));
  const kept = distinct(line.members.map((m) => m.fork));
  const head: Row = {
    key: line.id,
    selection: single ? { kind: "item", id: single.id } : { kind: "line", id: line.id },
    fork:
      line.members.length === whole.members.length
        ? line.subject
        : kept.length === 1
          ? (kept[0] ?? line.subject)
          : forksWord(kept.length),
    where:
      line.members.length === whole.members.length
        ? rowWhere(line)
        : kept.length === 1
          ? (kept[0] ?? line.subject)
          : forksWord(kept.length),
    headline: { text: plainTitle(line.headline), pointer: `${pointer}/headline` },
    pill: single?.primary,
    age: ageInOneUnit(line.age),
    deadline: line.deadline,
    gaps: lineGaps,
    sub: false,
    pointer,
    line,
    ...(single ? { member: single } : {}),
  };
  if (single || !flat) return [head];
  return [
    ...line.members
      .filter(({ fork }) => fork !== "fleet")
      .map((member) => ({
        key: `${line.id}/${member.id}`,
        selection: { kind: "item", id: member.id } as const,
        fork: member.fork,
        where: member.fork,
        pill: member.primary,
        age: ageInOneUnit(member.age),
        gaps: distinct(member.evidence.notRead),
        sub: true,
        pointer: `${pointer}/members/${whole.members.indexOf(member)}`,
        line,
        member,
      })),
  ];
}

const isRow = (row: Row, open: { kind: string; id: string } | null) =>
  !!open && row.selection.kind === open.kind && row.selection.id === open.id;

const STAGE = {
  merged: "merged",
  "to-review": "to review",
  checking: "checking",
  "to-dispatch": "to dispatch",
  "not-started": "not started",
  "not-read": "not read",
} as const;

type Tally = NonNullable<NonNullable<TodayLine["rollout"]>["tally"]>;

function iconOf(line: TodayLine, member: TodayMember | undefined) {
  const held = member ?? line.members[0];
  if (line.icon) return line.icon;
  if (line.what === "Main") return "branch" as const;
  if (held?.station) return FIGURE_ICONS[held.station];
  if (held?.home === "security") return "shield" as const;
  if (held?.home === "environment") return "server" as const;
  if (held?.home === "engineering") return "layers" as const;
  if (held?.home === "upstream") return "upstream" as const;
  return "pr" as const;
}

function pairsOf(line: TodayLine) {
  if (line.status)
    return line.status.map((pair) => {
      const next =
        pair.n === 0 && pair.word === "not read"
          ? { ...pair, n: "?" }
          : pair.atLeast
            ? { ...pair, n: `${pair.n}+` }
            : pair;
      if (line.rollout && (pair.word === "waiting" || pair.word === "held") && line.steps[0]) {
        return { ...next, title: line.steps[0], label: line.steps[0] };
      }
      return next;
    });
  return [
    {
      n: todayCounts({ lines: [line] })[line.section],
      word: line.section === "blocked" ? "blocked" : "to do",
    },
  ];
}

/** One segment per fork, by stage. */
function RolloutBar({ tally }: { tally: Tally }) {
  const forks = tally.reduce((n, { forks }) => n + forks.length, 0);
  return (
    <span
      className="today-rollout-bar"
      role="img"
      aria-label={`Rollout across ${forksWord(forks)}: ${tally.map(({ state, forks }) => `${forks.length} ${STAGE[state]}`).join(", ")}`}
    >
      {tally.flatMap(({ state, forks }) =>
        forks.map((fork) => (
          <span key={fork} className="today-rollout-seg" data-state={state} data-fork={fork} />
        )),
      )}
    </span>
  );
}

/**
 * The row that marks an item on Today: its own row, or its group's row when it is one of several
 * members of one line; null when it is on no row or on rows of different lines.
 */
export function todayRowOf(lines: readonly TodayLine[], item: string): EvidenceSelection | null {
  const rows = lines.flatMap((line, index) => rowsOf(line, index));
  const holders = rows.filter(
    (row) =>
      row.member?.id === item ||
      row.member?.ids.includes(item) ||
      row.line.id === item ||
      (row.line.rollout && item === "rollout") ||
      (!row.member && row.line.members.some(({ id, ids }) => id === item || ids.includes(item))),
  );
  const [first] = holders;
  if (!first) return null;
  if (holders.some((row) => row.line !== first.line)) return null;
  return first.selection;
}

/** Goes to Today with an item's row marked, or with nothing marked when it has no row. */
export function openTodayRow(lines: readonly TodayLine[] | undefined, item: string) {
  navigate({ kind: "today" });
  setOpenSelection(todayRowOf(lines ?? [], item));
}

/** Goes to Today with a line's own row marked: its one member's row or its group's; nothing when it has gone. */
export function openTodayLine(lines: readonly TodayLine[] | undefined, id: string) {
  const index = lines?.findIndex((line) => line.id === id) ?? -1;
  const line = lines?.[index];
  navigate({ kind: "today" });
  setOpenSelection(line ? (rowsOf(line, index)[0]?.selection ?? null) : null);
}

/** The one sentence a row's card leads with: core's next step for it or, shared, for all its members. */
function stepOf(line: TodayLine, member: TodayMember | undefined): string | undefined {
  if (member) return member.steps[0] ?? line.steps[0];
  if (line.steps[0]) return line.steps[0];
  const steps = new Set(line.members.map(({ steps }) => steps[0]));
  const [only] = steps;
  return steps.size === 1 ? only : undefined;
}

/** The origins of the focus and rest items a member stands for. */
function memberOrigin(items: readonly FocusItem[], member: TodayMember) {
  const ids = new Set([member.id, ...member.ids]);
  const origins = new Set(
    items.flatMap(({ id, origin }) => (ids.has(id) && origin ? [origin] : [])),
  );
  return origins.size ? [...origins].sort().join(" ") : undefined;
}

/** A group's forks on its card: each member's link and age, then the forks a rollout owes with no PR. */
function forkLines(line: TodayLine, pointer: string, items: readonly FocusItem[]): CardLine[] {
  const members = line.members.filter(({ fork }) => fork !== "fleet");
  const held = new Set(members.map(({ fork }) => fork));
  return [
    ...members.map((member) => ({
      key: member.id,
      fork: member.fork,
      links: member.primary ? [member.primary] : [],
      what: member.brings,
      note: <Age age={member.age} since={member.since} />,
      data: {
        "data-pointer": `${pointer}/members/${line.members.indexOf(member)}`,
        "data-item-id": member.id,
        "data-station": member.station,
        "data-origin": memberOrigin(items, member),
      },
    })),
    ...(line.rollout?.withoutPr ?? [])
      .filter((fork) => !held.has(fork))
      .map((fork) => ({ key: `owed:${fork}`, fork, links: [], what: "No open template sync PR" })),
  ];
}

/** One row's forks on its card, when its one member covers several, as one alert does. */
function spreadLines(line: TodayLine, member: TodayMember): CardLine[] {
  const forks = [...new Set(line.forks ?? [])].filter((fork) => fork !== "fleet");
  if (forks.length < 2) return [];
  return forks.map((fork) => ({
    key: fork,
    fork,
    links: member.primary?.url.includes(`-${fork}/`) ? [member.primary] : [],
  }));
}

const singular = (what: string) => what.replace(/(PR|Issue|Alert)s$/, "$1");

function LineRow({
  row,
  origin,
  marked,
  services,
  newFrom,
  waits,
  own,
  items,
  flat,
}: {
  row: Row;
  origin: string | undefined;
  marked: boolean;
  services: ReadonlySet<string>;
  newFrom: string | undefined;
  waits?: { url: string; text: string } | undefined;
  own: boolean;
  items: readonly FocusItem[];
  flat: boolean;
}) {
  const { line, member } = row;
  const group = !member;
  const tone = line.section === "blocked" ? ("bad" as const) : ("warn" as const);
  const fresh = (member ? [member] : line.members).some(({ since }) => isNew(since, newFrom));
  const where = row.where;
  const tally = row.sub ? undefined : line.rollout?.tally;
  const port = member?.ids.some((id) => id.startsWith("port:"));
  const paired =
    waits &&
    (member ? [member] : line.members).some(
      ({ subject, primary }) => subject === waits.url || primary?.url === waits.url,
    );
  const gate = own && !row.sub && line.members.length === 1 ? line.members[0]?.gate : undefined;
  const gateGap = gate && gateNeedsRead(gate) && !row.gaps.length ? "the PR gate" : undefined;
  const content = todayContent({ line, ...(member ? { member } : {}), items, place: TODAY });
  if (!member) delete content.primary;
  const several = group || new Set(line.forks?.filter((fork) => fork !== "fleet")).size > 1;
  const ask = useAskAbout(askTarget(several ? { ...content, scope: PROGRAM } : content));
  const step = stepOf(line, member);
  const spread = member && !row.sub ? spreadLines(line, member) : [];
  // A Maintenance row with no step of its own already says its age and that nothing is running.
  const restated =
    line.members.some(({ id }) => id === "stack:maintenance") && line.detail !== line.steps[0];
  const cause =
    member && !restated && content.cause && !restatesHeadline(content.cause, content.title)
      ? content.cause
      : undefined;
  // An alert's card leads with what to do; how many vulnerabilities it holds is its foot.
  const alert = (member ?? line.members[0])?.home === "security";
  const foot = alert && content.cause ? plainTitle(content.cause) : undefined;
  const lead = alert
    ? step && <span>{plainTitle(step)}</span>
    : (cause || step) && (
        <>
          {cause && <span>{plainTitle(cause)}</span>}
          {cause && step && " "}
          {step && <span>{plainTitle(step)}</span>}
        </>
      );
  const what = row.sub
    ? singular(plainTitle(line.what ?? line.headline))
    : plainTitle(line.what ?? line.headline);
  const brings = member?.brings && <span key="brings">{member.brings}</span>;
  const detail: ReactNode[] = row.sub
    ? [brings].filter(Boolean)
    : [
        (line.detail ?? line.proved) && <span key="detail">{line.detail ?? line.proved}</span>,
        brings,
        port && <span key="port">counted on Upstream</span>,
        paired && <span key="waits">{waits.text}</span>,
      ].filter(Boolean);
  const pairs = pairsOf(line);
  return (
    <RowBox
      data={{
        "data-pointer": row.pointer,
        "data-line-id": line.id,
        "data-item-id": member?.id,
        "data-member-ids": group ? line.members.map(({ id }) => id).join(" ") : undefined,
        "data-station": member?.station,
        "data-origin": origin,
        "data-open": marked ? "" : undefined,
      }}
      icon={iconOf(line, member)}
      tone={tone}
      fresh={fresh && <NewDot words={`New since ${clockTime(newFrom ?? "", { hint: false })}`} />}
      strong={!group}
      where={
        group ? (
          <RowCard
            pill
            trigger={where}
            name={`${plainTitle(line.what ?? line.headline)}: ${where}`}
            tone={tone}
            lead={lead}
            groups={[{ lines: forkLines(line, row.pointer, items) }]}
            foot={foot}
            ask={ask}
            services={services}
            pullRequests
          />
        ) : spread.length > 0 ? (
          <RowCard
            pill
            trigger={where}
            name={`${plainTitle(line.what ?? line.headline)}: ${where}`}
            tone={tone}
            lead={step && plainTitle(step)}
            groups={[{ lines: spread }]}
            foot={foot}
            ask={ask}
            services={services}
          />
        ) : (
          <ForkName fork={where} services={services} />
        )
      }
      what={
        !group && (lead || ask) && !flat ? (
          <RowCard
            trigger={
              <span data-pointer={row.headline?.pointer} title={row.headline?.text}>
                {what}
              </span>
            }
            name={`${row.fork}: ${what}`}
            lead={lead}
            groups={[]}
            foot={foot}
            ask={ask}
            services={services}
          />
        ) : (
          <span data-pointer={row.headline?.pointer} title={row.headline?.text}>
            {what}
          </span>
        )
      }
      detail={
        (tally || detail.length > 0) && (
          <>
            {tally && <RolloutBar tally={tally} />}
            {detail.map((part, at) => [at > 0 && " · ", part])}
          </>
        )
      }
      status={
        gate ? (
          <GateStatus gate={gate} />
        ) : (
          <Status pairs={row.sub ? pairs.slice(0, 1).map((pair) => ({ ...pair, n: 1 })) : pairs} />
        )
      }
      open={
        row.pill ? (
          <>
            <MemberPill
              member={member}
              link={row.pill}
              title={`${linkPillText(row.pill)}\n${row.pill.url}`}
            />
            <RequestOwner url={row.pill.url} compact />
          </>
        ) : (
          group &&
          line.rollout && (
            <PlaceLink label="Template" onOpen={() => navigate({ kind: "engineering-system" })} />
          )
        )
      }
      gap={
        row.gaps.length || gateGap
          ? { what: row.gaps.join("; ") || (gateGap ?? ""), selection: row.selection }
          : undefined
      }
      when={
        row.deadline ? (
          <Due
            at={row.deadline.at}
            tone={tone}
            reason={plainTitle(timedText(row.deadline.reason, { hint: false }))}
            age={row.age}
            since={member?.since ?? oldestSince(line)}
          />
        ) : (
          <Ago age={row.age} since={member?.since ?? oldestSince(line)} />
        )
      }
    />
  );
}

const oldestSince = (line: TodayLine) =>
  line.members.reduce<string | undefined>(
    (oldest, held) =>
      held.since && (!oldest || Date.parse(held.since) < Date.parse(oldest)) ? held.since : oldest,
    undefined,
  );

const NO_CAUSES: CanWaitCauses = {
  rows: [],
  notRead: { release: [], dependabot: [], other: [], issue: [], alert: [] },
};

/** A program repository's tab draws its own rows, homed there by core. */
export type ProgramHome = "engineering" | "environment";
const HOME_REPOSITORY: Readonly<Record<ProgramHome, string>> = {
  engineering: "osdu-spi",
  environment: "osdu-spi-stack",
};

/** Pending requests, or on a program repository's tab only those on that repository. */
export function usePending(
  snapshot: ViewSnapshot | null | undefined,
  home: ProgramHome | undefined,
) {
  const shown = usePendingRequests(snapshot);
  if (!home) return shown;
  return shown.filter(
    ({ request }) =>
      request.repository.split("/")[1] === HOME_REPOSITORY[home] &&
      onRepository(request.repository, request),
  );
}

/**
 * The lines a program repository's tab holds: members core homes there, apart from the rollout,
 * which the Template tab draws as its own stages.
 */
export function homeLines(lines: readonly TodayLine[], home: ProgramHome): TodayLine[] {
  return lines.flatMap((line) => {
    if (line.rollout) return [];
    const members = line.members.filter((member) => member.home === home);
    return members.length ? [{ ...line, members }] : [];
  });
}

/** Requests threads opened that no sweep holds yet, not members of any line. */
export function PendingRows({ shown, head }: { shown: readonly PendingRequest[]; head: boolean }) {
  if (!shown.length) return null;
  return (
    <Section id="pending" head={head}>
      {shown.map(({ thread, request }) => {
        const github = request.forge === "github";
        return (
          <RowBox
            key={request.url}
            data={{ "data-state": "pending", "data-request": request.url }}
            icon="messageCircle"
            where={<span className="today-fork-name">{thread.thread.scope}</span>}
            strong
            what={
              <span title={request.url}>
                {github ? "Pull request #" : "Merge request !"}
                {request.requestNumber}
              </span>
            }
            detail={thread.thread.title ?? "Untitled thread"}
            status={<Status pairs={[{ n: 1, word: "pending" }]} />}
            open={
              <PlaceLink
                label="Thread"
                onOpen={() => navigate({ kind: "thread", id: thread.id })}
              />
            }
          />
        );
      })}
    </Section>
  );
}

const NONE_UNREAD: CanWaitCauses["notRead"] = {
  release: [],
  dependabot: [],
  other: [],
  issue: [],
  alert: [],
};

/**
 * The Backlog causes Yours draws: the forks' rows, or under a PR cell pressed only that kind's;
 * none under a station filter, nor beside a briefing with no lines. A program repository's tab
 * draws only that repository's rows.
 */
export function drawnCauses(
  briefing: Pick<Briefing, "lines" | "today">,
  station?: TodayFilter,
  home?: ProgramHome,
): CanWaitCauses | undefined {
  const door = isDoorFilter(station) ? station : undefined;
  const causes = briefing.lines && (!station || door) ? briefing.today?.causes : undefined;
  if (!causes) return undefined;
  if (home) return { rows: causes.rows.filter((row) => row.home === home), notRead: NONE_UNREAD };
  const rows = causes.rows.filter((row) => !row.repository && (!door || row.kind === door));
  return {
    rows,
    notRead: door ? { ...NONE_UNREAD, [door]: causes.notRead[door] } : causes.notRead,
  };
}

/**
 * Yours: Blocked and To do as core's situation lines, a group's forks in a card on its pill, then
 * pending requests, Automation, Backlog by cause and Activity. A station keeps only its members, one
 * row each, and hides every other section; a PR cell pressed keeps only its Backlog, one row per
 * PR. A program repository's `home` keeps Blocked, To do, pending and Backlog, each holding only
 * what core homes there.
 */
export function TodayTable({
  snapshot,
  station,
  calm,
  home,
  heading,
  notes,
  own,
  more,
  backlog,
}: {
  snapshot: ViewSnapshot;
  station?: TodayFilter | undefined;
  /** What an empty Yours says; null says nothing, and leaving it out says what the read allows. */
  calm?: string | null;
  home?: ProgramHome | undefined;
  /** A program repository's table has this section heading when it has rows. */
  heading?: string | undefined;
  /** What To do could not read, under its rows. */
  notes?: ReactNode;
  /** Every row is this repository's own: no Where column and no link to the tab it sits on. */
  own?: OwnRepository | undefined;
  /** Rows core's lines leave out, drawn after the lines in their section. */
  more?: readonly TodayLine[] | undefined;
  /** Backlog rows core's causes leave out, drawn after them. */
  backlog?: ReactNode;
}) {
  const { briefing } = snapshot;
  const lines = briefing.lines;
  const pending = usePending(snapshot, home);
  const open = useOpenSelection();
  const table = useRef<HTMLDivElement>(null);
  const shown = [
    ...(home ? homeLines(lines ?? [], home) : filterLines(lines ?? [], station)),
    ...(more ?? []),
  ];
  const flat = !!station && !isDoorFilter(station);
  const rows = shown.flatMap((line) => {
    const index = lines?.findIndex(({ id }) => id === line.id) ?? -1;
    return rowsOf(line, index, lines?.[index], flat);
  });
  const isMarked = (row: Row) =>
    isRow(row, open) ||
    (!row.member &&
      open?.kind === "item" &&
      row.line.members.some(({ id, ids }) => id === open.id || ids.includes(open.id)));
  const openRow = rows.find(isMarked);
  const anyOpen = !!open;

  useEffect(() => {
    if (!anyOpen) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Element | null;
      const today = table.current?.closest(".today");
      if (
        !target ||
        !today?.contains(target) ||
        !table.current?.querySelector("[data-open]") ||
        target.closest("[data-open]")
      )
        return;
      setOpenSelection(null);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [anyOpen]);

  const openKey = openRow?.key;
  useEffect(() => {
    if (openKey) {
      const row = table.current?.querySelector(`.yours-row[data-open]`);
      focusRow(row);
    }
  }, [openKey]);

  const causes = drawnCauses(briefing, station, home);
  const services = new Set(snapshot.stations.map(({ service }) => service));
  const history = briefing.today?.history;
  const automation =
    station || home ? { rows: [], live: false } : automationRows(snapshot, services);
  const ran = station || home ? [] : activityRows(snapshot);
  const items: FocusItem[] = [...briefing.focus, ...briefing.rest];
  const originOf = (row: Row) => {
    if (!row.member && row.line.rollout) return items.find(({ id }) => id === "rollout")?.origin;
    return row.member && memberOrigin(items, row.member);
  };
  const drawn = [
    ...SECTIONS.map(({ id }) => ({
      id,
      held: shown.some(({ section }) => section === id) || (id === "waiting" && !!notes),
    })),
    { id: "pending", held: !station && pending.length > 0 },
    { id: "moving", held: automation.rows.length > 0 },
    { id: "can-wait", held: (!!causes && holdsCauses(causes)) || !!backlog },
    { id: "history", held: ran.length > 0 },
  ];
  const first = drawn.find(({ held }) => held)?.id;
  if (heading && !first && calm == null) return null;
  const rendered = (
    <div ref={table} className={own ? "today-table today-table--own" : "today-table"}>
      {lines && shown.length === 0 && !isDoorFilter(station) && <YoursCalm calm={calm} />}
      {SECTIONS.map(({ id, label }) => {
        const held = shown.filter((line) => line.section === id);
        const note = id === "waiting" && notes;
        if (held.length === 0 && !note) return null;
        return (
          <Section key={id} id={id} label={label} head={first === id}>
            {held.map((line) => (
              <div className="yours-line" key={line.id} data-line={line.id}>
                {rows
                  .filter((row) => row.line === line)
                  .map((row) => (
                    <LineRow
                      key={row.key}
                      row={row}
                      origin={originOf(row)}
                      marked={row === openRow}
                      services={services}
                      newFrom={briefing.today?.newFrom}
                      waits={own?.waits}
                      own={home !== undefined}
                      items={items}
                      flat={flat}
                    />
                  ))}
              </div>
            ))}
            {note}
          </Section>
        );
      })}
      {!station && <PendingRows shown={pending} head={first === "pending"} />}
      {automation.rows.length > 0 && (
        <Section id="moving" label="Automation" head={first === "moving"} live={automation.live}>
          {automation.rows}
        </Section>
      )}
      {(causes || backlog) && (
        <CanWait
          causes={causes ?? NO_CAUSES}
          snapshot={snapshot}
          services={services}
          head={first === "can-wait"}
          own={own}
          more={backlog}
          flat={isDoorFilter(station)}
        />
      )}
      {history && ran.length > 0 && (
        <Section
          id="history"
          label="Activity"
          aside={<ActivityWindow history={history} readAt={snapshot.sweptAt} />}
          head={first === "history"}
        >
          {ran}
        </Section>
      )}
    </div>
  );
  return heading ? (
    <section className="today-table-own" aria-label={heading}>
      <h2>{heading}</h2>
      {rendered}
    </section>
  ) : (
    rendered
  );
}
