// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { createHash } from "node:crypto";
import type { PhaseReadResult, PhaseStartCard, PhaseWords } from "@spi-code/contracts";
import { nextFire, type PhasePlan, type RolloutFork, toCrons } from "@spi-code/core";

const QUIET_MS = 30 * 60_000;

export const allApproved = ({ open, approved, notRead }: PhasePlan["counts"]) =>
  open > 0 && approved === open && !notRead;

const unread: Record<string, string> = {
  target: "osdu-spi main was not read",
  fleet: "the fleet was not read",
  schedule: "the scheduled sync was not read",
  environment: "the environment was not read",
  "other-rollout": "other rollouts were not read",
  lanes: "the environment's lanes were not read",
  prs: "its pull requests were not read",
  fork: "the fork was not read",
  marker: "its template marker was not read",
  checks: "its checks were not read",
  review: "its review was not read",
  mergeability: "its mergeability was not read",
  "auto-merge": "its auto-merge setting was not read",
  history: "its merge history was not read",
  ledger: "its ledger was not read",
  "pull request": "its pull request was not read",
};

const plain = (text: string) =>
  text.replace(/\.$/u, "").replace(/^[A-Z](?![A-Z])/u, (first) => first.toLowerCase());

/** The design's sentence for a stored left-out reason, naming the commit, card or rollout. */
export function leftOutSentence(reason: string, commit: string, marker?: string): string {
  const pr = (words: string) => `its pull request ${words}`;
  switch (reason) {
    case "current":
      return `its main is already on ${commit}, and Sync Template refuses a current fork even when the next sync would stage it`;
    case "on commit":
      return `its main is already on ${commit}`;
    case "merged":
      return pr(`on ${commit} is already merged`);
    case "already open":
      return `it already has a pull request on ${commit}`;
    case "nothing to take":
      return `it has nothing to take from ${commit}`;
    case "mirror":
      return "it is a mirror, which never runs Sync Template";
    case "other commit":
      if (!marker) return pr(`is not on ${commit}`);
      return marker.startsWith(commit)
        ? pr(`was not on ${commit} when this card was drawn`)
        : `on ${marker.slice(0, 7)}, not ${commit}`;
    case "new head":
      return pr("has a new head");
    case "closed":
      return pr("is closed");
    case "held":
      return "it is held after a stop";
    case "other rollout":
      return "another rollout holds it";
    case "main failed":
      return "it failed CI on main";
    case "pr failed":
      return pr("failed its checks");
    case "newer commit":
      return `a newer template commit than ${commit} is on osdu-spi`;
    case "needs approval":
    case "needs review":
      return "review required";
    case "auto merge":
      return "auto-merge is on";
    case "draft":
      return pr("is a draft");
    case "conflicts":
      return "it conflicts with main";
    case "behind":
      return "it is behind main";
    case "merge blocked":
      return "GitHub blocks the merge";
    case "review required · earlier approval not read":
      return reason;
  }
  const fact = /^(.+) not read$/u.exec(reason)?.[1];
  if (fact) return unread[fact] ?? `its ${fact} was not read`;
  const parts = reason.split(/\.\s+/u);
  if (parts.length > 1)
    return parts.map((part) => leftOutSentence(part, commit, marker)).join(", ");
  return plain(reason);
}

/** A stored Start merging refusal without the order an older card kept beside it. */
const withoutOrder = (reason: string) =>
  reason
    .split(". ")
    .filter((part) => !part.startsWith("merges after "))
    .join(". ") || "Approval at this head was not proved.";

/** A ledger target's stored reason or retirement as the sentence the window prints. */
export function targetReason(
  reason: NonNullable<PhaseReadResult["phase"]["targets"][number]["reason"]>,
  commit: string,
  marker?: string,
): string {
  if (typeof reason === "string") return leftOutSentence(reason, commit, marker);
  if (reason.code === "other-commit") return leftOutSentence("other commit", commit, reason.marker);
  return leftOutSentence(reason.code.replaceAll("-", " "), commit);
}

/** The next run of the one schedule the planner gates on; schedules that disagree are not read. */
export function nextSync(crons: readonly string[] | undefined, now: Date): PhaseWords["sync"] {
  if (crons === undefined) return "not-read";
  if (crons.length === 0) return "none";
  const parsed = toCrons(crons);
  const at = parsed.length === crons.length ? nextFire(parsed, now) : undefined;
  if (at === undefined) return "not-read";
  return { at: new Date(at).toISOString(), quietFrom: new Date(at - QUIET_MS).toISOString() };
}

/**
 * A start card's words from core's live plan of it as if approved now. Anything the plan
 * could not read stays not read. The revision covers what approving agrees to, not the counts.
 */
export function phaseWords(input: {
  card: PhaseStartCard;
  plan: PhasePlan | undefined;
  modelRead: boolean;
  crons: readonly string[] | undefined;
  now: Date;
  marker: (service: string) => string | undefined;
  forks?: readonly RolloutFork[];
}): PhaseWords {
  const { card, plan } = input;
  const commit = card.commit.label;
  const planned = input.modelRead && plan;
  const now = planned && plan.gate?.code !== "not-read" ? plan.send.length : "not-read";
  const order = planned ? plan.order : "not-read";
  const sync = nextSync(input.crons, input.now);
  const quiet =
    card.kind === "merge"
      ? card.targets.filter(({ repo, headSha }) => {
          const fork = input.forks?.find((f) => f.repo === repo);
          return (
            fork?.borrow.proved.run &&
            !fork.borrow.run &&
            fork.phaseEvidence?.pr?.headSha === headSha
          );
        }).length
      : 0;
  return {
    order,
    now,
    wait: now === "not-read" ? now : Math.max(0, card.targets.length - now),
    sync,
    leftOut: card.leftOut.map(({ service, reason }) => {
      const after = order !== "not-read" && input.forks?.find((f) => f.service === service)?.heldBy;
      const waits = after && after.join(", ").replace(/, ([^,]+)$/u, " and $1");
      const refusal = card.kind === "merge" ? withoutOrder(reason) : reason;
      const sentence = leftOutSentence(refusal, commit, input.marker(service));
      return { service, reason: waits ? `${sentence}, waits for ${waits}` : sentence };
    }),
    ...(quiet ? { ci: quiet === card.targets.length ? "none" : "some" } : {}),
    revision: createHash("sha256")
      .update(JSON.stringify({ order, sync }))
      .digest("hex")
      .slice(0, 16),
  };
}

/**
 * The counts a rollout shows, from one set: a fork whose membership is not read is neither done nor
 * counted as having no run, and stays in the total when the phase names it or its own read puts it there.
 */
export function shownCounts(
  plan: Pick<PhasePlan, "counts" | "mainSettled" | "unread" | "kept">,
  held: ReadonlySet<string>,
) {
  const unread = new Set(plan.unread);
  const settled = plan.mainSettled.filter(({ service }) => !unread.has(service));
  const kept = new Set([...plan.kept, ...plan.unread.filter((service) => held.has(service))]).size;
  return {
    green: settled.length,
    taking: plan.counts.taking + kept,
    notRead: plan.counts.notRead - kept,
    noRun: settled.filter(({ how }) => how === "unvalidated").length,
  };
}

/** Why a start is refused in a thread whose rollout closed, and what to do instead. */
export function endedRefusal(state: string, supersededBy?: string): string | undefined {
  if (state === "ended")
    return "This rollout was ended. Nothing more is sent from this thread. Plan rollout › on the Template tab opens a new thread that plans only what is left.";
  if (state === "superseded")
    return `This rollout was superseded${supersededBy ? ` by ${supersededBy.slice(0, 7)}` : ""}. Nothing more is sent from this thread. Start from the newer rollout's thread.`;
  if (state === "done") return "This rollout is done. Nothing is left to start.";
}
