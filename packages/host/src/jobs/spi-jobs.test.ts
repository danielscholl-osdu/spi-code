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
import { createRunStore } from "../store/store.js";
import { ThreadRoutes } from "../threads/routes.js";
import { givesEndings } from "./delivery.js";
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
    [["--", "token"], "after --"],
    [["token", "--"], "token"],
    [["-V", "users"], "users"],
    [["--version", "--show-completion", "users", "list"], "users"],
    [["test", "partition", "--source", "here"], "--source"],
    [["service", "pin", "p", "--source", "."], "--source"],
    [["test", "partition", "--jar=code.jar"], "--jar"],
    [["test", "partition", "--env-file=credentials"], "--env-file"],
    [["test", "x", "--dry-run", "--env-file", "f"], "--env-file"],
    [["info", "--show-secrets"], "--show-secrets"],
    [["info", "--show-secrets=1"], "--show-secrets"],
    [["status", "--watch"], "--watch"],
    [["status", "--watch=true"], "--watch"],
    [["status", "-w"], "-w"],
    [["status", "-ww"], "-w"],
    [["status", "-Vw"], "-w"],
    [["--install-completion"], "--install-completion"],
    [["--install-completion=zsh"], "--install-completion"],
    [["status", "--", "--json"], "after --"],
    [["test", "x", "--", "-Dfoo"], "after --"],
    [["test", "partition", "help:system"], "Maven"],
    [["test", "partition", "--suite", "acceptance", "verify", "exec:exec"], "Maven"],
    [["test", "dags", "extraword"], "Maven"],
    [["test", "partition", "--suite=acceptance", "verify"], "Maven"],
    [["test", "partition", "-"], "Maven"],
  ] as const)("refuses %j before recording or running anything", async (argv, refusal) => {
    const run = vi.fn(node(echo));
    const jobs = host(run);
    await expect(tools(jobs).spi([...argv])).rejects.toThrow(refusal);
    expect(jobs.ledger.list("thread")).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["status", "--json"],
    ["status", "--json", "--"],
    ["test", "partition", "--suite", "x", "--json"],
    ["test", "--suite=acceptance", "partition", "--set", "NAME=value"],
    ["test", "dags", "--as", "me", "--partition", "primary", "--timeout", "60", "--json"],
    ["TOKEN"],
    ["reconcile"],
    ["maintenance", "set"],
    ["service", "list"],
    ["onboard", "--list"],
    ["service", "pin", "p", "--image", "x", "--source-sha", "abc"],
    ["service", "reset", "partition"],
    [
      "test",
      "update",
      "--suite",
      "with spaces; $(touch should-not-exist)",
      "--set=NAME=line\nbreak",
      "--set",
      "",
    ],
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

  const installedSpi = process.env.SPICODE_TEST_SPI;
  it.runIf(Boolean(installedSpi)).each([
    [["tok", "--help"], "No such command 'tok'"],
    [["Token", "--help"], "No such command 'Token'"],
    [["TOKEN", "--help"], "No such command 'TOKEN'"],
    [["info", "--show-sec", "--help"], "No such option: --show-sec"],
    [["status", "--wat", "--help"], "No such option: --wat"],
    [["test", "--env-f", "--help"], "No such option: --env-f"],
  ] as const)("the installed spi rejects %j", async (argv, error) => {
    if (!installedSpi) throw new Error("Set SPICODE_TEST_SPI to the installed executable path.");
    const env = spiEnvironment(process.env);
    const jobs = host((args, dir, signal) => runSpiProcess(installedSpi, args, env, dir, signal));
    await expect(tools(jobs).spi([...argv])).resolves.toMatchObject({
      outcome: "failed",
      exitCode: 2,
      result: { kind: "text", stderr: expect.stringContaining(error) },
    });
  });
});

it("records no job when the turn was already stopped", async () => {
  const run = vi.fn(node(echo));
  const jobs = host(run);
  const turn = new AbortController();
  turn.abort();
  await expect(tools(jobs, "thread", turn.signal).spi(["status"])).rejects.toThrow();
  expect(jobs.ledger.list("thread")).toEqual([]);
  expect(run).not.toHaveBeenCalled();
});

it("records a missing executable as failed and allows the thread to run another job", async () => {
  const env = spiEnvironment(process.env);
  const run = vi
    .fn(node(echo, env))
    .mockImplementationOnce((argv, dir, signal) =>
      runSpiProcess(join(root, "missing-spi"), argv, env, dir, signal),
    );
  const jobs = host(run);
  await expect(tools(jobs).spi(["status"])).resolves.toMatchObject({
    state: "ended",
    outcome: "failed",
    exitCode: null,
    ending: "could_not_start",
    reason: expect.stringContaining("ENOENT"),
  });
  expect(jobs.busy("thread")).toBeUndefined();
  await expect(tools(jobs).spi(["status"])).resolves.toMatchObject({ outcome: "succeeded" });
  expect(jobs.ledger.list("thread")).toHaveLength(2);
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

it.each([
  { stdoutMs: 60, stderrMs: 30 },
  { stdoutMs: 150, stderrMs: 0 },
])(
  "redacts tokens split across writes ($stdoutMs ms stdout, $stderrMs ms stderr)",
  async ({ stdoutMs, stderrMs }) => {
    const code = `
    const token = process.env.PROBE;
    const write = (stream, delay) => {
      if (!delay) {
        stream.write("head " + token + " tail\\n");
        return;
      }
      stream.write("head " + token.slice(0, 18));
      setTimeout(() => stream.write(token.slice(18) + " tail\\n"), delay);
    };
    write(process.stdout, Number(process.argv[1]));
    write(process.stderr, Number(process.argv[2]));
  `;
    const run = node(code, { ...spiEnvironment(process.env), PROBE: token });
    const jobs = host((argv, dir, signal) =>
      run([String(stdoutMs), String(stderrMs), ...argv], dir, signal),
    );
    const job = (await tools(jobs).spi(["status"])) as JobEnded;
    const safe = "head [redacted] tail\n";
    expect(job.result).toMatchObject({ kind: "text", stdout: safe, stderr: safe });
    for (const stream of ["stdout", "stderr"] as const) {
      await expect(
        readFile(join(root, "spi-jobs", job.jobId, `${stream}.log`), "utf8"),
      ).resolves.toBe(safe);
    }
  },
);

it("falls back to redacted text for a JSON line over the result limit", async () => {
  const jobs = host(
    node(`process.stdout.write(JSON.stringify({ payload: "a".repeat(330 * 1024) }));`),
  );
  const job = (await tools(jobs).spi(["status", "--json"])) as JobEnded;
  expect(job.result).toEqual({
    kind: "text",
    stdout: "[redacted]",
    stderr: "",
    truncated: false,
  });
  await expect(readFile(join(root, "spi-jobs", job.jobId, "stdout.log"), "utf8")).resolves.toBe(
    "[redacted]",
  );
});

it("redacts structured results and argv in the response and run ledger", async () => {
  const jwt = "eyJmaXh0dXJlIn0.fixturePayload.fixtureSignature";
  const jobs = host(
    node(
      `process.stdout.write(JSON.stringify({token: process.env.PROBE, nested: ["head " + process.env.JWT + " tail"]}));`,
      { ...spiEnvironment(process.env), PROBE: token, JWT: jwt },
    ),
  );
  const job = (await tools(jobs).spi(["test", "x", "--set", `T=${token}`])) as JobEnded;
  const argv = ["test", "x", "--set", "T=[redacted]"];
  expect(job.argv).toEqual(argv);
  expect(job.result).toEqual({
    kind: "json",
    value: { token: "[redacted]", nested: ["head [redacted] tail"] },
  });
  expect(jobs.ledger.list("thread")).toEqual([expect.objectContaining({ argv })]);
  const events = db.prepare("SELECT data_json FROM run_events WHERE run_id = ?").all(job.jobId);
  for (const result of [job, events]) {
    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(result)).not.toContain(jwt);
  }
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
      ending: "stopped",
      exitCode: null,
    });
    expect(jobs.ledger.get("thread", pending.jobId)).toMatchObject({ delivery: "held" });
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

it("stops a job even when a detached descendant holds the stdout pipe", async () => {
  const ready = join(root, "ready");
  const descendant = `
    const fs = require("node:fs");
    const ready = process.argv[1];
    fs.writeFileSync(ready + ".tmp", String(process.pid));
    fs.renameSync(ready + ".tmp", ready);
    setTimeout(() => process.exit(0), 20_000);
  `;
  const code = `
    process.on("SIGTERM", () => {});
    require("node:child_process").spawn(
      process.execPath, ["-e", process.env.PROBE, "--", process.argv[1]],
      { detached: true, windowsHide: true, stdio: ["ignore", "inherit", "ignore"] }
    );
    setInterval(() => {}, 1000);
  `;
  const run = node(code, { ...spiEnvironment(process.env), PROBE: descendant });
  const jobs = host((argv, dir, signal) => run([ready, ...argv], dir, signal), 50);
  const pending = await jobs.start("thread", ["status"]);
  expect(pending.state).toBe("running");
  const deadline = new AbortController();
  try {
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 5000 });
    await expect(
      Promise.race([
        jobs.stop("thread", pending.jobId),
        delay(10_000, "Stop timed out", { signal: deadline.signal }),
      ]),
    ).resolves.toBe(true);
    expect(jobs.ledger.get("thread", pending.jobId)).toMatchObject({
      state: "ended",
      outcome: "cancelled",
      exitCode: null,
    });
  } finally {
    deadline.abort();
    if (existsSync(ready)) {
      try {
        process.kill(Number(await readFile(ready, "utf8")), "SIGKILL");
      } catch {
        /* Already stopped. */
      }
    }
  }
});

it("persists an interrupted-job notice across an ordinary quit", async () => {
  const ready = join(root, "ready");
  const run = node(`
    require("node:fs").writeFileSync(process.argv[1], "");
    setInterval(() => {}, 1000);
  `);
  const jobs = host((argv, dir, signal) => run([ready, ...argv], dir, signal), 50);
  const onEnded = vi.fn();
  jobs.onEnded(onEnded);
  const { jobId, state } = await jobs.start("thread", ["status"]);
  expect(state).toBe("running");
  await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 5000 });
  await jobs.close();
  expect(onEnded).not.toHaveBeenCalled();
  db.close();
  db = openStore(path);
  const reopened = host(vi.fn());

  expect(reopened.ledger.get("thread", jobId)).toMatchObject({
    state: "ended",
    outcome: "cancelled",
    ending: "quit",
    exitCode: null,
    reason: expect.stringContaining("SPI Code quit"),
  });
  expect(reopened.ledger.undelivered()).toEqual([{ threadId: "thread", jobId }]);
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
              ending: "quit",
              exitCode: null,
              startedAt,
            }),
          ],
        },
      }),
    );
    const recovered = new JobLedger(db);
    expect(recovered.undelivered()).toEqual([{ threadId: "thread", jobId }]);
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
          available: false,
        },
      }),
    );
  } finally {
    await routes.stop();
  }
});

const head = "a".repeat(40);
const until = (promise: Promise<void>) => ({
  target: { forge: "github" as const, repository: "Azure/osdu-spi-legal", number: 132, head },
  label: "PR #132's checks",
  run: async () => {
    await promise;
    return { exitCode: null, ending: "passed" as const };
  },
});

it("runs a command beside a waiting check wait, but not beside another command", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const jobs = host(async (_argv, _dir, signal) => {
    await Promise.race([held, once(signal)]);
    return { exitCode: 0 };
  }, 10);
  const wait = await jobs.start("thread", ["wait_checks"], until(held));
  await expect(jobs.start("thread", ["wait_checks"], until(held))).resolves.toEqual(wait);
  const command = (await tools(jobs).spi(["status"])) as { jobId: string };
  await expect(tools(jobs).spi(["reconcile"])).rejects.toThrow(command.jobId);
  expect(jobs.runningWork().get("thread")).toEqual([
    { jobId: wait.jobId, kind: "wait", label: "PR #132's checks", head },
    { jobId: command.jobId, kind: "command", label: "spi status" },
  ]);
  await jobs.stop("thread", command.jobId);
  expect(jobs.busy("thread")).toBe(wait.jobId);
  const done = new Promise<void>((resolve) => jobs.onEnded(() => resolve()));
  release();
  await done;
  expect(jobs.busy("thread")).toBeUndefined();
});

const once = (signal: AbortSignal) =>
  new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));

it("says a command that a signal ended was interrupted, and one stopped before it ran never ran", async () => {
  const jobs = host(node(`process.stderr.write("going down\\n"); process.kill(process.pid, 9);`));
  if (process.platform !== "win32")
    await expect(tools(jobs).spi(["status"])).resolves.toMatchObject({
      outcome: "failed",
      ending: "interrupted",
      exitCode: null,
      lastLine: "going down",
    });

  const waiting = host(async (_argv, _dir, signal) => {
    await once(signal);
    throw new Error("aborted");
  }, 10);
  const started = await waiting.start("other", ["status"]);
  await waiting.stop("other", started.jobId);
  expect(waiting.ledger.get("other", started.jobId)).toMatchObject({
    outcome: "cancelled",
    ending: "cancelled",
    reason: "The job was stopped before it ran.",
  });
  const cut = await waiting.start("other", ["status"]);
  await waiting.close();
  expect(waiting.ledger.get("other", cut.jobId)).toMatchObject({ ending: "cancelled" });
});

it.each([
  [
    "a failure that returned JSON",
    `process.stdout.write("{}\\n"); process.stderr.write("reason\\n"); process.exitCode = 2`,
    { outcome: "failed", exitCode: 2, lastLine: "reason", result: { kind: "json", value: {} } },
  ],
  [
    "a failure that returned JSON and no error output",
    `process.stdout.write("{}\\n"); process.exitCode = 2`,
    { outcome: "failed", exitCode: 2, lastLine: "{}" },
  ],
  [
    "a success that returned JSON",
    `process.stdout.write("{}\\n")`,
    { outcome: "succeeded", lastLine: "{}", result: { kind: "json", value: {} } },
  ],
  [
    "a failure that returned text",
    `process.stderr.write("reason\\n"); process.exitCode = 2`,
    { outcome: "failed", exitCode: 2, lastLine: "reason", result: { kind: "text" } },
  ],
  [
    "a success that returned text",
    `process.stdout.write("okay\\n")`,
    { outcome: "succeeded", lastLine: "okay", result: { kind: "text" } },
  ],
])("keeps the last line of %s", async (_name, code, expected) => {
  const ended = await tools(host(node(code))).spi(["status"]);
  expect(ended).toMatchObject({ ending: "exited", ...expected });
  expect(ended).not.toHaveProperty("reason");
});

it("keeps a credential out of the last line of a command that returned JSON", async () => {
  const code = `process.stdout.write("{}"); process.stderr.write("used ${token}\\n"); process.exitCode = 2`;
  const ended = await tools(host(node(code))).spi(["status"]);
  expect(ended).toMatchObject({ lastLine: expect.stringContaining("used ") });
  expect(JSON.stringify(ended)).not.toContain(token);
});

it.skipIf(process.platform === "win32")("names the signal that ended a command", async () => {
  const jobs = host(node(`process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000);`));
  await expect(tools(jobs).spi(["status"])).resolves.toMatchObject({
    outcome: "failed",
    ending: "interrupted",
    exitCode: null,
    reason: expect.stringContaining("SIGTERM"),
  });
});

it.each([
  ["stopped", "The job was stopped."],
  ["quit", "SPI Code quit while the job was running."],
])("does not blame a signal for a running command that was %s", async (ending, reason) => {
  const jobs = host(node(`setInterval(() => {}, 1000);`), 10);
  const { jobId } = await jobs.start("thread", ["status"]);
  await vi.waitFor(() =>
    expect(existsSync(join(root, "spi-jobs", jobId, "stderr.log"))).toBe(true),
  );
  await delay(50);
  if (ending === "stopped") await jobs.stop("thread", jobId);
  else await jobs.close();
  expect(jobs.ledger.get("thread", jobId)).toMatchObject({
    ending,
    outcome: "cancelled",
    exitCode: null,
    reason,
  });
});

it("ends a wait as quit, not as a command, when SPI Code quits or restarts", async () => {
  const jobs = host(node(echo));
  const { jobId } = await jobs.start("thread", ["wait_checks"], {
    ...until(Promise.resolve()),
    run: async (_argv, _dir, signal) => {
      await once(signal);
      return { exitCode: null, ending: "stopped" as const };
    },
  });
  await jobs.close();
  expect(jobs.ledger.get("thread", jobId)).toMatchObject({
    kind: "wait",
    outcome: "cancelled",
    ending: "quit",
  });
});

it("lists a running command's newest line, and an ended one's own: stderr's when it failed", async () => {
  const release = join(root, "release");
  const jobs = host(
    (argv, dir, signal) =>
      node(`
        const fs = require("node:fs");
        process.stdout.write("first\\n\\u001b[32m" + "x".repeat(300) + "\\u001b[0m\\n\\n");
        const timer = setInterval(() => {
          if (!fs.existsSync(process.argv[1])) return;
          clearInterval(timer);
          process.stderr.write("it broke\\n");
          process.exitCode = 2;
        }, 20);
      `)([release, ...argv], dir, signal),
    10,
  );
  const ended = new Promise<JobEnded>((resolve) => jobs.onEnded(resolve));
  await jobs.start("thread", ["test", "legal"]);
  await vi.waitFor(async () =>
    expect(await jobs.list("thread")).toEqual([
      expect.objectContaining({
        state: "running",
        label: "spi test legal",
        lastLine: "x".repeat(200),
      }),
    ]),
  );
  await writeFile(release, "");
  await expect(ended).resolves.toMatchObject({
    ending: "exited",
    outcome: "failed",
    exitCode: 2,
    lastLine: "it broke",
  });
});

/** A wait_checks record as 0.23.0 wrote it: no kind, and succeeded whenever the checks had ended. */
function recordOldWait(jobId: string, result: unknown, end: object) {
  const store = createRunStore(db);
  const at = new Date(1_000).toISOString();
  store.create(
    { id: jobId, kind: "spi", createdAt: at },
    {
      kind: "started",
      data: { threadId: "old", argv: ["wait_checks", "Azure/osdu-spi-legal#132"] },
    },
  );
  store.appendEvent(jobId, { kind: "ended", data: { endedAt: 2_000, result, ...end } }, at);
}

const check = (name: string, conclusion: string | null, state = "completed") => ({
  name,
  state,
  conclusion,
  link: null,
});
const oldResult = (value: object) => ({
  kind: "json",
  value: {
    repo: "Azure/osdu-spi-legal",
    number: 132,
    head,
    state: "completed",
    wait: "completed",
    checks: [check("Build", "success"), check("Deploy and Test", "success")],
    ...value,
  },
});
const succeeded = { outcome: "succeeded", exitCode: 0 };
const unended = { outcome: "failed", exitCode: null };

it.each([
  [
    "a failed check it called succeeded",
    oldResult({ checks: [check("Build", "success"), check("Deploy and Test", "failure")] }),
    succeeded,
    { ending: "failed", outcome: "failed", exitCode: null, wait: { number: 132, head } },
  ],
  ["only passed checks", oldResult({}), succeeded, { ending: "passed", outcome: "succeeded" }],
  [
    "no checks",
    oldResult({ state: "none", checks: [] }),
    succeeded,
    { ending: "no_checks", outcome: "succeeded" },
  ],
  [
    "a moved head",
    oldResult({ state: "pending", wait: "head_moved", currentHead: "b".repeat(40) }),
    unended,
    { ending: "head_moved", outcome: "cancelled", movedTo: "b".repeat(40) },
  ],
  [
    "its time limit",
    oldResult({ state: "pending", wait: "timed_out", checks: [check("Build", null, "queued")] }),
    unended,
    { ending: "timed_out", outcome: "cancelled", checks: { settled: false } },
  ],
])("reads an old wait record that ended on %s", (_name, result, end, expected) => {
  recordOldWait("old-wait", result, end);
  const [listed] = new JobLedger(db).list("old");
  expect(listed).toMatchObject({ state: "ended", kind: "wait", ...expected });
});

it.each([
  ["with no result", null],
  ["whose result does not parse", { kind: "json", value: { state: "completed" } }],
  ["with a finished check that has no conclusion", oldResult({ checks: [check("Build", null)] })],
  [
    "with a passed check beside one that has no conclusion",
    oldResult({ checks: [check("Build", "success"), check("Deploy and Test", null)] }),
  ],
  [
    "whose failed check sits beside one the record cut",
    oldResult({
      checks: [
        check("Build", "failure"),
        { name: "Deploy and Test", state: "completed", conclusion: "success" },
      ],
    }),
  ],
])(
  "gives an old wait record %s no verdict, and does not say it succeeded",
  async (_name, result) => {
    recordOldWait("old-wait", result, succeeded);
    const jobs = host(node(echo));
    const [listed] = jobs.ledger.list("old");
    for (const job of [listed, await tools(jobs, "old").status("old-wait")]) {
      expect(job).toMatchObject({
        state: "ended",
        kind: "wait",
        outcome: "cancelled",
        exitCode: null,
        reason: expect.stringContaining("does not prove"),
      });
      expect(job).not.toHaveProperty("ending");
      expect(job).not.toHaveProperty("checks");
    }
  },
);

it.each([
  ["a check with no conclusion", [check("Build", "failure"), check("Test", null)], false],
  ["a passed check", [check("Build", "failure"), check("Test", "success")], true],
  ["a skipped check", [check("Build", "failure"), check("Test", "skipped")], true],
  ["a neutral check", [check("Build", "failure"), check("Test", "neutral")], true],
  ["another failure", [check("Build", "failure"), check("Test", "failure")], true],
  ["nothing else, as a commit status", [check("ci/legacy", "error", "error")], true],
  ["nothing else, under a name GitHub added", [check("Build", "x")], true],
])("says an old wait with a failed check beside %s failed", async (_name, checks, kept) => {
  recordOldWait("old-wait", oldResult({ checks }), succeeded);
  const jobs = host(node(echo));
  const [listed] = jobs.ledger.list("old");
  for (const job of [listed, await tools(jobs, "old").status("old-wait")]) {
    expect(job).toMatchObject({ ending: "failed", outcome: "failed", exitCode: null });
    expect((job as JobEnded).checks !== undefined).toBe(kept);
  }
});

it("says an old wait on a passed commit status passed", () => {
  recordOldWait(
    "old-wait",
    oldResult({ checks: [check("ci/legacy", "success", "success")] }),
    succeeded,
  );
  expect(new JobLedger(db).list("old")).toMatchObject([{ ending: "passed", outcome: "succeeded" }]);
});

it("lists an old command record as it was written", () => {
  const store = createRunStore(db);
  const at = new Date(1_000).toISOString();
  store.create(
    { id: "old-command", kind: "spi", createdAt: at },
    { kind: "started", data: { threadId: "old", argv: ["status"] } },
  );
  const end = { endedAt: 2_000, outcome: "failed", exitCode: 3, result: null };
  store.appendEvent("old-command", { kind: "ended", data: end }, at);
  const ledger = new JobLedger(db, () => ({ delivery: "held" }));
  expect(ledger.undelivered()).toEqual([]);
  expect(ledger.list("old")).toEqual([
    {
      threadId: "old",
      jobId: "old-command",
      argv: ["status"],
      startedAt: 1_000,
      elapsedMs: 1_000,
      state: "ended",
      endedAt: 2_000,
      outcome: "failed",
      exitCode: 3,
      delivery: "reported",
    },
  ]);
});

it("still tells of a job an older SPI Code cut off, once", () => {
  const store = createRunStore(db);
  const at = new Date(1_000).toISOString();
  const data = { endedAt: 2_000, outcome: "cancelled", exitCode: null, result: null };
  for (const jobId of ["told", "untold"]) {
    store.create(
      { id: jobId, kind: "spi", createdAt: at },
      { kind: "started", data: { threadId: "old", argv: ["reconcile"] } },
    );
    store.appendEvent(jobId, { kind: "ended", data, message: "restart" }, at);
  }
  store.appendEvent("told", { kind: "restart-notified" }, at);
  const jobId = "untold";
  expect(new JobLedger(db).undelivered()).toEqual([{ threadId: "old", jobId }]);
  const known = new JobLedger(db, (_thread, id) =>
    id === jobId ? { delivery: "held" } : undefined,
  );
  expect(known.undelivered()).toEqual([]);
});

it("gives a turn only an ending job_status returned, without the host's own record of it", async () => {
  const jobs = host(node(echo));
  const store = createRunStore(db);
  const at = new Date(1_000).toISOString();
  store.create(
    { id: "legacy", kind: "spi", createdAt: at },
    { kind: "started", data: { threadId: "thread", argv: ["status"] } },
  );
  const legacy = { endedAt: 2_000, outcome: "succeeded", exitCode: 0, result: null };
  store.appendEvent("legacy", { kind: "ended", data: legacy }, at);
  jobs.ledger.start({ threadId: "thread", jobId: "live", argv: ["status"], startedAt: 1_000 });

  const giveJobNotice = vi.fn();
  const engine = {
    giveJobNotice,
    postJobNotice: vi.fn(),
    hasThread: () => true,
    jobDelivery: () => undefined,
  };
  const offer = spiJobOffers(jobs, () => ({ supervised: false, events: undefined })).find(
    ({ description }) => description.name === "job_status",
  );
  if (!offer) throw new Error("Missing tool");
  const { handler } = givesEndings(offer, () => engine).bind({
    threadId: "thread",
    turnId: "turn",
    thread: { scope: "program" },
    message: { prompt: "Do it" },
    signal: new AbortController().signal,
  }).tool;
  const read = (jobId: string) =>
    handler({ jobId }, { ...invocation, toolName: "job_status", arguments: { jobId } });

  await expect(read("live")).resolves.toMatchObject({ state: "running" });
  await expect(read("missing")).resolves.toMatchObject({ state: "unknown" });
  await expect(read("legacy")).resolves.toMatchObject({ state: "ended" });
  expect(giveJobNotice).not.toHaveBeenCalled();

  jobs.ledger.end("live", {
    endedAt: 3_000,
    outcome: "cancelled",
    exitCode: null,
    result: null,
    reason: "SPI Code quit while the job was running.",
    ending: "quit",
  });
  const ended = await read("live");
  expect(ended).toMatchObject({ jobId: "live", state: "ended", ending: "quit" });
  expect(ended).not.toHaveProperty("delivery");
  expect(giveJobNotice).toHaveBeenCalledExactlyOnceWith("thread", "turn", {
    id: "live",
    outcome: "cancelled",
    result: null,
    exitCode: null,
    reason: "SPI Code quit while the job was running. The command's effects are unknown.",
  });
});
