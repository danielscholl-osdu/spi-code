// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { Fragment, type ReactNode, useId } from "react";
import { type EvidenceSelection, navigate } from "../../app/navigation.js";
import { useNow } from "../../components/evidence/useNow.js";
import { Icon, type IconName } from "../../components/icons/Icon.js";
import { dayClock } from "../../time.js";
import { GapMark, Tile, type Tone } from "./marks.js";

/** One section of Today's table: its heading and a box holding the shared four columns. */
export function Section({
  id,
  label,
  count,
  head = false,
  children,
}: {
  id: string;
  label: ReactNode;
  count?: number;
  head?: boolean;
  children: ReactNode;
}) {
  const heading = useId();
  return (
    <section className="today-section" data-section={id} aria-labelledby={heading}>
      <h2 className="today-section-head" id={heading}>
        <span className="today-section-dot" aria-hidden="true" />
        {label}
        {count !== undefined && (
          <>
            {" "}
            <span className="today-section-count">{count}</span>
          </>
        )}
      </h2>
      <div className="today-section-box">
        <table>
          <colgroup>
            <col className="today-col-fork" />
            <col />
            <col className="today-col-open" />
            <col className="today-col-age" />
          </colgroup>
          {head && (
            <thead>
              <tr>
                <th scope="col">Fork</th>
                <th scope="col">What</th>
                <th scope="col">Link</th>
                <th scope="col">Age</th>
              </tr>
            </thead>
          )}
          {children}
        </table>
      </div>
    </section>
  );
}

export type StatusPair = {
  n: number | string;
  word: string;
  tone?: "ok" | "bad" | undefined;
  title?: string | undefined;
};

function Word({ pair }: { pair: StatusPair }) {
  return pair.tone ? <span className={`yours-word-${pair.tone}`}>{pair.word}</span> : pair.word;
}

/** A count and word, then an optional second pair and this row's own not-read mark. */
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
    <span className="yours-n1" title={first.title}>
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
      {rest.map((pair) => (
        <span key={pair.word} className="yours-n2" title={pair.title}>
          {pair.tone ? (
            <span className={`yours-word-${pair.tone}`}>
              {pair.n} {pair.word}
            </span>
          ) : (
            `${pair.n} ${pair.word}`
          )}
        </span>
      ))}
      {gap && (
        <span className="yours-n2 yours-n2--gap">
          <GapMark what={gap} selection={selection ?? null} />
        </span>
      )}
    </>
  );
}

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

export type RowProps = {
  icon: IconName;
  tone?: Tone | undefined;
  where: ReactNode;
  strong?: boolean;
  fresh?: ReactNode;
  what: ReactNode;
  detail?: ReactNode;
  status?: ReactNode;
  open?: ReactNode;
  when?: ReactNode;
  className?: string | undefined;
  data?: Record<string, string | undefined>;
};

/** One row in Today's six-column shared grid. */
export function Row(props: RowProps) {
  const { icon, tone, where, strong, fresh, what, detail, status, open, when, className } = props;
  return (
    <div className={className ? `yours-row ${className}` : "yours-row"} {...props.data}>
      {fresh}
      <Tile icon={icon} tone={tone} />
      <span className={strong ? "yours-where yours-where--one" : "yours-where"}>{where}</span>
      <span className="yours-what">
        {what}
        {detail && <small>{detail}</small>}
      </span>
      <span className="yours-status">{status}</span>
      <span className="yours-open">{open}</span>
      <span className="yours-when">{when}</span>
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

const AGE_UNIT_SECONDS: Record<string, number> = { d: 86400, h: 3600, m: 60, s: 1 };

/** Core's ages in seconds; an unknown age stays unknown. */
export function ageInSeconds(age: string | undefined) {
  if (!age || !/^(?:\d+d(?: \d+h)?|\d+[hms])$/.test(age)) return undefined;
  let seconds = 0;
  for (const [, count, unit] of age.matchAll(/(\d+)([dhms])/g))
    seconds += Number(count) * (AGE_UNIT_SECONDS[unit ?? ""] ?? 0);
  return seconds;
}

function span(ms: number): string {
  const minutes = Math.max(1, Math.floor(Math.abs(ms) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export const lengthOf = (from: string, to: number) => span(to - Date.parse(from));

export const relative = (at: string, now: number) => {
  const ms = Date.parse(at) - now;
  return ms > 0 ? `in ${span(ms)}` : `${span(ms)} ago`;
};

/** A time as "in 4h" or "58m ago", exact on hover. */
export function Relative({ at }: { at: string }) {
  const now = useNow();
  return (
    <time dateTime={at} title={dayClock(at)}>
      {relative(at, now)}
    </time>
  );
}

/** A core age, exact on hover when the source time is present. */
export function Ago({ age, since }: { age: string | undefined; since?: string | undefined }) {
  if (!age) return null;
  const one = ageInOneUnit(age);
  return (
    <span {...(since ? { title: dayClock(since) } : {})}>
      {one === "0s" ? "just now" : `${one} ago`}
    </span>
  );
}

/** A deadline takes When's place, with its reason and the age on hover or focus. */
export function Due({
  at,
  tone,
  reason,
  age,
}: {
  at: string;
  tone: "bad" | "warn";
  reason?: string | undefined;
  age?: string | undefined;
}) {
  const now = useNow();
  const words = [`${dayClock(at)}${age ? ` · open ${ageInOneUnit(age)}` : ""}`, reason]
    .filter(Boolean)
    .join(". ");
  return (
    <span
      className="yours-due today-tipped"
      data-tone={tone}
      role="note"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the reason shows on focus as on hover
      tabIndex={0}
      aria-label={`${relative(at, now)}. ${words}`}
      data-tip={words}
    >
      <Icon name="clock" size={12} />
      {Date.parse(at) > now ? relative(at, now) : "due"}
    </span>
  );
}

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
