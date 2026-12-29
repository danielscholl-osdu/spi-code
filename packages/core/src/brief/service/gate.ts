// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServicePart, ServiceRow } from "@spi-code/contracts";
import type { CheckFact, PrFact } from "../../facts.js";
import { failedChecks, pendingChecks, prVerdict, readyToMerge } from "../../model/checks.js";
import { SUMMARY_JOB } from "../../model/rerun-rule.js";
import { gateOf } from "../pr-gate.js";

type State = NonNullable<ServiceRow["states"]>[number];
/** The gates the calm line names, and the one that moves a row to Automation. */
type Kind = "failing" | "running" | "ready" | "review" | "update";
export type Gate = {
  kind?: Kind;
  state: State;
  /** What the grey line adds. */
  notes: ServicePart[];
  /** What the triangle says was not read. */
  gap?: string;
};

const WORDS: Readonly<Record<string, { text: string; kind: Kind }>> = Object.freeze({
  "Review required": { text: "Needs review", kind: "review" },
  "No reviewer": { text: "Needs reviewer", kind: "review" },
  "Update branch": { text: "Update branch", kind: "update" },
  "Update branch, then approve": { text: "Update branch", kind: "update" },
});
const quiet = (text: string): State => ({ text, tone: "quiet" });
/** GitHub also dates a check that only waits in the queue. */
const started = ({ status, startedAt }: CheckFact) => (status === "IN_PROGRESS" ? Date.parse(startedAt ?? "") : Number.NaN);

/** The workflow whose running check started first, and since when. */
function runningNotes(pending: readonly CheckFact[]): ServicePart[] {
  const [first] = pending.filter((check) => Number.isFinite(started(check))).sort((a, b) => started(a) - started(b));
  const workflow = (first ?? pending[0])?.workflow;
  return [
    ...(workflow ? [{ text: workflow }] : []),
    first?.startedAt ? { at: first.startedAt, as: "age" as const } : { text: "queued" },
  ];
}

/** What an open PR that only waits in a list waits on; one kept from an older read says no more than that it was approved. */
export function prGate(pr: PrFact, { integration, held }: { integration: boolean; held: boolean }): Gate {
  if (prVerdict(pr) === "red") {
    const failed = [...new Set(failedChecks(pr).map(({ name }) => name))].filter((name) => name !== SUMMARY_JOB).join(", ");
    return { kind: "failing", state: { ...quiet("Failing"), mark: "cross" }, notes: failed ? [{ text: failed }] : [] };
  }
  const gate = gateOf(pr, integration);
  if (gate !== "Approved") {
    const { text = gate ?? "Open", kind } = WORDS[gate ?? ""] ?? {};
    return { ...(kind ? { kind } : {}), state: quiet(text), notes: [] };
  }
  const approved = { state: quiet("Approved"), notes: [] };
  if (held) return approved;
  // A status a run posted has no workflow and no start.
  const pending = pendingChecks(pr).filter(({ workflow }) => workflow);
  if (pending.length)
    return { kind: "running", state: { text: "Checks running", tone: "work", mark: "run" }, notes: runningNotes(pending) };
  if (readyToMerge(pr)) return { kind: "ready", state: quiet("Ready to merge"), notes: [] };
  if (pr.mergeState === "BLOCKED") return { ...approved, notes: [{ text: "GitHub blocks the merge" }] };
  if (pr.checksCut)
    return { ...approved, notes: [{ text: "checks not all read" }], gap: `PR #${pr.number}'s checks` };
  if (!pr.mergeState || pr.mergeState === "UNKNOWN")
    return { ...approved, notes: [{ text: "merge state not known" }], gap: `PR #${pr.number}'s merge state` };
  return approved;
}
