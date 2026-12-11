// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

// Five-field cron as GitHub Actions reads it: UTC, with day-of-month and
// day-of-week OR'ed when both are restricted.
export interface Cron {
  text: string;
  minutes: number[];
  hours: number[];
  dom?: Set<number>;
  months?: Set<number>;
  dow?: Set<number>;
}

const DAY_NAMES = Object.freeze(["sun", "mon", "tue", "wed", "thu", "fri", "sat"]);
const MONTH_NAMES = Object.freeze([
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
]);

function value(token: string, names?: readonly string[], base = 0): number {
  const named = names?.indexOf(token.toLowerCase()) ?? -1;
  return named >= 0 ? named + base : Number(token);
}

function field(
  text: string,
  min: number,
  max: number,
  names?: readonly string[],
  base = 0,
): number[] | undefined {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const [range = "", stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) return undefined;
    let lo = min;
    let hi = max;
    if (range !== "*") {
      const [a = "", b] = range.split("-");
      lo = value(a, names, base);
      hi = b === undefined ? (stepText === undefined ? lo : max) : value(b, names, base);
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi)
      return undefined;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return [...out].sort((a, b) => a - b);
}

export function parseCron(text: string): Cron | undefined {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const [m = "", h = "", dom = "", mon = "", dow = ""] = parts;
  const minutes = field(m, 0, 59);
  const hours = field(h, 0, 23);
  const doms = field(dom, 1, 31);
  const months = field(mon, 1, 12, MONTH_NAMES, 1);
  const dows = field(dow, 0, 7, DAY_NAMES)?.map((d) => d % 7);
  if (!minutes || !hours || !doms || !months || !dows) return undefined;
  return {
    text,
    minutes,
    hours,
    ...(dom === "*" ? {} : { dom: new Set(doms) }),
    ...(mon === "*" ? {} : { months: new Set(months) }),
    ...(dow === "*" ? {} : { dow: new Set(dows) }),
  };
}

// Whether the cron fires on the UTC day that starts at `dayStart`.
export function firesOn(cron: Cron, dayStart: number): boolean {
  const d = new Date(dayStart);
  if (cron.months && !cron.months.has(d.getUTCMonth() + 1)) return false;
  const byDom = cron.dom?.has(d.getUTCDate());
  const byDow = cron.dow?.has(d.getUTCDay());
  if (cron.dom && cron.dow) return !!(byDom || byDow);
  if (cron.dom) return !!byDom;
  if (cron.dow) return !!byDow;
  return true;
}

// The first time the cron fires on that UTC day, or undefined.
export function firstFire(cron: Cron, dayStart: number): number | undefined {
  if (!firesOn(cron, dayStart)) return undefined;
  return dayStart + ((cron.hours[0] ?? 0) * 60 + (cron.minutes[0] ?? 0)) * 60_000;
}

const DAY_MS = 86_400_000;

export function nextFire(crons: readonly Cron[], now: Date): number | undefined {
  const today = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
  for (let i = 0; i < 9; i++) {
    const day = today + i * DAY_MS;
    const times = crons
      .filter((c) => firesOn(c, day))
      .flatMap((c) => c.hours.flatMap((h) => c.minutes.map((m) => day + (h * 60 + m) * 60_000)))
      .filter((t) => t > now.getTime())
      .sort((a, b) => a - b);
    if (times[0] !== undefined) return times[0];
  }
  return undefined;
}

// Every fire time in [from, to), oldest first.
export function firesBetween(crons: readonly Cron[], from: number, to: number): number[] {
  const out: number[] = [];
  for (let day = Math.floor(from / DAY_MS) * DAY_MS; day < to; day += DAY_MS) {
    for (const c of crons) {
      if (!firesOn(c, day)) continue;
      for (const h of c.hours)
        for (const m of c.minutes) {
          const t = day + (h * 60 + m) * 60_000;
          if (t >= from && t < to) out.push(t);
        }
    }
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

const SHORT = Object.freeze(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
const MONTHS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);

/** The wall clock in an IANA zone: weekday (0 is Sunday), "Tue 3 Nov" and "22:00". */
export function wallClock(t: number, timeZone: string) {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone, year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", hourCycle: "h23",
  });
  const part = Object.fromEntries(
    format.formatToParts(t).map(({ type, value }) => [type, Number(value)]),
  ) as Record<"year" | "month" | "day" | "hour" | "minute", number>;
  const weekday = new Date(Date.UTC(part.year, part.month - 1, part.day)).getUTCDay();
  return {
    weekday,
    hour: part.hour,
    date: `${SHORT[weekday]} ${part.day} ${MONTHS[part.month - 1]}`,
    clock: `${String(part.hour).padStart(2, "0")}:${String(part.minute).padStart(2, "0")}`,
  };
}

// Weekdays as a reader says them: "Sun–Thu", "Mon, Wed".
function dayNames(days: readonly number[]): string {
  const set = [...new Set(days)].sort((a, b) => a - b);
  for (let r = 0; r < 7 && set.length >= 3; r++) {
    const run = set.map((d) => (d - r + 7) % 7).sort((a, b) => a - b);
    if (run.every((d, i) => d === (run[0] as number) + i)) {
      const lo = ((run[0] as number) + r) % 7;
      const hi = ((run[run.length - 1] as number) + r) % 7;
      return `${SHORT[lo]}\u2013${SHORT[hi]}`;
    }
  }
  return set.map((d) => SHORT[d]).join(", ");
}

// "nightly 02:00", "Sun–Thu 22:00" in the zone, from the week up to `now`. The crons are
// fixed in UTC, so a daylight-time change in that week keeps the newest fire's local time.
// Undefined when the crons say no single time.
export function cadence(crons: readonly Cron[], now: Date, timeZone: string): string | undefined {
  const at = firesBetween(crons, now.getTime() - 7 * DAY_MS, now.getTime() + 1);
  const times = new Set(at.map((t) => t % DAY_MS));
  const newest = at.at(-1);
  if (newest === undefined || times.size !== 1 || crons.some((c) => c.dom || c.months)) return undefined;
  const { clock, hour } = wallClock(newest, timeZone);
  const days = new Set(at.map((t) => wallClock(t, timeZone).weekday));
  if (days.size < 7) return `${dayNames([...days])} ${clock}`;
  return `${hour >= 18 || hour < 6 ? "nightly" : "daily"} ${clock}`;
}

export function toCrons(texts: readonly string[] | undefined): Cron[] {
  return (texts ?? []).flatMap((t) => {
    const c = parseCron(t);
    return c ? [c] : [];
  });
}

export interface ScheduleSlot {
  at?: string;
  services: string[];
  reason?: "not-read" | "manual-only";
}

/**
 * The next shared schedule slot. A fork with an unread or invalid workflow is
 * omitted; a proved manual-only workflow has no time and cannot add an opener.
 */
export function nextScheduleSlot(
  schedules: readonly { service: string; crons?: readonly string[] }[],
  now: Date,
): ScheduleSlot {
  const slots = schedules.flatMap(({ service, crons }) => {
    if (crons === undefined) return [];
    const parsed = toCrons(crons);
    if (parsed.length !== crons.length) return [];
    const at = nextFire(parsed, now);
    return at === undefined ? [] : [{ service, at }];
  });
  const first = Math.min(...slots.map(({ at }) => at));
  if (!Number.isFinite(first)) {
    const allManual = schedules.length > 0 && schedules.every(({ crons }) => crons?.length === 0);
    return { services: [], ...(allManual ? { reason: "manual-only" as const } : { reason: "not-read" as const }) };
  }
  return {
    at: new Date(first).toISOString(),
    services: slots.filter(({ at }) => at === first).map(({ service }) => service),
  };
}
