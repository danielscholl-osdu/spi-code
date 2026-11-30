// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CanWaitCause, CanWaitCauses, ViewSnapshot } from "@spi-code/contracts";
import { Fragment, useEffect, useRef } from "react";
import {
  type EvidenceSelection,
  FORKS,
  navigate,
  openEvidence,
  openSelection,
  setOpenSelection,
  useOpenSelection,
} from "../../app/navigation.js";
import { todayGaps } from "../../components/evidence/today-gaps.js";
import { Icon, type IconName } from "../../components/icons/Icon.js";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { plainTitle } from "../../text.js";
import { RequestOwner } from "../../threads/RequestOwner.js";
import { forksWord, gapSelection } from "./fleet.js";
import { newIn, newWords } from "./fresh.js";
import { figure, forksFigure } from "./Lower.js";
import {
  Ago,
  ageInOneUnit,
  ForkName,
  NewDot,
  PlaceLink,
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

const ICONS: Readonly<Record<CanWaitCause["kind"], IconName>> = {
  release: "tag",
  dependabot: "bot",
  other: "pr",
  issue: "messageCircle",
  alert: "shield",
};

const PR_KINDS: ReadonlySet<CanWaitCause["kind"]> = new Set(["release", "dependabot", "other"]);

const OUTSIDE_KINDS: ReadonlySet<CanWaitCause["kind"]> = new Set(["dependabot", "other"]);

const isCause = (open: { kind: string; id: string } | null, id: string) =>
  open?.kind === "cause" && open.id === id;

/** Opens a Backlog cause on Yours, the way a door does. */
export function openCause(row: string) {
  navigate({ kind: "today" });
  setOpenSelection({ kind: "cause", id: row });
}

type Fork = CanWaitCause["forks"][number];

/** The PRs of a fork row's cause that program repositories hold, which its count leaves out. */
function outsideWords(cause: CanWaitCause): string | undefined {
  const program = cause.forks.filter(({ group }) => group === "program");
  if (!OUTSIDE_KINDS.has(cause.kind) || program.length === cause.forks.length) return undefined;
  const unread = program.filter(({ notRead }) => notRead);
  const read = program.filter(({ notRead }) => !notRead);
  const places = read.length === 1 ? read[0]?.fork : `${read.length} repositories`;
  return (
    [
      read.length && `and ${read.reduce((sum, { count }) => sum + count, 0)} on ${places}`,
      unread.length && `${unread.map(({ fork }) => fork).join(", ")} not read`,
    ]
      .filter(Boolean)
      .join(", ") || undefined
  );
}

export function causeReading(cause: CanWaitCause, notRead: readonly string[]) {
  const forks = cause.forks.filter(({ group, notRead }) => group === "fork" && !notRead);
  const one = forks.length === 1 ? forks[0] : undefined;
  const gap =
    notRead.length > 0 ||
    cause.forks.some(({ group }) => group === undefined || group === "unknown");
  const programOnly =
    cause.forks.length > 0 && cause.forks.every(({ group }) => group === "program");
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
  return { subject, forks, one, gap, programOnly };
}

/** A cause's noun, with the words a shared title adds under it. */
function causeWords({ kind, headline }: CanWaitCause, single: boolean) {
  const title = plainTitle(headline);
  const one = (name: string) => (single ? name.replace(/s$/, "") : name);
  if (kind === "other") {
    const chore = /^chore(?:\([^)]*\))?:\s*(.+)$/i.exec(title);
    return chore
      ? { what: one("Chore PRs"), detail: chore[1] }
      : { what: one("Other PRs"), detail: title };
  }
  if (kind === "issue") return { what: one("Issues"), detail: title };
  return { what: kind === "alert" ? title : one(title), detail: undefined };
}

/** A cause's Where, What, detail and count as its Backlog row reads them. */
export function causeRow(cause: CanWaitCause, notRead: readonly string[]) {
  const reading = causeReading(cause, notRead);
  const { subject, forks, one, gap, programOnly } = reading;
  const count = forks.length || programOnly ? cause.count : 0;
  return {
    ...reading,
    count,
    where: one || programOnly || !forks.length ? subject : forksFigure(forks.length, gap),
    ...causeWords(cause, count === 1 && !gap),
  };
}

/** What a fork holds of a cause: its PR's age, its one object, or its count. */
function forkDetail(kind: CanWaitCause["kind"], fork: Fork): string {
  const [only] = fork.objects;
  if (kind === "release" && fork.objects.length === 1 && only?.age)
    return ageInOneUnit(only.age) ?? only.age;
  if ((kind === "other" || kind === "issue") && fork.objects.length === 1 && only)
    return only.label;
  return String(fork.count);
}

/** A fork opens its service page with the row holding the object open, or the cause's place. */
function ForkPill({
  cause,
  fork,
  snapshot,
}: {
  cause: CanWaitCause;
  fork: Fork;
  snapshot: ViewSnapshot;
}) {
  const words = `${fork.fork} ${forkDetail(cause.kind, fork)}`;
  const home =
    fork.group === "fork"
      ? snapshot.services?.find(({ service }) => service === fork.fork)?.home
      : undefined;
  const urls = new Set(fork.objects.map(({ url }) => url));
  const row = home?.overview.find(({ links }) => links.some(({ url }) => urls.has(url)));
  const place = cause.place && PLACES[cause.place];
  const [first] = fork.objects;
  if (!home && !place)
    return first ? <LinkPill link={{ kind: "other", label: words, url: first.url }} /> : null;
  return (
    <button
      type="button"
      className="today-cause-fork"
      data-fork={fork.fork}
      onClick={() =>
        navigate(
          home
            ? { kind: "service", id: fork.fork, ...(row ? { tab: "overview", row: row.id } : {}) }
            : (place?.destination ?? { kind: "today" }),
        )
      }
    >
      {words} ›
    </button>
  );
}

function CauseBody({
  cause,
  notRead,
  programOnly,
  snapshot,
  onClose,
}: {
  cause: CanWaitCause;
  notRead: readonly string[];
  programOnly: boolean;
  snapshot: ViewSnapshot;
  onClose(): void;
}) {
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [onClose]);
  useEffect(
    () => () => {
      if (isCause(openSelection(), cause.id)) setOpenSelection(null);
    },
    [cause.id],
  );
  const { packages = [], rules } = cause;
  const entries = cause.forks.map((fork, index) => ({
    fork,
    pill: (
      <span key={fork.objects[0]?.id ?? fork.fork} data-cause-entry={index}>
        <ForkPill cause={cause} fork={fork} snapshot={snapshot} />
        {PR_KINDS.has(cause.kind) &&
          fork.objects.map(({ id, url }) => <RequestOwner key={id} url={url} compact />)}
      </span>
    ),
  }));
  const forks = entries.filter(({ fork }) => fork.group === "fork");
  const outside = entries.filter(({ fork }) => fork.group !== "fork");
  const partial = forks.filter(({ fork }) => fork.notRead);
  const remainder = cause.remainder;
  return (
    <div className="opened-body today-cause-body">
      {packages.length > 0 && (
        <ul className="today-cause-packages" aria-label="On more than one fork">
          {packages.map(({ ecosystem, name, forks }) => (
            <li key={`${ecosystem}/${name}`}>
              {ecosystem}/{name} on {forks.join(", ")}
            </li>
          ))}
        </ul>
      )}
      {rules && (
        <p className="today-cause-rules">
          Most alerts: {rules.mostAlerts.name} ({rules.mostAlerts.count}). On the most forks:{" "}
          {rules.mostForks.name} ({forksWord(rules.mostForks.count)}).
        </p>
      )}
      <nav
        className={`today-cause-pills ${programOnly ? "today-cause-repositories" : "today-cause-forks"}`}
        aria-label={programOnly ? "Program repositories" : `${plainTitle(cause.headline)} by fork`}
      >
        {(programOnly ? outside : forks.filter(({ fork }) => !fork.notRead)).map(
          ({ pill }) => pill,
        )}
      </nav>
      {(notRead.length > 0 || partial.length > 0) && (
        <div className="today-cause-unread">
          <NotRead forks={notRead.length ? notRead : partial.map(({ fork }) => fork.fork)} />
          {partial.length > 0 && (
            <nav className="today-cause-pills" aria-label="PRs held on forks not fully read">
              {partial.map(({ pill }) => pill)}
            </nav>
          )}
        </div>
      )}
      {outside.length > 0 && !programOnly && (
        <div className="today-cause-outside">
          <p>Outside the forks</p>
          <nav className="today-cause-pills" aria-label="Outside the forks">
            {outside.map(({ pill }) => pill)}
          </nav>
        </div>
      )}
      {!!remainder?.blocked && <p data-remainder="blocked">{remainder.blocked} more in Blocked</p>}
      {!!remainder?.waiting && <p data-remainder="waiting">{remainder.waiting} more in To do</p>}
    </div>
  );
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
): { what: string; sources: string[]; selection: EvidenceSelection | undefined } {
  const sources = [...new Set(notRead.map((name) => name.split(":")[0] ?? name))];
  const named = KIND_NAMES[kind];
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

const unreadKinds = (causes: CanWaitCauses) =>
  (Object.keys(causes.notRead) as CanWaitCause["kind"][]).filter(
    (kind) => causes.notRead[kind].length > 0 && !causes.rows.some((row) => row.kind === kind),
  );

export const holdsCauses = (causes: CanWaitCauses) =>
  causes.rows.length > 0 || unreadKinds(causes).length > 0;

/** Backlog by cause: each row's What opens its forks in place; Open goes to its place. */
export function CanWait({
  causes,
  snapshot,
  services,
  head = false,
}: {
  causes: CanWaitCauses;
  snapshot: ViewSnapshot;
  services: ReadonlySet<string>;
  head?: boolean;
}) {
  const open = useOpenSelection();
  const newFrom = snapshot.briefing.today?.newFrom;
  const heads = useRef(new Map<string, HTMLButtonElement | null>());
  const openCauseId = open?.kind === "cause" ? open.id : undefined;
  useEffect(() => {
    const head = openCauseId && heads.current.get(openCauseId);
    if (!head) return;
    head.focus({ preventScroll: true });
    head.closest(".yours-row")?.scrollIntoView?.({ block: "nearest" });
  }, [openCauseId]);
  if (!holdsCauses(causes)) return null;
  const placeLink = (place: CanWaitCause["place"]) => {
    const { label, destination } = place ? PLACES[place] : { label: "Forks", destination: FORKS };
    return <PlaceLink label={label} onOpen={() => navigate(destination)} />;
  };
  return (
    <Section id="can-wait" label="Backlog" head={head}>
      {causes.rows.map((cause) => {
        const opened = isCause(open, cause.id);
        const notRead = causes.notRead[cause.kind];
        const { where, what, detail, count, forks, one, gap, programOnly } = causeRow(
          cause,
          notRead,
        );
        const ready = cause.kind === "release" ? readyCount(snapshot, forks) : 0;
        const fresh = newWords(newIn(cause.forks, newFrom, ["fork", "program"]), newFrom);
        const outside = outsideWords(cause);
        const missed = gap ? causeGap(cause.kind, notRead, snapshot) : undefined;
        const pairs: StatusPair[] = [
          { n: figure(count, gap), word: "open" },
          ...(ready ? [{ n: figure(ready, gap), word: "ready", tone: "ok" as const }] : []),
        ];
        const close = () => {
          setOpenSelection(null);
          heads.current.get(cause.id)?.focus();
        };
        return (
          <Fragment key={cause.id}>
            <Row
              data={{
                "data-row": cause.id,
                "data-cause": cause.kind,
                "data-fork-count": String(forks.length),
                "data-open": opened ? "" : undefined,
              }}
              icon={ICONS[cause.kind]}
              strong={one !== undefined}
              where={one ? <ForkName fork={one.fork} services={services} /> : where}
              what={
                <button
                  type="button"
                  className="yours-head-button"
                  aria-expanded={opened}
                  ref={(button) => {
                    heads.current.set(cause.id, button);
                  }}
                  onClick={() => setOpenSelection(opened ? null : { kind: "cause", id: cause.id })}
                >
                  <span className="yours-chevron">
                    <Icon name="chevR" size={13} stroke={2.25} />
                  </span>
                  {what}
                </button>
              }
              fresh={fresh && <NewDot words={fresh} />}
              detail={
                outside ? (
                  <>
                    {detail}
                    {detail && " · "}
                    <span data-outside="">{outside}</span>
                  </>
                ) : (
                  detail
                )
              }
              status={
                <Status
                  pairs={pairs}
                  gap={missed?.what}
                  selection={missed?.selection}
                  tip={cause.split && `${cause.split.spi} SPI · ${cause.split.upstream} upstream`}
                />
              }
              open={placeLink(cause.place)}
              when={<Ago age={cause.age} />}
            />
            {opened && (
              <div className="yours-body" data-open="">
                <CauseBody
                  cause={cause}
                  notRead={notRead}
                  programOnly={programOnly}
                  snapshot={snapshot}
                  onClose={close}
                />
              </div>
            )}
          </Fragment>
        );
      })}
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
            status={<Status pairs={[{ n: "?", word: "open" }]} gap={what} selection={selection} />}
            open={placeLink(
              kind === "alert" ? "security" : kind === "release" ? "releases" : undefined,
            )}
          />
        );
      })}
    </Section>
  );
}
