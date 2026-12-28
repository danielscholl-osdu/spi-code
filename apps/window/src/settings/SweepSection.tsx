// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Envelope, SweepSourceProgress, SweepStatus } from "@spi-code/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { useStore } from "zustand";
import { plain, sourceName, sweepSources } from "../components/evidence/words.js";
import { Icon } from "../components/icons/Icon.js";
import { SettingsSweepNow } from "../components/sweep/SweepNow.js";
import { duration } from "../components/sweep/words.js";
import { watchStore } from "../store/watch.js";
import { clockTime, timeUnit } from "../time.js";
import "./sweep-section.css";

type Cadence = keyof SweepStatus["schedule"];

/** What a sweep reads, grouped by how often each source is due, in the decision's order. */
export const SWEEP_READS: readonly { sources: readonly string[]; cadence: Cadence }[] = [
  {
    sources: ["auth", "fleet", "github", "runs", "approvals", "lifecycle", "template", "details"],
    cadence: "sweepMs",
  },
  { sources: ["upstream", "radar"], cadence: "gitlabMs" },
  { sources: ["security"], cadence: "securityMs" },
  { sources: ["releases"], cadence: "releasesMs" },
];

const HOUR = 3_600_000;
const GITLAB: ReadonlySet<string> = new Set(["upstream", "radar"]);

function every(ms: number): string {
  if (ms === HOUR) return "Every hour";
  if (ms % HOUR === 0) return `Every ${timeUnit(ms / HOUR, "h")}`;
  return `Every ${timeUnit(Math.round(ms / 60_000), "min")}`;
}

/** setTimeout's longest delay; a longer one fires at once. */
const LONGEST_DELAY = 2_147_483_647;

/**
 * The wall clock, read on every render; the timers re-render every 15 s and at each shown future
 * time while the host is quiet, so no time stays on screen as a promise once it has passed.
 */
function useClock(deadlines: readonly (string | null | undefined)[]): number {
  const [, setTick] = useState(() => Date.now());
  const key = deadlines.join("|");
  useEffect(() => {
    const times = key
      .split("|")
      .map((at) => Date.parse(at))
      .filter(Number.isFinite);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      const current = Date.now();
      setTick(current);
      const ahead = times.filter((at) => at > current);
      if (ahead.length > 0)
        timer = setTimeout(arm, Math.min(Math.min(...ahead) - current, LONGEST_DELAY));
    };
    arm();
    const tick = setInterval(() => setTick(Date.now()), 15_000);
    return () => {
      clearInterval(tick);
      clearTimeout(timer);
    };
  }, [key]);
  return Date.now();
}

export type SourceStanding = {
  tone: "ok" | "warn" | "bad";
  /** The words after the name; none for a healthy source. */
  text?: string;
  /** Hover and focus: a healthy source's read time, else the host's reason when there is one. */
  title?: string;
};

/**
 * How one source stands in the Sources card, from its envelope in the snapshot, the last sweep's
 * progress for it and the host's deferrals. A source with no read never claims one.
 */
export function sourceStanding({
  source,
  envelope,
  progress,
  deferral,
  intervalMs,
  now,
}: {
  source: string;
  envelope: Envelope | undefined;
  progress: SweepSourceProgress | undefined;
  deferral: string | undefined;
  intervalMs: number | undefined;
  now: number;
}): SourceStanding {
  const at = (time: string) => clockTime(time, { now, hint: false });
  const why = (reason: string | undefined) => (reason ? { title: reason } : {});
  if (progress?.state === "failed" && progress.code === "signin")
    return {
      tone: "bad",
      text: `${source === "auth" ? "" : GITLAB.has(source) ? "glab " : "gh "}signed out`,
      ...why(progress.reason),
    };
  const reason =
    progress?.state === "failed"
      ? progress.reason
      : progress?.state === "cut"
        ? (progress.failure ?? progress.reason)
        : undefined;
  if (envelope?.state === "failed")
    return envelope.observedAt
      ? { tone: "bad", text: `failed · showing ${at(envelope.observedAt)}`, ...why(reason) }
      : { tone: "bad", text: "failed · nothing kept", ...why(reason) };
  if (deferral !== undefined)
    return /\bbudget\b/.test(plain(deferral))
      ? { tone: "warn", text: "waits for budget", title: plain(deferral) }
      : { tone: "warn", text: "waits for next sweep", title: plain(deferral) };
  if (!envelope || envelope.state === "unread") return { tone: "warn", text: "not read yet" };
  if (envelope.state === "deferred")
    return { tone: "warn", text: "waits for next sweep", ...why(reason) };
  if (envelope.state === "incomplete")
    return {
      tone: "warn",
      text: "read in part",
      ...why(
        reason ??
          (envelope.completeness.kind === "cut" ? plain(envelope.completeness.reason) : undefined),
      ),
    };
  const observedAt = envelope.observedAt as string;
  if (intervalMs !== undefined && now - Date.parse(observedAt) > 2 * intervalMs)
    return { tone: "warn", text: `last read ${at(observedAt)}` };
  return { tone: "ok", title: `Read ${at(observedAt)}` };
}

function Tile({
  label,
  value,
  sub,
  tone,
  title,
  name,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  tone?: "warn" | "bad" | undefined;
  title?: string | undefined;
  name: string;
}) {
  return (
    <div className="sweep-tile" data-tile={name} title={title}>
      <span className="sweep-tile-label">{label}</span>
      <span className="sweep-tile-value" data-tone={tone === "warn" ? tone : undefined}>
        {value}
      </span>
      {sub && (
        <span className="sweep-tile-sub" data-tone={tone}>
          {sub}
        </span>
      )}
    </div>
  );
}

function CircleX() {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="12" r="10" />
      <path d="m15 9-6 6M9 9l6 6" />
    </svg>
  );
}

/**
 * Settings → Sweep: the schedule as three tiles under one action, and each source by how often it
 * is read, with only its exceptions said inline. Cadences are fixed.
 */
export function SweepSection({
  store = watchStore,
  onViewSweep,
  onOpenReadiness,
}: {
  store?: typeof watchStore;
  onViewSweep(): void;
  onOpenReadiness(): void;
}) {
  const sweep = useStore(store, (state) => state.sweep);
  const progress = useStore(store, (state) => state.progress);
  const completed = useStore(store, (state) => state.completed);
  const snapshot = useStore(store, (state) => state.snapshot);
  const setup = useStore(store, (state) => state.setup);
  const now = useClock([sweep?.nextSweepAt, sweep?.resetAt]);
  const last = sweep?.lastSweep ?? null;
  const running = progress?.outcome === "running";
  const watchReady = !!setup?.watchReady;
  const next =
    watchReady && !running && sweep?.nextSweepAt && Date.parse(sweep.nextSweepAt) > now
      ? sweep.nextSweepAt
      : null;
  // The last sweep's own progress: still current, or kept as completed once the next one starts.
  const ended = last ? [progress, completed].find((entry) => entry?.sweep === last.sweep) : null;
  const failures =
    ended?.sources.filter(
      (source) =>
        source.state === "failed" || (source.state === "cut" && !!source.incomplete.failed),
    ).length ?? 0;
  const problem = !last
    ? null
    : last.outcome === "failed" && last.code === "save"
      ? "Not saved"
      : last.outcome !== "committed"
        ? "Stopped"
        : failures > 0
          ? `${failures} ${failures === 1 ? "source" : "sources"} failed`
          : null;
  const reset = sweep?.resetAt && Date.parse(sweep.resetAt) > now ? sweep.resetAt : null;
  const remaining = sweep?.remaining ?? null;
  const budget = remaining !== null && (!sweep?.resetAt || reset !== null) ? remaining : null;
  const floor = sweep?.floor;
  const low = budget !== null && floor !== undefined && budget < floor;
  const clock = (at: string) => <time dateTime={at}>{clockTime(at, { now, hint: false })}</time>;
  const envelopes = new Map(
    snapshot ? sweepSources(snapshot.body).map(({ key, envelope }) => [key, envelope]) : [],
  );
  const deferrals = new Map(sweep?.deferredAreas.map(({ area, reason }) => [area, reason]));
  const rows = new Map<number | Cadence, string[]>();
  for (const { sources, cadence } of SWEEP_READS) {
    const key = sweep ? sweep.schedule[cadence] : cadence;
    rows.set(key, [...(rows.get(key) ?? []), ...sources]);
  }
  const ordered = [...rows].sort(([a], [b]) =>
    typeof a === "number" && typeof b === "number" ? a - b : 0,
  );
  return (
    <div className="sweep-section">
      <section aria-labelledby="sweep-schedule">
        <div className="sweep-section-head">
          <h2 id="sweep-schedule">Schedule</h2>
          <SettingsSweepNow
            store={store}
            onViewSweep={onViewSweep}
            onOpenReadiness={onOpenReadiness}
          />
        </div>
        <div className="sweep-tiles">
          <Tile
            name="last"
            label="Last sweep"
            value={last ? clock(last.endedAt) : "—"}
            sub={problem}
            tone={problem ? "bad" : undefined}
            title={
              last
                ? `Took ${duration(Date.parse(last.endedAt) - Date.parse(last.startedAt))}`
                : "None yet"
            }
          />
          {next && (
            <Tile
              name="next"
              label="Next sweep"
              value={clock(next)}
              title="Also after wake if due"
            />
          )}
          <Tile
            name="budget"
            label="GitHub budget"
            value={budget !== null ? budget.toLocaleString("en-US") : "—"}
            tone={low ? "warn" : undefined}
            sub={
              budget === null ? null : low ? (
                <>
                  below {floor?.toLocaleString("en-US")} · reads wait
                  {reset && <> until {clock(reset)}</>}
                </>
              ) : (
                <>points{reset && <> · resets {clock(reset)}</>}</>
              )
            }
          />
        </div>
      </section>
      <section aria-labelledby="sweep-sources">
        <div className="sweep-section-head">
          <h2 id="sweep-sources">Sources</h2>
        </div>
        <ul className="sweep-cadences">
          {ordered.map(([key, sources]) => (
            <li key={key} className="sweep-cadence">
              <span className="sweep-cadence-label">
                {typeof key === "number" ? every(key) : "—"}
              </span>
              <span className="sweep-cadence-sources">
                {sources.map((source, index) => {
                  const cadence = SWEEP_READS.find((group) => group.sources.includes(source));
                  const standing = sourceStanding({
                    source,
                    envelope: envelopes.get(source),
                    progress: ended?.sources.find((entry) => entry.source === source),
                    deferral: deferrals.get(source),
                    intervalMs: cadence && sweep ? sweep.schedule[cadence.cadence] : undefined,
                    now,
                  });
                  return (
                    <span key={source} className="sweep-source-item">
                      <span
                        className="sweep-source"
                        data-source={source}
                        data-tone={standing.tone}
                        role="note"
                        // biome-ignore lint/a11y/noNoninteractiveTabindex: the read time and the host's reason show on focus as on hover
                        tabIndex={0}
                        data-tip={standing.title}
                        aria-label={`${sourceName(source)}${standing.text ? ` · ${standing.text}` : ""}${standing.title ? `. ${standing.title}` : ""}`}
                      >
                        {standing.tone === "bad" ? (
                          <CircleX />
                        ) : standing.tone === "warn" ? (
                          <Icon name="alert" size={13} stroke={2} />
                        ) : null}
                        {sourceName(source)}
                        {standing.text && (
                          <span className="sweep-source-note">· {standing.text}</span>
                        )}
                      </span>
                      {index < sources.length - 1 && (
                        <span className="sweep-source-dot" aria-hidden="true">
                          ·
                        </span>
                      )}
                    </span>
                  );
                })}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
