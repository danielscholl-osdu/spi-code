// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Card } from "@spi-code/contracts";
import { carriesTemplateTarget, type Exec, type PhasePlan, prVerdict } from "@spi-code/core";
import { z } from "zod";
import {
  currentPhasePlan,
  forkReadAfter,
  type PhaseEvidence,
  singleDeliveries,
} from "./phase-evidence.js";
import { reconcilePhases } from "./phase-reconcile.js";
import type { PhaseStore } from "./phase-store.js";
import type { CardStore } from "./store.js";
import { readTemplateMain } from "./sync-template-bindings.js";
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
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const clockAt = (at: number, evidence: NonNullable<PhaseEvidence>) =>
  new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: evidence.source.context.timeZone,
  }).format(at);

function stopWords(stop: PhasePlan["stops"][number]) {
  const { service } = stop;
  switch (stop.code) {
    case "main-failed":
      return `${service} failed CI on main`;
    case "pr-failed":
      return `${service} checks failed`;
    case "send-unknown":
      return `${service}'s send is not confirmed`;
    case "step-limit":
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
  private quitting = false;
  private active = false;

  constructor(
    private readonly phases: PhaseStore,
    private readonly cards: CardStore,
    private readonly exec: Exec,
    private readonly signal: AbortSignal,
    private readonly changed: () => void,
    private readonly sending?: (active: boolean) => void,
  ) {}

  charges(evidence: PhaseEvidence) {
    return this.phases.deliveryCharges((repo, intent) =>
      forkReadAfter(evidence, repo, intent.receipt?.sendEndedAt ?? intent.intentAt),
    );
  }

  view(evidence: PhaseEvidence, phase: Phase, charges: readonly string[] = [], except?: string) {
    const singles = singleDeliveries(
      evidence,
      phase,
      this.phases.get(phase.id)?.leftOut ?? [],
      this.cards,
      except,
    );
    return currentPhasePlan(evidence, phase, this.phases, charges, singles);
  }

  private plan(evidence: PhaseEvidence, phase: Phase, except?: string) {
    return this.view(
      evidence,
      phase,
      [...this.cards.laneCharges(), ...this.charges(evidence)],
      except,
    ).plan;
  }

  private failed(id: string, service: string, reason: string) {
    this.phases.note(id, `failed:${service}`, `${service}: ${reason}`, "stop");
  }

  refreshSending(evidence: PhaseEvidence) {
    if (!this.sending) return;
    const active =
      this.phases.enabled &&
      !this.quitting &&
      !this.signal.aborted &&
      this.phases.livePhases().some(({ id }) => {
        const phase = this.phases.read(id);
        if (!phase?.authorization || phase.kind !== "deliver" || phase.state !== "active")
          return false;
        return this.plan(evidence, phase).word === "delivering";
      });
    if (active === this.active) return;
    this.active = active;
    this.sending(active);
  }

  async pauseForQuit() {
    this.phases.pauseSending();
    this.quitting = true;
    this.refreshSending(undefined);
    this.changed();
    if (!this.inFlight.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(this.inFlight),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            console.warn("Quitting before Sync Template confirmed its result.");
            resolve();
          }, SEND_TIMEOUT_MS + 1_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  observe(evidence: PhaseEvidence, phase: Phase, plan: PhasePlan) {
    if (!phase.authorization || phase.kind !== "deliver") return;
    this.sendNotes(phase);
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
    const { gate } = plan;
    if (gate?.code === "newer-commit") {
      this.phases.note(
        phase.id,
        `newer:${gate.sha}`,
        `${gate.sha.slice(0, 7)} is on osdu-spi main. Paused: nothing more is sent.`,
        "stop",
      );
      return;
    }
    if (gate?.code === "stopped") {
      for (const stop of gate.stops) {
        const words =
          stop.code === "send-unknown"
            ? `${stop.service}: send not confirmed`
            : stop.code === "step-limit"
              ? `${stop.service} ${stop.step} past its limit`
              : stopWords(stop);
        this.phases.note(
          phase.id,
          `stop:${stop.id}`,
          `${words}. Paused: nothing more is sent.`,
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
      this.phases.note(
        phase.id,
        "delivery-done",
        failed.length
          ? `Delivery ended. Failed: ${failed.join(", ")}.${singleFailure ? ` ${singleFailure.replace(/\.?$/u, ".")}` : ""}${notSent.length ? ` Not sent because of these failures: ${notSent.join(", ")}.` : ""} ${open}`
          : `${named && namedOpen === named ? "Delivery done." : "Delivery ended."} ${open}`,
        "done",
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
          },
        ];
      }),
    ];
    for (const { service, reason } of omitted)
      this.phases.note(phase.id, `left-out:${service}`, `${service} left out: ${reason}.`);
  }

  private sendNotes(phase: Phase) {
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
      const data = Object.fromEntries(
        forks.flatMap(({ service, phaseEvidence: facts }) =>
          !facts?.prsRead
            ? []
            : [
                [
                  service,
                  facts.pr
                    ? {
                        number: facts.pr.number,
                        head: facts.pr.headSha,
                        approved: facts.pr.reviewDecision === "APPROVED",
                      }
                    : null,
                ],
              ],
        ),
      );
      this.phases.note(
        phase.id,
        `before:${slot}`,
        `The scheduled sync runs at ${clockAt(at, evidence)}. Nothing is sent from ${clockAt(at - 30 * 60_000, evidence)} until each fork's run and its checks have ended.`,
        "progress",
        data,
      );
      return;
    }
    const read = evidence.schedule.read;
    const slot = phase.targets.map(({ repo }) => read?.forks[repo]?.slot)[0];
    if (
      !read ||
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

  needsRead(evidence: PhaseEvidence) {
    if (!this.phases.enabled) return false;
    return this.phases.livePhases().some(({ id }) => {
      const phase = this.phases.read(id);
      if (!phase?.authorization || phase.kind !== "deliver") return false;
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
    if (this.quitting) return "Not now: SPI Code is quitting.";
    if (this.phases.pauseIfAway()) {
      this.refreshSending(evidence);
      this.changed();
    }
    for (const { id } of this.phases.livePhases()) {
      const phase = this.phases.read(id);
      if (
        !phase?.authorization ||
        phase.kind !== "deliver" ||
        (phase.state !== "active" && phase.state !== "paused")
      )
        continue;
      const gate = this.plan(evidence, phase, card.id).gate;
      if (gate && gate.code !== "inactive") return `Not now: ${waitWords(gate)}.`;
      if (phase.state === "paused") return "Not now: the rollout is paused.";
      if (card.tool !== "sync_template") continue;
      const fork = evidence?.model?.forks.find(({ repo }) => repo === card.target.repo);
      if (!fork) return "Not now: SPI Code couldn't read this fork.";
      const { service, repo } = fork;
      const plan = this.plan(
        evidence,
        {
          ...phase,
          targets: [...phase.targets.filter((t) => t.service !== service), { service, repo }],
          ledger: {
            ...Object.fromEntries(
              Object.entries(phase.ledger).map(([name, entry]) => [
                name,
                entry?.state === "pending" ? { state: "left-out" } : entry,
              ]),
            ),
            [service]: { state: "pending" },
          },
        },
        card.id,
      );
      if (plan.send.some((target) => target.service === service)) continue;
      const why = plan.waiting.find((entry) => entry.target.service === service)?.reason;
      return `Not now: ${waitWords(why)}.`;
    }
  }

  async afterRead(
    latest: () => PhaseEvidence,
    reconcileCards?: () => Promise<void>,
    allowSend = true,
  ) {
    if (!this.phases.enabled || this.signal.aborted) return;
    const reconciled = await withTemplateAdmission(this.cards, async () => {
      const phases = await reconcilePhases(
        this.phases,
        this.exec,
        latest,
        this.signal,
        (evidence, phase, plan) => this.observe(evidence, phase, plan),
        (evidence, phase) => this.view(evidence, phase),
      );
      await reconcileCards?.();
      return phases;
    });
    this.refreshSending(latest());
    if (!latest() || this.signal.aborted || this.quitting) return;
    try {
      await this.cards.wakeWaiting(this.signal);
      if (allowSend) await this.send(latest, reconciled);
    } finally {
      this.refreshSending(latest());
    }
  }

  private dispatch(
    id: string,
    { repo, service }: Phase["targets"][number],
    intent: Extract<TemplateWriteBinding, { kind: "holds" }>["intent"],
    now: () => number,
  ) {
    let done!: () => void;
    const tracked = new Promise<void>((resolve) => {
      done = resolve;
    });
    this.inFlight.add(tracked);
    const task = (async () => {
      const result = await dispatchSyncTemplate(this.exec, intent.argv, repo, now);
      this.phases.recordResult(id, service, {
        state:
          result.kind === "accepted" ? "sent" : result.kind === "refused" ? "failed" : "unknown",
        ...(result.receipt ? { receipt: result.receipt } : {}),
        ...(result.kind === "accepted" ? {} : { outcome: { reason: result.reason } }),
      });
      if (result.kind === "refused") this.failed(id, service, result.reason);
      if (this.quitting) {
        const phase = this.phases.read(id);
        if (phase) this.sendNotes(phase);
      }
      this.changed();
    })();
    const settled = () => {
      this.inFlight.delete(tracked);
      done();
    };
    void task.then(settled, settled);
    return task;
  }

  private async send(latest: () => PhaseEvidence, reconciled: ReadonlySet<string>) {
    for (const { id } of this.phases.livePhases()) {
      if (!reconciled.has(id)) continue;
      for (;;) {
        const next = await withTemplateAdmission(this.cards, async () => {
          if (this.signal.aborted || this.quitting) return;
          const evidence = latest();
          const phase = this.phases.read(id);
          if (!phase?.authorization || phase.kind !== "deliver" || phase.state !== "active") return;
          if (!evidence?.targetRead) return;
          const model = evidence.model;
          const main = model?.head?.sha;
          if (!main || model.target.sha !== phase.commit.sha) return;
          const target = this.plan(evidence, phase).send[0];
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
          const bound = await bindSyncTemplate(
            {
              target: { repo, label: service },
              bindings: [
                { name: "repo", value: repo },
                { name: "templateMain", value: main },
                { name: "templateTarget", value: phase.commit.sha },
                {
                  name: "rolloutRead",
                  value:
                    evidence.schedule.currentReadAt ??
                    evidence.source.facts.sweep?.at ??
                    evidence.now.toISOString(),
                },
              ],
            },
            exec,
            true,
          );
          if (bound.kind === "unread") return;
          const observedMain = await readTemplateMain(exec);
          const current = latest();
          if (this.phases.pauseIfAway()) this.changed();
          const still = this.phases.read(id);
          if (
            !current?.targetRead ||
            current.model?.head?.sha !== observedMain ||
            !observedMain ||
            observedMain !== main ||
            current.model?.target.sha !== phase.commit.sha ||
            signal.aborted ||
            this.quitting ||
            still?.state !== "active" ||
            !this.plan(current, still).send.some(
              (entry) => entry.service === service && entry.repo === repo,
            ) ||
            !this.phases
              .queued(id)
              .some((entry) => entry.service === service && entry.repo === repo)
          )
            return;

          this.phases.note(
            id,
            "delivery-approved",
            `Start delivery approved by you: ${plural(phase.targets.length, "fork")}.`,
          );
          if (bound.kind !== "holds") {
            this.phases.failBinding(id, service, bound.reason);
            this.failed(id, service, bound.reason);
            return { failed: true } as const;
          }
          const now = () => +current.source.context.clock.now();
          this.phases.recordIntent(id, service, {
            ...bound.intent,
            tool: "sync_template",
            intentAt: now(),
            templateMain: observedMain,
          });
          return { dispatch: this.dispatch(id, target, bound.intent, now) };
        });
        if (!next) break;
        if ("failed" in next) {
          this.changed();
          continue;
        }
        await next.dispatch;
      }
      const phase = this.phases.read(id);
      if (phase?.kind === "deliver") this.sendNotes(phase);
    }
  }
}
