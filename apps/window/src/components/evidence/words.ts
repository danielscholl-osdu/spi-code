// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  AREAS,
  type AreaName,
  deferredRead,
  type Envelope,
  type ReadRecord,
  type ViewSnapshot,
} from "@spi-code/contracts";
import { clockTime, timeUnit } from "../../time.js";

/** Each sweep area in the words an operator reads. */
export const AREA_NAMES: Readonly<Record<AreaName, string>> = {
  fleet: "Fleet membership",
  github: "GitHub issues and PRs",
  runs: "Workflow runs",
  approvals: "Run approvals",
  lifecycle: "Stack lifecycle runs",
  details: "Run details",
  upstream: "Upstream GitLab",
  radar: "Upstream radar",
  template: "Template",
  auth: "Sign-in",
  security: "Security alerts",
};

type SourceName = AreaName | "history" | "rollout" | "releases" | "ranges";

const SOURCE_NAMES: Readonly<Record<string, string>> = {
  history: "Run history",
  rollout: "Rollout page",
  releases: "Release lines",
  ranges: "Older syncs",
};

/** What each sweep source reads, in the first-sweep list's fixed second column. */
export const SOURCE_READS: Readonly<Record<SourceName, string>> = {
  auth: "gh and glab",
  fleet: "forks, stack and rollout",
  github: "pull requests and checks",
  runs: "main and cascade on each fork",
  approvals: "runs waiting for approval",
  lifecycle: "deploys on the stack repo",
  template: "template revision per fork",
  details: "logs of failed checks",
  upstream: "GitLab master per fork",
  radar: "open merge requests upstream",
  security: "code scanning on each fork",
  history: "two weeks of runs per repository",
  rollout: "template sync on each fork",
  releases: "release PRs and tags",
  ranges: "earlier upstream syncs",
};

export function sourceReads(source: string): string | undefined {
  return Object.hasOwn(SOURCE_READS, source) ? SOURCE_READS[source as SourceName] : undefined;
}

export function sourceName(source: string): string {
  return (AREAS as readonly string[]).includes(source)
    ? AREA_NAMES[source as AreaName]
    : (SOURCE_NAMES[source] ?? source);
}

/** An identifier such as `job_log_char_limit` as words. */
export function plain(identifier: string): string {
  return identifier.replaceAll(/[_-]+/g, " ").trim();
}

const count = (value: number) => value.toLocaleString("en-US");

/** A duration in the largest whole unit: `4 min`, `3 h`, `2 d`. */
export function span(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return timeUnit(minutes, "min");
  const hours = Math.round(minutes / 60);
  return hours < 48 ? timeUnit(hours, "h") : timeUnit(Math.round(hours / 24), "d");
}

export function ago(at: string, now: number): string {
  return now - Date.parse(at) < 60_000 ? "just now" : `${span(now - Date.parse(at))} ago`;
}

/** The same in the sidebar's room: `now`, `4m`, `3h`, `2d`. */
export function age(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days < 7 ? `${days}d` : `${Math.floor(days / 7)}w`;
}

export type EvidenceTone = "fresh" | "warn" | "bad" | "inferred" | "muted";

export function envelopeTone(envelope: Envelope): EvidenceTone {
  if (envelope.state === "failed") return "bad";
  if (["stale", "incomplete", "deferred"].includes(envelope.state)) return "warn";
  if (envelope.state === "unread") return "muted";
  return envelope.inferred === true ? "inferred" : "fresh";
}

const STATE_WORDS: Readonly<Record<Envelope["state"], string>> = {
  fresh: "fresh",
  stale: "stale",
  incomplete: "cut",
  deferred: "put off",
  failed: "read failed",
  unread: "not read yet",
};

export function stateWord(envelope: Envelope): string {
  return STATE_WORDS[envelope.state];
}

/** The short chip text: `fresh · 2 min`, `cut · 40 of 52`, `read failed · showing 25 min old data`. */
export function chipText(envelope: Envelope, now: number): string {
  if (envelope.state === "unread") return "not read yet";
  const { completeness, observedAt } = envelope;
  if (envelope.state === "failed")
    return observedAt === undefined
      ? "read failed · nothing retained"
      : `read failed · showing ${span(now - Date.parse(observedAt))} old data`;
  if (completeness.kind === "cut" && envelope.state !== "deferred")
    return `cut · ${count(completeness.read)} of ${count(completeness.total)}`;
  return observedAt === undefined
    ? stateWord(envelope)
    : `${stateWord(envelope)} · ${span(now - Date.parse(observedAt))}`;
}

/**
 * The row sentence: state, age and completeness in the window's words. A cut gives its read and
 * total, never core's reason text. A last read that says the same age as `sweptAt` is left out.
 */
export function envelopeSentence(envelope: Envelope, now: number, sweptAt?: string): string {
  if (envelope.state === "unread") return "not read yet";
  const { completeness, observedAt } = envelope;
  const cut =
    completeness.kind === "cut"
      ? `${count(completeness.read)} of ${count(completeness.total)} read`
      : "";
  if (envelope.state === "failed") {
    const kept =
      observedAt === undefined ? "nothing retained" : `showing data from ${ago(observedAt, now)}`;
    return cut ? `read failed, ${kept}, ${cut}` : `read failed, ${kept}`;
  }
  const read =
    observedAt === undefined ||
    (sweptAt !== undefined && ago(observedAt, now) === ago(sweptAt, now))
      ? ""
      : `, last read ${ago(observedAt, now)}`;
  if (envelope.state === "incomplete") return `cut${read}, ${cut || "not every item read"}`;
  return `${stateWord(envelope)}${read}, ${cut || "complete"}`;
}

const observedClock = (at: string, now: number) => clockTime(at, { now, hint: false });

const cutRead = ({ completeness }: Exclude<Envelope, { state: "unread" }>) =>
  completeness.kind === "cut"
    ? `${count(completeness.read)} of ${count(completeness.total)} read`
    : undefined;

/**
 * Ruling J in full for a row's hover and accessible name: state, observed time, how long before the
 * sweep ended, and completeness. `logged` is an unread area the sweep's list says it read.
 * `oldest` says the observed time is the oldest read's alone, as when some reads were cached.
 */
export function areaSentence(
  envelope: Envelope,
  sweptAt: string,
  now: number,
  { logged = false, oldest = false }: { logged?: boolean; oldest?: boolean } = {},
): string {
  if (envelope.state === "unread")
    return logged ? "No observation recorded in this snapshot." : "Not read yet, not observed.";
  const { observedAt } = envelope;
  const failed = envelope.state === "failed";
  const state = failed ? "Read failed" : stateWord(envelope);
  const parts = [`${state.charAt(0).toUpperCase()}${state.slice(1)}`];
  if (observedAt === undefined) parts.push("nothing kept", "not observed");
  else {
    const before = Date.parse(sweptAt) - Date.parse(observedAt);
    parts.push(
      `${failed ? "kept data observed" : oldest ? "oldest read observed" : "observed"} ${observedClock(observedAt, now)}`,
      before < 60_000 ? "as the sweep ended" : `${span(before)} before the sweep ended`,
    );
  }
  parts.push(cutRead(envelope) ?? "complete");
  return `${parts.join(", ")}.`;
}

/** What a failed envelope still shows: `showing 09:26`, or `nothing kept`. */
export function keptData(envelope: Envelope, now: number): string {
  return envelope.state !== "unread" && envelope.observedAt !== undefined
    ? `showing ${observedClock(envelope.observedAt, now)}`
    : "nothing kept";
}

/**
 * An observation older than this sweep, by its time: `from 09:29`. `since` is when the sweep began;
 * without it, an observation within five minutes of the sweep's end counts as this sweep's.
 */
export function observedFrom(
  envelope: Envelope,
  sweptAt: string,
  now: number,
  since?: string,
): string | undefined {
  if (envelope.state === "unread" || envelope.observedAt === undefined) return undefined;
  const observed = Date.parse(envelope.observedAt);
  const older =
    since === undefined
      ? Date.parse(sweptAt) - observed > 5 * 60_000
      : observed < Date.parse(since);
  return older ? `from ${observedClock(envelope.observedAt, now)}` : undefined;
}

/**
 * An area's row on the Evidence page without the sweep's list, in one short phrase: its state,
 * then only the facts that carry information. The full sentence is `areaSentence`'s.
 */
export function areaPhrase(
  envelope: Envelope,
  sweptAt: string,
  now: number,
  since?: string,
): string {
  if (envelope.state === "unread") return "not read yet";
  if (envelope.state === "failed") return `failed · ${keptData(envelope, now)}`;
  const from = observedFrom(envelope, sweptAt, now, since);
  const cut = cutRead(envelope);
  return [stateWord(envelope), ...(from ? [from] : []), ...(cut ? [cut] : [])].join(" · ");
}

/**
 * What an area's envelope adds to a sweep source's row, which already says how this sweep read
 * it: when it was last read, and whether the data is stale or retained from an earlier read. An
 * unread area adds nothing. `reused` is what this sweep's read took from an earlier sweep, as the
 * sweep recorded it; the row counts those reads rather than giving the oldest one's age as the
 * source's. A last read that says the same age as `sweptAt`, the sweep the header names, is left
 * out.
 */
export function areaFact(
  envelope: Envelope,
  now: number,
  { reused, sweptAt }: { reused?: ReusedReads | undefined; sweptAt?: string | undefined } = {},
): { text: string; tone?: EvidenceTone } | null {
  if (envelope.state === "unread") return null;
  const { observedAt } = envelope;
  if (envelope.state === "failed")
    return {
      text:
        observedAt === undefined ? "nothing retained" : `showing data from ${ago(observedAt, now)}`,
      tone: "bad",
    };
  const age =
    reused !== undefined
      ? cachedReads(reused)
      : observedAt === undefined ||
          (sweptAt !== undefined && ago(observedAt, now) === ago(sweptAt, now))
        ? undefined
        : `last read ${ago(observedAt, now)}`;
  if (age === undefined) return envelope.state === "stale" ? { text: "stale", tone: "warn" } : null;
  return envelope.state === "stale" ? { text: `stale, ${age}`, tone: "warn" } : { text: age };
}

type ReusedReads = { count: number; total: number };

/** How many of a source's reads were carried over from an earlier sweep. */
export function cachedReads(reused: ReusedReads): string {
  return `${count(reused.count)} of ${count(reused.total)} ${reused.total === 1 ? "read" : "reads"} cached`;
}

const RANK: Readonly<Record<Envelope["state"], number>> = {
  failed: 5,
  deferred: 4,
  incomplete: 3,
  stale: 2,
  unread: 1,
  fresh: 0,
};

/** Sorts the worst envelope first: failed, put off, cut, stale, not read yet, fresh. */
export function byWorst(a: Envelope, b: Envelope): number {
  return RANK[b.state] - RANK[a.state];
}

/** Coarse EV-03: inferred only when there is a source and every one of them is inferred. */
export function everyInferred(envelopes: readonly { inferred?: boolean | undefined }[]): boolean {
  return envelopes.length > 0 && envelopes.every((envelope) => envelope.inferred === true);
}

export type EvidenceSource = { key: string; name: string; envelope: Envelope };

const unreadEnvelope = (source: string): Envelope => ({ source, state: "unread" });

/**
 * One envelope per supplemental source: its worst read, inferred only when every read of it is.
 */
export function bySource(
  entries: readonly { envelope?: Envelope | undefined }[],
): Map<string, Envelope> {
  const sources = new Map<string, Envelope>();
  for (const { envelope } of entries) {
    if (!envelope) continue;
    const held = sources.get(envelope.source);
    if (!held) {
      sources.set(envelope.source, envelope);
      continue;
    }
    const worst = byWorst(envelope, held) < 0 ? envelope : held;
    const inferred = held.inferred === true && envelope.inferred === true;
    sources.set(
      envelope.source,
      worst.state === "unread" || (worst.inferred === true) === inferred
        ? worst
        : { ...worst, inferred },
    );
  }
  return sources;
}

/**
 * Every source a sweep draws from, once each: the eleven areas in order (an area the
 * snapshot omits reads as not read yet, and an item read worse than its area wins), then each
 * collector outside the areas.
 */
export function sweepSources(
  snapshot: Pick<ViewSnapshot, "areas" | "provenance"> & { readonly reads?: readonly ReadRecord[] },
): EvidenceSource[] {
  const extra = bySource(snapshot.provenance);
  const areas = AREAS.map((area) => {
    const own = snapshot.areas.find((entry) => entry.area === area)?.envelope;
    const item = extra.get(area);
    extra.delete(area);
    const worst =
      own && item ? (byWorst(item, own) < 0 ? item : own) : (own ?? item ?? unreadEnvelope(area));
    // Snapshots saved before "deferred" was a state call a source the budget put off failed.
    const failures = snapshot.reads?.filter((read) => read.area === area && read.failure) ?? [];
    const putOff = worst.state === "failed" && worst.observedAt && failures.length > 0;
    const envelope: Envelope =
      putOff && failures.every(deferredRead) ? { ...worst, state: "deferred" } : worst;
    return { key: area, name: AREA_NAMES[area], envelope };
  });
  return [
    ...areas,
    ...[...extra].map(([source, envelope]) => ({
      key: source,
      name: sourceName(source),
      envelope,
    })),
  ];
}

const SEVERITY: Readonly<Record<EvidenceTone, number>> = {
  fresh: 0,
  inferred: 1,
  muted: 2,
  warn: 3,
  bad: 4,
};

/** The worst tone; `inferred` only when every envelope is inferred. */
export function worstTone(envelopes: readonly Envelope[]): EvidenceTone {
  if (envelopes.length === 0) return "muted";
  const inferred = everyInferred(envelopes);
  return envelopes.reduce<EvidenceTone>((worst, envelope) => {
    const tone = envelopeTone(envelope);
    const next = tone === "inferred" && !inferred ? "fresh" : tone;
    return SEVERITY[next] > SEVERITY[worst] ? next : worst;
  }, "fresh");
}

const SUPPLEMENTAL_WORDS: Readonly<Record<Envelope["state"], string>> = {
  fresh: "fresh",
  failed: "read failed",
  incomplete: "incomplete",
  deferred: "put off",
  stale: "stale",
  unread: "not read yet",
};

const isArea = (source: string) => (AREAS as readonly string[]).includes(source);

/**
 * The sweep Evidence's state sentence and the worst tone across the sweep's sources. The counts
 * are of the eleven areas; a source outside them that is not fresh is named on its own. When
 * and next are the header's and the top row's to say.
 */
export function sweepLine({ sources }: { sources: readonly Envelope[] }): {
  text: string;
  tone: EvidenceTone;
} {
  const areas = sources.filter((envelope) => isArea(envelope.source));
  const tally = (state: Envelope["state"]) =>
    areas.filter((envelope) => envelope.state === state).length;
  const counts = [
    [tally("failed"), "failed"],
    [tally("deferred"), "put off"],
    [tally("incomplete"), "incomplete"],
    [tally("stale"), "stale"],
    [tally("unread"), "not read yet"],
  ] as const;
  const supplemental = sources
    .filter((envelope) => !isArea(envelope.source) && envelope.state !== "fresh")
    .sort(byWorst);
  const inferred = everyInferred(sources);
  const parts: string[] = [];
  for (const [n, word] of counts) {
    if (n === 0) continue;
    parts.push(parts.length === 0 ? `${n} ${n === 1 ? "area" : "areas"} ${word}` : `${n} ${word}`);
  }
  for (const envelope of supplemental) {
    const name = sourceName(envelope.source);
    parts.push(
      `${name.charAt(0).toLowerCase()}${name.slice(1)} ${SUPPLEMENTAL_WORDS[envelope.state]}`,
    );
  }
  if (parts.length === 0 && !inferred) parts.push("all fresh");
  if (inferred) parts.push("inferred");
  return { text: parts.join(" · "), tone: worstTone(sources) };
}

/**
 * One count per affected source, toned by the worst: failed is bad; put off, cut, incomplete or stale is
 * warn; only unread areas are muted; all fresh is fresh, or inferred when every source is.
 */
export function freshnessGlyph({ sources }: { sources: readonly Envelope[] }): {
  /** What is wrong or inferred; empty when every area was read. */
  detail: string;
  tone: EvidenceTone;
} {
  const counts = { failed: 0, "put off": 0, incomplete: 0, stale: 0 };
  let unread = 0;
  for (const envelope of sources) {
    if (envelope.state === "failed") counts.failed++;
    else if (envelope.state === "unread") unread++;
    else if (envelope.state === "deferred") counts["put off"]++;
    else if (envelope.completeness.kind === "cut" || envelope.state === "incomplete")
      counts.incomplete++;
    else if (envelope.state === "stale") counts.stale++;
  }
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const parts = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([word, count]) => `${count} ${word}`);
  if (unread > 0) parts.push(`${unread} not read yet`);
  const gaps = parts.join(", ");
  const inferred = everyInferred(sources);
  return {
    detail: [gaps, inferred ? "inferred" : ""].filter(Boolean).join(" · "),
    tone:
      counts.failed > 0
        ? "bad"
        : total > 0
          ? "warn"
          : unread > 0
            ? "muted"
            : inferred
              ? "inferred"
              : "fresh",
  };
}
