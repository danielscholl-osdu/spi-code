// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobEnded } from "@spi-code/contracts";
import { type ExecRunner, KNOWN_SERVICES, RecordingExec } from "@spi-code/core";
import type { TurnRequest } from "@spi-code/threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SpiJobs } from "../jobs/spi-jobs.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { openStore } from "../store/open.js";
import { ghOffer } from "./gh.js";
import { GitHubChecks } from "./gh-checks.js";

interface Capture {
  repo: string;
  number: number;
  pull: { head: { sha: string } };
  checks: {
    total_count: number;
    check_runs: {
      id: number;
      head_sha: string;
      name: string;
      status: string;
      conclusion: string | null;
      app?: object | null;
    }[];
  };
  statuses: object;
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
  });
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
    result: { kind: "json", value: { state: "completed", wait: "completed" } },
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
    result: { value: { state: "completed", wait: "completed" } },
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
    result: { value: { state: "none", wait: "completed" } },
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
        wait: "completed",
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
        wait: "completed",
        checks: expect.arrayContaining([
          expect.objectContaining({ name: "ci/legacy", conclusion: "success" }),
        ]),
      },
    },
  });
  expect(reads).toBe(3);
});
