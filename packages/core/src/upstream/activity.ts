// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { sinceOf } from "../brief/since.js";
import { todayHistory } from "../brief/today-summary.js";
import { count, forks, gapOf, type UpstreamInput } from "./classify.js";
import type { UpstreamItem, UpstreamPair, UpstreamSection } from "./contract.js";

/** Today's words for a run's outcome, in its order; what has not run is no result. */
const RAN: Readonly<Record<string, string>> = Object.freeze({
  failed: "failed",
  done: "merged",
  occupied: "new",
  waiting: "to approve",
  empty: "unchanged",
  unknown: "unclear",
});

/** The last day's Sync Upstream runs across the forks, each opening to its run. */
export function activityRows(input: UpstreamInput): Pick<UpstreamSection, "rows" | "window"> {
  const { model, facts, reads, now } = input;
  const since = sinceOf(model, facts, now, Number.POSITIVE_INFINITY, undefined, reads);
  const history = todayHistory(model, facts, since, now);
  const row = history.rows.find(({ workflow }) => workflow === "sync");
  if (!row) return { rows: [] };
  const order = Object.keys(RAN);
  const ran = row.counts
    .filter(({ kind }) => kind in RAN)
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  if (!ran.length) return { rows: [] };
  const unread = row.counts.find(({ kind }) => kind === "not-read")?.names ?? [];
  const from = Date.parse(history.from);
  const runOf = (fork: string) => {
    const repo = input.forks.find(({ id }) => id === fork)?.repo ?? "";
    return (facts.runs.data?.[repo]?.sync ?? [])
      .filter(({ status, updatedAt }) => status === "completed" && Date.parse(updatedAt) > from)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
  };
  const pairs = ran.map(
    ({ kind, names }): UpstreamPair => ({
      count: count(names.length, unread.length > 0),
      word: RAN[kind] ?? kind,
      ...(kind === "failed" ? { tone: "bad" as const } : {}),
    }),
  );
  const [first, ...others] = pairs;
  const second = others.sort((a, b) => b.count.n - a.count.n)[0];
  const split = pairs.map(({ count: { n }, word }) => `${n} ${word}`).join(" · ");
  const items = ran.flatMap(({ kind, names }) =>
    names.map((fork): UpstreamItem => {
      const run = runOf(fork);
      return {
        id: `run:${fork}`,
        ...(run ? { link: { kind: "run" as const, label: "Run", url: run.url }, at: run.updatedAt } : {}),
        title: fork,
        detail: RAN[kind] ?? kind,
      };
    }),
  );
  return {
    ...(history.basis === "fallback" ? { window: "24h" as const } : {}),
    rows: [
      {
        id: "upstream:queued:activity",
        icon: "upstream",
        where: { figure: forks(items.length, unread.length > 0) },
        what: "Upstream sync",
        ...(pairs.length > 2 ? { split } : {}),
        status: [...(first ? [first] : []), ...(second ? [second] : [])],
        ...(unread.length ? { gaps: unread.map((fork) => gapOf(fork, "runs")) } : {}),
        ...(row.at ? { at: row.at } : {}),
        groups: [{ id: "activity", items }],
      },
    ],
  };
}
