// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Exec } from "@spi-code/core";
import { z } from "zod";

export interface Pull {
  repo: string;
  number: number;
}

const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const headSchema = z.object({ head: z.object({ sha }) });
const name = z.string().min(1);
const id = z.int().positive();
const statusText = name.nullish();
const linkText = z.string().nullish();
const run = z.object({
  id,
  name,
  head_sha: sha,
  status: name,
  conclusion: statusText,
  html_url: linkText,
  details_url: linkText,
  app: z.object({ slug: name }).nullish(),
});
const workflow = run.pick({ id: true, head_sha: true, status: true });
const status = z.object({
  id,
  context: name,
  state: z.enum(["pending", "success", "failure", "error"]),
  target_url: linkText,
});
const job = z.object({
  id,
  name,
  check_run_url: z.string(),
  conclusion: statusText,
  steps: z.array(z.object({ name, conclusion: statusText })).nullish(),
});

interface Check {
  name: string;
  state: string;
  conclusion: string | null;
  link: string | null;
  failedJobs?: { name: string; failedSteps: string[] | null }[] | null;
}

export interface Checks extends Pull {
  head: string;
  state: "completed" | "pending" | "none" | "unknown";
  checks: Check[];
}

export interface CheckSnapshot {
  result: Checks;
  withFailedJobs(signal: AbortSignal): Promise<Checks>;
}

const PAGE_SIZE = 100;
const PAGE_LIMIT = 10;
const FAILED = new Set(["failure", "error", "timed_out", "startup_failure"]);

function httpsLink(...candidates: (string | null | undefined)[]): string | null {
  for (const candidate of candidates) {
    const url = candidate ? URL.parse(candidate) : null;
    if (url?.protocol === "https:" && !url.username && !url.password) return url.href;
  }
  return null;
}

export class GitHubChecks {
  constructor(
    private readonly exec: Pick<Exec, "runJSON">,
    private readonly cwd: string,
  ) {}

  async head({ repo, number }: Pull, signal: AbortSignal): Promise<string | undefined> {
    const data = await this.read(`repos/${repo}/pulls/${number}`, headSchema, signal);
    return data?.head.sha;
  }

  async checks(pull: Pull, head: string, signal: AbortSignal): Promise<Checks> {
    return (await this.snapshot(pull, head, signal)).withFailedJobs(signal);
  }

  async snapshot(pull: Pull, head: string, signal: AbortSignal): Promise<CheckSnapshot> {
    const repo = `repos/${pull.repo}`;
    const base = `${repo}/commits/${head}`;
    const onHead = { belongs: ({ head_sha }: { head_sha: string }) => head_sha === head };
    const [runs, statuses, workflows] = await Promise.all([
      this.pages(`${base}/check-runs?filter=latest`, "check_runs", run, signal, onHead),
      this.pages(`${base}/status`, "statuses", status, signal, { head }),
      this.pages(
        `${repo}/actions/runs?head_sha=${head}`,
        "workflow_runs",
        workflow,
        signal,
        onHead,
      ),
    ]);
    const checkRuns = runs.items.map((entry) => {
      const { name, status, conclusion, html_url, details_url } = entry;
      const check: Check = {
        name,
        state: status,
        conclusion: conclusion ?? null,
        link: httpsLink(html_url, details_url),
        ...(conclusion && FAILED.has(conclusion) ? { failedJobs: null } : {}),
      };
      return { entry, check };
    });
    const commitStatuses = statuses.items.map(({ context, state, target_url }) => ({
      name: context,
      state,
      conclusion: state === "pending" ? null : state,
      link: httpsLink(target_url),
      ...(FAILED.has(state) ? { failedJobs: null } : {}),
    }));
    const checks = [...checkRuns.map(({ check }) => check), ...commitStatuses];
    const pending =
      runs.items.some(({ status }) => status !== "completed") ||
      statuses.items.some(({ state }) => state === "pending") ||
      workflows.items.some(({ status }) => status !== "completed");
    const result: Checks = {
      ...pull,
      head,
      checks,
      state:
        !runs.complete || !statuses.complete || !workflows.complete
          ? "unknown"
          : pending
            ? "pending"
            : checks.length === 0
              ? "none"
              : "completed",
    };
    return {
      result,
      withFailedJobs: async (signal) => ({
        ...result,
        checks: [
          ...(await Promise.all(
            checkRuns.map(({ check, entry }) => this.addFailedJob(pull, check, entry, signal)),
          )),
          ...commitStatuses,
        ],
      }),
    };
  }

  private async addFailedJob(
    pull: Pull,
    check: Check,
    { id, app, conclusion }: z.output<typeof run>,
    signal: AbortSignal,
  ): Promise<Check> {
    if (check.failedJobs !== null || app?.slug !== "github-actions") return check;
    const data = await this.read(`repos/${pull.repo}/actions/jobs/${id}`, job, signal);
    const binding = `https://api.github.com/repos/${pull.repo}/check-runs/${id}`;
    if (
      data?.id === id &&
      data.check_run_url.toLowerCase() === binding.toLowerCase() &&
      data.conclusion === conclusion
    ) {
      return {
        ...check,
        failedJobs: [
          {
            name: data.name,
            failedSteps:
              data.steps
                ?.filter((step) => FAILED.has(step.conclusion ?? ""))
                .map((step) => step.name) ?? null,
          },
        ],
      };
    }
    return check;
  }

  private async pages<T extends z.ZodType<{ id: number }>>(
    path: string,
    key: string,
    item: T,
    signal: AbortSignal,
    { belongs, head }: { belongs?: (entry: z.output<T>) => boolean; head?: string },
  ): Promise<{ items: z.output<T>[]; complete: boolean }> {
    const schema = z.looseObject({
      total_count: z.int().nonnegative(),
      ...(head ? { sha: z.literal(head) } : {}),
    });
    const rowsSchema = z.array(item).max(PAGE_SIZE);
    const items = new Map<number, z.output<T>>();
    let total: number | undefined;
    for (let page = 1; page <= PAGE_LIMIT; page++) {
      const separator = path.includes("?") ? "&" : "?";
      const data = await this.read(
        `${path}${separator}per_page=${PAGE_SIZE}&page=${page}`,
        schema,
        signal,
      );
      if (!data || (total !== undefined && data.total_count !== total)) break;
      total = data.total_count;
      const parsed = rowsSchema.safeParse(data[key]);
      if (!parsed.success) break;
      const rows = parsed.data;
      for (const row of rows) {
        if (items.has(row.id) || (belongs && !belongs(row)))
          return { items: [...items.values()], complete: false };
        items.set(row.id, row);
      }
      if (items.size === total) return { items: [...items.values()], complete: true };
      if (rows.length < PAGE_SIZE || items.size > total) break;
    }
    return { items: [...items.values()], complete: false };
  }

  private async read<T extends z.ZodType>(path: string, schema: T, signal: AbortSignal) {
    signal.throwIfAborted();
    const response = await this.exec.runJSON(
      "gh",
      ["api", "--hostname", "github.com", "--method", "GET", path],
      {
        cwd: this.cwd,
        signal,
        timeoutMs: 15_000,
      },
    );
    signal.throwIfAborted();
    const parsed = schema.safeParse(response.ok ? response.data : undefined);
    return parsed.success ? parsed.data : undefined;
  }
}
