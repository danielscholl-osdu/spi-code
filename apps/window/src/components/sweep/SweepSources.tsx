// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Envelope, SweepProgress, SweepSourceProgress } from "@spi-code/contracts";
import type { ReactNode } from "react";
import { sourceName, sourceReads } from "../evidence/words.js";
import {
  at,
  duration,
  failedCount,
  outcomeLine,
  readinessCanFix,
  type SourceOutcome,
  sourceOutcome,
  sweepEnd,
} from "./words.js";
import "./sweep.css";

const GITLAB_SOURCES: ReadonlySet<string> = new Set(["upstream", "radar", "ranges"]);

function outcomeOf(
  progress: SweepProgress,
  source: SweepSourceProgress,
  now: number,
  last: Envelope | undefined,
): SourceOutcome {
  const stoppedHere =
    progress.outcome === "failed" &&
    progress.source === source.source &&
    (source.state === "reading" || source.state === "throttled");
  return stoppedHere
    ? { mark: "✕", tone: "bad", text: "failed", why: progress.failure, code: progress.code }
    : sourceOutcome(source, now, last);
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function Outcome({ outcome, now }: { outcome: SourceOutcome; now: number }) {
  return (
    <>
      {outcome.text}
      {outcome.after && (
        <>
          {" · "}
          <span className="sweep-after">
            after <time dateTime={outcome.after}>{at(outcome.after, now)}</time>
          </span>
        </>
      )}
    </>
  );
}

/**
 * One sweep's sources in sweep order: the meta line, a throttle notice, one bar segment per source,
 * and a row each with its mark, name, what it reads and how it went. Today shows it on first
 * launch; Evidence shows the same list for a later sweep, with each source's `fact` after its
 * outcome and its `envelope`, so a source not due this sweep shows how its last read went.
 * `describe` rewrites a row's outcome, and its `title` becomes the row's hover and accessible name.
 */
export function SweepSources({
  progress,
  now,
  meta = true,
  onOpenSettings,
  fact,
  envelope,
  describe,
  split = false,
}: {
  progress: SweepProgress;
  now: number;
  meta?: boolean;
  onOpenSettings: () => void;
  fact?: ((source: string) => ReactNode) | undefined;
  envelope?: ((source: string) => Envelope | undefined) | undefined;
  describe?:
    | ((
        source: SweepSourceProgress,
        outcome: SourceOutcome,
      ) => { outcome: SourceOutcome; title?: string | undefined })
    | undefined;
  /**
   * Heads the sources this sweep read apart from those it did not; a first sweep keeps one list in
   * sweep order.
   */
  split?: boolean;
}) {
  const end = sweepEnd(progress, now);
  const running = progress.outcome === "running";
  const stopped = progress.outcome === "failed";
  const failures = failedCount(progress);
  const throttled = running
    ? progress.sources
        .flatMap((source) => (source.state === "throttled" ? [source] : []))
        .sort((a, b) => Date.parse(a.resumeAt) - Date.parse(b.resumeAt))[0]
    : undefined;
  const rows = progress.sources.map((source) => {
    const outcome = outcomeOf(progress, source, end, envelope?.(source.source));
    return { source, ...(describe?.(source, outcome) ?? { outcome }) };
  });
  const row = ({ source, outcome, title }: (typeof rows)[number]) => {
    const failed = outcome.tone === "bad";
    const signin = failed && readinessCanFix(outcome.code);
    const extra = fact?.(source.source);
    const why =
      outcome.why &&
      (running && failed && !signin
        ? `${sentence(outcome.why)} Today will say what is missing.`
        : sentence(outcome.why));
    return (
      <li
        key={source.source}
        className="sweep-row"
        data-source={source.source}
        data-tone={outcome.tone}
        {...(title
          ? {
              "aria-label": `${sourceName(source.source)} · ${outcomeLine(outcome, now)}. ${title}`,
            }
          : {})}
      >
        <span className="sweep-mark" aria-hidden="true">
          {outcome.mark}
        </span>
        <span className="sweep-name">{sourceName(source.source)}</span>
        <span className="sweep-what">{sourceReads(source.source) ?? ""}</span>
        <span
          className="sweep-outcome"
          title={title ?? outcome.detail}
          aria-description={title ? undefined : outcome.detail}
        >
          <Outcome outcome={outcome} now={now} />
          {extra && <> · {extra}</>}
          {stopped && failed && why && ` · ${why}`}
        </span>
        {why && (!(stopped && failed) || (progress.first && signin)) && (
          <span className="sweep-why">
            {!(stopped && failed) && why}
            {signin && (
              <button type="button" onClick={onOpenSettings}>
                Open Settings
              </button>
            )}
          </span>
        )}
      </li>
    );
  };
  const notRead = ({ source }: (typeof rows)[number]) =>
    source.state === "skipped" || source.state === "deferred";
  const read = rows.filter((entry) => !notRead(entry));
  const carried = rows.filter(notRead);
  return (
    <div className="sweep-sources">
      {meta && (
        <p className="sweep-meta">
          {duration(end - Date.parse(progress.startedAt))} so far
          {failures > 0 && ` · ${failures} source${failures === 1 ? "" : "s"} failed`}
        </p>
      )}
      {throttled && (
        <p className="sweep-throttled">
          {GITLAB_SOURCES.has(throttled.source) ? "GitLab" : "GitHub"} asked SPI Code to slow down.
          Resumes at <time dateTime={throttled.resumeAt}>{at(throttled.resumeAt, now)}</time>.
        </p>
      )}
      <div className="sweep-bar" aria-hidden="true">
        {rows.map(({ source, outcome }) => (
          <span key={source.source} className="sweep-segment" data-tone={outcome.tone} />
        ))}
      </div>
      {split && !progress.first ? (
        <>
          <div className="sweep-group">
            <h3>Read this sweep</h3>
            <span>
              {read.length} {read.length === 1 ? "source" : "sources"}
            </span>
          </div>
          <ul className="sweep-rows" aria-label="Read this sweep">
            {read.map(row)}
          </ul>
          {carried.length > 0 && (
            <>
              <div className="sweep-group">
                <h3>Not read this sweep</h3>
                <span>
                  {carried.length} {carried.length === 1 ? "source" : "sources"}
                </span>
              </div>
              <ul className="sweep-rows" aria-label="Not read this sweep" data-carried="">
                {carried.map(row)}
              </ul>
            </>
          )}
        </>
      ) : (
        <>
          {split && <h3>Sources</h3>}
          <ul className="sweep-rows" aria-label="Sources">
            {rows.map(row)}
          </ul>
        </>
      )}
    </div>
  );
}
