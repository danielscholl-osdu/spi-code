// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Card } from "@spi-code/contracts";
import { carriesTemplateTarget, type Exec, type PhasePlan, prVerdict } from "@spi-code/core";
import { z } from "zod";
import { currentPhasePlan, forkReadAfter, type PhaseEvidence } from "./phase-evidence.js";
import { reconcilePhases } from "./phase-reconcile.js";
import type { PhaseStore } from "./phase-store.js";
import type { CardStore } from "./store.js";
import { readTemplateMain } from "./sync-template-bindings.js";
import { bindSyncTemplate, dispatchSyncTemplate } from "./sync-template-send.js";
import { bindingExec, withTemplateAdmission } from "./template-admission.js";

type Phase = NonNullable<ReturnType<PhaseStore["read"]>>;
const scheduleBaseline = z.record(
  z.string(),
  z.object({ number: z.number(), head: z.string(), approved: z.boolean() }).nullable(),
);

export class PhaseRunner {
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

  private plan(evidence: PhaseEvidence, phase: Phase) {
    return currentPhasePlan(evidence, phase, this.phases, [
      ...this.cards.laneCharges(),
      ...this.charges(evidence),
    ]).plan;
  }

  private failed(id: string, service: string, reason: string) {
    this.phases.note(id, `failed:${service}`, `${service}: ${reason}`);
  }

  observe(evidence: PhaseEvidence, phase: Phase, plan: PhasePlan) {
    if (!phase.authorization || phase.kind !== "deliver") return;
    this.sendNotes(phase);
    for (const { service } of phase.targets) {
      const attempt = this.phases.attempt(phase.id, service);
      if (attempt?.state === "failed" && attempt.outcome?.reason)
        this.failed(phase.id, service, attempt.outcome.reason);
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
        const reason =
          stop.code === "main-failed"
            ? `${stop.service} failed CI on main.`
            : stop.code === "pr-failed"
              ? `${stop.service} checks failed.`
              : stop.code === "send-unknown"
                ? `${stop.service}: send not confirmed.`
                : `${stop.service} ${stop.step} past its limit.`;
        this.phases.note(
          phase.id,
          `stop:${stop.id}`,
          `${reason} Paused: nothing more is sent.`,
          "stop",
        );
      }
    }
    const template = { ...model.phaseEvidence, target: phase.commit };
    const prs = model.forks.flatMap(({ service, phaseEvidence }) => {
      const pr = phaseEvidence?.prsRead && phaseEvidence.pr;
      return pr &&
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
      const complete = prs.length === plan.counts.taking && plan.counts.taking > 0;
      this.phases.note(
        phase.id,
        "delivery-done",
        complete
          ? `Delivery done. ${prs.length} pull requests open on ${phase.commit.sha.slice(0, 7)}, checks passed.`
          : `Delivery done. ${plan.counts.open} pull requests open on ${phase.commit.sha.slice(0, 7)}.`,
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
      const intent = this.phases.attempt(phase.id, service)?.intent;
      const read = intent?.bindings.find(({ name }) => name === "rolloutRead")?.value;
      if (typeof read !== "string" || !intent?.receipt?.runUrl || intent.receipt.exitCode !== 0)
        continue;
      const batch = batches.get(read) ?? { first: intent.intentAt, forks: [] as string[] };
      batch.forks.push(service);
      batches.set(read, batch);
    }
    for (const [i, [key, { forks }]] of [...batches]
      .sort((a, b) => a[1].first - b[1].first)
      .entries()) {
      const sent =
        forks.length === 1
          ? `Sent Sync Template to ${forks[0]}${i === 0 ? ", alone" : ""}.`
          : `Sent the next ${forks.length}: ${forks.join(", ")}.`;
      this.phases.note(
        phase.id,
        `sent:${key}`,
        i === 0 ? `Start delivery approved by you: ${phase.targets.length} forks. ${sent}` : sent,
      );
    }
  }

  private scheduleNotes(evidence: NonNullable<PhaseEvidence>, phase: Phase, plan: PhasePlan) {
    const forks = evidence.model?.forks ?? [];
    if (plan.gate?.code === "scheduled-sync") {
      const slot = plan.gate.at;
      const data = Object.fromEntries(
        forks.flatMap(({ service, phaseEvidence: facts }) =>
          !facts?.prsRead || +evidence.now >= Date.parse(slot)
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
        "The scheduled sync runs at 02:00. Nothing is sent from 01:30 until each fork's run and its checks have ended.",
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
      `The scheduled sync ran at 02:00.${changes} Each fork's run and checks have ended.${plan.send.length ? " Sending again." : ""}`,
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
    for (const { id } of this.phases.livePhases()) {
      const phase = this.phases.read(id);
      if (!phase?.authorization || phase.kind !== "deliver" || phase.state !== "active") continue;
      const gate = this.plan(evidence, phase).gate;
      if (gate && gate.code !== "inactive")
        return `Rollout is held: ${gate.code.replaceAll("-", " ")}.`;
      if (card.tool !== "sync_template") continue;
      const fork = evidence?.model?.forks.find(({ repo }) => repo === card.target.repo);
      if (!fork) return "Rollout fork not read.";
      const { service, repo } = fork;
      const plan = this.plan(evidence, {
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
      });
      if (plan.send.some((target) => target.service === service)) continue;
      const why = plan.waiting.find((entry) => entry.target.service === service)?.reason;
      return why && "forks" in why
        ? `Rollout waits for ${why.forks.join(", ")}.`
        : `Rollout holds this fork: ${why?.code.replaceAll("-", " ") ?? "not read"}.`;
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
      );
      await reconcileCards?.();
      return phases;
    });
    if (!latest() || this.signal.aborted) return;
    await this.cards.wakeWaiting(this.signal);
    if (allowSend) await this.send(latest, reconciled);
  }

  private async send(latest: () => PhaseEvidence, reconciled: ReadonlySet<string>) {
    for (const { id } of this.phases.livePhases()) {
      if (!reconciled.has(id)) continue;
      for (;;) {
        const next = await withTemplateAdmission(this.cards, async () => {
          if (this.signal.aborted) return;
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
          const observedMain = await readTemplateMain(exec);
          const current = latest();
          const still = this.phases.read(id);
          if (
            !current?.targetRead ||
            current.model?.head?.sha !== observedMain ||
            !observedMain ||
            observedMain !== main ||
            current.model?.target.sha !== phase.commit.sha ||
            signal.aborted ||
            still?.state !== "active" ||
            !this.plan(current, still).send.some(
              (entry) => entry.service === service && entry.repo === repo,
            ) ||
            !this.phases
              .queued(id)
              .some((entry) => entry.service === service && entry.repo === repo)
          )
            return;

          if (bound.kind !== "holds") {
            this.phases.failBinding(id, service, bound.reason);
            this.failed(id, service, bound.reason);
            return { failed: true, retryPlan: bound.kind === "false" } as const;
          }
          const now = () => +current.source.context.clock.now();
          this.phases.recordIntent(id, service, {
            ...bound.intent,
            tool: "sync_template",
            intentAt: now(),
            templateMain: observedMain,
          });
          this.sending?.(true);
          const dispatch = dispatchSyncTemplate(this.exec, bound.intent.argv, repo, now);
          return { dispatch, service } as const;
        });
        if (!next) break;
        if ("failed" in next) {
          this.changed();
          if (!next.retryPlan) break;
          continue;
        }
        const { service } = next;
        try {
          const result = await next.dispatch;
          this.phases.recordResult(id, service, {
            state:
              result.kind === "accepted"
                ? "sent"
                : result.kind === "refused"
                  ? "failed"
                  : "unknown",
            ...(result.receipt ? { receipt: result.receipt } : {}),
            ...(result.kind === "accepted" ? {} : { outcome: { reason: result.reason } }),
          });
          if (result.kind === "refused") this.failed(id, service, result.reason);
          this.changed();
        } finally {
          this.sending?.(false);
        }
      }
      const phase = this.phases.read(id);
      if (phase?.kind === "deliver") this.sendNotes(phase);
    }
  }
}
