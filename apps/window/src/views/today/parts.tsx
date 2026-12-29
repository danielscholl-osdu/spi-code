// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Link, ProgramPrGate, TodayLine, TodayMember } from "@spi-code/contracts";
import { Fragment, type ReactNode, useId } from "react";
import { type EvidenceSelection, navigate } from "../../app/navigation.js";
import { useNow } from "../../components/evidence/useNow.js";
import { Icon, type IconName } from "../../components/icons/Icon.js";
import { Octicon, type OcticonName } from "../../components/icons/Octicon.js";
import { LinkPill, linkPillText } from "../../components/kit/LinkPill.js";
import { dayClock } from "../../time.js";
import { forksWord, type Tone } from "./fleet.js";
import { GapMark, Tile } from "./marks.js";

/** One section of Yours: its dot and heading, with the columns' names on the first one, and its rows. */
export function Section({
  id,
  label,
  aside,
  end,
  head = false,
  live = false,
  children,
}: {
  id: string;
  /** Absent on the pending box, whose name is only spoken. */
  label?: ReactNode;
  aside?: ReactNode;
  /** At the right of the heading, in place of When's own name. */
  end?: ReactNode;
  head?: boolean;
  /** Something in the section runs now. */
  live?: boolean;
  children: ReactNode;
}) {
  const heading = useId();
  return (
    <section
      className="yours-section"
      data-section={id}
      {...(live ? { "data-live": "" } : {})}
      {...(label === undefined
        ? { "aria-label": "Pull requests threads opened, not yet read" }
        : { "aria-labelledby": heading })}
    >
      {label !== undefined && (
        <div className="yours-head">
          <h2 id={heading}>
            <i aria-hidden="true" />
            {label}
          </h2>
          {aside}
          {head && (
            <span className="yours-cols" aria-hidden="true">
              <span />
              <span />
              <span>What</span>
              <span className="yours-cols-status">Status</span>
              <span>Open</span>
              <span>{end ? null : "When"}</span>
            </span>
          )}
          {end && <span className="yours-aside">{end}</span>}
        </div>
      )}
      <div className="yours-box">{children}</div>
    </section>
  );
}

export type StatusPair = {
  n: number | string;
  word: string;
  tone?: "ok" | "bad" | "work" | undefined;
  title?: string | undefined;
  label?: string | undefined;
};

const GATE_ICONS: Readonly<
  Record<
    Exclude<ProgramPrGate["state"], "open" | "partial" | "unread">,
    { icon: OcticonName; tone: "ok" | "warn" | "bad" | "run" }
  >
> = {
  draft: { icon: "pause", tone: "warn" },
  failed: { icon: "x", tone: "bad" },
  "failed-unread": { icon: "x", tone: "bad" },
  conflicts: { icon: "pause", tone: "warn" },
  behind: { icon: "pause", tone: "warn" },
  "changes-requested": { icon: "pause", tone: "warn" },
  running: { icon: "dotFill", tone: "run" },
  "no-reviewer": { icon: "eye", tone: "warn" },
  "review-required": { icon: "eye", tone: "warn" },
  approved: { icon: "checkCircle", tone: "ok" },
};

/** "Open", under the Status heading's word, with what holds it in grey beneath. */
export function OpenStatus({
  word = "Open",
  detail,
}: {
  word?: string | undefined;
  detail?: string | undefined;
}) {
  return (
    <span className="yours-open-word" data-state="open">
      {word}
      {detail && <small>{detail}</small>}
    </span>
  );
}

export const gateNeedsRead = (gate: ProgramPrGate): boolean =>
  gate.state === "failed-unread" || gate.state === "partial" || gate.state === "unread";

/** One T17 gate mark in a program PR's own Status cell; an open PR with nothing asked of it says so in words. */
export function GateStatus({ gate }: { gate: ProgramPrGate }) {
  if (gate.state === "open") return <OpenStatus word={gate.text} detail={gate.detail} />;
  const icon =
    gate.state === "partial" || gate.state === "unread" ? undefined : GATE_ICONS[gate.state];
  const word = gate.text ?? gate.state.replaceAll("-", " ");
  if (!icon) return <Status pairs={[{ n: "?", word }]} />;
  return (
    <span
      className="today-gate-mark"
      data-state={gate.state}
      data-tone={icon.tone}
      role="img"
      aria-label={word}
      title={word}
    >
      <Octicon name={icon.icon} size={14} />
    </span>
  );
}

function Word({ pair }: { pair: StatusPair }) {
  return pair.tone ? <span className={`yours-word-${pair.tone}`}>{pair.word}</span> : pair.word;
}

/** A state in one word: solid red, filled amber, amber outline, blue, green, or plain grey. */
export function StateChip({ tone, children }: { tone: string | undefined; children: ReactNode }) {
  return (
    <span className="yours-chip" data-tone={tone}>
      {children}
    </span>
  );
}

/** "7 to dispatch", its number right-aligned, then any second pair and the row's own not-read mark. */
export function Status({
  pairs,
  gap,
  selection,
  tip,
}: {
  pairs: readonly StatusPair[];
  gap?: string | undefined;
  selection?: EvidenceSelection | undefined;
  tip?: string | undefined;
}) {
  const [first, ...rest] = pairs;
  if (!first) return null;
  const lead = (
    <span
      className="yours-n1"
      title={first.title}
      {...(first.label ? { role: "note", "aria-label": first.label } : {})}
    >
      <b data-unknown={first.n === "?" || undefined}>{first.n}</b>
      <span>
        <Word pair={first} />
      </span>
    </span>
  );
  return (
    <>
      {tip ? (
        <span
          className="today-tipped"
          role="note"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the split shows on focus as on hover
          tabIndex={0}
          data-tip={tip}
          aria-label={`${first.n} ${first.word}: ${tip}`}
        >
          {lead}
        </span>
      ) : (
        lead
      )}
      {gap && <GapMark what={gap} selection={selection ?? null} />}
      {rest.map((pair) => (
        <span key={pair.word} className="yours-n2" title={pair.title}>
          <b>{pair.n}</b>
          <span>
            <Word pair={pair} />
          </span>
        </span>
      ))}
    </>
  );
}

/** A place link in Open. */
export function PlaceLink({ label, onOpen }: { label: string; onOpen(): void }) {
  return (
    <button
      type="button"
      className="yours-place"
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
    >
      {label} ›
    </button>
  );
}

/** A member's own pill; a package's reads Package, as its row already names the package. */
export function MemberPill({
  member,
  link,
  title,
}: {
  member: Pick<TodayMember, "id"> | undefined;
  link: Link;
  title?: string;
}) {
  const words = linkPillText(link);
  if (!member?.id.startsWith("security:dependabot:") || link.kind !== "other")
    return <LinkPill link={link} {...(title ? { title } : {})} />;
  return (
    <LinkPill link={link} label="Package" accessibleName={words} title={`${words}\n${link.url}`} />
  );
}

/** A row's own not-read mark, drawn before When rather than inside Status. */
export type RowGap = {
  what: string;
  selection?: EvidenceSelection | null | undefined;
  linked?: boolean | undefined;
};

export type RowProps = {
  icon: IconName;
  /** Takes the icon's place: a row's own not-read mark. */
  mark?: ReactNode;
  tone?: Tone | undefined;
  where: ReactNode;
  strong?: boolean;
  fresh?: ReactNode;
  what: ReactNode;
  detail?: ReactNode;
  status?: ReactNode;
  open?: ReactNode;
  when?: ReactNode;
  gap?: RowGap | undefined;
  data?: Record<string, string | undefined>;
};

/** One fork or "n forks", from core's row words rather than its prose headline. */
export function rowWhere(line: Pick<TodayLine, "forks" | "members" | "subject">): string {
  const forks = [...new Set(line.forks ?? line.members.map(({ fork }) => fork))].filter(
    (fork) => fork !== "fleet",
  );
  if (forks.length === 0) return line.subject;
  return forks.length === 1 ? (forks[0] ?? line.subject) : forksWord(forks.length);
}

/** Marks what is new since the last look on an earlier day; its words say since when. */
export function NewDot({ words }: { words: string }) {
  return <span className="yours-new" role="img" aria-label={words} title={words} />;
}

/** One row under the six columns: icon, Where, What, Status, Open, When. */
export function Row(props: RowProps) {
  const { icon, mark, tone, where, strong, fresh, what, detail, status, open, when, gap } = props;
  return (
    <div className="yours-row" {...props.data}>
      {fresh}
      {mark ? <span className="yours-mark">{mark}</span> : <Tile icon={icon} tone={tone} />}
      <span className={strong ? "yours-where yours-where--one" : "yours-where"}>{where}</span>
      <span className="yours-what">
        {what}
        {detail && <small>{detail}</small>}
      </span>
      <span className="yours-status">{status}</span>
      <span className="yours-open">{open}</span>
      <span className="yours-when">
        {gap?.what && (
          <GapMark what={gap.what} selection={gap.selection ?? null} linked={gap.linked ?? true} />
        )}
        {when}
      </span>
    </div>
  );
}

export function ageInOneUnit(age: string | undefined): string | undefined {
  const parts = age?.match(/^(\d+)d (\d+)h$|^(\d+)h$/);
  if (!parts) return age;
  const hours =
    parts[3] === undefined ? Number(parts[1]) * 24 + Number(parts[2]) : Number(parts[3]);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function span(ms: number): string {
  const minutes = Math.max(1, Math.floor(Math.abs(ms) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export const relative = (at: string | number, now: number) => {
  const ms = (typeof at === "number" ? at : Date.parse(at)) - now;
  return ms > 0 ? `in ${span(ms)}` : `${span(ms)} ago`;
};

/** A time as "in 4h" or "58m ago", exact on hover. */
export function Relative({ at }: { at: string | number }) {
  const now = useNow(60_000);
  return (
    <time {...(typeof at === "string" ? { dateTime: at } : {})} title={dayClock(at)}>
      {relative(at, now)}
    </time>
  );
}

/** An age in one unit, as "9d", that refreshes from its object's time when core says since when. */
export function Age({ age, since }: { age: string | undefined; since?: string | undefined }) {
  const now = useNow(60_000);
  if (!age && !since) return null;
  return <>{since ? relative(since, now).replace(/ ago$/, "") : ageInOneUnit(age)}</>;
}

/** An age core gave, as "9d ago"; exact on hover when core says since when. */
export function Ago({ age, since }: { age: string | undefined; since?: string | undefined }) {
  const now = useNow(60_000);
  if (!age) return null;
  const one = since ? relative(since, now).replace(/ ago$/, "") : ageInOneUnit(age);
  return (
    <span className="yours-when-text" {...(since ? { title: dayClock(since) } : {})}>
      {one === "0s" || one === "0m" ? "just now" : `${one} ago`}
    </span>
  );
}

/** A deadline takes When's place: "in 22h", with its time and the age on hover. */
export function Due({
  at,
  tone,
  reason,
  age,
  since,
}: {
  at: string;
  tone: "bad" | "warn";
  reason?: string | undefined;
  age?: string | undefined;
  since?: string | undefined;
}) {
  const now = useNow(60_000);
  const open =
    since && Number.isFinite(Date.parse(since))
      ? relative(since, now).replace(/ ago$/, "")
      : age && ageInOneUnit(age);
  const words = [`${dayClock(at)}${open ? ` · open ${open}` : ""}`, reason]
    .filter(Boolean)
    .join(". ");
  const countdown = Date.parse(at) > now ? relative(at, now) : "due";
  return (
    <span
      className="yours-due today-tipped"
      data-tone={tone}
      role="note"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the reason shows on focus as on hover
      tabIndex={0}
      aria-label={`${countdown}. ${words}`}
      data-tip={words}
    >
      <Icon name="clock" size={12} />
      {countdown}
    </span>
  );
}

/** Names joined by commas, each kept whole. */
export function Names({ names }: { names: readonly string[] }) {
  return names.map((name, at) => (
    <Fragment key={name}>
      {at > 0 && ", "}
      <span className="yours-name">{name}</span>
    </Fragment>
  ));
}

/** A fork's name opens its service page; a subject that is no fork is only words. */
export function ForkName({ fork, services }: { fork: string; services: ReadonlySet<string> }) {
  return services.has(fork) ? (
    <button
      type="button"
      className="today-fork-name"
      title={`Open ${fork}`}
      onClick={(event) => {
        event.stopPropagation();
        navigate({ kind: "service", id: fork });
      }}
    >
      {fork}
    </button>
  ) : (
    <span className="today-fork-name" title={fork}>
      {fork}
    </span>
  );
}

/** Brings a marked row into view with focus on its card, else its first control. */
export function focusRow(row: Element | null | undefined) {
  row?.scrollIntoView?.({ block: "nearest" });
  const control =
    row?.querySelector<HTMLElement>(".yours-what .row-card-trigger") ??
    row?.querySelector<HTMLElement>(".row-card-trigger") ??
    row?.querySelector<HTMLElement>("button, a[href]");
  control?.focus({ preventScroll: true });
}
