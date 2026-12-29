// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { forkOf, githubUrl, shortRepo, TEMPLATE_REPO } from "../config.js";
import type { CoreContext } from "../context.js";
import type { ForkRuns, OutsidePr, PrFact, RepoFact, WaitingRun } from "../facts.js";
import { gateOf } from "../brief/pr-gate.js";
import { mainRun, type ServiceRunsFact, type WorkflowHistory } from "../service-runs.js";
import { governing, type Judgement } from "../rollout.js";
import { clip, plural, releaseTag, short, dailySyncTime, timeClause } from "../util.js";
import {
  CLASS_LABEL,
  type Failure,
  type FailureClass,
  type PrClass,
  prFailures,
  toolchainText,
} from "./attribution.js";
import { cascadeMonitor } from "./cascade-monitor.js";
import { prReady, prVerdict, readyToMerge } from "./checks.js";
import { type DismissEntry, fingerprintOf, quieted } from "./dismiss.js";
import type { LineModel, LinePr } from "./lines.js";
import type { RadarModel } from "./radar.js";
import { summarizeReason } from "./reason.js";
import { type AlertGroup, fixRange, patchedText, type RepoRow, type ReposModel } from "./repos.js";
import type { RolloutModel } from "./rollout.js";
import {
  attemptText,
  nothingClears,
  resetsHideReady,
  overdue,
  runName,
  runResult,
  runTitle,
  runWhere,
  type RunView,
  type StackModel,
  stoppedAttempts,
  usualText,
  viewRun,
} from "./stack.js";
import { predates, type TemplateModel } from "./template.js";
import { heldInPr, syncSplit, type UpFork } from "./upstream.js";
import { syncItselfFailed, workflowFailure, workflowRunFailed } from "./workflow-failure.js";
import type { RerunJudgement } from "./rerun-rule.js";

export type Rung = 0 | 1 | 2;

const FACT_MAX = 200;
export type Verdict = "BLOCKED" | "ATTENTION" | "MOVING" | "CONVERGED";

export interface Effect {
  text: string;
  url?: string;
}

// One key-value line of an item's cause, as the inspector lists it.
export interface Fact {
  label: string;
  value: string;
  url?: string;
}

export type ItemKind =
  | "stack"
  | "maintenance"
  | "lanes"
  | "lane-deploy"
  | "halt"
  | "sync-run"
  | "conflict"
  | "cascade"
  | "cascade-missed"
  | "main"
  | "template-run"
  | "gate1"
  | "gate2"
  | "template-red"
  | "labels"
  | "approvals"
  | "template-set"
  | "release-red"
  | "releases"
  | "template-pr"
  | "stack-release"
  | "template-main"
  | "bump"
  | "access"
  | "radar"
  | "port"
  | "security"
  | "rollout";

// The entries a halt names, for checking whether other forks will halt on them too.
export interface HaltEntries {
  fork: string;
  code: string;
  entries: string[];
}

// One outside PR whose runs at its current head wait for a maintainer.
export interface ApprovePr {
  repo: string;
  pr: OutsidePr;
  runs: { id: number; name: string }[];
  since: string;
  // Approved runs execute these as the PR changed them.
  workflowFiles: string[];
}

// A fork lane run that failed on a stack step, as Re-run lanes targets it.
export interface LaneRun {
  repo: string;
  service: string;
  pr: number;
  headSha: string;
  runId: number;
  step?: string;
}

export interface QueueItem {
  id: string;
  kind: ItemKind;
  prClass?: PrClass;
  rung: Rung;
  scope: string;
  text: string;
  prTitle?: string;
  gate?: ProgramPrGate;
  since?: string;
  url?: string;
  note?: string;
  effects: Effect[];
  cause: Fact[];
  // PORT is owed work: an upstream change to fork-owned code no fork PR carries yet.
  cls?: FailureClass | "PORT" | "SECURITY" | "ROLLOUT";
  halt?: HaltEntries;
  approve?: ApprovePr[];
  lanes?: LaneRun[];
  // Pages a person opens to act on the item, for an inspector to draw as verbs.
  links?: { label: string; url: string }[];
  // An incident is a cause that broke or blocks; gates and ready work are not.
  incident: boolean;
  blocks: number;
  // What to do about the runs the item folds: re-run once for the environment, or stop the line.
  judgement?: Judgement;
  // Under the app's words, a stack item with a run in flight: whether that run is handling it.
  handled?: boolean;
  // A failed main run's rerun eligibility.
  rerun?: RerunJudgement;
  // Under the app's words, a stopped stack item's step and the cause its opened row reads.
  words?: { step: string; cause: string };
  // The open sync PR proved to hold every bump the item asks for.
  heldBy?: number;
  // A row folded into this one on proof of the same repository, run id and attempt.
  folded?: { kind: "lane-deploy"; at: string; attempt: number; url: string };
  // Inputs the item's words do not show, such as PR heads, for its fingerprint.
  inputs?: string[];
  // The item is counted, but its partial read could hide another matching object.
  atLeast?: true;
  // Its inputs, so a dismissal holds only until they change.
  fingerprint?: string;
}

export interface ProgramPrGate {
  state:
    | "draft"
    | "failed"
    | "failed-unread"
    | "conflicts"
    | "behind"
    | "changes-requested"
    | "running"
    | "no-reviewer"
    | "review-required"
    | "approved"
    | "open"
    | "partial"
    | "unread";
  text?: string;
  detail?: string;
}

export function programPrRow(prClass: PrClass, title: string) {
  const version =
    prClass === "release"
      ? /\brelease\s+v?(\d+(?:\.\d+)+(?:[-+][\dA-Za-z.-]+)?)/i.exec(title)?.[1]
      : prClass === "bump"
        ? /\bto\s+(v?\d+\.\d+\.\d+)\b/i.exec(title)?.[1]
        : undefined;
  return {
    what:
      prClass === "release"
        ? version
          ? `Release ${version}`
          : "Release PR"
        : prClass === "bump"
          ? version
            ? `Upgrade to ${version.startsWith("v") ? version : `v${version}`}`
            : "Version bump PR"
        : prClass === "dependabot"
          ? "Dependabot PR"
          : "Other PR",
    detail: title,
    icon: prClass === "release" ? "tag" as const
      : prClass === "dependabot" ? "bot" as const
      : "pr" as const,
  };
}

export interface Queue {
  items: QueueItem[];
  counts: { p0: number; p1: number; p2: number };
  verdict: Verdict;
  incidents: number;
  // Items a person dismissed whose inputs have not changed since.
  dismissed: { item: QueueItem; entry: DismissEntry }[];
}

function failureLine(service: string, f: Failure, now: Date, context: CoreContext): string {
  const parts = [`${service} ${CLASS_LABEL[f.prClass]} #${f.pr}`];
  if (f.step) parts.push(f.step);
  if (f.reason) parts.push(f.reason);
  parts.push(timeClause(f.at, now, context));
  return parts.filter(Boolean).join(" · ");
}

/** The failure a PR's row and facts name: its own before the environment's or a policy check's. */
export const shownFailure = (p: LinePr): Failure | undefined => realFailure(p) ?? p.failures[0];

export const failurePath = ({ check, step }: Pick<Failure, "check" | "step">): string =>
  step ? `${check} › ${step}` : check;

function prFacts(p: LinePr, now: Date, context: CoreContext): Fact[] {
  const facts: Fact[] = [
    {
      label: "PR",
      value: `#${p.pr.number} · ${p.pr.title}${timeClause(p.pr.createdAt, now, context, " · opened ")}`,
      url: p.pr.url,
    },
  ];
  const f = shownFailure(p);
  if (f) {
    facts.push({ label: "check", value: failurePath(f), url: f.jobUrl ?? f.url });
    const raw = f.raw ?? f.reason;
    if (raw) facts.push({ label: f.fromStatus ? "status" : "reason", value: clip(raw, FACT_MAX) });
  }
  facts.push({ label: "head", value: short(p.pr.headSha) });
  if (p.pr.reviewDecision) {
    facts.push({ label: "review", value: p.pr.reviewDecision.toLowerCase().replaceAll("_", " ") });
  }
  return facts;
}

function realFailure(p: LinePr): Failure | undefined {
  return p.failures.find((f) => f.cls !== "ENV" && f.cls !== "POLICY");
}

// "unclassified top-level entries: schemathesis-tests, other" names its entries last.
export function haltEntries(detail: string): string[] {
  const tail = detail.split(":").pop() ?? "";
  return tail
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
}

function haltText(code: string, detail: string): string {
  const said = summarizeReason(`${code}: ${detail}`) ?? code;
  return said.startsWith("sync halted") ? said : `sync halted: ${said}`;
}

function laneRuns(loose: readonly { service: string; pr: PrFact; f: Failure }[]): LaneRun[] {
  const runs = new Map<string, LaneRun>();
  for (const { service, pr, f } of loose) {
    const runId = pr.checks.find((c) => c.name === f.check && c.url === f.url)?.runId;
    if (!runId || runs.has(`${f.repo}#${runId}`)) continue;
    runs.set(`${f.repo}#${runId}`, {
      repo: f.repo,
      service,
      pr: f.pr,
      headSha: pr.headSha,
      runId,
      ...(f.step ? { step: f.step } : {}),
    });
  }
  return [...runs.values()];
}

function stackItems(
  stack: StackModel,
  lines: readonly LineModel[],
  templateRepo: RepoFact | undefined,
  details: Parameters<typeof prFailures>[1],
  now: Date,
  context: CoreContext,
): { items: QueueItem[]; folded: Set<Failure> } {
  const items: QueueItem[] = [];
  const folded = new Set<Failure>();
  const envFailures = [
    ...lines.flatMap((line) =>
      line.prs.flatMap((pr) =>
        pr.failures.filter((failure) => failure.cls === "ENV").map((failure) => ({
          service: line.fork.id,
          pr: pr.pr,
          f: failure,
        })),
      ),
    ),
    ...(templateRepo?.prs ?? []).flatMap((pr) => {
      const { failures } = prFailures(pr, details);
      return failures.filter((failure) => failure.cls === "ENV").map((failure) => ({
        service: repoName(pr.repo, context),
        pr,
        f: failure,
      }));
    }),
  ];
  const stopped = stoppedAttempts(stack);
  const heldWithoutCause =
    stopped.length === 0 &&
    nothingClears(stack) &&
    stack.maintenance.run;
  const first = stopped[0];
  const last = stack.attempts[stack.attempts.length - 1];
  if (first && last && stack.deployable.state !== "yes" && !resetsHideReady(stack)) {
    const setter = stack.maintenance.run?.id;
    const effects: Effect[] = stack.attempts
      .filter((a) => a !== last)
      .map((a) => ({
        text: `${timeClause(a.run.createdAt, now, context, "", " · ")}${attemptText(a, setter)}`,
        url: a.run.url,
      }));
    const since = Date.parse(first.run.createdAt);
    for (const { service, f } of envFailures) {
      if (Date.parse(f.at) < since) continue;
      folded.add(f);
      effects.push({ text: failureLine(service, f, now, context), url: f.url ?? f.prUrl });
    }
    const live = stack.inflight;
    const usual = usualText(stack.usual);
    const app = context.words === "app";
    const state =
      stack.maintenance.state === "set"
        ? "maintenance mode"
        : app
          ? "not ready"
          : "not deployable";
    const where = (run: RunView) =>
      !app || run.run.status === "in_progress"
        ? `in ${runWhere(run) ?? "progress"}`
        : run.run.status === "waiting" ? "waiting" : "queued";
    const failed = stopped.at(-1) ?? first;
    const job = runWhere(failed);
    const words =
      app && !live
        ? {
            step: `${job ? `Fix the cause in ${job}` : "Fix the cause the last attempt names"}, then re-dispatch ${runTitle({ kind: failed.run.kind })}`,
            cause: `${[
              first === last
                ? `First and last attempt ${attemptText(last)}`
                : `First attempt ${attemptText(first)}. Last attempt ${attemptText(last)}`,
              stack.declared
                ? `Declared ${stack.declared}, running ${stack.running?.version ?? "not read"}`
                : undefined,
            ]
              .filter(Boolean)
              .join(". ")}.`,
          }
        : undefined;
    const text = live
      ? `${state}; ${runName(live.run)} ${where(live)} now${
          overdue(stack, now) && usual ? `, past ${usual}` : ""
        }`
      : words
        ? `${runTitle(failed.run)} ${runResult(failed.run)} and ${
            stack.maintenance.state === "set"
              ? "holds the environment in maintenance"
              : "leaves the environment not ready"
          }`
        : `${state}; last attempt ${attemptText(last)}`;
    const cause: Fact[] = [
      {
        label: "state",
        value: `${state}${timeClause(stack.maintenance.since ?? first.run.createdAt, now, context, " since ")}`,
      },
      { label: "first", value: attemptText(first), url: first.run.url },
      { label: "last", value: attemptText(last), url: last.run.url },
    ];
    if (stack.declared) {
      cause.push({
        label: "versions",
        value: `declared ${stack.declared} · running ${stack.running?.version ?? "?"}`,
      });
    }
    items.push({
      id: `stack:${first.run.id}`,
      kind: "stack",
      rung: 0,
      scope: "Environment",
      text,
      since:
        stack.maintenance.state === "set" && stack.maintenance.since
          ? stack.maintenance.since
          : first.run.createdAt,
      url: last.run.url,
      note: effects.length > 0 ? `folds ${plural(effects.length, "effect")}` : undefined,
      effects,
      cause,
      cls: "ENV",
      incident: true,
      blocks: new Set(
        envFailures.filter(({ f }) => folded.has(f)).map(({ f }) => `${f.repo}#${f.pr}`),
      ).size,
      ...(live && app ? { handled: stack.handling === true } : {}),
      ...(words ? { words } : {}),
    });
  } else if (heldWithoutCause && stack.maintenance.run) {
    const setter = stack.maintenance.run;
    const view = stack.attempts.find(({ run }) => run.id === setter.id) ?? viewRun(setter);
    const job = runWhere(view);
    const words =
      context.words === "app" && setter.status === "completed" && setter.conclusion !== "success"
        ? {
            step: `${job ? `Fix the cause in ${job}` : "Fix the cause the run names"}, then re-dispatch ${runTitle({ kind: setter.kind })}`,
            cause: `${[
              `Set by ${attemptText(view)}`,
              stack.declared
                ? `Declared ${stack.declared}, running ${stack.running?.version ?? "not read"}`
                : undefined,
            ]
              .filter(Boolean)
              .join(". ")}.`,
          }
        : undefined;
    items.push({
      id: "stack:maintenance",
      kind: "maintenance",
      rung: 0,
      scope: "Environment",
      text: words
        ? `${runTitle(setter)} ${runResult(setter)} and holds the environment in maintenance`
        : context.words === "app"
          ? `in maintenance${timeClause(stack.maintenance.since, now, context, " since ")} with nothing running to clear it`
          : `maintenance held${timeClause(stack.maintenance.since, now, context, " since ")} with no lifecycle run in flight`,
      since: stack.maintenance.since,
      url: stack.maintenance.run.url,
      effects: [],
      cause: [
        {
          label: "set by",
          value: `${runName(stack.maintenance.run)}${timeClause(stack.maintenance.run.createdAt, now, context, " ")}`,
          url: stack.maintenance.run.url,
        },
      ],
      cls: "ENV",
      incident: true,
      blocks: 0,
      ...(words ? { words } : {}),
    });
  }
  // ENV failures the stack does not explain still need a re-run by a person.
  const loose = envFailures.filter(({ f }) => !folded.has(f));
  if (loose.length > 0 && !stack.inflight) {
    const oldest = loose.reduce((a, b) => (Date.parse(a.f.at) < Date.parse(b.f.at) ? a : b));
    const app = context.words === "app";
    const ready = stack.deployable.state === "yes";
    // The re-run lands on the fork's PR, so the app files it under the fork.
    const forks = [...new Set(loose.map(({ service }) => service))];
    items.push({
      id: "stack:lanes",
      kind: "lanes",
      rung: 1,
      scope: !app ? "Environment" : forks.length === 1 ? (forks[0] as string) : plural(forks.length, "fork"),
      text: !ready
        ? `${plural(loose.length, "fork lane")} failed on the environment${oldest.f.reason ? `: ${oldest.f.reason}` : ""}`
        : app
          ? `re-run ${plural(loose.length, "check")} that failed on the environment`
          : `deployable again; ${plural(loose.length, "fork lane")} failed before it recovered`,
      since: oldest.f.at,
      url: oldest.f.url ?? oldest.f.prUrl,
      note: !ready ? undefined : app ? "the environment is ready again" : "re-run now",
      effects: loose.map(({ service, f }) => ({
        text: failureLine(service, f, now, context),
        url: f.url ?? f.prUrl,
      })),
      cause: [
        {
          label: "environment",
          value: `${ready ? "deployable" : resetsHideReady(stack) ? "readiness unknown" : "not deployable"} · ${stack.deployable.reason}`,
        },
        {
          label: "first failure",
          value: failureLine(oldest.service, oldest.f, now, context),
          url: oldest.f.url ?? oldest.f.prUrl,
        },
      ],
      cls: "ENV",
      lanes: laneRuns(loose),
      ...judged(governing(loose.map(({ f }) => f.judgement))),
      incident: true,
      blocks: loose.length,
    });
  }
  return { items, folded };
}

function gateText(p: LinePr): string {
  const failure = p.failures.find((f) => f.cls !== "POLICY" && f.cls !== "ENV");
  if (!failure) return "";
  const tool =
    failure.cls === "TOOLCHAIN" ? toolchainText(failure.raw ?? failure.reason) : undefined;
  return ` fails ${failure.check}${tool ? `: ${tool}` : failure.reason ? `: ${failure.reason}` : ""}`;
}

function syncFailureItem(line: LineModel, runs: ForkRuns | undefined): QueueItem | undefined {
  const sync = line.syncPr?.pr;
  const run = sync && workflowFailure(runs?.sync ?? []);
  if (!sync || !run || !syncItselfFailed(runs, run, sync, line.past)) return undefined;
  const jobs = runs?.syncRunJobs?.[`${run.id}#${run.attempt}`];
  const failed = jobs?.filter((job) => job.conclusion === "failure" || job.conclusion === "timed_out") ?? [];
  const job = failed.find((job) => job.failedStep) ?? failed[0];
  const step = job?.failedStep;
  const cause = step
    ? `Sync Upstream failed at ${job.name} › ${step}`
    : `Sync Upstream failed${job ? ` in ${job.name}` : ""}. The failing step was not read`;
  return {
    id: `sync-run:${line.fork.id}`,
    kind: "sync-run",
    rung: 0,
    scope: line.fork.id,
    text: "Sync failed",
    url: run.url,
    since: run.createdAt,
    effects: [],
    cause: [
      { label: "reason", value: cause, url: job?.url },
      { label: "run", value: "Sync Upstream", url: run.url },
      { label: "PR", value: `#${sync.number}` },
    ],
    incident: true,
    blocks: line.upstream?.lag ?? 1,
  };
}

function cascadeMissedItem(fork: UpFork, runs: ForkRuns | undefined, now: Date, context: CoreContext): QueueItem | undefined {
  const monitor = cascadeMonitor(fork, runs, now);
  if (!monitor?.overdue || !fork.tracking) return undefined;
  const workflow = githubUrl(fork.repo, "/actions/workflows/cascade.yml");
  return {
    id: `cascade-missed:${fork.service}`,
    kind: "cascade-missed",
    rung: 1,
    scope: fork.service,
    text: "Cascade didn't start",
    url: workflow,
    since: monitor.deadline,
    cause: [
      { label: "reason", value: `Sync PR #${monitor.merge.number} merged${timeClause(monitor.merge.at, now, context, " at ")}. Cascade Monitor was due${timeClause(monitor.at, now, context, " at ")} and no Cascade Integration run has started` },
      { label: "workflow", value: "Cascade Integration", url: workflow },
      { label: "issue", value: `#${fork.tracking.number}`, url: fork.tracking.url },
    ],
    effects: [],
    incident: false,
    blocks: 1,
  };
}

function lineItems(line: LineModel, runs: ForkRuns | undefined, stack: StackModel, now: Date, context: CoreContext): QueueItem[] {
  const items: QueueItem[] = [];
  const svc = line.fork.id;
  const deployment = line.lane.last;
  const explained = deployment?.sha && line.prs.some((p) =>
    p.pr.headSha === deployment.sha && p.failures.some((f) => !f.hidden),
  );
  const laneFailed = deployment && (deployment.state === "FAILURE" || deployment.state === "ERROR");
  const mainItem = line.mainRed;
  const folds = laneFailed && mainItem && deployment.jobId !== undefined &&
    deployment.runUrl === `${line.url}/actions/runs/${mainItem.run.id}` &&
    mainItem.rerun.job?.id === deployment.jobId;
  if (
    stack.deployable.state !== "no" &&
    deployment &&
    (deployment.state === "FAILURE" || deployment.state === "ERROR") &&
    !explained &&
    !folds
  ) {
    const url = `${line.url}/deployments`;
    items.push({
      id: `lane-deploy:${svc}`,
      kind: "lane-deploy",
      rung: 1,
      scope: "Environment",
      text: `last lane deploy failed on ${svc}`,
      since: deployment.statusAt ?? deployment.createdAt,
      url,
      effects: [],
      cause: [
        { label: "fork", value: svc, url: line.url },
        { label: "deployment", value: deployment.state, url },
        ...(deployment.ref ? [{ label: "ref", value: deployment.ref }] : []),
        ...(deployment.sha ? [{ label: "head", value: short(deployment.sha), url: `${line.url}/commit/${deployment.sha}` }] : []),
        { label: "reason", value: "The deployment record reports a failure; its cause has not been read" },
      ],
      inputs: [deployment.createdAt, deployment.sha ?? "", deployment.ref ?? ""],
      cls: "UNREAD",
      incident: true,
      blocks: 1,
    });
  }
  const lag = line.upstream?.lag;
  if (line.halt) {
    const h = line.halt;
    const effects: Effect[] = [];
    if (line.syncFailedSince) {
      effects.push({
        text: `${plural(line.syncFailedSince, "daily Sync Upstream run")} failed since the halt`,
        url: line.syncRun?.url,
      });
    }
    if (lag) effects.push({ text: `${plural(lag, "upstream commit")} wait behind the halt` });
    const entries = haltEntries(h.detail);
    const cause: Fact[] = [
      {
        label: "issue",
        value: `#${h.issue.number} · sync-failed${timeClause(h.issue.createdAt, now, context, " · opened ")}`,
        url: h.issue.url,
      },
      { label: "halt", value: h.code },
    ];
    if (entries.length > 0) {
      cause.push({ label: entries.length === 1 ? "entry" : "entries", value: entries.join(", ") });
    }
    cause.push({
      label: "filter",
      value: ".github/upstream-filter.yml on main · no rule matches",
      url: githubUrl(line.fork.repo, "/blob/main/.github/upstream-filter.yml"),
    });
    if (lag)
      cause.push({ label: "held", value: `${plural(lag, "upstream commit")} behind the halt` });
    items.push({
      id: `halt:${svc}`,
      kind: "halt",
      rung: 0,
      scope: svc,
      text: haltText(h.code, h.detail),
      since: h.issue.createdAt,
      url: h.issue.url,
      note: lag ? `${plural(lag, "commit")} behind` : undefined,
      effects,
      cause,
      cls: "HALT",
      halt: { fork: svc, code: h.code, entries },
      incident: true,
      blocks: lag ?? 1,
    });
  } else if (
    line.repoRead && line.syncRun?.conclusion === "failure" && !line.syncPr &&
    syncItselfFailed(runs, line.syncRun, undefined, line.past)
  ) {
    const issue = line.syncFailedIssue;
    items.push({
      id: `sync-run:${svc}`,
      kind: "sync-run",
      rung: 0,
      scope: svc,
      text: issue
        ? `Sync Upstream failed with halt issue #${issue.number} open`
        : "Sync Upstream failed with no halt issue open",
      since: line.syncRun.createdAt,
      url: line.syncRun.url,
      effects: [],
      cause: [
        ...(issue
          ? [
              {
                label: "issue",
                value: `#${issue.number} · sync-failed${timeClause(issue.createdAt, now, context, " · opened ")}`,
                url: issue.url,
              },
            ]
          : []),
        {
          label: "run",
          value: `Sync Upstream${timeClause(line.syncRun.createdAt, now, context, " ")} · ${line.syncRun.conclusion ?? line.syncRun.status}`,
          url: line.syncRun.url,
        },
      ],
      incident: true,
      blocks: lag ?? 1,
    });
  }
  if (!line.halt) {
    const failed = syncFailureItem(line, runs);
    if (failed) items.push(failed);
  }
  for (const issue of line.conflicts) {
    items.push({
      id: `conflict:${svc}:${issue.number}`,
      kind: "conflict",
      rung: 0,
      scope: svc,
      text: `cascade blocked: ${issue.title}`,
      since: issue.createdAt,
      url: issue.url,
      effects: [],
      cause: [
        {
          label: "issue",
          value: `#${issue.number} · ${issue.labels.join(", ")}${timeClause(issue.createdAt, now, context, " · opened ")}`,
          url: issue.url,
        },
      ],
      cls: "CONFLICT",
      incident: true,
      blocks: 1,
    });
  }
  const stop = line.cascadeLabels.find((l) => l === "cascade-failed" || l === "validation-failed");
  if (stop && line.conflicts.length === 0 && line.tracking) {
    items.push({
      id: `cascade:${svc}`,
      kind: "cascade",
      rung: 0,
      scope: svc,
      text: `cascade stopped: tracking issue labeled ${stop}`,
      since: line.tracking.updatedAt,
      url: line.tracking.url,
      effects: [],
      cause: [
        {
          label: "tracking",
          value: `#${line.tracking.number} · ${line.cascadeLabels.join(", ")}`,
          url: line.tracking.url,
        },
      ],
      incident: true,
      blocks: 1,
    });
  }
  if (mainItem) {
    const m = mainItem;
    const rerun = m.rerun;
    items.push({
      id: `main:${svc}`,
      kind: "main",
      rung: 0,
      scope: svc,
      text: `main red: ${m.job?.name ?? "Validation"}${m.job?.failedStep ? ` › ${m.job.failedStep}` : ""} failed on ${short(m.run.sha)}${m.job?.reason ? ` (${summarizeReason(m.job.reason)})` : ""}`,
      ...(m.failedAt ? { since: m.failedAt } : {}),
      url: m.job?.url ?? m.run.url,
      effects: [],
      cause: [
        {
          label: "run",
          value: `${m.run.name ?? "Validation"} on ${short(m.run.sha)}${timeClause(m.run.createdAt, now, context, " · ")}`,
          url: m.run.url,
        },
        ...(m.job
          ? [
              {
                label: "job",
                value: m.job.failedStep ? `${m.job.name} › ${m.job.failedStep}` : m.job.name,
                url: m.job.url,
              },
            ]
          : []),
        ...(m.job?.reason ? [{ label: "reason", value: clip(m.job.reason, FACT_MAX) }] : []),
      ],
      cls: m.cls,
      rerun,
      ...(folds && deployment
        ? {
            folded: {
              kind: "lane-deploy" as const, at: deployment.statusAt ?? deployment.createdAt,
              attempt: m.run.attempt, url: `${line.url}/deployments`,
            },
          }
        : {}),
      incident: true,
      blocks: 1,
    });
  }
  if (line.templateRun && line.templateRun.conclusion !== "success") {
    items.push({
      id: `template-run:${svc}`,
      kind: "template-run",
      rung: 0,
      scope: svc,
      text: "Sync Template failed; template changes stop reaching this fork",
      since: line.templateRun.createdAt,
      url: line.templateRun.url,
      effects: [],
      cause: [
        {
          label: "run",
          value: `Sync Template${timeClause(line.templateRun.createdAt, now, context, " ")} · ${line.templateRun.conclusion ?? line.templateRun.status}`,
          url: line.templateRun.url,
        },
      ],
      incident: true,
      blocks: 1,
    });
  }
  if (line.syncPr) {
    const p = line.syncPr;
    const red = prVerdict(p.pr) === "red";
    items.push({
      id: `gate1:${svc}`,
      kind: "gate1",
      rung: 1,
      scope: svc,
      text: red
        ? `sync PR #${p.pr.number}${gateText(p) || " is red"}`
        : `sync PR #${p.pr.number} waits for review`,
      since: p.pr.createdAt,
      url: p.pr.url,
      note: lag ? `${plural(lag, "commit")} behind` : undefined,
      effects: [],
      cause: [
        ...prFacts(p, now, context),
        ...(lag
          ? [{ label: "held", value: `${plural(lag, "upstream commit")} wait on this PR` }]
          : []),
      ],
      cls: red ? realFailure(p)?.cls : undefined,
      incident: red && p.failures.some((f) => f.cls !== "ENV" && f.cls !== "POLICY"),
      blocks: lag ?? 1,
    });
  }
  if (line.cascadePr) {
    const p = line.cascadePr;
    const red = prVerdict(p.pr) === "red";
    items.push({
      id: `gate2:${svc}`,
      kind: "gate2",
      rung: 1,
      scope: svc,
      text: red
        ? `release/upstream PR #${p.pr.number}${gateText(p) || " is red"}`
        : `release/upstream PR #${p.pr.number} waits for approval; merge with a merge commit`,
      since: p.pr.createdAt,
      url: p.pr.url,
      effects: [],
      cause: [...prFacts(p, now, context), { label: "merge", value: "merge commit, never a squash" }],
      cls: red ? realFailure(p)?.cls : undefined,
      incident: red && p.failures.some((f) => f.cls !== "ENV" && f.cls !== "POLICY"),
      blocks: 1,
    });
  }
  if (line.templatePr) {
    const real = line.templatePr.failures.filter((f) => f.cls !== "ENV" && f.cls !== "POLICY");
    if (real.length > 0) {
      items.push({
        id: `template-red:${svc}`,
        kind: "template-red",
        rung: 1,
        scope: svc,
        text: `template-sync PR #${line.templatePr.pr.number}${gateText(line.templatePr)}`,
        since: line.templatePr.pr.updatedAt,
        url: line.templatePr.pr.url,
        effects: [],
        cause: [
          ...prFacts(line.templatePr, now, context),
          ...(line.template.target
            ? [
                {
                  label: "moves to",
                  value: `${line.template.label ?? "?"} → ${line.template.target}`,
                },
              ]
            : []),
        ],
        cls: real[0]?.cls,
        ...judged(governing(real.map((f) => f.judgement))),
        incident: true,
        blocks: 1,
      });
    }
  }
  if (line.labelsIssue) {
    items.push({
      id: `labels:${svc}`,
      kind: "labels",
      rung: 1,
      scope: svc,
      text: "label configuration changed in the template; apply labels by hand",
      since: line.labelsIssue.createdAt,
      url: line.labelsIssue.url,
      effects: [],
      cause: [
        {
          label: "issue",
          value: `#${line.labelsIssue.number}${timeClause(line.labelsIssue.createdAt, now, context, " · opened ")}`,
          url: line.labelsIssue.url,
        },
      ],
      incident: false,
      blocks: 0,
    });
  }
  const itemized = new Set([line.syncPr, line.cascadePr, line.templatePr]);
  for (const p of line.prs) {
    if (itemized.has(p) || p.prClass === "release") continue;
    const f = p.failures.find((x) => !x.hidden && x.cls === "ACCESS");
    if (!f) continue;
    items.push({
      id: `access:${p.pr.repo}#${p.pr.number}`,
      kind: "access",
      rung: 1,
      scope: svc,
      text: `${CLASS_LABEL[p.prClass]} #${p.pr.number}: ${[f.step, f.reason].filter(Boolean).join(" ")}`,
      since: f.at,
      url: f.url ?? p.pr.url,
      effects: [],
      cause: prFacts(p, now, context),
      cls: "ACCESS",
      incident: true,
      blocks: 1,
    });
  }
  return items;
}

function templateSetItem(
  template: TemplateModel,
  lines: readonly LineModel[],
  stack: StackModel,
  now: Date,
  context: CoreContext,
): QueueItem | undefined {
  const open = lines.filter((l) => l.templatePr);
  if (open.length === 0) return undefined;
  const blockedByEnv = open.some((l) => l.templatePr?.failures.some((f) => f.cls === "ENV"));
  const review = open.some((l) => l.templatePr?.pr.reviewDecision === "REVIEW_REQUIRED");
  const oldest = open.reduce((a, b) =>
    Date.parse(a.templatePr?.pr.createdAt ?? "") < Date.parse(b.templatePr?.pr.createdAt ?? "")
      ? a
      : b,
  );
  const suffix = [
    !blockedByEnv
      ? "mergeable together"
      : stack.deployable.state === "yes"
        ? "mergeable together after the lane re-run"
        : "mergeable together once the stack is deployable",
    review ? "review required" : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const targets = [...new Set(open.map((l) => l.template.target))];
  const to =
    targets.length === 1 && targets[0]
      ? `to ${targets[0]}`
      : `at template ${short(template.head?.sha)}`;
  const tag = template.latestTag;
  const behindRelease = targets.length === 1 && predates(targets[0], tag);
  const red = open.filter((l) => l.templatePr && realFailure(l.templatePr));
  const cause: Fact[] = [
    {
      label: "target",
      value:
        targets.length === 1 && targets[0] ? targets[0] : `template ${short(template.head?.sha)}`,
    },
    {
      label: "PRs",
      value: `${plural(open.length, "fork")} · ${open.map((l) => l.fork.id).join(", ")}`,
    },
    ...(behindRelease
      ? [{ label: "latest", value: `${tag} is out; these PRs carry the template before it` }]
      : []),
    {
      label: "review",
      value: `${open.filter((l) => l.templatePr?.pr.reviewDecision === "APPROVED").length} of ${open.length} approved`,
    },
  ];
  if (red.length > 0) {
    cause.push({
      label: "failing",
      value: red.map((l) => `${l.fork.id} #${l.templatePr?.pr.number}`).join(", "),
    });
  }
  return {
    id: "template-set",
    kind: "template-set",
    rung: 2,
    scope: "fleet",
    text: `${plural(open.length, "template-sync PR")} ${to}${behindRelease ? ` (${tag} is out)` : ""} · ${suffix}`,
    since: oldest.templatePr?.pr.createdAt,
    url: oldest.templatePr?.pr.url,
    effects: open.map((l) => ({
      text: `${l.fork.id} #${l.templatePr?.pr.number} · ${l.templatePr ? prVerdict(l.templatePr.pr) : ""}${l.templatePr?.failures[0] ? ` · ${l.templatePr.failures[0].cls} ${l.templatePr.failures[0].step ?? l.templatePr.failures[0].check}` : ""}${timeClause(l.templatePr?.pr.updatedAt, now, context, " · updated ")}`,
      url: l.templatePr?.pr.url,
    })),
    cause,
    inputs: open.map(
      (l) => `${l.fork.repo}#${l.templatePr?.pr.number}@${l.templatePr?.pr.headSha}`,
    ),
    incident: false,
    blocks: open.length,
  };
}

const ROLLOUT_RUNG: Readonly<Record<RolloutModel["phase"], Rung>> = Object.freeze({
  ready: 1,
  rolling: 1,
  stopped: 0,
  done: 2,
});

// One item for osdu-spi main on its way to the fleet, from the first dispatch to the last green main run.
function rolloutItem(r: RolloutModel, template: TemplateModel): QueueItem {
  const target = short(r.target.sha);
  const stop = r.stops[0];
  const text =
    r.phase === "ready"
      ? `Template change on main reaches ${plural(r.total, "fork")} · ${plural(r.reaching, "change")}${r.consequences.length ? ` · ${r.consequences.join(", ")}` : ""} · no PR carries it yet`
      : r.phase === "stopped"
        ? `Rollout to template ${target} ${stop ? `stopped at ${stop.service}` : "recovering"} · ${r.merged} of ${r.total} merged`
        : r.phase === "done"
          ? `Every fork runs template ${target} · ${r.total} of ${r.total} merged`
          : `Rollout to template ${target} · ${r.merged} of ${r.total} merged`;
  const failed = stop?.stop?.url ?? stop?.red?.job?.url ?? stop?.red?.run.url;
  return {
    id: "rollout",
    kind: "rollout",
    rung: ROLLOUT_RUNG[r.phase],
    scope: "fleet",
    text,
    since: r.started ?? template.head?.at,
    url: r.target.url,
    effects: [],
    cause: [
      { label: "main", value: `${target} · ${r.target.label}`, url: r.target.url },
      ...(r.from
        ? [
            {
              label: "forks on",
              value: `${short(r.from.sha)} · ${plural(r.changes.length, "merge")} behind`,
              url: githubUrl(TEMPLATE_REPO, `/compare/${r.from.sha}...${r.target.sha}`),
            },
          ]
        : []),
      { label: "merged", value: `${r.merged} of ${r.total}` },
    ],
    cls: "ROLLOUT",
    ...(stop && failed
      ? { links: [{ label: `Open the failing job on ${stop.service}`, url: failed }] }
      : {}),
    inputs: [
      r.target.sha,
      r.phase,
      ...r.forks.map(
        (f) =>
          `${f.service}:${f.onTarget ? "on" : ""}:${f.pr ? `pr${f.pr.number}@${f.pr.headSha}` : ""}:${f.validation.text}:${f.env ? "rerun" : ""}${f.validation.note ?? ""}:${f.mainRun?.id ?? ""}${f.mainRun?.conclusion ?? ""}`,
      ),
    ],
    incident: r.phase === "stopped",
    blocks: r.total - r.merged,
  };
}

// Forks by service name, as the lines table names them; other repositories by short name.
function repoName(repo: string, context: CoreContext): string {
  return forkOf(repo, context.fleet.forks)?.id ?? shortRepo(repo);
}

// A fork's first release is counted, not named; a release on a line already cut is the news.
function releaseNames(
  open: readonly { repo: string; tag: string }[],
  repos: Record<string, RepoFact>,
  context: CoreContext,
): string {
  const named = open.filter((r) => repos[r.repo]?.release);
  const first = open.length - named.length;
  const names = named.map((r) => `${repoName(r.repo, context)} ${r.tag}`);
  if (first > 0) names.push(plural(first, "first release"));
  return names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export interface ReleasePr {
  repo: string;
  // The fork's service id, or the repository's short name.
  name: string;
  pr: PrFact;
  tag: string;
  // Whether the repository has cut a release before.
  released: boolean;
  failures: Failure[];
  // Failures that are not policy or environment; any one turns the release PR red.
  real: Failure[];
  ready: boolean;
}

// Every open release PR across the repositories, in the order the queue reads them.
export function releasePrs(
  repos: Record<string, RepoFact>,
  details: Parameters<typeof prFailures>[1],
  context: CoreContext,
): ReleasePr[] {
  const out: ReleasePr[] = [];
  const forks = new Set(context.fleet.forks.map(({ repo }) => repo));
  for (const fact of Object.values(repos)) {
    for (const pr of fact.prs) {
      if (!(pr.head.startsWith("release-please--") || pr.labels.includes("autorelease: pending")))
        continue;
      const { failures } = prFailures(pr, details);
      const real = failures.filter((f) => f.cls !== "POLICY" && f.cls !== "ENV");
      out.push({
        repo: fact.repo,
        name: repoName(pr.repo, context),
        pr,
        tag: releaseTag(pr.title, fact.release?.tag) ?? `#${pr.number}`,
        released: Boolean(fact.release),
        failures,
        real,
        ready: real.length === 0 && prReady(pr, failures) && (forks.has(fact.repo) || !pr.checksCut),
      });
    }
  }
  return out;
}

function releaseItems(
  repos: Record<string, RepoFact>,
  details: Parameters<typeof prFailures>[1],
  now: Date,
  context: CoreContext,
): QueueItem[] {
  const open: { repo: string; pr: PrFact; tag: string; ready: boolean }[] = [];
  const items: QueueItem[] = [];
  for (const { repo, pr, tag, failures, real, ready } of releasePrs(repos, details, context)) {
    if (repo === TEMPLATE_REPO) continue;
    if (repo === context.stackRepo && real.length === 0) {
      const item = stackReleaseItem(pr, failures, now, context);
      if (item) items.push(item);
      continue;
    }
    if (real.length > 0) {
        items.push({
          id: `release-red:${pr.repo}#${pr.number}`,
          kind: "release-red",
          rung: 1,
          scope: repoName(pr.repo, context),
          text: `release PR #${pr.number} fails ${real[0]?.check}${real[0]?.reason ? `: ${real[0].reason}` : ""}`,
          since: pr.createdAt,
          url: pr.url,
          effects: [],
          cause: prFacts({ pr, prClass: "release", failures }, now, context),
          ...(repo === context.stackRepo
            ? { gate: templatePrGate(pr, failures) }
            : {}),
          cls: real[0]?.cls,
          incident: true,
          blocks: 1,
        });
    } else {
      open.push({ repo, pr, tag, ready });
    }
  }
  if (open.length > 0) {
    const oldest = open.reduce((a, b) =>
      Date.parse(a.pr.createdAt) < Date.parse(b.pr.createdAt) ? a : b,
    );
    const state = open.every((r) => r.ready)
      ? "ready"
      : open.some((r) => r.pr.reviewDecision === "REVIEW_REQUIRED")
        ? "review required"
        : undefined;
    items.push({
      id: "releases",
      kind: "releases",
      rung: 2,
      scope: "fleet",
      text: [plural(open.length, "release PR"), releaseNames(open, repos, context), state]
        .filter(Boolean)
        .join(" · "),
      since: oldest.pr.createdAt,
      url: oldest.pr.url,
      effects: open.map((r) => ({
        text: `${repoName(r.repo, context)} #${r.pr.number} ${r.pr.title}`,
        url: r.pr.url,
      })),
      cause: open.map((r) => ({
        label: repoName(r.repo, context),
        value: `${r.tag} · #${r.pr.number} · ${r.ready ? "approved and green" : (r.pr.reviewDecision ?? "pending").toLowerCase().replaceAll("_", " ")}`,
        url: r.pr.url,
      })),
      inputs: open.map((r) => `${r.repo}#${r.pr.number}@${r.pr.headSha}`),
      incident: false,
      blocks: open.length,
    });
  }
  return items;
}

// An open osdu-spi-stack release PR is always a To do line; its gate says what was not read.
function stackReleaseItem(pr: PrFact, failures: Failure[], now: Date, context: CoreContext): QueueItem | undefined {
  if (pr.draft) return undefined;
  return {
    id: `stack-release:${pr.number}`,
    kind: "stack-release",
    prClass: "release",
    rung: 1,
    scope: repoName(pr.repo, context),
    text: `${CLASS_LABEL.release} #${pr.number} ${pr.title} · ${templatePrState(pr, failures)}`,
    prTitle: pr.title,
    since: pr.createdAt,
    url: pr.url,
    effects: [{ text: "This release stays on osdu-spi-stack" }],
    cause: prFacts({ pr, prClass: "release", failures }, now, context),
    gate: templatePrGate(pr, failures),
    ...(templatePrAtLeast(pr) ? { atLeast: true as const } : {}),
    incident: false,
    blocks: 0,
  };
}

// What a template PR waits on, in the words the banner and the panel use.
export function templatePrState(pr: PrFact, failures: readonly Failure[]): string {
  const real = failures.filter((f) => !f.hidden && f.cls !== "POLICY");
  if (real[0]) return `fails ${real[0].check}`;
  if (prVerdict(pr) === "pending") return "checks running";
  if (pr.reviewDecision === "CHANGES_REQUESTED") return "changes requested";
  if (pr.reviewDecision === "REVIEW_REQUIRED") return "review required";
  return prReady(pr, failures) && !pr.checksCut ? "ready to merge" : "open";
}

export function templatePrId(pr: PrFact): string {
  return `template-pr:${pr.number}`;
}

/** The gate is known only when checks and the review decision were read. */
export function templatePrGateRead(pr: PrFact): boolean {
  return prVerdict(pr) !== "none" && pr.reviewDecision !== undefined;
}

/** A PR with no review decision: its repository asks for no review, which GitHub sends as null. */
function openGate(pr: PrFact): ProgramPrGate {
  if (prVerdict(pr) === "none" || !pr.mergeState || pr.mergeState === "UNKNOWN")
    return { state: "unread", text: "Gate not read" };
  if (pr.checksCut) return { state: "partial", text: "Gate not all read" };
  return {
    state: "open",
    text: "Open",
    ...(pr.mergeState === "BLOCKED" ? { detail: "GitHub blocks the merge" } : {}),
  };
}

/** The T17 gate this sweep proved for one program PR. */
export function templatePrGate(pr: PrFact, failures: readonly Failure[]): ProgramPrGate {
  const text = gateOf(pr, false);
  if (pr.draft) return { state: "draft", text: text ?? "Draft" };
  const failed =
    failures.find(
      (failure) =>
        !failure.hidden && failure.cls !== "POLICY" && failure.cls !== "ENV",
    ) ??
    failures.find((failure) => !failure.hidden && failure.cls === "ENV");
  if (failed) {
    return {
      state: failed.cls === "UNREAD" ? "failed-unread" : "failed",
      text: `Fails ${failed.check}${failed.cls === "ENV" ? ", environment" : ""}`,
    };
  }
  if (pr.mergeState === "DIRTY")
    return { state: "conflicts", text: text ?? "Merge conflicts" };
  if (pr.mergeState === "BEHIND") return { state: "behind", text: text ?? "Update branch" };
  if (pr.reviewDecision === "CHANGES_REQUESTED")
    return { state: "changes-requested", text: text ?? "Changes requested" };
  if (templatePrState(pr, failures) === "checks running")
    return { state: "running", text: "Checks running" };
  if (pr.reviewDecision === "REVIEW_REQUIRED") {
    const noReviewer = text === "No reviewer";
    return {
      state: noReviewer ? "no-reviewer" : "review-required",
      text: text ?? "Review required",
    };
  }
  if (!pr.reviewDecision && pr.repo !== TEMPLATE_REPO) return openGate(pr);
  if (!templatePrGateRead(pr) || !pr.mergeState)
    return { state: "unread", text: "Gate not read" };
  if (pr.reviewDecision === "APPROVED") {
    const policy = new Set(
      failures.filter(({ cls }) => cls === "POLICY").map(({ check }) => check),
    );
    if (readyToMerge(pr, policy)) return { state: "approved", text: text ?? "Approved" };
    return pr.mergeState === "CLEAN"
      ? { state: "partial", text: "Gate not all read" }
      : { state: "unread", text: "Gate not read" };
  }
  return { state: "unread", text: "Gate not read" };
}

function templatePrAtLeast(pr: PrFact): boolean {
  return !!pr.checksCut || !!pr.labelsCut || !!pr.reviewers?.cut;
}

// A change waiting to enter the engineering system. Drafts wait on their author.
function templatePrItems(
  templateRepo: RepoFact | undefined,
  details: Parameters<typeof prFailures>[1],
  now: Date,
  context: CoreContext,
): QueueItem[] {
  const items: QueueItem[] = [];
  for (const pr of templateRepo?.prs ?? []) {
    const { prClass, failures } = prFailures(pr, details);
    if (pr.draft) continue;
    const own = failures.find(
      (failure) => !failure.hidden && failure.cls !== "POLICY" && failure.cls !== "ENV",
    );
    if (!own && !templatePrGateRead(pr)) continue;
    const failed = failures.find((failure) => !failure.hidden && failure.cls !== "POLICY");
    const ready =
      prVerdict(pr) === "green" &&
      ["APPROVED", "REVIEW_REQUIRED"].includes(pr.reviewDecision ?? "");
    const rung: Rung = own ? 0 : failed || ready ? 1 : 2;
    items.push({
      id: templatePrId(pr),
      kind: "template-pr",
      prClass,
      rung,
      scope: repoName(pr.repo, context),
      text: `${CLASS_LABEL[prClass]} #${pr.number} ${pr.title} · ${templatePrState(pr, failures)}`,
      ...(!pr.labelsCut || prClass === "release" ? { prTitle: pr.title } : {}),
      since: pr.createdAt,
      url: pr.url,
      effects: [
        {
          text:
            prClass === "release"
              ? "This release stays on osdu-spi; the rollout keeps its target"
              : "every fork takes it at the next Sync Template after it merges",
        },
      ],
      cause: prFacts({ pr, prClass, failures }, now, context),
      gate: templatePrGate(pr, failures),
      ...(own ? { cls: own.cls } : {}),
      ...(templatePrAtLeast(pr) ? { atLeast: true as const } : {}),
      incident: !!own,
      blocks: 0,
    });
  }
  return items;
}

/** osdu-spi's scan and automation workflows: a failure there is no forward fix on main. */
export const TEMPLATE_MAIN_EXCLUDED: ReadonlySet<string> = new Set([
  "OpenSSF Scorecard", "Dependabot Updates", "Dependency Graph", "CodeQL",
  "Copilot", "Copilot code review", "Copilot cloud agent", "pages-build-deployment",
]);

// osdu-spi's main, where forward fixes land: each workflow whose newest run on main failed.
// A workflow claims only from a read this sweep: the repository's runs, or its own.
function templateMainItems(fact: ServiceRunsFact | undefined, now: Date, context: CoreContext): QueueItem[] {
  if (!fact?.history) return [];
  const { read, history: { failures, workflows = [] } } = fact;
  const fresh = (workflow: WorkflowHistory) =>
    !workflow.unread &&
    ((read.failure === undefined && read.retainedFrom === undefined) || workflow.lastReadAt === read.observedAt);
  return workflows.flatMap((workflow): QueueItem[] => {
    const run = workflow.result;
    if (workflow.scope !== "main" || !fresh(workflow) || TEMPLATE_MAIN_EXCLUDED.has(workflow.name) ||
      !run || !mainRun(run) || !workflowRunFailed(run)) return [];
    const failed = failures.find((f) => f.run.id === run.id && f.run.attempt === run.attempt);
    const job = failed?.job ? (failed.step ? `${failed.job} › ${failed.step}` : failed.job) : undefined;
    const at = run.revision ? ` on ${short(run.revision)}` : "";
    return [{
      id: `template-main:${workflow.id}`,
      kind: "template-main",
      rung: 0,
      scope: repoName(TEMPLATE_REPO, context),
      text: `main red: ${run.name}${job ? ` › ${job}` : ""} failed${at}`,
      since: run.updatedAt ?? run.createdAt,
      url: run.url,
      effects: [{ text: "a forward fix for the forks lands on osdu-spi main" }],
      cause: [
        { label: "run", value: `${run.name}${at}${timeClause(run.createdAt, now, context, " · ")}`, url: run.url },
        ...(job ? [{ label: "job", value: job }] : []),
      ],
      incident: true,
      blocks: 0,
    }];
  });
}

export function diffText(pr: OutsidePr): string {
  return `${plural(pr.changedFiles, "file")} · +${pr.additions} −${pr.deletions}`;
}

export function associationText(association: string): string {
  return association.toLowerCase().replaceAll("_", "-");
}

const WHY_APPROVAL: Readonly<Fact> = Object.freeze({
  label: "why",
  value: "outside contributors' runs wait until a maintainer approves them",
});

// Before the runs are matched to PRs, the item can only count titles.
function titledApprovals(repo: string, runs: readonly WaitingRun[]): QueueItem {
  const titles = [...new Set(runs.map((r) => r.title))];
  const oldest = runs.reduce((a, b) => (Date.parse(a.createdAt) < Date.parse(b.createdAt) ? a : b));
  return {
    id: `approvals:${repo}`,
    kind: "approvals",
    rung: 1,
    scope: shortRepo(repo),
    text: `${plural(titles.length, "outside PR")} ${titles.length === 1 ? "waits" : "wait"} for workflow approval`,
    since: oldest.createdAt,
    url: githubUrl(repo, "/actions?query=is%3Aaction_required"),
    effects: titles.map((t) => ({ text: t })),
    cause: [
      { label: "repository", value: repo, url: githubUrl(repo) },
      {
        label: "waiting",
        value: `${plural(runs.length, "run")} on ${plural(titles.length, "PR")}`,
      },
      WHY_APPROVAL,
    ],
    incident: false,
    blocks: titles.length,
  };
}

function matchedApprovals(repo: string, runs: readonly WaitingRun[]): QueueItem | undefined {
  const prs = new Map<number, ApprovePr>();
  let superseded = 0;
  for (const r of runs) {
    if (!r.pr) {
      superseded++;
      continue;
    }
    const entry = prs.get(r.pr.number) ?? {
      repo,
      pr: r.pr,
      runs: [],
      since: r.createdAt,
      workflowFiles: r.pr.files.filter((f) => f.startsWith(".github/")),
    };
    entry.runs.push({ id: r.id, name: r.name });
    if (Date.parse(r.createdAt) < Date.parse(entry.since)) entry.since = r.createdAt;
    prs.set(r.pr.number, entry);
  }
  if (prs.size === 0) return undefined;
  const approve = [...prs.values()].sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
  const live = approve.reduce((n, a) => n + a.runs.length, 0);
  const cause: Fact[] = [
    { label: "repository", value: repo, url: githubUrl(repo) },
    { label: "waiting", value: `${plural(live, "run")} on ${plural(approve.length, "PR")}` },
  ];
  if (superseded > 0) {
    cause.push({
      label: "superseded",
      value: `${plural(superseded, "run")} on heads since pushed past; nothing to approve`,
    });
  }
  cause.push(WHY_APPROVAL);
  return {
    id: `approvals:${repo}`,
    kind: "approvals",
    rung: 1,
    scope: shortRepo(repo),
    text: `${plural(approve.length, "outside PR")} ${approve.length === 1 ? "waits" : "wait"} for workflow approval`,
    since: approve[0]?.since,
    url: githubUrl(repo, "/actions?query=is%3Aaction_required"),
    effects: approve.map((a) => ({
      text: `#${a.pr.number} ${a.pr.title} · ${a.pr.author}`,
      url: a.pr.url,
    })),
    cause,
    approve,
    incident: false,
    blocks: approve.length,
  };
}

function approvalItems(approvals: Record<string, WaitingRun[]> | undefined): QueueItem[] {
  const items: QueueItem[] = [];
  for (const [repo, runs] of Object.entries(approvals ?? {})) {
    if (runs.length === 0) continue;
    const item = runs.some((r) => r.pr === undefined)
      ? titledApprovals(repo, runs)
      : matchedApprovals(repo, runs);
    if (item) items.push(item);
  }
  return items;
}

function bumpItem(
  stack: StackModel,
  details: Parameters<typeof prFailures>[1],
  current: boolean,
): QueueItem | undefined {
  const pr = stack.bumpPr;
  if (!pr) return undefined;
  const { failures } = prFailures(pr, details);
  const version = /(v\d+\.\d+\.\d+)/.exec(pr.title)?.[1] ?? `#${pr.number}`;
  return {
    id: `bump:${pr.number}`,
    kind: "bump",
    prClass: "bump",
    prTitle: pr.title,
    rung: 1,
    scope: "Environment",
    text: `env bump to ${version} is open; merging it starts env-upgrade${stack.inflight ? " (wait for the run in flight)" : ""}`,
    since: pr.createdAt,
    url: pr.url,
    effects: [],
    cause: [
      { label: "PR", value: `#${pr.number} · ${pr.title}`, url: pr.url },
      { label: "declared", value: stack.declared ?? "?" },
    ],
    ...(current ? { gate: templatePrGate(pr, failures) } : {}),
    incident: false,
    blocks: 0,
  };
}

function names(list: readonly string[]): string {
  return list.length <= 1
    ? (list[0] ?? "")
    : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

// A queued halt or toolchain move the daily sync has not yet run against.
function radarItems(
  lines: readonly LineModel[],
  radar: RadarModel | undefined,
  forks: readonly UpFork[],
  now: Date,
  context: CoreContext,
): QueueItem[] {
  const items: QueueItem[] = [];
  for (const line of lines) {
    const svc = line.fork.id;
    const r = radar?.services[svc];
    if (!r || (r.state !== "will-halt" && r.state !== "toolchain-queued")) continue;
    const halts = r.certain.filter((v) => v.bucket === "Halt" && v.entry);
    const fork = forks.find((f) => f.service === svc);
    const folded = new Set(fork?.syncPr?.folds);
    const tools = r.certain.filter((v) => v.bucket === "Toolchain" && v.value && !folded.has(v.value));
    const lead = r.state === "will-halt" ? halts[0] : tools[0];
    if (!lead) continue;
    const queued = plural(r.queued, "commit");
    const entries = halts.map((v) => v.entry as string);
    const codes = [...new Set(halts.map((v) => v.code))];
    const split = fork ? syncSplit(fork) : undefined;
    const held = split?.pr !== undefined ? split : undefined;
    const heldBy = r.state === "toolchain-queued" && tools.every((v) => heldInPr(v, line.upstream, fork?.syncPr))
      ? held?.pr
      : undefined;
    const carrier = heldBy === undefined ? "next sync carries" : `sync PR #${heldBy} carries`;
    const count = held && (heldBy !== undefined || r.state === "will-halt")
      ? [
          `${plural(held.held, "commit")} in sync PR #${held.pr}`,
          ...(held.next > 0 ? [`${held.next} more at the next sync`] : []),
        ].join(" · ")
      : `${plural(split?.next || r.queued, "commit")} queued`;
    const text =
      r.state === "will-halt"
        ? `next sync will halt on ${names(entries)} (${codes.join(", ")}) · ${count}`
        : `${carrier} ${lead.value} · ${count}`;
    const filterUrl = githubUrl(line.fork.repo, "/blob/main/.github/upstream-filter.yml");
    const effects: Effect[] =
      r.state === "will-halt"
        ? [
            ...halts.map((v) => ({
              text: `${v.entry} · no rule in ${v.map} · ${v.code}`,
              ...(v.commit ? { url: v.commit.url } : {}),
            })),
            ...halts
              .filter((v) => v.elsewhere?.length)
              .map((v) => ({ text: `${v.entry} also unlisted in ${names(v.elsewhere ?? [])}` })),
          ]
        : tools.map((v) => ({
            text: `${v.value} in the root pom.xml`,
            ...(v.commit ? { url: v.commit.url } : {}),
          }));
    const commit = lead.commit;
    const oldest = (line.upstream?.commits ?? [])
      .map((c) => c.at)
      .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    const cause: Fact[] = [
      ...(commit
        ? [{ label: "commit", value: `${short(commit.sha, 8)} · ${commit.title}`, url: commit.url }]
        : []),
      ...(lead.map ? [{ label: "map", value: lead.map }] : []),
      ...(lead.value ? [{ label: "value", value: lead.value }] : []),
      {
        label: "filter",
        value: `.github/upstream-filter.yml on main${r.state === "will-halt" ? ` · no rule for ${names(entries)}` : ""}`,
        url: filterUrl,
      },
    ];
    const waiting = { label: "queued", value: `${queued} wait for the next Sync Upstream${dailySyncTime(now, context)}` };
    const item: QueueItem = {
      id: `radar:${svc}`,
      kind: "radar",
      rung: 1,
      scope: svc,
      text,
      ...(oldest ? { since: oldest } : {}),
      url: filterUrl,
      effects,
      cause: [...cause, waiting],
      cls: r.state === "will-halt" ? "HALT" : "TOOLCHAIN",
      ...(r.state === "will-halt"
        ? { halt: { fork: svc, code: codes[0] as string, entries } }
        : {}),
      links: [
        ...(commit
          ? [
              {
                label: "Open commit",
                url: commit.url,
              },
            ]
          : []),
        { label: "Open filter", url: filterUrl },
      ],
      incident: false,
      blocks: r.queued,
    };
    // A sync PR taking the commits quiets the item, so it must not resurface a dismissal.
    item.fingerprint = fingerprintOf(item);
    if (heldBy !== undefined) item.heldBy = heldBy;
    if (held) {
      const wait = (n: number) => (n === 1 ? "waits" : "wait");
      const inPr = `${plural(held.held, "commit")} ${wait(held.held)} in sync PR #${held.pr}`;
      const rest =
        held.next > 0
          ? `; ${held.next} more ${wait(held.next)} for the next Sync Upstream${dailySyncTime(now, context)}`
          : "";
      item.cause = [...cause, { label: "queued", value: `${inPr}${rest}` }];
    }
    items.push(item);
  }
  return items;
}

// Upstream MRs that changed fork-owned code since the seed and that no fork PR cites.
function portItems(
  lines: readonly LineModel[],
  radar: RadarModel | undefined,
  now: Date,
  context: CoreContext,
): QueueItem[] {
  const items: QueueItem[] = [];
  for (const line of lines) {
    const svc = line.fork.id;
    const ports = radar?.services[svc]?.ports;
    const owed = ports?.owed ?? [];
    if (!ports || owed.length === 0) continue;
    const n = owed.length + ports.ported.length;
    const trees = [...new Set(owed.flatMap((m) => m.trees))];
    const prs = githubUrl(line.fork.repo, "/pulls");
    const oldest = [...owed].sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt))[0];
    items.push({
      id: `port:${svc}`,
      kind: "port",
      rung: 1,
      scope: svc,
      text: `${plural(n, "upstream MR")} changed ${names(trees)} since the seed, ${ports.ported.length === 0 ? "none ported" : `${ports.ported.length} of ${n} ported`}`,
      ...(oldest ? { since: oldest.mergedAt } : {}),
      url: prs,
      effects: owed.map((m) => ({
        text: `!${m.iid} · ${m.title}${timeClause(m.mergedAt, now, context, " · merged ")}`,
        url: m.url,
      })),
      cause: [
        ...(line.fork.seeded ? [{ label: "seeded", value: line.fork.seeded }] : []),
        { label: "tree", value: names(trees) },
        {
          label: "owed",
          value: owed.map((m) => `!${m.iid} (${names(m.trees)})`).join(", "),
          ...(owed[0] ? { url: owed[0].url } : {}),
        },
        {
          label: "match",
          value: "a fork PR whose body or a commit message cites the MR's GitLab URL",
          url: prs,
        },
      ],
      cls: "PORT",
      links: [
        ...owed.map((m) => ({ label: `Open MR !${m.iid}`, url: m.url })),
        { label: "Open fork PRs", url: prs },
      ],
      incident: false,
      blocks: owed.length,
    });
  }
  return items;
}

// A critical vulnerability or code-scanning alert in SPI-owned shipped code: one item per package or rule.
function securityItems(repositories: ReposModel | undefined): QueueItem[] {
  const found = new Map<string, { g: AlertGroup; at: { repo: RepoRow; g: AlertGroup }[] }>();
  for (const repo of repositories?.rows ?? []) {
    for (const g of repo.alerts) {
      if (g.owner === "upstream" || g.reach !== "shipped" || g.severity !== "critical") continue;
      const key = `${g.source}:${g.name.toLowerCase()}`;
      const entry = found.get(key) ?? { g, at: [] };
      entry.at.push({ repo, g });
      found.set(key, entry);
    }
  }
  return [...found.entries()].map(([key, { g, at }]) => {
    const name = g.source === "dependabot" ? (g.name.split(":").pop() ?? g.name) : g.name;
    const count = at.reduce((n, a) => n + a.g.count, 0);
    const fixes = fixRange(at.map((a) => a.g.fix));
    const patched = fixes && patchedText(fixes);
    const prs = at.flatMap((a) => (a.g.pr ? [{ repo: a.repo, pr: a.g.pr }] : []));
    const fixWord =
      g.source === "code"
        ? "found by code scanning"
        : !fixes
          ? "no fix published"
          : fixes.lowest === fixes.highest
            ? `fixed in ${fixes.lowest}`
            : patched;
    const [noun, nouns] =
      g.source === "dependabot" ? ["vulnerability", "vulnerabilities"] : ["alert", "alerts"];
    return {
      id: `security:${key}`,
      kind: "security" as const,
      rung: 1 as const,
      scope: at.map((a) => a.repo.name).join(", "),
      text: `${g.source === "dependabot" ? `Critical vulnerability in ${name}` : `Critical code-scanning alert: ${name}`} · ${plural(count, noun, nouns)}, ${fixWord}`,
      url: g.url,
      effects: at.map((a) => ({
        text: `Ships in ${a.repo.name} from ${a.g.where || "the repository"}`,
        url: a.g.url,
      })),
      cause: [
        {
          label: "why",
          value: `${plural(count, `open ${noun}`, `open ${nouns}`)} ${g.source === "dependabot" ? "in" : "for"} ${name} in SPI-owned shipped code; ${
            g.source === "code"
              ? "code scanning rates it critical"
              : (patched ?? "no fixed release is published")
          }`,
        },
        { label: g.source === "dependabot" ? "package" : "rule", value: g.name, url: g.url },
        { label: "where", value: at.map((a) => `${a.repo.name} ${a.g.where}`).join(", ") },
        g.source === "code"
          ? { label: "found by", value: g.tool || "code scanning" }
          : {
              label: "fix",
              value: !fixes
                ? "no fixed release published"
                : fixes.lowest === fixes.highest
                  ? fixes.lowest
                  : patchedText(fixes),
            },
        ...prs.map((p) => ({
          label: "PR",
          value: `${p.repo.name} #${p.pr}, opened by Dependabot`,
          url: githubUrl(p.repo.repo, `/pull/${p.pr}`),
        })),
      ],
      cls: "SECURITY" as const,
      links: [
        ...at.map((a) => ({ label: `Open ${a.repo.name} alerts`, url: a.g.url })),
        ...prs.map((p) => ({
          label: `Open ${p.repo.name} #${p.pr}`,
          url: githubUrl(p.repo.repo, `/pull/${p.pr}`),
        })),
      ],
      incident: false,
      blocks: 0,
    };
  });
}

interface QueueInput {
  stack: StackModel;
  lines: readonly LineModel[];
  template: TemplateModel;
  rollout?: RolloutModel;
  repos: Record<string, RepoFact>;
  runs?: Record<string, ForkRuns>;
  runsFailed?: boolean;
  details: Parameters<typeof prFailures>[1];
  approvals: Record<string, WaitingRun[]> | undefined;
  radar?: RadarModel;
  forks: readonly UpFork[];
  repositories?: ReposModel;
  /** osdu-spi's own workflow runs, as the sweep read them. */
  templateRuns?: ServiceRunsFact;
  dismissed?: readonly DismissEntry[];
  /** Program repositories whose open PRs were not read this sweep: none of theirs is a current item. */
  stale?: ReadonlySet<string>;
  now: Date;
}

export function buildQueue(input: QueueInput, context: CoreContext): Queue {
  const items = queueItems(input, context);
  // Dismissals hash the clock-style prose, so an instant-style item takes its clock twin's inputs.
  const clock = context.timeStyle === "clock"
    ? items
    : queueItems(input, { ...context, timeStyle: "clock" });
  items.forEach((item, i) => {
    const twin = clock[i]?.id === item.id ? clock[i] : item;
    item.fingerprint = twin.fingerprint ?? fingerprintOf(twin);
  });
  items.sort(
    (a, b) =>
      a.rung - b.rung ||
      b.blocks - a.blocks ||
      Date.parse(a.since ?? "") - Date.parse(b.since ?? ""),
  );
  const dismissed: Queue["dismissed"] = [];
  const live: QueueItem[] = [];
  for (const item of items) {
    const entry = quieted(item, input.dismissed ?? [], input.now);
    if (entry) dismissed.push({ item, entry });
    else live.push(item);
  }
  return finish(live, dismissed, input.stack);
}

function queueItems(input: QueueInput, context: CoreContext): QueueItem[] {
  const { stack, lines, template, repos, details, approvals, radar, now } = input;
  const items: QueueItem[] = [];
  const current = Object.fromEntries(
    Object.entries(repos).filter(([repo]) => !input.stale?.has(repo)),
  );
  items.push(...stackItems(stack, lines, current[TEMPLATE_REPO], details, now, context).items);
  for (const line of lines) items.push(...lineItems(line, input.runs?.[line.fork.repo], stack, now, context));
  for (const fork of input.forks) {
    const missed = cascadeMissedItem(fork, input.runsFailed ? undefined : input.runs?.[fork.repo], now, context);
    if (missed) items.push(missed);
  }
  items.push(...radarItems(lines, radar, input.forks, now, context));
  items.push(...portItems(lines, radar, now, context));
  items.push(...approvalItems(approvals));
  if (input.rollout) items.push(rolloutItem(input.rollout, template));
  else {
    const set = templateSetItem(template, lines, stack, now, context);
    if (set) items.push(set);
  }
  items.push(...releaseItems(current, details, now, context));
  items.push(...templatePrItems(current[TEMPLATE_REPO], details, now, context));
  items.push(...templateMainItems(input.templateRuns, now, context));
  const bump = bumpItem(stack, details, !input.stale?.has(context.stackRepo));
  if (bump) items.push(bump);
  items.push(...securityItems(input.repositories));
  return items;
}

function finish(items: QueueItem[], dismissed: Queue["dismissed"], stack: StackModel): Queue {
  const counts = {
    p0: items.filter((i) => i.rung === 0).length,
    p1: items.filter((i) => i.rung === 1).length,
    p2: items.filter((i) => i.rung === 2).length,
  };
  const verdict: Verdict =
    counts.p0 > 0
      ? "BLOCKED"
      : counts.p1 > 0
        ? "ATTENTION"
        : stack.inflight || counts.p2 > 0
          ? "MOVING"
          : "CONVERGED";
  return {
    items,
    counts,
    verdict,
    incidents: items.filter((i) => i.incident && i.rung < 2).length,
    dismissed,
  };
}

function judged(judgement: Judgement | undefined): { judgement?: Judgement } {
  return judgement ? { judgement } : {};
}
