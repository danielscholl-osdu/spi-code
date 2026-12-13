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
import { type MouseEvent, type ReactNode, useCallback, useEffect, useRef } from "react";
import {
  type EvidenceSelection,
  navigate,
  openEvidence,
  routeHash,
  setOpenSelection,
  type TodayFilter,
  useOpenSelection,
} from "../../app/navigation.js";
import { Icon } from "../../components/icons/Icon.js";
import { linkPillText } from "../../components/kit/LinkPill.js";
import {
  type BodyPlace,
  restatesHeadline,
  todayContent,
} from "../../components/opened-body/content.js";
import { OpenedBody } from "../../components/opened-body/OpenedBody.js";
import { plainTitle } from "../../text.js";
import { usePendingRequests } from "../../threads/PendingRequests.js";
import { RequestOwner } from "../../threads/RequestOwner.js";
import { onRepository, type PendingRequest } from "../../threads/request-ownership.js";
import { clockTime, timedText } from "../../time.js";
import { CanWait, holdsCauses, type OwnRepository } from "./CanWait.js";
import { YoursCalm } from "./calm.js";
import { FIGURE_ICONS, filterLines, forksWord } from "./fleet.js";
import { isNew } from "./fresh.js";
import { ActivityWindow, activityRows, automationRows } from "./Lower.js";
import {
  Ago,
  ageInOneUnit,
  Due,
  ForkName,
  GateStatus,
  gateNeedsRead,
  MemberPill,
  Names,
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

/** A filtered line keeps the pointers of the line and members it was cut from. */
function rowsOf(line: TodayLine, index: number, whole: TodayLine = line): Row[] {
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
  if (single) return [head];
  return [
    head,
    ...line.members
      .filter(({ fork }) => fork !== "fleet")
      .map((member) => ({
        key: `${line.id}/${member.id}`,
        selection: { kind: "item", id: member.id } as const,
        fork: member.fork,
        where: member.fork,
        pill: member.primary,
        age: ageInOneUnit(member.age),
        gaps: distinct(member.evidence.notRead).filter((gap) => !lineGaps.includes(gap)),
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

/** A group's forks, or a rollout's forks still owed something. */
function groupForks(line: TodayLine): string[] {
  const dispatch = line.rollout?.tally?.find(({ state }) => state === "to-dispatch")?.forks;
  if (dispatch?.length) return [...dispatch];
  return distinct(line.members.map(({ fork }) => fork)).filter((fork) => fork !== "fleet");
}

/**
 * The row an item opens on Today: its member's own row, or its group's row when it is part of
 * several members of one line; null when it is on no row or on rows of different lines.
 */
export function todayRowOf(lines: readonly TodayLine[], item: string): EvidenceSelection | null {
  const rows = lines.flatMap((line, index) => rowsOf(line, index));
  const holders = rows.filter(
    (row) =>
      row.member?.id === item ||
      row.member?.ids.includes(item) ||
      (!row.sub && (row.line.id === item || (row.line.rollout && item === "rollout"))),
  );
  const [first] = holders;
  if (!first) return null;
  if (holders.some((row) => row.line !== first.line)) return null;
  const own = holders.find((row) => row.member?.id === item);
  if (own) return own.selection;
  if (holders.length === 1) return first.selection;
  return rows.find((row) => row.line === first.line && !row.sub)?.selection ?? null;
}

/** Goes to Today with an item's row open in place, or with nothing open when it has no row. */
export function openTodayRow(lines: readonly TodayLine[] | undefined, item: string) {
  navigate({ kind: "today" });
  setOpenSelection(todayRowOf(lines ?? [], item));
}

/** Goes to Today with a line's own row open: its one member's row or its group's; nothing when it has gone. */
export function openTodayLine(lines: readonly TodayLine[] | undefined, id: string) {
  const index = lines?.findIndex((line) => line.id === id) ?? -1;
  const line = lines?.[index];
  navigate({ kind: "today" });
  setOpenSelection(line ? (rowsOf(line, index)[0]?.selection ?? null) : null);
}

function LineRow({
  row,
  origin,
  open,
  expanded,
  services,
  newFrom,
  waits,
  own,
  onToggle,
}: {
  row: Row;
  origin: string | undefined;
  open: boolean;
  expanded: boolean;
  services: ReadonlySet<string>;
  newFrom: string | undefined;
  waits?: { url: string; text: string } | undefined;
  own: boolean;
  onToggle(row: Row, event: MouseEvent): void;
}) {
  const toggle = (event: MouseEvent) => onToggle(row, event);
  const { line, member } = row;
  const group = !row.sub && !member;
  const tone = line.section === "blocked" ? ("bad" as const) : ("warn" as const);
  const fresh = (member ? [member] : line.members).some(({ since }) => isNew(since, newFrom));
  const where = row.where;
  const forks = group && !expanded ? groupForks(line) : [];
  const tally = row.sub ? undefined : line.rollout?.tally;
  const port = member?.ids.some((id) => id.startsWith("port:"));
  const paired =
    waits &&
    (member ? [member] : line.members).some(
      ({ subject, primary }) => subject === waits.url || primary?.url === waits.url,
    );
  const gate = own && !row.sub && line.members.length === 1 ? line.members[0]?.gate : undefined;
  const gateGap = gate && gateNeedsRead(gate) && !row.gaps.length ? "the PR gate" : undefined;
  const detail: ReactNode[] = row.sub
    ? []
    : [
        (line.detail ?? line.proved) !== forks.join(", ") && (line.detail ?? line.proved) && (
          <span key="detail">{line.detail ?? line.proved}</span>
        ),
        forks.length > 0 && <Names key="forks" names={forks} />,
        port && <span key="port">counted on Upstream</span>,
        paired && <span key="waits">{waits.text}</span>,
      ].filter(Boolean);
  return (
    <RowBox
      className={row.sub ? "yours-row--sub" : undefined}
      data={{
        "data-pointer": row.pointer,
        "data-line-id": line.id,
        "data-item-id": member?.id,
        "data-member-ids": group ? line.members.map(({ id }) => id).join(" ") : undefined,
        "data-station": member?.station,
        "data-origin": origin,
        "data-open": open ? "" : undefined,
      }}
      icon={iconOf(line, member)}
      tone={tone}
      fresh={fresh && <NewDot words={`New since ${clockTime(newFrom ?? "", { hint: false })}`} />}
      strong={!/^\d+ forks?$/.test(where)}
      where={<ForkName fork={where} services={services} />}
      what={
        <button
          type="button"
          className="yours-head-button"
          aria-expanded={expanded}
          data-pointer={row.headline?.pointer}
          aria-label={row.sub ? `${row.fork}: ${plainTitle(line.headline)}` : undefined}
          title={row.headline?.text}
          onClick={toggle}
        >
          {group && (
            <span className="yours-chevron">
              <Icon name="chevR" size={13} stroke={2.25} />
            </span>
          )}
          {row.sub ? "" : plainTitle(line.what ?? line.headline)}
          {row.sub && (
            <span className="yours-chevron">
              <Icon name="chevR" size={13} stroke={2.25} />
            </span>
          )}
        </button>
      }
      detail={
        (tally || detail.length > 0) && (
          <>
            {tally && <RolloutBar tally={tally} />}
            {detail.map((part, at) => [at > 0 && " · ", part])}
          </>
        )
      }
      status={row.sub ? null : gate ? <GateStatus gate={gate} /> : <Status pairs={pairsOf(line)} />}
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
        !row.sub && (row.gaps.length || gateGap)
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
            since={
              member?.since ??
              line.members.reduce<string | undefined>(
                (oldest, held) =>
                  held.since && (!oldest || Date.parse(held.since) < Date.parse(oldest))
                    ? held.since
                    : oldest,
                undefined,
              )
            }
          />
        ) : (
          <Ago
            age={row.age}
            since={
              member?.since ??
              line.members.reduce<string | undefined>(
                (oldest, held) =>
                  held.since && (!oldest || Date.parse(held.since) < Date.parse(oldest))
                    ? held.since
                    : oldest,
                undefined,
              )
            }
          />
        )
      }
    />
  );
}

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

/**
 * The Backlog causes Yours draws: none under a station filter, nor beside a briefing with no lines.
 * A program repository's tab draws only that repository's rows.
 */
export function drawnCauses(
  briefing: Pick<Briefing, "lines" | "today">,
  station?: TodayFilter,
  home?: ProgramHome,
): CanWaitCauses | undefined {
  const causes = briefing.lines && !station ? briefing.today?.causes : undefined;
  if (!causes || !home) return causes;
  return {
    rows: causes.rows.filter((row) => row.home === home),
    notRead: { release: [], dependabot: [], other: [], issue: [], alert: [] },
  };
}

/**
 * Yours: Blocked and To do as core's situation lines whose rows open in place, one at a time, then
 * pending requests, Automation, Backlog by cause and Activity. A station keeps only its rows and
 * members, and hides every other section. A program repository's `home` keeps Blocked, To do,
 * pending and Backlog, each holding only what core homes there.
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
  const openers = useRef(new Map<string, HTMLButtonElement | null>());
  const close = useCallback(() => setOpenSelection(null), []);
  const shown = [
    ...(home ? homeLines(lines ?? [], home) : filterLines(lines ?? [], station)),
    ...(more ?? []),
  ];
  const rows = shown.flatMap((line) => {
    const index = lines?.findIndex(({ id }) => id === line.id) ?? -1;
    return rowsOf(line, index, lines?.[index]);
  });
  const openRow = rows.find((row) => isRow(row, open));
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
        target.closest("[data-open], [data-expanded]")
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
      row?.scrollIntoView?.({ block: "nearest" });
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
    const ids = new Set(row.member ? [row.member.id, ...row.member.ids] : []);
    const origins = new Set(
      items.flatMap(({ id, origin }) => (ids.has(id) && origin ? [origin] : [])),
    );
    return origins.size ? [...origins].sort().join(" ") : undefined;
  };
  const toggle = (row: Row, event: MouseEvent) => {
    if (event.detail === 0 && (event.metaKey || event.ctrlKey)) return;
    openers.current.set(row.key, event.currentTarget as HTMLButtonElement);
    const shut = isRow(row, open) || (!row.sub && openRow?.line === row.line);
    setOpenSelection(shut ? null : row.selection);
  };
  const body = (row: Row) => {
    const rollout = row.member ? undefined : row.line.rollout;
    const content = todayContent({
      line: row.line,
      ...(row.member ? { member: row.member } : {}),
      items,
      place: TODAY,
    });
    if (!row.member) delete content.primary;
    // A Maintenance row with no step of its own already says its age and that nothing is running.
    if (
      row.line.members.some(({ id }) => id === "stack:maintenance") &&
      row.line.detail !== row.line.steps[0]
    )
      delete content.cause;
    // An opened row on Today says one sentence before its steps.
    if (content.cause && !restatesHeadline(content.cause, content.title)) delete content.effect;
    return (
      <div className="yours-body" data-open="" key={`${row.key}/body`}>
        <OpenedBody
          content={content}
          selection={row.selection}
          origin="today"
          {...(row.pill ? { rowUrl: row.pill.url } : {})}
          onClose={() => {
            close();
            openers.current.get(row.key)?.focus();
          }}
        />
        {rollout && (
          <div className="today-rollout-detail">
            {rollout.withoutPr.length > 0 && (
              <p>
                No open template sync PR on <span>{rollout.withoutPr.join(", ")}</span>.
              </p>
            )}
            <nav aria-label="Rollout">
              <a href={routeHash({ kind: "engineering-system" })}>Template ›</a>
              <a
                href={routeHash({ kind: "evidence", selection: row.selection })}
                onClick={(event) => {
                  event.preventDefault();
                  openEvidence(row.selection);
                }}
              >
                Evidence ›
              </a>
            </nav>
          </div>
        )}
      </div>
    );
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
      {lines && shown.length === 0 && <YoursCalm calm={calm} />}
      {SECTIONS.map(({ id, label }) => {
        const held = shown.filter((line) => line.section === id);
        const note = id === "waiting" && notes;
        if (held.length === 0 && !note) return null;
        return (
          <Section key={id} id={id} label={label} head={first === id}>
            {held.map((line) => {
              const expanded = openRow?.line === line;
              return (
                <div
                  className="yours-line"
                  key={line.id}
                  data-line={line.id}
                  {...(expanded ? { "data-expanded": "" } : {})}
                >
                  {rows
                    .filter((row) => row.line === line && (expanded || !row.sub))
                    .flatMap((row) => {
                      const opened = row === openRow;
                      return [
                        <LineRow
                          key={row.key}
                          row={row}
                          origin={originOf(row)}
                          open={opened}
                          expanded={row.sub ? opened : expanded}
                          services={services}
                          newFrom={briefing.today?.newFrom}
                          waits={own?.waits}
                          own={home !== undefined}
                          onToggle={toggle}
                        />,
                        ...(opened ? [body(row)] : []),
                      ];
                    })}
                </div>
              );
            })}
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
