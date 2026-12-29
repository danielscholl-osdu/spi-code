// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CanWaitCause, CanWaitCauses, Link, ViewSnapshot } from "@spi-code/contracts";
import { type ReactNode, useEffect, useRef } from "react";
import {
  type EvidenceSelection,
  navigate,
  openEvidence,
  setOpenSelection,
  useOpenSelection,
} from "../../app/navigation.js";
import { todayGaps } from "../../components/evidence/today-gaps.js";
import { Icon, type IconName } from "../../components/icons/Icon.js";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { plainTitle } from "../../text.js";
import { RequestOwner } from "../../threads/RequestOwner.js";
import { dayClock } from "../../time.js";
import { type CardGroup, RowCard } from "./Card.js";
import { forksWord, gapSelection } from "./fleet.js";
import { newIn, newWords } from "./fresh.js";
import { figure, forksFigure, LOWER_PLACES, type LowerPlace } from "./Lower.js";
import {
  Ago,
  ageInOneUnit,
  ForkName,
  focusRow,
  GateStatus,
  gateNeedsRead,
  NewDot,
  OpenStatus,
  PlaceLink,
  Relative,
  Row,
  Section,
  Status,
  type StatusPair,
} from "./parts.js";

const PLACES = {
  releases: { label: "Releases", destination: { kind: "releases" } },
  security: { label: "Security", destination: { kind: "security" } },
} as const;

const KIND_NAMES: Readonly<Record<CanWaitCause["kind"], string>> = {
  release: "Release PRs",
  dependabot: "Dependabot PRs",
  other: "Other PRs",
  issue: "Issues",
  alert: "High alerts",
};

const CRITICAL = "Critical alerts";
/** A row's kind by name; the two alert rows share a kind. */
const nameOf = ({ id, kind }: CanWaitCause) =>
  kind === "alert" && id === "critical" ? CRITICAL : KIND_NAMES[kind];

const ICONS: Readonly<Record<CanWaitCause["kind"], IconName>> = {
  release: "tag",
  dependabot: "bot",
  other: "pr",
  issue: "messageCircle",
  alert: "shield",
};

const PR_KINDS: ReadonlySet<CanWaitCause["kind"]> = new Set(["release", "dependabot", "other"]);

/** A tab that is one repository's home: what its paired release PR's row adds. */
export type OwnRepository = { waits?: { url: string; text: string } | undefined };

/** A row's one pull request, when it holds exactly one and its list was read whole. */
function onePull(cause: CanWaitCause, count: number, gap: boolean) {
  const objects = cause.forks.flatMap(({ objects }) => objects);
  const [only] = objects;
  const number = only && /\/pull\/(\d+)$/.exec(only.url)?.[1];
  return PR_KINDS.has(cause.kind) &&
    count === 1 &&
    !gap &&
    !cause.retainedFrom &&
    objects.length === 1 &&
    number
    ? { url: only.url, number }
    : undefined;
}

const remainder = (n: number | undefined, section: string, gap: boolean) =>
  n ? `${figure(n, gap)} more in ${section}` : undefined;

const isCause = (open: { kind: string; id: string } | null, id: string) =>
  open?.kind === "cause" && open.id === id;

/** Opens a Backlog cause on Yours, the way a door does. */
export function openCause(row: string) {
  navigate({ kind: "today" });
  setOpenSelection({ kind: "cause", id: row });
}

type Fork = CanWaitCause["forks"][number];

/** What a row's reads missed: a program repository's row its own list, a fork row its kind's forks. */
export const causeNotRead = (causes: CanWaitCauses, cause: CanWaitCause): readonly string[] =>
  cause.repository
    ? cause.forks.filter(({ notRead }) => notRead).map(({ fork }) => fork)
    : causes.notRead[cause.kind];

export function causeReading(cause: CanWaitCause, notRead: readonly string[]) {
  const forks = cause.forks.filter(({ group, notRead }) => group === "fork" && !notRead);
  const one = forks.length === 1 ? forks[0] : undefined;
  const gap =
    notRead.length > 0 ||
    cause.forks.some(({ group }) => group === undefined || group === "unknown");
  const programOnly =
    cause.forks.length > 0 && cause.forks.every(({ group }) => group === "program");
  if (cause.kind === "alert" && (programOnly || cause.forks.some(({ group }) => group === "fork")))
    return alertReading(cause, forks, gap);
  const [repository] = cause.forks;
  const subject =
    one?.fork ??
    (programOnly
      ? cause.forks.length === 1 && repository
        ? repository.fork
        : `${cause.forks.length} repositories`
      : forks.length || !gap
        ? forksWord(forks.length)
        : "Not read");
  return { subject, forks, one, gap, programOnly, carded: !one && forks.length > 1 };
}

/** Whose alerts an alert row names and counts: the forks', or a program repository's when no fork has one. */
function alertScope({ forks }: CanWaitCause): readonly Fork[] {
  const inFleet = forks.filter(({ group }) => group === "fork");
  return inFleet.length ? inFleet : forks;
}

/** Alerts kept from an earlier read are in no count, but the row stands for them and its card lists them. */
function alertReading(cause: CanWaitCause, forks: readonly Fork[], gap: boolean) {
  const scope = alertScope(cause);
  const [first] = scope;
  const names = new Set(scope.map(({ fork }) => fork)).size;
  const programOnly = first?.group === "program";
  const subject =
    names === 1 && first
      ? first.fork
      : programOnly
        ? `${names} repositories`
        : forksFigure(names, gap);
  const one = names === 1 && !programOnly ? first : undefined;
  const carded = cause.forks.length > 1 || cause.forks.some(({ notRead }) => notRead);
  return { subject, forks, one, gap, programOnly, carded };
}

/** A cause's noun, with the words a shared title adds under it. */
function causeWords(cause: CanWaitCause, single: boolean) {
  const { kind, headline } = cause;
  const title = plainTitle(headline);
  const one = (name: string) => (single ? name.replace(/s$/, "") : name);
  if (title === nameOf(cause)) return { what: one(title), detail: undefined };
  if (kind === "other") {
    const chore = /^chore(?:\([^)]*\))?!?:/i.test(title);
    return chore
      ? { what: one("Chore PRs"), detail: title }
      : { what: one("Other PRs"), detail: title };
  }
  if (kind === "issue") return { what: one("Issues"), detail: title };
  return { what: kind === "alert" ? title : one(title), detail: undefined };
}

/** What a row kept from an earlier read held then. */
const lastKnown = (forks: readonly Fork[]) =>
  forks.reduce((sum, { objects }) => sum + objects.reduce((n, { count }) => n + count, 0), 0);

/** A cause's Where, What, detail and count as its Backlog row reads them. */
export function causeRow(cause: CanWaitCause, notRead: readonly string[]) {
  const reading = causeReading(cause, notRead);
  const { subject, forks, one, gap, programOnly } = reading;
  const count = forks.length || programOnly ? cause.count : 0;
  const single = count === 1 && !gap;
  const title = plainTitle(cause.headline);
  const where =
    one || programOnly || !forks.length || cause.kind === "alert"
      ? subject
      : forksFigure(forks.length, gap);
  if (cause.repository)
    return {
      ...reading,
      count,
      where,
      what: single ? title.replace(/s$/, "") : title,
      detail: cause.detail,
    };
  const words = causeWords(cause, single);
  return {
    ...reading,
    count,
    where,
    ...words,
    detail: words.detail ?? loneWhat(cause, words.what),
  };
}

/** What a row's one object is, when the row holds only it: its own words, else its group's. */
function loneWhat(cause: CanWaitCause, what: string) {
  const objects = cause.forks.flatMap(({ objects }) => objects);
  const [only] = objects;
  if (!only || objects.length > 1) return undefined;
  const words = only.what ?? cause.groups?.find(({ objects }) => objects.includes(only.id))?.label;
  return words && words !== "Others" && words !== what ? plainTitle(words) : undefined;
}

type Held = Fork["objects"][number];

const heldLink = ({ url, label }: Held, kind: CanWaitCause["kind"]): Link => ({
  kind: kind === "issue" ? "issue" : "pr",
  label,
  url,
});

/** A row's objects as its card draws them: core's groups by id, else one group of every object. */
function cardGroups(cause: CanWaitCause, forks: readonly Fork[]) {
  const ofId = new Map(
    forks.flatMap((fork) => fork.objects.map((held) => [held.id, { fork, held }] as const)),
  );
  const groups = cause.groups ?? [
    { objects: forks.flatMap(({ objects }) => objects.map(({ id }) => id)) },
  ];
  return groups.flatMap(({ label, objects }) => {
    const members = objects.flatMap((id) => {
      const found = ofId.get(id);
      return found ? [found] : [];
    });
    return members.length ? [{ label, members }] : [];
  });
}

/** A card of several forks: per group, one line per fork with its PRs, or its count of alerts. */
function forksCard(cause: CanWaitCause, forks: readonly Fork[]): CardGroup[] {
  if (cause.kind === "alert")
    return [
      {
        lines: [...forks]
          .sort(
            (a, b) =>
              b.count - a.count ||
              a.fork.localeCompare(b.fork) ||
              Number(!!a.notRead) - Number(!!b.notRead),
          )
          .map((fork) => ({
            key: `${fork.fork}/${!!fork.notRead}`,
            fork: fork.fork,
            links: [],
            what: `${fork.count} open${fork.notRead ? ", not read this sweep" : ""}`,
          })),
      },
    ];
  return cardGroups(cause, forks).map(({ label, members }) => {
    const byFork = new Map<string, { fork: Fork; held: Held[] }>();
    for (const { fork, held } of members) {
      const entry = byFork.get(fork.fork) ?? { fork, held: [] };
      entry.held.push(held);
      byFork.set(fork.fork, entry);
    }
    return {
      label,
      // One line per PR so each keeps its age; a fork's name heads only its first.
      lines: [...byFork.values()].flatMap(({ fork, held }) =>
        held.map((pull, at) => {
          const whats = [
            ...(pull.what && pull.what !== label ? [pull.what] : []),
            ...(at === 0 && (fork.notRead || fork.putOff) ? ["not read whole"] : []),
          ];
          return {
            key: `${label ?? ""}/${fork.fork}/${pull.id}`,
            fork: fork.fork,
            ...(at > 0 ? { name: "" } : {}),
            links: [heldLink(pull, cause.kind)],
            what: whats.join(", ") || undefined,
            note: ageInOneUnit(pull.age),
          };
        }),
      ),
    };
  });
}

/** A card of one repository's PRs or issues: per group, one line each with what it is and its age. */
function pullsCard(cause: CanWaitCause, forks: readonly Fork[]): CardGroup[] {
  return cardGroups(cause, forks).map(({ label, members }) => ({
    label,
    lines: members.map(({ held }) => ({
      key: held.id,
      name: <LinkPill link={heldLink(held, cause.kind)} />,
      links: [],
      what: held.what,
      note: ageInOneUnit(held.age),
    })),
  }));
}

/** One row per object of a cause, for a flow cell pressed: its fork, what it is and its PR. */
function objectRows(cause: CanWaitCause) {
  const forks = cause.forks.filter(({ group }) => group !== "program");
  return cardGroups(cause, forks).flatMap(({ label, members }) =>
    members.map(({ fork, held }) => ({
      fork,
      held,
      what: held.what ?? KIND_NAMES[cause.kind].replace(/s$/, ""),
      detail: label && label !== held.what && label !== "Others" ? label : undefined,
    })),
  );
}

/** What a row's card says first: how its alerts split and the rules behind most, or how many are ready. */
function leadOf(cause: CanWaitCause, ready: number, gap: boolean) {
  const { split, rules, kind } = cause;
  const scope = alertScope(cause);
  const parts = [
    kind === "alert" && scope.length > 1 && scope.every(({ notRead }) => notRead)
      ? `${lastKnown(scope)} open, not read this sweep`
      : undefined,
    split && `${split.spi} SPI · ${split.upstream} upstream`,
    kind === "release" && ready ? `${figure(ready, gap)} ready to merge` : undefined,
    rules &&
      `Most alerts: ${rules.mostAlerts.name} (${rules.mostAlerts.count}). On the most forks: ${rules.mostForks.name} (${forksWord(rules.mostForks.count)}).`,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

/** The forks a read missed, and the way to Evidence. */
export function NotRead({ forks, what }: { forks: readonly string[]; what?: string }) {
  return (
    <p className="today-not-read">
      <Icon name="alert" size={13} /> {what ? `${what} not read` : "Not read"} on {forks.join(", ")}
      .{" "}
      <button type="button" onClick={() => openEvidence(null)}>
        Evidence ›
      </button>
    </p>
  );
}

/** Release PRs on these forks that core read as ready to merge. */
function readyCount(snapshot: ViewSnapshot, forks: readonly Fork[]): number {
  const names =
    snapshot.briefing.today?.canWait
      .find(({ id }) => id === "releases")
      ?.counts.find(({ kind }) => kind === "ready")?.names ?? [];
  const held = new Set(forks.map(({ fork }) => fork));
  return names.filter((name) => held.has(name.split(" #")[0] ?? "")).length;
}

/** What a cause's reads missed, named, and its item in Evidence when Today lists one. */
function causeGap(
  kind: CanWaitCause["kind"],
  notRead: readonly string[],
  snapshot: ViewSnapshot,
  named = KIND_NAMES[kind],
): { what: string; sources: string[]; selection: EvidenceSelection | undefined } {
  const sources = [...new Set(notRead.map((name) => name.split(":")[0] ?? name))];
  const fleet = snapshot.briefing.today?.fleet;
  const area = kind === "alert" ? "area:security" : kind === "issue" ? "area:github" : undefined;
  const selection: EvidenceSelection | null | undefined =
    area === undefined
      ? fleet && gapSelection(fleet, kind as "release" | "dependabot" | "other", sources)
      : todayGaps(snapshot).some(({ id }) => id === area)
        ? { kind: "gap", id: area }
        : undefined;
  return {
    sources,
    what: !notRead.length
      ? "the repository's group"
      : sources.length > 4
        ? `${named} on ${area ? sources.join(", ") : `${sources.length} repositories`}`
        : kind === "alert" && notRead.some((name) => name.includes(":"))
          ? notRead.join(", ")
          : `${named} on ${sources.join(", ")}`,
    selection: selection ?? undefined,
  };
}

/** Kinds not read whole with no row to say so; Critical alerts does not speak for High alerts. */
const unreadKinds = (causes: CanWaitCauses) =>
  (Object.keys(causes.notRead) as CanWaitCause["kind"][]).filter(
    (kind) =>
      causes.notRead[kind].length > 0 &&
      !causes.rows.some(
        (row) => row.kind === kind && !row.repository && nameOf(row) === KIND_NAMES[kind],
      ),
  );

export const holdsCauses = (causes: CanWaitCauses) =>
  causes.rows.length > 0 || unreadKinds(causes).length > 0;

/**
 * Backlog by cause: a row of several forks shows them in a card on its pill, a fork's several PRs
 * in a card on its Open pill. Pressed flow cells draw `flat`, one row per PR.
 */
export function CanWait({
  causes,
  snapshot,
  services,
  head = false,
  own,
  more,
  flat = false,
}: {
  causes: CanWaitCauses;
  snapshot: ViewSnapshot;
  services: ReadonlySet<string>;
  head?: boolean;
  own?: OwnRepository | undefined;
  /** Rows the causes leave out, drawn after them. */
  more?: ReactNode;
  flat?: boolean;
}) {
  const open = useOpenSelection();
  const newFrom = snapshot.briefing.today?.newFrom;
  const section = useRef<HTMLDivElement>(null);
  const openCauseId = open?.kind === "cause" ? open.id : undefined;
  useEffect(() => {
    if (!openCauseId) return;
    focusRow(section.current?.querySelector(`.yours-row[data-row="${CSS.escape(openCauseId)}"]`));
  }, [openCauseId]);
  if (!holdsCauses(causes) && !more) return null;
  const placeLink = (place: CanWaitCause["place"], home?: CanWaitCause["home"]) => {
    const target: LowerPlace | undefined = home
      ? LOWER_PLACES[home]
      : place
        ? PLACES[place]
        : undefined;
    return target && <PlaceLink label={target.label} onOpen={() => navigate(target.destination)} />;
  };
  if (flat)
    return (
      <Section id="can-wait" label="Backlog" head={head}>
        <div ref={section} className="yours-line">
          {causes.rows.flatMap((cause) =>
            objectRows(cause).map(({ fork, held, what, detail }) => (
              <Row
                key={held.id}
                data={{ "data-row": cause.id, "data-cause": cause.kind, "data-object": held.id }}
                icon={ICONS[cause.kind]}
                strong
                where={<ForkName fork={fork.fork} services={services} />}
                what={plainTitle(what)}
                detail={detail}
                status={<Status pairs={[{ n: held.count, word: "open" }]} />}
                open={
                  /\/pull\/\d+$/.test(held.url) ? (
                    <>
                      <LinkPill link={heldLink(held, cause.kind)} />
                      <RequestOwner url={held.url} compact />
                    </>
                  ) : (
                    placeLink(cause.place)
                  )
                }
                when={<Ago age={held.age} />}
              />
            )),
          )}
        </div>
      </Section>
    );
  return (
    <Section id="can-wait" label="Backlog" head={head}>
      <div ref={section} className="yours-line">
        {causes.rows.map((cause) => {
          const marked = isCause(open, cause.id);
          const notRead = causeNotRead(causes, cause);
          const { where, what, detail, count, forks, one, gap, programOnly, carded } = causeRow(
            cause,
            notRead,
          );
          const ready = cause.kind === "release" ? readyCount(snapshot, forks) : 0;
          const fresh = newWords(newIn(cause.forks, newFrom, ["fork", "program"]), newFrom);
          const missed = gap ? causeGap(cause.kind, notRead, snapshot, nameOf(cause)) : undefined;
          const kept = cause.retainedFrom;
          const pull = onePull(cause, count, gap);
          const heldObjects = cause.forks.flatMap(({ objects: held }) => held);
          const oneObject = heldObjects.length === 1 ? heldObjects[0] : undefined;
          const gate =
            own &&
            cause.repository &&
            count === 1 &&
            oneObject?.gate &&
            (!gap || oneObject.gate.state === "unread")
              ? oneObject.gate
              : undefined;
          const gateGap = gate && gateNeedsRead(gate) && !missed ? "the PR gate" : undefined;
          const waits =
            own?.waits &&
            cause.forks.some(({ objects }) => objects.some(({ url }) => url === own.waits?.url))
              ? own.waits.text
              : undefined;
          const ownIssue =
            own && cause.repository && cause.kind === "issue" ? oneObject : undefined;
          const loneIssue = ownIssue && count === 1 && !gap ? ownIssue : undefined;
          const pairs: StatusPair[] = [
            { n: figure(count, gap), word: "open" },
            ...(ready ? [{ n: figure(ready, gap), word: "ready", tone: "ok" as const }] : []),
            ...(kept
              ? [{ n: lastKnown(cause.forks), word: "last known", title: dayClock(kept) }]
              : []),
          ];
          const counted = cause.forks.filter(
            ({ notRead, objects }) => !notRead || objects.length > 0,
          );
          const lone =
            one ?? (programOnly && cause.forks.length === 1 ? cause.forks[0] : undefined);
          const card = {
            name: `${what}: ${where}`,
            foot: [
              remainder(cause.remainder?.blocked, "Blocked", gap),
              remainder(cause.remainder?.waiting, "To do", gap),
            ]
              .filter(Boolean)
              .join(" · "),
            lead: leadOf(cause, ready, gap),
            services,
            above: true,
            pullRequests: PR_KINDS.has(cause.kind),
          };
          const lonePulls =
            !pull &&
            lone &&
            (PR_KINDS.has(cause.kind) || (own && cause.kind === "issue")) &&
            lone.objects.length > 1
              ? lone
              : undefined;
          return (
            <Row
              key={cause.id}
              data={{
                "data-row": cause.id,
                "data-cause": cause.kind,
                "data-fork-count": String(forks.length),
                "data-repository": cause.repository,
                "data-open": marked ? "" : undefined,
              }}
              icon={ICONS[cause.kind]}
              strong={lone !== undefined}
              where={
                carded ? (
                  <RowCard
                    pill
                    trigger={where}
                    groups={forksCard(cause, counted)}
                    {...card}
                    foot={card.foot || undefined}
                  />
                ) : lone ? (
                  <ForkName fork={lone.fork} services={services} />
                ) : (
                  where
                )
              }
              what={loneIssue?.what ? plainTitle(loneIssue.what) : what}
              fresh={fresh && <NewDot words={fresh} />}
              detail={
                loneIssue?.what
                  ? undefined
                  : waits
                    ? [detail, waits].filter(Boolean).join(" · ")
                    : detail
              }
              status={
                gate ? (
                  <GateStatus gate={gate} />
                ) : loneIssue ? (
                  <OpenStatus />
                ) : (
                  <Status
                    pairs={own && cause.repository && pull ? pairs.slice(1) : pairs}
                    tip={cause.split && `${cause.split.spi} SPI · ${cause.split.upstream} upstream`}
                  />
                )
              }
              open={
                pull ? (
                  <>
                    <LinkPill
                      link={{ kind: "pr", label: `PR #${pull.number}`, url: pull.url }}
                      label={`#${pull.number}`}
                    />
                    <RequestOwner url={pull.url} compact />
                  </>
                ) : ownIssue ? (
                  <LinkPill link={heldLink(ownIssue, "issue")} />
                ) : lonePulls ? (
                  <RowCard
                    pill
                    trigger={`${figure(lonePulls.objects.length, !!lonePulls.putOff)} ${cause.kind === "issue" ? "issues" : "PRs"}`}
                    end
                    groups={pullsCard(cause, [lonePulls])}
                    {...card}
                    foot={card.foot || undefined}
                  />
                ) : own ? null : (
                  placeLink(cause.place, cause.home)
                )
              }
              gap={missed ?? (gateGap ? { what: gateGap, selection: undefined } : undefined)}
              when={kept ? <Relative at={kept} /> : <Ago age={cause.age} />}
            />
          );
        })}
      </div>
      {unreadKinds(causes).map((kind) => {
        const { what, sources, selection } = causeGap(kind, causes.notRead[kind], snapshot);
        const forks = sources.filter((source) => services.has(source));
        return (
          <Row
            key={kind}
            data={{ "data-unread": kind }}
            icon={ICONS[kind]}
            where={forks.length ? forksWord(forks.length) : "Not read"}
            what={KIND_NAMES[kind]}
            status={<Status pairs={[{ n: "?", word: "open" }]} />}
            gap={{ what, selection }}
            open={placeLink(
              kind === "alert" ? "security" : kind === "release" ? "releases" : undefined,
            )}
          />
        );
      })}
      {more}
    </Section>
  );
}
