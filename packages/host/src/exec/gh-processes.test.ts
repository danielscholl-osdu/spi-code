// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, win32 } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { PhaseIntent } from "@spi-code/contracts";
import { type Exec, type ExecOptions, Gh, Glab } from "@spi-code/core";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { sendCredential } from "../../test/send-credential.js";
import { observePhaseMerge } from "../cards/merge-pr-reconcile.js";
import { sendMergePr } from "../cards/merge-pr-send.js";
import { ghAuthToken } from "../env/shell-environment.js";
import { glabEnv, glabScopes } from "../setup/status.js";
import { GH_LIMIT, type GhProcessMessage, glabWithoutGit, onGhProcess } from "./gh-processes.js";
import { HostExec, type HostExecLog } from "./host-exec.js";
import { readSendCredential, SendCredential } from "./send-credential.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const windows = process.platform === "win32";
const PROCESS_WAIT = { timeout: 15_000 };
const FULL = "gh did not start: 68 gh commands have not finished.";

// Never the real gh or glab: Node under their names, which runs this before it looks at its arguments.
const REFRESH = `
const fs = require("node:fs");
const { dir, bytes } = JSON.parse(process.env.GH_FIXTURE);
const mark = (name, text) => {
  fs.writeFileSync(dir + "/part-" + process.pid, text);
  fs.renameSync(dir + "/part-" + process.pid, dir + "/" + name + "-" + process.pid);
};
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
const { GH_HOST, GH_TOKEN, GH_DEBUG, GLAB_DEBUG, GLAB_DEBUG_HTTP, DEBUG, GLAB_IS_OAUTH2 } = process.env;
mark("exchanged", JSON.stringify({ cwd: process.cwd(), GH_HOST, GH_TOKEN, GH_DEBUG, GLAB_DEBUG, GLAB_DEBUG_HTTP, DEBUG, GLAB_IS_OAUTH2 }));
const end = Date.now() + 60000;
while (!fs.existsSync(dir + "/go") && Date.now() < end) pause();
const chunk = Buffer.alloc(65536, "x");
for (let left = bytes; left > 0; ) {
  try {
    left -= fs.writeSync(1, chunk);
  } catch (error) {
    if (error.code !== "EAGAIN") throw error;
    pause();
  }
}
mark("stored", "");
process.exit(0);
`;

// Colours and indents a pipe when gh 2.108 and glab 1.140 do, with the bytes their own code prints.
const COLOUR = `
const { env, argv, argv0 } = process;
const glab = require("node:path").basename(argv0).startsWith("glab");
const terminal = !glab && Boolean(env.GH_FORCE_TTY);
const forced = !["", "0", undefined].includes(env.CLICOLOR_FORCE);
const on = glab
  ? (env.GLAB_COLOR || env.CONFIG_COLOR) === "always"
  : terminal ? !env.NO_COLOR && env.CLICOLOR !== "0" : forced;
const [open, close] = glab ? ["\\x1b[1m", "\\x1b[0m"] : ["\\x1b[1;37m", "\\x1b[m"];
if (argv.includes("merge")) {
  if (terminal) console.error((on ? open + "✓" + close : "✓") + " Merged pull request org/repo#7 (Sync)");
  process.exit(0);
}
const answer = env.ANSWER || (argv.includes("graphql") ? '{"data":{"id":"p"}}' : '{"id":"p"}');
const body = JSON.stringify(JSON.parse(answer), null, terminal && argv.includes("--jq") ? 2 : 0);
console.log(on ? body.replace(/[{}:,]/g, (mark) => open + mark + close) : body);
process.exit(0);
`;

let bin = "";
beforeAll(async () => {
  bin = await mkdtemp(join(tmpdir(), "spi-gh-bin-"));
  await writeFile(join(bin, "refresh.cjs"), REFRESH);
  await writeFile(join(bin, "colour.cjs"), COLOUR);
  if (windows) {
    await copyFile(process.execPath, join(bin, "gh.exe"));
    await link(join(bin, "gh.exe"), join(bin, "glab.exe"));
  } else for (const tool of ["gh", "glab"]) await symlink(process.execPath, join(bin, tool));
}, 60_000);
afterAll(() => rm(bin, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));

const directories: string[] = [];
const messages: GhProcessMessage[] = [];
const active = () => messages.filter((m) => !m.ended).length * 2 - messages.length;
beforeEach(() => onGhProcess((message) => messages.push(message)));
afterEach(async () => {
  vi.useRealTimers();
  for (const dir of directories) await writeFile(join(dir, "go"), "");
  await vi.waitFor(() => expect(active()).toBe(0), PROCESS_WAIT);
  onGhProcess(undefined);
  messages.length = 0;
  vi.mocked(spawn).mockReset();
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })),
  );
});

async function refreshing(bytes = 0, tool = "gh") {
  const dir = await mkdtemp(join(tmpdir(), "spi-gh-"));
  directories.push(dir);
  const env = {
    GH_FIXTURE: JSON.stringify({ dir: dir.replaceAll("\\", "/"), bytes }),
    NODE_OPTIONS: `--require "${join(bin, "refresh.cjs").replaceAll("\\", "/")}"`,
    ...(tool === "gh"
      ? { GH_DEBUG: "api" }
      : {
          // Both from the operator's shell: glab can then renew the stored sign-in.
          GITLAB_TOKEN: "glpat-FromTheShell0123456789",
          GLAB_IS_OAUTH2: "true",
          GLAB_DEBUG: "1",
          GLAB_DEBUG_HTTP: "1",
          DEBUG: "1",
        }),
  };
  const marked = async (name: string) =>
    (await readdir(dir))
      .filter((file) => file.startsWith(`${name}-`))
      .map((file) => Number(file.slice(name.length + 1)));
  // Polls on the real clock: vi.waitFor would move fake timers and fire the limit early.
  const reach = async (name: string, count = 1) => {
    const deadline = Date.now() + PROCESS_WAIT.timeout;
    for (;;) {
      const pids = await marked(name);
      if (pids.length >= count) return pids;
      if (Date.now() > deadline) throw new Error(`${pids.length} of ${count} ${name}.`);
      await delay(20);
    }
  };
  const logs: HostExecLog[] = [];
  const options = {
    appData: dir,
    capturedPath: bin,
    installer: { binDir: async () => undefined },
    log: (entry: HostExecLog) => logs.push(entry),
  };
  const exec = new HostExec(options);
  return {
    dir,
    env,
    logs,
    marked,
    reach,
    options,
    read: (opts: ExecOptions = {}, args = ["api", "user"]) =>
      exec.runText(tool, args, { ...opts, env: { ...env, ...opts.env } }),
    token: (timeoutMs: number) => ghAuthToken({ ...process.env, ...env, PATH: bin }, { timeoutMs }),
    go: () => writeFile(join(dir, "go"), ""),
  };
}

const coloured = async (env: Record<string, string>) =>
  new HostExec({
    appData: (await refreshing()).dir,
    capturedPath: bin,
    installer: { binDir: async () => undefined },
    env: {
      ...process.env,
      NODE_OPTIONS: `--require "${join(bin, "colour.cjs").replaceAll("\\", "/")}"`,
      ...env,
    },
  });

it("keeps the line gh prints for a merge, which it prints only to a terminal", async () => {
  const headSha = "a".repeat(40);
  const pullRequest = {
    number: 7,
    state: "OPEN",
    headRefOid: headSha,
    mergeQueueEntry: null,
    autoMergeRequest: null,
    mergeCommit: null,
  };
  const exec = await coloured({
    ANSWER: JSON.stringify({ data: { repository: { nameWithOwner: "org/repo", pullRequest } } }),
  });
  const { receipt } = await sendMergePr(
    exec,
    ["pr", "merge", "7", "--repo", "org/repo"],
    sendCredential,
  );
  const target = { repo: "org/repo", number: 7, headSha, baseSha: headSha };
  expect(
    await observePhaseMerge(exec, { accountId: "1", intentAt: 0, receipt } as PhaseIntent, target),
  ).toEqual({
    state: "unknown",
    outcome: {
      reason: "GitHub acknowledged the merge, but the pull request still reads open.",
    },
  });
});

it.each([
  ["glab", { GLAB_COLOR: "always" }],
  ["glab", { CONFIG_COLOR: "always" }],
  ["gh", { CLICOLOR_FORCE: "1" }],
  ["gh", { GH_FORCE_TTY: "1" }],
  ["gh", { GH_FORCE_TTY: "1", NO_COLOR: "1" }],
])(
  "reads %s's answers whatever the operator's shell and settings ask of it: %o",
  async (tool, env) => {
    const exec = await coloured(env);
    if (tool === "glab") {
      const glab = new Glab(exec);
      expect(await glab.rest("projects/1")).toEqual({ id: "p" });
      expect(await glab.graphql("{id}")).toEqual({ id: "p" });
    } else {
      const gh = new Gh(exec);
      expect(await gh.rest("repos/org/repo")).toEqual({ id: "p" });
      expect(await gh.pages("repos/org/repo/pulls", ".[]")).toEqual([{ id: "p" }]);
    }
    // A command the app may end is started by another path.
    const create = [tool === "glab" ? "mr" : "pr", "create"];
    expect(await exec.runText(tool, create)).toMatchObject({ data: '{"id":"p"}\n' });
  },
);

it.each([
  [
    "gh",
    { credential: new SendCredential("github.com", "x-access-token", "made-up-access-token") },
    {
      CLICOLOR_FORCE: "",
      GH_FORCE_TTY: "",
      GH_HOST: "github.com",
      GH_TOKEN: "made-up-access-token",
      GIT_TRACE2: "0",
      GIT_TRACE2_PERF: "0",
      GIT_TRACE2_EVENT: "0",
    },
  ],
  [
    "glab",
    { env: { ...glabEnv(), GLAB_IS_OAUTH2: "" } },
    {
      GLAB_COLOR: "never",
      GITLAB_TOKEN: "",
      GITLAB_ACCESS_TOKEN: "",
      OAUTH_TOKEN: "",
      GLAB_IS_OAUTH2: "",
    },
  ],
])(
  "starts %s's part of a publication with both no colour and its sign-in",
  async (tool, opts, expected) => {
    const dir = await mkdtemp(join(tmpdir(), "spi-gh-"));
    directories.push(dir);
    const print = join(dir, "print.cjs");
    await writeFile(
      print,
      `const seen = ${JSON.stringify(Object.keys(expected))}.map((name) => [name, process.env[name]]);
    require("node:fs").writeFileSync(${JSON.stringify(join(dir, "seen"))}, JSON.stringify(seen));
    process.exit(0);`,
    );
    const exec = new HostExec({
      appData: dir,
      capturedPath: bin,
      installer: { binDir: async () => undefined },
      env: {
        ...process.env,
        ...Object.fromEntries(Object.keys(expected).map((name) => [name, "from-the-shell"])),
        NODE_OPTIONS: `--require "${print.replaceAll("\\", "/")}"`,
      },
    });
    const create = [tool === "glab" ? "mr" : "pr", "create"];
    expect(await exec.runText(tool, create, opts)).toMatchObject({ ok: true });
    const seen = JSON.parse(await readFile(join(dir, "seen"), "utf8"));
    expect(Object.fromEntries(seen)).toEqual(expected);
  },
);

it.each([
  ["gh", "its limit passes", "Command timed out after 5000ms."],
  ["gh", "it is cancelled", "Command aborted."],
  ["gh", "its output callback throws", "Error: no more"],
  ["glab", "its limit passes", "Command timed out after 5000ms."],
  ["glab", "it is cancelled", "Command aborted."],
])("lets a refreshing %s store its sign-in when %s", async (tool, why, error) => {
  const gh = await refreshing(why.startsWith("its output") ? 1 : 0, tool);
  const controller = new AbortController();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const read = gh.read({
    timeoutMs: 5000,
    signal: controller.signal,
    onOutput: () => {
      throw new Error("no more");
    },
  });
  const [pid] = await gh.reach("exchanged");
  expect(JSON.parse(await readFile(join(gh.dir, `exchanged-${pid}`), "utf8"))).toEqual({
    cwd: process.cwd(),
    ...(tool === "gh"
      ? { GH_DEBUG: "" }
      : { GLAB_DEBUG: "false", GLAB_DEBUG_HTTP: "false", GLAB_IS_OAUTH2: "true" }),
  });
  if (why === "its limit passes") await vi.advanceTimersByTimeAsync(5000);
  else if (why === "it is cancelled") controller.abort();
  else await gh.go();
  expect(await read).toEqual({ ok: false, error, code: null });
  await gh.go();
  expect(await gh.reach("stored")).toEqual([pid]);
});

it("lets a refreshing gh auth token store its sign-in when its limit passes", async () => {
  const gh = await refreshing();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const refused = expect(gh.token(5000)).rejects.toThrow("gh auth token timed out.");
  const [pid] = await gh.reach("exchanged");
  await vi.advanceTimersByTimeAsync(5000);
  await refused;
  await gh.go();
  expect(await gh.reach("stored")).toEqual([pid]);
});

it("reads what a left gh still writes, so it stores, and gives it to nobody", async () => {
  const gh = await refreshing(8 * 1024 * 1024);
  const controller = new AbortController();
  const onOutput = vi.fn();
  const onExit = vi.fn();
  const read = gh.read({ signal: controller.signal, onOutput, onExit });
  await gh.reach("exchanged");
  controller.abort();
  const result = await read;
  await gh.go();
  await gh.reach("stored");
  await vi.waitFor(() => expect(active()).toBe(0), PROCESS_WAIT);
  expect(result).toEqual({ ok: false, error: "Command aborted.", code: null });
  expect(onOutput).not.toHaveBeenCalled();
  expect(onExit).not.toHaveBeenCalled();
  expect(gh.logs).toHaveLength(1);
});

it("lets all 17 calls given up together store", async () => {
  const gh = await refreshing();
  const controller = new AbortController();
  const reads = Array.from({ length: 17 }, () => gh.read({ signal: controller.signal }));
  const pids = await gh.reach("exchanged", 17);
  controller.abort();
  for (const result of await Promise.all(reads)) expect(result.ok).toBe(false);
  await gh.go();
  expect((await gh.reach("stored", 17)).sort()).toEqual(pids.sort());
});

it.each([
  ["gh", "auth", "login", "--web"],
  ["glab", "auth", "login", "--stdin"],
  ["glab", "mr", "create", "--draft"],
])("still ends %s %s %s, and reports it as one quit may end", async (tool, ...args) => {
  const gh = await refreshing(0, tool);
  const controller = new AbortController();
  const send = gh.read({ signal: controller.signal }, args);
  const [pid] = await gh.reach("exchanged");
  expect(messages).toMatchObject([{ pid, mayBeEnded: true }]);
  controller.abort();
  expect(await send).toMatchObject({ ok: false, error: "Command aborted." });
  await vi.waitFor(() => expect(active()).toBe(0), PROCESS_WAIT);
  await gh.go();
  expect(await gh.marked("stored")).toEqual([]);
});

it.each([
  ["gh", "github.com"],
  ["glab", "gitlab.example.invalid"],
])("lets %s store its sign-in when the read before a send gives up", async (tool, host) => {
  const forge = await refreshing(0, tool);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const read = readSendCredential(
    { runText: (_tool, args, opts) => forge.read(opts, args) },
    host,
    forge.dir,
    () => {},
  );
  const [pid] = await forge.reach("exchanged");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await read).toMatchObject({ ok: false, error: "Command timed out after 30000ms." });
  await forge.go();
  expect(await forge.reach("stored")).toEqual([pid]);
});

it.each([
  ["pr", "create", "--draft"],
  ["pr", "merge", "1"],
  ["workflow", "run", "x.yml"],
])("ends gh %s %s only when it carries its own sign-in", async (...args) => {
  const token = "made-up-access-token";
  const carrying = await refreshing();
  const controller = new AbortController();
  const credential = new SendCredential("github.com", "x-access-token", token);
  const env = { GH_TOKEN: "made-up-other-token", GH_HOST: "other.invalid" };
  const send = carrying.read({ signal: controller.signal, credential, env }, args);
  const [pid] = await carrying.reach("exchanged");
  expect(messages).toMatchObject([{ pid, mayBeEnded: true }]);
  const seen = await readFile(join(carrying.dir, `exchanged-${pid}`), "utf8");
  expect(JSON.parse(seen)).toMatchObject({ GH_HOST: "github.com", GH_TOKEN: token });
  controller.abort();
  const result = await send;
  expect(result).toMatchObject({ ok: false, error: "Command aborted." });
  expect(result).not.toHaveProperty("notStarted");
  await vi.waitFor(() => expect(active()).toBe(0), PROCESS_WAIT);
  expect(await carrying.marked("stored")).toEqual([]);
  expect(JSON.stringify(carrying.logs)).not.toContain(token);

  const without = await refreshing();
  const stopping = new AbortController();
  const left = without.read({ signal: stopping.signal }, args);
  const [kept] = await without.reach("exchanged");
  stopping.abort();
  await left;
  await without.go();
  expect(await without.reach("stored")).toContain(kept);
});

it.each(["it is cancelled", "its limit passes"])(
  "ends the check of a typed GitLab token when %s, and reports it as one quit may end",
  async (why) => {
    const glab = await refreshing(0, "glab");
    const controller = new AbortController();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const runText: Exec["runText"] = (_tool, args, opts) => glab.read(opts, args);
    const check = glabScopes({ runText } as Exec, {
      token: "glpat-MadeUpToken0123456789",
      signal: controller.signal,
    });
    const [pid] = await glab.reach("exchanged");
    const seen = JSON.parse(await readFile(join(glab.dir, `exchanged-${pid}`), "utf8"));
    expect(seen.GLAB_IS_OAUTH2).toBe("");
    expect(messages).toMatchObject([{ pid, mayBeEnded: true }]);
    if (why === "it is cancelled") controller.abort();
    else await vi.advanceTimersByTimeAsync(15_000);
    vi.useRealTimers();
    // Before the fixture may go on, so only being ended can end it.
    await vi.waitFor(() => expect(active()).toBe(0), PROCESS_WAIT);
    expect(await check).toMatchObject({ ok: false });
    expect(await glab.marked("stored")).toEqual([]);
  },
);

it("reports a read from its start to its real end, whatever its caller does", async () => {
  const gh = await refreshing();
  const controller = new AbortController();
  const before = Date.now();
  const read = gh.read({ signal: controller.signal });
  const [pid] = await gh.reach("exchanged");
  controller.abort();
  await read;
  const started = messages[0]?.started ?? 0;
  const message = { type: "gh-process", pid, started, mayBeEnded: false };
  expect(messages).toEqual([message]);
  expect(started).toBeGreaterThanOrEqual(before);
  expect(started).toBeLessThanOrEqual(Date.now());
  await gh.go();
  const going = Date.now();
  await vi.waitFor(() => expect(messages).toHaveLength(2), PROCESS_WAIT);
  expect(messages[1]).toEqual({ ...message, ended: expect.any(Number) });
  expect(messages[1]?.ended).toBeGreaterThanOrEqual(going);
});

it.each(["ends by itself after giving up", "is killed"])(
  "lets a refreshing gh store its sign-in when the host %s",
  async (how) => {
    const gh = await refreshing();
    const killed = how === "is killed";
    const { log: _, installer: __, ...options } = gh.options;
    const host = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import { readdirSync } from "node:fs";
        const { HostExec } = await import(${JSON.stringify(new URL("../../dist/exec/host-exec.js", import.meta.url).href)});
        const controller = new AbortController();
        const exec = new HostExec({ ...${JSON.stringify(options)}, installer: { binDir: async () => undefined } });
        const read = exec.runText("gh", ["api", "user"], { signal: controller.signal, env: ${JSON.stringify(gh.env)} });
        const look = setInterval(() => {
          if (${killed} || !readdirSync(${JSON.stringify(gh.dir)}).some((f) => f.startsWith("exchanged-"))) return;
          clearInterval(look);
          controller.abort();
        }, 20);
        process.stdout.write((await read).error);
        `,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let said = "";
    host.stdout?.on("data", (chunk) => {
      said += chunk;
    });
    const ended = once(host, "exit");
    const [pid] = await gh.reach("exchanged");
    if (killed) host.kill("SIGKILL");
    const [code] = await ended;
    if (!killed) expect([code, said]).toEqual([0, "Command aborted."]);
    expect(await gh.marked("stored")).toEqual([]);
    await gh.go();
    expect(await gh.reach("stored")).toEqual([pid]);
  },
);

it.each([
  ["an api read", ["api", "projects/1"], windows ? "ENOENT" : "started"],
  ["mr create", ["mr", "create"], "started"],
])("gives glab a git for %s only where that opens no window", async (_what, args, git) => {
  const dir = await mkdtemp(join(tmpdir(), "spi-gh-"));
  directories.push(dir);
  const look = join(dir, "look.cjs");
  await writeFile(
    look,
    `const { spawnSync } = require("node:child_process");
    const { error } = spawnSync("git", ["--version"], { env: { ...process.env, NODE_OPTIONS: "" } });
    console.log(error ? error.code : "started");
    process.exit(0);`,
  );
  const name = windows ? "git.exe" : "git";
  if (windows) await link(join(bin, "gh.exe"), join(dir, name));
  else await symlink(process.execPath, join(dir, name));
  const exec = new HostExec({
    appData: dir,
    capturedPath: [dir, bin].join(delimiter),
    installer: { binDir: async () => undefined },
    env: { ...process.env, NODE_OPTIONS: `--require "${look.replaceAll("\\", "/")}"` },
  });
  expect(await exec.runText("glab", args)).toMatchObject({ ok: true, data: `${git}\n` });
});

const SYSTEM32 = "D:\\Windows\\System32";
it.each([
  ["C:\\git;C:\\a;C:\\b", ["C:\\a", "C:\\b"], "C:\\a\\glab.exe", SYSTEM32],
  ["tools;C:\\git", ["C:\\work\\tools"], "C:\\work\\tools\\glab.exe", SYSTEM32],
  ["tools;C:\\git;C:\\b", ["C:\\work\\tools", "C:\\b"], "C:\\work\\tools\\glab.exe", SYSTEM32],
  ["\\tools;C:\\git", ["C:\\tools"], "C:\\tools\\glab.exe", SYSTEM32],
  ["C:\\git;tools", [], "glab", "C:\\git;tools"],
  ["", ["C:\\work"], "glab", ""],
])("finds glab on the Windows PATH %j, with one in %j", (PATH, holding, command, path) => {
  const env = { PATH, SystemRoot: "D:\\Windows", GLAB_COLOR: "never" };
  const exists = (file: string) => holding.includes(win32.dirname(file));
  expect(glabWithoutGit("glab", env, "C:\\work", "win32", exists)).toEqual({
    command,
    env: { ...env, PATH: path },
  });
  expect(glabWithoutGit("glab", env, "C:\\work", "darwin", exists)).toEqual({
    command: "glab",
    env,
  });
});

it.skipIf(windows)("runs at most 68 of 69 reads at once over both runners", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spi-gh-"));
  directories.push(dir);
  const path = join(dir, "bin");
  await mkdir(path);
  await writeFile(
    join(path, "gh"),
    `#!/bin/sh\ncase "$1 $2" in "--version "|"config get") exit 0; esac\n: > '${dir}/started-'$$\nexec /bin/sleep 60\n`,
    { mode: 0o700 },
  );
  const exec = new HostExec({
    appData: dir,
    capturedPath: path,
    installer: { binDir: async () => undefined },
  });
  const started = async () =>
    (await readdir(dir)).flatMap((f) => (f.startsWith("started-") ? [Number(f.slice(8))] : []));
  const reads = [
    ...Array.from({ length: 40 }, () => exec.runText("gh", ["api", "user"])),
    ...Array.from({ length: 28 }, () =>
      ghAuthToken({ PATH: path }, { timeoutMs: 60_000 }).catch(() => {}),
    ),
  ];
  try {
    await vi.waitFor(async () => expect(await started()).toHaveLength(GH_LIMIT), PROCESS_WAIT);
    const refused = { ok: false, error: FULL, code: null, notStarted: true };
    expect(await exec.runText("gh", ["api", "user"], { timeoutMs: 100 })).toEqual(refused);
    await expect(ghAuthToken({ PATH: path }, { timeoutMs: 100 })).rejects.toThrow(FULL);
    for (const free of [["--version"], ["config", "get", "git_protocol"]])
      expect(await exec.runText("gh", free)).toMatchObject({ ok: true });
    reads.push(exec.runText("gh", ["api", "user"]));
    await delay(200);
    const pids = await started();
    expect(pids).toHaveLength(GH_LIMIT);
    process.kill(pids[0] ?? 0, "SIGKILL");
    await vi.waitFor(async () => expect(await started()).toHaveLength(69), PROCESS_WAIT);
  } finally {
    for (const { pid } of messages) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await Promise.all(reads);
  }
});

/** Children that end only when told to, so the count can be seen on every system. */
async function heldChildren() {
  const dir = await mkdtemp(join(tmpdir(), "spi-gh-"));
  directories.push(dir);
  const children: ChildProcess[] = [];
  vi.mocked(spawn).mockImplementation(() => {
    const child = Object.assign(new ChildProcess(), {
      pid: 1_000_000 + children.length,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      unref: () => {},
    });
    children.push(child);
    return child as unknown as ReturnType<typeof spawn>;
  });
  const exec = new HostExec({
    appData: dir,
    capturedPath: "",
    installer: { binDir: async () => undefined },
  });
  const run = (tool: string, args: string[]) => exec.runText(tool, args);
  const read = (opts?: ExecOptions, tool = "gh") => exec.runText(tool, ["api", "user"], opts);
  const end = (child: ChildProcess | undefined, code = 0) => {
    child?.emit("exit", code, null);
    child?.emit("close", code, null);
  };
  const spawned = (count: number) =>
    vi.waitFor(() => expect(children).toHaveLength(count), PROCESS_WAIT);
  return { children, run, read, end, spawned };
}

it.each([
  ["a gh read", "gh", ["api", "x"], true],
  ["a glab read", "glab", ["api", "x"], true],
  ["glab mr create", "glab", ["mr", "create"], !windows],
  ["gh auth login", "gh", ["auth", "login"], !windows],
  ["git", "git", ["fetch"], !windows],
])("starts %s with no window of its own", async (_what, tool, args, detached) => {
  const { children, run, end, spawned } = await heldChildren();
  const result = run(tool, args);
  await spawned(1);
  expect(vi.mocked(spawn).mock.lastCall?.[2]).toMatchObject({ detached, windowsHide: true });
  end(children[0]);
  await result;
});

it("counts the three siblings a failed read leaves running", async () => {
  const { children, read, end, spawned } = await heldChildren();
  const controller = new AbortController();
  const four = Array.from({ length: 4 }, () => read({ signal: controller.signal }));
  await spawned(4);
  end(children[0], 1);
  // Calls made together spawn in any order, so the child that failed may be any call's.
  expect(await Promise.race(four)).toMatchObject({ ok: false, code: 1 });
  controller.abort();
  const given = (await Promise.all(four)).map((result) => !result.ok && result.error);
  expect(given.filter((error) => error === "Command aborted.")).toHaveLength(3);
  const rest = Array.from({ length: GH_LIMIT - 3 }, () => read());
  await spawned(GH_LIMIT + 1);
  expect(await read({ timeoutMs: 50 })).toMatchObject({ ok: false, error: FULL });
  expect(children).toHaveLength(GH_LIMIT + 1);
  for (const child of children.slice(1)) end(child);
  await Promise.all(rest);
});

it("starts gh while glab commands that never finish hold every place of glab's own", async () => {
  const { children, read, end, spawned } = await heldChildren();
  const held = Array.from({ length: GH_LIMIT }, () => read({}, "glab"));
  await spawned(GH_LIMIT);
  expect(await read({ timeoutMs: 50 }, "glab")).toEqual({
    ok: false,
    error: "glab did not start: 68 glab commands have not finished.",
    code: null,
    notStarted: true,
  });
  held.push(read());
  await spawned(GH_LIMIT + 1);
  for (const child of children) end(child);
  await Promise.all(held);
});

it("gives a place to the first call still waiting, and spends the wait from its limit", async () => {
  const { children, read, end, spawned } = await heldChildren();
  const held = Array.from({ length: GH_LIMIT }, () => read());
  await spawned(GH_LIMIT);
  const controller = new AbortController();
  const cancelled = read({ signal: controller.signal });
  const late = read({ timeoutMs: 50 });
  const next = read({ timeoutMs: 25_000 });
  expect(await late).toEqual({ ok: false, error: FULL, code: null, notStarted: true });
  controller.abort();
  expect(await cancelled).toEqual({
    ok: false,
    error: "Command aborted.",
    code: null,
    notStarted: true,
  });
  await delay(300);
  const timers = vi.spyOn(globalThis, "setTimeout");
  end(children[0]);
  await spawned(GH_LIMIT + 1);
  const limits = timers.mock.calls.map(([, ms = 0]) => ms).filter((ms) => ms > 1000);
  timers.mockRestore();
  expect(limits).toHaveLength(1);
  expect(limits[0]).toBeLessThanOrEqual(24_700);
  end(children.at(-1));
  expect(await next).toMatchObject({ ok: true });
  for (const child of children.slice(1)) end(child);
  await Promise.all(held);
});

it.each([
  ["it is cancelled", "Command aborted."],
  ["its limit passes", FULL],
])(
  "starts no gh when %s as a place comes free, and gives the place on once",
  async (why, error) => {
    const { children, read, end, spawned } = await heldChildren();
    const held = Array.from({ length: GH_LIMIT }, () => read());
    await spawned(GH_LIMIT);
    const controller = new AbortController();
    const timers = vi.spyOn(globalThis, "setTimeout");
    const late = read({ signal: controller.signal, timeoutMs: 25_000 });
    await vi.waitFor(
      () => expect(timers).toHaveBeenCalledWith(expect.any(Function), 25_000),
      PROCESS_WAIT,
    );
    timers.mockRestore();
    end(children[0]);
    const now = performance.now() + 25_000;
    const clock = vi.spyOn(performance, "now");
    if (why === "it is cancelled") controller.abort();
    else clock.mockReturnValue(now);
    expect(await late).toEqual({ ok: false, error, code: null, notStarted: true });
    clock.mockRestore();
    expect(children).toHaveLength(GH_LIMIT);
    held.push(read());
    await spawned(GH_LIMIT + 1);
    expect(await read({ timeoutMs: 50 })).toMatchObject({ ok: false, error: FULL });
    for (const child of children.slice(1)) end(child);
    await Promise.all(held);
  },
);

it("finds gh through a relative PATH entry", async () => {
  const gh = await refreshing();
  await gh.go();
  const before = process.cwd();
  const PATH = basename(bin);
  process.chdir(dirname(bin));
  try {
    const exec = new HostExec({ ...gh.options, capturedPath: PATH });
    expect(await exec.runText("gh", ["api", "user"], { env: gh.env })).toMatchObject({ ok: true });
    await ghAuthToken({ ...process.env, ...gh.env, PATH }).catch(() => {});
    expect(await gh.marked("stored")).toHaveLength(2);
  } finally {
    process.chdir(before);
  }
});

it("gives a place back when gh cannot start", async () => {
  const { options } = await refreshing();
  const exec = new HostExec({ ...options, capturedPath: options.appData });
  for (let i = 0; i <= GH_LIMIT; i++) {
    const result = await exec.runText("gh", ["api", "a\0b"], { timeoutMs: 2000 });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("null bytes") });
  }
  const missing = await Promise.all(
    Array.from({ length: GH_LIMIT + 1 }, () =>
      exec.runText("gh", ["api", "user"], { timeoutMs: 20_000 }),
    ),
  );
  for (const result of missing) {
    expect(result).toEqual({ ok: false, error: "spawn gh ENOENT", code: null, notStarted: true });
  }
});
