// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type EnvTextParts, timeUnit, when } from "@spi-code/contracts";
import type React from "react";
import { Fragment } from "react";
import { useNow } from "./components/evidence/useNow.js";

export { timeUnit, when };

export interface ClockOptions {
  /** The moment the time is read against; a later time gets a relative hint. */
  now?: number;
  /** An IANA zone; the window's own zone when absent. */
  timeZone?: string;
  /** False leaves out the relative hint, for copy that already says when. */
  hint?: boolean;
}

const formats = new Map<string, Intl.DateTimeFormat>();

function fields(date: Date, timeZone: string | undefined) {
  const key = timeZone ?? "";
  let format = formats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat("en-GB", {
      ...(timeZone ? { timeZone } : {}),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formats.set(key, format);
  }
  const part = Object.fromEntries(
    format.formatToParts(date).map(({ type, value }) => [type, value]),
  );
  return {
    day: `${part.year}-${part.month}-${part.day}`,
    date: `${part.month}-${part.day}`,
    clock: `${part.hour}:${part.minute}`,
  };
}

export function until(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return timeUnit(minutes, "min");
  if (minutes < 48 * 60) {
    const rest = minutes % 60;
    return `${timeUnit(Math.floor(minutes / 60), "h")}${rest > 0 ? ` ${timeUnit(rest, "min")}` : ""}`;
  }
  return timeUnit(Math.round(minutes / (24 * 60)), "d");
}

/**
 * The window's one reading of a time: a local 24-hour clock time, `MM-DD` first when it falls on
 * another day than `now`, and a relative hint when it is still to come: `09:36 (in 32 min)`.
 */
export function clockTime(at: string | number | Date, options: ClockOptions = {}): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return typeof at === "string" ? at : "";
  const now = options.now ?? Date.now();
  const time = fields(date, options.timeZone);
  const today = fields(new Date(now), options.timeZone);
  const text = time.day === today.day ? time.clock : `${time.date} ${time.clock}`;
  const ahead = date.getTime() - now;
  return ahead > 0 && options.hint !== false ? `${text} (in ${until(ahead)})` : text;
}

/** {@link when} in a `time` element whose `datetime` keeps the ISO value. */
export function When({ at }: { at: string }) {
  const now = useNow();
  return <time dateTime={at}>{when(at, { now })}</time>;
}

const days = new Map<string, Intl.DateTimeFormat>();

/** A day as a date line reads it, with no clock: `Friday 6 Nov`. */
export function dayLine(at: string | number | Date, options: Pick<ClockOptions, "timeZone"> = {}) {
  const key = options.timeZone ?? "";
  let format = days.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat("en-GB", {
      ...(options.timeZone ? { timeZone: options.timeZone } : {}),
      weekday: "long",
      day: "numeric",
      month: "short",
    });
    days.set(key, format);
  }
  return format.format(new Date(at));
}

const dayClocks = new Map<string, Intl.DateTimeFormat>();

/** A weekday and a clock time, as a deadline chip reads it: `Tue 02:00`. */
export function dayClock(at: string | number | Date, options: Pick<ClockOptions, "timeZone"> = {}) {
  const key = options.timeZone ?? "";
  let format = dayClocks.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat("en-GB", {
      ...(options.timeZone ? { timeZone: options.timeZone } : {}),
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    dayClocks.set(key, format);
  }
  return format.format(new Date(at));
}

let monthDays: Intl.DateTimeFormat | undefined;

/** The day alone, as a card's line reads it: `today`, else `24 Nov`. */
export function monthDay(at: string, now: number) {
  const day = (when: string | number) => fields(new Date(when), undefined).day;
  if (day(at) === day(now)) return "today";
  monthDays ??= new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
  return monthDays.format(new Date(at));
}

const dayDates = new Map<string, Intl.DateTimeFormat>();

/** A weekday, a date and a clock time, as a past moment reads on hover: `Wed 9 Dec, 09:20`. */
export function dayDateClock(
  at: string | number | Date,
  options: Pick<ClockOptions, "timeZone"> = {},
) {
  const key = options.timeZone ?? "";
  let format = dayDates.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat("en-GB", {
      ...(options.timeZone ? { timeZone: options.timeZone } : {}),
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    dayDates.set(key, format);
  }
  const part = Object.fromEntries(
    format.formatToParts(new Date(at)).map(({ type, value }) => [type, value]),
  );
  return `${part.weekday} ${part.day} ${part.month}, ${part.hour}:${part.minute}`;
}

const weekdays = new Map<string, Intl.DateTimeFormat>();

/** A day as a column heading reads it: `Thu 12`. */
export function shortDay(at: string | number | Date, options: Pick<ClockOptions, "timeZone"> = {}) {
  const key = options.timeZone ?? "";
  let format = weekdays.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat("en-GB", {
      ...(options.timeZone ? { timeZone: options.timeZone } : {}),
      weekday: "short",
      day: "numeric",
    });
    weekdays.set(key, format);
  }
  return format.format(new Date(at));
}

/** A calendar date, `2026-11-12`, as a column heading and a date line read it, in no zone. */
export const dateNames = (date: string) => ({
  short: shortDay(date, { timeZone: "UTC" }),
  long: dayLine(date, { timeZone: "UTC" }),
});

/** A visible time: {@link clockTime} in a `time` element whose `datetime` keeps the ISO value. */
export function Time({
  at,
  now,
  className,
  hint,
}: {
  at: string | number | Date;
  now?: number | undefined;
  className?: string | undefined;
  hint?: boolean | undefined;
}) {
  const tick = useNow();
  const dateTime = typeof at === "string" ? at : new Date(at).toISOString();
  return (
    <time className={className} dateTime={dateTime}>
      {clockTime(at, { now: now ?? tick, ...(hint === false ? { hint } : {}) })}
    </time>
  );
}

// A standalone instant: bounded by whitespace, brackets or quotes, or by closing punctuation at the
// end of a word, never inside an identifier or a URL.
const instant =
  /(?<=^|[\s([{"'])(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?=$|[\s)\]}"']|[.,;:!?](?:$|[\s)\]}"']))/g;

function valid(match: RegExpMatchArray): boolean {
  const [y, mo, d, h, mi, sec] = match.slice(1, 7).map((field) => Number(field ?? 0));
  const day = new Date(Date.UTC(y ?? 0, (mo ?? 0) - 1, d));
  return (
    day.getUTCMonth() === (mo ?? 0) - 1 &&
    day.getUTCDate() === d &&
    (h ?? 24) < 24 &&
    (mi ?? 60) < 60 &&
    (sec ?? 60) < 60 &&
    !Number.isNaN(Date.parse(match[0]))
  );
}

function instants(text: string): RegExpMatchArray[] {
  return [...text.matchAll(instant)].filter(valid);
}

/** The standalone ISO instants in composed text, as {@link TimedText} finds them. */
export function instantsIn(text: string): number[] {
  return instants(text).map(([iso]) => Date.parse(iso));
}

/** {@link TimedText} as a plain string, for an accessible name or a title. */
export function timedText(text: string, options: ClockOptions = {}): string {
  let out = "";
  let last = 0;
  for (const match of instants(text)) {
    out += text.slice(last, match.index) + clockTime(match[0], options);
    last = (match.index ?? 0) + match[0].length;
  }
  return out + text.slice(last);
}

/** The words {@link WhenText} draws, as plain text. */
export function whenText(text: string, now: number): string {
  let out = "";
  let last = 0;
  for (const match of instants(text)) {
    out += text.slice(last, match.index) + when(match[0], { now });
    last = (match.index ?? 0) + match[0].length;
  }
  return out + text.slice(last);
}

function whenParts(text: string, now: number, key: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const match of instants(text)) {
    parts.push(
      text.slice(last, match.index),
      <time key={`${key}:${match.index}`} dateTime={match[0]}>
        {when(match[0], { now })}
      </time>,
    );
    last = (match.index ?? 0) + match[0].length;
  }
  if (last === 0) return [text];
  parts.push(text.slice(last));
  return parts;
}

/** Composed text with each standalone ISO instant on the one clock, read against `now`. */
export function WhenText({
  text,
  parts,
  now,
}: {
  text: string;
  parts?: EnvTextParts | undefined;
  now: number;
}) {
  if (!parts) return <>{whenParts(text, now, "text")}</>;
  return parts.map((part, index) => {
    const content = whenParts(typeof part === "string" ? part : part.text, now, String(index));
    return typeof part === "string" ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: core's text parts never reorder.
      <Fragment key={index}>{content}</Fragment>
    ) : (
      // biome-ignore lint/suspicious/noArrayIndexKey: core's text parts never reorder.
      <span className="env-result-word" data-tone={part.tone} key={index}>
        {content}
      </span>
    );
  });
}

/** Text another layer composed, with each standalone ISO instant in it read through {@link Time}. */
export function TimedText({ text, hint }: { text: string; hint?: boolean | undefined }) {
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const match of instants(text)) {
    parts.push(text.slice(last, match.index), <Time key={match.index} at={match[0]} hint={hint} />);
    last = (match.index ?? 0) + match[0].length;
  }
  if (last === 0) return text;
  parts.push(text.slice(last));
  return <>{parts}</>;
}
