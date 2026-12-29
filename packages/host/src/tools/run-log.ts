// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutPage } from "@spi-code/contracts";
import {
  type Exec,
  type Facts,
  Gh,
  type JobDetail,
  jobsKey,
  jobsReadWhole,
  latestChecks,
  readRunJobs,
} from "@spi-code/core";
import type { TurnRequest } from "@spi-code/threads";
import { z } from "zod";
import type { Scope } from "../scopes/registry.js";
import type { LatestSweep } from "../threads/context/sweep.js";
import { recordedRuns } from "../watch/recorded-runs.js";
import { cappedAnswer, type JobLog, LOG_EVIDENCE, readJobLog, readLogs } from "./job-log.js";
import { cleanLogText, type LogRedactor } from "./log-credentials.js";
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
    const past = [
      ...(history?.runs ?? []),
      ...(history?.workflows ?? []).flatMap(({ result }) => result ?? []),
    ].filter((run) => run.id === id);
    for (const run of past) if (failed(run)) held.push({ attempt: run.attempt, jobs: [] });
    // A run can end without failing although one of its checks failed.
    const passed = Math.max(
      0,
      ...[...runs.filter((hit) => same(hit.repo)).map(({ run }) => run), ...past]
        .filter((run) => run.status === "completed" && !failed(run))
        .map(({ attempt }) => attempt),
    );
    const repository = own(facts.github.data?.repos);
    for (const { checks } of repository?.prs ?? []) {
      const own = latestChecks(checks).filter(({ runId }) => runId === id);
      for (const { id: checkId, name } of failedJobs(
        own.map((check) => ({
          id: check.id,
          name: check.name,
          status: check.status.toLowerCase(),
          conclusion: check.conclusion?.toLowerCase(),
        })),
      )) {
        const attempt = facts.details.data?.[`${repository?.repo}#${checkId}`]?.attempt;
        if (!passed || (attempt ?? 0) > passed) held.push({ attempt, jobs: [name] });
      }
    }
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

/** The failed run the Rollout page names, which its own read can hold before the sweep's lists do. */
function pageFailure(
  page: RolloutPage | undefined,
  repos: readonly string[],
  id: number,
): HeldFailure | undefined {
  const bar = page?.bars.find(
    ({ repo, run }) =>
      run?.id === id && repos.some((own) => own.toLowerCase() === repo.toLowerCase()),
  );
  const run = bar?.press?.on?.run;
  return bar && { repo: bar.repo, jobs: [], ...(run?.id === id ? { attempt: run.attempt } : {}) };
}

const liveRun = z.object({
  id: z.int().positive(),
  attempt: z.int().positive(),
  status: z.string(),
  conclusion: z.string().nullish(),
});

const stamp = z.string().nullish();
const jobPage = z
  .object({
    total: z.int().nonnegative(),
    jobs: z.array(
      z.object({
        id: z.int().positive(),
        name: z.string(),
        status: z.string(),
        conclusion: z.string().nullable(),
        started_at: stamp,
        completed_at: stamp,
        html_url: z.string().nullish(),
        run_attempt: z.int().positive().nullish(),
        steps: z.array(
          z.object({
            number: z.int(),
            name: z.string(),
            status: z.string(),
            conclusion: z.string().nullable(),
            started_at: stamp,
            completed_at: stamp,
          }),
        ),
      }),
    ),
  })
  .refine(({ total, jobs }) => total >= jobs.length);

/** Fails a malformed job page as a read, so the listing reports it instead of throwing. */
class JobGh extends Gh {
  override async rest<T>(path: string, jq?: string): Promise<T> {
    const reply = await super.rest<T>(path, jq);
    if (path.includes("/jobs?")) jobPage.parse(reply);
    return reply;
  }
}

const refusal = (error: string) =>
  /\bHTTP 410\b/u.test(error)
    ? "GitHub no longer has this job's log. It has expired."
    : /\bHTTP 404\b/u.test(error)
      ? "GitHub has no log for this job. It is not uploaded yet, or it was deleted."
      : "GitHub did not return the failed-job log.";

export interface RunLogHost {
  readonly latest: LatestSweep;
  readonly page?: () => RolloutPage | undefined;
  readonly exec: Exec;
  /** Log text and names, through the journal and model profiles. */
  readonly text: LogRedactor;
  redact(value: unknown): unknown;
}

async function readRunLog(
  { latest, page, exec, text }: RunLogHost,
  repos: readonly string[],
  id: number,
  signal: AbortSignal,
) {
  const sweep = latest();
  const evidence = sweep?.actionEvidence;
  const refused = (reason: string) => ({ run: id, read: "not read", reason });
  if (!sweep || !evidence) return refused("No sweep has been saved.");
  const { facts, context } = evidence;
  const held = heldFailure(facts, context.stackRepo, repos, id) ?? pageFailure(page?.(), repos, id);
  if (!held)
    return {
      ...refused(
        "The saved sweep holds no failed run with this id in this thread's scope. Only a run it holds as failed there can be read.",
      ),
      sweptAt: sweep.view.sweptAt,
    };
  const { repo } = held;
  const gh = new JobGh({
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
  const name = (value: string) =>
    cleanLogText(value, text)
      .slice(0, 120)
      .replace(/\p{Cs}$/u, "");
  const list = (values: readonly string[]) =>
    `${values.slice(0, JOB_LIMIT).map(name).join(", ")}${values.length > JOB_LIMIT ? ` and ${values.length - JOB_LIMIT} more` : ""}`;
  const running = run.status !== "completed";
  const differs =
    held.attempt === undefined
      ? ["The saved sweep does not say which attempt it holds as failed."]
      : held.attempt === attempt
        ? []
        : [
            `The saved sweep holds attempt ${held.attempt} as failed. This read attempt ${attempt}.`,
          ];
  const head = (sweepSays: readonly string[] = differs) => ({
    evidence: LOG_EVIDENCE,
    run: id,
    repo,
    attempt,
    result: name(running ? run.status : (run.conclusion ?? "completed")),
    sweptAt: sweep.view.sweptAt,
    ...(sweepSays.length ? { sweep: sweepSays } : {}),
  });
  const unread = (reason: string) => ({ ...head(), read: "not read", reason });
  if (!running && !failed(run))
    return unread(
      run.conclusion
        ? `Attempt ${attempt} did not fail. It ended as ${name(run.conclusion)}, so no log was read.`
        : `GitHub gives no result for attempt ${attempt}. No log was read.`,
    );
  const listing = await readRunJobs(gh, {}, repo, { id, attempt }, context, undefined, true);
  if (!listing.data)
    return unread(`GitHub did not return the jobs of attempt ${attempt}. No log was read.`);
  const whole = jobsReadWhole(listing.reads, repo, { id, attempt });
  const own = listing.data.filter((job) => (job.attempt ?? attempt) === attempt);
  const elsewhere = failedJobs(listing.data.filter((job) => !own.includes(job)));
  const jobs = failedJobs(own);
  const cut = `GitHub did not list every job of attempt ${attempt}`;
  if (!jobs.length)
    return unread(
      elsewhere.length
        ? `GitHub lists the failed jobs of attempt ${attempt} under another attempt. No log was read.`
        : !whole
          ? `${cut}, and none it listed failed.`
          : running
            ? `Attempt ${attempt} is still running and no job in it has failed, so there is no failed log yet.`
            : `No job in attempt ${attempt} failed, so there is no failed log.`,
    );
  if ((!whole || elsewhere.length) && jobs.every((job) => job.name === SUMMARY_JOB))
    return unread(
      `${whole ? `GitHub lists other failed jobs of attempt ${attempt} under another attempt` : cut}. Only ${SUMMARY_JOB} is known to have failed in it, which repeats other jobs' results. No log was read.`,
    );
  const found = [...new Set(jobs.map((job) => job.name))];
  const sameJobs =
    !held.jobs.length ||
    (found.length === held.jobs.length && found.every((job) => held.jobs.includes(job)));
  const chosen = jobs.slice(0, JOB_LIMIT);
  const answer = {
    ...head([
      ...differs,
      ...(sameJobs
        ? []
        : [`The saved sweep names ${list(held.jobs)} as failed. This read found ${list(found)}.`]),
    ]),
    ...(running
      ? { running: `Attempt ${attempt} is still running. These jobs in it have already failed.` }
      : {}),
    ...(whole ? {} : { partial: `${cut}. Others can have failed too.` }),
    ...(elsewhere.length
      ? {
          otherAttempt: `GitHub lists ${list(elsewhere.map((job) => job.name))} as failed under another attempt. Those logs were not read.`,
        }
      : {}),
    ...(jobs.length > chosen.length ? { failedJobsNotRead: jobs.length - chosen.length } : {}),
    logs: chosen.map((job) => ({ jobId: job.id, job: name(job.name), log: null as JobLog })),
  };
  const read = await readLogs(answer, signal, async (i, budget) => {
    const job = chosen[i];
    return job
      ? readJobLog(exec, repo, job, signal, text, budget, { refusal, ownStep: true })
      : null;
  });
  return read === "over budget" ? refused(OVER_BUDGET) : answer;
}

const metadata = { name: READ_RUN_LOG, tier: "Read", milestone: "M3" } as const;
const OVER_BUDGET = "The failed jobs' names exceed the log budget.";
const ENDED = "This turn has ended. No log was read.";

/** A service's thread reads its own runs; every other thread reads the whole fleet's. */
export function runLogOffers(
  scope: Scope | undefined,
  fleet: () => readonly Scope[],
  host: RunLogHost,
): TurnToolOffer[] {
  if (!scope) return [];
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
            const unread = (reason: string) => ({ run, read: "not read", reason });
            const answer = await readRunLog(host, repos(), run, signal);
            return (
              cappedAnswer(signal.aborted ? unread(ENDED) : answer, host.redact) ??
              JSON.stringify(unread(OVER_BUDGET))
            );
          },
          description,
        ),
    },
  ];
}
