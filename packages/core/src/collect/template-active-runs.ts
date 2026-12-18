// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { githubUrl, SYNC_TEMPLATE_WORKFLOW } from "../config.js";
import type { Exec, ExecOptions } from "../exec/index.js";

const STATUSES = Object.freeze(["queued", "in_progress", "waiting", "requested", "pending"] as const);
type ActiveStatus = (typeof STATUSES)[number];

const runSchema = z.object({
  id: z.int().positive(),
  status: z.enum(STATUSES),
});
const pageSchema = z.object({
  total_count: z.unknown(),
  workflow_runs: z.array(z.unknown()),
});
const countSchema = z.int().nonnegative();

export type TemplateActiveRun = { id: number; status: ActiveStatus; url: string };
export type TemplateActiveRuns =
  | { ok: true; runs: TemplateActiveRun[] }
  | { ok: false; runs: TemplateActiveRun[]; unread: ActiveStatus[] };

const PAGE_SIZE = 100;
// https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow
const STATUS_SEARCH_LIMIT = 1000;

/** Failure retains positive observations, so a partial read can still prove a run is active. */
export async function readTemplateActiveRuns(
  exec: Pick<Exec, "runJSON">,
  repo: string,
  options: Pick<ExecOptions, "cwd" | "signal"> = {},
): Promise<TemplateActiveRuns> {
  const repository = repo.split("/").map(encodeURIComponent).join("/");
  const path = `repos/${repository}/actions/workflows/${SYNC_TEMPLATE_WORKFLOW}/runs`;
  const results = await Promise.all(STATUSES.map(async (status) => {
    const runs = new Map<number, TemplateActiveRun>();
    let total: number | undefined;
    try {
      for (let page = 1; ; page++) {
        const result = await exec.runJSON("gh", [
          "api", `${path}?status=${status}&per_page=${PAGE_SIZE}&page=${page}`,
        ], { ...options, timeoutMs: 45_000 });
        if (!result.ok) break;
        const parsed = pageSchema.safeParse(result.data);
        if (!parsed.success) break;
        const { total_count, workflow_runs } = parsed.data;
        const previousSize = runs.size;
        const valid = workflow_runs.map((run) => runSchema.safeParse(run));
        for (const item of valid) {
          if (!item.success) continue;
          const { id, status: state } = item.data;
          runs.set(id, { id, status: state, url: githubUrl(repository, `/actions/runs/${id}`) });
        }
        const count = countSchema.safeParse(total_count);
        if (!count.success) break;
        total ??= count.data;
        const reachable = Math.min(total, STATUS_SEARCH_LIMIT);
        if (count.data !== total || valid.some((run) => !run.success || run.data.status !== status) ||
          runs.size - previousSize !== workflow_runs.length ||
          workflow_runs.length !== Math.min(PAGE_SIZE, reachable - previousSize)) break;
        if (runs.size === reachable) return { status, runs, complete: total < STATUS_SEARCH_LIMIT };
      }
    } catch {
      return { status, runs, complete: false };
    }
    return { status, runs, complete: false };
  }));
  const runs = [...new Map(results.flatMap((result) => [...result.runs])).values()];
  const unread = results.flatMap(({ status, complete }) => complete ? [] : [status]);
  return unread.length > 0 ? { ok: false, runs, unread } : { ok: true, runs };
}
