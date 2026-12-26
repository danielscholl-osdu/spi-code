// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  PhaseButton,
  PhaseChip,
  PhaseRows,
  PhaseWords,
  RolloutPhaseView,
} from "@spi-code/contracts";
import {
  carriesTemplateTarget,
  githubUrl,
  type PhasePlan,
  type PhaseReason,
  type PhaseStop,
  type RolloutFork,
  type RolloutModel,
  type StartedRolloutPhase,
} from "@spi-code/core";
import type { ThreadEvent, ThreadSummary } from "@spi-code/threads";
import {
  afterRolloutReturn,
  forkReadAfter,
  phaseDraft,
  phaseEvidence,
} from "../cards/phase-evidence.js";
import type { PhaseDraft, PhaseStore } from "../cards/phase-store.js";
import type { LatestSweep } from "./context/sweep.js";
import { allApproved, nextSync, shownCounts } from "./phase-words.js";

type Phase = Pick<StartedRolloutPhase, "kind" | "state" | "stops" | "held" | "newer"> & {
  id: string;
  supersededBy?: string;
  targets?: readonly { service: string; number?: number }[];
  ledger?: StartedRolloutPhase["ledger"];
};

export interface PhaseViewInput {
  commit: { sha: string; label: string; at?: string };
  phase: Phase | undefined;
  plan: PhasePlan | undefined;
  modelRead: boolean;
  forks: readonly RolloutFork[];
  /** osdu-spi's history, which proves whether a marker carries the commit. */
  template?: { history: string[]; ahead?: Record<string, number> | undefined };
  /** The Deliver a start would cover, drawn before any phase exists. */
  draft?: { targets: number; leftOut: number; current: number };
  /** What the host's raise and operate would accept now. */
  can: ReadonlySet<PhaseButton>;
  /** The forks a merge start would take. */
  merges?: readonly string[];
  /** A newer template commit the latest read proved. */
  newer?: string;
  /** The rollout commit that holds the first fork, when it is another. */
  firstHeldBy?: string;
  /** The state of the single-fork card on the first fork once sent: applied once its run was read. */
  single?: string;
  /** Every open pull request was opened after a scheduled sync's slot, not by this rollout. */
  scheduled?: boolean;
  /** A card in the thread waits on the operator: the line steps aside for it. */
  pending: boolean;
  sync: PhaseWords["sync"];
  readAt?: string;
  quitting?: boolean;
  returning?: boolean;
  fast: boolean;
  /** From the thread's own phase lines: who paused it, and when the rollout started and ended. */
  history: {
    pausedBy?: "you" | "closed" | "copilot";
    appPause?: NonNullable<ReturnType<PhaseStore["appPause"]>>;
    started?: number;
    finished?: number;
  };
  clock(at: number): string;
  /** The rollout switches set to 0, and those without which this read would offer their start. */
  off?: readonly string[];
  stopping?: readonly string[];
}

const CHIP: Record<PhasePlan["word"], PhaseChip> = {
  "not-started": "Not started",
  delivering: "Delivering",
  reviews: "Reviews",
  merging: "Merging",
  paused: "Paused",
  stopped: "Paused",
  held: "Held",
  done: "Done",
  ended: "Ended",
  superseded: "Superseded",
};

const short = (sha: string) => sha.slice(0, 7);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function chipOf(phase: Phase | undefined, plan: PhasePlan | undefined): PhaseChip {
  if (phase?.state === "superseded") return "Superseded";
  if (phase?.state === "ended") return "Ended";
  if (!phase || phase.state === "not-approved")
    return plan?.word === "done" ? "Done" : "Not started";
  if (plan) return CHIP[plan.word];
  if (phase.state === "paused") return "Paused";
  if (phase.state === "finished") return "Reviews";
  return phase.kind === "deliver" ? "Delivering" : "Merging";
}

function stopWords(stop: PhaseStop): string {
  switch (stop.code) {
    case "main-failed":
      return `${stop.service} failed`;
    case "pr-failed":
      return `${stop.service} checks failed`;
    case "step-limit":
      return `${stop.service} ${stop.step === "main" ? "CI on main" : stop.step} past its limit`;
    case "send-unknown":
      return "1 send not confirmed";
    case "local-refusal":
      return stop.reason;
  }
}

function stopCause({ plan, newer }: PhaseViewInput) {
  const gate = plan?.gate;
  if (gate?.code === "newer-commit") return { newer: gate.sha };
  if (gate?.code === "stopped" && gate.stops[0]) return { stop: gate.stops[0] };
  if (plan?.word !== "stopped") return;
  if (newer) return { newer };
  return plan.stops[0] && { stop: plan.stops[0] };
}

function forkWords(reason: PhaseReason, commit: string, fork?: RolloutFork): string | undefined {
  const by = (state: string) =>
    fork?.phaseEvidence?.pr?.reviewers?.latest.find((review) => review.state === state)?.login;
  switch (reason.code) {
    case "not-read":
      return "Not read";
    case "approval-dismissed":
    case "new-head":
      return "approval dismissed (new head)";
    case "other-commit":
      return `on ${short(reason.marker)}, not ${commit}`;
    case "changes-requested": {
      const who = by("CHANGES_REQUESTED");
      return `changes requested${who ? ` by @${who}` : ""}`;
    }
    case "auto-merge":
      return "auto-merge is on (an approval would merge it at once, outside the pace)";
    case "conflicts":
      return "conflicts with main (Sync Template again to rebuild it)";
    case "behind":
      return "behind main (Sync Template again to rebuild it)";
    case "draft":
      return "a draft on GitHub";
    case "merge-blocked":
      return "GitHub blocks the merge";
    case "checks-failed":
    case "checks-running":
    case "sync-active":
      return undefined;
    case "sent":
    case "unknown":
      return "sent · result not read";
    case "held":
      return `waits for ${reason.forks.join(", ")}`;
    case "order":
      return `after ${reason.forks.join(", ")}`;
    case "first":
      return `after ${reason.forks.join(", ")}, which goes first alone`;
    case "batch":
      return "waiting for this batch to settle";
    case "room":
    case "lane-busy":
      return "waits for lane room";
    case "needs-approval":
      return undefined;
  }
}

type RowWords = RolloutPhaseView["rows"][string];
function carries(input: PhaseViewInput, marker: string | undefined) {
  const { template, commit } = input;
  return (
    !!template &&
    carriesTemplateTarget(
      {
        history: template.history,
        ...(template.ahead ? { ahead: template.ahead } : {}),
        target: { ...commit, at: commit.at ?? "" },
      },
      marker,
    )
  );
}

function reviewLink(input: PhaseViewInput) {
  const fork = input.forks.find(({ phaseEvidence: data }) => {
    const pr = data?.prsRead ? data.pr : undefined;
    return (
      pr &&
      (pr.state ?? "OPEN") === "OPEN" &&
      !pr.draft &&
      data?.autoMerge === false &&
      pr.reviewDecision === "REVIEW_REQUIRED" &&
      carries(input, pr.headMarker)
    );
  });
  const pr = fork?.phaseEvidence?.pr;
  return fork && pr && githubUrl(fork.repo, `/pull/${pr.number}/files`);
}

function rowWords(input: PhaseViewInput, commit: string): Record<string, RowWords> {
  const rows: Record<string, RowWords> = {};
  const add = (service: string, { note, ...words }: RowWords) => {
    const was = rows[service];
    const notes = [was?.note, note].filter(Boolean).join(" · ");
    rows[service] = { ...was, ...words, ...(notes ? { note: notes } : {}) };
  };
  const green = new Set(input.plan?.mainSettled.map(({ service }) => service));
  const unread = new Set(input.plan?.unread);
  const byService = new Map(input.forks.map((fork) => [fork.service, fork]));
  for (const { target, reason, retire } of input.plan?.waiting ?? []) {
    const why = retire ?? reason;
    if (why.code === "held" && why.forks.every((fork) => green.has(fork))) continue;
    const forks = why.code === "held" ? why.forks.filter((f) => f !== target.service) : [];
    if (why.code === "held" && !forks.length) continue;
    const status = forkWords(
      why.code === "held" ? { ...why, forks } : why,
      commit,
      byService.get(target.service),
    );
    if (status) add(target.service, { status });
  }
  const groups = new Map<string, RolloutFork[]>();
  const { phase } = input;
  const named = new Set(phase?.targets?.map(({ service }) => service));
  const since = Date.parse(input.commit.at ?? "");
  const ended = phase?.state === "ended" || phase?.state === "superseded";
  const paused = !ended && (phase?.state === "paused" || !!stopCause(input));
  const next = new Set(input.plan?.send.map(({ service }) => service));
  const merging = phase?.kind === "merge";
  const tail = (service: string) =>
    ended
      ? "not merged · nothing more is sent from this thread"
      : merging && named.has(service)
        ? paused
          ? "not merged · nothing is sent while paused"
          : next.has(service)
            ? "merges next"
            : undefined
        : undefined;
  for (const fork of input.forks) {
    const data = fork.phaseEvidence;
    const pr = data?.prsRead ? data.pr : undefined;
    const run =
      data?.latestSettlement?.state === "red" ? data.latestSettlement.run?.url : undefined;
    if (run) add(fork.service, { run });
    const target = phase?.targets?.find(({ service }) => service === fork.service);
    const own = target && phase?.ledger?.[fork.service]?.state;
    const open = pr && (pr.state ?? "OPEN") === "OPEN" && carries(input, pr.headMarker);
    const number = target?.number;
    const covered =
      !(open && pr.number === number) &&
      data?.latestMerge?.number === number &&
      carries(input, data?.mainMarker) &&
      !unread.has(fork.service);
    if (merging && number && (own === "sent" || own === "applied") && !covered)
      add(fork.service, {
        status: own === "applied" ? "merged · not read yet" : "merge sent · not read yet",
        sent: true,
        pr: { number, url: githubUrl(fork.repo, `/pull/${number}`) },
      });
    const after = open && !rows[fork.service]?.status ? tail(fork.service) : undefined;
    if (pr?.reviewDecision === "APPROVED" && !rows[fork.service]?.status) {
      const who = pr.reviewers?.latest.find((review) => review.state === "APPROVED")?.login;
      const lead = who && `approved by @${who}`;
      if (after) add(fork.service, { status: [lead, after].filter(Boolean).join(" · ") });
      else if (lead) add(fork.service, { lead });
    } else if (after) add(fork.service, { status: after });
    const merge = data?.latestMerge;
    const marker = data?.mainMarker;
    const reverted = marker && input.template && !carries(input, marker);
    if (merge && Date.parse(merge.at) >= since && reverted)
      add(fork.service, { status: `reverted on GitHub · main is not on ${commit}` });
    else if (
      input.phase?.kind === "merge" &&
      pr &&
      !named.has(fork.service) &&
      carries(input, pr.headMarker)
    )
      add(fork.service, { note: "not in this merge" });
    const diff = fork.gateReasons?.["own diff"];
    if (diff) add(fork.service, { note: `its own diff: ${diff}` });
    if (!pr || fork.gateReasons?.["not read"] || !fork.position) continue;
    const key = diff ? `own:${fork.service}` : `${fork.position.marker}:${pr.headMarker ?? ""}`;
    groups.set(key, [...(groups.get(key) ?? []), fork]);
  }
  for (const [group, members] of groups) {
    const lead =
      members.find(({ phaseEvidence }) => phaseEvidence?.pr?.reviewDecision === "APPROVED") ??
      members[0];
    for (const fork of members) {
      add(fork.service, { group });
      if (fork !== lead && lead?.phaseEvidence?.pr)
        add(fork.service, {
          same: `same diff as ${lead.service} #${lead.phaseEvidence.pr.number}`,
        });
    }
  }
  for (const { service } of phase?.held ?? []) add(service, { note: "held by you" });
  return rows;
}

const orderWords = (order: PhasePlan["order"], taking: number) => {
  if (order === "not-read") return "not read";
  const parts = [
    order.first ? `${order.first} first alone` : undefined,
    order.cap !== null ? `up to ${order.cap} at a time` : undefined,
    ...order.after.map(({ service, after }) => `${service} after ${after.join(" and ")}`),
  ].filter(Boolean);
  if (order.first && order.cap !== null)
    parts.splice(0, 2, `${order.first} first alone, then up to ${order.cap} at a time`);
  if (parts.length) return parts.join(", ");
  return order.outside.length >= taking
    ? "each waits on a fork outside this rollout"
    : "all at once";
};

/** Every fork still taking the change was proved to borrow the environment for its checks and its merge. */
function eachBorrows(input: PhaseViewInput) {
  const taking = input.forks.filter(
    ({ skip, phaseEvidence: data }) => skip !== "mirror" && !carries(input, data?.mainMarker),
  );
  return (
    taking.length > 0 &&
    taking.every(
      ({ borrow: b }) => b?.pr && b.merge && b.run && b.proved.pr && b.proved.merge && b.proved.run,
    )
  );
}

function planBlock(input: PhaseViewInput & { draft: NonNullable<PhaseViewInput["draft"]> }) {
  const { plan, draft, commit } = input;
  const counted = input.modelRead && plan && input.forks.length > 0;
  const taking = counted ? plan.counts.taking : draft.targets;
  const have = counted
    ? input.forks.filter(({ phaseEvidence: data }) => carries(input, data?.mainMarker)).length
    : 0;
  const other = counted
    ? input.forks.length - taking - plan.counts.notRead
    : draft.leftOut - draft.current;
  const takes = [
    plural(taking, "fork"),
    have ? `${have} already ${have === 1 ? "has" : "have"} ${commit.label}` : undefined,
    !counted && draft.current
      ? `${draft.current} more ${draft.current === 1 ? "has" : "have"} nothing to take and ${draft.current === 1 ? "is" : "are"} not in this rollout`
      : undefined,
    other ? `${other} more ${other === 1 ? "is" : "are"} not in this rollout` : undefined,
  ]
    .filter(Boolean)
    .join(", ");
  const deploys =
    !input.modelRead || !plan || plan.order === "not-read"
      ? "not read"
      : !plan.order.deploys
        ? "no, nothing uses the shared environment"
        : eachBorrows(input)
          ? "yes, each pull request's checks and each merge use the shared environment"
          : "some steps use the shared environment";
  return {
    change: commit.label,
    takes,
    deploys,
    order: input.modelRead && plan ? orderWords(plan.order, plan.counts.taking) : "not read",
    ...(input.sync === "not-read"
      ? {}
      : { sync: typeof input.sync === "object" ? input.sync.at : "none" }),
  };
}

type Status = NonNullable<RolloutPhaseView["status"]>;

/** The forks the phase waits on, and how many have a running stage read from GitHub. */
function inFlight(input: PhaseViewInput, plan: PhasePlan) {
  if (input.phase?.kind === "deliver") {
    return {
      all: plan.waitsOn?.length ?? 0,
      read: plan.waitsOn?.filter(({ stage }) => stage).length ?? 0,
      filtered: [],
    };
  }
  const waits = [...new Set(plan.mergeBatch)];
  const pending = (service: string) => {
    const { settle, phaseEvidence: data } = input.forks.find((f) => f.service === service) ?? {};
    const main = settle ?? data?.latestSettlement;
    const merged = Date.parse(data?.latestMerge?.at ?? "") >= Date.parse(input.commit.at ?? "");
    return merged && main?.state === "pending" ? main.why : undefined;
  };
  const filtered = waits.filter((service) => pending(service) === "filtered");
  return {
    all: waits.length - filtered.length,
    read: waits.filter((service) => pending(service) === "running").length,
    filtered,
  };
}

/** Reasons a named fork waits that clear once the forks in flight settle. */
const QUEUED: ReadonlySet<PhaseReason["code"]> = new Set([
  "batch",
  "order",
  "first",
  "room",
  "lane-busy",
]);

const list = (names: readonly string[]) =>
  names.length > 3 ? plural(names.length, "fork") : names.join(", ");

function status(
  input: PhaseViewInput,
  chip: PhaseChip,
  review: string | undefined,
): Status | undefined {
  const { phase, plan, can } = input;
  if (input.pending || ["Done", "Ended", "Superseded"].includes(chip)) return;
  const line = (word: string, text: string, buttons: PhaseButton[], working = false): Status => {
    const shown = buttons.filter((b) => (b === "review" ? !!review : can.has(b)));
    return {
      word,
      working,
      text,
      buttons: shown,
      ...(review && shown.includes("review") ? { review } : {}),
    };
  };
  if (input.quitting && phase?.state !== "paused")
    return line("Paused", "SPI Code is quitting · nothing more is sent.", []);
  const cause = input.modelRead && stopCause(input);
  if (
    phase?.state === "paused" &&
    !cause &&
    (input.modelRead || input.returning || input.quitting || input.history.appPause)
  ) {
    const read = plan && input.modelRead ? inFlight(input, plan).all : 0;
    const pause = input.history.appPause;
    const buttons: PhaseButton[] = input.modelRead ? ["resume", "end"] : ["end"];
    if (pause?.reason === "quit")
      return line("Paused", "SPI Code is quitting · nothing more is sent.", buttons);
    const away = pause?.reason ?? "closed";
    const minutes = Math.floor((pause?.ms ?? 0) / 60_000);
    const hours = Math.floor(minutes / 60);
    const duration =
      hours >= 48
        ? ` for ${Math.floor(hours / 24)} days`
        : hours > 0
          ? ` for ${hours} h`
          : minutes > 0
            ? ` for ${minutes} min`
            : "";
    return input.history.pausedBy === "closed"
      ? line(
          "Paused",
          `SPI Code was ${away}${duration} · nothing was sent while it was ${away}.`,
          buttons,
        )
      : line(
          "Paused",
          `by ${input.history.pausedBy === "copilot" ? "Copilot" : "you"} · nothing more is sent${read ? ` · still reading ${plural(read, "fork")}` : ""}.`,
          buttons,
        );
  }
  if (!plan || !input.modelRead) {
    if (!phase) return line("Not read", "the rollout was not read · nothing is sent.", []);
    return line(
      "Reconnecting",
      `sends held${input.readAt ? ` · last read ${input.clock(Date.parse(input.readAt))}` : ""}`,
      [phase.state === "active" ? "pause" : "end"],
    );
  }
  const { counts, gate } = plan;
  const reviews = () => {
    const requested = plan.waiting.filter(({ reason }) => reason.code === "changes-requested");
    return line(
      "Waiting on you",
      `${counts.toReview} to review on GitHub · ${counts.approved} approved${requested.length ? ` · ${plural(requested.length, "change")} requested` : ""}.`,
      ["review", "deliver", "merge", "end"],
    );
  };
  const approved = () =>
    line(
      "Waiting on you",
      counts.notRead
        ? `${counts.approved} approved · ${counts.notRead} not read.`
        : allApproved(counts)
          ? "every pull request is approved."
          : `${counts.approved} of ${counts.open} approved.`,
      ["deliver", "merge", "end"],
    );
  if (!phase) {
    if (can.has("deliver"))
      return line("Waiting on you", "nothing is sent until you start.", ["deliver"]);
    if (input.scheduled && counts.open > 0) {
      const checking = plan.waiting.filter(({ reason }) => reason.code === "checks-running").length;
      return line(
        "Watching",
        `${checking ? `${checking} in checks` : `${counts.open} open on GitHub`} · not opened by this rollout.`,
        ["review", "merge"],
      );
    }
    if (counts.toReview > 0) return reviews();
    if (can.has("merge")) return approved();
    return line("Waiting on GitHub", "nothing can start until GitHub shows more.", ["review"]);
  }
  if (cause)
    return line(
      "Paused",
      `${"newer" in cause ? `newer commit ${short(cause.newer)}` : stopWords(cause.stop)} · nothing more is sent.`,
      ["end"],
    );
  const held = [...new Set(phase.held?.map(({ service }) => service))];
  const green = new Set(plan.mainSettled.map(({ service }) => service));
  if (held.length && held.every((service) => green.has(service)) && can.has("merge")) {
    const how = plan.mainSettled.filter(({ service }) => held.includes(service));
    const settled = how.every((h) => h.how === "green")
      ? `${held.length === 1 ? "is" : "are"} green on ${input.commit.label}`
      : `settled on ${input.commit.label}${how.every((h) => h.how === "unvalidated") ? " without CI on main" : ""}`;
    return line(
      "Waiting on you",
      `${list(held)} ${settled}${input.merges?.length ? ` · ${list(input.merges)} can merge` : ""}.`,
      ["deliver", "merge", "end"],
    );
  }
  if (chip === "Held") {
    const fork = held.find((service) => !green.has(service)) ?? "the held fork";
    const after = plan.waiting
      .filter(({ reason, target }) => reason.code === "held" && target.service !== fork)
      .map(({ target }) => target.service);
    return line(
      `Waiting on ${fork}`,
      `${after.length ? `${list(after)} ${after.length === 1 ? "waits" : "wait"} for it · ` : ""}you are told when ${fork} is green on ${input.commit.label}.`,
      ["end"],
    );
  }
  if (gate?.code === "not-read")
    return line(
      "Reconnecting",
      `sends held${input.readAt ? ` · last read ${input.clock(Date.parse(input.readAt))}` : ""}`,
      ["pause"],
    );
  if (chip === "Reviews") {
    if (counts.toReview > 0) return reviews();
    if (can.has("merge")) return approved();
    if (can.has("deliver"))
      return line("Waiting on you", "nothing is sent until you start.", ["deliver", "end"]);
    const first = plan.firstPending;
    if (input.firstHeldBy && first)
      return line(
        `Waiting on rollout ${short(input.firstHeldBy)}`,
        `nothing was sent · ${first} goes first and that rollout holds it · it is free when that rollout ends.`,
        ["end"],
      );
    return line(
      counts.notRead ? "Not read" : "Waiting on GitHub",
      counts.notRead
        ? `${counts.notRead} not read · nothing can merge until it is read.`
        : "nothing can merge yet.",
      ["review", "end"],
    );
  }
  if (gate?.code === "scheduled-sync")
    return line(
      `Waiting on the ${input.clock(Date.parse(gate.at))} sync`,
      "nothing is sent until each fork's run and checks have ended.",
      ["pause", "end"],
    );
  if (gate?.code === "other-rollout")
    return line(
      `Waiting on rollout ${short(gate.commit)}`,
      "it is sending · nothing is sent until it ends.",
      ["pause", "end"],
    );
  const { all, read, filtered } = inFlight(input, plan);
  const waits =
    all - read &&
    `waiting on ${read || filtered.length ? `${all - read} more` : plural(all, "fork")}`;
  const settling = filtered.length
    ? filtered.length === 1
      ? `waiting for ${filtered[0]}'s merge to settle · CI on main does not run for this change`
      : `waiting for ${list(filtered)} to settle · CI on main does not run for this change`
    : undefined;
  const next = plan.waiting.some(({ reason }) => QUEUED.has(reason.code));
  const parts =
    phase.kind === "merge"
      ? [
          settling,
          read && `${read} in CI on main`,
          waits,
          read && next && "merges the next when they pass",
        ]
      : [read && `${read} syncing or in checks`, waits, "sends the next when they pass"];
  if (all || filtered.length)
    return line("Working", `${parts.filter(Boolean).join(" · ")}.`, ["review", "pause"], true);
  if (gate?.code === "environment")
    return line("Waiting on the environment", "nothing is sent until it is free.", [
      "pause",
      "end",
    ]);
  if (plan.waiting.some(({ reason }) => reason.code === "room" || reason.code === "lane-busy"))
    return line("Waiting on lane room", "sends the next when a lane is free.", ["pause", "end"]);
  return line("Waiting on GitHub", "the next read decides.", ["review", "pause", "end"]);
}

function sidebar(
  chip: PhaseChip,
  status: Status | undefined,
  input: PhaseViewInput,
  taking: number | undefined,
): string {
  const counts = input.plan?.counts && { ...input.plan.counts, taking: taking ?? 0 };
  const known = counts && input.modelRead;
  switch (chip) {
    case "Delivering":
      return known
        ? `Delivering · ${counts.open} of ${counts.taking} open`
        : "Delivering · Not read";
    case "Merging":
      return known ? `Merging · ${counts.merged} of ${counts.taking} merged` : "Merging · Not read";
    case "Reviews":
      return !known || (!counts.toReview && counts.notRead)
        ? "Reviews · Not read"
        : counts.toReview
          ? `Reviews · ${counts.toReview} to do`
          : allApproved(counts)
            ? "Reviews · all approved"
            : `Reviews · ${counts.approved} of ${counts.open} approved`;
    case "Paused": {
      const cause = input.modelRead && stopCause(input);
      if (cause) return `Paused · ${"newer" in cause ? "newer commit" : stopWords(cause.stop)}`;
      return input.history.appPause?.reason === "quit"
        ? "Paused · for quit"
        : input.history.pausedBy === "closed"
          ? `Paused · was ${input.history.appPause?.reason ?? "closed"}`
          : input.history.pausedBy === "copilot"
            ? "Paused · by Copilot"
            : "Paused · by you";
    }
    case "Held":
      return `Held · ${status?.word.replace(/^Waiting on /u, "") ?? input.phase?.held?.[0]?.service ?? "a fork"}`;
    default:
      return chip;
  }
}

function endWords(input: PhaseViewInput, chip: PhaseChip, count: RolloutPhaseView["count"]) {
  const { history, clock, commit, phase } = input;
  const none =
    typeof count === "object" && count.noRun
      ? ` CI on main did not run for this change on ${count.noRun}.`
      : "";
  const green =
    typeof count === "object"
      ? `${count.green} of ${count.taking} ${none ? "done" : "green"} on ${commit.label}.${none}`
      : `Not read on ${commit.label}.`;
  if (chip === "Done") {
    const one = typeof count === "object" && count.taking === 1;
    const all =
      typeof count !== "object"
        ? green
        : none
          ? `All ${plural(count.taking, "fork")} ${one ? "has" : "have"} ${commit.label}.${none}`
          : `All ${plural(count.taking, "fork")} ${one ? "is" : "are"} green on ${commit.label}.`;
    const times = [
      history.started ? `Started ${clock(history.started)}` : undefined,
      history.finished ? `finished ${clock(history.finished)}` : undefined,
    ].filter(Boolean);
    return { words: [all, times.length ? `${times.join(", ")}.` : ""].filter(Boolean).join(" ") };
  }
  if (chip === "Superseded" && phase?.supersededBy)
    return {
      words: `Superseded by ${short(phase.supersededBy)}${history.finished ? ` at ${clock(history.finished)}` : ""}. ${green} The table shows what was left.`,
      supersededBy: phase.supersededBy,
    };
  if (chip === "Ended")
    return {
      words: `Ended${history.finished ? ` at ${clock(history.finished)}` : ""}. ${green} Open pull requests stay open on GitHub.${typeof count === "object" && count.green >= count.taking ? "" : " Plan rollout › on the Template tab plans what is left in a new thread."}`,
    };
}

/** A switch that is off leads the line only when it is why the start this read would offer is not. */
function switchedOff(shown: Status, input: PhaseViewInput): Status {
  const stopping = input.can.has("deliver") || input.can.has("merge") ? [] : (input.stopping ?? []);
  const [lead, ...rest] = [...new Set([...stopping, ...(input.off ?? [])])].map(
    (name) =>
      [`${name === "SPI_CODE_ROLLOUT" ? "Merging" : "Delivery"} is off`, `${name}=0`] as const,
  );
  if (!lead) return shown;
  const own = shown.text.replace(/\.$/u, "");
  if (!stopping.length) return { ...shown, text: `${[own, ...lead, ...rest.flat()].join(" · ")}.` };
  const keep = shown.word !== "Waiting on GitHub" && shown.word !== "Waiting on you";
  const text = [lead[1], ...rest.flat(), ...(keep ? [shown.word, own] : [])].join(" · ");
  return { ...shown, word: lead[0], text: `${text}.`, working: keep && shown.working };
}

export function rolloutPhaseView(input: PhaseViewInput): RolloutPhaseView {
  const { plan, phase } = input;
  const chip = chipOf(phase, plan);
  const commit = input.commit.label;
  const closed = chip === "Ended" || chip === "Superseded";
  const shownCount =
    plan && shownCounts(plan, new Set(phase?.targets?.map(({ service }) => service)));
  const count: RolloutPhaseView["count"] =
    shownCount && input.modelRead && plan.gate?.code !== "not-read"
      ? {
          green: shownCount.green,
          taking: shownCount.taking,
          notRead: shownCount.notRead,
          ...(shownCount.noRun ? { noRun: shownCount.noRun } : {}),
        }
      : "not read";
  const shown = closed ? undefined : status(input, chip, reviewLink(input));
  const line = shown && switchedOff(shown, input);
  const syncAt = typeof input.sync === "object" ? input.sync.at : undefined;
  const syncChanges = !!plan && plan.counts.taking > plan.counts.merged;
  const end = endWords(input, chip, count);
  return {
    commit: input.commit.sha,
    ...(phase ? { phaseId: phase.id } : {}),
    chip,
    count,
    read: {
      ...(input.readAt ? { at: input.readAt } : {}),
      ...(closed ? {} : { each: input.fast ? "minute" : "5 min" }),
    },
    sidebar: sidebar(chip, shown, input, shownCount?.taking),
    ...(input.can.has("end") ? { open: true } : {}),
    ...(line
      ? {
          status:
            syncAt && syncChanges && line.word !== "Not read" ? { ...line, sync: syncAt } : line,
        }
      : {}),
    ...(phase || !input.draft ? {} : { plan: planBlock({ ...input, draft: input.draft }) }),
    rows: rowWords(input, commit),
    ...(end ? { end } : {}),
  };
}

export function templateCommit(
  model: Pick<RolloutModel, "target" | "forks" | "phaseEvidence">,
  state: StartedRolloutPhase["state"] | undefined,
  started = !!state && state !== "not-approved",
): NonNullable<PhaseRows["commit"]> {
  const ahead = model.phaseEvidence?.ahead;
  const template = {
    target: model.target,
    history: model.phaseEvidence?.history ?? [],
    ...(ahead ? { ahead } : {}),
  };
  const sent = !!state && state !== "not-approved" && state !== "ended";
  const forks = model.forks.filter(({ skip }) => skip !== "mirror");
  const rolledOut =
    forks.length > 0 &&
    forks.every(({ phaseEvidence: fork }) => carriesTemplateTarget(template, fork?.mainMarker));
  return { sha: model.target.sha, sent, started, rolledOut };
}

type Evidence = ReturnType<typeof phaseEvidence>;
type StoredPhase = NonNullable<ReturnType<PhaseStore["read"]>>;
type Offer = { refusal: string } | { draft: PhaseDraft; free: readonly { service: string }[] };

export interface PhaseViewSource {
  savedSweep: LatestSweep;
  store: PhaseStore;
  project(
    evidence: Evidence,
    phase: StoredPhase,
  ): { plan: PhasePlan; stops: PhaseStop[]; crons: string[] | undefined };
  /** The host's own answer to a start: a refusal, or the draft it would raise. */
  offer(threadId: string, kind: PhaseDraft["kind"], evidence: Evidence, switches?: boolean): Offer;
  singles(evidence: Evidence, phase: StoredPhase): ReadonlyMap<string, { state: string }>;
  needsRead(evidence: Evidence): boolean;
  reservation(repo: string): string | undefined;
  pendingCard(threadId: string): boolean;
  events(threadId: string): readonly ThreadEvent[];
  threads(): readonly ThreadSummary[];
  clock?(at: number): string;
  off?(): readonly string[];
}

/** What the store's operate accepts for this phase now. */
export function phaseActions(
  store: PhaseStore,
  threadId: string,
  phase: StoredPhase,
  plan: PhasePlan | undefined,
  newer: string | undefined,
): Set<PhaseButton> {
  const can = new Set<PhaseButton>();
  if (!store.blocksSettlement(threadId)) return can;
  can.add("end");
  if (phase.state === "active") can.add("pause");
  if (
    phase.state === "paused" &&
    !store.returning(phase.id) &&
    !store.isQuitting() &&
    !plan?.stops.length &&
    (!newer || newer === phase.commit.sha || phase.newer === "finish-first") &&
    store.otherRollout(phase.commit.sha) === false
  )
    can.add("resume");
  return can;
}

const hhmm = (at: number) =>
  new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const latestIso = (...times: (string | undefined)[]) =>
  times
    .filter((at): at is string => !!at && Number.isFinite(Date.parse(at)))
    .sort()
    .at(-1);

function scheduledOnly(read: NonNullable<Evidence>, forks: readonly RolloutFork[]) {
  if (!read.schedule.currentReadAt) return false;
  const open = forks.filter(({ phaseEvidence: data }) => data?.prsRead && data.pr);
  return (
    open.length > 0 &&
    open.every(({ repo, phaseEvidence }) => {
      const row = read.schedule.read?.forks[repo];
      const created = Date.parse(phaseEvidence?.pr?.createdAt ?? "");
      return (
        !!row?.slot &&
        (row.scheduledRun === "ended" || row.scheduledRun === "running") &&
        created >= Date.parse(row.slot)
      );
    })
  );
}

/** Whether a whole sweep read GitHub after a closed rollout's last act and judged every merge it made. */
function closedRead(
  read: Evidence,
  { id, commit, targets }: StoredPhase,
  { counts }: PhasePlan,
  closedAt: number | undefined,
  store: PhaseStore,
): boolean {
  const model = read?.model;
  if (!model || !read.targetRead || counts.notRead > 0 || closedAt === undefined) return false;
  const attempts = new Map(targets.map(({ service }) => [service, store.attempt(id, service)]));
  const last = Math.max(
    closedAt,
    ...[...attempts.values()].map((attempt) => {
      if (attempt?.state === "sending") return Number.POSITIVE_INFINITY;
      const intent = attempt?.intent;
      return intent ? (intent.receipt?.sendEndedAt ?? intent.intentAt) : 0;
    }),
  );
  return model.forks
    .filter(({ skip }) => skip !== "mirror")
    .every(({ service, repo, phaseEvidence: fork }) => {
      if (!forkReadAfter(read, repo, last)) return false;
      const { latestMerge: merge, latestSettlement: result } = fork ?? {};
      const attempt = attempts.get(service);
      const own =
        (!!merge && Date.parse(merge.at) >= Date.parse(commit.at)) ||
        (attempt?.state === "applied" && attempt.intent?.tool === "merge_pr");
      return (
        !own ||
        result?.state === "settled" ||
        (result?.state === "red" && !result.repairUnread && !result.newerMainRunning)
      );
    });
}

/** The thread's phase view from the latest sweep, the phase store and the thread's own lines. */
export function phaseViews(source: PhaseViewSource) {
  let cached: { saved: unknown; evidence: Evidence } | undefined;
  const closed = new Map<string, { view: RolloutPhaseView; plan?: PhasePlan }>();
  const evidence = () => {
    const saved = source.savedSweep();
    if (!cached || cached.saved !== saved) cached = { saved, evidence: phaseEvidence(saved) };
    return afterRolloutReturn(cached.evidence, source.store);
  };
  const history = (threadId: string, phaseId: string | undefined): PhaseViewInput["history"] => {
    const lines = source
      .events(threadId)
      .flatMap((event) => (event.type === "phase.changed" ? [event] : []));
    const pause = lines
      .filter((line) => line.phaseId === phaseId && line.action === "pause")
      .at(-1);
    const started = lines.find(({ action }) => action === "approved")?.at;
    const finished = lines
      .filter(({ action }) => ["done", "end", "supersede"].includes(action))
      .at(-1)?.at;
    const appPause = phaseId ? source.store.appPause(phaseId) : undefined;
    return {
      ...(pause
        ? {
            pausedBy:
              appPause || pause.by === "SPI Code"
                ? "closed"
                : pause.by === "Copilot"
                  ? "copilot"
                  : "you",
          }
        : {}),
      ...(appPause ? { appPause } : {}),
      ...(started ? { started } : {}),
      ...(finished ? { finished } : {}),
    };
  };
  const offered = (threadId: string, kind: PhaseDraft["kind"], read: Evidence, switches = true) => {
    const offer = source.offer(threadId, kind, read, switches);
    return "refusal" in offer || !offer.free.length ? undefined : offer.draft;
  };
  const snapshot = (threadId: string, sha: string) => {
    const id = source.store.latest(threadId);
    const phase = id ? source.store.read(id) : undefined;
    const open = source.store.blocksSettlement(threadId);
    const key = phase && !open ? `${phase.id}:${phase.state}` : undefined;
    const kept = key && closed.get(key);
    if (kept) return kept;
    const quitting = source.store.isQuitting();
    const returning = source.store.returning(id);
    const blocked = quitting || returning;
    const read = blocked ? undefined : evidence();
    const model = read?.model;
    let plan: PhasePlan | undefined;
    let crons: readonly string[] | undefined;
    let draft: PhaseViewInput["draft"];
    let can = new Set<PhaseButton>();
    let merges: PhaseDraft | undefined;
    if (phase) {
      if (!blocked) ({ plan, crons } = source.project(read, phase));
      const newer = read?.targetRead ? model?.target.sha : undefined;
      can = phaseActions(source.store, threadId, phase, plan, newer);
    } else {
      const drawn = phaseDraft(read, sha, "deliver", source.store, source.project);
      if (!drawn && model && read.targetRead && model.target.sha !== sha) return undefined;
      if (drawn) {
        const targets = drawn.draft.targets.map(({ service, repo }) => ({ service, repo }));
        ({ plan, crons } = source.project(read, {
          id: `plan:${threadId}`,
          kind: "deliver",
          commit: drawn.draft.commit,
          targets,
          ledger: Object.fromEntries(targets.map(({ service }) => [service, { state: "pending" }])),
          state: "active",
          held: [],
          stops: [],
        }));
        draft = {
          targets: targets.length,
          leftOut: drawn.draft.leftOut?.length ?? 0,
          current: drawn.draft.leftOut?.filter(({ reason }) => reason === "current").length ?? 0,
        };
      }
    }
    if (
      (!phase || (phase.state === "finished" && phase.kind === "deliver")) &&
      offered(threadId, "deliver", read)
    )
      can.add("deliver");
    if (!phase || phase.state === "finished") {
      merges = offered(threadId, "merge", read);
      if (merges) can.add("merge");
    }
    const first = plan?.firstPending;
    const firstRepo = model?.forks.find(({ service }) => service === first)?.repo;
    const holder = firstRepo && source.reservation(firstRepo);
    const single =
      phase && plan?.singleFirst && source.singles(read, phase).get(plan.singleFirst)?.state;
    const readAt = latestIso(source.savedSweep()?.view.sweptAt, read?.source.facts.rolloutRead?.at);
    const lines = history(threadId, phase?.id);
    const shown = rolloutPhaseView({
      commit: {
        sha,
        label: model?.target.sha === sha ? model.target.label : short(sha),
        ...(phase
          ? { at: phase.commit.at }
          : model?.target.sha === sha
            ? { at: model.target.at }
            : {}),
      },
      phase,
      plan,
      modelRead: !!model,
      forks: model?.forks ?? [],
      ...(model?.phaseEvidence ? { template: model.phaseEvidence } : {}),
      ...(draft ? { draft } : {}),
      can,
      ...(merges ? { merges: merges.targets.map(({ service }) => service) } : {}),
      ...(holder && holder !== sha ? { firstHeldBy: holder } : {}),
      ...(read?.targetRead && model && model.target.sha !== sha ? { newer: model.target.sha } : {}),
      ...(single && ["sent", "applied", "unknown"].includes(single) ? { single } : {}),
      scheduled: !!read && scheduledOnly(read, model?.forks ?? []),
      pending: phase?.state === "not-approved" || source.pendingCard(threadId),
      quitting,
      returning,
      sync: nextSync(crons, new Date(Math.max(read?.now?.getTime() ?? 0, Date.now()))),
      ...(readAt ? { readAt } : {}),
      fast: !quitting && (!!read || returning) && source.needsRead(read),
      history: lines,
      clock: source.clock ?? hhmm,
      ...(source.off?.().length ? { off: source.off() } : {}),
      stopping: (source.off?.() ?? []).filter((name) =>
        offered(threadId, name === "SPI_CODE_ROLLOUT" ? "merge" : "deliver", read, false),
      ),
    });
    const result = { view: shown, ...(plan ? { plan } : {}) };
    if (key && phase && plan && closedRead(read, phase, plan, lines.finished, source.store))
      closed.set(key, result);
    return result;
  };
  const view = (threadId: string, sha: string) => snapshot(threadId, sha)?.view;
  const rows = (): PhaseRows => {
    const threads: PhaseRows["threads"] = {};
    for (const { id, thread, status } of source.threads()) {
      if (thread.scope !== "template" || !thread.rollout) continue;
      if (status === "Settled" && !source.store.latest(id)) continue;
      try {
        const shown = view(id, thread.rollout);
        if (shown) threads[id] = { chip: shown.chip, words: shown.sidebar };
      } catch (error) {
        console.error("Could not project a rollout thread's phase.", error);
      }
    }
    const model = evidence()?.model;
    if (!model) return { threads };
    const latest = source.store.latestForCommit(model.target.sha);
    return {
      threads,
      commit: templateCommit(
        model,
        latest ? source.store.read(latest)?.state : undefined,
        source.store.approvedForCommit(model.target.sha),
      ),
    };
  };
  return { view, rows, snapshot };
}
