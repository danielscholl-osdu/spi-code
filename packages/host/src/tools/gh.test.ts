// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCounts, type JobEnded } from "@spi-code/contracts";
import { type ExecRunner, KNOWN_SERVICES, RecordingExec } from "@spi-code/core";
import type { TurnRequest } from "@spi-code/threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SpiJobs } from "../jobs/spi-jobs.js";
import { spiJobOffers } from "../jobs/tools.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { openStore } from "../store/open.js";
import { ghOffer } from "./gh.js";
import { GitHubChecks } from "./gh-checks.js";

interface Capture {
  repo: string;
  number: number;
  pull: { head: { sha: string }; state?: string; draft?: boolean; merged?: boolean };
  checks: {
    total_count: number;
    check_runs: {
      id: number;
      head_sha: string;
      name: string;
      status: string;
      conclusion: string | null;
      app?: object | null;
      details_url?: string | null;
      html_url?: string | null;
    }[];
  };
  statuses: { sha: string; total_count: number; statuses: readonly object[] };
  workflows: {
    total_count: number;
    workflow_runs: { id: number; head_sha: string; status: string; conclusion: string | null }[];
  };
  failed: Record<string, { steps: object[] | null }>;
}

const recorded: { green: Capture; failedAndPending: Capture; emptyChecks: Capture["checks"] } =
  JSON.parse(readFileSync(new URL("./fixtures/gh-checks.json", import.meta.url), "utf8"));
const { green, failedAndPending: red, emptyChecks } = recorded;
const output = (data: unknown) => ({ stdout: JSON.stringify(data), stderr: "", exit: 0 });
const command = ["api", "--hostname", "github.com", "--method", "GET"];
const checkPath = (capture: Capture, page = 1) =>
  `repos/${capture.repo}/commits/${capture.pull.head.sha}/check-runs?filter=latest&per_page=100&page=${page}`;
const statusPath = (capture: Capture) =>
  `repos/${capture.repo}/commits/${capture.pull.head.sha}/status?per_page=100&page=1`;
const workflowPath = (capture: Capture, page = 1) =>
  `repos/${capture.repo}/actions/runs?head_sha=${capture.pull.head.sha}&per_page=100&page=${page}`;
const pullPath = (capture: Capture) => `repos/${capture.repo}/pulls/${capture.number}`;

function record(capture: Capture): ExecRunner {
  return async (cmd, argv) => {
    const path = argv.at(-1);
    if (cmd !== "gh" || argv.slice(0, -1).join(" ") !== command.join(" "))
      throw new Error("Unexpected command");
    if (path === pullPath(capture)) return output(capture.pull);
    if (path === checkPath(capture)) return output(capture.checks);
    if (path === statusPath(capture)) return output(capture.statuses);
    if (path === workflowPath(capture)) return output(capture.workflows);
    const job = path?.match(/^repos\/[^/]+\/[^/]+\/actions\/jobs\/(\d+)$/u)?.[1];
    if (job && capture.failed[job]) return output(capture.failed[job]);
    return { stdout: "unexpected output", stderr: "", exit: 1 };
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let directory: string;
let db: ReturnType<typeof openStore>;
let jobs: SpiJobs;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "spicode-gh-"));
  db = openStore(join(directory, "runs.sqlite"));
  jobs = new SpiJobs(db, directory, async () => {
    throw new Error("The spi CLI does not run GitHub jobs");
  });
});

afterEach(async () => {
  await jobs.close();
  db.close();
  await rm(directory, { recursive: true, force: true, maxRetries: 10 });
});

function tool(
  capture: Capture,
  runner: ExecRunner = record(capture),
  waitTiming = { limitMs: 2_000, pollMs: 0, emptyGraceMs: 60_000 },
) {
  const run = vi.fn(runner);
  const exec = new RecordingExec(run, () => {});
  const scopes = new ScopeRegistry([
    ...KNOWN_SERVICES,
    { id: "planned", upstream: "osdu/platform/system/planned" },
  ]);
  const thread = { scope: "program" };
  const turn: TurnRequest = {
    threadId: "thread",
    turnId: "turn",
    thread,
    signal: new AbortController().signal,
    message: { prompt: "Read checks" },
  };
  const current = {
    ...thread,
    request: {
      forge: "github" as const,
      repository: capture.repo,
      requestNumber: capture.number,
      url: "https://github.com",
    },
  };
  const offer = ghOffer(
    new GitHubChecks(exec, directory),
    jobs,
    () => scopes.githubRepos(),
    () => current,
    waitTiming,
  );
  return {
    run,
    call: (args: unknown, signal = turn.signal) =>
      offer.bind({ ...turn, signal }).tool.handler(args, {
        sessionId: "test",
        toolCallId: "test",
        toolName: "gh",
        arguments: args,
      }),
  };
}

it("reads all the green checks on the head of the thread's current request", async () => {
  const { call, run } = tool(green);
  const result = await call({ command: "checks" });
  expect(result).toMatchObject({
    head: green.pull.head.sha,
    state: "completed",
    checks: expect.arrayContaining([
      {
        name: "test",
        state: "completed",
        conclusion: "success",
        link: expect.stringContaining("/job/"),
      },
    ]),
  });
  expect(result).toHaveProperty(
    "checks",
    green.checks.check_runs.map(({ name }) =>
      expect.objectContaining({ name, conclusion: "success" }),
    ),
  );
  expect(run.mock.calls.map(([, argv]) => argv)).toEqual([
    [...command, pullPath(green)],
    [...command, checkPath(green)],
    [...command, statusPath(green)],
    [...command, workflowPath(green)],
  ]);
});

it("reports a failed Actions job and its failed step alongside a queued check, with no log text", async () => {
  const base = record(red);
  const marker = "PRIVATE OUTPUT FROM A CHECK";
  const { call, run } = tool(red, async (cmd, argv, opts) => {
    const response = await base(cmd, argv, opts);
    if (argv.at(-1) === checkPath(red)) {
      return output({
        ...red.checks,
        check_runs: red.checks.check_runs.map((entry) => ({
          ...entry,
          output: { summary: marker, text: marker },
        })),
      });
    }
    return { ...response, stderr: marker };
  });
  const result = await call({
    command: "checks",
    pull: { repo: red.repo.toLowerCase(), number: red.number },
  });
  expect(result).toMatchObject({
    state: "pending",
    checks: expect.arrayContaining([
      {
        name: "Deploy and Test",
        state: "completed",
        conclusion: "failure",
        link: expect.any(String),
        failedJobs: [{ name: "Deploy and Test", failedSteps: ["Prove"] }],
      },
      { name: "license/cla", state: "queued", conclusion: null, link: expect.any(String) },
    ]),
  });
  expect(JSON.stringify(result)).not.toContain(marker);
  expect(run.mock.calls.map(([, argv]) => argv.at(-1))).not.toEqual(
    expect.arrayContaining([expect.stringMatching(/\/logs|annotations/u)]),
  );
});

it("distinguishes an empty check read from an unread, incomplete or malformed one", async () => {
  const base = record(green);
  for (const [reply, state] of [
    [output(emptyChecks), "none"],
    [output({ ...green.checks, total_count: green.checks.total_count + 1 }), "unknown"],
    [{ stdout: "GitHub returned a non-JSON response", stderr: "", exit: 0 }, "unknown"],
    [output({ ...emptyChecks, check_runs: null }), "unknown"],
  ] as const) {
    const { call } = tool(green, (cmd, argv, opts) =>
      argv.at(-1) === checkPath(green)
        ? Promise.resolve(reply)
        : argv.at(-1) === workflowPath(green)
          ? Promise.resolve(output({ total_count: 0, workflow_runs: [] }))
          : base(cmd, argv, opts),
    );
    expect(await call({ command: "checks" })).toMatchObject({ state });
  }
});

it("reads the next page before claiming every check has ended", async () => {
  const base = record(green);
  const entry = green.checks.check_runs[0];
  const queued = red.checks.check_runs.find(({ status }) => status === "queued");
  if (!entry || !queued) throw new Error("Check capture changed");
  const first = Array.from({ length: 100 }, (_, id) => ({ ...entry, id: id + 1 }));
  const { call, run } = tool(green, (cmd, argv, opts) => {
    if (argv.at(-1) === checkPath(green))
      return Promise.resolve(output({ total_count: 101, check_runs: first }));
    if (argv.at(-1) === checkPath(green, 2)) {
      return Promise.resolve(
        output({
          total_count: 101,
          check_runs: [{ ...queued, head_sha: green.pull.head.sha }],
        }),
      );
    }
    return base(cmd, argv, opts);
  });
  expect(await call({ command: "checks" })).toMatchObject({ state: "pending" });
  expect(run).toHaveBeenCalledWith("gh", [...command, checkPath(green, 2)], expect.anything());
});

it.each(["checks", "wait_checks"])(
  "refuses %s outside the fleet before making any call",
  async (command) => {
    const { call, run } = tool(green);
    await expect(
      call({ command, pull: { repo: "Azure/osdu-spi-unlisted", number: 1 } }),
    ).rejects.toThrow("outside the GitHub fleet");
    await expect(
      call({ command, pull: { repo: "Azure/osdu-spi-planned", number: 1 } }),
    ).rejects.toThrow("outside the GitHub fleet");
    expect(run).not.toHaveBeenCalled();
    expect(jobs.ledger.list("thread")).toEqual([]);
  },
);

it("rejects writes and arbitrary gh arguments before making any call", async () => {
  const { call, run } = tool(green);
  await expect(call({ command: "merge" })).rejects.toThrow("arguments refused");
  await expect(call({ command: "checks", argv: ["api", "--method", "POST"] })).rejects.toThrow(
    "arguments refused",
  );
  expect(run).not.toHaveBeenCalled();
});

it("reuses a running wait and sends one notice after the head moves", async () => {
  const base = record(red);
  const moved = deferred<void>();
  let pulled = 0;
  const { call } = tool(red, async (cmd, argv, opts) => {
    if (argv.at(-1) === checkPath(red)) await moved.promise;
    if (argv.at(-1) === pullPath(red) && ++pulled === 3) return output(green.pull);
    return base(cmd, argv, opts);
  });
  const received = deferred<JobEnded>();
  const notice = vi.fn(received.resolve);
  jobs.onEnded(notice);

  try {
    const first = await call({ command: "wait_checks" });
    expect(
      await call(
        {
          command: "wait_checks",
          pull: { repo: red.repo.toLowerCase(), number: red.number },
        },
        new AbortController().signal,
      ),
    ).toEqual(first);
    expect(jobs.ledger.list("thread")).toEqual([
      expect.objectContaining({
        ...(first as object),
        argv: ["wait_checks", `${red.repo}#${red.number}`],
      }),
    ]);
  } finally {
    moved.resolve();
  }
  await expect(received.promise).resolves.toMatchObject({
    reason: "The pull request head moved.",
    result: {
      kind: "json",
      value: {
        state: "pending",
        wait: "head_moved",
        head: red.pull.head.sha,
        currentHead: green.pull.head.sha,
      },
    },
    kind: "wait",
    wait: {
      forge: "github",
      repository: red.repo,
      number: red.number,
      head: red.pull.head.sha,
    },
    label: `PR #${red.number}'s checks`,
    ending: "head_moved",
    outcome: "cancelled",
    movedTo: green.pull.head.sha,
    checks: { state: "read", head: red.pull.head.sha, settled: false },
  });
  expect(notice).toHaveBeenCalledOnce();
});

it("reads failed job details once, when a pending wait reaches its limit", async () => {
  const { call, run } = tool(red, record(red), { limitMs: 200, pollMs: 15, emptyGraceMs: 60_000 });
  const received = deferred<JobEnded>();
  jobs.onEnded(received.resolve);
  await expect(call({ command: "wait_checks" })).resolves.toMatchObject({ state: "running" });
  await expect(received.promise).resolves.toMatchObject({
    reason: "The check wait reached its time limit.",
    result: {
      kind: "json",
      value: { state: "pending", wait: "timed_out", head: red.pull.head.sha },
    },
    ending: "timed_out",
    outcome: "cancelled",
    exitCode: null,
  });
  const { checks } = await received.promise;
  if (checks?.state !== "read") throw new Error("The wait lost its last read");
  expect(checks).toMatchObject({ head: red.pull.head.sha, settled: false });
  expect(checkCounts(checks.rows)).toEqual({ failed: 2, running: 1, done: 19 });
  const paths = run.mock.calls.map(([, argv]) => argv.at(-1));
  const lastPoll = paths.lastIndexOf(checkPath(red));
  expect(paths.indexOf(checkPath(red))).toBeLessThan(lastPoll);
  const detailPaths = paths.filter((path) => path?.includes("/actions/jobs/"));
  expect(paths.indexOf(detailPaths[0])).toBeGreaterThan(lastPoll);
  expect(detailPaths.sort()).toEqual(
    Object.keys(red.failed)
      .map((id) => `repos/${red.repo}/actions/jobs/${id}`)
      .sort(),
  );
  expect((await received.promise).result).toMatchObject({
    value: {
      checks: expect.arrayContaining([
        expect.objectContaining({
          failedJobs: [{ name: "Deploy and Test", failedSteps: ["Prove"] }],
        }),
      ]),
    },
  });
});

it("uses a job result and notice even when checks have already ended", async () => {
  const { call } = tool(green);
  const received = deferred<JobEnded>();
  jobs.onEnded(received.resolve);
  const started = await call({ command: "wait_checks" });
  expect(started).toMatchObject({ state: "running" });
  const ended = await received.promise;
  expect(ended).toMatchObject({
    jobId: expect.any(String),
    outcome: "succeeded",
    result: { kind: "json", value: { state: "completed", wait: "passed" } },
  });
  expect(ended).toEqual(jobs.ledger.get("thread", ended.jobId));
  expect(await call({ command: "wait_checks" })).toEqual(ended);
  expect(jobs.ledger.list("thread")).toHaveLength(1);
});

it("waits through empty and queued reads after a push before reporting completed", async () => {
  const base = record(green);
  const queued = green.checks.check_runs.map((entry) => ({
    ...entry,
    status: "queued",
    conclusion: null,
  }));
  let polls = 0;
  const { call } = tool(green, async (cmd, argv, opts) => {
    if (argv.at(-1) === checkPath(green)) {
      if (++polls === 1) return output(emptyChecks);
      if (polls === 2) return output({ ...green.checks, check_runs: queued });
    }
    if (argv.at(-1) === workflowPath(green) && polls === 1)
      return output({ total_count: 0, workflow_runs: [] });
    return base(cmd, argv, opts);
  });
  const received = deferred<JobEnded>();
  jobs.onEnded(received.resolve);
  await call({ command: "wait_checks" });
  await expect(received.promise).resolves.toMatchObject({
    outcome: "succeeded",
    result: { value: { state: "completed", wait: "passed" } },
  });
  expect(polls).toBe(3);
});

it("reports none only after the empty grace expires", async () => {
  let now = 0;
  using _clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const base = record(green);
  const observed: number[] = [];
  const { call } = tool(green, async (cmd, argv, opts) => {
    if (argv.at(-1) === checkPath(green)) {
      now = [0, 59_999, 60_000][observed.length] ?? now;
      observed.push(now);
      return output(emptyChecks);
    }
    if (argv.at(-1) === workflowPath(green)) return output({ total_count: 0, workflow_runs: [] });
    return base(cmd, argv, opts);
  });
  const received = deferred<JobEnded>();
  jobs.onEnded(received.resolve);
  await call({ command: "wait_checks" });
  await expect(received.promise).resolves.toMatchObject({
    outcome: "succeeded",
    result: { value: { state: "none", wait: "no_checks" } },
  });
  expect(observed).toEqual([0, 59_999, 60_000]);
});

function runningWorkflow(capture: Capture) {
  const [first, ...later] = capture.workflows.workflow_runs;
  if (!first) throw new Error("Workflow capture changed");
  return {
    ...capture.workflows,
    workflow_runs: [{ ...first, status: "in_progress", conclusion: null }, ...later],
  };
}

it.each([emptyChecks, green.checks])(
  "shows pending during an unfinished workflow",
  async (checks) => {
    const { call } = tool({
      ...green,
      checks,
      workflows: runningWorkflow(green),
    });
    expect(await call({ command: "checks" })).toMatchObject({ state: "pending" });
  },
);

it("waits through the gap between stages of a running workflow", async () => {
  const base = record(green);
  const [first, ...later] = green.checks.check_runs;
  if (!first) throw new Error("Check capture changed");
  let polls = 0;
  const { call } = tool(green, async (cmd, argv, opts) => {
    if (argv.at(-1) === checkPath(green)) {
      if (++polls === 1) return output({ total_count: 1, check_runs: [first] });
      if (polls === 2)
        return output({
          ...green.checks,
          check_runs: [
            first,
            ...later.map((entry) => ({ ...entry, status: "queued", conclusion: null })),
          ],
        });
    }
    if (argv.at(-1) === workflowPath(green) && polls < 3) return output(runningWorkflow(green));
    return base(cmd, argv, opts);
  });
  const received = deferred<JobEnded>();
  jobs.onEnded(received.resolve);
  await call({ command: "wait_checks" });
  await expect(received.promise).resolves.toMatchObject({
    result: {
      value: {
        state: "completed",
        wait: "passed",
        checks: expect.arrayContaining(
          later.map(({ name }) => expect.objectContaining({ name, conclusion: "success" })),
        ),
      },
    },
  });
  expect(polls).toBe(3);
});

it("waits for a pending commit status even when all check runs and workflows have ended", async () => {
  const base = record(green);
  let reads = 0;
  const { call } = tool(green, async (cmd, argv, opts) => {
    if (argv.at(-1) !== statusPath(green)) return base(cmd, argv, opts);
    const state = ++reads <= 2 ? "pending" : "success";
    return output({
      sha: green.pull.head.sha,
      state,
      total_count: 1,
      statuses: [{ id: 7, context: "ci/legacy", state, target_url: null }],
    });
  });
  expect(await call({ command: "checks" })).toMatchObject({ state: "pending" });
  const received = deferred<JobEnded>();
  jobs.onEnded(received.resolve);
  await call({ command: "wait_checks" });
  await expect(received.promise).resolves.toMatchObject({
    result: {
      value: {
        state: "completed",
        wait: "passed",
        checks: expect.arrayContaining([
          expect.objectContaining({ name: "ci/legacy", conclusion: "success" }),
        ]),
      },
    },
  });
  expect(reads).toBe(3);
});

const [passing] = green.checks.check_runs;
if (!passing) throw new Error("Check capture changed");
const settledRed: Capture = {
  ...red,
  checks: {
    ...red.checks,
    check_runs: red.checks.check_runs.map((entry) =>
      entry.status === "completed"
        ? entry
        : { ...entry, status: "completed", conclusion: "success" },
    ),
  },
};
const withRuns = (check_runs: Capture["checks"]["check_runs"], total = check_runs.length) => ({
  ...green,
  checks: { total_count: total, check_runs },
});
const none: Capture = {
  ...green,
  checks: emptyChecks,
  workflows: { total_count: 0, workflow_runs: [] },
};
const quick = { limitMs: 150, pollMs: 5, emptyGraceMs: 0 };

async function waited(capture: Capture, runner = record(capture), timing = quick) {
  const received = deferred<JobEnded>();
  const listening = jobs.onEnded(received.resolve);
  await tool(capture, runner, timing).call({ command: "wait_checks" });
  const ended = await received.promise;
  listening();
  return ended;
}

it.each([
  ["one failure among finished checks", settledRed, "failed", "failed"],
  ["every check passed", green, "passed", "succeeded"],
  [
    "passed, neutral and skipped checks",
    withRuns([
      passing,
      { ...passing, id: 1, conclusion: "neutral" },
      { ...passing, id: 2, conclusion: "skipped" },
    ]),
    "passed",
    "succeeded",
  ],
  [
    "only a cancelled check",
    withRuns([{ ...passing, conclusion: "cancelled" }]),
    "failed",
    "failed",
  ],
  [
    "a failed commit status beside passed checks",
    {
      ...green,
      statuses: {
        ...green.statuses,
        total_count: 1,
        statuses: [{ id: 7, context: "ci/legacy", state: "failure", target_url: null }],
      },
    },
    "failed",
    "failed",
  ],
  ["no checks after the grace", none, "no_checks", "succeeded"],
  ["a list shorter than its total", withRuns(green.checks.check_runs, 99), "not_read", "failed"],
  [
    "a check on another head",
    withRuns([passing, { ...passing, id: 1, head_sha: red.pull.head.sha }]),
    "not_read",
    "failed",
  ],
  [
    "a finished check with no conclusion",
    withRuns([passing, { ...passing, id: 1, conclusion: null }]),
    "not_read",
    "failed",
  ],
] as const)("ends a wait by its checks: %s", async (_name, capture, ending, outcome) => {
  const ended = await waited(capture);
  expect(ended).toMatchObject({ ending, outcome, exitCode: null });
  if (ending === "not_read") expect(ended).not.toHaveProperty("checks");
  else expect(ended.checks).toMatchObject({ state: "read", settled: true });

  const [, status] = spiJobOffers(jobs, () => ({ supervised: false, events: undefined }));
  const args = { jobId: ended.jobId };
  const answer = await status
    ?.bind({
      threadId: "thread",
      turnId: "next",
      thread: { scope: "program" },
      signal: new AbortController().signal,
      message: { prompt: "How did it end?" },
    })
    .tool.handler?.(args, {
      sessionId: "test",
      toolCallId: "status",
      toolName: "job_status",
      arguments: args,
    });
  expect(answer).toMatchObject({
    kind: "wait",
    ending,
    outcome,
    result: { value: { wait: ending } },
  });
});

it("never passes a wait whose checks go past the page limit", async () => {
  const base = record(green);
  const ended = await waited(
    green,
    (cmd, argv, opts) => {
      const page = Number(argv.at(-1)?.match(/check-runs.*&page=(\d+)$/u)?.[1]);
      if (!page) return base(cmd, argv, opts);
      const check_runs = Array.from({ length: 100 }, (_, at) => ({
        ...passing,
        id: page * 100 + at,
      }));
      return Promise.resolve(output({ total_count: 1001, check_runs }));
    },
    { ...quick, limitMs: 400 },
  );
  expect(ended).toMatchObject({
    ending: "not_read",
    outcome: "failed",
    reason: expect.stringContaining("cut short"),
  });
});

it("keeps a wait going while a check runs beside a failed one, and past reads that fail", async () => {
  const base = record(settledRed);
  let polls = 0;
  const ended = await waited(settledRed, (cmd, argv, opts) => {
    if (argv.at(-1) !== checkPath(red)) return base(cmd, argv, opts);
    polls++;
    if (polls === 1) return Promise.resolve(output(red.checks));
    if (polls === 2)
      return Promise.resolve({ stdout: "", stderr: "gh: API rate limit exceeded", exit: 1 });
    return base(cmd, argv, opts);
  });
  expect(polls).toBe(3);
  expect(ended).toMatchObject({ ending: "failed", reason: expect.stringContaining("2 failed") });
});

it.each(["stopped", "timed_out"] as const)(
  "keeps the last complete read when a wait is %s after later reads fail",
  async (ending) => {
    const base = record(red);
    const failing = deferred<void>();
    let polls = 0;
    const received = deferred<JobEnded>();
    jobs.onEnded(received.resolve);
    const { call } = tool(
      red,
      (cmd, argv, opts) => {
        if (argv.at(-1) !== checkPath(red) || ++polls === 1) return base(cmd, argv, opts);
        if (polls === 3) failing.resolve();
        return Promise.resolve({ stdout: "", stderr: "gh: API rate limit exceeded", exit: 1 });
      },
      { ...quick, limitMs: ending === "stopped" ? 60_000 : 150 },
    );
    const started = (await call({ command: "wait_checks" })) as { jobId: string };
    await failing.promise;
    if (ending === "stopped") await jobs.stop("thread", started.jobId);
    const ended = await received.promise;
    expect(ended).toMatchObject({ ending, outcome: "cancelled" });
    if (ended.checks?.state !== "read") throw new Error("The wait lost its last read");
    expect(checkCounts(ended.checks.rows)).toEqual({ failed: 2, running: 1, done: 19 });
  },
);

it("claims nothing of the checks when a wait is stopped before its first read, or GitHub never answers", async () => {
  const hang: ExecRunner = (_cmd, argv, opts) =>
    argv.at(-1) === pullPath(green)
      ? Promise.resolve(output(green.pull))
      : new Promise((_, reject) =>
          opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          }),
        );
  const unanswered = await waited(green, hang);
  expect(unanswered).toMatchObject({ ending: "not_read", outcome: "failed" });
  expect(unanswered).not.toHaveProperty("checks");
  const { call } = tool(green, hang, { ...quick, limitMs: 60_000 });
  const { jobId } = (await call({ command: "wait_checks" })) as { jobId: string };
  await jobs.stop("thread", jobId);
  const stopped = jobs.ledger.get("thread", jobId);
  expect(stopped).toMatchObject({ ending: "stopped", outcome: "cancelled" });
  expect(stopped).not.toHaveProperty("checks");
});

it("waits on two pull requests at once and names the other one by its service", async () => {
  const hold = deferred<void>();
  const runs: ExecRunner = async (cmd, argv, opts) => {
    if (argv.at(-1)?.includes("/check-runs")) await hold.promise;
    return record(argv.at(-1)?.includes(red.repo) ? red : green)(cmd, argv, opts);
  };
  const { call } = tool(green, runs, { ...quick, limitMs: 60_000 });
  try {
    await call({ command: "wait_checks" });
    await call({ command: "wait_checks", pull: { repo: red.repo, number: red.number } });
    expect(jobs.runningWork().get("thread")).toEqual([
      {
        jobId: expect.any(String),
        kind: "wait",
        label: `PR #${green.number}'s checks`,
        head: green.pull.head.sha,
      },
      {
        jobId: expect.any(String),
        kind: "wait",
        label: `indexer PR #${red.number}'s checks`,
        head: red.pull.head.sha,
      },
    ]);
  } finally {
    hold.resolve();
  }
});

const signal = new AbortController().signal;
const reader = (runner: ExecRunner) =>
  new GitHubChecks(new RecordingExec(runner, () => {}), directory);

it("puts every conclusion and commit status in exactly one group", async () => {
  const conclusions = {
    success: "passed",
    neutral: "passed",
    skipped: "skipped",
    failure: "failed",
    timed_out: "failed",
    startup_failure: "failed",
    cancelled: "failed",
    action_required: "failed",
    stale: "failed",
    invented_by_github_later: "failed",
  };
  const unfinished = ["queued", "in_progress", "waiting", "requested", "pending"];
  const statuses = { pending: "running", success: "passed", failure: "failed", error: "failed" };
  const capture: Capture = {
    ...withRuns([
      ...Object.keys(conclusions).map((conclusion, id) => ({
        ...passing,
        id: id + 1,
        name: conclusion,
        conclusion,
      })),
      ...unfinished.map((status, id) => ({
        ...passing,
        id: id + 100,
        name: status,
        status,
        conclusion: null,
      })),
    ]),
    statuses: {
      ...green.statuses,
      total_count: 4,
      statuses: Object.keys(statuses).map((state, id) => ({
        id: id + 1,
        context: `status ${state}`,
        state,
        target_url: null,
      })),
    },
  };
  const { read } = await reader(record(capture)).request(capture, signal);
  if (read.state !== "read") throw new Error(read.reason);
  expect(read.settled).toBe(false);
  expect(Object.fromEntries(read.rows.map(({ name, group }) => [name, group]))).toEqual({
    ...conclusions,
    ...Object.fromEntries(unfinished.map((status) => [status, "running"])),
    ...Object.fromEntries(
      Object.entries(statuses).map(([state, group]) => [`status ${state}`, group]),
    ),
  });
  const counts = checkCounts(read.rows);
  expect(counts.failed + counts.running + counts.done).toBe(read.rows.length);
});

it("reads a request's state, base and checks, each Actions check with its workflow", async () => {
  await expect(reader(record(green)).request(green, signal)).resolves.toMatchObject({
    state: "merged",
    base: "main",
    read: { state: "read", head: green.pull.head.sha, settled: true },
  });
  const { read, ...facts } = await reader(record(red)).request(red, signal);
  expect(facts).toEqual({ state: "open", base: "main" });
  if (read.state !== "read") throw new Error(read.reason);
  expect(read.rows).toContainEqual({
    name: "Deploy and Test",
    group: "failed",
    link: expect.stringContaining("/job/"),
    workflow: "Validation",
  });
  expect(read.rows.find(({ name }) => name === "license/cla")).not.toHaveProperty("workflow");
  for (const [pull, state] of [
    [{ ...red.pull, draft: true }, "draft"],
    [{ ...red.pull, state: "closed" }, "closed"],
    [{ head: red.pull.head }, undefined],
  ] as const) {
    const answer = await reader(record({ ...red, pull })).request(red, signal);
    expect(answer.state).toBe(state);
  }
});

it("is not settled while a workflow has yet to show its next check", async () => {
  for (const checks of [green.checks, emptyChecks]) {
    const capture = { ...green, checks, workflows: runningWorkflow(green) };
    await expect(reader(record(capture)).request(green, signal)).resolves.toMatchObject({
      read: { state: "read", settled: false },
    });
  }
});

it("starts a read over when the head moves under it, and gives up on a second move", async () => {
  const heads = (...shas: string[]) => {
    let at = 0;
    return vi.fn<ExecRunner>((cmd, argv, opts) =>
      argv.at(-1) === pullPath(green)
        ? Promise.resolve(output({ head: { sha: shas[Math.min(at++, shas.length - 1)] } }))
        : record({ ...red, repo: green.repo })(cmd, argv, opts),
    );
  };
  const old = "0".repeat(40);
  const settled = heads(old, red.pull.head.sha);
  await expect(reader(settled).request(green, signal)).resolves.toMatchObject({
    read: { state: "read", head: red.pull.head.sha },
  });
  await expect(
    reader(heads(old, "1".repeat(40), "2".repeat(40))).request(green, signal),
  ).resolves.toMatchObject({ read: { state: "not_read", head: "2".repeat(40) } });
});

it.each([
  ["the pull request", pullPath(red)],
  ["the checks", checkPath(red)],
  ["the commit statuses", statusPath(red)],
  ["the workflow runs", workflowPath(red)],
])("says why a request's checks were not read when GitHub refuses %s", async (_name, refused) => {
  const base = record(red);
  const { read } = await reader((cmd, argv, opts) =>
    argv.at(-1) === refused
      ? Promise.resolve({ stdout: "", stderr: "gh: API rate limit exceeded\nmore", exit: 1 })
      : base(cmd, argv, opts),
  ).request(red, signal);
  expect(read).toMatchObject({
    state: "not_read",
    reason: expect.stringMatching(/^GitHub said: .*rate limit exceeded$/u),
  });
});
