// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { SYNC_TEMPLATE_WORKFLOW } from "../config.js";
import type { Exec } from "../exec/index.js";

const PAGE_SIZE = 100;
const SEARCH_CAP = 1000;
const REPO = /^[\w.-]+\/[\w.-]+$/u;
const RUN_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/([1-9]\d*)\/?$/iu;
const positiveId = z.int().positive();
const account = z.object({ id: positiveId });
const run = z.object({
  id: positiveId,
  repository: z.object({ full_name: z.string().regex(REPO) }),
  path: z.string().min(1),
  event: z.string().min(1),
  actor: account,
  created_at: z.iso.datetime({ offset: true }),
  run_attempt: positiveId,
  status: z.string().min(1),
  conclusion: z.string().min(1).nullable(),
  html_url: z.string(),
});
const pageShape = z.object({ total_count: z.int().nonnegative(), workflow_runs: z.array(run) });

export function templateDispatchRunId(repo: string, url: string): number | undefined {
  const match = RUN_URL.exec(url);
  if (match?.[1]?.toLowerCase() !== repo.toLowerCase()) return;
  const id = Number(match[2]);
  if (Number.isSafeInteger(id)) return id;
}

function toDispatchRun(raw: z.infer<typeof run>) {
  return {
    id: raw.id,
    repo: raw.repository.full_name,
    workflow: raw.path,
    event: raw.event,
    accountId: String(raw.actor.id),
    createdAt: raw.created_at,
    attempt: raw.run_attempt,
    status: raw.status,
    conclusion: raw.conclusion,
    url: raw.html_url,
  };
}

export type TemplateDispatchRun = ReturnType<typeof toDispatchRun>;

export function matchesTemplateDispatch(
  run: TemplateDispatchRun,
  repo: string,
  accountId: string,
): boolean {
  return (
    run.repo.toLowerCase() === repo.toLowerCase() &&
    run.workflow === `.github/workflows/${SYNC_TEMPLATE_WORKFLOW}` &&
    run.event === "workflow_dispatch" &&
    run.accountId === accountId &&
    templateDispatchRunId(repo, run.url) === run.id
  );
}

async function read(exec: Exec, endpoint: string): Promise<unknown> {
  const reply = await exec.runJSON("gh", ["api", "--hostname", "github.com", endpoint], {
    timeoutMs: 15_000,
  });
  if (reply.ok) return reply.data;
  const signedOut = /to get started with github cli|not logged (?:in|into)|not signed in/i;
  throw new Error(signedOut.test(reply.error) ? "signed out of GitHub" : reply.error);
}

export async function readDispatchAccount(exec: Exec): Promise<string> {
  const parsed = account.safeParse(await read(exec, "user"));
  if (!parsed.success) throw new Error("invalid GitHub account");
  return String(parsed.data.id);
}

function actions(repo: string): string {
  if (!REPO.test(repo) || repo.split("/").some((part) => part === "." || part === ".."))
    throw new Error("invalid GitHub repository");
  return `repos/${repo}/actions`;
}

export async function readTemplateDispatchRun(
  exec: Exec,
  repo: string,
  id: number,
): Promise<TemplateDispatchRun> {
  const parsed = run.safeParse(await read(exec, `${actions(repo)}/runs/${positiveId.parse(id)}`));
  if (!parsed.success) throw new Error("invalid workflow run");
  return toDispatchRun(parsed.data);
}

export async function listTemplateDispatchRuns(
  exec: Exec,
  repo: string,
  intentAt: number,
): Promise<TemplateDispatchRun[]> {
  const base = `${actions(repo)}/workflows/${SYNC_TEMPLATE_WORKFLOW}/runs`;
  const query = new URLSearchParams({
    event: "workflow_dispatch",
    created: `>=${new Date(intentAt).toISOString().replace(/\.\d{3}Z$/u, "Z")}`,
    per_page: String(PAGE_SIZE),
  });
  const runs = new Map<number, TemplateDispatchRun>();
  let total: number | undefined;
  for (let page = 1; ; page++) {
    query.set("page", String(page));
    const parsed = pageShape.safeParse(await read(exec, `${base}?${query}`));
    if (!parsed.success) throw new Error("invalid workflow run listing");
    const { total_count, workflow_runs } = parsed.data;
    if (total_count >= SEARCH_CAP) throw new Error("workflow run listing capped");
    total ??= total_count;
    const expected = Math.min(PAGE_SIZE, total - runs.size);
    if (total_count !== total || workflow_runs.length !== expected)
      throw new Error("incomplete workflow run listing");
    for (const raw of workflow_runs) {
      if (runs.has(raw.id)) throw new Error("workflow run listing changed during the read");
      runs.set(raw.id, toDispatchRun(raw));
    }
    if (runs.size === total) return [...runs.values()];
  }
}
