// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { SessionEvent, Tool } from "@microsoft/copilot-sdk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CopilotRuntime, type ThreadCopilotSession } from "../copilot/runtime.js";
import type { SandboxWorkspace } from "../copilot/sandbox.js";
import { PrivilegedGit } from "../scopes/git.js";
import { type Scope, ScopeRegistry } from "../scopes/registry.js";
import { branchSlug, ScopeWorkspaces } from "../scopes/workspace.js";
import { openStore } from "../store/open.js";
import { branchBases, startBranchOffers } from "../tools/start-branch.js";
import { openThreadHost } from "./wiring.js";

const exec = promisify(execFile);
const capturedPath = process.env.PATH ?? process.env.Path ?? "";
const scopes = new ScopeRegistry();
const SCOPE = "partition";

let template: string;
let root: string;
let db: DatabaseSync;
let git: PrivilegedGit;
let host: ReturnType<typeof openThreadHost>;

async function fixtureGit(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    {
      cwd,
      windowsHide: true,
      env: {
        PATH: capturedPath,
        ...(process.platform === "win32"
          ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" }
          : {}),
        HOME: cwd,
        USERPROFILE: cwd,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: join(cwd, "no-config"),
        GIT_ALLOW_PROTOCOL: "file",
      },
    },
  );
  return stdout.trim();
}

/** Each entry is one run of Copilot: what it does with the tools it was given, in its folder. */
type Run = (tools: Tools, workspace: SandboxWorkspace) => Promise<unknown>;
type Tools = {
  names: string[];
  start(args: object): Promise<Record<string, unknown>>;
};
let runs: Run[];
let folders: (string | undefined)[];

function tools(offered: readonly Tool[] | undefined): Tools {
  return {
    names: offered?.map(({ name }) => name) ?? [],
    async start(args) {
      const handler = offered?.find(({ name }) => name === "start_branch")?.handler;
      if (!handler) throw new Error("start_branch was not offered");
      const said = await handler(args, {
        sessionId: "s",
        toolCallId: "c",
        toolName: "start_branch",
        arguments: args,
      });
      return typeof said === "string" ? JSON.parse(said) : (said as Record<string, unknown>);
    },
  };
}

function scriptedRuntime(): CopilotRuntime {
  const runtime = new CopilotRuntime({ appDataDir: root, capturedPath: "" });
  runtime.stop = async () => {};
  runtime.openThreadSession = async (workspace, options) => {
    const history: SessionEvent[] = [];
    let listener: ((event: SessionEvent) => void) | undefined;
    const emit = (type: string, data: object) => {
      const event = { type, data, id: String(history.length), parentId: null, timestamp: "" };
      history.push(event as unknown as SessionEvent);
      listener?.(event as unknown as SessionEvent);
    };
    const sandbox = { kind: "confined", backend: "seatbelt" } as const;
    let sent = 0;
    const session: Partial<ThreadCopilotSession> = {
      sessionId: "s",
      sandbox,
      connected: true,
      getEvents: async () => [...history],
      on: ((next: typeof listener) => {
        listener = next;
        return () => {
          listener = undefined;
        };
      }) as ThreadCopilotSession["on"],
      async send() {
        const messageId = `m${++sent}`;
        const turnId = `t${sent}`;
        setImmediate(async () => {
          emit("user.message", { messageId, turnId, content: "" });
          emit("assistant.turn_start", { turnId });
          folders.push(workspace.worktreePath);
          await runs.shift()?.(tools(options.tools), workspace);
          emit("assistant.turn_end", { turnId });
          emit("session.idle", {});
        });
        return { messageId, sandbox };
      },
      abort: async () => {},
      release: async () => {},
      setModel: async () => "confirmed",
    };
    return session as ThreadCopilotSession;
  };
  return runtime;
}

beforeAll(async () => {
  template = await realpath(await mkdtemp(join(tmpdir(), "spi-branch-template-")));
  const seed = join(template, "seed");
  await fixtureGit(template, "init", "--template=", "--initial-branch", "main", seed);
  await writeFile(join(seed, ".gitignore"), "target/\n");
  await writeFile(join(seed, "app.txt"), "main\n");
  await fixtureGit(seed, "add", ".");
  await fixtureGit(seed, "commit", "-m", "main");
  await fixtureGit(template, "clone", "--template=", "--bare", seed, join(template, "gitlab.git"));
  await fixtureGit(seed, "checkout", "-b", "fork_integration");
  await fixtureGit(seed, "commit", "--allow-empty", "-m", "integration");
  await fixtureGit(seed, "checkout", "main");
  await fixtureGit(seed, "commit", "--allow-empty", "-m", "fork");
  await fixtureGit(template, "clone", "--template=", "--bare", seed, join(template, "github.git"));
  root = await realpath(await mkdtemp(join(tmpdir(), "spi-branch-")));
  for (const bare of ["github.git", "gitlab.git"])
    await cp(join(template, bare), join(root, bare), { recursive: true });
  git = new PrivilegedGit({ appData: join(root, "app"), capturedPath, allowLocalRemotes: true });
  db = openStore(join(root, "runs.sqlite"));
  const runtime = scriptedRuntime();
  host = openThreadHost({
    db,
    storePath: join(root, "runs.sqlite"),
    scopes,
    savedSweep: () => undefined,
    git: async () => git,
    workspaces: (runner) =>
      new ScopeWorkspaces(
        runner,
        ({ url }) =>
          pathToFileURL(join(root, url.includes("github.com") ? "github.git" : "gitlab.git")).href,
      ),
    runtime: async () => runtime,
    env: {},
  });
});
afterAll(async () => {
  await host.stop();
  db.close();
  for (const directory of [root, template]) await rm(directory, { recursive: true, force: true });
});

let known: ReadonlySet<string>;
beforeEach(async () => {
  runs = [];
  folders = [];
  known = new Set(await allBranches());
});
afterEach(() => vi.restoreAllMocks());

const create = (scope = SCOPE) => host.engine.create({ scope, title: "Retry the port" });
const landing = (id: string) => {
  const { landsIn } = host.engine.read(id).thread;
  if (!landsIn || landsIn.target === "asking") throw new Error("The thread has no branch");
  return landsIn;
};
const send = (id: string, ...script: Run[]) => {
  runs.push(...script);
  return host.engine.send(id, { prompt: "Change it" });
};
const started = async (base = "main") => {
  const id = create();
  await send(id, ({ start }) => start({ base }));
  return { id, before: landing(id) };
};
const remote = (ref: string, bare = "github.git") =>
  fixtureGit(join(root, bare), "rev-parse", `refs/heads/${ref}`);
const clone = () => join(root, "app", "repos", "azure", `osdu-spi-${SCOPE}`, "checkout");
const allBranches = async () =>
  existsSync(clone())
    ? (await fixtureGit(clone(), "for-each-ref", "--format=%(refname:short)", "refs/heads")).split(
        "\n",
      )
    : [];
/** The branches this test's thread left in the clone the threads share. */
const branches = async () =>
  (await allBranches()).filter((branch) => !known.has(branch) && branch !== "main");

describe("what start_branch can be given", () => {
  const withoutUpstream = (): Scope => {
    const scope = scopes.lookup(SCOPE);
    if (scope?.kind !== "service") throw new Error("Expected a service");
    const { upstream: _, ...rest } = scope;
    return rest;
  };
  it.each<[string, Scope | undefined, string[]]>([
    ["a service", scopes.lookup(SCOPE), ["main", "fork_integration", "upstream"]],
    ["a service with no upstream", withoutUpstream(), ["main", "fork_integration"]],
    ["Template", scopes.lookup("template"), ["main"]],
    ["Environment", scopes.lookup("environment"), ["main"]],
    ["All services", scopes.lookup("program"), []],
  ])("offers %s only the bases its work can land on", async (_name, scope, bases) => {
    expect(branchBases(scope)).toEqual(bases);
    const start = vi.fn(async () => ({ branch: "spi/x", moves: true }));
    const [offer] = startBranchOffers(scope, start);
    expect(offer === undefined).toBe(bases.length === 0);
    const tool = offer?.bind({} as never).tool;
    const handler = tool?.handler;
    expect(
      JSON.stringify(tool?.parameters ?? {}).includes(
        "only when the operator asked for an upstream merge request",
      ),
    ).toBe(bases.includes("upstream"));
    for (const base of ["main", "fork_integration", "upstream"]) {
      const call = async () => handler?.({ base }, {} as never);
      if (!handler || bases.includes(base)) await call();
      else await expect(call()).rejects.toThrow("arguments refused");
    }
    if (!handler) return;
    start.mockClear();
    for (const args of [
      {},
      { base: "refs/heads/main" },
      { base: "origin/main" },
      { base: "MAIN" },
      { base: ["main"] },
      { base: "main", repository: "someone/else" },
      { base: "main", target: "upstream" },
      { base: "main", name: "" },
      { base: "main", name: "x".repeat(81) },
    ])
      await expect(handler(args, {} as never), JSON.stringify(args)).rejects.toThrow(
        "arguments refused",
      );
    expect(start).not.toHaveBeenCalled();
  });

  it.each([
    ["main", "main"],
    ["refs/heads/main", "refs-heads-main"],
    ["../../main", "main"],
    ["--force", "force"],
    ["HEAD", "head"],
    ["a..b@{1}~^:?*[\\", "a-b-1"],
    ["main\0--upload-pack=x", "main-upload-pack-x"],
    ["x.lock", "x-lock"],
    ["$(id); rm -rf /", "id-rm-rf"],
    ["поле", undefined],
    ["/", undefined],
  ])("cuts the name %j to words under spi/", (name, slug) => {
    expect(branchSlug(name)).toBe(slug);
  });
});

describe("start_branch over a real repository", () => {
  it.each([
    ["main", "fork-main", "main", "github.git"],
    ["fork_integration", "fork-integration", "fork_integration", "github.git"],
    ["upstream", "upstream", "main", "gitlab.git"],
  ])("starts from %s and goes on in the worktree", async (base, target, ref, bare) => {
    const branch = `spi/bump-${base.replace("_", "-")}`;
    const id = create();
    let said: Record<string, unknown> = {};
    await send(id, async ({ start }) => {
      said = await start({ base, name: `Bump ${base}` });
    });
    const at = landing(id);
    expect(at).toMatchObject({
      target,
      branch,
      head: await remote(ref, bare),
    });
    expect(said).toMatchObject({
      started: branch,
      next: expect.stringMatching(/^End your turn/u),
    });
    expect(folders).toEqual([undefined, at.worktree]);
  });

  it("starts again from another base before the first push, and sends the work there", async () => {
    const { id, before } = await started();
    let said: Record<string, unknown> = {};
    let offered: string[] = [];
    folders = [];
    await send(id, async ({ start, names }) => {
      offered = names;
      said = await start({ base: "fork_integration" });
    });
    const after = landing(id);
    expect(offered).toContain("start_branch");
    expect(after).toMatchObject({
      target: "fork-integration",
      baseRef: "refs/remotes/origin/fork_integration",
      head: await remote("fork_integration"),
    });
    expect(said.replaced).toBe(
      `${before.branch} held no changes and was removed with its worktree.`,
    );
    expect(folders).toEqual([before.worktree, after.worktree]);
    expect(existsSync(before.worktree)).toBe(false);
    expect(await branches()).toEqual([after.branch]);
    expect(await host.publication(id)).toMatchObject({
      state: "ready",
      branch: after.branch,
      base: "fork_integration",
      repository: "Azure/osdu-spi-partition",
    });
    expect(await host.changes(id)).toMatchObject({ state: "read", files: [] });
  });

  it("starts again twice in one turn and ends in the last worktree", async () => {
    const id = create();
    await send(
      id,
      ({ start }) => start({ base: "main" }),
      ({ start }) => start({ base: "upstream" }),
      ({ start }) => start({ base: "fork_integration" }),
    );
    const { worktree, branch, target } = landing(id);
    expect(target).toBe("fork-integration");
    expect(folders).toHaveLength(4);
    expect(folders.at(-1)).toBe(worktree);
    expect(await branches()).toEqual([branch]);
  });

  it("changes nothing when the thread is on that base already, or two calls run at once", async () => {
    const id = create();
    const said: Record<string, unknown>[] = [];
    await send(id, async ({ start }) => {
      said.push(...(await Promise.all([start({ base: "main" }), start({ base: "upstream" })])));
      said.push(await start({ base: "main" }));
    });
    const { target, branch } = landing(id);
    expect(target).toBe("fork-main");
    expect(said[0]).toMatchObject({ started: branch });
    expect(said[1]).toMatchObject({ resultType: "failure" });
    expect(said[2]).toMatchObject({
      started: branch,
      note: expect.stringContaining("Nothing changed"),
      next: expect.stringMatching(/^End your turn/u),
    });
    expect(await branches()).toEqual([branch]);
  });

  const save = (path: string, text = "work\n") => writeFile(path, text);
  const kept: [string, (at: ReturnType<typeof landing>, id: string) => Promise<unknown>, string][] =
    [
      [
        "an edited file",
        ({ worktree }) => save(join(worktree, "app.txt")),
        "holds a change: app.txt",
      ],
      ["a new file", ({ worktree }) => save(join(worktree, "new.txt")), "holds a change: new.txt"],
      [
        "an ignored file",
        async ({ worktree }) => {
          await cp(join(root, "github.git", "HEAD"), join(worktree, "target", "app.jar"));
        },
        "holds a file Git ignores: target/",
      ],
      [
        "a commit",
        ({ worktree }) => fixtureGit(worktree, "commit", "--allow-empty", "-m", "Work"),
        "holds a commit of its own",
      ],
      [
        "a commit its worktree has left",
        async ({ worktree }) => {
          await fixtureGit(worktree, "commit", "--allow-empty", "-m", "Work");
          await fixtureGit(worktree, "checkout", "--detach", "HEAD~1");
        },
        "holds a commit of its own",
      ],
      [
        "a push the thread recorded",
        async ({ branch, head }, id) => host.engine.publish(id, { head, branch, remote: "origin" }),
        "another destination is a new thread",
      ],
      [
        "a push nothing recorded",
        ({ worktree, branch }) =>
          fixtureGit(worktree, "push", join(root, "github.git"), `HEAD:refs/heads/${branch}`),
        "another destination is a new thread",
      ],
      [
        "a remote that was not read",
        async () => {
          vi.spyOn(git, "remoteHead").mockResolvedValue({
            ok: false,
            error: "Offline.",
            code: 128,
          });
        },
        "The remote branch was not read. Offline.",
      ],
      [
        "a worktree that was not read",
        async () => {
          vi.spyOn(git, "statusAll").mockResolvedValue({ ok: false, error: "Locked.", code: 128 });
        },
        "The worktree was not read. Locked.",
      ],
      [
        "a job at work",
        async () => {
          vi.spyOn(host.jobs, "busy").mockReturnValue("job");
        },
        "A job of this thread is still running.",
      ],
    ];
  it.each(kept)(
    "refuses to start again over %s, and discards nothing",
    async (_name, hold, why) => {
      const { id, before } = await started();
      await hold(before, id);
      const tip = await fixtureGit(clone(), "rev-parse", `refs/heads/${before.branch}`);
      const status = await fixtureGit(before.worktree, "status", "--porcelain", "--ignored");
      const text = await readFile(join(before.worktree, "app.txt"), "utf8");
      let said: Record<string, unknown> = {};
      await send(id, async ({ start }) => {
        said = await start({ base: "upstream" });
      });
      expect(said).toMatchObject({
        resultType: "failure",
        textResultForLlm: expect.stringContaining(why),
      });
      expect(landing(id)).toEqual(before);
      expect(await fixtureGit(clone(), "rev-parse", `refs/heads/${before.branch}`)).toBe(tip);
      expect(await fixtureGit(before.worktree, "status", "--porcelain", "--ignored")).toBe(status);
      expect(await readFile(join(before.worktree, "app.txt"), "utf8")).toBe(text);
      expect(await branches()).toEqual([before.branch]);
    },
  );

  it("refuses to leave the branch of a request the thread started from", async () => {
    await fixtureGit(
      join(root, "github.git"),
      "update-ref",
      "refs/pull/42/head",
      "refs/heads/main",
    );
    const id = create();
    const landed = await host.land(id, {
      target: "request",
      forge: "github",
      repository: "Azure/osdu-spi-partition",
      requestNumber: 42,
      branch: "contributor/port",
      head: await remote("main"),
    });
    expect(landed).toMatchObject({ ok: true });
    const before = landing(id);
    expect(before).toMatchObject({ target: "request", branch: "contributor/port" });
    let said: Record<string, unknown> = {};
    await send(id, async ({ start }) => {
      said = await start({ base: "main" });
    });
    expect(said.textResultForLlm).toContain("another destination is a new thread");
    expect(landing(id)).toEqual(before);
  });

  it("leaves the old worktree behind, and says so, when an edit lands in it meanwhile", async () => {
    const { id, before } = await started();
    const add = git.addBranchWorktree.bind(git);
    vi.spyOn(git, "addBranchWorktree").mockImplementation(async (...args) => {
      await appendFile(join(before.worktree, "app.txt"), "late\n");
      return add(...args);
    });
    let said: Record<string, unknown> = {};
    await send(id, async ({ start }) => {
      said = await start({ base: "upstream" });
    });
    expect(landing(id).target).toBe("upstream");
    expect(said.replaced).toBe(
      `${before.branch} was left behind with its worktree. ${before.branch} holds a change: app.txt.`,
    );
    expect(await readFile(join(before.worktree, "app.txt"), "utf8")).toBe("main\nlate\n");
    expect(await branches()).toContain(before.branch);
  });

  it("keeps the thread on its branch when the turn is stopped before the new one is recorded", async () => {
    const { id, before } = await started();
    const read = git.head.bind(git);
    let calls = 0;
    vi.spyOn(git, "head").mockImplementation(async (target, options) => {
      const head = await read(target, options);
      if ("worktree" in target && target.worktree?.cwd !== before.worktree && ++calls === 1)
        void host.engine.stop(id);
      return head;
    });
    await send(id, ({ start }) => start({ base: "upstream" }));
    expect(calls).toBeGreaterThan(0);
    vi.mocked(git.head).mockRestore();
    expect(landing(id)).toEqual(before);
    expect(existsSync(before.worktree)).toBe(true);
    expect(await host.changes(id)).toMatchObject({ state: "read", files: [] });
    await vi.waitFor(async () => expect(await branches()).toEqual([before.branch]));
  });
});
