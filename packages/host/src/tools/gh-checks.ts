// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CheckGroup, CheckRead, CheckRow, RequestChecks } from "@spi-code/contracts";
import type { Exec } from "@spi-code/core";
import { z } from "zod";
import { liveText } from "../exec/live-redactor.js";

export interface Pull {
  repo: string;
  number: number;
}

const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const name = z.string().min(1);
const pullSchema = z.object({
  head: z.object({ sha }),
  state: z.enum(["open", "closed"]).optional().catch(undefined),
  draft: z.boolean().optional().catch(undefined),
  merged: z.boolean().optional().catch(undefined),
  base: z.object({ ref: name }).optional().catch(undefined),
});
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
const workflow = run
  .pick({ id: true, head_sha: true, status: true })
  .extend({ name: z.string().nullish() });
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
  read: CheckRead;
  withFailedJobs(signal: AbortSignal): Promise<Checks>;
}

const PAGE_SIZE = 100;
const PAGE_LIMIT = 10;
const FAILED = new Set(["failure", "error", "timed_out", "startup_failure"]);

type Read<T> = { data: T } | { data?: undefined; reason: string };
type RequestFacts = Pick<NonNullable<RequestChecks["request"]>, "state" | "base">;

export function groupOf(completed: boolean, conclusion: string | null | undefined): CheckGroup {
  if (!completed) return "running";
  if (conclusion === "success" || conclusion === "neutral") return "passed";
  return conclusion === "skipped" ? "skipped" : "failed";
}

/** What a read proves of a head whose checks have all ended; undefined while it proves nothing. */
export function verdictOf(
  read: CheckRead,
  head: string,
): "passed" | "failed" | "no_checks" | undefined {
  if (read.state !== "read" || !read.settled || read.head !== head) return undefined;
  if (!read.rows.length) return "no_checks";
  if (read.rows.some(({ group }) => group === "failed")) return "failed";
  return read.rows.some(({ group }) => group === "running") ? undefined : "passed";
}

const notRead = (reason: string, head?: string): CheckRead => ({
  state: "not_read",
  at: Date.now(),
  ...(head ? { head } : {}),
  reason,
});

/** The first line of what gh said, for the operator to read. */
function said(error: string): string {
  const line = liveText(error).trim().split("\n")[0]?.trim() ?? "";
  return line ? `GitHub said: ${line.slice(0, 200)}` : "GitHub did not answer.";
}

function factsOf({ state, draft, merged, base }: z.output<typeof pullSchema>): RequestFacts {
  const now =
    state === "open"
      ? draft
        ? "draft"
        : "open"
      : merged
        ? "merged"
        : state === "closed" && merged === false
          ? "closed"
          : undefined;
  return { ...(now ? { state: now } : {}), ...(base ? { base: base.ref } : {}) };
}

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

  async head(pull: Pull, signal: AbortSignal): Promise<string | undefined> {
    return (await this.pull(pull, signal)).data?.head.sha;
  }

  /** The request as GitHub has it now, with the checks on its head. A push during the read starts it over once. */
  async request(pull: Pull, signal: AbortSignal): Promise<RequestFacts & { read: CheckRead }> {
    let facts: RequestFacts = {};
    let seen: string | undefined;
    const look = async () => {
      const at = await this.pull(pull, signal);
      if (at.data) {
        facts = factsOf(at.data);
        seen = at.data.head.sha;
      }
      return at;
    };
    try {
      let at = await look();
      for (let again = false; ; again = true) {
        if (!at.data) return { ...facts, read: notRead(at.reason, seen) };
        const head = at.data.head.sha;
        const { read } = await this.snapshot(pull, head, signal);
        at = await look();
        if (at.data?.head.sha === head) return { ...facts, read };
        if (at.data && again)
          return { ...facts, read: notRead("The head moved while its checks were read.", seen) };
      }
    } catch {
      return { ...facts, read: notRead("The read did not finish.", seen) };
    }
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
    const names = new Map(workflows.items.map(({ id, name }) => [String(id), name]));
    const rows: CheckRow[] = [
      ...checkRuns.map(({ check: { name, state, conclusion, link }, entry }) => {
        const run = entry.details_url?.match(/\/actions\/runs\/(\d+)\//u)?.[1];
        const workflow = entry.app?.slug === "github-actions" && run && names.get(run);
        return {
          name,
          group: groupOf(state === "completed", conclusion),
          link,
          ...(workflow ? { workflow } : {}),
        };
      }),
      ...statuses.items.map(({ context, state, target_url }) => ({
        name: context,
        group: groupOf(state !== "pending", state),
        link: httpsLink(target_url),
      })),
    ];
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
    const cut = [runs, statuses, workflows].find(({ complete }) => !complete);
    const unread = cut
      ? (cut.reason ?? "GitHub's list of checks was cut short.")
      : runs.items.some(({ status, conclusion }) => status === "completed" && !conclusion)
        ? "A finished check has no conclusion."
        : undefined;
    const read: CheckRead = unread
      ? notRead(unread, head)
      : { state: "read", at: Date.now(), head, settled: !pending, rows };
    const result: Checks = {
      ...pull,
      head,
      checks,
      state:
        read.state === "not_read"
          ? "unknown"
          : pending
            ? "pending"
            : checks.length === 0
              ? "none"
              : "completed",
    };
    return {
      result,
      read,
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
    const { data } = await this.read(`repos/${pull.repo}/actions/jobs/${id}`, job, signal);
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

  private pull({ repo, number }: Pull, signal: AbortSignal) {
    return this.read(`repos/${repo}/pulls/${number}`, pullSchema, signal);
  }

  private async pages<T extends z.ZodType<{ id: number }>>(
    path: string,
    key: string,
    item: T,
    signal: AbortSignal,
    { belongs, head }: { belongs?: (entry: z.output<T>) => boolean; head?: string },
  ): Promise<{ items: z.output<T>[]; complete: boolean; reason?: string }> {
    const schema = z.looseObject({
      total_count: z.int().nonnegative(),
      ...(head ? { sha: z.literal(head) } : {}),
    });
    const rowsSchema = z.array(item).max(PAGE_SIZE);
    const items = new Map<number, z.output<T>>();
    let total: number | undefined;
    for (let page = 1; page <= PAGE_LIMIT; page++) {
      const separator = path.includes("?") ? "&" : "?";
      const response = await this.read(
        `${path}${separator}per_page=${PAGE_SIZE}&page=${page}`,
        schema,
        signal,
      );
      const { data } = response;
      if (!data) return { items: [...items.values()], complete: false, reason: response.reason };
      if (total !== undefined && data.total_count !== total) break;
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

  private async read<T extends z.ZodType>(
    path: string,
    schema: T,
    signal: AbortSignal,
  ): Promise<Read<z.output<T>>> {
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
    if (!response.ok) return { reason: said(response.error) };
    const parsed = schema.safeParse(response.data);
    return parsed.success
      ? { data: parsed.data }
      : { reason: "GitHub's answer was not one SPI Code knows." };
  }
}
