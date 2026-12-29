// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow, ServiceView } from "@spi-code/contracts";
import type { Facts, PrFact } from "../src/facts";
import { emptyFacts } from "../src/facts";
import sweep1106 from "./fixtures/upstream-1106.json";
import { withAlertSources } from "./harness";
import { servicePages } from "./service-page";
import { SWEEP_1116_NOW, sweep1116Context, sweep1116Facts } from "./sweep-1116";

const approved = (pr: PrFact): PrFact => ({
  ...pr,
  draft: false,
  mergeState: "BLOCKED",
  reviewDecision: "APPROVED",
  checks: [{ id: 1, name: "Build", workflow: "Validation", status: "IN_PROGRESS" }],
});
/** Every open PR but the flow's own is approved, with a check that runs. */
function running(facts: Facts): Facts {
  for (const repo of Object.values(facts.github.data?.repos ?? {}))
    repo.prs = repo.prs.map((pr) =>
      pr.base === "main" && !/^(sync|release\/upstream|template)/.test(pr.head) ? approved(pr) : pr,
    );
  return facts;
}
const nov6 = (): Facts => ({
  ...emptyFacts(),
  ...(structuredClone(sweep1106) as unknown as Partial<Facts>),
});
export const SWEEPS = Object.freeze({
  "6 Nov": nov6,
  "16 Nov": sweep1116Facts,
  "6 Nov, checks running": () => running(nov6()),
  "16 Nov, checks running": () => running(sweep1116Facts()),
});
export type SweepName = keyof typeof SWEEPS;

export function sweepPages(name: SweepName) {
  const facts = withAlertSources(SWEEPS[name]());
  const now = name.startsWith("16") ? SWEEP_1116_NOW : new Date(facts.sweep?.at ?? SWEEP_1116_NOW);
  const context = { ...sweep1116Context, words: "app" as const, clock: { now: () => now } };
  return servicePages(facts, {}, now, context);
}

const n = ({ n: count, atLeast }: { n: number; atLeast: boolean }) =>
  `${count}${atLeast ? "+" : ""}`;
const act = ({ id, held, tone, what, status, states = [] }: ServiceRow) =>
  [
    `${held ? "~" : ""}${id}`,
    tone,
    what,
    status.map(({ count, word }) => `${n(count)} ${word}`).join(", "),
    states.map(({ text, tone }) => `${text} (${tone})`).join(", "),
  ].join(" | ");

/** What no row's words may change: the flow, the chips, what the sidebar's mark is made of, and Blocked and To do. */
export function figures({ cells, chips, gaps, overview, work, sync, security, runs }: ServiceView) {
  const moving = overview.sections.find(({ id }) => id === "moving")?.rows ?? [];
  return {
    cells: cells.map(({ target, ...cell }) => JSON.stringify([cell, target])),
    chips: [
      `${n(chips.blocked)} blocked, ${n(chips.todo)} to do`,
      work && `${n(work.chip.blocked)}, ${n(work.chip.todo)}, ${n(work.chip.open)} open`,
      sync && `${n(sync.chip.blocked)}, ${n(sync.chip.todo)}, ${n(sync.chip.queued)} queued`,
      security && `${n(security.chip.open)} alerts`,
      runs && `${runs.chip.blocked}, ${runs.chip.other}${runs.chip.atLeast ? "+" : ""} failed`,
    ],
    mark: [
      overview.calm ?? "",
      gaps.map(({ id }) => id).join(" "),
      moving.some(({ tone, held }) => tone === "work" && !held) ? "working" : "",
    ],
    needs: overview.sections
      .filter(({ id }) => id !== "moving")
      .flatMap(({ id, rows }) => rows.map((row) => `${id}: ${act(row)}`)),
  };
}

/** Every fork's figures in one sweep, and Today's Backlog counts but the alerts'. */
export function sweepFigures(name: SweepName) {
  const { views, causes } = sweepPages(name);
  return {
    today: causes.rows
      .filter(({ kind }) => kind !== "alert")
      .map(({ id, count, forkCount }) => `${id} ${count} on ${forkCount}`),
    forks: Object.fromEntries([...views].map(([fork, view]) => [fork, figures(view)])),
  };
}
