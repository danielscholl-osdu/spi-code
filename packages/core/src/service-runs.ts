// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { workflowRunFailed } from "./model/workflow-failure.js";
import { readRecordSchema } from "./sweep/record.js";

export const RECENT_LIMIT = 60;
export const WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** The jq for a run's pull request, when GitHub names exactly one. */
export const ONLY_PR = "(if (.pull_requests | length) == 1 then .pull_requests[0].number else null end)";
const HOUSEKEEPING: ReadonlySet<string> = new Set([
  "Cascade Monitor", "Integration Branch Cleanup", "OpenSSF Scorecard", "Dependabot Validation", "GHCR Retention",
  "Settings Apply", "Adopt Fork", "Copilot Setup Steps",
]);

export const automation = ({ name, path }: { name: string; path: string }) =>
  path.startsWith("dynamic/") || HOUSEKEEPING.has(name);

export const serviceRun = z.object({
  id: z.int().positive(),
  workflowId: z.int().positive(),
  name: z.string().trim().min(1),
  path: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
  event: z.string().min(1).optional(),
  prNumber: z.int().positive().optional(),
  revision: z.string().min(1).optional(),
  title: z.string().optional(),
  attempt: z.int().positive(),
  status: z.string().min(1),
  conclusion: z.string().optional(),
  createdAt: z.iso.datetime({ offset: true }),
  startedAt: z.iso.datetime({ offset: true }).optional(),
  updatedAt: z.iso.datetime({ offset: true }).optional(),
  url: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }),
});

const failure = z.object({
  run: serviceRun,
  job: z.string().optional(),
  step: z.string().optional(),
});

export const serviceWorkflow = z.object({
  id: z.int().positive(), name: z.string().min(1), path: z.string().min(1), state: z.string().min(1),
});

const workflowHistory = serviceWorkflow.extend({
  scope: z.enum(["main", "off-main"]).optional(),
  mainReadAt: z.iso.datetime({ offset: true }).optional(),
  lastReadAt: z.iso.datetime({ offset: true }).optional(),
  unread: z.literal(true).optional(),
  wholeSince: z.iso.datetime({ offset: true }).optional(),
  result: serviceRun.optional(),
  missingAttempts: z.array(z.string()).optional(),
});

export const serviceRunsFactSchema = z.object({
  history: z.object({
    cut: z.boolean(),
    runs: z.array(serviceRun),
    failures: z.array(failure),
    workflows: z.array(workflowHistory).optional(),
  }).optional(),
  read: readRecordSchema,
  jobs: z.array(readRecordSchema),
  workflowReads: z.array(readRecordSchema).optional(),
});

export type WorkflowHistory = z.infer<typeof workflowHistory>;
export type ServiceRun = z.infer<typeof serviceRun>;
export type ServiceRunsFact = z.infer<typeof serviceRunsFactSchema>;

export function readRunHistory(fact: ServiceRunsFact | undefined) {
  const history = fact?.history;
  if (fact?.read.failure === undefined) return history;
  return history?.workflows && (history.runs.length || history.failures.length ||
    history.workflows.some(({ lastReadAt }) => !!lastReadAt)) ? history : undefined;
}

export function workflowPath(path: string | undefined): string | undefined {
  return path?.split("@", 1)[0] || undefined;
}

export function workflowGroups(runs: readonly ServiceRun[]) {
  const groups = new Map<number, ServiceRun[]>();
  for (const run of runs) {
    const group = groups.get(run.workflowId);
    if (group) group.push(run);
    else groups.set(run.workflowId, [run]);
  }
  return [...groups.values()];
}

export const attemptKey = ({ id, attempt }: ServiceRun) => `${id}#${attempt}`;
export const branchRun = ({ event, branch }: ServiceRun) => !!event && !event.startsWith("pull_request") && !!branch;
export const mainRun = (run: ServiceRun) => branchRun(run) && run.branch === "main";
export const unfinishedRun = ({ status }: Pick<ServiceRun, "status">) =>
  status === "queued" || status === "in_progress" || status === "waiting" || status === "pending" || status === "requested";

export const decisiveRun = (run: ServiceRun) =>
  run.status === "completed" && (run.conclusion === "success" || workflowRunFailed(run));

export const runOrder = (a: ServiceRun, b: ServiceRun) =>
  Date.parse(a.startedAt ?? a.createdAt) - Date.parse(b.startedAt ?? b.createdAt) ||
  a.id - b.id || a.attempt - b.attempt;

export function latestResult(runs: readonly ServiceRun[]) {
  const attempts = new Map<number, ServiceRun>();
  for (const run of runs) {
    if (!decisiveRun(run)) continue;
    const previous = attempts.get(run.id);
    if (!previous || run.attempt >= previous.attempt) attempts.set(run.id, run);
  }
  return [...attempts.values()].sort(runOrder).at(-1);
}
