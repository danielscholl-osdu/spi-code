// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { AttentionTier } from "../attention.js";
import { syncTargets } from "../act/rollout.js";
import { TEMPLATE_REPO } from "../config.js";
import { type CoreContext, defaultContext } from "../context.js";
import type { Facts } from "../facts.js";
import type { ReadRecord } from "../evidence/index.js";
import type { Model } from "../model/index.js";
import type { AlertGroup } from "../model/repos.js";
import { stationSubstateOf } from "../model/substate.js";
import { verifiedForks } from "../model/verified.js";
import { templateMergeRolloutReads } from "../model/template-merge.js";
import type { SweepReads } from "../sweep/sweeper.js";
import { horizonWaitServices } from "./horizon.js";
import { groupName } from "./repos.js";
import { headVersion, rolloutProjection } from "./rollout.js";
import { templateTimeline } from "./template-timeline.js";

type PlaceId = "line" | "environment" | "engineering" | "security";
type SlotState = "empty" | "occupied" | "done" | "waiting" | "broken" | "unknown";
interface Slot {
  service: string;
  state: SlotState;
  origin?: "system" | "upstream";
  text: string;
}
type TemplateStage =
  | "dispatching"
  | "to-dispatch"
  | "pr-open"
  | "checking"
  | "merged-verifying"
  | "current"
  | "waiting"
  | "failed"
  | "verified"
  | "unread";
interface TemplateProjectionFork {
  service: string;
  stage: TemplateStage;
  behind?: number;
  detail?: string;
}
interface TemplateProjection {
  forks: TemplateProjectionFork[];
  status?: ReturnType<typeof rolloutProjection>["status"];
  progress?: ReturnType<typeof rolloutProjection>["progress"];
  head?: ReturnType<typeof rolloutProjection>["head"];
  target?: ReturnType<typeof rolloutProjection>["target"];
  nextSync?: {
    at?: string;
    hot: boolean;
    opens: number;
    reason: string;
    forks: {
      service: string;
      state: "stage" | "nothing" | "rewrite" | "in-flight" | "unknown" | "stale";
      opener: boolean;
      reason: string;
      approvalDismissed?: boolean;
    }[];
    proof?: {
      at?: string;
      proved: number;
      coverage: {
        state: "complete" | "partial" | "unknown";
        reason: string;
        forks: string[];
      };
      deadline?: string;
    };
  };
}
interface TemplateRunRow {
  id: number;
  workflow: string;
  title?: string;
  status: string;
  result: string;
  at: string;
  url: string;
}
interface TemplateRuns {
  state: "read" | "empty" | "partial" | "not-read";
  rows: TemplateRunRow[];
  read?: ReadRecord;
}
export type PlaceVisual =
  | { kind: "pips"; slots: Slot[]; stopped: string[]; horizon?: { count: number; text: string } }
  | {
      kind: "lifecycle";
      lanes: {
        lane: "refresh" | "upgrade" | "smoke" | "sweeper";
        green: number;
        total: number;
        state: "read" | "unknown";
        text: string;
      }[];
      greenSince?: string;
    }
  | {
      kind: "rollout";
      target: string;
      slots: Slot[];
      projection: TemplateProjection;
      runs: TemplateRuns;
    }
  | {
      kind: "forkColumns";
      columns: { service: string; count: number | null; rules: string[]; text: string }[];
      program?: { count: number | null; rules: string[]; text: string };
      largest?: { label: string; forks: number; text: string };
    };

export interface VisualSource {
  model: Model;
  facts: Facts;
  reads: SweepReads;
  context?: CoreContext;
  cards?: readonly { itemIds: readonly string[]; services: readonly { service: string }[] }[];
}
interface TieredItem {
  id: string;
  ids: readonly string[];
  attention: AttentionTier;
}
const RANK: Readonly<Record<SlotState, number>> = Object.freeze({
  broken: 0,
  waiting: 1,
  unknown: 2,
  occupied: 3,
  done: 4,
  empty: 5,
});
const STATE = Object.freeze({
  stopped: "broken",
  "waiting-on-person": "waiting",
  "waiting-on-clock": "occupied",
  "in-progress": "occupied",
  ready: "empty",
} as const);

function lineVisual({ model, facts, cards }: VisualSource, items: readonly TieredItem[]): PlaceVisual {
  const waiting = horizonWaitServices(model, facts, items);
  const onHorizon = cards ? horizonWaitServices(model, facts, items, cards) : waiting;
  const slots = model.lines.map((line): Slot => {
    if (!line.repoRead) {
      const stopped = line.stations.filter((station) =>
        stationSubstateOf(station, line, facts) === "stopped");
      return {
        service: line.fork.id,
        state: stopped.length ? "broken" : "unknown",
        text: `${line.fork.id}: ${stopped.length
          ? stopped.map((station) => `${station.id}: ${station.text}`).join("; ")
          : "repository stations not read yet"}`,
      };
    }
    const stations = line.stations
      .map((station) => ({
        station,
        state:
          station.state === "unknown"
            ? ("unknown" as const)
            : STATE[stationSubstateOf(station, line, facts)],
      }))
      .sort((a, b) => RANK[a.state] - RANK[b.state]);
    const worst = stations[0];
    const state = worst?.state ?? "unknown";
    return {
      service: line.fork.id,
      state,
      ...(state === "waiting"
        ? {
            origin:
              waiting.has(line.fork.id) &&
              stations.some(
                ({ station, state }) =>
                  state === "waiting" && (station.id === "upstream" || station.id === "sync"),
              )
                ? ("upstream" as const)
                : ("system" as const),
          }
        : {}),
      text: `${line.fork.id}: ${
        stations
          .filter((s) => s.state === state)
          .map(({ station }) => `${station.id}: ${station.text}`)
          .join("; ") || "stations not read yet"
      }`,
    };
  });
  return {
    kind: "pips",
    slots,
    stopped: slots.filter((slot) => slot.state === "broken").map((slot) => slot.service),
    ...(onHorizon.size
      ? { horizon: { count: onHorizon.size, text: `⇣ ${onHorizon.size} on the horizon` } }
      : {}),
  };
}

function lifecycleVisual({ model, reads }: VisualSource): PlaceVisual {
  const stack = model.stack;
  const read =
    reads.lifecycle?.some(
      (record) => record.failure === undefined || record.retainedFrom !== undefined,
    ) ?? false;
  return {
    kind: "lifecycle",
    lanes: (["refresh", "upgrade", "smoke", "sweeper"] as const).map((lane) => {
      const { green, total } = stack.lifecycle[lane];
      return {
        lane,
        green,
        total,
        state: read && total > 0 ? ("read" as const) : ("unknown" as const),
        text:
          read && total > 0
            ? `${lane}: ${green} of ${total} green in 21 days`
            : `${lane}: 21-day pass rate not read yet`,
      };
    }),
    ...(read &&
    stack.deployable.state === "yes" &&
    stack.maintenance.since &&
    Object.values(stack.lifecycle).some((stat) => stat.total > 0)
      ? { greenSince: stack.maintenance.since }
      : {}),
  };
}

function current(
  reads: readonly ReadRecord[] | undefined,
  source: string,
  object: string,
  allowCut = false,
): boolean {
  const read = reads?.find((record) => record.source === source && record.object === object);
  return !!read &&
    read.failure === undefined &&
    read.retainedFrom === undefined &&
    (allowCut || read.completeness.kind === "complete");
}

function present(
  reads: readonly ReadRecord[] | undefined,
  source: string,
  object: string,
): boolean {
  const read = reads?.find((record) => record.source === source && record.object === object);
  return !!read && (read.failure === undefined || read.retainedFrom !== undefined);
}

function templateImpact(
  model: Model,
  row: Model["template"]["rows"][number],
): "none" | "reaches" | "unread" {
  if (row.behind === undefined || row.behind === 0) return "reaches";
  const changes = model.template.changes.filter(({ missing }) => missing.includes(row.service));
  if (changes.length === 0) return "unread";
  const reach = new Map(
    model.template.steps.flatMap((step) =>
      Object.entries(step.reach).map(([sha, value]) => [sha, value] as const),
    ),
  );
  let reaches = false;
  for (const change of changes) {
    const impact = reach.get(change.sha);
    if (!impact) return "unread";
    if (impact.consequences.length > 0) reaches = true;
  }
  return reaches ? "reaches" : "none";
}

function ownTemplateRuns(facts: Facts): TemplateRuns {
  const fact = facts.serviceRuns?.[TEMPLATE_REPO];
  const read = fact?.read;
  if (!fact || !read || read.failure !== undefined || read.retainedFrom !== undefined || !fact.history) {
    return { state: "not-read", rows: [], ...(read ? { read } : {}) };
  }
  const rows = [...fact.history.runs]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((run) => ({
      id: run.id,
      workflow: run.name,
      ...(run.title ? { title: run.title } : {}),
      status: run.status,
      result: (run.conclusion ?? run.status).replaceAll("_", " "),
      at: run.createdAt,
      url: run.url,
    }));
  return {
    state: read.completeness.kind === "cut" ? "partial" : rows.length === 0 ? "empty" : "read",
    rows,
    read,
  };
}

export type RolloutVisualInput = Pick<VisualSource, "model" | "facts"> &
  Partial<Pick<VisualSource, "reads" | "context">>;

export function rolloutVisual({
  model,
  facts,
  reads = {},
  context = defaultContext,
}: RolloutVisualInput): Extract<PlaceVisual, { kind: "rollout" }> | undefined {
  const target =
    model.rollout?.target.sha ??
    model.template.target?.sha ??
    model.template.head?.sha;
  if (!target) return undefined;
  const slots = model.lines.map((line): Slot => {
    const row = model.template.rows.find((row) => row.service === line.fork.id);
    const fork = model.rollout?.forks.find((fork) => fork.service === line.fork.id);
    const verified =
      verifiedForks(
        [line],
        model.rollout && fork ? { ...model.rollout, forks: [fork] } : undefined,
      ) > 0;
    const state: SlotState =
      row?.behind === undefined || fork?.unread
        ? "unknown"
        : verified
          ? "done"
          : fork?.red || row?.verdict === "red"
            ? "broken"
            : row?.pr?.draft ||
                row?.pr?.reviewDecision === "CHANGES_REQUESTED" ||
                row?.pr?.reviewDecision === "REVIEW_REQUIRED"
              ? "waiting"
              : row?.pr || row?.syncing || row?.behind === 0
                ? "occupied"
                : "empty";
    const words = {
      unknown: "template position not read yet",
      done: "verified on",
      broken: "template validation failed for",
      waiting: "template PR waits for review on",
      occupied: "template verification pending on",
      empty: "no template delivery open for",
    };
    return { service: line.fork.id, state, text: `${line.fork.id}: ${words[state]} ${target}` };
  });
  const headRead = current(reads.github, "github", TEMPLATE_REPO);
  const headPresent = present(reads.github, "github", TEMPLATE_REPO);
  const { targets, waiting } = syncTargets(model.template, context.fleet.forks, model.lanes);
  const targetServices = new Set(targets.map(({ label }) => label));
  const waitingServices = new Set(waiting.map(({ label }) => label));
  const forks: TemplateProjectionFork[] = model.template.rows.map((row) => {
    const line = model.lines.find((candidate) => candidate.fork.id === row.service);
    const fork = model.rollout?.forks.find((candidate) => candidate.service === row.service);
    const repoRead = headRead && current(reads.github, "github", row.repo);
    const markerRead =
      headPresent && present(reads.github, "github", row.repo) && !!row.marker;
    const compareRead =
      repoRead &&
      headRead &&
      row.behind !== undefined &&
      (
        reads.template === undefined ||
        current(
          reads.template,
          TEMPLATE_REPO,
          `repos/${TEMPLATE_REPO}/compare/${row.marker}...${model.template.head?.sha}`,
          true,
        )
      );
    const runRead = current(reads.runs, row.repo, "fork-runs");
    const behind = compareRead ? row.behind : undefined;
    const verified =
      compareRead &&
      runRead &&
      !!line &&
      verifiedForks(
        [line],
        model.rollout && fork ? { ...model.rollout, forks: [fork] } : undefined,
      ) > 0;
    const impact = templateImpact(model, row);
    let stage: TemplateStage = "unread";
    let detail: string | undefined;
    if (fork?.unread) {
      if (row.marker) detail = "template position not read";
    } else if (behind !== undefined) {
      if (verified) stage = "verified";
      else if (fork?.stage === "Stopped" || (runRead && fork?.red) || row.verdict === "red")
        stage = "failed";
      else if (fork?.stage === "Verify") stage = "merged-verifying";
      else if (fork?.onTarget) {
        stage = "current";
        detail = fork.note;
      }
      else if (runRead && (row.dispatched || row.syncing)) stage = "dispatching";
      else if (row.pr)
        stage = row.verdict === "pending" ? "checking" : "pr-open";
      else if (behind === 0) stage = "current";
      else if (impact === "none") {
        stage = "current";
        detail = `${behind} ${behind === 1 ? "commit" : "commits"}, none synced`;
      } else if (impact === "unread") detail = "synced files not read";
      else if (waitingServices.has(row.service)) stage = "waiting";
      else if (targetServices.has(row.service)) {
        if (runRead) stage = "to-dispatch";
        else detail = "runs not read";
      } else detail = "not in Sync all forks";
    } else if (markerRead) {
      detail = "template position not read";
    }
    return {
      service: row.service,
      stage,
      ...(behind !== undefined ? { behind } : {}),
      ...(detail ? { detail } : {}),
    };
  });
  const prediction = model.template.nextSyncProjection;
  const nextSync = prediction
    ? {
        ...(prediction.at ? { at: prediction.at } : {}),
        hot: prediction.hot,
        opens: prediction.opens,
        reason: prediction.reason,
        forks: prediction.forks,
        ...(prediction.proof ? { proof: prediction.proof } : {}),
      }
    : undefined;
  const templateHead = model.template.head
    ? headVersion({
        sha: model.template.head.sha,
        ...(model.template.latestTag && model.template.mainAhead !== undefined
          ? { tag: model.template.latestTag, ahead: model.template.mainAhead }
          : {}),
      })
    : undefined;
  const templateTarget = model.template.target
    ? {
        sha: model.template.target.sha,
        label: model.template.target.label,
        at: model.template.target.at,
      }
    : undefined;
  const mergeReads = templateMergeRolloutReads(
    facts,
    context,
    reads,
    facts.sweep?.at ? Date.parse(facts.sweep.at) : context.clock.now().getTime(),
  );
  const drawn = templateTimeline({
    rollout: model.rollout,
    template: model.template,
    facts: facts.template.data,
    mergeReads,
    current: new Set(
      forks.filter(({ stage }) => stage === "current" || stage === "verified").map(({ service }) => service),
    ),
  });
  const projection = model.rollout
    ? { ...rolloutProjection(model.rollout), ...drawn }
    : {
        ...drawn,
        status: {
          state:
            forks.length > 0 && forks.every(({ stage }) => stage !== "unread")
              ? ("current" as const)
              : ("not-read" as const),
        },
        ...(templateHead ? { head: templateHead } : {}),
      };
  return {
    kind: "rollout" as const,
    target,
    slots,
    projection: {
      forks,
      ...projection,
      ...(templateHead ? { head: templateHead } : {}),
      ...(templateTarget ? { target: templateTarget } : {}),
      ...(nextSync ? { nextSync } : {}),
    },
    runs: ownTemplateRuns(facts),
  };
}

function severeShipped(alert: AlertGroup): boolean {
  return alert.owner !== "upstream" && alert.reach === "shipped" &&
    (alert.counts.high ?? 0) + (alert.counts.critical ?? 0) > 0;
}

function securityVisual({ model }: VisualSource): PlaceVisual {
  const groups = new Map<string, { label: string; forks: Set<string> }>();
  const columns = model.lines.map((line) => {
    const row = model.repositories.rows.find((row) => row.repo === line.fork.repo);
    const count =
      row?.vulnerabilities && row.codeScanning
        ? row.vulnerabilities.ours + row.codeScanning.ours
        : null;
    const rules = [
      ...new Set(
        (row?.alerts ?? [])
          .filter(severeShipped)
          .map((alert) => {
            const label = groupName(alert);
            const key =
              alert.source === "code"
                ? `code:${alert.tool}:${alert.rule}`
                : `dep:${alert.name.toLowerCase()}`;
            const group = groups.get(key) ?? { label, forks: new Set<string>() };
            group.forks.add(line.fork.id);
            groups.set(key, group);
            return label;
          }),
      ),
    ];
    return {
      service: line.fork.id,
      count,
      rules,
      text:
        count === null
          ? `${line.fork.id}: Security not fully read yet`
          : `${line.fork.id}: ${count} high or critical${rules.length ? ` · ${rules.join(", ")}` : ""}`,
    };
  });
  const programRows = model.repositories.rows.filter((row) =>
    !model.lines.some((line) => line.fork.repo === row.repo));
  const count = programRows.some((row) => !row.vulnerabilities || !row.codeScanning)
    ? null
    : programRows.reduce((sum, row) => sum + (row.vulnerabilities?.ours ?? 0) + (row.codeScanning?.ours ?? 0), 0);
  const rules = [...new Set(programRows.flatMap((row) => row.alerts.filter(severeShipped).map(groupName)))];
  const program = {
    count, rules,
    text: count === null ? "program: Security not fully read yet"
      : `program: ${count} high or critical${rules.length ? ` · ${rules.join(", ")}` : ""}`,
  };
  const largest = [...groups.values()].sort(
    (a, b) => b.forks.size - a.forks.size || a.label.localeCompare(b.label),
  )[0];
  return {
    kind: "forkColumns",
    columns,
    program,
    ...(largest
      ? {
          largest: {
            label: largest.label,
            forks: largest.forks.size,
            text: `${largest.label} · ${largest.forks.size} ${largest.forks.size === 1 ? "fork" : "forks"}`,
          },
        }
      : {}),
  };
}

export function placeVisuals(
  source: VisualSource,
  items: readonly TieredItem[],
): Partial<Record<PlaceId, PlaceVisual>> {
  const rollout = rolloutVisual(source);
  return {
    line: lineVisual(source, items),
    environment: lifecycleVisual(source),
    security: securityVisual(source),
    ...(rollout ? { engineering: rollout } : {}),
  };
}
