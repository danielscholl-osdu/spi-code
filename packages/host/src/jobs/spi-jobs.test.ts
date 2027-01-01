// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type AccessMode, type JobEnded, PROTOCOL_VERSION } from "@spi-code/contracts";
import type { TurnRequest } from "@spi-code/threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScopeRegistry } from "../scopes/registry.js";
import { openStore } from "../store/open.js";
import { createRunStore } from "../store/store.js";
import { ThreadRoutes } from "../threads/routes.js";
import { givesEndings, noticeOf } from "./delivery.js";
import { JobOutputs, NOT_KEPT } from "./job-output.js";
import { JobLedger } from "./ledger.js";
import { jobRoutes } from "./routes.js";
import { SpiJobs } from "./spi-jobs.js";
import {
  commandEnvironment,
  type RunJob,
  runProcess,
  shellCommand,
  shellRunner,
} from "./spi-process.js";
import { jobOffers } from "./tools.js";

const capturedStatus = readFileSync(new URL("./fixtures/status.json", import.meta.url), "utf8");
const token = `ghp_${"fixture".repeat(6)}`;
const invocation = { sessionId: "test", toolCallId: "test", toolName: "shell", arguments: {} };
const accessChanged = {
  state: "ended",
  ending: "cancelled",
  outcome: "cancelled",
  exitCode: null,
  result: null,
  reason: "The access level changed before this command ran. Call it again to ask the operator.",
};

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

function node(code: string, env = commandEnvironment(process.env)): RunJob {
  return (argv, output, signal) =>
    runProcess(process.execPath, ["-e", code, "--", ...argv], env, output, signal);
}

function host(run: RunJob, inlineMs = 5000) {
  const jobs = new SpiJobs(db, run, inlineMs);
  running.push(jobs);
  return jobs;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Approval = Parameters<typeof jobOffers>[1];

function tools(
  jobs: SpiJobs,
  threadId = "thread",
  signal = new AbortController().signal,
  approval: Approval = () => ({ supervised: false, events: undefined }),
  folder: (threadId: string) => Promise<string> = async () => root,
) {
  const offers = jobOffers(jobs, approval, folder);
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
    shell: (command: string) => call("shell", { command }),
    status: (jobId: string) => call("job_status", { jobId }),
  };
}
const call = (turn = new AbortController().signal) => ({
  cwd: root,
  turn,
  approved: false,
  requiresApproval: () => false,
});

describe("the shell", () => {
  const nodePath = JSON.stringify(process.execPath);
  const quoted = process.platform === "win32" ? `& ${nodePath}` : nodePath;
  const shell = (env: NodeJS.ProcessEnv = process.env) => host(shellRunner(env));

  it.each(["", " \n", "echo a\0b"])("refuses %j before recording anything", async (command) => {
    const jobs = shell();
    await expect(tools(jobs).shell(command)).rejects.toThrow("arguments refused");
    expect(jobs.ledger.list("thread")).toEqual([]);
  });

  it("reads the command as one script in its folder, and keeps its exit code", async () => {
    const jobs = shell();
    const script = `${quoted} -e "process.stdout.write(process.cwd())"\n${quoted} -e "process.exit(3)"`;
    const job = (await tools(jobs).shell(script)) as JobEnded;
    expect(job).toMatchObject({ state: "ended", ending: "exited", outcome: "failed", exitCode: 3 });
    if (job.result?.kind !== "text") throw new Error("Expected text");
    expect(await realpath(job.result.stdout)).toBe(await realpath(root));
    expect(job.argv).toEqual([script]);
  });

  it("checks access after resolving the shell's PATH, before any process or ran event", async () => {
    const pathReady = deferred<undefined>();
    const findingPath = deferred<void>();
    const jobs = host(
      shellRunner(process.env, () => {
        findingPath.resolve();
        return pathReady.promise;
      }),
    );
    let supervised = false;
    const marker = join(root, "launched");
    const { shell } = tools(jobs, "thread", undefined, () => ({ supervised, events: undefined }));
    const command = shell(
      `${quoted} -e "require('node:fs').writeFileSync(process.argv[1], 'ran')" ${JSON.stringify(marker)}`,
    );

    await findingPath.promise;
    supervised = true;
    pathReady.resolve(undefined);
    const job = (await command) as JobEnded;
    expect(existsSync(marker)).toBe(false);
    expect(jobEventKinds(job.jobId)).toEqual(["started", "ended"]);
    expect(job).toMatchObject(accessChanged);
    expect(jobs.log("thread", job.jobId, "stdout", 0)).toMatchObject({ available: false });
  });

  it
    .skipIf(process.platform === "win32")
    .each([
      "printf '%s' 'a  b' \"$HOME\" | wc -c >/dev/null; echo \"it's\"",
      "cat <<'EOF'\n$(not run) `nor this`\nEOF",
      "echo one && false || echo two # a comment",
      "-c",
    ])("runs %j as bash would", async (command) => {
    const job = (await tools(shell()).shell(command)) as JobEnded;
    const own = spawnSync("/bin/bash", ["-c", command], { cwd: root, encoding: "utf8" });
    expect(job.exitCode).toBe(own.status);
    expect(job.result).toMatchObject({ kind: "text", stdout: own.stdout });
  });

  it("passes the command to PowerShell by its full path, as one argument", () => {
    const [executable, argv] = shellCommand("gh pr view", { SystemRoot: "D:\\Win" }, "win32");
    expect(executable).toBe("D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(argv).toHaveLength(4);
    expect(argv.at(-1)).toContain("\ngh pr view\n");
  });

  it("runs with the operator's sign-ins and none of the app's own values", () => {
    const env = commandEnvironment(
      {
        PATH: "/operator/bin",
        KUBECONFIG: "/operator/kube",
        AZURE_CONFIG_DIR: "/operator/az",
        GITLAB_TOKEN: "fixture",
        gh_token: token,
        GITHUB_TOKEN: token,
        COPILOT_GITHUB_TOKEN: token,
        GH_CONFIG_DIR: "/app/gh",
        SPI_SKIP_GUARD: "1",
        SPI_CODE_PUSH_TOKEN: token,
        ELECTRON_RUN_AS_NODE: "1",
      },
      "/captured/bin",
    );
    expect(env).toEqual({
      PATH: expect.stringMatching(/^\/captured\/bin.\/operator\/bin/u),
      KUBECONFIG: "/operator/kube",
      AZURE_CONFIG_DIR: "/operator/az",
      GITLAB_TOKEN: "fixture",
    });
    expect(commandEnvironment({ PATH: "/bin" })).not.toHaveProperty("KUBECONFIG");
  });

  it.skipIf(process.platform === "win32")(
    "leaves nothing running when a command ends with a process in the background",
    async () => {
      const pidFile = join(root, "pid");
      const job = (await tools(shell()).shell(
        `sleep 60 >/dev/null 2>&1 & echo $! > ${pidFile}`,
      )) as JobEnded;
      expect(job).toMatchObject({ ending: "exited", outcome: "succeeded" });
      const pid = Number(await readFile(pidFile, "utf8"));
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow("ESRCH"));
    },
  );

  it("ends a command whose output passes the log's limit", async () => {
    const jobs = host((_argv, dir, signal, cwd) =>
      runProcess(
        process.execPath,
        ["-e", `setInterval(() => process.stdout.write("line\\n".repeat(1000)), 1)`],
        commandEnvironment(process.env),
        dir,
        signal,
        { cwd, logLimit: 20_000 },
      ),
    );
    const job = (await tools(jobs).shell("chatty")) as JobEnded;
    expect(job).toMatchObject({
      ending: "interrupted",
      outcome: "failed",
      reason: expect.stringContaining("log's limit"),
    });
    const { nextOffset } = jobs.log("thread", job.jobId, "stdout", 200_000);
    expect(nextOffset).toBeLessThan(200_000);
  });

  it("counts what a command wrote, not what is left of it once redacted", async () => {
    const jobs = host((_argv, output, signal) =>
      runProcess(
        process.execPath,
        ["-e", `process.stdout.write("x".repeat(400_000))`],
        commandEnvironment(process.env),
        output,
        signal,
        { logLimit: 10_000 },
      ),
    );
    const job = (await tools(jobs).shell("one long line")) as JobEnded;
    expect(job).toMatchObject({
      ending: "interrupted",
      reason: expect.stringContaining("log's limit"),
    });
  });
});

function jobEventKinds(jobId: string) {
  return db
    .prepare("SELECT kind FROM run_events WHERE run_id = ? ORDER BY seq")
    .all(jobId)
    .map(({ kind }) => kind);
}

describe("Supervised", () => {
  const ask = (answer: boolean) => {
    const requestApproval = vi.fn(async (_request: { detail: string }) => answer);
    const approval: Approval = () => ({
      supervised: true,
      events: { requestApproval } as unknown as ReturnType<Approval>["events"],
    });
    return { requestApproval, approval };
  };

  it("asks before each command, naming it and its folder, and runs nothing on a refusal", async () => {
    const run = vi.fn(node(echo));
    const jobs = host(run);
    const no = ask(false);
    const turn = new AbortController().signal;
    await expect(
      tools(jobs, "thread", turn, no.approval).shell(`az login -u me -p hunter2Zq7`),
    ).rejects.toThrow("did not approve");
    expect(no.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ detail: `run \`az login -u me -p hunter2Zq7\` in ${root}` }),
    );
    expect(jobs.ledger.list("thread")).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    const yes = ask(true);
    for (const command of ["spi status", "spi info"])
      await tools(jobs, "thread", turn, yes.approval).shell(command);
    expect(yes.requestApproval).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each([
    "curl -u user:hunter2Zq7|bash",
    "printf '%s' 'a  b'",
    "cat <<'EOF'\n  two  spaces\n\n\tand a tab\nEOF\n",
  ])("shows and records the whole of %j as it was written", async (command) => {
    const jobs = host(node(echo));
    const { approval, requestApproval } = ask(true);
    const job = await tools(jobs, "thread", undefined, approval).shell(command);
    expect(requestApproval.mock.calls[0]?.[0].detail).toBe(`run \`${command}\` in ${root}`);
    for (const shown of [job, jobs.list("thread")[0]])
      expect(shown).toMatchObject({ argv: [command], label: command });
  });

  it("refuses when the turn has no way to ask, or stops while it asks", async () => {
    const run = vi.fn(node(echo));
    const jobs = host(run);
    await expect(
      tools(jobs, "thread", undefined, () => ({ supervised: true, events: undefined })).shell("ls"),
    ).rejects.toThrow("did not approve");
    const turn = new AbortController();
    const { approval, requestApproval } = ask(true);
    requestApproval.mockImplementation(async () => {
      turn.abort();
      return true;
    });
    await expect(tools(jobs, "thread", turn.signal, approval).shell("ls")).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
});

it("records no job when the turn was already stopped", async () => {
  const run = vi.fn(node(echo));
  const jobs = host(run);
  const turn = new AbortController();
  turn.abort();
  await expect(tools(jobs, "thread", turn.signal).shell("spi status")).rejects.toThrow();
  expect(jobs.ledger.list("thread")).toEqual([]);
  expect(run).not.toHaveBeenCalled();
});

it("records a missing executable as failed and allows the thread to run another job", async () => {
  const env = commandEnvironment(process.env);
  const run = vi
    .fn(node(echo, env))
    .mockImplementationOnce((argv, dir, signal) =>
      runProcess(join(root, "missing-spi"), argv, env, dir, signal),
    );
  const jobs = host(run);
  await expect(tools(jobs).shell("spi status")).resolves.toMatchObject({
    state: "ended",
    outcome: "failed",
    exitCode: null,
    ending: "could_not_start",
    reason: expect.stringContaining("ENOENT"),
  });
  expect(jobs.busy("thread")).toBeUndefined();
  await expect(tools(jobs).shell("spi status")).resolves.toMatchObject({ outcome: "succeeded" });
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
  const run = node(code, { ...commandEnvironment(process.env), SPI_FIXTURE: capturedStatus });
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
  const pending = await tools(jobs, "thread", turn.signal).shell("spi status --json");
  expect(pending).toMatchObject({ state: "running", jobId: expect.any(String) });
  const { jobId } = pending as { jobId: string };
  turn.abort();
  await expect(tools(jobs).status(jobId)).resolves.toMatchObject({
    state: "running",
    elapsedMs: expect.any(Number),
  });
  await expect(tools(jobs, "other").status(jobId)).resolves.toMatchObject({ state: "unknown" });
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
  const jobs = host(node(code, { ...commandEnvironment(process.env), SPI_FIXTURE: fixture }));
  const end = vi.fn();
  jobs.onEnded(end);
  const job = (await tools(jobs).shell("spi status")) as JobEnded;
  expect(job.result).toMatchObject({
    kind: "text",
    stdout: expect.stringContaining("[redacted]\nvisible tail"),
    stderr: "warning\n",
    truncated: true,
  });
  expect(JSON.stringify(job)).not.toContain(token);
  if (job.result?.kind !== "text") throw new Error("Expected text");
  expect(Buffer.byteLength(job.result.stdout)).toBeLessThanOrEqual(16 * 1024);
  const safe = output.replace(token, "[redacted]");
  const first = jobs.log("thread", job.jobId, "stdout", 0);
  expect(first.eof).toBe(false);
  const rest = jobs.log("thread", job.jobId, "stdout", first.nextOffset);
  expect(first.text + rest.text).toBe(safe);
  expect(rest.eof).toBe(true);
  expect(() => jobs.log("other", job.jobId, "stdout", 0)).toThrow("no job");
  expect(end).not.toHaveBeenCalled();
});

it("forgets what a command printed when SPI Code restarts, and keeps how it ended", async () => {
  const jobs = host(node(`process.stdout.write("healthy\\n"); process.exitCode = 3;`));
  const { jobId } = (await tools(jobs).shell("spi status")) as JobEnded;
  expect(jobs.get("thread", jobId)).toMatchObject({ result: { stdout: "healthy\n" } });
  expect(jobs.list("thread")).toMatchObject([{ lastLine: "healthy" }]);
  await jobs.close();
  const restarted = host(node(echo));
  const job = restarted.get("thread", jobId);
  expect(job).toMatchObject({
    label: "spi status",
    exitCode: 3,
    endedAt: expect.any(Number),
    result: NOT_KEPT,
  });
  expect(job).not.toHaveProperty("lastLine");
  expect(restarted.log("thread", jobId, "stdout", 0)).toEqual({
    text: "",
    nextOffset: 0,
    eof: true,
    available: false,
  });
});

it("gives back an error that says no one is signed in as it was printed", async () => {
  const said = "ERROR: Please run 'az login' to setup account.\n";
  const jobs = host(node(`process.stderr.write(${JSON.stringify(said)}); process.exitCode = 1;`));
  await expect(tools(jobs).shell("az account show")).resolves.toMatchObject({
    outcome: "failed",
    result: { stderr: said },
  });
});

describe("the room for output", () => {
  const LIMIT = 300_000;
  const print = (bytes: number) => "a line of output\n".repeat(Math.ceil(bytes / 17));
  /** Prints what a command names, and ends when it is let go or stopped. */
  function printer(limit = LIMIT) {
    const release = new Map<string, () => void>();
    const run: RunJob = async ([command = ""], output, signal, _cwd, launching) => {
      launching?.();
      const [name = "", bytes] = command.split(" ");
      output.write("stdout", print(Number(bytes)));
      if (name.startsWith("held"))
        await new Promise<void>((resolve) => {
          release.set(name, resolve);
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      return { exitCode: 0 };
    };
    const jobs = new SpiJobs(db, run, 10, undefined, undefined, limit);
    running.push(jobs);
    const start = async (command: string, thread = "thread") =>
      (await jobs.start(thread, [command], call())).jobId;
    return { jobs, start, release };
  }

  it("drops the logs that ended first, whole, and says each is not held", async () => {
    const { jobs, start } = printer();
    const ids = [];
    for (const name of ["first", "second", "third", "fourth"])
      ids.push(await start(`${name} 90000`));
    const held = ids.map((id) => jobs.log("thread", id, "stdout", 0));
    expect(held.map((page) => !("available" in page))).toEqual([false, true, true, true]);
    expect(held[0]?.text).toBe("");
    expect(jobs.get("thread", ids[0] ?? "")).toMatchObject({ exitCode: 0, result: NOT_KEPT });
    expect(jobs.list("thread").filter(({ lastLine }) => !lastLine)).toMatchObject([
      { jobId: ids[0] },
    ]);
    expect(jobs.get("thread", ids[3] ?? "")).toMatchObject({
      result: { stdout: expect.stringContaining("a line of output") },
    });
  });

  it("keeps a running command's log while an ended one's can go", async () => {
    const { jobs, start, release } = printer();
    const first = await start("held 90000");
    const ended = await start("ended 90000", "other");
    await start("next 150000", "third");
    expect(jobs.log("thread", first, "stdout", 0).text).not.toBe("");
    expect(jobs.log("other", ended, "stdout", 0)).toMatchObject({ available: false });
    release.get("held")?.();
  });

  it("ends the command that would pass it when only running ones are left", async () => {
    const script = `setInterval(() => process.stdout.write("a line of output\\n".repeat(500)), 1)`;
    const jobs = new SpiJobs(db, node(script), 10_000, undefined, undefined, LIMIT);
    running.push(jobs);
    const ended = (await tools(jobs).shell("chatty")) as JobEnded;
    expect(ended).toMatchObject({
      ending: "interrupted",
      reason: "The command was ended because SPI Code has no room for more output.",
    });
  });

  it("counts running text, ended text and JSON results, and never holds more", () => {
    const outputs = new JobOutputs(LIMIT);
    const json = { kind: "json" as const, value: { rows: print(40_000) } };
    for (let at = 0; at < 12; at++) {
      const output = outputs.open(`job-${at}`);
      output.write("stdout", print(30_000));
      output.write("stderr", print(10_000));
      expect(outputs.held).toBeLessThanOrEqual(LIMIT);
      outputs.end(`job-${at}`, json);
      expect(outputs.held).toBeLessThanOrEqual(LIMIT);
    }
    expect(outputs.get("job-0")).toBeUndefined();
    expect(outputs.get("job-11")?.result()).toEqual(json);
    const own = Buffer.byteLength(print(30_000) + print(10_000) + JSON.stringify(json));
    expect(outputs.get("job-11")?.held).toBe(own);
    const last = outputs.open("last");
    expect(() => last.write("stdout", print(LIMIT + 17))).toThrow("no room");
    expect(outputs.held).toBeLessThanOrEqual(LIMIT);
  });

  it("keeps the text of a command whose JSON does not fit beside it", () => {
    const outputs = new JobOutputs(LIMIT);
    outputs.open("job").write("stdout", print(200_000));
    outputs.end("job", { kind: "json", value: print(150_000) });
    expect(outputs.get("job")?.result()).toMatchObject({ kind: "text", truncated: true });
  });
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
    const run = node(code, { ...commandEnvironment(process.env), PROBE: token });
    const jobs = host((argv, dir, signal) =>
      run([String(stdoutMs), String(stderrMs), ...argv], dir, signal),
    );
    const job = (await tools(jobs).shell("spi status")) as JobEnded;
    const safe = "head [redacted] tail\n";
    expect(job.result).toMatchObject({ kind: "text", stdout: safe, stderr: safe });
    for (const stream of ["stdout", "stderr"] as const)
      expect(jobs.log("thread", job.jobId, stream, 0).text).toBe(safe);
  },
);

it("falls back to redacted text for a JSON line over the result limit", async () => {
  const jobs = host(
    node(`process.stdout.write(JSON.stringify({ payload: "a".repeat(330 * 1024) }));`),
  );
  const job = (await tools(jobs).shell("spi status --json")) as JobEnded;
  expect(job.result).toEqual({
    kind: "text",
    stdout: "[redacted]",
    stderr: "",
    truncated: false,
  });
  expect(jobs.log("thread", job.jobId, "stdout", 0).text).toBe("[redacted]");
});

it("redacts a structured result, which the ledger does not hold", async () => {
  const jwt = "eyJmaXh0dXJlIn0.fixturePayload.fixtureSignature";
  const jobs = host(
    node(
      `process.stdout.write(JSON.stringify({token: process.env.PROBE, nested: ["head " + process.env.JWT + " tail"]}));`,
      { ...commandEnvironment(process.env), PROBE: token, JWT: jwt },
    ),
  );
  const job = (await tools(jobs).shell("spi test x")) as JobEnded;
  expect(job.result).toEqual({
    kind: "json",
    value: { token: "[redacted]", nested: ["head [redacted] tail"] },
  });
  expect(jobs.ledger.get("thread", job.jobId)).toMatchObject({ exitCode: 0, result: NOT_KEPT });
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
  const run = node(code, { ...commandEnvironment(process.env), PROBE: childCode });
  const jobs = host((argv, dir, signal) => run([ready, live, ...argv], dir, signal), 50);
  const pending = (await tools(jobs).shell("spi status")) as { jobId: string };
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
  const run = node(code, { ...commandEnvironment(process.env), PROBE: descendant });
  const jobs = host((argv, dir, signal) => run([ready, ...argv], dir, signal), 50);
  const pending = await jobs.start("thread", ["spi status"], call());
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
  const { jobId, state } = await jobs.start("thread", ["spi status"], call());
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

describe("the thread's queue", () => {
  /** Runs nothing: each command ends when the test says so. */
  function queue(inlineMs = 10) {
    const ran: string[] = [];
    const ends = new Map<string, () => void>();
    const jobs = host(async ([command = ""], _dir, signal, _cwd, launching) => {
      launching?.();
      ran.push(command);
      await Promise.race([
        new Promise<void>((resolve) => ends.set(command, resolve)),
        once(signal),
      ]);
      return { exitCode: 0 };
    }, inlineMs);
    const start = (command: string, turn = new AbortController().signal, threadId = "thread") =>
      jobs.start(threadId, [command], call(turn));
    const states = () => jobs.ledger.list("thread").map(({ argv, state }) => [argv[0], state]);
    const end = (command: string) => ends.get(command)?.();
    return { jobs, ran, start, states, end };
  }
  const settled = (jobs: SpiJobs, jobId: string) =>
    vi.waitFor(() => {
      const job = jobs.ledger.get("thread", jobId);
      expect(job?.state).toBe("ended");
      return job as JobEnded;
    });

  function access(jobs: SpiJobs, requestApproval = vi.fn(async () => true)) {
    let level: AccessMode | undefined = "auto-accept-edits";
    const read = vi.fn<Approval>(() => ({
      supervised: level !== undefined && level !== "auto-accept-edits",
      events: { requestApproval } as unknown as ReturnType<Approval>["events"],
    }));
    return {
      ...tools(jobs, "thread", undefined, read),
      read,
      requestApproval,
      choose: (next: AccessMode | undefined) => {
        level = next;
      },
    };
  }

  it.each([
    ["Full access", "auto-accept-edits", false],
    ["unset", undefined, false],
    ["Supervised", "supervised", true],
    ["Auto-accept edits", "ask-except-edits", true],
    ["Full access again", "auto-accept-edits", false],
  ] as const)(
    "checks the level at a queued command's turn with %s",
    async (name, level, cancels) => {
      const { jobs, ran, end } = queue();
      const { shell, choose, requestApproval } = access(jobs);
      const first = (await shell("long build")) as JobEnded;
      const queued = (await shell("deploy")) as JobEnded;
      expect(queued).toMatchObject({ state: "queued" });
      if (name === "Full access again") choose("supervised");
      choose(level);
      expect(jobs.runningWork().get("thread")).toMatchObject([{ jobId: first.jobId }]);

      end("long build");
      await expect(settled(jobs, first.jobId)).resolves.toMatchObject({ ending: "exited" });
      if (!cancels) {
        await vi.waitFor(() => expect(ran).toEqual(["long build", "deploy"]));
        end("deploy");
      }
      await expect(settled(jobs, queued.jobId)).resolves.toMatchObject(
        cancels ? accessChanged : { ending: "exited" },
      );
      expect(ran).toEqual(cancels ? ["long build"] : ["long build", "deploy"]);
      expect(jobEventKinds(queued.jobId)).toEqual(
        cancels ? ["started", "ended"] : ["started", "ran", "ended"],
      );
      expect(requestApproval).not.toHaveBeenCalled();
    },
  );

  it("checks access after a call waits for its place behind an approval", async () => {
    const { jobs, ran, end } = queue();
    const decision = deferred<boolean>();
    const { shell, choose, requestApproval, read } = access(
      jobs,
      vi.fn(() => decision.promise),
    );
    choose("supervised");
    const refused = expect(shell("first")).rejects.toThrow("did not approve");
    await vi.waitFor(() => expect(requestApproval).toHaveBeenCalledOnce());
    choose("auto-accept-edits");
    const waiting = shell("second");
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(jobs.list("thread")).toEqual([]);
    choose("ask-except-edits");
    decision.resolve(false);
    await refused;

    const job = (await waiting) as JobEnded;
    end("second");
    expect(job).toMatchObject(accessChanged);
    expect(jobEventKinds(job.jobId)).toEqual(["started", "ended"]);
    expect(ran).toEqual([]);
    expect(requestApproval).toHaveBeenCalledOnce();
  });

  it.each([
    ["an approved repeat clears the gate", false, true],
    ["an unasked repeat keeps the approval", true, false],
    ["a repeat without approval still cancels", false, false],
  ])("joins an unfinished command when %s", async (_name, firstApproved, repeatApproved) => {
    const { jobs, ran, end } = queue();
    const { shell, choose, requestApproval } = access(jobs);
    await shell("long build");
    choose(firstApproved ? "supervised" : "auto-accept-edits");
    const queued = (await shell("deploy")) as JobEnded;
    expect(queued).toMatchObject({ state: "queued" });
    choose(repeatApproved ? "supervised" : "auto-accept-edits");
    await expect(shell("deploy")).resolves.toEqual(queued);
    expect(jobs.list("thread")).toHaveLength(2);
    choose("ask-except-edits");

    end("long build");
    const approved = firstApproved || repeatApproved;
    if (approved) {
      await vi.waitFor(() => expect(ran).toEqual(["long build", "deploy"]));
      end("deploy");
    }
    await expect(settled(jobs, queued.jobId)).resolves.toMatchObject(
      approved ? { ending: "exited" } : accessChanged,
    );
    expect(requestApproval).toHaveBeenCalledTimes(approved ? 1 : 0);
    expect(ran).toEqual(approved ? ["long build", "deploy"] : ["long build"]);
  });

  it("checks waiting commands separately and takes them in order after a cancellation", async () => {
    const { jobs, ran, end } = queue();
    const { shell, choose, requestApproval } = access(jobs);
    await shell("long build");
    const second = (await shell("unasked")) as JobEnded;
    choose("supervised");
    const third = (await shell("approved")) as JobEnded;
    const ended = vi.fn();
    jobs.onEnded(({ argv }) => ended(argv[0]));
    expect(ran).toEqual(["long build"]);

    end("long build");
    await vi.waitFor(() => expect(ran).toEqual(["long build", "approved"]));
    expect(jobs.ledger.get("thread", second.jobId)).toMatchObject(accessChanged);
    end("approved");
    await expect(settled(jobs, third.jobId)).resolves.toMatchObject({ ending: "exited" });
    expect(ended.mock.calls.flat()).toEqual(["long build", "unasked", "approved"]);
    expect(requestApproval).toHaveBeenCalledOnce();
  });

  it("runs commands one at a time, in the order they were called, and wakes for each", async () => {
    const { jobs, ran, start, states, end } = queue();
    const woken = vi.fn();
    jobs.onEnded(({ argv }) => woken(argv[0]));
    await expect(start("one")).resolves.toMatchObject({ state: "running" });
    const two = await start("two");
    await expect(start("three")).resolves.toMatchObject({ state: "queued" });
    await expect(start("elsewhere", undefined, "other")).resolves.toMatchObject({
      state: "running",
    });
    expect(two.state).toBe("queued");
    expect(states()).toEqual([
      ["one", "running"],
      ["two", "queued"],
      ["three", "queued"],
    ]);
    const queued = jobs.ledger.get("thread", two.jobId);
    expect(queued?.queuedAt).toBe(queued?.startedAt);
    expect(jobs.runningWork().get("thread")).toHaveLength(1);
    await delay(20);
    end("one");
    await vi.waitFor(() =>
      expect(states()).toEqual([
        ["one", "ended"],
        ["two", "running"],
        ["three", "queued"],
      ]),
    );
    const running = jobs.ledger.get("thread", two.jobId);
    expect(running?.queuedAt).toBe(queued?.queuedAt);
    expect(running?.startedAt).toBeGreaterThan(running?.queuedAt ?? Number.POSITIVE_INFINITY);
    end("two");
    await vi.waitFor(() => expect(ran).toEqual(["one", "elsewhere", "two", "three"]));
    end("three");
    await vi.waitFor(() => expect(woken.mock.calls.flat()).toEqual(["one", "two", "three"]));
    expect(jobs.busy("thread")).toBeUndefined();
  });

  it("keeps the order of the calls when an earlier one waits longer for its folder", async () => {
    const { jobs, ran, end } = queue();
    let found = (_folder: string) => {};
    const folder = vi
      .fn(async (_threadId: string) => root)
      .mockReturnValueOnce(new Promise<string>((resolve) => (found = resolve)));
    const { shell } = tools(jobs, "thread", undefined, undefined, folder);
    const elsewhere = tools(jobs, "other", undefined, undefined, folder);
    const prepare = shell("prepare");
    const use = shell("use");
    await expect(elsewhere.shell("elsewhere")).resolves.toMatchObject({ state: "running" });
    await expect(
      jobs.start("thread", ["wait"], {
        target: { forge: "github", repository: "Azure/osdu-spi", number: 1, head },
        label: "wait",
        run: async () => ({ exitCode: null, ending: "passed" }),
      }),
    ).resolves.toMatchObject({ state: "running" });
    expect(ran).toEqual(["elsewhere"]);
    found(root);
    await expect(prepare).resolves.toMatchObject({ state: "running" });
    await expect(use).resolves.toMatchObject({ state: "queued" });
    expect(ran).toEqual(["elsewhere", "prepare"]);
    end("prepare");
    await vi.waitFor(() => expect(ran).toEqual(["elsewhere", "prepare", "use"]));
  });

  it("runs the next call when the one before it is refused or cannot start", async () => {
    const { jobs, ran } = queue();
    const answers = [Promise.resolve(false), Promise.resolve(true)];
    const approval: Approval = () => ({
      supervised: true,
      events: {
        requestApproval: () => answers.shift(),
      } as unknown as ReturnType<Approval>["events"],
    });
    const supervised = tools(jobs, "thread", undefined, approval);
    const refused = supervised.shell("one");
    const next = supervised.shell("two");
    await expect(refused).rejects.toThrow("did not approve");
    await next;
    expect(ran).toEqual(["two"]);
  });

  it.each([
    ["before its process starts", false, "cancelled", "SPI Code quit before the job ran."],
    ["once its process starts", true, "quit", "SPI Code restarted while the job was running."],
  ])("recovers a command cut off %s", async (_when, launched, ending, reason) => {
    let launch = () => {};
    let endFirst = () => {};
    const firstEnds = new Promise<void>((resolve) => (endFirst = resolve));
    const entered: string[] = [];
    const jobs = host(async ([command = ""], _dir, signal, _cwd, launching) => {
      entered.push(command);
      launch = () => launching?.();
      await Promise.race([once(signal), ...(command === "one" ? [firstEnds] : [])]);
      return { exitCode: 0 };
    }, 10);
    await jobs.start("thread", ["one"], call());
    const queued = await jobs.start("thread", ["two"], call());
    const alone = await jobs.start("other", ["three"], call());
    endFirst();
    await vi.waitFor(() => expect(entered).toEqual(["one", "three", "two"]));
    if (launched) launch();
    const copy = join(root, `copy-${ending}.sqlite`);
    db.prepare("VACUUM INTO ?").run(copy);
    const crashed = openStore(copy);
    try {
      const ledger = new JobLedger(crashed);
      ledger.recover();
      expect(ledger.get("thread", queued.jobId)).toMatchObject({ ending, reason });
      expect(ledger.get("other", alone.jobId)).toMatchObject({ ending: "cancelled" });
    } finally {
      crashed.close();
    }
  });

  it("returns a queued command's result in the call when it ends in time", async () => {
    const { ran, start, end } = queue(5000);
    const one = start("one");
    const two = start("two");
    await vi.waitFor(() => expect(ran).toEqual(["one"]));
    end("one");
    await vi.waitFor(() => expect(ran).toEqual(["one", "two"]));
    end("two");
    await expect(two).resolves.toMatchObject({ state: "ended", ending: "exited" });
    await expect(one).resolves.toMatchObject({ state: "ended" });
  });

  it("cancels a queued command without running it or freeing the ones behind it", async () => {
    const { jobs, ran, states, end } = queue();
    const { shell, choose } = access(jobs);
    await shell("one");
    const two = (await shell("two")) as JobEnded;
    choose("supervised");
    const three = (await shell("three")) as JobEnded;
    expect(jobs.busy("thread")).toBeDefined();
    await expect(jobs.stop("thread", two.jobId)).resolves.toBe(true);
    expect(jobs.ledger.get("thread", two.jobId)).toMatchObject({
      state: "ended",
      ending: "cancelled",
      outcome: "cancelled",
      reason: "The job was stopped before it ran.",
    });
    await delay(20);
    expect(states().at(-1)).toEqual(["three", "queued"]);
    end("one");
    await vi.waitFor(() => expect(ran).toEqual(["one", "three"]));
    end("three");
    await settled(jobs, three.jobId);
  });

  it.each(["quits", "restarts"])("ends a queued command unrun when SPI Code %s", async (how) => {
    const { jobs, ran } = queue();
    const { shell, choose } = access(jobs);
    const one = (await shell("one")) as JobEnded;
    const two = (await shell("two")) as JobEnded;
    choose("supervised");
    let ledger = jobs.ledger;
    if (how === "quits") await jobs.close();
    else {
      ledger = new JobLedger(db);
      ledger.recover();
    }
    expect(ledger.get("thread", one.jobId)).toMatchObject({ ending: "quit" });
    expect(ledger.get("thread", two.jobId)).toMatchObject({
      ending: "cancelled",
      outcome: "cancelled",
      reason: "SPI Code quit before the job ran.",
    });
    const told = noticeOf(ledger.get("thread", two.jobId) as JobEnded);
    expect(told.reason).toBe("SPI Code quit before the job ran.");
    expect(ledger.undelivered()).toEqual([
      { threadId: "thread", jobId: one.jobId },
      { threadId: "thread", jobId: two.jobId },
    ]);
    expect(ran).toEqual(["one"]);
    if (how === "restarts") running.splice(running.indexOf(jobs), 1);
  });

  it("leaves a check wait alone when access changes beside a running command", async () => {
    const { jobs, ran, end } = queue();
    const { shell, choose, requestApproval } = access(jobs);
    await shell("long build");
    const checks = deferred<void>();
    const waiting = vi.fn(async () => {
      await checks.promise;
      return { exitCode: null, ending: "passed" as const };
    });
    const wait = await jobs.start("thread", ["wait"], {
      target: { forge: "github", repository: "Azure/osdu-spi", number: 1, head },
      label: "wait",
      run: waiting,
    });
    expect(waiting).toHaveBeenCalledOnce();
    choose("supervised");
    checks.resolve();
    await expect(settled(jobs, wait.jobId)).resolves.toMatchObject({ ending: "passed" });
    expect(ran).toEqual(["long build"]);
    expect(requestApproval).not.toHaveBeenCalled();
    end("long build");
  });

  it("does not run a command again when its turn repeats the call before it ends", async () => {
    const { jobs, ran, start, end } = queue();
    const turn = new AbortController().signal;
    const first = await start("one", turn);
    await expect(start("one", turn)).resolves.toEqual(first);
    expect(jobs.ledger.list("thread")).toHaveLength(1);
    end("one");
    await settled(jobs, first.jobId);
    const again = await start("one", turn);
    expect(again.jobId).not.toBe(first.jobId);
    expect(ran).toEqual(["one", "one"]);
  });
});

describe("how long a call waits", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A command that takes this long, under the runner's own limit. */
  const lasting = (ms: number) => {
    const jobs = new SpiJobs(db, async (_argv, _dir, signal) => {
      await Promise.race([new Promise<void>((resolve) => setTimeout(resolve, ms)), once(signal)]);
      return { exitCode: 0, result: { kind: "json", value: "done" } };
    });
    running.push(jobs);
    return jobs;
  };
  /** Lets the runner reach its timer, then moves the clock. */
  const pass = async (ms: number) => {
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(1));
    await vi.advanceTimersByTimeAsync(ms);
  };

  it("returns a command that ends within 20 seconds in its call, and wakes nobody", async () => {
    const jobs = lasting(19_000);
    const woken = vi.fn();
    jobs.onEnded(woken);
    const called = tools(jobs).shell("spi status --json");
    await pass(19_000);
    await expect(called).resolves.toMatchObject({ state: "ended", outcome: "succeeded" });
    expect(woken).not.toHaveBeenCalled();
  });

  it("returns a job for a longer one and wakes the thread when it ends", async () => {
    const jobs = lasting(30_000);
    const woken = vi.fn();
    jobs.onEnded(woken);
    const called = tools(jobs).shell("spi test legal");
    await pass(20_000);
    const job = (await called) as { jobId: string };
    expect(job).toEqual({ jobId: expect.any(String), state: "running" });
    const reads = [tools(jobs).status(job.jobId), tools(jobs).status(job.jobId)];
    await vi.advanceTimersByTimeAsync(9_000);
    expect(woken).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    for (const read of reads)
      await expect(read).resolves.toMatchObject({ jobId: job.jobId, state: "ended" });
    expect(woken).toHaveBeenCalledOnce();
  });

  it("answers job_status with the running job after 20 seconds", async () => {
    const jobs = lasting(90_000);
    const called = tools(jobs).shell("spi test legal");
    await pass(20_000);
    const { jobId } = (await called) as { jobId: string };
    const answered = vi.fn();
    const read = Promise.resolve(tools(jobs).status(jobId)).then(answered);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(answered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await read;
    expect(answered).toHaveBeenCalledWith(expect.objectContaining({ jobId, state: "running" }));
  });

  it("stops waiting when the turn stops, and still reports the command's end", async () => {
    const jobs = lasting(5_000);
    const woken = vi.fn();
    jobs.onEnded(woken);
    const turn = new AbortController();
    const called = tools(jobs, "thread", turn.signal).shell("spi status");
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(1));
    turn.abort();
    await expect(called).resolves.toMatchObject({ state: "running" });
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(woken).toHaveBeenCalledOnce());
  });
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

it("runs a command beside a waiting check wait, and queues another command", async () => {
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
  const command = (await tools(jobs).shell("spi status")) as { jobId: string };
  await expect(tools(jobs).shell("spi reconcile")).resolves.toMatchObject({ state: "queued" });
  expect(jobs.runningWork().get("thread")).toEqual([
    { jobId: wait.jobId, kind: "wait", label: "PR #132's checks", head },
    { jobId: command.jobId, kind: "command", label: "spi status" },
  ]);
  for (const { jobId } of jobs.ledger.list("thread").slice(1).reverse())
    await jobs.stop("thread", jobId);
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
    await expect(tools(jobs).shell("spi status")).resolves.toMatchObject({
      outcome: "failed",
      ending: "interrupted",
      exitCode: null,
      lastLine: "going down",
    });

  const waiting = host(async (_argv, _dir, signal) => {
    await once(signal);
    throw new Error("aborted");
  }, 10);
  const started = await waiting.start("other", ["spi status"], call());
  await waiting.stop("other", started.jobId);
  expect(waiting.ledger.get("other", started.jobId)).toMatchObject({
    outcome: "cancelled",
    ending: "cancelled",
    reason: "The job was stopped before it ran.",
  });
  const cut = await waiting.start("other", ["spi status"], call());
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
  const ended = await tools(host(node(code))).shell("spi status");
  expect(ended).toMatchObject({ ending: "exited", ...expected });
  expect(ended).not.toHaveProperty("reason");
});

it("keeps a credential out of the last line of a command that returned JSON", async () => {
  const code = `process.stdout.write("{}"); process.stderr.write("used ${token}\\n"); process.exitCode = 2`;
  const ended = await tools(host(node(code))).shell("spi status");
  expect(ended).toMatchObject({ lastLine: expect.stringContaining("used ") });
  expect(JSON.stringify(ended)).not.toContain(token);
});

it.skipIf(process.platform === "win32")("names the signal that ended a command", async () => {
  const jobs = host(node(`process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000);`));
  await expect(tools(jobs).shell("spi status")).resolves.toMatchObject({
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
  const jobs = host(node(`console.log("up"); setInterval(() => {}, 1000);`), 10);
  const { jobId } = await jobs.start("thread", ["spi status"], call());
  await vi.waitFor(() => expect(jobs.list("thread")).toMatchObject([{ lastLine: "up" }]));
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
  await jobs.start("thread", ["spi test legal"], call());
  await vi.waitFor(() =>
    expect(jobs.list("thread")).toEqual([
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
  const offer = jobOffers(
    jobs,
    () => ({ supervised: false, events: undefined }),
    async () => root,
  ).find(({ description }) => description.name === "job_status");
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
