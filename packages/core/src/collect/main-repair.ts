// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import type { CoreContext } from "../context.js";
import type { ReadCompleteness, ReadRecord } from "../evidence/index.js";
import type { Facts, ForkRuns, MainRepair } from "../facts.js";
import type { Gh } from "../forge.js";
import { classifyPr } from "../model/attribution.js";
import { mergeRun, pastCovers, pastHistory, repairCandidate } from "../model/settled.js";
import { latestTemplateMerge } from "../model/verified.js";
import { errorText } from "../util.js";
import { mainRunsPath, readMainRuns } from "./runs.js";

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const commit = z.object({ sha });
const comparison = z.object({
  status: z.string(), ahead_by: z.int().nonnegative(), behind_by: z.int().nonnegative(),
  base_commit: commit, merge_base_commit: commit,
});
const markerContent = z.object({
  encoding: z.literal("base64"),
  content: z.string().transform((text) => text.replace(/\s+/g, "")).pipe(z.base64()),
});
const jobsPage = z.object({
  total_count: z.int().nonnegative(),
  jobs: z.array(z.object({
    id: z.int().positive(), name: z.string(), run_id: z.int().positive(), run_attempt: z.int().positive(),
    head_sha: sha, status: z.string(), conclusion: z.string().nullable(),
  })),
});
const COMPARE_JQ = "{status, ahead_by, behind_by, base_commit: {sha: .base_commit.sha}, merge_base_commit: {sha: .merge_base_commit.sha}}";
const JOBS_JQ = "{total_count, jobs: [.jobs[] | {id, name, run_id, run_attempt, head_sha, status, conclusion}]}";
const object = (path: string) => `main-repair:${path}`;
const headPath = (repo: string) => `repos/${repo}/commits/main?per_page=1`;
const fresh = (read: ReadRecord) => read.failure === undefined && read.retainedFrom === undefined;

export function mainRepairRead(reads: readonly ReadRecord[] | undefined, repo: string, since?: string): boolean {
  const fork = reads?.find((read) => read.source === repo && read.object === "fork-runs");
  const proof = reads?.filter((read) => read.source === "github" && read.object.startsWith(`main-repair:repos/${repo}/`));
  return !!fork && fresh(fork) &&
    !!proof?.some((read) => read.object === object(mainRunsPath(repo))) &&
    proof.some((read) => read.object === object(headPath(repo))) &&
    proof.every((read) => fresh(read) && read.completeness.kind === "complete" &&
      (since === undefined || Date.parse(read.observedAt) >= Date.parse(since)));
}

/** Uncached and bounded: only a fork with an observed red merge and a possible repair gets these reads. */
export async function readMainRepair(
  gh: Gh, ctx: CoreContext, repo: string, runs: ForkRuns, runRead: ReadRecord,
  github: Facts["github"], githubReads: readonly ReadRecord[] | undefined,
): Promise<{ proof?: MainRepair; reads: ReadRecord[] }> {
  const reads: ReadRecord[] = [];
  const fact = github.data?.repos[repo];
  if (!fact || github.error !== undefined || !fresh(runRead)) return { reads };
  const past = pastHistory(github.data, githubReads, repo, fact.pastPrs);
  const pr = latestTemplateMerge(past.rows);
  if (!pr?.mergedAt || !pr.mergeSha || pr.base !== "main" ||
      !pastCovers(past.rows, Date.parse(pr.mergedAt), past.read)) return { reads };
  if (past.rows?.some((other) => other.number !== pr.number && other.mergedAt &&
      Date.parse(other.mergedAt) === Date.parse(pr.mergedAt ?? "") && classifyPr(other) === "template"))
    return { reads };

  const merge = { number: pr.number, at: pr.mergedAt, sha: pr.mergeSha, url: pr.url };
  const red = mergeRun(merge.sha, runs);
  const candidate = red && repairCandidate(runs, merge, red);
  const head = fact.head?.sha;
  const marker = fact.marker;
  if (!red || !candidate || !head || !marker || ![merge.sha, candidate.sha, head, marker].every((value) =>
    sha.safeParse(value).success)) return { reads };

  async function observe<T>(path: string, read: () => Promise<{ value: T; completeness?: ReadCompleteness }>) {
    const record = {
      source: "github", object: object(path), observedAt: ctx.clock.now().toISOString(),
      completeness: { kind: "complete" as const },
    };
    try {
      const { value, completeness = record.completeness } = await read();
      reads.push({ ...record, completeness });
      return completeness.kind === "complete" ? value : undefined;
    } catch (error) {
      reads.push({ ...record, failure: errorText(error) });
      return undefined;
    }
  }
  function get<T>(path: string, schema: z.ZodType<T>, jq: string) {
    return observe(path, async () => ({ value: schema.parse(await gh.rest(path, jq)) }));
  }
  async function descends(base: string, tip: string) {
    const cmp = await get(`repos/${repo}/compare/${base}...${tip}?per_page=1`, comparison, COMPARE_JQ);
    return cmp?.status === "ahead" && cmp.behind_by === 0 && cmp.ahead_by > 0 &&
      cmp.base_commit.sha === base && cmp.merge_base_commit.sha === base;
  }
  if (!await descends(merge.sha, candidate.sha) || (head !== candidate.sha && !await descends(candidate.sha, head)))
    return { reads };

  for (const ref of new Set([merge.sha, candidate.sha, head])) {
    const content = await get(`repos/${repo}/contents/.github/.template-sync-commit?ref=${ref}`,
      markerContent, "{encoding, content}");
    if (!content || Buffer.from(content.content, "base64").toString("utf8").trim() !== marker)
      return { reads };
  }
  const jobsPath = `repos/${repo}/actions/runs/${candidate.id}/attempts/${candidate.attempt}/jobs?per_page=100`;
  const borrowed = await observe(jobsPath, async () => {
    const page = jobsPage.parse(await gh.rest(jobsPath, JOBS_JQ));
    const count = new Set(page.jobs.map((job) => job.id)).size;
    if (page.jobs.length > 100 || count !== page.jobs.length ||
        page.jobs.some((job) => job.run_id !== candidate.id || job.run_attempt !== candidate.attempt || job.head_sha !== candidate.sha)) {
      throw new Error("Jobs do not identify a single list for the repair attempt");
    }
    if (count < page.total_count) return {
      value: false, completeness: { kind: "cut", read: count, total: page.total_count, reason: "Repair jobs page limit" },
    };
    if (count > page.total_count) throw new Error("Repair jobs exceeded their reported total");
    const deploy = page.jobs.filter((job) => job.name === "Deploy and Test");
    return { value: deploy.length === 1 && deploy[0]?.status === "completed" && deploy[0].conclusion === "success" };
  });
  if (!borrowed) return { reads };

  const confirmed = await observe(mainRunsPath(repo), async () => {
    const current = await readMainRuns(gh, repo);
    const latest = { ...runs, main: current.data, history: {
      sync: { complete: false }, template: { complete: false }, main: current.history,
    } };
    const currentRed = mergeRun(merge.sha, latest);
    const currentCandidate = currentRed && repairCandidate(latest, merge, currentRed);
    return {
      value: currentRed?.id === red.id && currentRed.attempt === red.attempt && currentRed.updatedAt === red.updatedAt &&
        currentCandidate?.id === candidate.id && currentCandidate.attempt === candidate.attempt &&
        currentCandidate.sha === candidate.sha && currentCandidate.updatedAt === candidate.updatedAt,
      completeness: current.completeness,
    };
  });
  if (!confirmed) return { reads };
  const current = await get(headPath(repo), commit, "{sha}");
  if (current?.sha !== head) return { reads };
  return { proof: { head, marker, mergeSha: merge.sha, mergeRun: red.id, mergeAttempt: red.attempt,
    run: candidate.id, attempt: candidate.attempt, sha: candidate.sha }, reads };
}
