// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { isDeepStrictEqual } from "node:util";
import type { Card } from "@spi-code/contracts";
import {
  AREAS,
  carriesTemplateTarget,
  Gh,
  latestTemplateMerge,
  median,
  nextFire,
  type PastPrFact,
  type PhasePlan,
  type PhaseWait,
  type PrFact,
  pool,
  prVerdict,
  readPhaseRunDurations,
  toCrons,
} from "@spi-code/core";
import { z } from "zod";
import type { SendExec } from "../exec/send-credential.js";
import { allApproved, leftOutSentence, shownCounts } from "../threads/phase-words.js";
import { observePhaseMerge } from "./merge-pr-reconcile.js";
import { bindMergePr, MERGE_SEND_TIMEOUT_MS, mergeBinding, sendMergePr } from "./merge-pr-send.js";
import { approvedHeads, clockAt, noteSyncWarning, rememberRead } from "./phase-alerts.js";
import {
  afterRolloutReturn,
  currentPhasePlan,
  forkReadAfter,
  mergeFences,
  mergeReadAfter,
  type PhaseEvidence,
  phaseCrons,
  singleDeliveries,
} from "./phase-evidence.js";
import { reconcilePhases } from "./phase-reconcile.js";
import type { PhaseStore } from "./phase-store.js";
import type { CardStore } from "./store.js";
import { commitSha, readTemplateMain } from "./sync-template-bindings.js";
import { bindSyncTemplate, dispatchSyncTemplate, SEND_TIMEOUT_MS } from "./sync-template-send.js";
import {
  bindingExec,
  type TemplateWriteBinding,
  withTemplateAdmission,
} from "./template-admission.js";

type Phase = NonNullable<ReturnType<PhaseStore["read"]>>;
const scheduleBaseline = z.record(
  z.string(),
  z.object({ number: z.number(), head: z.string(), approved: z.boolean() }).nullable(),
);
const mergeEnd = z.object({ approved: z.array(z.string()) });
const approvedWords = (open: number) =>
  open === 1
    ? "The pull request is approved on GitHub."
    : `All ${open} pull requests are approved on GitHub.`;
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

type BatchMerge = { number: number; headSha: string; mergeSha: string };

function batchFacts(
  { source, targetRead, environment, schedule }: NonNullable<PhaseEvidence>,
  ownMerges: ReadonlyMap<string, BatchMerge>,
  next?: NonNullable<PhaseEvidence>,
) {
  const { github, rolloutRead, sweep, ...facts } = source.facts;
  for (const area of AREAS) {
    if (area === "github") continue;
    const { at: _at, ...sample } = facts[area];
    Object.assign(facts, { [area]: sample });
  }
  if (facts.runs.data && ownMerges.size) {
    facts.runs = {
      ...facts.runs,
      data: Object.fromEntries(
        Object.entries(facts.runs.data).map(([repo, row]) => {
          const merge = ownMerges.get(repo);
          return [
            repo,
            merge ? { ...row, main: row.main.filter(({ sha }) => sha !== merge.mergeSha) } : row,
          ];
        }),
      ),
    };
  }
  const sweepStart = Date.parse(sweep?.at ?? "");
  const { data, at: _at, ...githubRead } = github;
  const { repos, lists, rate: _rate, ...other } = data ?? {};
  const withoutMerge = (repo: string, prs: PrFact[], total?: number) => {
    const merge = ownMerges.get(repo);
    if (!merge) return { prs, total };
    const left = next
      ? prs.filter((pr) => pr.number !== merge.number || pr.headSha !== merge.headSha)
      : prs;
    return {
      prs: left.map(({ mergeState: _mergeState, ...pr }) => pr),
      total: total === undefined ? undefined : total - (prs.length - left.length),
    };
  };
  const pastMerge = (repo: string, past: readonly PastPrFact[] | undefined) => {
    const own = ownMerges.get(repo);
    const last = latestTemplateMerge(past?.filter(({ number }) => number !== own?.number));
    return past && { number: last?.number, at: last?.mergedAt, sha: last?.mergeSha };
  };
  const githubFacts = {
    ...githubRead,
    data: data && {
      ...other,
      repos: Object.fromEntries(
        Object.entries(repos ?? {}).map(([repo, row]) => {
          const { prs, total } = withoutMerge(repo, row.prs, row.openPrs);
          const main =
            prs.length !== row.prs.length ? next?.source.facts.github.data?.repos[repo] : row;
          const { head, marker } = main ?? {};
          const pastPrs = pastMerge(repo, row.pastPrs);
          return [repo, { ...row, head, marker, prs, openPrs: total, pastPrs }];
        }),
      ),
      lists:
        lists &&
        Object.fromEntries(
          Object.entries(lists).map(([repo, entries]) => [
            repo,
            Object.fromEntries(
              Object.entries(entries).map(([kind, list]) => {
                const { observedAt, ...read } = list.read;
                const at = Date.parse(observedAt);
                const time =
                  observedAt === rolloutRead?.at ||
                  (sweep && at >= sweepStart && at <= sweepStart + sweep.ms)
                    ? null
                    : observedAt;
                let data: unknown = list.data;
                if (kind === "pastPrs") data = pastMerge(repo, entries.pastPrs.data?.rows);
                if (kind === "pullRequests" && entries.pullRequests.data) {
                  const { rows, total, ...rest } = entries.pullRequests.data;
                  const kept = withoutMerge(repo, rows, total);
                  data = { ...rest, rows: kept.prs, total: kept.total };
                }
                return [kind, { data, read: { ...read, observedAt: time } }];
              }),
            ),
          ]),
        ),
    },
  };
  const scope = rolloutRead && {
    templateMain: rolloutRead.templateMain,
    forks: Object.fromEntries(
      Object.entries(rolloutRead.forks).map(([repo, { readAt, ...row }]) => [
        repo,
        {
          ...row,
          readAt: readAt === rolloutRead.at ? true : readAt,
          current:
            (row.scheduledRun === "ended" && row.checksEnded && readAt === rolloutRead.at) ||
            schedule.currentReadAt === rolloutRead.at,
        },
      ]),
    ),
  };
  return { facts, errors: sweep?.errors, githubFacts, scope, targetRead, environment };
}

function stopWords(stop: PhasePlan["stops"][number]) {
  const { service } = stop;
  switch (stop.code) {
    case "main-failed":
      return `${service} failed CI on main`;
    case "pr-failed":
      return `${service} checks failed`;
    case "send-unknown":
      return `${service}'s send is not confirmed`;
    case "local-refusal":
      return stop.reason;
    case "step-limit":
      if (stop.step === "reverted") return `${service}'s template change was reverted`;
      if (stop.step === "read") return `${service} could not be read before its limit`;
      if (stop.step === "binding") return `${service} could not confirm its send before its limit`;
      if (stop.id.includes(":sync:scheduled:"))
        return `${service}'s scheduled sync wait ran past its limit`;
      return `${service} ${stop.step === "main" ? "CI on main" : stop.step === "sync" ? "Sync Template" : "checks"} ran past its limit`;
  }
}

function waitWords(reason: PhasePlan["waiting"][number]["reason"] | undefined): string {
  switch (reason?.code) {
    case "not-read":
      return `SPI Code couldn't verify ${
        {
          target: "the rollout commit",
          fleet: "the forks in the rollout",
          schedule: "the sync schedule",
          environment: "the environment",
          "other-rollout": "whether another rollout is sending",
          history: "the forks' history",
          lanes: "the available lanes",
          fork: "this fork",
          ledger: "the rollout's send records",
          prs: "the pull requests",
          marker: "the template commit on GitHub",
          checks: "the checks",
          review: "the review decision",
          mergeability: "whether the pull request can merge",
          "auto-merge": "whether auto-merge is on",
        }[reason.fact]
      }`;
    case "stopped":
      return `${reason.stops.map(stopWords).join("; ")} and the rollout is paused`;
    case "newer-commit":
      return `${reason.sha.slice(0, 7)} is on osdu-spi main and the rollout is paused`;
    case "scheduled-sync":
      return `the rollout is waiting for the scheduled sync and checks on ${reason.forks.join(", ")}`;
    case "other-rollout":
      return `rollout ${reason.commit.slice(0, 7)} is sending`;
    case "environment":
      return "the environment cannot take deploys";
    case "paused":
      return "the rollout is paused";
    case "first":
      return `${reason.forks.join(", ")} must go first`;
    case "order":
      return `this fork waits for ${reason.forks.join(", ")}`;
    case "held":
      return `${reason.forks.join(", ")} ${reason.forks.length === 1 ? "is" : "are"} held`;
    case "batch":
      return `the rollout is waiting for ${reason.forks.join(", ")}`;
    case "sync-active":
      return "Sync Template is already running on this fork";
    case "sync-not-read":
      return "SPI Code couldn't read this fork's Sync Template runs";
    case "lane-busy":
      return "this fork already has work in a deploy lane";
    case "room":
      return "all deploy lanes are full";
    case "already-open":
    case "other-commit":
      return "this fork has an open pull request; Sync again waits until delivery ends";
    case "merged":
    case "on-commit":
    case "current":
      return "this fork is already on the rollout commit";
    case "mirror":
      return "this fork mirrors upstream";
    case "nothing-to-take":
      return "this fork has nothing to take from the rollout commit";
    default:
      return "the rollout has not cleared this fork to send";
  }
}

export class PhaseRunner {
  private readonly inFlight = new Set<Promise<void>>();
  private readonly dispatchRepos = new Set<string>();
  private active = false;

  constructor(
    private readonly phases: PhaseStore,
    private readonly cards: CardStore,
    private readonly exec: SendExec,
    private readonly signal: AbortSignal,
    private readonly changed: () => void,
    private readonly sending?: (active: boolean) => void,
  ) {}

  isDispatching(repo: string) {
    return this.dispatchRepos.has(repo.toLowerCase());
  }

  private async waitLength(repo: string, step: PhaseWait["step"]) {
    const minute = 60_000;
    if (step === "read" || step === "reverted") return 60 * minute;
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(15_000)]);
    try {
      const history = await readPhaseRunDurations(
        new Gh(bindingExec(this.exec, signal)),
        repo,
        step === "binding" ? "checks" : step,
      );
      const typical = median(history);
      return typical === undefined
        ? 60 * minute
        : Math.max((step === "sync" ? 20 : 60) * minute, 2 * typical);
    } catch (error) {
      if (!this.signal.aborted)
        console.error(`Could not read ${step} run history for ${repo}.`, error);
      return 60 * minute;
    }
  }

  async measureWaits(evidence: PhaseEvidence, phase: Phase, current: () => boolean) {
    evidence = afterRolloutReturn(evidence, this.phases);
    if (!phase.authorization || !evidence || (phase.state !== "active" && phase.state !== "paused"))
      return;
    const { waits } = this.view(evidence, phase);
    const scope = evidence.schedule.read;
    const scheduledRead = new Set(
      Object.values(scope?.forks ?? {}).flatMap((row) =>
        row?.readAt &&
        row.readAt === scope?.at &&
        row.readAt === evidence.schedule.currentReadAt &&
        row.scheduledRun !== "not read"
          ? [row.repo]
          : [],
      ),
    );
    const read = new Map(
      (evidence.model?.forks ?? []).flatMap(({ repo, phaseEvidence }) => {
        if (!phaseEvidence || waits.some((wait) => wait.repo === repo && wait.step === "read"))
          return [];
        const scope = evidence.schedule.currentReadAt ? evidence.schedule.read : undefined;
        const at = Date.parse(
          scope ? (scope.forks[repo]?.readAt ?? "") : (evidence.source.facts.sweep?.at ?? ""),
        );
        return Number.isFinite(at) && at <= +evidence.now ? [[repo, at] as const] : [];
      }),
    );
    const missing = waits.filter((wait) => this.phases.limits(phase.id, [wait]).length === 0);
    const lengths = await pool(
      missing,
      3,
      async (wait) =>
        [
          wait.id,
          wait.id.includes(":sync:scheduled:")
            ? 60 * 60_000
            : await this.waitLength(wait.repo, wait.step),
        ] as const,
    );
    if (current() && !this.signal.aborted && afterRolloutReturn(evidence, this.phases))
      this.phases.measureWaits(
        phase.id,
        waits,
        read,
        new Map(lengths),
        +evidence.now,
        scheduledRead,
      );
  }

  charges(evidence: PhaseEvidence) {
    const deliveries = this.phases.deliveryCharges((repo, intent) =>
      forkReadAfter(evidence, repo, intent.receipt?.sendEndedAt ?? intent.intentAt),
    );
    return [
      ...deliveries,
      ...this.phases.mergeAttempts().flatMap(({ intent, state }) => {
        const repo = intent.mergePr?.repo;
        return repo &&
          (state !== "applied" ||
            !mergeReadAfter(evidence, repo, intent.receipt?.sendEndedAt ?? intent.intentAt))
          ? [repo.toLowerCase()]
          : [];
      }),
    ];
  }

  view(
    evidence: PhaseEvidence,
    phase: Phase,
    charges: readonly string[] = [],
    except?: string,
    batch?: ReadonlySet<string>,
  ) {
    evidence = afterRolloutReturn(evidence, this.phases);
    const singles = singleDeliveries(
      evidence,
      phase,
      this.phases.get(phase.id)?.leftOut ?? [],
      this.cards,
      except,
    );
    return currentPhasePlan(
      evidence,
      phase,
      this.phases,
      charges,
      singles,
      phase.kind === "merge"
        ? mergeFences(evidence, this.phases, this.cards, phase, batch, except)
        : undefined,
    );
  }

  private plan(
    evidence: PhaseEvidence,
    phase: Phase,
    except?: string,
    batch?: ReadonlySet<string>,
  ) {
    return this.view(
      evidence,
      phase,
      [...this.cards.laneCharges(), ...this.charges(evidence)],
      except,
      batch,
    ).plan;
  }

  private failed(id: string, service: string, reason: string) {
    this.phases.note(id, `failed:${service}`, `${service}: ${reason}`, "stop");
  }

  refreshSending(evidence: PhaseEvidence) {
    if (!this.sending) return;
    const active =
      this.phases.enabled &&
      !this.phases.isQuitting() &&
      !this.signal.aborted &&
      this.phases.livePhases().some(({ id }) => {
        const phase = this.phases.read(id);
        if (!phase?.authorization || phase.state !== "active" || this.phases.reopenedAt(id))
          return false;
        const { word } = this.plan(evidence, phase);
        return word === "delivering" || word === "merging";
      });
    if (active === this.active) return;
    this.active = active;
    this.sending(active);
  }

  async pauseForQuit() {
    this.phases.pauseSending();
    this.refreshSending(undefined);
    this.changed();
    if (!this.inFlight.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(this.inFlight),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            console.warn("Quitting before the rollout send confirmed its result.");
            resolve();
          }, Math.max(SEND_TIMEOUT_MS, MERGE_SEND_TIMEOUT_MS) + 1_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  cancelQuit(latest: () => PhaseEvidence) {
    this.phases.cancelQuit();
    this.refreshSending(latest());
    this.changed();
    return this.cards.wakeWaiting(this.signal);
  }

  /** What only feeds a notice never keeps a phase from being reconciled. */
  private alert(run: () => void) {
    try {
      run();
    } catch (error) {
      console.error("Could not prepare a rollout notice.", error);
    }
  }

  /** The gate, or what stops a rollout no phase is sending: a newer commit or a failed main run. */
  private stopOf(phase: Phase, { gate, word, stoppedBy }: PhasePlan) {
    if (phase.state !== "finished" || word !== "stopped" || gate?.code !== "inactive") return gate;
    if (stoppedBy?.code !== "stopped") return stoppedBy;
    return { ...stoppedBy, stops: stoppedBy.stops.filter(({ code }) => code === "main-failed") };
  }

  /** Notes what this read shows, and gives the line a done Merge says once it closes. */
  observe(evidence: PhaseEvidence, phase: Phase, plan: PhasePlan): string | undefined {
    this.alert(() =>
      rememberRead(
        this.phases,
        evidence,
        phase,
        plan,
        plan.gate?.code === "not-read" ? waitWords(plan.gate) : undefined,
      ),
    );
    if (evidence?.targetRead) {
      this.observeReturn(evidence, phase, plan);
      this.phases.rememberPullRequests(phase.id, this.pullRequests(evidence));
      const settled = new Map(plan.mainSettled.map(({ service, how }) => [service, how]));
      const endingNext =
        phase.kind === "merge" &&
        plan.word !== "held" &&
        this.phases.noteData(phase.id, "merge-finished") === undefined;
      for (const { service, stopId } of phase.held ?? []) {
        const how = settled.get(service);
        if (how)
          this.phases.note(
            phase.id,
            `held-green:${stopId}`,
            how === "green"
              ? `${service}'s main is green on ${phase.commit.label}. Read from GitHub.`
              : `${service} settled on ${phase.commit.label} without a CI run on main. Read from GitHub.`,
            phase.state === "finished" && !endingNext ? "done" : "progress",
          );
      }
      this.alert(() => noteSyncWarning(this.phases, evidence, phase, plan));
    }
    if (!phase.authorization) return;
    this.sendNotes(phase);
    if (phase.kind === "merge") {
      return this.observeMerge(evidence, phase, plan);
    }
    const failed: string[] = [];
    let singleFailure: string | undefined;
    for (const { service } of phase.targets) {
      const attempt = this.phases.attempt(phase.id, service);
      if (attempt?.state === "failed") {
        failed.push(service);
        if (attempt.outcome?.reason) this.failed(phase.id, service, attempt.outcome.reason);
      }
    }
    if (plan.singleFirst) {
      const single = singleDeliveries(
        evidence,
        phase,
        this.phases.get(phase.id)?.leftOut ?? [],
        this.cards,
      ).get(plan.singleFirst);
      if (single?.state === "failed") {
        failed.push(plan.singleFirst);
        singleFailure = single.reason ?? "The single-fork card did not send.";
        this.failed(phase.id, plan.singleFirst, singleFailure);
      }
    }
    const model = evidence?.model;
    if (!evidence?.targetRead || !model?.phaseEvidence) return;
    const gate = this.stopOf(phase, plan);
    if (gate?.code === "newer-commit") {
      this.phases.note(
        phase.id,
        `newer:${gate.sha}`,
        `${gate.sha.slice(0, 7)} is on osdu-spi main. Paused: nothing more is sent.`,
        "stop",
      );
      if (phase.state !== "finished") return;
    }
    if (gate?.code === "stopped") {
      for (const stop of gate.stops) {
        const words =
          stop.code === "send-unknown" ? `${stop.service}: send not confirmed` : stopWords(stop);
        this.phases.note(
          phase.id,
          `stop:${stop.id}`,
          `${words}. ${stop.code === "step-limit" && stop.fact ? `${stop.fact} ` : ""}Paused: nothing more is sent.`,
          "stop",
        );
      }
    }
    const template = { ...model.phaseEvidence, target: phase.commit };
    const prs = model.forks.flatMap(({ repo, service, phaseEvidence }) => {
      const pr = phaseEvidence?.prsRead && phaseEvidence.pr;
      return pr &&
        phase.targets.some((target) => target.service === service && target.repo === repo) &&
        !pr.checksCut &&
        prVerdict(pr) === "green" &&
        carriesTemplateTarget(template, pr.headMarker)
        ? [{ service, pr }]
        : [];
    });
    const opened = new Map(
      prs
        .filter(({ service }) => phase.ledger[service]?.state === "applied")
        .map(({ service, pr }) => [
          `green:${service}:${pr.number}:${pr.headSha}`,
          `${service} #${pr.number} opened and passed its checks.`,
        ]),
    );
    this.phases.note(phase.id, [...opened.keys()], ([first, ...rest]) => {
      if (rest.length) return `${rest.length + 1} pull requests opened and passed their checks.`;
      const line = first && opened.get(first);
      if (!line) throw new Error("Missing the checked pull request for a rollout note.");
      return line;
    });
    this.scheduleNotes(evidence, phase, plan);
    if (phase.state === "finished" && plan.word === "reviews" && allApproved(plan.counts))
      this.phases.note(
        phase.id,
        ["delivery-all-approved", ...approvedHeads(evidence, phase)],
        approvedWords(plan.counts.open),
        "done",
      );
    if (plan.finished) {
      const { named, namedOpen } = plan.counts;
      const blocked = new Set(failed);
      let previous = 0;
      while (previous < blocked.size) {
        previous = blocked.size;
        for (const { target, reason } of plan.waiting) {
          if (
            phase.ledger[target.service]?.state === "pending" &&
            (reason.code === "first" || reason.code === "order") &&
            reason.forks.some((service) => blocked.has(service))
          )
            blocked.add(target.service);
        }
      }
      const notSent = phase.targets.flatMap(({ service }) =>
        blocked.has(service) && !failed.includes(service) ? [service] : [],
      );
      const sha = phase.commit.sha.slice(0, 7);
      const open = namedOpen
        ? `${plural(namedOpen, "pull request")} open on ${sha}${prs.length === namedOpen ? ", checks passed" : ""}.`
        : `No pull requests open on ${sha}.`;
      const first = plan.firstPending;
      const holder =
        first &&
        !Object.values(phase.ledger).some(
          (entry) => entry && entry.state !== "pending" && entry.state !== "left-out",
        ) &&
        this.phases.get(phase.id)?.leftOut?.find(({ service }) => service === first)?.reason;
      const nothing = holder
        ? ` Nothing was sent. ${first} goes first and ${holder
            .replace(/^Rollout (\w+) holds this fork\.$/u, "rollout $1 holds it")
            .replace(/^A /u, "a ")
            .replace(/\.+$/u, "")}.`
        : "";
      this.phases.note(
        phase.id,
        "delivery-done",
        failed.length
          ? `Delivery ended. Failed: ${failed.join(", ")}.${singleFailure ? ` ${singleFailure.replace(/\.?$/u, ".")}` : ""}${notSent.length ? ` Not sent because of these failures: ${notSent.join(", ")}.` : ""} ${open}`
          : `${named && namedOpen === named ? "Delivery done." : "Delivery ended."}${nothing} ${open}`,
        plan.word === "done" ? "progress" : "done",
      );
    }
    const omitted = [
      ...(this.phases.get(phase.id)?.leftOut ?? []),
      ...plan.waiting.flatMap(({ target, retire, reason }) => {
        const why =
          retire ??
          (plan.finished && phase.ledger[target.service]?.state === "pending" ? reason : undefined);
        if (!why) return [];
        return [
          {
            ...target,
            reason:
              "forks" in why && (why.code === "order" || why.code === "held")
                ? `waits for ${why.forks.join(", ")}`
                : why.code.replaceAll("-", " "),
            ...("marker" in why ? { marker: why.marker } : {}),
          },
        ];
      }),
    ];
    for (const entry of omitted)
      this.phases.note(
        phase.id,
        `left-out:${entry.service}`,
        `${entry.service} left out: ${leftOutSentence(entry.reason, phase.commit.sha.slice(0, 7), "marker" in entry ? entry.marker : undefined)}.`,
      );
  }

  private sendNotes(phase: Phase) {
    if (phase.kind === "merge") {
      this.mergeSendNotes(phase);
      return;
    }
    const batches = new Map<string, { first: number; forks: string[] }>();
    for (const { service } of phase.targets) {
      const attempt = this.phases.attempt(phase.id, service);
      const intent = attempt?.intent;
      const read = intent?.bindings.find(({ name }) => name === "rolloutRead")?.value;
      if (!intent || typeof read !== "string") continue;
      if (intent.receipt?.exitCode !== 0 || !intent.receipt.runUrl) {
        if (attempt.state === "applied" && attempt.outcome?.reason)
          this.phases.note(
            phase.id,
            `read-back:${service}`,
            `${service}: the send was not confirmed. ${attempt.outcome.reason}`,
          );
        continue;
      }
      const batch = batches.get(read) ?? { first: intent.intentAt, forks: [] as string[] };
      batch.forks.push(service);
      batches.set(read, batch);
    }
    for (const [i, { forks }] of [...batches.values()]
      .sort((a, b) => a.first - b.first)
      .entries()) {
      this.phases.note(
        phase.id,
        forks.map((service) => `sent:${service}`),
        (fresh) => {
          const names = fresh.map((key) => key.slice("sent:".length));
          return names.length === 1
            ? `Sent Sync Template to ${names[0]}${i === 0 && forks.length === 1 ? ", alone" : ""}.`
            : `Sent the next ${names.length}: ${names.join(", ")}.`;
        },
      );
    }
  }

  private mergeLeftOut(id: string, service: string, reason: string) {
    this.phases.note(
      id,
      `left-out:${service}`,
      `${service} left out: ${reason.replace(/\.+$/u, "")}.`,
    );
  }

  private mergedOnGitHub(id: string, service: string, number: number, by?: string) {
    this.phases.note(
      id,
      `merged:${service}`,
      `${service} #${number} was merged on GitHub${by ? ` by @${by}` : ""}.`,
    );
  }

  private mergeSendNotes(phase: Extract<Phase, { kind: "merge" }>) {
    const batches = new Map<
      string,
      { first: number; forks: Map<string, string>; alone: boolean }
    >();
    for (const { service, number } of phase.targets) {
      const attempt = this.phases.attempt(phase.id, service);
      if (attempt?.state !== "applied" || !attempt.intent) continue;
      const { intent, outcome } = attempt;
      const source = outcome?.merge?.source;
      if (source !== "receipt") {
        const by = outcome?.merge?.mergedBy.login;
        this.mergedOnGitHub(phase.id, service, number, by);
        continue;
      }
      const read = intent.bindings.find(({ name }) => name === "rolloutRead")?.value;
      if (typeof read !== "string") continue;
      const batch = batches.get(read) ?? {
        first: intent.intentAt,
        forks: new Map<string, string>(),
        alone: intent.bindings.some(({ name, value }) => name === "rolloutFirst" && value === true),
      };
      batch.forks.set(`merged:${service}`, `${service} #${number}`);
      batch.first = Math.min(batch.first, intent.intentAt);
      batches.set(read, batch);
    }
    for (const { forks, alone } of [...batches.values()].sort((a, b) => a.first - b.first)) {
      this.phases.note(phase.id, [...forks.keys()], (fresh) => {
        const labels = fresh.flatMap((key) => forks.get(key) ?? []);
        return labels.length === 1
          ? `Merged ${labels[0]}${alone ? ", alone" : ""}.`
          : `Merged the next ${labels.length}: ${labels.join(", ")}.`;
      });
    }
  }

  private observeMerge(
    evidence: PhaseEvidence,
    phase: Extract<Phase, { kind: "merge" }>,
    plan: PhasePlan,
  ): string | undefined {
    if (!evidence?.targetRead) return;
    const { id } = phase;
    if (
      plan.counts.open > 0 &&
      plan.counts.open === plan.counts.named &&
      plan.counts.notRead === 0 &&
      plan.counts.approved === plan.counts.open &&
      phase.targets.every(({ service }) => phase.ledger[service]?.state === "pending")
    ) {
      this.phases.note(id, "all-approved", approvedWords(plan.counts.open));
    }
    const late = new Set(
      phase.targets.flatMap(({ service, number }) =>
        (phase.ledger[service]?.state === "left-out" ||
          this.phases.attempt(id, service)?.state === "failed") &&
        evidence.model?.forks.find((fork) => fork.service === service)?.phaseEvidence?.latestMerge
          ?.number === number
          ? [service]
          : [],
      ),
    );
    for (const target of phase.targets) {
      const attempt = this.phases.attempt(id, target.service);
      if (late.has(target.service)) this.mergedOnGitHub(id, target.service, target.number);
      else if (attempt?.state === "failed" && attempt.outcome?.reason)
        this.mergeLeftOut(id, target.service, attempt.outcome.reason);
    }
    for (const { target, retire, reason } of plan.waiting) {
      const why =
        retire ??
        (plan.finished && phase.ledger[target.service]?.state === "pending" ? reason : undefined);
      if (!why || phase.ledger[target.service]?.state === "left-out") continue;
      if (why.code === "merged" && "number" in target) {
        this.mergedOnGitHub(id, target.service, target.number);
        continue;
      }
      if (why.code === "first") {
        this.phases.note(
          id,
          "first-left-out",
          `${why.forks[0]} was left out. Nothing after it was merged.`,
        );
        continue;
      }
      const text =
        why.code === "new-head"
          ? `pull request head changed to ${why.headSha.slice(0, 7)}`
          : why.code === "other-commit"
            ? `on ${why.marker.slice(0, 7)}, not ${phase.commit.sha.slice(0, 7)}`
            : why.code === "closed"
              ? "pull request closed without merging"
              : why.code === "checks-failed"
                ? "checks failed"
                : why.code === "checks-running"
                  ? "checks running"
                  : waitWords(why);
      this.mergeLeftOut(id, target.service, text);
    }
    const settled = plan.mainSettled.filter(
      ({ service }) =>
        phase.targets.some((target) => target.service === service) &&
        (phase.ledger[service]?.state === "applied" || late.has(service)),
    );
    for (const stop of phase.stops ?? []) {
      if (stop.code !== "main-failed" || plan.stops.some(({ id }) => id === stop.id)) continue;
      const onMain = evidence.model?.forks.find(({ repo }) => repo === stop.repo)?.settle;
      if (onMain?.state === "settled" && onMain.how === "green" && onMain.run?.id === stop.run)
        this.phases.note(
          id,
          [`cleared:${stop.id}`, `main:${stop.service}`],
          `${stop.service}'s re-run of its merge commit passed CI on main. The stop is cleared.`,
        );
    }
    for (const how of ["green", "unvalidated"] as const) {
      const services = settled.filter((row) => row.how === how).map(({ service }) => service);
      this.phases.note(
        id,
        services.map((name) => `main:${name}`),
        (fresh) => {
          const named = fresh.map((key) => key.slice("main:".length)).join(", ");
          return how === "green"
            ? `${named} passed CI on main.`
            : `${named} settled on main without a CI run; the change did not match its workflow paths.`;
        },
      );
    }
    this.scheduleNotes(evidence, phase, plan);
    const gate = this.stopOf(phase, plan);
    if (gate?.code === "newer-commit") {
      const { sha } = gate;
      this.phases.note(
        id,
        [`newer:${sha}`, ...(phase.newer ? [`newer-back:${sha}`] : [])],
        `${phase.newer ? "The merges you chose to finish first have ended. " : ""}${sha.slice(0, 7)} is on osdu-spi main. Paused: nothing more is sent.`,
        "stop",
      );
      return;
    }
    if (gate?.code === "stopped") {
      const waiting = phase.targets.filter(({ service, repo, number, headSha }) => {
        const fork = evidence.model?.forks.find((row) => row.repo === repo)?.phaseEvidence;
        return (
          phase.ledger[service]?.state === "pending" &&
          fork?.prsRead &&
          fork.pr?.number === number &&
          fork.pr.headSha === headSha &&
          fork.pr.reviewDecision === "APPROVED" &&
          fork.autoMerge === false
        );
      }).length;
      for (const stop of gate.stops) {
        const word =
          stop.code === "main-failed" ? `${stopWords(stop)} after its merge` : stopWords(stop);
        const rest = waiting
          ? ` ${plural(waiting, "approved pull request")} ${waiting === 1 ? "waits" : "wait"}.`
          : "";
        this.phases.note(
          id,
          `stop:${stop.id}`,
          `${word}. ${stop.code === "step-limit" && stop.fact ? `${stop.fact} ` : ""}Paused: nothing more is sent.${rest}`,
          "stop",
          { service: stop.service, at: stop.at },
        );
      }
      return;
    }
    if (!plan.finished && plan.word !== "done") return;
    const { toReview, merged, approved, notRead } = plan.counts;
    const { green, taking, noRun } = shownCounts(
      plan,
      new Set(phase.targets.map(({ service }) => service)),
    );
    const quiet = (n: number) => (n ? ` CI on main did not run for this change on ${n}.` : "");
    if (plan.word === "done") {
      const sha = phase.commit.sha.slice(0, 7);
      const stops = this.phases.notedStops(id);
      const after = stops.length
        ? `, after ${plural(stops.length, "stop")} on ${[...new Set(stops)].join(", ")}`
        : "";
      return noRun
        ? `Rollout done. ${green === 1 ? "1 fork has" : `All ${green} forks have`} ${sha}${after}.${quiet(noRun)}`
        : `Rollout done. ${green === 1 ? "1 fork is" : `All ${green} forks are`} ${merged === green ? "merged and " : ""}green on ${sha}${after}.`;
    }
    if (plan.word === "reviews") {
      const merged = settled.length;
      const none = settled.filter(({ how }) => how === "unvalidated").length;
      const open = approved
        ? ` ${plural(approved, "approved pull request")} ${approved === 1 ? "is" : "are"} still open.`
        : "";
      this.phases.note(
        id,
        "merge-finished",
        `Merge phase ended. ${plural(merged, "pull request")} ${merged === 1 ? "is" : "are"} merged${none ? "." : " and green."}${quiet(none)} ${toReview} left to review.${open}${notRead ? ` ${notRead} not read.` : ""}`,
        "done",
        { approved: approvedHeads(evidence, phase) },
      );
      const ended = mergeEnd.safeParse(this.phases.noteData(id, "merge-finished"));
      const later = ended.success
        ? approvedHeads(evidence, phase).filter((head) => !ended.data.approved.includes(head))
        : [];
      if (phase.state === "finished" && allApproved(plan.counts))
        this.phases.note(id, later, approvedWords(plan.counts.open), "done");
    } else if (plan.word === "held") {
      const held = [...new Set(phase.held?.map(({ service }) => service))];
      const waits = plan.waiting.flatMap(({ target, reason }) =>
        reason.code === "held" && !held.includes(target.service) ? [target.service] : [],
      );
      const who = held.length
        ? ` ${held.join(", ")} ${held.length === 1 ? "is" : "are"} held${waits.length ? ` and ${waits.join(", ")} ${waits.length === 1 ? "waits" : "wait"} for ${held.length === 1 ? "it" : "them"}` : ""}.`
        : "";
      this.phases.note(
        id,
        "merge-held",
        `Nothing more can be merged. ${green} of ${taking} ${noRun ? "done" : "green"} on ${phase.commit.sha.slice(0, 7)}.${quiet(noRun)}${who}`,
        "done",
      );
    }
  }

  private scheduleNotes(evidence: NonNullable<PhaseEvidence>, phase: Phase, plan: PhasePlan) {
    const forks = evidence.model?.forks ?? [];
    if (plan.gate?.code === "scheduled-sync") {
      const slot = plan.gate.at;
      const at = Date.parse(slot);
      if (
        !(at > +evidence.now) ||
        !plan.waiting.some(({ reason }) => reason.code === "scheduled-sync")
      )
        return;
      this.phases.note(
        phase.id,
        `before:${slot}`,
        `The scheduled sync runs at ${clockAt(at, evidence)}. Nothing is sent from ${clockAt(at - 30 * 60_000, evidence)} until each fork's run and its checks have ended.`,
        "progress",
        this.pullRequests(evidence),
      );
      return;
    }
    const read = evidence.schedule.read;
    const slot = phase.targets.map(({ repo }) => read?.forks[repo]?.slot)[0];
    if (
      !read ||
      read.at !== evidence.schedule.currentReadAt ||
      !slot ||
      Date.parse(slot) > Date.parse(read.at) ||
      !phase.targets.every(({ repo }) => {
        const row = read.forks[repo];
        return (
          row?.slot === slot &&
          row.readAt === read.at &&
          row.scheduledRun === "ended" &&
          row.checksEnded
        );
      })
    )
      return;
    const before = scheduleBaseline.safeParse(this.phases.noteData(phase.id, `before:${slot}`));
    if (!before.success) return;
    const opened: string[] = [];
    const rebuilt: string[] = [];
    const dismissed: string[] = [];
    for (const { repo, service, phaseEvidence: facts } of forks) {
      const row = read.forks[repo];
      const pr = facts?.prsRead && facts.pr;
      if (
        row?.readAt !== read.at ||
        row.slot !== slot ||
        row.scheduledRun !== "ended" ||
        !pr ||
        !Object.hasOwn(before.data, service)
      )
        continue;
      const previous = before.data[service];
      if (previous === null && Date.parse(pr.createdAt) >= Date.parse(slot)) opened.push(service);
      else if (
        previous?.number === pr.number &&
        previous.head !== pr.headSha &&
        Date.parse(pr.updatedAt) >= Date.parse(slot)
      ) {
        rebuilt.push(service);
        if (previous.approved && pr.reviewDecision === "REVIEW_REQUIRED") dismissed.push(service);
      }
    }
    const changes =
      opened.length || rebuilt.length
        ? ` It opened ${opened.length} pull request${opened.length === 1 ? "" : "s"}${opened.length ? ` (${opened.join(", ")})` : ""} and rebuilt ${rebuilt.length}, which dismissed ${dismissed.length} approval${dismissed.length === 1 ? "" : "s"}${dismissed.length ? ` (${dismissed.join(", ")})` : ""}.`
        : "";
    this.phases.note(
      phase.id,
      `after:${slot}`,
      `The scheduled sync ran at ${clockAt(Date.parse(slot), evidence)}.${changes} Each fork's run and checks have ended.${plan.send.length ? " Sending again." : ""}`,
    );
  }

  private pullRequests(evidence: NonNullable<PhaseEvidence>): z.infer<typeof scheduleBaseline> {
    return Object.fromEntries(
      (evidence.model?.forks ?? []).flatMap(({ service, phaseEvidence: facts }) => {
        if (!facts?.prsRead) return [];
        const pr = facts.pr;
        return [
          [
            service,
            pr
              ? { number: pr.number, head: pr.headSha, approved: pr.reviewDecision === "APPROVED" }
              : null,
          ],
        ];
      }),
    );
  }

  private observeReturn(evidence: NonNullable<PhaseEvidence>, phase: Phase, plan: PhasePlan) {
    const reopened = this.phases.reopenedAt(phase.id);
    if (!reopened) return;
    const { lastSeen, kind, inFlight } = reopened;
    const crons = phaseCrons(evidence, phase.targets);
    const parsed = toCrons(crons);
    const scheduleRead = parsed.length === crons?.length;
    const slot = scheduleRead ? nextFire(parsed, new Date(lastSeen)) : undefined;
    const crossed = slot !== undefined && slot <= +evidence.now;
    const read = evidence.schedule.read;
    const evidencedSlot = phase.targets.map(({ repo }) => read?.forks[repo]?.slot)[0];
    const ended =
      crossed &&
      read &&
      read.at === evidence.schedule.currentReadAt &&
      phase.targets.length > 0 &&
      phase.targets.every(({ repo }) => {
        const row = read?.forks[repo];
        return (
          row?.repo === repo &&
          row.slot != null &&
          row.slot === evidencedSlot &&
          Date.parse(row.slot) >= slot &&
          Date.parse(row.slot) <= Date.parse(read.at) &&
          row.readAt === read.at &&
          row.scheduledRun === "ended" &&
          row.checksEnded
        );
      });
    const previous = scheduleBaseline.safeParse(this.phases.noteData(phase.id, "last-prs"));
    const opened: string[] = [];
    const rebuilt: string[] = [];
    const dismissed: string[] = [];
    for (const { service, phaseEvidence: facts } of evidence.model?.forks ?? []) {
      const pr = facts?.prsRead && facts.pr;
      if (!pr || !previous.success || !Object.hasOwn(previous.data, service)) continue;
      const old = previous.data[service];
      if (old?.number !== pr.number && Date.parse(pr.createdAt) >= lastSeen) opened.push(service);
      if (old?.number !== pr.number) continue;
      if (old.head !== pr.headSha && Date.parse(pr.updatedAt) >= lastSeen) rebuilt.push(service);
      if (old.approved && pr.reviewDecision === "REVIEW_REQUIRED") dismissed.push(service);
    }
    const changes = [
      opened.length && `${plural(opened.length, "pull request")} opened (${opened.join(", ")})`,
      rebuilt.length && `${plural(rebuilt.length, "pull request")} rebuilt (${rebuilt.join(", ")})`,
      dismissed.length &&
        `${plural(dismissed.length, "approval")} no longer held (${dismissed.join(", ")})`,
    ].filter(Boolean);
    const detail = `${changes.length ? ` Read GitHub: ${changes.join(", ")}.` : ""}${
      crossed
        ? ended
          ? " The scheduled runs and their checks have ended."
          : " Not all scheduled runs and checks are confirmed ended."
        : scheduleRead
          ? ""
          : " The scheduled sync could not be read."
    }`;
    const needsResume =
      plan.gate?.code !== "stopped" &&
      plan.gate?.code !== "newer-commit" &&
      (phase.state === "active"
        ? crossed || !scheduleRead
        : phase.state === "paused" && !!this.phases.appPause(phase.id));
    this.phases.note(
      phase.id,
      `reopened:${lastSeen}`,
      `SPI Code last saw this rollout at ${clockAt(lastSeen, evidence)} and read it again at ${clockAt(+evidence.now, evidence)}. Nothing was sent while it was ${kind}.${inFlight ? ` ${plural(inFlight, "committed send")} ${inFlight === 1 ? "was" : "were"} still being checked. None is sent again.` : ""}${detail}${needsResume ? " The rollout is paused until you press Resume." : ""}`,
      needsResume ? "stop" : "progress",
    );
    this.phases.completeReturn(phase.id, crossed || !scheduleRead);
  }

  needsRead(evidence: PhaseEvidence) {
    if (!this.phases.enabled) return false;
    return this.phases.livePhases().some(({ id }) => {
      if (this.phases.reopenedAt(id)) return true;
      const phase = this.phases.read(id);
      if (!phase?.authorization) return false;
      const { word, gate } = this.plan(evidence, phase);
      return (
        word === "reviews" ||
        (phase.state === "active" && word !== "done" && word !== "held") ||
        gate?.code === "stopped" ||
        gate?.code === "newer-commit"
      );
    });
  }

  holdSingle(card: Card, evidence: PhaseEvidence) {
    if (this.phases.isQuitting()) return "Not now: SPI Code is quitting.";
    if (this.phases.pauseIfAway()) {
      this.refreshSending(evidence);
      this.changed();
    }
    if (!afterRolloutReturn(evidence, this.phases) && !this.phases.readAfterReturn(-Infinity))
      return "Not now: waiting for a GitHub read after SPI Code returned.";
    for (const { id } of this.phases.livePhases()) {
      const phase = this.phases.read(id);
      if (!phase?.authorization || (phase.state !== "active" && phase.state !== "paused")) continue;
      if (this.phases.reopenedAt(id))
        return "Not now: waiting for a GitHub read after SPI Code returned.";
      const control = this.plan(evidence, phase, card.id);
      const { gate } = control;
      if (gate && gate.code !== "inactive") return `Not now: ${waitWords(gate)}.`;
      if (phase.state === "paused") return "Not now: the rollout is paused.";
      if (card.tool !== "merge_pr" && card.tool !== "sync_template") continue;
      if (phase.newer && evidence?.model?.target.sha !== phase.commit.sha)
        return "Not now: only the pull requests already in this merge can be sent.";
      const fork = evidence?.model?.forks.find(({ repo }) => repo === card.target.repo);
      if (!fork) return "Not now: SPI Code couldn't read this fork.";
      const { service, repo } = fork;
      const binding = card.tool === "merge_pr" ? mergeBinding(card) : undefined;
      if (card.tool === "merge_pr" && !binding)
        return "Not now: SPI Code couldn't read this pull request's bindings.";
      if (phase.kind === "merge" && !binding) {
        if (control.firstPending && service !== control.firstPending)
          return `Not now: ${control.firstPending} must go first.`;
        if (control.mergeBatch.length)
          return `Not now: the rollout is waiting for ${control.mergeBatch.join(", ")}.`;
      }
      const ledger = {
        ...Object.fromEntries(
          Object.entries(phase.ledger).map(([name, entry]) => [
            name,
            entry?.state === "pending" ? { state: "left-out" as const } : entry,
          ]),
        ),
        [service]: { state: "pending" as const },
      };
      const plan = this.plan(
        evidence,
        binding
          ? {
              ...phase,
              ledger,
              kind: "merge",
              targets: [
                ...(phase.kind === "merge"
                  ? phase.targets.filter((t) => t.service !== service)
                  : []),
                { service, ...binding },
              ],
            }
          : {
              ...phase,
              ledger,
              kind: "deliver",
              targets: [
                ...(phase.kind === "deliver"
                  ? phase.targets.filter((t) => t.service !== service)
                  : []),
                { service, repo },
              ],
            },
        card.id,
      );
      if (plan.send.some((target) => target.service === service)) continue;
      const why = plan.waiting.find((entry) => entry.target.service === service)?.reason;
      return `Not now: ${waitWords(why)}.`;
    }
  }

  async afterRead(
    readLatest: () => PhaseEvidence,
    reconcileCards?: () => Promise<void>,
    allowSend: boolean | ((kind: Phase["kind"]) => boolean) = true,
    readLatestMerge = readLatest,
  ) {
    if (!this.phases.enabled || this.signal.aborted) return;
    const latest = () => afterRolloutReturn(readLatest(), this.phases);
    const latestMerge = () => afterRolloutReturn(readLatestMerge(), this.phases);
    let read: PhaseEvidence;
    const reconciled = await withTemplateAdmission(this.cards, async () => {
      const phases = await reconcilePhases(
        this.phases,
        this.exec,
        latest,
        this.signal,
        (evidence, phase, plan) => this.observe(evidence, phase, plan),
        (evidence, phase) => this.view(evidence, phase),
        (evidence, phase) =>
          this.measureWaits(
            evidence,
            phase,
            () => evidence === latest() || evidence?.source.facts === latest()?.source.facts,
          ),
      );
      read = latest();
      await reconcileCards?.();
      return phases;
    });
    this.refreshSending(latest());
    if (!read || this.signal.aborted || this.phases.isQuitting()) return;
    try {
      if (latest()) await this.cards.wakeWaiting(this.signal);
      if (allowSend)
        await this.send(
          latest,
          latestMerge,
          read,
          reconciled,
          typeof allowSend === "function" ? allowSend : () => true,
        );
    } finally {
      this.refreshSending(latest());
    }
  }

  private dispatch(
    phase: Phase,
    { repo, service }: Phase["targets"][number],
    { intent, credential }: Extract<TemplateWriteBinding, { kind: "holds" }>,
    now: () => number,
  ) {
    const { id } = phase;
    let done!: () => void;
    const tracked = new Promise<void>((resolve) => {
      done = resolve;
    });
    this.inFlight.add(tracked);
    this.dispatchRepos.add(repo.toLowerCase());
    const task = (async () => {
      if (phase.kind === "merge" && intent.mergePr) {
        let response: Awaited<ReturnType<typeof sendMergePr>>;
        try {
          response = await sendMergePr(this.exec, intent.argv, credential, now);
        } catch (error) {
          console.error("Could not confirm the rollout merge command.", error);
          response = { receipt: { exitCode: null } };
        }
        const { receipt, refusal, localRefusal } = response;
        if (localRefusal) {
          const stop = this.phases.recordLocalRefusal(id, service, localRefusal);
          this.phases.note(
            id,
            `stop:${stop.id}`,
            `${stop.reason}. Paused: nothing more is sent.`,
            "stop",
            { service, at: stop.at },
          );
          this.changed();
          return false;
        }
        const refused = refusal && `GitHub refused the merge: ${refusal.replace(/\.+$/u, "")}.`;
        this.phases.recordResult(id, service, {
          receipt,
          state: refused ? "failed" : receipt.exitCode === 0 ? "sent" : "unknown",
          ...(refused ? { outcome: { reason: refused } } : {}),
        });
        this.inFlight.delete(tracked);
        done();
        if (refused) {
          this.mergeLeftOut(id, service, refused);
          this.changed();
          return false;
        }
        const stored = this.phases.attempt(id, service)?.intent;
        if (!stored || this.signal.aborted || this.phases.isQuitting()) {
          this.changed();
          return false;
        }
        const result = await observePhaseMerge(this.exec, stored, intent.mergePr, now);
        if (this.signal.aborted) return false;
        if (
          this.phases.attempt(id, service)?.state === "sent" ||
          this.phases.attempt(id, service)?.state === "unknown"
        )
          this.phases.recordResult(id, service, result);
        this.changed();
        return result.state === "applied";
      }
      const result = await dispatchSyncTemplate(this.exec, intent.argv, repo, credential, now);
      this.phases.recordResult(id, service, {
        state:
          result.kind === "accepted" ? "sent" : result.kind === "refused" ? "failed" : "unknown",
        ...(result.receipt ? { receipt: result.receipt } : {}),
        ...(result.kind === "accepted" ? {} : { outcome: { reason: result.reason } }),
      });
      if (result.kind === "refused") this.failed(id, service, result.reason);
      if (this.phases.isQuitting()) {
        const phase = this.phases.read(id);
        if (phase) this.sendNotes(phase);
      }
      this.changed();
      return false;
    })();
    const settled = () => {
      this.inFlight.delete(tracked);
      this.dispatchRepos.delete(repo.toLowerCase());
      done();
    };
    void task.then(settled, settled);
    return task;
  }

  private bindMerge(
    phase: Phase,
    target: Phase["targets"][number],
    evidence: NonNullable<PhaseEvidence>,
    exec: SendExec,
    read: string,
    alone: boolean,
  ): ReturnType<typeof bindMergePr> {
    const { repo } = target;
    if (!phase.authorization || !("number" in target))
      throw new Error("Merge target has no approved head.");
    const proof = evidence.merges();
    const row = proof.pullRequests.find((row) => row.repo === repo && row.number === target.number);
    const base = commitSha.safeParse(row?.evidence.baseSha);
    const marker = commitSha.safeParse(row?.templateCommit);
    if (proof.forksNotRead.includes(repo) || !row || !base.success || !marker.success)
      return Promise.resolve({ kind: "unread", reason: "Merge bindings not read." });
    const fork = evidence.model?.forks.find((fork) => fork.repo === repo)?.phaseEvidence;
    if (
      !fork?.prsRead ||
      fork.pr?.number !== target.number ||
      fork.pr.headMarker !== marker.data ||
      row.evidence.headSha !== target.headSha
    )
      return Promise.resolve({ kind: "unread", reason: "Merge head or template marker not read." });
    return bindMergePr(
      { repo, number: target.number, headSha: target.headSha, baseSha: base.data },
      [
        { name: "headSha", value: target.headSha },
        { name: "baseSha", value: base.data },
        { name: "templateCommit", value: marker.data },
        { name: "templateTarget", value: phase.commit.sha },
        { name: "rolloutRead", value: read },
        ...(alone ? [{ name: "rolloutFirst", value: true }] : []),
      ],
      exec,
      () => ({ source: evidence.source, row: () => row }),
      phase.authorization.at,
    );
  }

  private async send(
    latest: () => PhaseEvidence,
    latestMerge: () => PhaseEvidence,
    read: NonNullable<PhaseEvidence>,
    reconciled: ReadonlySet<string>,
    allowed: (kind: Phase["kind"]) => boolean,
  ) {
    for (const { id } of this.phases.livePhases()) {
      if (!reconciled.has(id)) continue;
      const batch = new Map<string, { repo: string; merge: BatchMerge }>();
      const batchServices = new Set<string>();
      let batchRead = read;
      const sameRead = (a: PhaseEvidence, b: PhaseEvidence) =>
        a?.source.facts === b?.source.facts &&
        a?.schedule.currentReadAt === b?.schedule.currentReadAt;
      const compatible = (a: NonNullable<PhaseEvidence>, b: NonNullable<PhaseEvidence>) => {
        if (sameRead(a, b)) return true;
        const before = a.source.facts.github.data?.repos;
        const after = b.source.facts.github.data?.repos;
        const merges = new Map(
          [...batch.values()]
            .filter(
              ({ repo, merge }) =>
                after?.[repo]?.head?.sha === merge.mergeSha &&
                before?.[repo]?.head?.sha !== merge.mergeSha,
            )
            .map(({ repo, merge }) => [repo, merge]),
        );
        return isDeepStrictEqual(batchFacts(a, merges, b), batchFacts(b, merges));
      };
      for (;;) {
        const next = await withTemplateAdmission(this.cards, async () => {
          if (this.signal.aborted || this.phases.isQuitting()) return;
          const phase = this.phases.read(id);
          if (
            !phase?.authorization ||
            !allowed(phase.kind) ||
            phase.state !== "active" ||
            this.phases.reopenedAt(id)
          )
            return;
          const currentRead = phase.kind === "merge" ? latestMerge : latest;
          const evidence = currentRead();
          if (!evidence?.targetRead) return;
          const model = evidence.model;
          const main = model?.head?.sha;
          if (
            !main ||
            (model.target.sha !== phase.commit.sha &&
              (phase.kind !== "merge" || phase.newer !== "finish-first"))
          )
            return;
          if (phase.kind === "merge" && !compatible(batchRead, evidence)) return;
          const plan = this.plan(evidence, phase, undefined, batchServices);
          if (
            phase.kind === "merge" &&
            batchServices.size >= 5 &&
            (plan.order === "not-read" || plan.order.deploys)
          )
            return;
          const target = plan.send[0];
          if (
            !target ||
            !this.phases
              .queued(id)
              .some((entry) => entry.service === target.service && entry.repo === target.repo)
          )
            return;
          const { repo, service } = target;
          const signal = AbortSignal.any([this.signal, AbortSignal.timeout(60_000)]);
          const exec = bindingExec(this.exec, signal);
          const read =
            evidence.schedule.currentReadAt ??
            evidence.source.facts.sweep?.at ??
            evidence.now.toISOString();
          let bound: Awaited<ReturnType<typeof bindMergePr>>;
          let observedMain: string | undefined;
          try {
            bound =
              phase.kind === "merge"
                ? await this.bindMerge(
                    phase,
                    target,
                    evidence,
                    exec,
                    read,
                    plan.firstAlone === service,
                  )
                : await bindSyncTemplate(
                    {
                      target: { repo, label: service },
                      bindings: [
                        { name: "repo", value: repo },
                        { name: "templateMain", value: main },
                        { name: "templateTarget", value: phase.commit.sha },
                        { name: "rolloutRead", value: read },
                      ],
                    },
                    exec,
                    true,
                  );
            if (bound.kind !== "unread") observedMain = await readTemplateMain(exec);
          } catch (error) {
            if (!signal.aborted) throw error;
            if (this.signal.aborted) return;
            bound = { kind: "unread", reason: "GitHub did not finish reading the send checks" };
          }
          if (this.phases.pauseIfAway()) this.changed();
          if (!currentRead() || this.phases.isQuitting()) return;
          if (bound.kind === "unread") {
            const existing = this.phases.bindingFact(id, `${repo}:binding:live`);
            const ms = existing ? 60 * 60_000 : await this.waitLength(repo, "binding");
            if (
              !this.signal.aborted &&
              currentRead() &&
              !this.phases.isQuitting() &&
              this.phases.read(id)?.ledger[service]?.state === "pending"
            )
              this.phases.bindingWait(id, target, {
                fact: `${bound.reason.trim().replace(/[;–—]/gu, ",").replace(/\.+$/u, "")}.`,
                ms,
              });
            this.changed();
            return;
          }
          const current = currentRead();
          const liveBorrow =
            phase.kind === "merge" &&
            bound.kind === "holds" &&
            (bound.borrow === "borrows" || bound.borrow === "unread");
          const paceChanged =
            liveBorrow &&
            current?.model?.forks.find((fork) => fork.repo === repo)?.borrow.merge === false;
          const admitted =
            paceChanged && current?.model
              ? {
                  ...current,
                  model: {
                    ...current.model,
                    forks: current.model.forks.map((fork) =>
                      fork.repo === repo
                        ? { ...fork, borrow: { ...fork.borrow, merge: true } }
                        : fork,
                    ),
                  },
                }
              : current;
          const still = this.phases.read(id);
          if (
            !current?.targetRead ||
            current.model?.head?.sha !== observedMain ||
            !observedMain ||
            observedMain !== main ||
            !afterRolloutReturn(evidence, this.phases) ||
            (phase.kind === "merge" && (!allowed("merge") || !compatible(evidence, current))) ||
            (current.model?.target.sha !== phase.commit.sha &&
              (phase.kind !== "merge" || still?.newer !== "finish-first")) ||
            signal.aborted ||
            this.phases.isQuitting() ||
            still?.state !== "active" ||
            !this.plan(admitted, still, undefined, batchServices).send.some(
              (entry) => entry.service === service && entry.repo === repo,
            ) ||
            !this.phases
              .queued(id)
              .some((entry) => entry.service === service && entry.repo === repo)
          )
            return;

          if (phase.kind === "deliver")
            this.phases.note(
              id,
              "delivery-approved",
              `Start delivery approved by you: ${plural(phase.targets.length, "fork")}.`,
            );
          if (bound.kind !== "holds") {
            if (bound.merged && "number" in target) {
              this.phases.retireTargets(id, [{ target, retire: { code: "merged" } }]);
              this.mergedOnGitHub(id, service, target.number);
              return { failed: true } as const;
            }
            this.phases.failBinding(id, service, bound.reason);
            if (phase.kind === "merge") this.mergeLeftOut(id, service, bound.reason);
            else this.failed(id, service, bound.reason);
            return { failed: true } as const;
          }
          const now = () => +current.source.context.clock.now();
          this.phases.bindingWait(id, target);
          this.phases.recordIntent(id, service, {
            ...bound.intent,
            tool: phase.kind === "merge" ? "merge_pr" : "sync_template",
            intentAt: now(),
            templateMain: observedMain,
          });
          return {
            dispatch: this.dispatch(phase, target, bound, now),
            service,
            evidence: current,
            target,
            kind: phase.kind,
            paceChanged,
          };
        });
        if (!next) break;
        if ("failed" in next) {
          this.changed();
          continue;
        }
        const confirmed = await next.dispatch;
        if (next.kind === "merge") {
          if (!confirmed || next.paceChanged) break;
          batchRead = next.evidence;
          batchServices.add(next.service);
          const outcome = this.phases.attempt(id, next.service)?.outcome;
          if ("number" in next.target && outcome?.mergeSha && outcome.merge?.source === "receipt") {
            batch.set(next.service, {
              repo: next.target.repo,
              merge: {
                number: next.target.number,
                headSha: next.target.headSha,
                mergeSha: outcome.mergeSha,
              },
            });
          }
        }
      }
      const phase = this.phases.read(id);
      if (phase) this.sendNotes(phase);
    }
  }
}
