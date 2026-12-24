// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type Exec,
  type Facts,
  failedChecks,
  Gh,
  type JobDetail,
  jobsKey,
  jobsReadWhole,
  readRunJobs,
} from "@spi-code/core";
import type { TurnRequest } from "@spi-code/threads";
import { z } from "zod";
import type { Scope } from "../scopes/registry.js";
import type { LatestSweep } from "../threads/context/sweep.js";
import { recordedRuns } from "../watch/recorded-runs.js";
import { cleanLogText, type JobLog, LOG_EVIDENCE, readJobLog, readLogs } from "./job-log.js";
import { buildGatedTool } from "./registry.js";
import type { TurnToolOffer } from "./spi-reads.js";
import { READ_RUN_LOG } from "./tool-names.js";

const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
const SUMMARY_JOB = "Validation Summary";
const JOB_LIMIT = 5;

type Ended = { readonly status: string; readonly conclusion?: string | null | undefined };
const failed = ({ status, conclusion }: Ended) =>
  status === "completed" && FAILED.has(conclusion ?? "");

/** Validation Summary repeats the other jobs' result, so it counts only when it failed alone. */
function failedJobs<T extends { readonly name: string }>(jobs: readonly (T & Ended)[]) {
  const all = jobs.filter(failed);
  const own = all.filter(({ name }) => name !== SUMMARY_JOB);
  return own.length ? own : all;
}

export interface HeldFailure {
  readonly repo: string;
  /** The newest attempt the sweep holds as failed; a check on a pull request can lack one. */
  readonly attempt?: number;
  readonly jobs: readonly string[];
}

/** A run the saved sweep holds as failed in one of these repositories, wherever it read it. */
export function heldFailure(
  facts: Facts,
  stackRepo: string,
  repos: readonly string[],
  id: number,
): HeldFailure | undefined {
  const runs = recordedRuns(facts, stackRepo).filter(({ run }) => run.id === id);
  for (const repo of repos) {
    const same = (name: string) => name.toLowerCase() === repo.toLowerCase();
    const own = <T>(record: Readonly<Record<string, T>> | undefined) =>
      Object.entries(record ?? {}).find(([name]) => same(name))?.[1];
    const lanes = own(facts.runs.data);
    const held: { attempt?: number | undefined; jobs: readonly string[] }[] = [];
    const names = (jobs: readonly JobDetail[] | undefined) =>
      failedJobs(jobs ?? []).map(({ name }) => name);
    for (const { run } of runs.filter((hit) => same(hit.repo))) {
      const { attempt } = run;
      if (failed(run)) {
        const key = jobsKey(run);
        const jobs =
          lanes?.syncRunJobs?.[key] ??
          lanes?.mainRunJobs?.[id] ??
          lanes?.cascadeRunJobs?.[id] ??
          ("jobs" in run ? (run.jobs as JobDetail[] | undefined) : undefined);
        held.push({ attempt, jobs: names(jobs) });
      } else if (run.status !== "completed") {
        const before = names(lanes?.mainRunJobs?.[jobsKey({ id, attempt: attempt - 1 })]);
        if (before.length) held.push({ attempt: attempt - 1, jobs: before });
      }
    }
    const history = own(facts.serviceRuns)?.history;
    for (const { run, job } of history?.failures ?? [])
      if (run.id === id && failed(run)) held.push({ attempt: run.attempt, jobs: job ? [job] : [] });
    for (const run of [
      ...(history?.runs ?? []),
      ...(history?.workflows ?? []).flatMap(({ result }) => result ?? []),
    ])
      if (run.id === id && failed(run)) held.push({ attempt: run.attempt, jobs: [] });
    const repository = own(facts.github.data?.repos);
    for (const check of (repository?.prs ?? []).flatMap(failedChecks))
      if (check.runId === id && FAILED.has(check.conclusion?.toLowerCase() ?? ""))
        held.push({
          attempt: facts.details.data?.[`${repository?.repo}#${check.id}`]?.attempt,
          jobs: [check.name],
        });
    if (!held.length) continue;
    const attempts = held.flatMap(({ attempt }) => attempt ?? []);
    const newest = attempts.length ? Math.max(...attempts) : undefined;
    return {
      repo,
      ...(newest === undefined ? {} : { attempt: newest }),
      jobs: [
        ...new Set(
          held
            .filter(({ attempt }) => attempt === undefined || attempt === newest)
            .flatMap(({ jobs }) => jobs),
        ),
      ],
    };
  }
  return undefined;
}

const liveRun = z.object({
  id: z.int().positive(),
  attempt: z.int().positive(),
  status: z.string(),
  conclusion: z.string().nullish(),
});

const refusal = (error: string) =>
  /\bHTTP 410\b/u.test(error)
    ? "GitHub no longer has this job's log. It has expired."
    : /\bHTTP 404\b/u.test(error)
      ? "GitHub has no log for this job. It is not uploaded yet, or it was deleted."
      : "GitHub did not return the failed-job log.";

export interface RunLogHost {
  readonly latest: LatestSweep;
  readonly exec: Exec;
  /** Log text and names, through the journal and model profiles. */
  text(value: string): string;
  redact(value: unknown): unknown;
}

async function readRunLog(
  { latest, exec, text }: RunLogHost,
  repos: readonly string[],
  id: number,
  signal: AbortSignal,
) {
  const sweep = latest();
  const evidence = sweep?.actionEvidence;
  const refused = (reason: string) => ({ run: id, read: "not read", reason });
  if (!sweep || !evidence) return refused("No sweep has been saved.");
  const { facts, context } = evidence;
  const held = heldFailure(facts, context.stackRepo, repos, id);
  if (!held)
    return {
      ...refused(
        "The saved sweep holds no failed run with this id in this thread's scope. Only a run it holds as failed there can be read.",
      ),
      sweptAt: sweep.view.sweptAt,
    };
  const { repo } = held;
  const gh = new Gh({
    runJSON: (cmd, args, opts) => exec.runJSON(cmd, args, { ...opts, signal }),
    runText: (cmd, args, opts) => exec.runText(cmd, args, { ...opts, signal }),
  });
  const parsed = liveRun.safeParse(
    await gh
      .rest(`repos/${repo}/actions/runs/${id}`, "{id, attempt: .run_attempt, status, conclusion}")
      .catch(() => undefined),
  );
  if (!parsed.success || parsed.data.id !== id)
    return { ...refused("GitHub did not return this run. Its log was not read."), repo };
  const run = parsed.data;
  const { attempt } = run;
  const listing = await readRunJobs(gh, {}, repo, { id, attempt }, context, undefined, true);
  const jobs = failedJobs(listing.data ?? []);
  const name = (value: string) =>
    cleanLogText(value, text)
      .slice(0, 120)
      .replace(/\p{Cs}$/u, "");
  const list = (values: readonly string[]) =>
    `${values.slice(0, JOB_LIMIT).map(name).join(", ")}${values.length > JOB_LIMIT ? ` and ${values.length - JOB_LIMIT} more` : ""}`;
  const found = [...new Set(jobs.map((job) => job.name))];
  const differs = [
    ...(held.attempt === undefined
      ? ["The saved sweep does not say which attempt it holds as failed."]
      : held.attempt === attempt
        ? []
        : [
            `The saved sweep holds attempt ${held.attempt} as failed. This read attempt ${attempt}.`,
          ]),
    ...(found.length &&
    held.jobs.length &&
    (found.length !== held.jobs.length || found.some((job) => !held.jobs.includes(job)))
      ? [`The saved sweep names ${list(held.jobs)} as failed. This read found ${list(found)}.`]
      : []),
  ];
  const head = {
    evidence: LOG_EVIDENCE,
    run: id,
    repo,
    attempt,
    result: name(run.status === "completed" ? (run.conclusion ?? "completed") : run.status),
    sweptAt: sweep.view.sweptAt,
    ...(differs.length ? { sweep: differs } : {}),
  };
  if (!jobs.length)
    return {
      ...head,
      read: "not read",
      reason: !listing.data
        ? `GitHub did not return the jobs of attempt ${attempt}. No log was read.`
        : run.status !== "completed"
          ? `Attempt ${attempt} is still running and no job in it has failed, so there is no failed log yet.`
          : jobsReadWhole(listing.reads, repo, { id, attempt })
            ? `No job in attempt ${attempt} failed, so there is no failed log.`
            : `GitHub did not list every job of attempt ${attempt}, and none it listed failed.`,
    };
  const chosen = jobs.slice(0, JOB_LIMIT);
  const answer = {
    ...head,
    ...(run.status === "completed"
      ? {}
      : { running: `Attempt ${attempt} is still running. These jobs in it have already failed.` }),
    ...(jobs.length > chosen.length ? { failedJobsNotRead: jobs.length - chosen.length } : {}),
    logs: chosen.map((job) => ({ jobId: job.id, job: name(job.name), log: null as JobLog })),
  };
  const read = await readLogs(answer, signal, async (i, budget) => {
    const job = chosen[i];
    return job ? readJobLog(exec, repo, job, signal, text, budget, refusal) : null;
  });
  return read === "over budget" ? refused("The failed jobs' names exceed the log budget.") : answer;
}

const metadata = { name: READ_RUN_LOG, tier: "Read", milestone: "M3" } as const;
const ENDED = "This turn has ended. No log was read.";

/** Offered in service and All services threads; a rollout's thread has its own reader. */
export function runLogOffers(
  scope: Scope | undefined,
  fleet: () => readonly Scope[],
  host: RunLogHost,
): TurnToolOffer[] {
  if (scope?.kind !== "service" && scope?.kind !== "program") return [];
  const description =
    "The failed step's log of one run the saved sweep holds as failed, by its number in a run: id or an /actions/runs/ link. Names the attempt and job read, and says when they differ from the sweep's.";
  const repos = () =>
    scope.kind === "service"
      ? [scope.origin.repo]
      : fleet().flatMap((entry) =>
          entry.kind === "program" || !entry.canStart ? [] : [entry.origin.repo],
        );
  return [
    {
      description: { name: READ_RUN_LOG, tier: "Read", description },
      bind: ({ signal }: TurnRequest) =>
        buildGatedTool(
          metadata,
          z.strictObject({ run: z.int().positive() }),
          () => (signal.aborted ? { allowed: false, reason: ENDED } : { allowed: true }),
          async ({ run }) => {
            const answer = await readRunLog(host, repos(), run, signal);
            return JSON.stringify(
              host.redact(signal.aborted ? { run, read: "not read", reason: ENDED } : answer),
            );
          },
          description,
        ),
    },
  ];
}
