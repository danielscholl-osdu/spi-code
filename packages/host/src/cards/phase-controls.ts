// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PhaseReadResult, PhaseStartCard } from "@spi-code/contracts";
import { githubUrl, type PhaseStop, summarizeReason } from "@spi-code/core";
import type { currentPhasePlan, PhaseEvidence } from "./phase-evidence.js";
import type { PhaseStore } from "./phase-store.js";

type View = ReturnType<typeof currentPhasePlan>;
type Phase = NonNullable<ReturnType<PhaseStore["read"]>>;
type Raised = NonNullable<PhaseReadResult["raised"]>;

export function failedJob(evidence: PhaseEvidence, stop: PhaseStop) {
  const fork = evidence?.model?.forks.find(({ repo }) => repo === stop.repo);
  const observed = fork?.phaseEvidence?.pr;
  const run = stop.code === "main-failed" || stop.code === "pr-failed" ? stop.run : undefined;
  const check =
    stop.code === "pr-failed" && observed?.headSha === stop.headSha
      ? observed.checks
          .filter(
            ({ runId, conclusion }) =>
              runId === stop.run &&
              ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"].includes(conclusion ?? ""),
          )
          .sort(
            (a, b) =>
              Number(a.name === "Validation Summary") - Number(b.name === "Validation Summary"),
          )[0]
      : undefined;
  const facts = evidence?.source.facts;
  const runs = facts?.runs.data?.[stop.repo];
  const mainRun = runs?.main.find(({ id }) => id === run);
  const jobs =
    run === undefined
      ? undefined
      : runs?.mainRunJobs?.[
          mainRun && mainRun.status !== "completed" ? `${run}#${mainRun.attempt - 1}` : String(run)
        ];
  const job =
    stop.code === "main-failed"
      ? jobs?.find(
          ({ failedStep, conclusion }) =>
            failedStep || conclusion === "failure" || conclusion === "timed_out",
        )
      : check && facts?.details.data?.[`${stop.repo}#${check.id}`];
  return { job, check, run, fork };
}

export function phaseControl(
  store: PhaseStore,
  phase: Phase,
  card: PhaseStartCard,
  evidence: PhaseEvidence,
  { plan, stops }: View,
  heldPlan: () => View | undefined,
  reading: (repo: string) => boolean,
  redact: (text: string) => string,
): Raised | undefined {
  const { model } = evidence ?? {};
  const { gate } = plan;
  const base = { threadId: card.threadId, phaseId: phase.id, commit: card.commit };
  const history = model?.phaseEvidence?.history ?? [];
  const current = history.indexOf(model?.target.sha ?? "");
  if (
    gate?.code === "newer-commit" ||
    (phase.state === "finished" &&
      model &&
      evidence?.targetRead &&
      current >= 0 &&
      current < history.indexOf(card.commit.sha))
  ) {
    if (!model || (gate?.code === "newer-commit" && gate.sha !== model.target.sha)) return;
    return {
      card: {
        ...base,
        id: `newer:${model.target.sha}:${phase.newer ?? "first"}`,
        kind: "newer-commit",
        newer: { sha: model.target.sha, at: model.target.at, label: model.target.label },
        ways: [
          "move-to",
          ...(!phase.newer && plan.finishable ? ["finish-first" as const] : []),
          "end",
        ],
      },
      openPrs: plan.counts.notRead === 0 ? plan.counts.open : "not-read",
    };
  }
  const stop = gate?.code === "stopped" ? gate.stops[0] : undefined;
  if (!stop) return;
  const { job, check, run, fork } = failedJob(evidence, stop);
  const runUrl = run === undefined ? undefined : githubUrl(stop.repo, `/actions/runs/${run}`);
  const merge = fork?.phaseEvidence?.latestMerge;
  const text = (value: string | undefined) =>
    (value &&
      redact(value)
        .replace(/[;–—\r\n]/gu, ",")
        .trim()
        .slice(0, 240)) ||
    undefined;
  const pending = plan.waiting.filter(
    ({ target }) => phase.ledger[target.service]?.state === "pending",
  );
  const held = heldPlan()?.plan;
  const waiting = pending.filter(
    ({ target, retire }) =>
      !retire &&
      (phase.kind === "deliver" ||
        model?.forks.some(
          ({ service, phaseEvidence }) =>
            service === target.service &&
            phaseEvidence?.prsRead &&
            phaseEvidence.pr?.reviewDecision === "APPROVED" &&
            "headSha" in target &&
            phaseEvidence.pr.headSha === target.headSha,
        )),
  );
  const after = waiting.flatMap(({ target }) =>
    target.service !== stop.service &&
    held?.waiting.some(
      ({ target: t, retire }) =>
        t.service === target.service &&
        retire?.code === "held" &&
        retire.forks.includes(stop.service),
    )
      ? [target.service]
      : [],
  );
  const countsRead = !!evidence?.targetRead && plan.counts.notRead === 0 && stops.length > 0;
  return {
    card: {
      ...base,
      id: stop.id,
      kind: "stop",
      stop: { ...stop, ...(runUrl ? { url: runUrl } : {}) },
      phaseKind: phase.kind,
      failedJob: text(job?.name ?? check?.name),
      failedStep: text(job?.failedStep),
      failureReason: text(summarizeReason(job?.reason)),
      ways: [
        ...(stop.code === "step-limit" || stop.code === "local-refusal"
          ? ["keep-waiting" as const]
          : []),
        ...(stop.code === "send-unknown" &&
        !reading(stop.repo) &&
        !store.noteData(phase.id, `read-again:${stop.id}`)
          ? ["read-again" as const]
          : []),
        ...(stop.code === "local-refusal" ? [] : ["hold" as const]),
        "end",
      ],
      ...(runUrl ? { rerunUrl: runUrl } : {}),
      ...(stop.code === "main-failed" && merge
        ? { revertUrl: githubUrl(stop.repo, `/pull/${merge.number}`) }
        : {}),
    },
    stop: {
      waiting: countsRead ? waiting.length : "not-read",
      others:
        countsRead && !held?.stops.some(({ id }) => id !== stop.id)
          ? waiting.filter(
              ({ target }) => target.service !== stop.service && !after.includes(target.service),
            ).length
          : "not-read",
      after: countsRead && held?.order !== "not-read" ? after : "not-read",
    },
  };
}
