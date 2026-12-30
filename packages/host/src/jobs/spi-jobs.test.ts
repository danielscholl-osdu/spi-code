// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type JobEnded, PROTOCOL_VERSION } from "@spi-code/contracts";
import type { TurnRequest } from "@spi-code/threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScopeRegistry } from "../scopes/registry.js";
import { openStore } from "../store/open.js";
import { ThreadRoutes } from "../threads/routes.js";
import { JobLedger } from "./ledger.js";
import { jobRoutes } from "./routes.js";
import { SpiJobs } from "./spi-jobs.js";
import { type RunSpi, runSpiProcess, spiEnvironment } from "./spi-process.js";
import { spiJobOffers } from "./tools.js";

const capturedStatus = readFileSync(new URL("./fixtures/status.json", import.meta.url), "utf8");
const token = `ghp_${"fixture".repeat(6)}`;
const invocation = { sessionId: "test", toolCallId: "test", toolName: "spi", arguments: {} };

const echo = `
  process.stdout.write(JSON.stringify({
    argv: process.argv.slice(1),
    kube: process.env.KUBECONFIG ?? null,
    azure: process.env.AZURE_CONFIG_DIR ?? null,
    token: process.env.GH_TOKEN ?? null,
  }));
`;
let root: string;
let path: string;
let db: ReturnType<typeof openStore>;
const running: SpiJobs[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "spi-jobs-"));
  path = join(root, "runs.sqlite");
  db = openStore(path);
});
afterEach(async () => {
  for (const jobs of running.splice(0)) await jobs.close();
  db.close();
  await rm(root, { recursive: true, force: true, maxRetries: 10 });
});

function node(code: string, env = spiEnvironment(process.env)): RunSpi {
  return (argv, dir, signal) =>
    runSpiProcess(process.execPath, ["-e", code, "--", ...argv], env, dir, signal);
}

function host(run: RunSpi, inlineMs = 5000) {
  const jobs = new SpiJobs(db, join(root, "spi-jobs"), run, inlineMs);
  running.push(jobs);
  return jobs;
}

function tools(jobs: SpiJobs, threadId = "thread", signal = new AbortController().signal) {
  const offers = spiJobOffers(jobs, () => ({ supervised: false, events: undefined }));
  const request: TurnRequest = {
    threadId,
    turnId: "turn",
    thread: { scope: "program" },
    message: { prompt: "Do it" },
    signal,
  };
  function call(name: string, args: unknown) {
    const handler = offers.find(({ description }) => description.name === name)?.bind(request)
      .tool.handler;
    if (!handler) throw new Error("Missing tool");
    return handler(args, { ...invocation, toolName: name, arguments: args });
  }
  return {
    spi: (argv: string[]) => call("spi", { argv }),
    status: (jobId: string) => call("job_status", { jobId }),
  };
}

describe("spi's argument boundary", () => {
  it.each([
    [["token"], "token"],
    [["up", "--help"], "up"],
    [["down"], "down"],
    [["users"], "users"],
    [["update"], "update"],
    [["--version", "token"], "token"],
    [["test", "partition", "--source", "here"], "--source"],
    [["test", "partition", "--jar=code.jar"], "--jar"],
    [["test", "partition", "--env-file=credentials"], "--env-file"],
    [["info", "--show-secrets"], "--show-secrets"],
    [["status", "--watch"], "--watch"],
    [["status", "-w"], "-w"],
    [["status", "-ww"], "-w"],
    [["--install-completion"], "--install-completion"],
    [["status", "--", "--json"], "after --"],
  ] as const)("refuses %j before recording or running anything", async (argv, refusal) => {
    const run = vi.fn(node(echo));
    const jobs = host(run);
    await expect(tools(jobs).spi([...argv])).rejects.toThrow(refusal);
    expect(jobs.ledger.list("thread")).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["status", "--json"],
    ["test", "partition", "--suite", "x", "--json"],
    ["reconcile"],
    ["maintenance", "set"],
    ["service", "reset", "partition"],
    ["test", "update", "--suite", "with spaces; $(touch should-not-exist)", "line\nbreak", ""],
    ["status", "--"],
  ])("passes %s and its exact argv to the child", async (...argv) => {
    const jobs = host(
      node(
        echo,
        spiEnvironment({
          ...process.env,
          GH_TOKEN: token,
          KUBECONFIG: "/operator/kube",
          AZURE_CONFIG_DIR: "/operator/az",
        }),
      ),
    );
    await expect(tools(jobs).spi(argv)).resolves.toMatchObject({
      state: "ended",
      outcome: "succeeded",
      exitCode: 0,
      result: {
        kind: "json",
        value: { argv, kube: "/operator/kube", azure: "/operator/az", token: null },
      },
    });
    expect(jobs.ledger.list("thread")).toEqual([expect.objectContaining({ argv })]);
  });

  it("lets the operator's tools use defaults when no sign-in paths are set", async () => {
    const original = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !["KUBECONFIG", "AZURE_CONFIG_DIR"].includes(key.toUpperCase()),
      ),
    );
    const jobs = host(node(echo, spiEnvironment({ ...original, gh_token: token })));
    await expect(tools(jobs).spi(["--help"])).resolves.toMatchObject({
      result: { kind: "json", value: { kube: null, azure: null, token: null } },
    });
  });
});

it("records before spawning, returns the pending job, and publishes its ended result once", async () => {
  const release = join(root, "release");
  const code = `
    const fs = require("node:fs");
    const timer = setInterval(() => {
      if (!fs.existsSync(process.argv[1])) return;
      clearInterval(timer);
      process.stdout.write(process.env.SPI_FIXTURE);
      process.exitCode = 3;
    }, 20);
  `;
  const run = node(code, { ...spiEnvironment(process.env), SPI_FIXTURE: capturedStatus });
  const jobs = host((argv, dir, signal) => {
    expect(jobs.ledger.list("thread")).toEqual([
      expect.objectContaining({ state: "running", argv }),
    ]);
    return run([release, ...argv], dir, signal);
  }, 50);
  const turn = new AbortController();
  const end = vi.fn();
  const ended = new Promise<JobEnded>((resolve) =>
    jobs.onEnded((job) => {
      end(job);
      resolve(job);
    }),
  );
  const pending = await tools(jobs, "thread", turn.signal).spi(["status", "--json"]);
  expect(pending).toMatchObject({ state: "running", jobId: expect.any(String) });
  const { jobId } = pending as { jobId: string };
  turn.abort();
  await expect(tools(jobs).status(jobId)).resolves.toMatchObject({
    state: "running",
    elapsedMs: expect.any(Number),
  });
  await expect(tools(jobs, "other").status(jobId)).resolves.toMatchObject({ state: "unknown" });
  await expect(tools(jobs).spi(["reconcile"])).rejects.toThrow(jobId);
  expect(end).not.toHaveBeenCalled();
  await writeFile(release, "");
  await expect(ended).resolves.toMatchObject({
    jobId,
    state: "ended",
    outcome: "failed",
    exitCode: 3,
    result: { kind: "json", value: JSON.parse(capturedStatus) },
  });
  expect(end).toHaveBeenCalledOnce();
  await expect(tools(jobs).status(jobId)).resolves.toEqual(await ended);
});

it("redacts a credential-shaped result, keeps the complete log, and emits no inline completion", async () => {
  const prefix = "line of output\n".repeat(4500).slice(0, 65_534);
  const output = `${prefix}\n©\n${token}\nvisible tail\n`;
  const fixture = join(root, "cli-log.txt");
  await writeFile(fixture, output);
  const code = `process.stdout.write(require("node:fs").readFileSync(process.env.SPI_FIXTURE)); process.stderr.write("warning\\n");`;
  const jobs = host(node(code, { ...spiEnvironment(process.env), SPI_FIXTURE: fixture }));
  const end = vi.fn();
  jobs.onEnded(end);
  const job = (await tools(jobs).spi(["status"])) as JobEnded;
  expect(job.result).toMatchObject({
    kind: "text",
    stdout: expect.stringContaining("[redacted]\nvisible tail"),
    stderr: "warning\n",
    truncated: true,
  });
  expect(JSON.stringify(job)).not.toContain(token);
  if (job.result?.kind !== "text") throw new Error("Expected text");
  expect(Buffer.byteLength(job.result.stdout)).toBeLessThanOrEqual(8 * 1024);
  const safe = output.replace(token, "[redacted]");
  await expect(readFile(join(root, "spi-jobs", job.jobId, "stdout.log"), "utf8")).resolves.toBe(
    safe,
  );
  const first = await jobs.log("thread", job.jobId, "stdout", 0);
  expect(first.eof).toBe(false);
  const rest = await jobs.log("thread", job.jobId, "stdout", first.nextOffset);
  expect(first.text + rest.text).toBe(safe);
  expect(rest.eof).toBe(true);
  expect(() => jobs.log("other", job.jobId, "stdout", 0)).toThrow("no job");
  expect(end).not.toHaveBeenCalled();
});

it("redacts structured credentials before persisting the job result", async () => {
  const jobs = host(
    node(`process.stdout.write(JSON.stringify({token: process.env.PROBE}));`, {
      ...spiEnvironment(process.env),
      PROBE: token,
    }),
  );
  const job = (await tools(jobs).spi(["info"])) as JobEnded;
  expect(job.result).toEqual({ kind: "json", value: { token: "[redacted]" } });
  const events = db.prepare("SELECT data_json FROM run_events WHERE run_id = ?").all(job.jobId);
  expect(JSON.stringify(events)).not.toContain(token);
});

it("stops the child and its descendant through the thread's job route", async () => {
  const childCode = `
    const fs = require("node:fs");
    fs.writeFileSync(process.argv[1], String(process.pid));
    setInterval(() => fs.appendFileSync(process.argv[2], "."), 20);
  `;
  const ready = join(root, "ready");
  const live = join(root, "live");
  const code = `
    require("node:child_process").spawn(process.execPath, ["-e", process.env.PROBE, "--", process.argv[1], process.argv[2]], { stdio: "ignore" });
    setInterval(() => {}, 1000);
  `;
  const run = node(code, { ...spiEnvironment(process.env), PROBE: childCode });
  const jobs = host((argv, dir, signal) => run([ready, live, ...argv], dir, signal), 50);
  const pending = (await tools(jobs).spi(["status"])) as { jobId: string };
  try {
    await vi.waitFor(() => expect(existsSync(ready) && existsSync(live)).toBe(true));
    const stop = jobRoutes(() => jobs)["thread.job.stop"];
    if (!stop) throw new Error("Missing Stop route");
    const request = {
      version: PROTOCOL_VERSION,
      id: "stop",
      kind: "request",
      type: "thread.job.stop",
    } as const;
    const send = vi.fn();
    await stop({ ...request, payload: { threadId: "other", jobId: pending.jobId } }, send);
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ stopped: false }) }),
    );
    await stop({ ...request, payload: { threadId: "thread", jobId: pending.jobId } }, send);
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ stopped: true }) }),
    );
    const output = await readFile(live, "utf8");
    await delay(150);
    expect(await readFile(live, "utf8")).toBe(output);
    await expect(tools(jobs).status(pending.jobId)).resolves.toMatchObject({
      state: "ended",
      outcome: "cancelled",
      exitCode: null,
    });
  } finally {
    await jobs.close();
    if (existsSync(ready)) {
      const pid = Number(await readFile(ready, "utf8"));
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* Already stopped. */
      }
    }
  }
});

it("recovers a durable running job as cancelled and exposes it and its log through the thread routes", async () => {
  const ledger = new JobLedger(db);
  const jobId = "in-flight";
  const startedAt = Date.now() - 1000;
  ledger.start({ threadId: "thread", jobId, startedAt, argv: ["reconcile"] });
  db.close();
  db = openStore(path);
  const routes = new ThreadRoutes({
    db,
    storePath: path,
    env: {},
    scopes: new ScopeRegistry(),
    savedSweep: () => undefined,
    git: async () => {
      throw new Error("No git");
    },
    workspaces: () => {
      throw new Error("No workspaces");
    },
    runtime: async () => {
      throw new Error("No runtime");
    },
  });
  const send = vi.fn();
  const envelope = { version: PROTOCOL_VERSION, id: "wire", kind: "request" } as const;
  try {
    await routes.routes["thread.jobs"]?.(
      { ...envelope, type: "thread.jobs", payload: { threadId: "thread" } },
      send,
    );
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "thread.jobs.result",
        payload: {
          threadId: "thread",
          jobs: [
            expect.objectContaining({
              jobId,
              state: "ended",
              outcome: "cancelled",
              exitCode: null,
              startedAt,
            }),
          ],
        },
      }),
    );
    const recovered = new JobLedger(db);
    expect(recovered.restartNotices("thread")).toEqual([jobId]);
    await routes.routes["thread.job.stop"]?.(
      { ...envelope, type: "thread.job.stop", payload: { threadId: "thread", jobId } },
      send,
    );
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "thread.job.stopped",
        payload: { threadId: "thread", jobId, stopped: false },
      }),
    );
    await routes.routes["thread.job.log"]?.(
      {
        ...envelope,
        type: "thread.job.log",
        payload: { threadId: "thread", jobId, stream: "stdout" },
      },
      send,
    );
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "thread.job.log.result",
        payload: {
          threadId: "thread",
          jobId,
          stream: "stdout",
          text: "",
          nextOffset: 0,
          eof: true,
        },
      }),
    );
  } finally {
    await routes.stop();
  }
});
