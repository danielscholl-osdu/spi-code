// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { count, distinct } from "./classify.js";
import type {
  UpstreamCell,
  UpstreamCount,
  UpstreamGap,
  UpstreamLens,
  UpstreamPair,
  UpstreamPlace,
  UpstreamStage,
  UpstreamStageId,
} from "./contract.js";

/** What one stage's section gives: its cell, its rows by fork, and whether every source it draws on was read. */
export interface UpstreamSectionResult {
  cell: UpstreamCell;
  complete: boolean;
  /** Every source a Blocked row rests on was read; `complete` when absent. */
  settled?: boolean;
  /** Every source a To do row rests on was read; `complete` when absent. */
  known?: boolean;
  /** Every Status pair, where a row draws only two of its own. */
  pairs?: readonly UpstreamPair[];
  /** What the cell's value counts was not read whole: "?" when that leaves zero. */
  unread?: boolean;
  notes?: string[];
  fork: UpstreamLens;
}

const LABELS: Readonly<Record<UpstreamStageId, string>> = Object.freeze({
  open: "Open upstream",
  queued: "Queued",
  synced: "Synced",
});

/** A stage nothing was read for: "?" and the mark, with no row to stand in for one. */
export function notReadSection(gap: UpstreamGap): UpstreamSectionResult {
  return {
    cell: { value: { count: count(0, true), word: "" }, sub: [], gaps: [gap] },
    complete: false,
    fork: { calm: "partial", sections: [] },
  };
}

function chip(result: UpstreamSectionResult, section: "blocked" | "waiting"): UpstreamCount {
  const all = result.pairs ?? result.fork.sections.flatMap(({ rows }) => rows.flatMap(({ status }) => status));
  const pairs = all.filter((pair) => pair.section === section);
  const whole = (section === "blocked" ? result.settled : result.known) ?? result.complete;
  return count(
    pairs.reduce((n, pair) => n + pair.count.n, 0),
    !whole || pairs.some((pair) => pair.count.atLeast),
  );
}

/** One stage from its section and its changes; green stands only on a complete read. */
export function upstreamStage(id: UpstreamStageId, result: UpstreamSectionResult, change: UpstreamLens): UpstreamStage {
  const { tone, ...cell } = result.cell;
  const { value } = cell;
  const own = count(value.count.n, value.count.atLeast || !!result.unread);
  return {
    id,
    label: LABELS[id],
    cell: { ...cell, value: { ...value, count: own }, ...(tone && (tone !== "ok" || result.complete) ? { tone } : {}) },
    chips: { blocked: chip(result, "blocked"), todo: chip(result, "waiting") },
    ...(result.notes ? { notes: result.notes } : {}),
    fork: result.fork,
    change,
  };
}

const raised = ({ cell }: UpstreamStage) => cell.tone === "bad" || cell.tone === "warn";

/** Queued when it is red or amber, else Synced when it is, else Open upstream. */
export function openingStage({ queued, synced }: UpstreamPlace["stages"]): UpstreamStageId {
  if (raised(queued)) return "queued";
  return raised(synced) ? "synced" : "open";
}

/** Every source a stage marks, once. */
export function placeGaps(stages: UpstreamPlace["stages"]): UpstreamGap[] {
  const all = Object.values(stages).flatMap(({ cell, fork, change }) => [
    ...cell.gaps,
    ...[...fork.sections, ...change.sections].flatMap(({ rows }) => rows.flatMap(({ gaps }) => gaps ?? [])),
  ]);
  return distinct(all);
}
