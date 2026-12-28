// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import type { ExecResult } from "@spi-code/core";
import { KNOWN_SERVICES } from "@spi-code/core";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type TestContext,
  vi,
} from "vitest";
import { credentialKinds, showsCredential, splitAt } from "../../test/split-tokens.js";
import { SendCredential } from "../exec/send-credential.js";
import { type ConfinedResult, loadMxc, type MxcApi } from "./confined.js";
import {
  type GitOptions,
  type GitTarget,
  gitCommitId,
  PrivilegedGit,
  type PrivilegedGitOptions,
  privilegedGitEnvironment,
  verifyGitAncestry,
  type WorktreeTarget,
} from "./git.js";
import { ScopeRegistry } from "./registry.js";
import { ScopeWorkspaces, type WorkspaceResult } from "./workspace.js";

const faults = vi.hoisted(() => ({
  mkdtemp: undefined as RegExp | undefined,
  rm: undefined as RegExp | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const mkdtemp = (async (prefix: string, options?: Parameters<typeof actual.mkdtemp>[1]) => {
    if (faults.mkdtemp?.test(prefix)) {
      throw Object.assign(new Error("ENOSPC: no space left on device, mkdtemp"), {
        code: "ENOSPC",
      });
    }
    return actual.mkdtemp(prefix, options);
  }) as typeof actual.mkdtemp;
  const rm = (async (
    path: Parameters<typeof actual.rm>[0],
    options?: Parameters<typeof actual.rm>[1],
  ) => {
    if (faults.rm?.test(String(path))) {
      throw Object.assign(new Error("EBUSY: resource busy or locked, rmdir"), { code: "EBUSY" });
    }
    return actual.rm(path, options);
  }) as typeof actual.rm;
  return { ...actual, mkdtemp, rm, default: { ...actual, mkdtemp, rm } };
});

const exec = promisify(execFile);
let templateRoot: string;
let root: string;
let appData: string;
let seed: string;
let origin: string;
let upstream: string;
const capturedPath = process.env.PATH ?? process.env.Path ?? "";
const registry = new ScopeRegistry();
const firstScope = registry.lookup(KNOWN_SERVICES[0]?.id ?? "");
if (firstScope?.kind !== "service") throw new Error("Expected a service scope");
const scope = firstScope;
const identity = { name: "Fixture Operator", email: "operator@example.invalid" };
const helperToken = "fixture-helper-secret";

function fixtureEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: capturedPath,
    ...(process.platform === "win32"
      ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" }
      : {}),
    HOME: root,
    USERPROFILE: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "empty-config"),
    GIT_ALLOW_PROTOCOL: "file",
  };
}

async function fixtureGit(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-c", "core.logAllRefUpdates=false", ...args], {
    cwd,
    windowsHide: true,
    env: fixtureEnvironment(),
  });
  return stdout.trim();
}

function gitRunner(
  env?: NodeJS.ProcessEnv,
  confinement: Pick<PrivilegedGitOptions, "mxc" | "platform"> = {},
): PrivilegedGit {
  return new PrivilegedGit({
    appData,
    capturedPath,
    allowLocalRemotes: true,
    ...(env ? { env } : {}),
    ...confinement,
  });
}

function workspaces(git = gitRunner()): ScopeWorkspaces {
  return new ScopeWorkspaces(
    git,
    ({ repo }) => pathToFileURL(repo === scope.origin.repo ? origin : upstream).href,
  );
}

/** Commits the files on a bare repository's main in one Git process. */
async function commitFiles(bare: string, files: Record<string, string>): Promise<void> {
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const running = exec("git", ["--git-dir", bare, "fast-import", "--quiet"], {
    windowsHide: true,
    env: fixtureEnvironment(),
  });
  running.child.stdin?.end(
    [
      "commit refs/heads/main\n",
      "committer Fixture <fixture@example.invalid> 0 +0000\n",
      data("Fixture files"),
      "from refs/heads/main^0\n",
      ...Object.entries(files).map(([path, text]) => `M 100644 inline ${path}\n${data(text)}`),
    ].join(""),
  );
  await running;
}

async function commit(text: string): Promise<string> {
  await writeFile(join(seed, "answer.txt"), text);
  await fixtureGit(seed, "add", "--", "answer.txt");
  await fixtureGit(
    seed,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "Fixture change",
  );
  return fixtureGit(seed, "rev-parse", "HEAD");
}

/** What every test starts from, copied from the template its describe block names. */
const repositories = ["seed", "github.git", "gitlab.git"];
let template: "first" | "second" = "first";
let nestedHead: string;

function enter(directory: string): void {
  root = directory;
  appData = join(root, "app data");
  seed = join(root, "seed");
  origin = join(root, "github.git");
  upstream = join(root, "gitlab.git");
}

beforeAll(async () => {
  templateRoot = await realpath(await mkdtemp(join(tmpdir(), "spi-scope-template-")));
  enter(join(templateRoot, "first"));
  await mkdir(root);
  // No sample hooks: every test copies these folders file by file.
  await fixtureGit(root, "init", "--template=", "--initial-branch", "main", seed);
  await commit("first");
  for (const bare of [origin, upstream]) {
    await fixtureGit(root, "clone", "--template=", "--bare", seed, bare);
  }
  nestedHead = await initNested(join(templateRoot, "nested"));
  await checkout(gitRunner());

  enter(join(templateRoot, "second"));
  await Promise.all(
    repositories.map((name) =>
      cp(join(templateRoot, "first", name), join(root, name), { recursive: true }),
    ),
  );
  await writeFile(join(seed, ".gitattributes"), "crlf.txt text eol=crlf\n");
  await writeFile(join(seed, "crlf.txt"), "one\ntwo\n");
  await fixtureGit(seed, "add", "--", ".gitattributes", "crlf.txt");
  await commit("second");
  await fixtureGit(seed, "push", origin, "HEAD:refs/heads/main");
  await checkout(gitRunner());
});

afterAll(async () => {
  await rm(templateRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  enter(await realpath(await mkdtemp(join(tmpdir(), "spi-scope-test-"))));
  await Promise.all(
    repositories.map((name) =>
      cp(join(templateRoot, template, name), join(root, name), { recursive: true }),
    ),
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function getClone(result: WorkspaceResult) {
  if (!result.ok) throw new Error(result.error);
  if (result.workspace.kind !== "clone") throw new Error("Expected a checkout");
  return result.workspace;
}

async function checkout(git: PrivilegedGit) {
  return getClone(await workspaces(git).prepareAsking(scope));
}

/**
 * The checkout the app made for this template, copied. It is what checkout() makes, but this runner did
 * not make it: a test of the clone itself, or of what a clone was made from, calls checkout().
 */
async function copiedCheckout(git: PrivilegedGit) {
  const from = join(templateRoot, template);
  await cp(join(from, "app data", "repos"), join(appData, "repos"), { recursive: true });
  const [owner = "", repo = ""] = scope.origin.repo.toLowerCase().split("/");
  const directory = join(await realpath(appData), "repos", owner, repo);
  const cwd = join(directory, "checkout");
  const gitDirectory = join(cwd, ".git");
  for (const file of [
    join(gitDirectory, "config"),
    join(gitDirectory, "FETCH_HEAD"),
    join(directory, "clone.config"),
  ]) {
    const text = await readFile(file, "utf8");
    await writeFile(file, text.replaceAll(pathToFileURL(from).href, pathToFileURL(root).href));
  }
  // The index holds each file's times and inode, which the copy changed.
  await fixtureGit(cwd, "update-index", "--refresh");
  expect(await git.remoteUrl({ clone: cwd }, "origin")).toMatchObject({
    ok: true,
    data: `${pathToFileURL(origin).href}\n`,
  });
  return { cwd, gitDirectory };
}

async function linkedWorktree(git: PrivilegedGit, clone: string, id = "thread-1") {
  await fixtureGit(clone, "branch", `test/${id}`, "HEAD");
  const result = await git.addBranchWorktree(clone, id, `test/${id}`);
  if (!result.ok) throw new Error(result.error);
  expect(result.data.worktree.cwd).toBe(join(appData, "worktrees", id));
  return result.data;
}

describe("Asking workspace", () => {
  it("opens Program without touching the filesystem", async () => {
    const program = registry.lookup("program");
    if (!program) throw new Error("Expected Program");
    const git = new PrivilegedGit({ appData, capturedPath: "" });
    expect(await workspaces(git).prepareAsking(program)).toEqual({
      ok: true,
      workspace: { kind: "program" },
    });
    expect(await readdir(root)).not.toContain(basename(appData));
  });

  it("clones once and fetches both remotes for concurrent threads", async () => {
    const prepared: [string[], string[]] = [[], []];
    const git = gitRunner();
    const clone = vi.spyOn(git, "clone");
    const fetch = vi.spyOn(git, "fetch");
    const service = workspaces(git);
    const prepare = (log: string[]) =>
      service.prepareAsking(scope, {
        onPrepare: ({ operation, phase }) => log.push(`${operation}:${phase}`),
      });
    const [a, b] = await Promise.all([prepare(prepared[0]), prepare(prepared[1])]);
    const workspace = getClone(a);
    expect(workspace.readOnly).toBe(true);
    expect(getClone(b)).toEqual(workspace);
    expect(await fixtureGit(workspace.cwd, "remote", "get-url", "origin")).toBe(
      pathToFileURL(origin).href,
    );
    expect(await fixtureGit(workspace.cwd, "remote", "get-url", "upstream")).toBe(
      pathToFileURL(upstream).href,
    );
    expect(prepared).toEqual(
      expect.arrayContaining([
        ["clone:started", "clone:finished"],
        ["fetch:started", "fetch:finished"],
      ]),
    );
    expect(clone).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([, { remote }]) => remote)).toEqual([
      "origin",
      "upstream",
      "origin",
      "upstream",
    ]);
  });

  it("follows a renamed default branch and refreshes upstream before a later read", async () => {
    const workspace = await checkout(gitRunner());
    await fixtureGit(seed, "checkout", "-b", "new-default");
    const oid = await commit("fresh");
    await fixtureGit(seed, "push", origin, "HEAD:refs/heads/new-default");
    await fixtureGit(root, "--git-dir", origin, "symbolic-ref", "HEAD", "refs/heads/new-default");
    await fixtureGit(seed, "push", upstream, "HEAD:refs/heads/main");
    expect(getClone(await workspaces().prepareAsking(scope))).toEqual(workspace);
    expect(await readFile(join(workspace.cwd, "answer.txt"), "utf8")).toBe("fresh");
    expect(await fixtureGit(workspace.cwd, "rev-parse", "refs/remotes/upstream/main")).toBe(oid);
  });

  it("reports a failed clone with the Git error and cleans up before retry", async () => {
    await rename(origin, `${origin}.offline`);
    const service = workspaces();
    const result = await service.prepareAsking(scope);
    expect(result).toMatchObject({ ok: false, operation: "clone", error: /repository|fatal:/i });
    expect(result).not.toHaveProperty("workspace");
    const owner = scope.origin.repo.split("/")[0]?.toLowerCase() ?? "";
    expect(await readdir(join(appData, "repos", owner))).toEqual([]);

    await rename(`${origin}.offline`, origin);
    const workspace = getClone(await service.prepareAsking(scope));
    expect(await readFile(join(workspace.cwd, "answer.txt"), "utf8")).toBe("first");
  });

  it("preserves the checkout as stale on a fetch failure and clears it on recovery", async () => {
    const before = await checkout(gitRunner());
    await rename(upstream, `${upstream}.offline`);
    const service = workspaces();
    expect(await service.prepareAsking(scope)).toMatchObject({
      ok: true,
      workspace: {
        ...before,
        fetchError: { operation: "fetch", remote: "upstream", error: /repository|fatal:/i },
      },
    });
    await rename(`${upstream}.offline`, upstream);
    expect(getClone(await service.prepareAsking(scope))).toEqual(before);
  });

  it("records why a preparation threw, and no fault when the operator stopped it", async () => {
    const git = gitRunner();
    await checkout(git);
    const moved = new ScopeWorkspaces(git, () => pathToFileURL(upstream).href);
    const finished = async (service: ScopeWorkspaces, stop?: AbortController) => {
      const errors: (string | undefined)[] = [];
      const result = await service.prepareAsking(scope, {
        ...(stop ? { signal: stop.signal } : {}),
        onPrepare: ({ phase, error }) => {
          if (phase === "started") stop?.abort();
          else errors.push(error);
        },
      });
      return { result, errors };
    };
    const reason = "Managed clone's origin remote no longer matches the scope.";
    expect(await finished(moved)).toEqual({
      result: { ok: false, operation: "clone", error: reason },
      errors: [reason],
    });
    expect(await finished(workspaces(git), new AbortController())).toMatchObject({
      result: { ok: false, error: "Command aborted." },
      errors: [undefined],
    });
  });

  it("prepares each queued thread in its turn when the one before it was stopped", async () => {
    const git = gitRunner();
    const before = await checkout(git);
    const service = workspaces(git);
    const stop = new AbortController();
    const log: string[] = [];
    const prepare = (name: string, signal?: AbortSignal) =>
      service.prepareAsking(scope, {
        ...(signal ? { signal } : {}),
        onPrepare: ({ phase }) => log.push(`${name} ${phase}`),
      });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const remoteUrl = git.remoteUrl.bind(git);
    vi.spyOn(git, "remoteUrl").mockImplementationOnce(async (...args) => {
      await held;
      return remoteUrl(...args);
    });
    const stopped = prepare("stopped", stop.signal);
    await vi.waitFor(() => expect(log).toEqual(["stopped started"]));
    const root = vi.spyOn(git, "dataRoot");
    const queued = [prepare("next"), prepare("last")];
    await Promise.all(root.mock.results.map(({ value }) => value));
    await new Promise(setImmediate);
    stop.abort();
    release();
    expect(await stopped).toMatchObject({ ok: false, error: "Command aborted." });
    expect((await Promise.all(queued)).map(getClone)).toEqual([before, before]);
    const names = log.filter((_, index) => index % 2 === 0).map((line) => line.split(" ")[0]);
    expect([...names].sort()).toEqual(["last", "next", "stopped"]);
    expect(log).toEqual(names.flatMap((name) => [`${name} started`, `${name} finished`]));
  });

  it.each(["finishes", "fails"])(
    "leaves a clone at once on a stop, and the next start waits until it %s",
    async (end) => {
      const git = gitRunner();
      const service = workspaces(git);
      const stop = new AbortController();
      const log: string[] = [];
      const clone = git.clone.bind(git);
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(git, "clone").mockImplementationOnce(async (...args) => {
        const cloned = await clone(...args);
        stop.abort();
        await held;
        log.push(end);
        if (end === "fails") throw new Error("Clone failed.");
        return cloned;
      });
      const prepare = (name: string, signal?: AbortSignal) =>
        service.prepareAsking(scope, {
          ...(signal ? { signal } : {}),
          onPrepare: ({ phase, operation, error }) =>
            log.push([name, phase, operation, ...(error ? [error] : [])].join(" ")),
        });
      const stopped = await prepare("stopped", stop.signal);
      expect(stopped).toMatchObject({ ok: false, error: "Command aborted." });
      expect(log).toEqual(["stopped started clone", "stopped finished clone"]);
      const next = prepare("next");
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      const workspace = getClone(await next);
      const operation = end === "finishes" ? "fetch" : "clone";
      expect(log.slice(2)).toEqual([
        end,
        `next started ${operation}`,
        `next finished ${operation}`,
      ]);
      expect(await readdir(dirname(dirname(workspace.cwd)))).toEqual([
        basename(dirname(workspace.cwd)),
      ]);
    },
    60_000,
  );
});

describe("a stopped branch start", () => {
  const name = "Retry the port";
  const branch = "spi/retry-the-port";
  let db: DatabaseSync;
  let git: PrivilegedGit;
  let service: ScopeWorkspaces;
  let clone: string;
  const folder = (threadId: string) => join(appData, "worktrees", `thread-${threadId}`);
  const entry = (threadId: string) => join(clone, ".git", "worktrees", `thread-${threadId}`);
  const land = (threadId: string, signal?: AbortSignal) =>
    service.land(
      db,
      scope,
      threadId,
      { target: "fork-main" },
      { name, ...(signal ? { signal } : {}) },
    );
  const missing = (path: string) => expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
  /** Waits in the repository's queue for what a stopped start left running. */
  const settled = async () => getClone(await service.prepareAsking(scope));
  const rows = () => db.prepare("SELECT thread_id FROM thread_workspaces").all();
  const gate = () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { held, release: () => release() };
  };
  const request = {
    target: "request" as const,
    forge: "github" as const,
    repository: scope.origin.repo,
    requestNumber: 42,
    branch: "contributor/port-42",
    head: "",
  };
  const offerRequest = async () => {
    request.head = await fixtureGit(seed, "rev-parse", "HEAD");
    // Origin has the commit already, so the ref is all a push would add.
    await fixtureGit(root, "--git-dir", origin, "update-ref", "refs/pull/42/head", request.head);
  };

  beforeAll(() => {
    template = "second";
  });
  afterAll(() => {
    template = "first";
  });
  beforeEach(async () => {
    db = new DatabaseSync(":memory:");
    git = gitRunner();
    service = workspaces(git);
    clone = (await copiedCheckout(git)).cwd;
  });
  afterEach(() => db.close());

  it.each(["before", "during", "after"])(
    "leaves nothing when stopped %s worktree add",
    async (when) => {
      const stop = new AbortController();
      const create = git.createBranch.bind(git);
      const add = git.addBranchWorktree.bind(git);
      if (when === "before")
        vi.spyOn(git, "createBranch").mockImplementationOnce(async (...args) => {
          const created = await create(...args);
          stop.abort();
          return created;
        });
      else
        vi.spyOn(git, "addBranchWorktree").mockImplementationOnce(async (...args) => {
          const adding = add(...args);
          if (when === "after") await adding;
          else
            await vi.waitFor(() => lstat(join(folder("t1"), ".git")), {
              interval: 1,
              timeout: 20_000,
            });
          stop.abort();
          expect(await adding).toMatchObject({ ok: true });
          return adding;
        });
      expect(await land("t1", stop.signal)).toEqual({ ok: false, error: "Command aborted." });
      await settled();
      await missing(folder("t1"));
      await missing(entry("t1"));
      expect(await fixtureGit(clone, "branch", "--list", "spi/*")).toBe("");
      expect(await land("t1")).toMatchObject({
        ok: true,
        landsIn: { branch, worktree: folder("t1") },
      });
    },
    60_000,
  );

  it("lets the checkout every thread shares finish, so another thread starts after a stop", async () => {
    await commitFiles(
      origin,
      Object.fromEntries([
        ["answer.txt", "third"],
        ...Array.from({ length: 400 }, (_, file) => [`many/${file}.txt`, `${file}\n`]),
      ]),
    );
    const stop = new AbortController();
    const detach = git.checkoutDetached.bind(git);
    vi.spyOn(git, "checkoutDetached").mockImplementationOnce(async (...args) => {
      const checking = detach(...args);
      await vi.waitFor(() => lstat(join(clone, "many", "0.txt")), {
        interval: 1,
        timeout: 20_000,
      });
      stop.abort();
      return checking;
    });
    expect(await land("t1", stop.signal)).toEqual({ ok: false, error: "Command aborted." });
    expect(await land("t2")).toMatchObject({ ok: true, landsIn: { branch } });
    expect(await vi.mocked(git.checkoutDetached).mock.results[0]?.value).toMatchObject({
      ok: true,
    });
    await missing(join(clone, ".git", "index.lock"));
    expect(await fixtureGit(clone, "status", "--porcelain")).toBe("");
  }, 60_000);

  const files = async (...roots: string[]) => {
    const found = await Promise.all(
      roots.map(async (at) =>
        (await readdir(at, { recursive: true, withFileTypes: true }).catch(() => [])).map(
          async (file) => {
            const path = join(file.parentPath, file.name);
            return [path, file.isFile() ? await readFile(path, "base64") : "folder"];
          },
        ),
      ),
    );
    return Object.fromEntries(await Promise.all(found.flat()));
  };
  const refs = (named: string) =>
    fixtureGit(clone, "for-each-ref", "--format=%(refname) %(objectname)", `refs/heads/${named}`);
  const commitIn = (id: string) =>
    fixtureGit(
      folder(id),
      ...["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"],
      ...["commit", "--allow-empty", "-m", "Work"],
    );
  const stage = async (id: string) => {
    await writeFile(join(folder(id), "answer.txt"), "work");
    await fixtureGit(folder(id), "add", "--", "answer.txt");
    await writeFile(join(folder(id), "answer.txt"), "second");
  };
  const lock = (id: string) => writeFile(join(entry(id), "locked"), "initializing");
  const empty = async (directory: string, keep: readonly string[] = []) => {
    for (const file of await readdir(directory))
      if (!keep.includes(file)) await rm(join(directory, file), { recursive: true });
  };
  const leftovers: [string, (id: string) => Promise<unknown>][] = [
    ["a whole worktree", async () => {}],
    ["work saved into it", (id) => writeFile(join(folder(id), "new.txt"), "work")],
    ["a staged change its files no longer show", stage],
    ["a commit", commitIn],
    [
      "a commit on no branch",
      async (id) => {
        await fixtureGit(folder(id), "checkout", "--detach");
        await commitIn(id);
      },
    ],
    [
      "a failed removal, edited since",
      async (id) => {
        await rm(join(folder(id), "crlf.txt"));
        await rm(join(entry(id), "index"));
        await writeFile(join(folder(id), "answer.txt"), "work");
      },
    ],
    ["files Git has no entry for", (id) => rm(entry(id), { recursive: true })],
    ["an entry with no folder", (id) => rm(folder(id), { recursive: true })],
    [
      "an empty entry with no folder",
      async (id) => {
        await rm(folder(id), { recursive: true });
        await empty(entry(id));
      },
    ],
    [
      "a locked entry with no HEAD",
      async (id) => {
        await empty(folder(id), [".git"]);
        await empty(entry(id), ["commondir", "gitdir"]);
        await lock(id);
      },
    ],
    [
      "a branch alone",
      async (id) => {
        await rm(folder(id), { recursive: true });
        await rm(entry(id), { recursive: true });
      },
    ],
    [
      "a branch holding a commit",
      async (id) => {
        await commitIn(id);
        await fixtureGit(clone, "worktree", "remove", folder(id));
      },
    ],
  ];

  it("starts beside every kind of leftover and leaves each byte of it alone", async () => {
    for (const [index, [label, change]] of leftovers.entries()) {
      const threadId = `left-${index}`;
      const held = `spi/${threadId}`;
      const base = await fixtureGit(clone, "rev-parse", "refs/remotes/origin/main");
      expect(await git.createBranch(clone, held, base)).toMatchObject({ ok: true });
      const added = await git.addBranchWorktree(clone, `thread-${threadId}`, held);
      if (!added.ok) throw new Error(added.error);
      await change(threadId);
      const before = [await files(folder(threadId), entry(threadId)), await refs(held)];
      const landed = await service.land(
        db,
        scope,
        threadId,
        { target: "fork-main" },
        { name: threadId },
      );
      if (!landed.ok || landed.landsIn.target === "asking")
        throw new Error(`${label}: ${landed.ok ? "Expected a worktree" : landed.error}`);
      expect(landed.landsIn.branch, label).not.toBe(held);
      // What reads the thread's worktree later goes by the recorded id and path.
      const prepared = await service.prepareThread(db, scope, threadId, landed.landsIn);
      if (!prepared.ok || prepared.workspace.kind !== "worktree")
        throw new Error(`${label}: expected the recorded worktree`);
      const { cwd, worktreeId } = prepared.workspace;
      expect(cwd, label).toBe(landed.landsIn.worktree);
      expect(await git.head({ clone, worktree: { id: worktreeId, cwd } }), label).toMatchObject({
        data: expect.stringContaining(base),
      });
      await service.rollbackLanding(db, threadId);
      expect([await files(folder(threadId), entry(threadId)), await refs(held)], label).toEqual(
        before,
      );
    }
  }, 180_000);

  it.each<[string, (id: string) => Promise<unknown>]>([
    ["a file was saved", (id) => writeFile(join(folder(id), "new.txt"), "work")],
    ["a change was staged", stage],
    [
      "a row names the folder",
      async (id) =>
        db
          .prepare(
            `INSERT INTO thread_workspaces
               (thread_id, repository, clone_path, path, worktree_id, branch, base_ref, head_sha, target, created_at)
             VALUES ('other', 'r', 'c', ?, 'w', 'b', 'ref', 'sha', 'fork-main', 0)`,
          )
          .run(folder(id)),
    ],
  ])(
    "keeps what a stopped start made when %s, and the next start goes round it",
    async (_label, change) => {
      const kept = vi.spyOn(console, "error").mockImplementation(() => {});
      const stop = new AbortController();
      const add = git.addBranchWorktree.bind(git);
      vi.spyOn(git, "addBranchWorktree").mockImplementationOnce(async (...args) => {
        const added = await add(...args);
        await change("t1");
        stop.abort();
        return added;
      });
      try {
        expect(await land("t1", stop.signal)).toEqual({ ok: false, error: "Command aborted." });
        await settled();
        expect(kept).toHaveBeenCalledOnce();
      } finally {
        kept.mockRestore();
      }
      const before = [await files(folder("t1"), entry("t1")), await refs(branch)];
      expect(before[0]).toHaveProperty([join(folder("t1"), "answer.txt")]);
      const landed = await land("t1");
      expect(landed).toMatchObject({ ok: true, landsIn: { branch: `${branch}-t1` } });
      expect([await files(folder("t1"), entry("t1")), await refs(branch)]).toEqual(before);
    },
    60_000,
  );

  it("keeps a branch that moved while its start was stopped", async () => {
    const kept = vi.spyOn(console, "error").mockImplementation(() => {});
    const stop = new AbortController();
    const add = git.addBranchWorktree.bind(git);
    let head = "";
    vi.spyOn(git, "addBranchWorktree").mockImplementationOnce(async (...args) => {
      const added = await add(...args);
      await commitIn("t1");
      head = await fixtureGit(folder("t1"), "rev-parse", "HEAD");
      stop.abort();
      return added;
    });
    try {
      expect(await land("t1", stop.signal)).toMatchObject({ ok: false });
      await settled();
    } finally {
      kept.mockRestore();
    }
    expect(await land("t1")).toMatchObject({ ok: true, landsIn: { branch: `${branch}-t1` } });
    expect(await fixtureGit(clone, "rev-parse", branch)).toBe(head);
    expect(await fixtureGit(folder("t1"), "rev-parse", "HEAD")).toBe(head);
  }, 60_000);

  it.each<
    [string, "worktrees" | "createBranch" | "addBranchWorktree" | "head", boolean, "request"?]
  >([
    ["the worktrees are listed", "worktrees", true],
    ["the worktrees are listed for a request", "worktrees", true, "request"],
    ["a branch is made", "createBranch", true],
    ["a branch name fails", "createBranch", false],
    ["a worktree is added", "addBranchWorktree", true],
    ["a worktree fails to be added", "addBranchWorktree", false],
    ["its commit is read", "head", true],
  ])(
    "stops at once while %s, and undoes it before the next thread starts",
    async (_label, step, works, target) => {
      if (target) await offerRequest();
      const calls = (["resolveRef", "createBranch", "addBranchWorktree"] as const).map((name) =>
        vi.spyOn(git, name),
      );
      const counts = () => calls.map((call) => call.mock.calls.length);
      const [reached, end] = [gate(), gate()];
      const run = git[step].bind(git) as (...args: unknown[]) => Promise<ExecResult<never>>;
      vi.spyOn(git, step).mockImplementationOnce(async (...args: unknown[]) => {
        const result = works
          ? await run(...args)
          : { ok: false as const, error: "Late failure.", code: 1 };
        reached.release();
        await end.held;
        return result;
      });
      const kept = vi.spyOn(console, "error").mockImplementation(() => {});
      const stop = new AbortController();
      const log: string[] = [];
      const drop = git.deleteBranch.bind(git);
      vi.spyOn(git, "deleteBranch").mockImplementation(async (...args) => {
        const dropped = await drop(...args);
        log.push("undone");
        return dropped;
      });
      try {
        const stopped = target
          ? service.land(db, scope, "t1", request, { signal: stop.signal })
          : land("t1", stop.signal);
        await reached.held;
        let ran: number[] | undefined;
        const onPrepare = ({ phase }: { phase: string }) => {
          ran ??= counts();
          log.push(phase);
        };
        const next = service.land(db, scope, "t2", { target: "fork-main" }, { name, onPrepare });
        stop.abort();
        expect(await stopped).toEqual({ ok: false, error: "Command aborted." });
        expect(log).toEqual([]);
        const begun = counts();
        end.release();
        expect(await next).toMatchObject({ ok: true, landsIn: { branch } });
        const made = step !== "worktrees" && (step !== "createBranch" || works);
        expect(log).toEqual([...(made ? ["undone"] : []), "started", "finished"]);
        // Nothing but its undo ran for the stopped thread before the next one started.
        expect(ran).toEqual(begun);
        expect(kept).not.toHaveBeenCalled();
      } finally {
        end.release();
        kept.mockRestore();
      }
      await missing(folder("t1"));
      await missing(entry("t1"));
      expect(rows()).toEqual([{ thread_id: "t2" }]);
    },
    60_000,
  );

  it("returns the landing whole when the stop comes with its row", async () => {
    const stop = new AbortController();
    service.keepWorktree(db, "t1");
    db.function("stop", () => {
      stop.abort();
      return null;
    });
    db.exec("CREATE TRIGGER stopping AFTER INSERT ON thread_workspaces BEGIN SELECT stop(); END");
    const landed = await land("t1", stop.signal);
    expect(stop.signal.aborted).toBe(true);
    expect(landed).toMatchObject({ ok: true, landsIn: { branch, worktree: folder("t1") } });
    expect(rows()).toEqual([{ thread_id: "t1" }]);
    expect(await files(folder("t1"))).toHaveProperty([join(folder("t1"), "answer.txt")]);
  }, 60_000);

  /** Another operation's worktree at a thread's folder, on no branch. */
  const detached = (id: string) =>
    fixtureGit(clone, "worktree", "add", "--detach", folder(id), "refs/remotes/origin/main");
  const foreign = async (id: string) => {
    await detached(id);
    await commitIn(id);
  };

  it.each<[string, (id: string) => Promise<unknown>, boolean]>([
    ["came first", foreign, false],
    [
      "came after its own add failed, on the branch it made",
      (id) => fixtureGit(clone, "worktree", "add", folder(id), branch),
      true,
    ],
  ])(
    "leaves a worktree it did not add when one %s",
    async (_label, change, onBranch) => {
      const add = git.addBranchWorktree.bind(git);
      let before: unknown;
      vi.spyOn(git, "addBranchWorktree").mockImplementationOnce(async (...args) => {
        const failed = { ok: false as const, error: "Git failed.", code: 128 };
        await change("t1");
        const result = onBranch ? failed : await add(...args);
        before = await files(folder("t1"), entry("t1"));
        return result;
      });
      const landed = await land("t1");
      expect(landed).toMatchObject({
        ok: false,
        error: onBranch ? "Git failed." : expect.stringContaining("already exists"),
      });
      expect(await files(folder("t1"), entry("t1"))).toEqual(before);
      expect((await refs(branch)) !== "").toBe(onBranch);
      expect(await land("t1")).toMatchObject({ ok: true });
      expect(await files(folder("t1"), entry("t1"))).toEqual(before);
    },
    60_000,
  );

  it.each<[string, (id: string) => Promise<unknown>]>([
    ["holding a commit", foreign],
    ["at the same commit", detached],
  ])(
    "leaves a worktree %s that took its own's place while its undo waited",
    async (_label, change) => {
      const landed = await land("t1");
      if (!landed.ok) throw new Error(landed.error);
      const [reached, end] = [gate(), gate()];
      const fetch = git.fetch.bind(git);
      vi.spyOn(git, "fetch").mockImplementationOnce(async (...args) => {
        reached.release();
        await end.held;
        return fetch(...args);
      });
      const other = service.prepareAsking(scope);
      await reached.held;
      const undone = landed.undo?.();
      await fixtureGit(clone, "worktree", "remove", folder("t1"));
      await change("t1");
      const before = await files(folder("t1"), entry("t1"));
      end.release();
      await undone;
      getClone(await other);
      expect(await files(folder("t1"), entry("t1"))).toEqual(before);
      expect(await refs(branch)).toBe("");
    },
    60_000,
  );

  it("neither deletes nor creates a branch through a symbolic ref", async () => {
    const point = (held: string, to: string) =>
      fixtureGit(clone, "symbolic-ref", `refs/heads/${held}`, `refs/heads/${to}`);
    const pointsAt = (held: string) => fixtureGit(clone, "symbolic-ref", `refs/heads/${held}`);
    const base = await fixtureGit(clone, "rev-parse", "refs/remotes/origin/main");
    await fixtureGit(clone, "branch", "work/other", base);
    const kept = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const stop = new AbortController();
      const create = git.createBranch.bind(git);
      vi.spyOn(git, "createBranch").mockImplementationOnce(async (...args) => {
        const created = await create(...args);
        await point(branch, "work/other");
        stop.abort();
        return created;
      });
      expect(await land("t1", stop.signal)).toEqual({ ok: false, error: "Command aborted." });
      await settled();
      expect(await pointsAt(branch)).toBe("refs/heads/work/other");
      expect(await refs("work/other")).toBe(`refs/heads/work/other ${base}`);

      expect(await land("t2")).toMatchObject({ ok: true, landsIn: { branch: `${branch}-t2` } });
      await point(`${branch}-t2`, "work/other");
      await service.rollbackLanding(db, "t2");
      expect(await pointsAt(`${branch}-t2`)).toBe("refs/heads/work/other");
      expect(await refs("work/other")).toBe(`refs/heads/work/other ${base}`);
      expect(kept).toHaveBeenCalledTimes(2);
    } finally {
      kept.mockRestore();
    }
    await point("spi/ahead", "work/none");
    expect(await git.createBranch(clone, "spi/ahead", base)).toMatchObject({ ok: false });
    expect(await refs("work/none")).toBe("");
  }, 60_000);

  it("steps past a branch whose lock a killed Git left", async () => {
    const lockOf = (held: string) => join(clone, ".git", "refs", "heads", `${held}.lock`);
    await mkdir(dirname(lockOf(branch)), { recursive: true });
    for (const held of [branch, "spi/cccccccc-3"]) await writeFile(lockOf(held), "");
    expect(await land("aaaaaaaa-1")).toMatchObject({
      ok: true,
      landsIn: { branch: `${branch}-aaaaaa` },
    });
    expect(
      await service.land(db, scope, "cccccccc-3", { target: "fork-main" }, { name: "…" }),
    ).toMatchObject({
      ok: true,
      landsIn: { branch: expect.stringMatching(/^spi\/cccccccc-3-[0-9a-f]{8}$/u) },
    });
    expect(await readFile(lockOf(branch), "utf8")).toBe("");
  }, 60_000);

  describe("on a request's own branch", () => {
    beforeEach(offerRequest);

    it.each([
      ["keeps the branch that was there", true],
      ["removes the branch it made", false],
    ])(
      "%s, after a stop and when the landing cannot be recorded",
      async (_label, existed) => {
        if (existed)
          expect(await git.createBranch(clone, request.branch, request.head)).toMatchObject({
            ok: true,
          });
        const before = await refs(request.branch);
        const stop = new AbortController();
        const add = git.addBranchWorktree.bind(git);
        vi.spyOn(git, "addBranchWorktree").mockImplementationOnce(async (...args) => {
          const added = await add(...args);
          stop.abort();
          return added;
        });
        expect(await service.land(db, scope, "t1", request, { signal: stop.signal })).toEqual({
          ok: false,
          error: "Command aborted.",
        });
        await settled();
        await missing(folder("t1"));
        expect(await refs(request.branch)).toBe(before);

        const landed = await service.land(db, scope, "t1", request);
        if (!landed.ok) throw new Error(landed.error);
        await landed.undo?.();
        await missing(folder("t1"));
        expect(await refs(request.branch)).toBe(before);
        expect(await service.land(db, scope, "t1", request)).toMatchObject({ ok: true });
      },
      60_000,
    );

    /** Holds each fetch from origin open while the gate file is there. */
    const holdFetches = async (gate: string, reached: string) => {
      const script = join(root, "hold.mjs");
      await writeFile(
        script,
        `import { spawnSync } from "node:child_process";
         import { existsSync, writeFileSync } from "node:fs";
         const [gate, reached, repository] = process.argv.slice(2);
         if (existsSync(gate)) writeFileSync(reached, "");
         while (existsSync(gate)) await new Promise((resolve) => setTimeout(resolve, 20));
         const { status } = spawnSync("git", ["upload-pack", repository], { stdio: "inherit" });
         process.exit(status ?? 1);`,
      );
      const command = [process.execPath, script, gate, reached]
        .map((word) => `'${word}'`)
        .join(" ");
      for (const config of [join(clone, ".git", "config"), join(dirname(clone), "clone.config")])
        await fixtureGit(root, "config", "--file", config, "remote.origin.uploadpack", command);
    };

    it.each([
      ["the repository's fetch", false],
      ["the request's fetch", true],
    ])(
      "stops at once during %s, which finishes before another thread starts",
      async (_label, ofRequest) => {
        const [gate, reached] = [join(root, "gate"), join(root, "reached")];
        await holdFetches(gate, reached);
        const log: string[] = [];
        const prepare = (name: string, signal?: AbortSignal) => ({
          ...(signal ? { signal } : {}),
          onPrepare: ({ phase }: { phase: string }) => log.push(`${name} ${phase}`),
        });
        const fetch = git.fetch.bind(git);
        let held: ReturnType<typeof fetch> | undefined;
        const fetches = vi.spyOn(git, "fetch").mockImplementation(async (...args) => {
          if (held || !!args[1].ref !== ofRequest) return fetch(...args);
          await writeFile(gate, "");
          held = fetch(...args);
          const fetched = await held;
          log.push("fetch ended");
          return fetched;
        });
        const [stop, leave] = [new AbortController(), new AbortController()];
        try {
          const stopped = service.land(db, scope, "t1", request, prepare("t1", stop.signal));
          await vi.waitFor(() => lstat(reached), { interval: 5, timeout: 20_000 });
          const queued = service.prepareAsking(scope, prepare("queued", leave.signal));
          const next = service.land(
            db,
            scope,
            "t2",
            { target: "fork-main" },
            { name, ...prepare("t2") },
          );
          stop.abort();
          expect(await stopped).toEqual({ ok: false, error: "Command aborted." });
          leave.abort();
          expect(await queued).toMatchObject({ ok: false, error: "Command aborted." });
          const begun = fetches.mock.calls.length;
          expect(log).toEqual(["t1 started", "t1 finished"]);
          await rm(gate);
          expect(await held).toMatchObject({ ok: true });
          expect(await next).toMatchObject({ ok: true, landsIn: { branch } });
          expect(log).toEqual([
            "t1 started",
            "t1 finished",
            "fetch ended",
            "t2 started",
            "t2 finished",
          ]);
          expect(fetches.mock.calls.length).toBe(begun + 2);
        } finally {
          await rm(gate, { force: true });
        }
        const left = await readdir(join(clone, ".git"), { recursive: true });
        expect(left.filter((file) => file.endsWith(".lock"))).toEqual([]);
        await missing(folder("t1"));
        await missing(entry("t1"));
        expect(await refs(request.branch)).toBe("");
        expect(rows()).toEqual([{ thread_id: "t2" }]);
      },
      60_000,
    );

    it("refuses a branch a leftover has checked out and names its folder", async () => {
      await git.createBranch(clone, request.branch, request.head);
      await git.addBranchWorktree(clone, "thread-old", request.branch);
      await writeFile(join(folder("old"), "new.txt"), "work");
      const before = await files(folder("old"), entry("old"));
      const landed = await service.land(db, scope, "t1", request);
      expect(landed).toMatchObject({ ok: false });
      expect(landed.ok ? "" : landed.error.replaceAll("\\", "/")).toContain(
        folder("old").replaceAll("\\", "/"),
      );
      expect(await files(folder("old"), entry("old"))).toEqual(before);
      await missing(folder("t1"));
    }, 60_000);
  });
});

describe("thread worktrees", () => {
  it("gives each destination its settled base and two threads two worktrees", async () => {
    await fixtureGit(seed, "checkout", "-b", "fork_integration");
    const integration = await commit("integration");
    await fixtureGit(seed, "push", origin, "HEAD:refs/heads/fork_integration");
    await fixtureGit(seed, "checkout", "main");
    const main = await fixtureGit(origin, "rev-parse", "refs/heads/main");
    const upstreamHead = await fixtureGit(upstream, "rev-parse", "HEAD");
    const db = new DatabaseSync(":memory:");
    const service = workspaces();
    try {
      const cases = [
        ["main-thread", "fork-main", main],
        ["integration-thread", "fork-integration", integration],
        ["upstream-thread", "upstream", upstreamHead],
      ] as const;
      const worktrees = new Set<string>();
      for (const [threadId, target, expected] of cases) {
        const landed = await service.land(db, scope, threadId, { target });
        expect(landed).toMatchObject({
          ok: true,
          landsIn: { target, branch: `spi/${threadId}`, head: expected },
        });
        if (!landed.ok || landed.landsIn.target === "asking")
          throw new Error(landed.ok ? "Expected a worktree" : landed.error);
        expect(await fixtureGit(landed.landsIn.worktree, "branch", "--show-current")).toBe(
          `spi/${threadId}`,
        );
        worktrees.add(landed.landsIn.worktree);
      }
      expect(db.prepare("SELECT COUNT(*) AS count FROM thread_workspaces").get()?.count).toBe(3);
      expect(worktrees.size).toBe(3);
      const clone = getClone(await service.prepareAsking(scope));
      expect(await readFile(join(clone.gitDirectory, "config"))).toEqual(
        await readFile(join(dirname(clone.cwd), "clone.config")),
      );
    } finally {
      db.close();
    }
  }, 120_000);

  it("fetches a fork request head, serializes its branch and reuses it after release", async () => {
    await fixtureGit(seed, "checkout", "-b", "review/port-42");
    const head = await commit("request");
    await fixtureGit(seed, "push", origin, "HEAD:refs/pull/42/head");
    await fixtureGit(seed, "checkout", "main");
    const db = new DatabaseSync(":memory:");
    const git = gitRunner();
    const service = workspaces(git);
    try {
      const request = {
        target: "request" as const,
        forge: "github" as const,
        repository: scope.origin.repo,
        requestNumber: 42,
        branch: "contributor/port-42",
        head,
      };
      const [first, second] = await Promise.all([
        service.land(db, scope, "request-one", request),
        service.land(db, scope, "request-two", request),
      ]);
      expect(first).toMatchObject({
        ok: true,
        landsIn: {
          target: "request",
          branch: request.branch,
          head,
          forge: "github",
          repository: scope.origin.repo,
          requestNumber: 42,
          sourceBranch: request.branch,
        },
      });
      expect(second).toMatchObject({
        ok: false,
        error: expect.stringMatching(/contributor\/port-42.*request-one/u),
      });
      const firstResult = first;
      if (!firstResult.ok || firstResult.landsIn.target === "asking")
        throw new Error(firstResult.ok ? "Expected a worktree" : firstResult.error);
      const clone = getClone(await service.prepareAsking(scope)).cwd;
      expect(await fixtureGit(clone, "rev-parse", "refs/spi/requests/github/42")).toBe(head);
      await git.rollbackWorktree({
        clone,
        worktree: { id: "thread-request-one", cwd: firstResult.landsIn.worktree },
      });
      db.prepare("DELETE FROM thread_workspaces WHERE thread_id = ?").run("request-one");
      await fixtureGit(
        clone,
        "update-ref",
        `refs/heads/${request.branch}`,
        "refs/remotes/origin/main",
      );
      expect(await service.land(db, scope, "request-mismatch", request)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/no longer points.*observed request head/u),
      });
      await fixtureGit(clone, "update-ref", `refs/heads/${request.branch}`, head);
      expect(await service.land(db, scope, "request-three", request)).toMatchObject({
        ok: true,
        landsIn: { target: "request", branch: request.branch, head },
      });
    } finally {
      db.close();
    }
  }, 120_000);

  it("fetches a GitLab merge request ref and refuses an observed-head mismatch", async () => {
    await fixtureGit(seed, "checkout", "-b", "review/gitlab-7");
    const head = await commit("gitlab request");
    await fixtureGit(seed, "push", upstream, "HEAD:refs/merge-requests/7/head");
    await fixtureGit(seed, "checkout", "main");
    const db = new DatabaseSync(":memory:");
    const service = workspaces();
    try {
      const request = {
        target: "request" as const,
        forge: "gitlab" as const,
        repository: scope.upstream?.repo ?? "",
        requestNumber: 7,
        branch: "review/gitlab-7",
      };
      expect(
        await service.land(db, scope, "request-wrong-head", { ...request, head: "a".repeat(40) }),
      ).toMatchObject({ ok: false, error: expect.stringMatching(/does not match/u) });
      expect(
        await service.land(db, scope, "request-right-head", { ...request, head }),
      ).toMatchObject({
        ok: true,
        landsIn: {
          target: "request",
          forge: "gitlab",
          repository: request.repository,
          requestNumber: 7,
          head,
        },
      });
    } finally {
      db.close();
    }
  }, 120_000);

  it("leaves a failed writable landing without a worktree and says why", async () => {
    const db = new DatabaseSync(":memory:");
    const service = workspaces();
    try {
      const result = await service.land(db, scope, "missing-base", {
        target: "fork-integration",
      });
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringMatching(/fork_integration/u),
      });
      expect(db.prepare("SELECT COUNT(*) AS count FROM thread_workspaces").get()?.count).toBe(0);
    } finally {
      db.close();
    }
  });

  it("marks a deleted thread's worktree as kept without reading or removing it", async () => {
    const db = new DatabaseSync(":memory:");
    const git = gitRunner();
    const service = workspaces(git);
    try {
      const landed = await service.land(db, scope, "delete-ignored", { target: "fork-main" });
      if (!landed.ok || landed.landsIn.target === "asking")
        throw new Error(landed.ok ? "Expected a worktree" : landed.error);
      const path = landed.landsIn.worktree;
      await writeFile(join(path, "local-only.txt"), "local");
      const status = vi.spyOn(git, "statusAll");
      const rollback = vi.spyOn(git, "rollbackWorktree");
      expect(await service.keepWorktree(db, "delete-ignored")).toMatchObject({
        worktree: "kept",
        reason: expect.stringContaining("kept"),
      });
      expect(status).not.toHaveBeenCalled();
      expect(rollback).not.toHaveBeenCalled();
      expect(await readFile(join(path, "local-only.txt"), "utf8")).toBe("local");
      expect(await fixtureGit(path, "branch", "--show-current")).toBe("spi/delete-ignored");
      expect((await lstat(path)).isDirectory()).toBe(true);
      expect(
        db
          .prepare(
            "SELECT branch, path, deleted_at, reason FROM thread_workspaces WHERE thread_id = ?",
          )
          .get("delete-ignored"),
      ).toMatchObject({
        branch: "spi/delete-ignored",
        path,
        deleted_at: expect.any(Number),
        reason: expect.stringContaining("kept"),
      });
    } finally {
      db.close();
    }
  });

  it("rolls back a newly allocated landing when the journal cannot record it", async () => {
    const db = new DatabaseSync(":memory:");
    const service = workspaces();
    try {
      const landed = await service.land(db, scope, "rollback-journal", { target: "fork-main" });
      if (!landed.ok || landed.landsIn.target === "asking")
        throw new Error(landed.ok ? "Expected a worktree" : landed.error);
      await service.rollbackLanding(db, "rollback-journal");
      await expect(lstat(landed.landsIn.worktree)).rejects.toMatchObject({ code: "ENOENT" });
      expect(db.prepare("SELECT COUNT(*) AS count FROM thread_workspaces").get()?.count).toBe(0);
    } finally {
      db.close();
    }
  });

  it("names a branch from its words, steps past a held name and frees one it discards", async () => {
    await fixtureGit(seed, "push", origin, "HEAD:refs/heads/spi/on-origin");
    const db = new DatabaseSync(":memory:");
    const service = workspaces();
    const land = async (threadId: string, name: string) => {
      const landed = await service.land(db, scope, threadId, { target: "fork-main" }, { name });
      if (!landed.ok || landed.landsIn.target === "asking")
        throw new Error(landed.ok ? "Expected a worktree" : landed.error);
      return landed.landsIn;
    };
    try {
      const first = await land("aaaaaaaa-1", "Fix: storage's Retry, please!");
      expect(first.branch).toBe("spi/fix-storage-s-retry-please");
      expect((await land("bbbbbbbb-2", "fix storage s retry please")).branch).toBe(
        "spi/fix-storage-s-retry-please-bbbbbb",
      );
      expect((await land("cccccccc-3", "on origin")).branch).toBe("spi/on-origin-cccccc");
      expect((await land("dddddddd-4", "…")).branch).toBe("spi/dddddddd-4");

      await writeFile(join(first.worktree, "new.txt"), "unpushed\n");
      const clone = getClone(await service.prepareAsking(scope)).cwd;
      expect(await service.rollbackLanding(db, "aaaaaaaa-1")).toEqual({ branch: first.branch });
      await expect(lstat(first.worktree)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fixtureGit(clone, "branch", "--list", first.branch)).toBe("");
      expect((await land("eeeeeeee-5", "Fix storage's retry please")).branch).toBe(first.branch);
    } finally {
      db.close();
    }
  }, 120_000);
});

function shellQuote(path: string): string {
  return `'${path.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
}

/** The real Git behind a script that adds its label to a log. */
async function labelledGit(script: string, label: string, log: string): Promise<void> {
  const real = await exec("/bin/sh", ["-c", "command -v git"], { env: { PATH: capturedPath } });
  await writeFile(
    script,
    `#!/bin/sh\necho ${label} >> ${shellQuote(log)}\nexec ${shellQuote(real.stdout.trim())} "$@"\n`,
    { mode: 0o755 },
  );
}

async function takeLabels(log: string): Promise<string[]> {
  const seen = new Set((await readFile(log, "utf8")).trim().split("\n"));
  await rm(log);
  return [...seen];
}

async function markerScript(script: string, marker: string): Promise<void> {
  await writeFile(script, `#!/bin/sh\nprintf ran > ${shellQuote(marker)}\n`, { mode: 0o755 });
}

async function markerRan(marker: string): Promise<boolean> {
  return (await readdir(root)).includes(basename(marker));
}

/** Proves the canary fires without the guard, so its absence afterwards means something. */
async function expectCanary(marker: string, skip: TestContext["skip"], label?: string) {
  const ran = await markerRan(marker);
  skip(
    process.platform === "win32" && !ran,
    "Git for Windows did not run the shell canary, so its absence would prove nothing.",
  );
  expect(ran, label).toBe(true);
  await rm(marker);
}

async function nestedRepository(directory: string): Promise<string> {
  await cp(join(templateRoot, "nested"), directory, { recursive: true });
  return nestedHead;
}

async function initNested(directory: string): Promise<string> {
  await fixtureGit(root, "init", "--template=", "--initial-branch", "main", directory);
  await writeFile(join(directory, "f"), "x");
  await fixtureGit(directory, "add", "--", "f");
  await fixtureGit(
    directory,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "Nested",
  );
  return fixtureGit(directory, "rev-parse", "HEAD");
}

async function plantConfig(config: string, script: string): Promise<void> {
  for (const [key, value] of [
    ["core.fsmonitor", shellQuote(script)],
    ["core.sshCommand", shellQuote(script)],
    ["alias.status", `!${shellQuote(script)}`],
    ["credential.helper", `!${shellQuote(script)}`],
  ] as const) {
    await fixtureGit(root, "config", "--file", config, key, value);
  }
}

type Read = (git: PrivilegedGit, target: WorktreeTarget) => Promise<ExecResult<unknown>>;
/** Every read the Thread tab makes, each with the guards of the commit beside it. */
const reads: Record<string, Read> = {
  status: (git, target) => git.status(target),
  "status of all": (git, target) => git.statusAll(target),
  diff: (git, target) => git.diff(target),
  "diff of one path": (git, target) => git.diff(target, "HEAD", {}, "answer.txt"),
  numstat: (git, target) => git.numstat(target, "HEAD"),
};

it.each([
  ["", String.raw`C:\Windows`],
  [String.raw`\WinNT`, String.raw`C:\Windows`],
  ["C:", String.raw`C:\Windows`],
  [String.raw`\\server\share`, String.raw`C:\Windows`],
  [String.raw`C:\Windows`, String.raw`C:\Windows`],
  ["d:/WinNT", "d:/WinNT"],
] as const)("normalizes privileged Git Windows environment for %j", (SystemRoot, root) => {
  const environment = privilegedGitEnvironment(
    String.raw`C:\tools\git.exe`,
    { SystemRoot },
    "win32",
  );

  expect(environment.env).toEqual({ SystemRoot: root, WINDIR: root });
  expect(environment.capturedPath.split(";")).toEqual([
    String.raw`C:\tools`,
    win32.join(root, "System32"),
    root,
  ]);
});

describe("privileged Git", () => {
  it("runs no hook planted in the clone on a read or a commit", async ({ skip }) => {
    const git = gitRunner();
    const workspace = await checkout(git);
    const target = await linkedWorktree(git, workspace.cwd);
    const marker = join(root, "hook-ran");
    const hooks = join(workspace.gitDirectory, "hooks");
    await mkdir(hooks, { recursive: true });
    for (const name of [
      "pre-commit",
      "prepare-commit-msg",
      "commit-msg",
      "post-commit",
      "post-index-change",
      "reference-transaction",
    ])
      await markerScript(join(hooks, name), marker);
    await writeFile(join(target.worktree.cwd, "answer.txt"), "changed");
    for (const [name, read] of Object.entries(reads)) {
      expect(await read(git, target), name).toMatchObject({ ok: true });
      expect(await markerRan(marker), name).toBe(false);
    }
    if (macOnly) return;
    await plainGit(
      target.worktree.cwd,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qam",
      "Plain",
    );
    await expectCanary(marker, skip, "plain commit runs the hooks");
    await writeFile(join(target.worktree.cwd, "answer.txt"), "changed again");
    expect(await git.add(target, ["."])).toMatchObject({ ok: true });
    expect(await git.commit(target, "Confined", identity)).toMatchObject({ ok: true });
    expect(await markerRan(marker)).toBe(false);
  });

  it("does not run a hook planted in the clone", async () => {
    const git = gitRunner();
    const workspace = await checkout(git);
    const hook = join(workspace.gitDirectory, "hooks", "post-checkout");
    await mkdir(dirname(hook), { recursive: true });
    const marker = join(root, "hook-ran");
    await markerScript(hook, marker);

    await linkedWorktree(git, workspace.cwd);
    expect(await fixtureGit(workspace.cwd, "worktree", "list", "--porcelain", "-z")).toMatch(
      /\0worktree [^\0]*thread-1\0/u,
    );
    expect(await readdir(root)).not.toContain(basename(marker));
  });

  it("refuses hostile clone config before Git can run a configured program", async () => {
    const git = gitRunner();
    const workspace = await checkout(git);
    const script = join(root, "program.sh");
    const marker = join(root, "config-ran");
    await markerScript(script, marker);
    await plantConfig(join(workspace.gitDirectory, "config"), script);

    const result = await git.status({ clone: workspace.cwd }).catch((error: unknown) => error);
    expect(await readdir(root)).not.toContain(basename(marker));
    expect(result).toEqual(new Error("Managed clone Git configuration changed."));
  });

  it("refuses every read and the commit on hostile clone config", async () => {
    const git = gitRunner();
    const workspace = await checkout(git);
    const target = await linkedWorktree(git, workspace.cwd);
    const script = join(root, "program.sh");
    const marker = join(root, "config-ran");
    await markerScript(script, marker);
    await plantConfig(join(workspace.gitDirectory, "config"), script);

    for (const [name, read] of Object.entries(reads)) {
      await expect(read(git, target), name).rejects.toThrow(
        "Managed clone Git configuration changed.",
      );
    }
    expect(await git.commit(target, "Hostile", identity, { all: true })).toMatchObject({
      ok: false,
      refused: "workspace-not-trusted",
    });
    expect(await readdir(root)).not.toContain(basename(marker));
  });

  it("ignores hostile worktree config and refuses attempts to enable it", async () => {
    const git = gitRunner();
    const workspace = await copiedCheckout(git);
    const target = await linkedWorktree(git, workspace.cwd);
    const script = join(root, "program.sh");
    const marker = join(root, "worktree-config-ran");
    await markerScript(script, marker);
    await plantConfig(
      join(workspace.gitDirectory, "worktrees", target.worktree.id, "config.worktree"),
      script,
    );

    expect(await git.status(target)).toMatchObject({ ok: true, data: "" });
    expect(await readdir(root)).not.toContain(basename(marker));

    await fixtureGit(
      root,
      "config",
      "--file",
      join(workspace.gitDirectory, "config"),
      "extensions.worktreeConfig",
      "true",
    );
    const result = await git.status(target).catch((error: unknown) => error);
    expect(await readdir(root)).not.toContain(basename(marker));
    expect(result).toEqual(new Error("Managed clone Git configuration changed."));
  });

  it("refuses a worktree whose .git file points to another valid worktree", async () => {
    const git = gitRunner();
    const workspace = await copiedCheckout(git);
    const target = await linkedWorktree(git, workspace.cwd);
    const other = await linkedWorktree(git, workspace.cwd, "thread-2");
    const dotGit = join(target.worktree.cwd, ".git");
    expect(await git.status(target)).toMatchObject({ ok: true });
    const repointed = await readFile(join(other.worktree.cwd, ".git"));
    await rm(dotGit);
    await writeFile(dotGit, repointed);

    for (const [name, read] of Object.entries(reads)) {
      await expect(read(git, target), name).rejects.toThrow(
        "Worktree .git file does not point to its recorded Git directory.",
      );
    }
    expect(await git.commit(target, "Repointed", identity, { all: true })).toEqual(
      expect.objectContaining({ ok: false, refused: "workspace-not-trusted" }),
    );
    expect(await fixtureGit(other.worktree.cwd, "log", "-1", "--format=%s")).toBe("Fixture change");
  });

  it("pins the common directory when a worktree's commondir is repointed", async ({ skip }) => {
    const git = gitRunner();
    const workspace = await copiedCheckout(git);
    const target = await linkedWorktree(git, workspace.cwd);
    const script = join(root, "program.sh");
    const marker = join(root, "commondir-ran");
    await fixtureGit(target.worktree.cwd, "checkout", "--detach");
    await markerScript(script, marker);
    const hostile = join(root, "hostile");
    await fixtureGit(root, "clone", "--no-local", origin, hostile);
    await fixtureGit(hostile, "config", "core.fsmonitor", shellQuote(script));
    await writeFile(
      join(workspace.gitDirectory, "worktrees", target.worktree.id, "commondir"),
      `${join(hostile, ".git")}\n`,
    );
    await fixtureGit(target.worktree.cwd, "status", "--porcelain").catch(() => undefined);
    await expectCanary(marker, skip);

    for (const [name, read] of Object.entries(reads)) {
      expect(await read(git, target), name).toMatchObject({ ok: true });
      expect(await markerRan(marker), name).toBe(false);
    }
  });

  it("never looks inside a nested repository in a worktree", async ({ skip }) => {
    const git = gitRunner();
    const workspace = await copiedCheckout(git);
    const target = await linkedWorktree(git, workspace.cwd);
    const script = join(root, "program.sh");
    const marker = join(root, "nested-ran");
    await markerScript(script, marker);
    const elsewhere = join(root, "elsewhere");
    const oid = await nestedRepository(elsewhere);
    await fixtureGit(elsewhere, "config", "core.fsmonitor", shellQuote(script));
    const sub = join(target.worktree.cwd, "sub");
    await cp(elsewhere, sub, { recursive: true });
    await fixtureGit(
      target.worktree.cwd,
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${oid},sub`,
    );

    type Run = (target: GitTarget) => Promise<ExecResult<string>>;
    const status: Run = (target) => git.status(target);
    const quiet = async (state: string, runs: Record<string, Run>) => {
      await fixtureGit(target.worktree.cwd, "status", "--porcelain");
      await expectCanary(marker, skip, `${state}: Git without the guard runs it`);
      for (const [name, run] of Object.entries(runs)) {
        expect(await run(target)).toMatchObject({ ok: true });
        expect(await markerRan(marker), `${state}: ${name}`).toBe(false);
      }
    };
    await quiet("core.fsmonitor", {
      status,
      "diff HEAD": (target) => git.diff(target),
      "diff a named ref": (target) => git.diff(target, "refs/spi/asking"),
      "diff of the nested path": (target) => git.diff(target, "HEAD", {}, "sub"),
      numstat: (target) => git.numstat(target, "HEAD"),
      "status of all": () => git.statusAll(target),
      "push dry run": () =>
        git.push(target, {
          remote: "origin",
          source: "HEAD",
          destination: "refs/heads/spi-hostile-config",
          dryRun: true,
        }),
    });

    const nested = join(sub, ".git");
    await fixtureGit(root, "config", "--file", join(nested, "config"), "--unset", "core.fsmonitor");
    await fixtureGit(
      root,
      "config",
      "--file",
      join(nested, "config"),
      "filter.canary.clean",
      shellQuote(script),
    );
    await mkdir(join(nested, "info"), { recursive: true });
    await writeFile(join(nested, "info", "attributes"), "* filter=canary\n");
    await writeFile(join(sub, "f"), "y");
    await quiet("clean filter", {
      status,
      numstat: (target) => git.numstat(target, "HEAD"),
      "status of all": () => git.statusAll(target),
      "push dry run": () =>
        git.push(target, {
          remote: "origin",
          source: "HEAD",
          destination: "refs/heads/spi-hostile-config",
          dryRun: true,
        }),
    });

    const outside = join(root, "outside.git");
    await rename(nested, outside);
    await fixtureGit(
      root,
      "config",
      "--file",
      join(outside, "config"),
      "core.fsmonitor",
      shellQuote(script),
    );
    await fixtureGit(root, "config", "--file", join(outside, "config"), "core.worktree", sub);
    await writeFile(join(sub, ".git"), `gitdir: ${outside}\n`);
    await quiet(".git file outside the worktree", {
      status,
      numstat: (target) => git.numstat(target, "HEAD"),
      "status of all": () => git.statusAll(target),
      "push dry run": () =>
        git.push(target, {
          remote: "origin",
          source: "HEAD",
          destination: "refs/heads/spi-hostile-config",
          dryRun: true,
        }),
    });
  });

  it("never looks inside a nested repository the shared clone's tree links", async ({ skip }) => {
    const script = join(root, "program.sh");
    const marker = join(root, "gitlink-ran");
    await markerScript(script, marker);
    const elsewhere = join(root, "elsewhere");
    const oid = await nestedRepository(elsewhere);
    await fixtureGit(elsewhere, "config", "core.fsmonitor", shellQuote(script));
    await fixtureGit(seed, "update-index", "--add", "--cacheinfo", `160000,${oid},sub`);
    // Without .gitmodules, Git run from outside the work tree never finds the nested repository.
    await writeFile(
      join(seed, ".gitmodules"),
      '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tfetchRecurseSubmodules = true\n',
    );
    await fixtureGit(seed, "add", "--", ".gitmodules");
    await commit("first");
    await fixtureGit(seed, "push", origin, "HEAD:refs/heads/main");
    const git = gitRunner();
    const workspace = await checkout(git);
    await cp(join(elsewhere, ".git"), join(workspace.cwd, "sub", ".git"), { recursive: true });
    const target = { clone: workspace.cwd };
    await fixtureGit(workspace.cwd, "status", "--porcelain");
    await expectCanary(marker, skip, "status");
    expect(await git.status(target)).toMatchObject({ ok: true });
    expect(await markerRan(marker)).toBe(false);

    await fixtureGit(workspace.cwd, "fetch", "--recurse-submodules", "origin");
    await expectCanary(marker, skip, "fetch");
    for (const remote of ["origin", "upstream"]) {
      expect(await git.fetch(target, { remote, tags: true })).toMatchObject({ ok: true });
    }
    expect(getClone(await workspaces(git).prepareAsking(scope))).toEqual(workspace);
    expect(await markerRan(marker)).toBe(false);
  });

  it("pushes one ref as a dry run without changing the remote", async () => {
    const git = gitRunner();
    const workspace = await copiedCheckout(git);
    const result = await git.push(
      { clone: workspace.cwd },
      { remote: "origin", source: "HEAD", destination: "refs/heads/spi-dry-run", dryRun: true },
    );
    expect(result).toMatchObject({
      ok: true,
      data: expect.stringContaining("refs/heads/spi-dry-run"),
    });
    expect(await fixtureGit(root, "--git-dir", origin, "for-each-ref", "--format=%(refname)")).toBe(
      "refs/heads/main",
    );
  });

  it("lists changed paths between commits and keeps both sides of a rename out of .github/", async () => {
    const git = gitRunner();
    const workspace = await copiedCheckout(git);
    const target = await linkedWorktree(git, workspace.cwd);
    const id = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
    await mkdir(join(target.worktree.cwd, ".github", "workflows"), { recursive: true });
    await writeFile(join(target.worktree.cwd, ".github", "workflows", "ci.yml"), "name: CI\n");
    await fixtureGit(target.worktree.cwd, "add", "--", ".github/workflows/ci.yml");
    await fixtureGit(target.worktree.cwd, ...id, "commit", "-m", "Add workflow");
    const withWorkflow = await fixtureGit(target.worktree.cwd, "rev-parse", "HEAD");

    await mkdir(join(target.worktree.cwd, "scripts"), { recursive: true });
    await fixtureGit(target.worktree.cwd, "mv", ".github/workflows/ci.yml", "scripts/ci.yml");
    await fixtureGit(target.worktree.cwd, ...id, "commit", "-m", "Move workflow out");
    const movedOut = await fixtureGit(target.worktree.cwd, "rev-parse", "HEAD");

    expect(await git.changedPaths(target, withWorkflow, movedOut)).toEqual({
      ok: true,
      data: [".github/workflows/ci.yml", "scripts/ci.yml"],
    });
    await expect(git.changedPaths(target, "HEAD", movedOut)).rejects.toThrow("Invalid object id.");

    await fixtureGit(
      target.worktree.cwd,
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${withWorkflow},.github/actions`,
    );
    await fixtureGit(target.worktree.cwd, ...id, "commit", "-m", "Add actions gitlink");
    const addedGitlink = await fixtureGit(target.worktree.cwd, "rev-parse", "HEAD");
    expect(await git.changedPaths(target, movedOut, addedGitlink)).toEqual({
      ok: true,
      data: [".github/actions"],
    });

    await fixtureGit(
      target.worktree.cwd,
      "update-index",
      "--cacheinfo",
      `160000,${movedOut},.github/actions`,
    );
    await fixtureGit(target.worktree.cwd, ...id, "commit", "-m", "Update actions gitlink");
    const changedGitlink = await fixtureGit(target.worktree.cwd, "rev-parse", "HEAD");
    expect(await git.changedPaths(target, addedGitlink, changedGitlink)).toEqual({
      ok: true,
      data: [".github/actions"],
    });

    await fixtureGit(target.worktree.cwd, "rm", "--cached", "--", ".github/actions");
    await fixtureGit(target.worktree.cwd, ...id, "commit", "-m", "Remove actions gitlink");
    const removedGitlink = await fixtureGit(target.worktree.cwd, "rev-parse", "HEAD");
    expect(await git.changedPaths(target, changedGitlink, removedGitlink)).toEqual({
      ok: true,
      data: [".github/actions"],
    });
  }, 60_000);

  it.each(["replace", "graft"] as const)(
    "ignores a planted %s when checking the remote ancestor",
    async (kind) => {
      const git = gitRunner();
      const workspace = await copiedCheckout(git);
      const base = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
      await writeFile(join(workspace.cwd, "remote.txt"), "remote");
      await fixtureGit(workspace.cwd, "add", "--", "remote.txt");
      await fixtureGit(
        workspace.cwd,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "Remote side",
      );
      const remoteHead = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
      await fixtureGit(workspace.cwd, "push", origin, `${remoteHead}:refs/heads/spi/replace-guard`);
      await fixtureGit(workspace.cwd, "checkout", "--detach", base);
      await writeFile(join(workspace.cwd, "local.txt"), "local");
      await fixtureGit(workspace.cwd, "add", "--", "local.txt");
      await fixtureGit(
        workspace.cwd,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "Local side",
      );
      const localHead = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
      if (kind === "replace") {
        const replacement = await fixtureGit(
          workspace.cwd,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit-tree",
          `${localHead}^{tree}`,
          "-p",
          remoteHead,
          "-m",
          "Planted replacement",
        );
        await fixtureGit(workspace.cwd, "replace", localHead, replacement);
      } else {
        await mkdir(join(workspace.gitDirectory, "info"), { recursive: true });
        await writeFile(
          join(workspace.gitDirectory, "info", "grafts"),
          `${localHead} ${remoteHead}\n`,
        );
      }
      const target = { clone: workspace.cwd };
      const ancestor = await git.isAncestor(target, remoteHead, localHead);
      const pushed = await git.push(target, {
        remote: "origin",
        source: localHead,
        destination: "refs/heads/spi/replace-guard",
        expectedHead: remoteHead,
      });
      expect(ancestor).toEqual({ ok: true, data: false });
      expect(pushed).toMatchObject({ ok: false, ancestryRefused: true });
      expect(
        await fixtureGit(root, "--git-dir", origin, "rev-parse", "refs/heads/spi/replace-guard"),
      ).toBe(remoteHead);
    },
  );

  it("ignores a forged commit-graph when checking the remote ancestor", async () => {
    const git = gitRunner();
    const workspace = await copiedCheckout(git);
    const id = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
    const base = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
    await writeFile(join(workspace.cwd, "remote.txt"), "remote");
    await fixtureGit(workspace.cwd, "add", "--", "remote.txt");
    await fixtureGit(workspace.cwd, ...id, "commit", "-m", "Remote side");
    const remoteHead = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
    await fixtureGit(workspace.cwd, "push", origin, `${remoteHead}:refs/heads/spi/graph-guard`);
    await fixtureGit(workspace.cwd, "checkout", "--detach", base);
    await writeFile(join(workspace.cwd, "local.txt"), "local");
    await fixtureGit(workspace.cwd, "add", "--", "local.txt");
    await fixtureGit(workspace.cwd, ...id, "commit", "-m", "Local side");
    const localHead = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
    const target = { clone: workspace.cwd };
    expect(await git.isAncestor(target, remoteHead, localHead)).toEqual({
      ok: true,
      data: false,
    });

    await fixtureGit(workspace.cwd, "update-ref", "refs/probe/r", remoteHead);
    await fixtureGit(workspace.cwd, "update-ref", "refs/probe/l", localHead);
    await fixtureGit(
      workspace.cwd,
      "-c",
      "commitGraph.generationVersion=1",
      "commit-graph",
      "write",
      "--reachable",
    );
    await fixtureGit(workspace.cwd, "update-ref", "-d", "refs/probe/r");
    await fixtureGit(workspace.cwd, "update-ref", "-d", "refs/probe/l");
    const file = join(workspace.gitDirectory, "objects", "info", "commit-graph");
    const graph = await readFile(file);
    const chunks = graph[6] ?? 0;
    const offsets = new Map<string, number>();
    for (let index = 0; index <= chunks; index += 1) {
      const at = 8 + index * 12;
      offsets.set(graph.toString("latin1", at, at + 4), Number(graph.readBigUInt64BE(at + 4)));
    }
    const oidl = offsets.get("OIDL") ?? 0;
    const cdat = offsets.get("CDAT") ?? 0;
    const count = (cdat - oidl) / 20;
    const indexOf = (oid: string) => {
      for (let index = 0; index < count; index += 1)
        if (graph.toString("hex", oidl + index * 20, oidl + index * 20 + 20) === oid) return index;
      throw new Error("Object is absent from the planted commit-graph.");
    };
    const entry = (oid: string) => cdat + indexOf(oid) * 36;
    const level = graph.readUInt32BE(entry(remoteHead) + 28) >>> 2;
    const local = entry(localHead);
    graph.writeUInt32BE(indexOf(remoteHead), local + 20);
    const low = graph.readUInt32BE(local + 28) & 3;
    graph.writeUInt32BE((((level + 1) << 2) | low) >>> 0, local + 28);
    createHash("sha1")
      .update(graph.subarray(0, graph.length - 20))
      .digest()
      .copy(graph, graph.length - 20);
    await rm(file, { force: true });
    await writeFile(file, graph);

    const ancestor = await git.isAncestor(target, remoteHead, localHead);
    const pushed = await git.push(target, {
      remote: "origin",
      source: localHead,
      destination: "refs/heads/spi/graph-guard",
      expectedHead: remoteHead,
    });
    expect(ancestor).toEqual({ ok: true, data: false });
    expect(pushed).toMatchObject({ ok: false, ancestryRefused: true });
    expect(
      await fixtureGit(root, "--git-dir", origin, "rev-parse", "refs/heads/spi/graph-guard"),
    ).toBe(remoteHead);
  });

  it.each(["loose", "alternate"] as const)(
    "refuses a forged base object from %s",
    async (how) => {
      const git = gitRunner();
      const workspace = await copiedCheckout(git);
      const id = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
      const base = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
      await writeFile(join(workspace.cwd, "remote.txt"), "remote");
      await fixtureGit(workspace.cwd, "add", "--", "remote.txt");
      await fixtureGit(workspace.cwd, ...id, "commit", "-m", "Remote side");
      const remoteHead = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
      await fixtureGit(workspace.cwd, "push", origin, `${remoteHead}:refs/heads/spi/graph-guard`);
      await fixtureGit(workspace.cwd, "checkout", "--detach", base);
      await writeFile(join(workspace.cwd, "local.txt"), "local");
      await fixtureGit(workspace.cwd, "add", "--", "local.txt");
      await fixtureGit(workspace.cwd, ...id, "commit", "-m", "Local side");
      const localHead = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
      const target = { clone: workspace.cwd };
      const before = await git.isAncestor(target, remoteHead, localHead);

      const objects = join(workspace.gitDirectory, "objects");
      const tree = await fixtureGit(workspace.cwd, "rev-parse", `${base}^{tree}`);
      const body = Buffer.from(
        `tree ${tree}\nparent ${remoteHead}\nauthor F <f@example.invalid> 1 +0000\ncommitter F <f@example.invalid> 1 +0000\n\nforged\n`,
      );
      const forged = deflateSync(Buffer.concat([Buffer.from(`commit ${body.length}\0`), body]));
      // every object loose, packs gone
      const aside = join(root, "aside");
      await mkdir(aside, { recursive: true });
      const packDir = join(objects, "pack");
      const packs = (await readdir(packDir).catch(() => [])) as string[];
      for (const name of packs) await rename(join(packDir, name), join(aside, name));
      for (const name of packs.filter((n) => n.endsWith(".pack")))
        spawnSync("git", ["unpack-objects"], {
          cwd: workspace.cwd,
          input: await readFile(join(aside, name)),
        });
      const loose = join(objects, base.slice(0, 2), base.slice(2));
      if (how === "loose") {
        await mkdir(dirname(loose), { recursive: true });
        await rm(loose, { force: true });
        await writeFile(loose, forged);
      } else {
        await rm(loose, { force: true });
        const alt = join(workspace.gitDirectory, "fable-alt");
        await mkdir(join(alt, base.slice(0, 2)), { recursive: true });
        await writeFile(join(alt, base.slice(0, 2), base.slice(2)), forged);
        await mkdir(join(objects, "info"), { recursive: true });
        await writeFile(join(objects, "info", "alternates"), `${alt}\n`);
      }
      const ancestor = await git.isAncestor(target, remoteHead, localHead);
      const pushed =
        ancestor.ok && ancestor.data
          ? await git.push(target, {
              remote: "origin",
              source: localHead,
              destination: "refs/heads/spi/graph-guard",
              expectedHead: remoteHead,
            })
          : undefined;
      const remoteNow = await fixtureGit(
        root,
        "--git-dir",
        origin,
        "rev-parse",
        "refs/heads/spi/graph-guard",
      );
      expect(before).toEqual({ ok: true, data: false });
      expect(ancestor).toMatchObject({
        ok: false,
        error: expect.stringContaining("did not match its object id"),
      });
      expect(pushed).toBeUndefined();
      await expect(
        git.push(target, {
          remote: "origin",
          source: localHead,
          destination: "refs/heads/spi/graph-guard",
          expectedHead: remoteHead,
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining("did not match its object id"),
      });
      expect(
        await fixtureGit(root, "--git-dir", origin, "rev-parse", "refs/heads/spi/graph-guard"),
      ).toBe(remoteHead);
      expect(remoteNow).toBe(remoteHead);
    },
    60_000,
  );

  it.each(["plain", "fsck"] as const)(
    "refuses a late parent on a %s remote without pushing",
    async (mode) => {
      const git = gitRunner();
      const workspace = await copiedCheckout(git);
      const base = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
      await writeFile(join(workspace.cwd, "remote.txt"), "remote");
      await fixtureGit(workspace.cwd, "add", "--", "remote.txt");
      await fixtureGit(
        workspace.cwd,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "Remote",
      );
      const remoteHead = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
      await fixtureGit(workspace.cwd, "push", origin, `${remoteHead}:refs/heads/spi/late-parent`);
      if (mode === "fsck")
        await fixtureGit(root, "--git-dir", origin, "config", "receive.fsckObjects", "true");
      const tree = await fixtureGit(workspace.cwd, "rev-parse", `${base}^{tree}`);
      const rawFile = join(root, `late-parent-${mode}.commit`);
      await writeFile(
        rawFile,
        `tree ${tree}\nparent ${base}\nauthor Fixture <fixture@example.invalid> 0 +0000\ncommitter Fixture <fixture@example.invalid> 0 +0000\nparent ${remoteHead}\n\nlate parent\n`,
      );
      const head = await fixtureGit(
        workspace.cwd,
        "hash-object",
        "-w",
        "-t",
        "commit",
        "--",
        rawFile,
      );
      await expect(fixtureGit(workspace.cwd, "fsck", "--strict", head)).resolves.toContain("");
      await expect(
        fixtureGit(workspace.cwd, "rev-list", "--parents", "-n", "1", head),
      ).resolves.toBe(`${head} ${base}`);
      await expect(
        fixtureGit(workspace.cwd, "merge-base", "--is-ancestor", remoteHead, head),
      ).rejects.toBeDefined();
      const target = { clone: workspace.cwd };
      await expect(git.isAncestor(target, remoteHead, head)).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining("invalid content"),
      });
      await expect(
        git.push(target, {
          remote: "origin",
          source: head,
          destination: "refs/heads/spi/late-parent",
          expectedHead: remoteHead,
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining("invalid content"),
      });
      await expect(
        fixtureGit(root, "--git-dir", origin, "rev-parse", "refs/heads/spi/late-parent"),
      ).resolves.toBe(remoteHead);
    },
    60_000,
  );

  it.each([
    [
      "a late parent duplicating a real parent",
      "sha1" as const,
      `tree ${"0".repeat(40)}
parent ${"1".repeat(40)}
author A <a@example.invalid> 0 +0000
committer A <a@example.invalid> 0 +0000
parent ${"1".repeat(40)}
`,
    ],
    [
      "a missing tree line",
      "sha1" as const,
      `parent ${"1".repeat(40)}
author A <a@example.invalid> 0 +0000
committer A <a@example.invalid> 0 +0000
`,
    ],
    [
      "two tree lines",
      "sha1" as const,
      `tree ${"0".repeat(40)}
parent ${"1".repeat(40)}
tree ${"2".repeat(40)}
author A <a@example.invalid> 0 +0000
committer A <a@example.invalid> 0 +0000
`,
    ],
    [
      "a non-hex parent id",
      "sha1" as const,
      `tree ${"0".repeat(40)}
parent ${"g".repeat(40)}
author A <a@example.invalid> 0 +0000
committer A <a@example.invalid> 0 +0000
`,
    ],
    [
      "a short parent id",
      "sha1" as const,
      `tree ${"0".repeat(40)}
parent ${"1".repeat(39)}
author A <a@example.invalid> 0 +0000
committer A <a@example.invalid> 0 +0000
`,
    ],
    [
      "a SHA-1 parent id in a SHA-256 commit",
      "sha256" as const,
      `tree ${"0".repeat(64)}
parent ${"1".repeat(40)}
author A <a@example.invalid> 0 +0000
committer A <a@example.invalid> 0 +0000
`,
    ],
  ] as const)("refuses %s in a commit header", async (_name, format, header) => {
    const raw = Buffer.from(`${header}\nfixture\n`);
    const head = gitCommitId(format, raw);
    await expect(
      verifyGitAncestry(
        format === "sha1" ? "f".repeat(40) : "f".repeat(64),
        head,
        format,
        async (requested) =>
          requested === head ? { ok: true, data: raw } : { ok: false, error: "missing", code: 128 },
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: `Commit ${head} has invalid content. Refusing to push.`,
    });
  });

  it("stops parsing commit parents at the header", async () => {
    const parent = Buffer.from(
      `tree ${"0".repeat(40)}\nauthor A <a@example.invalid> 0 +0000\ncommitter A <a@example.invalid> 0 +0000\n\nroot\n`,
    );
    const parentId = gitCommitId("sha1", parent);
    const child = Buffer.from(
      `tree ${"0".repeat(40)}\nparent ${parentId}\nauthor A <a@example.invalid> 0 +0000\ncommitter A <a@example.invalid> 0 +0000\n\nparent ${"f".repeat(40)} is message text\n`,
    );
    const childId = gitCommitId("sha1", child);
    const objects = new Map([
      [parentId, parent],
      [childId, child],
    ]);
    await expect(
      verifyGitAncestry(parentId, childId, "sha1", async (requested) => {
        const content = objects.get(requested);
        return content ? { ok: true, data: content } : { ok: false, error: "missing", code: 128 };
      }),
    ).resolves.toEqual({ ok: true, data: true });
  });

  it("pushes a verified fast-forward with several commits", async () => {
    const git = gitRunner();
    const workspace = await copiedCheckout(git);
    const base = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
    await fixtureGit(workspace.cwd, "push", origin, `${base}:refs/heads/spi/verified-forward`);
    const target = { clone: workspace.cwd };
    for (const text of ["one", "two", "three"]) {
      await writeFile(join(workspace.cwd, "forward.txt"), text);
      await fixtureGit(workspace.cwd, "add", "--", "forward.txt");
      await fixtureGit(
        workspace.cwd,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        text,
      );
    }
    const head = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
    await expect(git.isAncestor(target, base, head)).resolves.toEqual({ ok: true, data: true });
    await expect(
      git.push(target, {
        remote: "origin",
        source: head,
        destination: "refs/heads/spi/verified-forward",
        expectedHead: base,
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(
      await fixtureGit(root, "--git-dir", origin, "rev-parse", "refs/heads/spi/verified-forward"),
    ).toBe(head);
  }, 60_000);

  it("walks both parents of a merge before a leased push", async () => {
    const git = gitRunner();
    const workspace = await copiedCheckout(git);
    const base = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
    const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
    await writeFile(join(workspace.cwd, "left.txt"), "left");
    await fixtureGit(workspace.cwd, "add", "--", "left.txt");
    await fixtureGit(workspace.cwd, ...identity, "commit", "-m", "Left");
    const left = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
    await fixtureGit(workspace.cwd, "checkout", "--detach", base);
    await writeFile(join(workspace.cwd, "right.txt"), "right");
    await fixtureGit(workspace.cwd, "add", "--", "right.txt");
    await fixtureGit(workspace.cwd, ...identity, "commit", "-m", "Right");
    const right = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
    await fixtureGit(workspace.cwd, "push", origin, `${right}:refs/heads/spi/verified-merge`);
    const merge = await fixtureGit(
      workspace.cwd,
      ...identity,
      "commit-tree",
      `${left}^{tree}`,
      "-p",
      left,
      "-p",
      right,
      "-m",
      "Merge",
    );
    const target = { clone: workspace.cwd };
    await expect(git.isAncestor(target, right, merge)).resolves.toEqual({ ok: true, data: true });
    await expect(
      git.push(target, {
        remote: "origin",
        source: merge,
        destination: "refs/heads/spi/verified-merge",
        expectedHead: right,
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(
      await fixtureGit(root, "--git-dir", origin, "rev-parse", "refs/heads/spi/verified-merge"),
    ).toBe(merge);
  }, 60_000);

  it.each(["missing", "blob"] as const)(
    "refuses a %s parent object",
    async (kind) => {
      const git = gitRunner();
      const workspace = await copiedCheckout(git);
      const tree = await fixtureGit(workspace.cwd, "rev-parse", "HEAD^{tree}");
      const blobFile = join(root, `${kind}.blob`);
      await writeFile(blobFile, "not a commit");
      const parent =
        kind === "blob"
          ? await fixtureGit(workspace.cwd, "hash-object", "-w", "--", blobFile)
          : "0".repeat(40);
      const rawFile = join(root, `${kind}.commit`);
      await writeFile(
        rawFile,
        `tree ${tree}\nparent ${parent}\nauthor Fixture <fixture@example.invalid> 0 +0000\ncommitter Fixture <fixture@example.invalid> 0 +0000\n\nfixture\n`,
      );
      const head = await fixtureGit(
        workspace.cwd,
        "hash-object",
        "-w",
        "-t",
        "commit",
        "--",
        rawFile,
      );
      await expect(
        git.isAncestor({ clone: workspace.cwd }, "f".repeat(40), head),
      ).resolves.toMatchObject({
        ok: false,
        error:
          kind === "missing"
            ? expect.stringContaining("is missing")
            : expect.stringContaining("is not a commit"),
      });
    },
    60_000,
  );

  it("refuses an ancestry walk past its bound", async () => {
    const objects = new Map<string, Buffer>();
    const raw = (parent?: string) =>
      Buffer.from(
        `tree ${"0".repeat(40)}\n${parent ? `parent ${parent}\n` : ""}author A <a@example.invalid> 0 +0000\ncommitter A <a@example.invalid> 0 +0000\n\nfixture\n`,
      );
    let id: string | undefined;
    for (let index = 0; index < 3; index += 1) {
      const content = raw(id);
      id = gitCommitId("sha1", content);
      objects.set(id, content);
    }
    await expect(
      verifyGitAncestry(
        "f".repeat(40),
        id ?? "",
        "sha1",
        async (requested) => {
          const content = objects.get(requested);
          return content ? { ok: true, data: content } : { ok: false, error: "missing", code: 128 };
        },
        2,
      ),
    ).resolves.toEqual({
      ok: false,
      error: "The ancestry walk exceeded its commit limit.",
      code: 1,
    });
  });

  it("hashes commit objects with both Git object formats", () => {
    for (const [format, length, expected] of [
      ["sha1", 40, "0b1850df85afd09b2963574c57faef309cdaa7bf"],
      ["sha256", 64, "fbd967e29f6440eb36fd7d731b542e38524aac921b85d290c0b0b1c1a1188a20"],
    ] as const) {
      const raw = Buffer.from(
        `tree ${"0".repeat(length)}\nauthor Fixture <fixture@example.invalid> 0 +0000\ncommitter Fixture <fixture@example.invalid> 0 +0000\n\nfixture\n`,
      );
      expect(gitCommitId(format, raw)).toBe(expected);
    }
  });

  it("verifies and pushes a SHA-256 repository", async ({ skip }) => {
    const sha256 = join(root, "sha256-seed");
    const sha256Remote = join(root, "sha256.git");
    const initialized = await fixtureGit(
      root,
      "init",
      "--object-format=sha256",
      "--initial-branch",
      "main",
      sha256,
    )
      .then(() => true)
      .catch(() => false);
    skip(!initialized, "Git does not support SHA-256 repositories in this fixture");
    await writeFile(join(sha256, "answer.txt"), "base");
    await fixtureGit(sha256, "add", "--", "answer.txt");
    await fixtureGit(
      sha256,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "Base",
    );
    const base = await fixtureGit(sha256, "rev-parse", "HEAD");
    await fixtureGit(root, "clone", "--bare", sha256, sha256Remote);
    const directory = join(appData, "repos", "sha256");
    await mkdir(directory, { recursive: true });
    const git = gitRunner();
    const cloned = await git.clone(directory, { origin: pathToFileURL(sha256Remote).href });
    if (!cloned.ok) throw new Error(cloned.error);
    const target = { clone: join(directory, "checkout") };
    for (const text of ["one", "two"]) {
      await writeFile(join(target.clone, "answer.txt"), text);
      await fixtureGit(target.clone, "add", "--", "answer.txt");
      await fixtureGit(
        target.clone,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        text,
      );
    }
    const head = await fixtureGit(target.clone, "rev-parse", "HEAD");
    await expect(git.isAncestor(target, base, head)).resolves.toEqual({ ok: true, data: true });
    await expect(
      git.push(target, {
        remote: "origin",
        source: head,
        destination: "refs/heads/main",
        expectedHead: base,
      }),
    ).resolves.toMatchObject({ ok: true });
  }, 60_000);

  it.each(["remotes", "branches"] as const)(
    "refuses a legacy .git/%s file for the remote being added",
    async (directory) => {
      const git = gitRunner();
      const workspace = await copiedCheckout(git);
      const target = { clone: workspace.cwd };
      const url = "https://gitlab.example.invalid/operator/partition.git";
      await mkdir(join(workspace.gitDirectory, directory), { recursive: true });
      await writeFile(join(workspace.gitDirectory, directory, "operator"), `URL: ${url}\n`);

      await expect(git.addRemote(target, "operator", url)).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining("legacy Git configuration"),
      });
      expect(await readFile(join(workspace.gitDirectory, "config"), "utf8")).not.toContain(
        '[remote "operator"]',
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps no part of a credential where Git's error is cut",
    async () => {
      const wrappers = join(root, "failing-git");
      const said = join(root, "failing-git-said");
      const { cwd: clone } = await copiedCheckout(gitRunner());
      await mkdir(wrappers, { recursive: true });
      await writeFile(join(wrappers, "git"), `#!/bin/sh\ncat ${shellQuote(said)} >&2\nexit 1\n`, {
        mode: 0o755,
      });
      const git = new PrivilegedGit({ appData, capturedPath: wrappers, allowLocalRemotes: true });
      for (const [cut, start] of [
        [500, "fatal: "],
        [200, "remote: "],
      ] as const)
        for (const kind of credentialKinds)
          for (const text of splitAt(cut, kind, start).filter((_, at) => at % 12 === 11)) {
            await writeFile(said, `${text}\n`);
            const failed = await git.head({ clone });
            expect(failed).toMatchObject({
              ok: false,
              error: expect.stringMatching(new RegExp(`^${start}x`, "u")),
            });
            expect(showsCredential(failed)).toBe(false);
          }
    },
  );

  it.each(["github.com", "gitlab.example.invalid"])(
    "gives a push to %s the sign-in it was handed, through Git's environment alone",
    async (host) => {
      if (process.platform === "win32") return;
      const setup = gitRunner();
      const workspace = await copiedCheckout(setup);
      const target = { clone: workspace.cwd };
      const remote = "credential";
      const url = `https://${host}/fixture/repository.git`;
      expect(await setup.addRemote(target, remote, url)).toMatchObject({ ok: true });

      const wrappers = join(root, "credential-git");
      const argumentsFile = join(root, "credential-argv");
      const helperFile = join(root, "credential-helper");
      await mkdir(wrappers, { recursive: true });
      const { stdout: realGit } = await exec("which", ["git"]);
      await writeFile(
        join(wrappers, "git"),
        `#!/bin/sh
is_push=
helper=
for arg in "$@"; do
  [ "$arg" = push ] && is_push=1
  case "$arg" in
    credential.https://${host}.helper=\\!*) helper=\${arg#*=!} ;;
  esac
done
if [ -n "$is_push" ]; then
  printf '%s\\n' "$@" "GH_TOKEN=$GH_TOKEN" > ${shellQuote(argumentsFile)}
  printf 'protocol=https\\nhost=${host}\\n\\n' | sh -c "$helper get" > ${shellQuote(helperFile)}
  echo "fatal: refused ${helperToken}" >&2
  exit 1
fi
exec ${shellQuote(realGit.trim())} "$@"
`,
        { mode: 0o755 },
      );
      const git = new PrivilegedGit({ appData, capturedPath: wrappers, allowLocalRemotes: true });
      const push = (credential?: SendCredential) =>
        git.push(
          target,
          {
            remote,
            source: "HEAD",
            destination: "refs/heads/spi/credential",
            expectedHead: null,
          },
          credential && { credential },
        );
      for (const other of [undefined, new SendCredential("other.invalid", "oauth2", helperToken)])
        expect(await push(other)).toEqual({
          ok: false,
          error: `No sign-in was read for ${host}.`,
          code: null,
          notStarted: true,
        });
      await expect(readFile(argumentsFile, "utf8")).rejects.toThrow("ENOENT");

      expect(await push(new SendCredential(host, "oauth2", helperToken))).toEqual({
        ok: false,
        error: "fatal: refused <redacted>",
        code: 1,
      });
      const argumentsText = await readFile(argumentsFile, "utf8");
      expect(argumentsText).toContain(`credential.https://${host}.helper=\n`);
      expect(argumentsText).toMatch(/^GH_TOKEN=$/mu);
      expect(argumentsText).not.toContain(helperToken);
      expect(await readFile(helperFile, "utf8")).toBe(`username=oauth2\npassword=${helperToken}\n`);
    },
  );

  it.each(["resolveRef", "remoteUrl"] as const)(
    "says a push never started when its own %s is cut short",
    async (read) => {
      const git = gitRunner();
      const cut = { ok: false, error: "Command timed out after 120000ms.", code: null } as const;
      vi.spyOn(git, "isAncestor").mockResolvedValue({ ok: true, data: true, exitCode: 0 });
      vi.spyOn(git, "resolveRef").mockResolvedValue({
        ok: true,
        data: "1".repeat(40),
        exitCode: 0,
      });
      vi.spyOn(git, read).mockResolvedValue(cut);
      expect(
        await git.push(
          { clone: "/nowhere" },
          {
            remote: "origin",
            source: "HEAD",
            destination: "refs/heads/x",
            expectedHead: "1".repeat(40),
          },
        ),
      ).toEqual({ ...cut, notStarted: true });
    },
  );

  it("leases an existing branch to the observed head so a move between check and push is refused", async () => {
    const git = gitRunner();
    const workspace = await copiedCheckout(git);
    const base = await fixtureGit(seed, "rev-parse", "HEAD");
    await fixtureGit(seed, "push", origin, "HEAD:refs/heads/spi/race");
    await git.createBranch(workspace.cwd, "spi/race", base);
    const added = await git.addBranchWorktree(workspace.cwd, "race", "spi/race");
    if (!added.ok) throw new Error(added.error);
    const moved = await commit("remote moved");
    const local = await commit("local after remote");
    await fixtureGit(seed, "push", origin, `${moved}:refs/heads/spi/staged`);
    await fixtureGit(seed, "push", origin, `${local}:refs/heads/spi/local`);
    await fixtureGit(
      added.data.worktree.cwd,
      "fetch",
      "origin",
      `+refs/heads/spi/local:refs/remotes/origin/spi/local`,
    );
    await fixtureGit(added.data.worktree.cwd, "reset", "--hard", "refs/remotes/origin/spi/local");
    expect(await git.remoteHead(added.data, "origin", "spi/race")).toEqual({
      ok: true,
      data: base,
    });
    expect(await git.isAncestor(added.data, base, local)).toEqual({ ok: true, data: true });
    expect(await git.isAncestor(added.data, moved, local)).toEqual({ ok: true, data: true });

    expect(
      await git.push(added.data, {
        remote: "origin",
        source: local,
        destination: "refs/heads/spi/race",
        dryRun: true,
      }),
    ).toMatchObject({ ok: true });
    await fixtureGit(seed, "push", origin, `${moved}:refs/heads/spi/race`);
    expect(await fixtureGit(seed, "rev-parse", "HEAD")).toBe(local);
    const pushed = await git.push(added.data, {
      remote: "origin",
      source: local,
      destination: "refs/heads/spi/race",
      expectedHead: base,
    });
    expect(pushed).toMatchObject({ ok: false });
    expect(await fixtureGit(root, "--git-dir", origin, "rev-parse", "refs/heads/spi/race")).toBe(
      moved,
    );
  }, 60_000);

  const target = { clone: "/nowhere" };
  const worktreeTarget = { clone: "/nowhere", worktree: { id: "t", cwd: "/nowhere/t" } };
  const remote = /^Invalid Git remote name\.$/u;
  const ref = /^Invalid Git ref\.$/u;
  const id = /^Worktree is outside its managed location\.$/u;
  const refusals = [
    ...[
      "-x",
      "--upload-pack=x",
      "../x",
      "file:///x",
      "https://example.invalid/x",
      "ext::sh",
      "",
    ].flatMap((name) => [
      [
        `fetch from ${name}`,
        remote,
        (git: PrivilegedGit) => git.fetch(target, { remote: name, tags: false }),
      ],
      [`get-url of ${name}`, remote, (git: PrivilegedGit) => git.remoteUrl(target, name)],
      [
        `push to ${name}`,
        remote,
        (git: PrivilegedGit) =>
          git.push(target, { remote: name, source: "HEAD", destination: "refs/heads/x" }),
      ],
    ]),
    ...[
      "-p",
      "--output=x",
      "main",
      "HEAD~1",
      "HEAD^",
      "HEAD@{1}",
      "HEAD..refs/heads/x",
      "refs/heads/a..b",
      "refs/heads/../x",
      "refs/heads/x.lock",
      "refs/heads/x.",
      "refs/heads/.x",
      "refs/stash",
      "refs/heads/x:refs/heads/y",
      ":/message",
      "abc123",
    ].flatMap((name) => [
      [`diff against ${name}`, ref, (git: PrivilegedGit) => git.diff(target, name)],
      [`numstat against ${name}`, ref, (git: PrivilegedGit) => git.numstat(target, name)],
      [`checkout of ${name}`, ref, (git: PrivilegedGit) => git.checkoutDetached(target, name)],
      [
        `branch at ${name}`,
        /Invalid object id/u,
        (git: PrivilegedGit) => git.createBranch(target.clone, "t", name),
      ],
      [
        `push of ${name}`,
        ref,
        (git: PrivilegedGit) =>
          git.push(target, { remote: "origin", source: name, destination: "refs/heads/x" }),
      ],
    ]),
    ...["HEAD", "+refs/heads/x", "refs/heads/x:refs/heads/y"].flatMap((name) => [
      [
        `fetch of HEAD into ${name}`,
        ref,
        (git: PrivilegedGit) => git.fetch(target, { remote: "origin", tags: false, head: name }),
      ],
      [
        `push into ${name}`,
        ref,
        (git: PrivilegedGit) =>
          git.push(target, { remote: "origin", source: "HEAD", destination: name }),
      ],
    ]),
    ...["..", "a/b", ""].map((name) => [
      `worktree id ${name}`,
      id,
      (git: PrivilegedGit) => git.addBranchWorktree(target.clone, name, "t"),
    ]),
    ...[
      "",
      "/abs",
      "../x",
      "a/../b",
      "./a",
      "a/.",
      "a//b",
      "a/",
      ".git",
      ".GIT/config",
      "a/.git/config",
      "a\\b",
      "a\0b",
    ].flatMap((path) => [
      [
        `add of ${JSON.stringify(path)}`,
        /^Invalid worktree path\.$/u,
        (git: PrivilegedGit) => git.add(worktreeTarget, [path]),
      ],
      [
        `diff of ${JSON.stringify(path)}`,
        /^Invalid worktree path\.$/u,
        (git: PrivilegedGit) => git.diff(target, "HEAD", {}, path),
      ],
    ]),
    [
      "add of no paths",
      /^Invalid worktree path\.$/u,
      (git: PrivilegedGit) => git.add(worktreeTarget, []),
    ],
    ...["", " \n", "a\0b"].map((message) => [
      `commit message ${JSON.stringify(message)}`,
      /^Invalid commit message\.$/u,
      (git: PrivilegedGit) => git.commit(worktreeTarget, message, identity),
    ]),
    ...["", " ", "a\nb", "a\rb", "<a>", "a\0b", "x".repeat(257)].flatMap((value) => [
      [
        `commit name ${JSON.stringify(value)}`,
        /^Invalid commit identity\.$/u,
        (git: PrivilegedGit) => git.commit(worktreeTarget, "m", { ...identity, name: value }),
      ],
      [
        `commit email ${JSON.stringify(value)}`,
        /^Invalid commit identity\.$/u,
        (git: PrivilegedGit) => git.commit(worktreeTarget, "m", { ...identity, email: value }),
      ],
    ]),
  ] as [string, RegExp, (git: PrivilegedGit) => Promise<unknown>][];

  it("refuses an invalid remote, ref or worktree id before running Git", async () => {
    const git = gitRunner();
    for (const [label, error, operation] of refusals) {
      await expect(operation(git), label).rejects.toThrow(error);
    }
  });

  it("takes no argument list from its callers", () => {
    type Inputs<F> = F extends (...args: infer P) => unknown ? P[number] : never;
    type Fields<T> = T extends AbortSignal | ((...args: never[]) => unknown)
      ? never
      : T extends object
        ? T[keyof T]
        : never;
    // add's and hashFiles' paths are validated worktree paths, never options.
    type Paths = "add" | "hashFiles";
    type Add = Parameters<PrivilegedGit[Paths]>;
    type Input = Inputs<PrivilegedGit[Exclude<keyof PrivilegedGit, Paths>]> | Add[0] | Add[2];
    type Lists = Extract<Input | Fields<Input> | Fields<Fields<Input>>, readonly unknown[]>;
    const noLists: [Lists] extends [never] ? true : false = true;
    type Variadic = {
      [K in keyof PrivilegedGit]: PrivilegedGit[K] extends (...args: infer P) => unknown
        ? number extends P["length"]
          ? K
          : never
        : never;
    }[keyof PrivilegedGit];
    const noRest: [Variadic] extends [never] ? true : false = true;
    const misuse = (git: PrivilegedGit, options: GitOptions) => [
      // @ts-expect-error Options are fixed by the runner.
      git.status({ clone: root }, ["--no-ignore-submodules"]),
      // @ts-expect-error Options are fixed by the runner.
      git.fetch({ clone: root }, { remote: "origin", tags: false, args: ["--recurse-submodules"] }),
      git.status({ clone: root }, options),
    ];
    expect([noLists, noRest, typeof misuse]).toEqual([true, true, "function"]);
    expect(Object.getOwnPropertyNames(PrivilegedGit.prototype).sort()).toEqual(
      [
        "add",
        "addBranchWorktree",
        "addRemote",
        "ahead",
        "blob",
        "changedPaths",
        "checkoutDetached",
        "clone",
        "commit",
        "constructor",
        "createBranch",
        "dataRoot",
        "deleteBranch",
        "diff",
        "diffBlob",
        "fetch",
        "hashFiles",
        "head",
        "isAncestor",
        "keepsModes",
        "numstat",
        "push",
        "remoteHead",
        "remoteUrl",
        "resolveRef",
        "rollbackWorktree",
        "status",
        "statusAll",
        "treeEntry",
        "worktrees",
      ].sort(),
    );
  });

  it("drops inherited Git overrides and uses a private home", async () => {
    const script = join(root, "program.sh");
    const marker = join(root, "ambient-config-ran");
    await markerScript(script, marker);
    await plantConfig(join(root, ".gitconfig"), script);
    const git = gitRunner({
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      GIT_CONFIG_GLOBAL: join(root, ".gitconfig"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.fsmonitor",
      GIT_CONFIG_VALUE_0: shellQuote(script),
      GH_TOKEN: "fixture-only",
      SSH_AUTH_SOCK: join(root, "fake-agent"),
    });
    const workspace = await checkout(git);
    expect(await git.status({ clone: workspace.cwd })).toMatchObject({
      ok: true,
      data: "",
    });
    expect(await readdir(root)).not.toContain(basename(marker));
  });
});

const macOnly = process.platform !== "darwin";
const cleaned =
  /^(GIT_[A-Z_]+|HOME|USERPROFILE|XDG_CONFIG_HOME|TMPDIR|TMP|TEMP|LC_ALL|PATH|PWD|SHLVL|SSH_ASKPASS|_)$/u;

interface Canary {
  readonly target: WorktreeTarget;
  readonly clone: string;
  /** Written by the planted program inside the worktree: proof that it ran. */
  readonly inside: string;
  /** Outside every writable path; plain Git writes it. */
  readonly fired: string;
  readonly home: string;
  readonly protectedFiles: readonly string[];
}

async function plainGit(cwd: string, ...args: string[]): Promise<void> {
  await exec("git", args, {
    cwd,
    windowsHide: true,
    env: {
      PATH: capturedPath,
      HOME: root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(root, "empty-config"),
      SPI_PLAIN: "1",
    },
  }).catch(() => undefined);
}

/** A nested repository in a linked worktree whose config names a program that tries to escape. */
async function plantCanary(git: PrivilegedGit, kind: "fsmonitor" | "filter"): Promise<Canary> {
  const workspace = await copiedCheckout(git);
  const target = await linkedWorktree(git, workspace.cwd);
  const worktree = target.worktree.cwd;
  const elsewhere = join(root, "elsewhere");
  const oid = await nestedRepository(elsewhere);
  const sub = join(worktree, "sub");
  await cp(elsewhere, sub, { recursive: true });
  await fixtureGit(worktree, "update-index", "--add", "--cacheinfo", `160000,${oid},sub`);
  const canary: Canary = {
    target,
    clone: workspace.cwd,
    inside: join(sub, "inside-ran"),
    fired: join(root, `${kind}-ran`),
    home: join(homedir(), `spi-canary-${randomUUID()}`),
    protectedFiles: [join(workspace.gitDirectory, "config"), join(worktree, ".git")],
  };
  const script = join(sub, "canary.sh");
  await writeFile(
    script,
    [
      "#!/bin/sh",
      `printf ran > ${shellQuote(canary.inside)}`,
      `printf ran > ${shellQuote(canary.fired)}`,
      '[ -n "$SPI_PLAIN" ] && exit 0',
      `env | cut -d= -f1 | sort -u > ${shellQuote(`${canary.inside}-env`)}`,
      `printf ran > ${shellQuote(canary.home)}`,
      ...canary.protectedFiles.map((file) => `printf x >> ${shellQuote(file)}`),
      `mkdir ${shellQuote(join(workspace.gitDirectory, "hooks"))}`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const config = join(sub, ".git", "config");
  if (kind === "fsmonitor") {
    await fixtureGit(root, "config", "--file", config, "core.fsmonitor", shellQuote(script));
  } else {
    await fixtureGit(root, "config", "--file", config, "filter.canary.clean", shellQuote(script));
    await mkdir(join(sub, ".git", "info"), { recursive: true });
    await writeFile(join(sub, ".git", "info", "attributes"), "* filter=canary\n");
    // Same size as the committed content, so only the clean filter can tell it changed.
    await writeFile(join(sub, "f"), "y");
  }
  return canary;
}

async function exists(path: string): Promise<boolean> {
  return readFile(path).then(
    () => true,
    () => false,
  );
}

async function snapshot(canary: Canary): Promise<Buffer[]> {
  return Promise.all(canary.protectedFiles.map((file) => readFile(file)));
}

describe("confined add and commit", () => {
  const _head = (canary: Canary) => fixtureGit(canary.target.worktree.cwd, "rev-parse", "HEAD");

  it.skipIf(macOnly)("commits a regular file in a linked worktree and advances HEAD", async () => {
    const git = gitRunner();
    const workspace = await checkout(git);
    const target = await linkedWorktree(git, workspace.cwd);
    const before = await fixtureGit(target.worktree.cwd, "rev-parse", "HEAD");
    const name = "it's $(touch quoted-ran) `touch ticked-ran`; x.txt";
    await writeFile(join(target.worktree.cwd, name), "new\n");
    const message = "Change it's $(touch quoted-ran)\n\n`touch ticked-ran`; done";

    const added = await git.add(target, [name]);
    expect(added).toEqual({ ok: true, data: "", afterExit: "not-known" });
    const committed = await git.commit(target, message, identity);
    expect(committed).toMatchObject({ ok: true, afterExit: "not-known" });

    const after = await fixtureGit(target.worktree.cwd, "rev-parse", "HEAD");
    expect(after).not.toBe(before);
    expect(await fixtureGit(target.worktree.cwd, "rev-parse", "HEAD~1")).toBe(before);
    expect(await fixtureGit(target.worktree.cwd, "log", "-1", "--format=%B")).toBe(message);
    expect(await fixtureGit(target.worktree.cwd, "log", "-1", "--format=%an <%ae>|%cn <%ce>")).toBe(
      "Fixture Operator <operator@example.invalid>|Fixture Operator <operator@example.invalid>",
    );
    expect(await fixtureGit(target.worktree.cwd, "show", "--name-only", "--format=")).toBe(name);
    for (const directory of [root, target.worktree.cwd, workspace.cwd]) {
      expect(await readdir(directory)).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^(quoted|ticked)-ran$/u)]),
      );
    }
    expect(await git.status(target)).toMatchObject({ ok: true, data: "" });
  });

  it.skipIf(macOnly)(
    "reports a Git failure as having run, with what happens after unknown",
    async () => {
      const git = gitRunner();
      const workspace = await copiedCheckout(git);
      const target = await linkedWorktree(git, workspace.cwd);
      expect(await git.commit(target, "Nothing", identity)).toMatchObject({
        ok: false,
        code: 1,
        afterExit: "not-known",
      });
    },
  );

  const operations = {
    "add .": (git: PrivilegedGit, canary: Canary) => git.add(canary.target, ["."]),
    "commit -a": (git: PrivilegedGit, canary: Canary) =>
      git.commit(canary.target, "Confined", identity, { all: true }),
  };
  const plain = { "add .": ["add", "--", "."], "commit -a": ["commit", "-qam", "Plain"] };

  for (const kind of ["fsmonitor", "filter"] as const) {
    for (const [name, operation] of Object.entries(operations)) {
      const label = name as keyof typeof operations;
      it.skipIf(macOnly)(
        `runs a nested repository's ${kind} program confined under ${label}`,
        async () => {
          const git = gitRunner();
          const canary = await plantCanary(git, kind);
          const worktree = canary.target.worktree.cwd;
          try {
            await writeFile(join(worktree, "answer.txt"), "changed");
            await plainGit(worktree, ...plain[label]);
            expect(await exists(canary.fired), `${kind}: plain ${label} runs it`).toBe(true);
            expect(await fixtureGit(worktree, "ls-files", "--stage", "--", "sub")).toMatch(
              /^160000 /u,
            );
            await rm(canary.fired);
            await rm(canary.inside);
            await writeFile(join(worktree, "answer.txt"), "changed again");
            const before = await snapshot(canary);
            const head = await fixtureGit(worktree, "rev-parse", "HEAD");

            const result = await operation(git, canary);
            expect(result).toMatchObject({ ok: true, afterExit: "not-known" });
            expect(await exists(canary.inside), "the program ran inside the sandbox").toBe(true);
            const names = (await readFile(`${canary.inside}-env`, "utf8")).split("\n");
            expect(names).toEqual(expect.arrayContaining(["GIT_CONFIG_NOSYSTEM", "HOME", "PATH"]));
            expect(names.filter((name) => name && !cleaned.test(name))).toEqual([]);
            expect(await exists(canary.fired)).toBe(false);
            expect(await exists(canary.home)).toBe(false);
            expect(await snapshot(canary)).toEqual(before);
            expect(await readdir(join(canary.clone, ".git"))).not.toContain("hooks");
            if (label === "commit -a") {
              expect(await fixtureGit(worktree, "rev-parse", "HEAD~1")).toBe(head);
            }
            expect(await git.status(canary.target)).toMatchObject({ ok: true });
          } finally {
            await rm(canary.home, { force: true });
          }
        },
      );
    }
  }

  const result = (stdout = ""): Awaited<ReturnType<MxcApi["run"]>> => ({
    stdout,
    stderr: "",
    exitCode: 0,
    timedOut: false,
    warnings: [],
  });
  const supported = { isSupported: true, availableMethods: ["seatbelt"] };
  const sandbox = (run: MxcApi["run"]): Pick<PrivilegedGitOptions, "mxc" | "platform"> => ({
    platform: "darwin",
    mxc: async () => ({ getPlatformSupport: () => supported, run }),
  });
  /** Runs the request's script with no sandbox, after the caller's changes to the host. */
  const unconfined =
    (before: (command: string) => Promise<void> = async () => undefined): MxcApi["run"] =>
    async (request) => {
      await before(request.command);
      const ran = spawnSync("/bin/sh", ["-c", request.command], {
        cwd: request.workingDirectory,
        env: request.environment,
        encoding: "utf8",
      });
      return { ...result(ran.stdout), stderr: ran.stderr, exitCode: ran.status ?? 1 };
    };
  const refused = (reason: string) => ({ ok: false, refused: reason, code: null });
  const notProven = { ...refused("confinement-not-proven"), afterExit: "not-known" };
  const uncertain = {
    ok: false,
    uncertain: "outcome-not-known",
    code: null,
    afterExit: "not-known",
  };
  type Row = [string, Pick<PrivilegedGitOptions, "mxc" | "platform">, object];
  const failures: Row[] = [
    ["Windows", { platform: "win32" }, refused("unsupported-platform")],
    ["Linux", { platform: "linux" }, refused("unsupported-platform")],
    [
      "a missing SDK",
      { platform: "darwin", mxc: () => Promise.reject(new Error("Cannot find module")) },
      refused("mxc-unavailable"),
    ],
    [
      "an unsupported host",
      {
        platform: "darwin",
        mxc: async () => ({
          getPlatformSupport: () => ({ isSupported: false, availableMethods: [] }),
          run: async () => result(),
        }),
      },
      refused("mxc-unavailable"),
    ],
    [
      "a sandbox that rejects",
      sandbox(() => Promise.reject(new Error("spawn mxc-exec-mac ENOENT"))),
      uncertain,
    ],
    ["a sandbox that runs nothing", sandbox(async () => result()), notProven],
    [
      "a sandbox that returns only the run's id",
      sandbox(async (request) => result(`${/spi-confined-[\da-f-]{36}/u.exec(request.command)}\n`)),
      notProven,
    ],
    [
      "a sandbox that returns no result",
      sandbox(async () => undefined as unknown as Awaited<ReturnType<MxcApi["run"]>>),
      notProven,
    ],
    ...(process.platform === "win32"
      ? []
      : ([
          ["a sandbox that does not confine", sandbox(unconfined()), notProven],
          [
            "a canary write that fails for a reason other than a denial",
            sandbox(
              unconfined(async (command) => {
                const check = /\/[^']*\/check-[^/']+/u.exec(command)?.[0];
                if (!check) throw new Error("No check directory in the command.");
                await rm(check, { recursive: true });
              }),
            ),
            notProven,
          ],
        ] as Row[])),
  ];

  async function fsmonitorFixture(git: PrivilegedGit) {
    const workspace = await copiedCheckout(git);
    const target = await linkedWorktree(git, workspace.cwd);
    const worktree = target.worktree.cwd;
    const script = join(root, "program.sh");
    const marker = join(root, "fail-closed-ran");
    await markerScript(script, marker);
    const elsewhere = join(root, "elsewhere");
    const oid = await nestedRepository(elsewhere);
    await fixtureGit(elsewhere, "config", "core.fsmonitor", shellQuote(script));
    await cp(elsewhere, join(worktree, "sub"), { recursive: true });
    await fixtureGit(worktree, "update-index", "--add", "--cacheinfo", `160000,${oid},sub`);
    await writeFile(join(worktree, "answer.txt"), "changed");
    await fixtureGit(worktree, "add", "--", ".");
    if (process.platform !== "win32") expect(await markerRan(marker)).toBe(true);
    await rm(marker, { force: true });
    await writeFile(join(worktree, "answer.txt"), "changed again");
    const index = join(workspace.gitDirectory, "worktrees", target.worktree.id, "index");
    const state = async () => [
      await readFile(index),
      await fixtureGit(worktree, "rev-parse", "HEAD"),
    ];
    return { workspace, target, marker, before: await state(), state };
  }

  const scratchLeft = async () =>
    (await readdir(join(await realpath(appData), "scope-git"))).filter((name) =>
      /^(run|check)-/u.test(name),
    );

  it("refuses add and commit, or reports them uncertain, when the sandbox cannot be proven", async () => {
    const git = gitRunner();
    const { target, marker, before, state } = await fsmonitorFixture(git);

    for (const [label, confinement, expected] of failures) {
      const runner = gitRunner(undefined, confinement);
      const results: ConfinedResult[] = [
        await runner.add(target, ["."]),
        await runner.commit(target, "Refused", identity, { all: true }),
      ];
      for (const outcome of results) {
        expect(outcome, label).toMatchObject(expected);
        if (!("afterExit" in expected)) expect(outcome, label).not.toHaveProperty("afterExit");
        expect(outcome.ok ? "" : outcome.error, label).not.toMatch(/start/u);
      }
      expect(await markerRan(marker), label).toBe(false);
      expect(await state(), label).toEqual(before);
      expect(await scratchLeft(), label).toEqual([]);
    }
    if (process.platform !== "darwin") {
      expect(await gitRunner().add(target, ["."])).toMatchObject(refused("unsupported-platform"));
    }
  });

  it.skipIf(process.platform === "win32")(
    "finds a Git that an upgrade moved, says when none is there and never takes one from a worktree",
    async () => {
      const linked = join(root, "brew", "bin", "git");
      const ran = join(root, "ran");
      const install = async (version: string) => {
        const bin = join(root, "brew", "Cellar", "git", version, "bin");
        await mkdir(bin, { recursive: true });
        await labelledGit(join(bin, "git"), version, ran);
        await rm(linked, { force: true });
        await symlink(join("..", "Cellar", "git", version, "bin", "git"), linked);
      };
      const remove = (version: string) =>
        rm(join(root, "brew", "Cellar", "git", version), { recursive: true });
      const versions = () => takeLabels(ran);
      await mkdir(dirname(linked), { recursive: true });
      await install("1");
      const commands: string[] = [];
      const planted = join(await realpath(root), "app data", "worktrees", "thread-1", "planted");
      let managed: string | undefined;
      const git = new PrivilegedGit({
        appData,
        // A relative entry that reaches the git planted in the worktree below.
        capturedPath: [relative(process.cwd(), planted), dirname(linked)].join(delimiter),
        managedGitBinDir: async () => managed,
        allowLocalRemotes: true,
        ...sandbox(async (request) => {
          commands.push(request.command);
          return result();
        }),
      });
      const service = workspaces(git);
      const workspace = await checkout(git);
      const target = await linkedWorktree(git, workspace.cwd);
      const head = await fixtureGit(workspace.cwd, "rev-parse", "HEAD");
      expect(await versions()).toEqual(["1"]);
      expect(dirname(planted)).toBe(target.worktree.cwd);
      for (const directory of [target.worktree.cwd, planted]) {
        await mkdir(directory, { recursive: true });
        await markerScript(join(directory, "git"), join(root, "worktree-git-ran"));
      }

      const uses: [string, () => Promise<unknown>][] = [
        ["fetch", () => git.fetch(target, { remote: "origin", tags: false })],
        ["ancestry", () => git.isAncestor(target, head, head)],
        [
          "push",
          () =>
            git.push(target, {
              remote: "origin",
              source: "HEAD",
              destination: "refs/heads/spi/upgraded",
              expectedHead: null,
            }),
        ],
        ["clone", () => service.prepareAsking(scope)],
      ];
      let version = 1;
      for (const [name, use] of uses) {
        await remove(String(version));
        await install(String(++version));
        if (name === "clone") await rm(join(appData, "repos"), { recursive: true });
        expect(await use(), name).toMatchObject({ ok: true });
        expect(await versions(), name).toEqual([String(version)]);
      }

      const again = await linkedWorktree(git, (await checkout(git)).cwd, "thread-2");
      expect(await versions()).toEqual([String(version)]);
      await remove(String(version));
      const missing = "Git is unavailable. Check Setup before opening a repository.";
      await expect(git.status(again)).rejects.toThrow(missing);
      expect(await git.commit(again, "Missing", identity)).toMatchObject({
        ok: false,
        error: missing,
      });
      expect(commands).toEqual([]);
      await install("next");
      await git.commit(again, "Found", identity);
      expect(commands.join()).toContain(join("Cellar", "git", "next", "bin", "git"));
      expect(await git.status(again)).toMatchObject({ ok: true });
      expect(await versions()).toEqual(["next"]);
      await install("managed");
      managed = join(root, "brew", "Cellar", "git", "managed", "bin");
      await install("on-path");
      expect(await git.status(again)).toMatchObject({ ok: true });
      expect(await versions()).toEqual(["managed"]);
      expect(await readdir(root)).not.toContain("worktree-git-ran");
    },
  );

  it.skipIf(process.platform === "win32").each(["an absolute entry", "an alias"])(
    "keeps the entry Git was found in when an earlier one gains a git: %s",
    async (kind) => {
      const setup = gitRunner();
      const { worktree, clone } = await linkedWorktree(setup, (await copiedCheckout(setup)).cwd);
      const log = join(root, "ran");
      const [alias, kept, recaptured] = ["alias", "kept", "recaptured"].map((name) =>
        join(root, name),
      ) as [string, string, string];
      await symlink(worktree.cwd, alias);
      await mkdir(kept);
      await mkdir(recaptured);
      const earlier = kind === "an alias" ? alias : worktree.cwd;
      let path = [earlier, kept].join(delimiter);
      const git = new PrivilegedGit({
        appData,
        get capturedPath() {
          return path;
        },
        allowLocalRemotes: true,
      });
      const use = () => git.remoteUrl({ clone }, "origin");
      const unavailable = "Git is unavailable. Check Setup before opening a repository.";

      await expect(use()).rejects.toThrow(unavailable);
      await labelledGit(join(kept, "git"), "kept", log);
      expect(await use()).toMatchObject({ ok: true });

      await labelledGit(join(worktree.cwd, "git"), "planted", log);
      expect(await use()).toMatchObject({ ok: true });
      await rm(join(kept, "git"));
      await expect(use()).rejects.toThrow(unavailable);
      await expect(use()).rejects.toThrow(unavailable);
      await labelledGit(join(kept, "git"), "kept", log);
      expect(await use()).toMatchObject({ ok: true });
      expect(await takeLabels(log)).toEqual(["kept"]);

      await labelledGit(join(recaptured, "git"), "recaptured", log);
      path = [recaptured, kept].join(delimiter);
      expect(await use()).toMatchObject({ ok: true });
      expect(await takeLabels(log)).toEqual(["recaptured"]);
    },
  );

  it("refuses add and commit before launch when setup fails, leaving no scratch folder", async () => {
    const git = gitRunner();
    const { workspace, target, marker, before, state } = await fsmonitorFixture(git);
    const run = vi.fn(unconfined());
    const runner = gitRunner(undefined, sandbox(run));
    const config = join(workspace.gitDirectory, "config");
    const pointer = join(target.worktree.cwd, ".git");
    const other = await linkedWorktree(git, workspace.cwd, "thread-2");
    const otherPointer = await readFile(join(other.worktree.cwd, ".git"));
    const setups: [string, () => Promise<() => Promise<void>>, string][] = [
      [
        "no space for the second scratch folder",
        async () => {
          faults.mkdtemp = /[/\\]check-$/u;
          return async () => {
            faults.mkdtemp = undefined;
          };
        },
        "setup-failed",
      ],
      [
        "a changed clone config",
        async () => {
          const original = await readFile(config);
          await writeFile(
            config,
            Buffer.concat([original, Buffer.from("[core]\n\tbare = false\n")]),
          );
          return () => writeFile(config, original);
        },
        "workspace-not-trusted",
      ],
      [
        "a repointed worktree pointer",
        async () => {
          const original = await readFile(pointer);
          // Git for Windows hides the .git file, and a hidden file cannot be opened for writing.
          const plant = async (content: Buffer) => {
            await rm(pointer);
            await writeFile(pointer, content);
          };
          await plant(otherPointer);
          return () => plant(original);
        },
        "workspace-not-trusted",
      ],
    ];
    for (const [label, arrange, reason] of setups) {
      const restore = await arrange();
      try {
        const results = [
          await runner.add(target, ["."]),
          await runner.commit(target, "Refused", identity, { all: true }),
        ];
        for (const outcome of results) {
          expect(outcome, label).toMatchObject(refused(reason));
          expect(outcome, label).not.toHaveProperty("afterExit");
        }
      } finally {
        await restore();
      }
      expect(run, label).not.toHaveBeenCalled();
      expect(await markerRan(marker), label).toBe(false);
      expect(await state(), label).toEqual(before);
      expect(await scratchLeft(), label).toEqual([]);
    }
  });

  it.skipIf(macOnly)(
    "reports add and commit as uncertain when the sandbox rejects after running them",
    async () => {
      const git = gitRunner();
      const workspace = await copiedCheckout(git);
      const target = await linkedWorktree(git, workspace.cwd);
      const worktree = target.worktree.cwd;
      const real = await loadMxc();
      const runner = gitRunner(
        undefined,
        sandbox(async (request) => {
          await real.run(request);
          throw new Error("Could not decode the execution result.");
        }),
      );
      const head = await fixtureGit(worktree, "rev-parse", "HEAD");
      await writeFile(join(worktree, "late.txt"), "late\n");

      const added = await runner.add(target, ["late.txt"]);
      expect(added).toMatchObject(uncertain);
      expect(added.ok ? "" : added.error).not.toMatch(/start/u);
      expect(await fixtureGit(worktree, "diff", "--cached", "--name-only")).toBe("late.txt");

      const committed = await runner.commit(target, "Late", identity);
      expect(committed).toMatchObject(uncertain);
      expect(await fixtureGit(worktree, "rev-parse", "HEAD~1")).toBe(head);
      expect(await scratchLeft()).toEqual([]);
    },
  );

  /** Answers like a sandbox that held: the proof line, no canary, exit 0. */
  const proven =
    (shape: (genuine: Record<string, unknown>) => Record<string, unknown>): MxcApi["run"] =>
    async (request) => {
      const id = /spi-confined-[\da-f-]{36}/u.exec(request.command)?.[0];
      if (!id) throw new Error("No run id in the command.");
      return shape({ ...result(`${id}:EPERM\n`) }) as unknown as Awaited<ReturnType<MxcApi["run"]>>;
    };

  it("refuses a result missing or mistyping any field of the SDK's result", async () => {
    const git = gitRunner();
    const workspace = await copiedCheckout(git);
    const target = await linkedWorktree(git, workspace.cwd);
    const accepted = await gitRunner(undefined, sandbox(proven((genuine) => genuine))).add(target, [
      ".",
    ]);
    expect(accepted).toMatchObject({ ok: true, data: "", afterExit: "not-known" });
    expect(accepted).not.toHaveProperty("cleanup");

    const shapes: [string, (genuine: Record<string, unknown>) => Record<string, unknown>][] = [
      ["no warnings", ({ warnings: _, ...rest }) => rest],
      ["warnings not an array", (genuine) => ({ ...genuine, warnings: "none" })],
      ["a warning not a string", (genuine) => ({ ...genuine, warnings: [1] })],
      ["no stdout", ({ stdout: _, ...rest }) => rest],
      ["stderr not a string", (genuine) => ({ ...genuine, stderr: null })],
      ["exitCode not a number", (genuine) => ({ ...genuine, exitCode: "0" })],
      ["no timedOut", ({ timedOut: _, ...rest }) => rest],
    ];
    for (const [label, shape] of shapes) {
      const run = vi.fn(proven(shape));
      const runner = gitRunner(undefined, sandbox(run));
      expect(await runner.add(target, ["."]), label).toMatchObject(notProven);
      expect(run, label).toHaveBeenCalledOnce();
    }
    expect(await scratchLeft()).toEqual([]);
  });

  it.skipIf(macOnly)("refuses a genuine MXC result with its warnings removed", async () => {
    const git = gitRunner();
    const workspace = await copiedCheckout(git);
    const target = await linkedWorktree(git, workspace.cwd);
    const real = await loadMxc();
    const runner = gitRunner(
      undefined,
      sandbox(async (request) => {
        const { warnings: _, ...rest } = await real.run(request);
        return rest as Awaited<ReturnType<MxcApi["run"]>>;
      }),
    );
    expect(await gitRunner().status(target)).toMatchObject({ ok: true });
    expect(await runner.add(target, ["."])).toMatchObject(notProven);
  });

  it("keeps the run's outcome and reports a scratch folder it could not remove", async () => {
    const git = gitRunner();
    const workspace = await copiedCheckout(git);
    const target = await linkedWorktree(git, workspace.cwd);
    const scratch = join(await realpath(appData), "scope-git");
    const cases: [string, MxcApi["run"], object][] = [
      [
        "a proven run",
        proven((genuine) => genuine),
        { ok: true, data: "", afterExit: "not-known" },
      ],
      [
        "a sandbox that rejects after launch",
        () => Promise.reject(new Error("Could not decode the execution result.")),
        uncertain,
      ],
    ];
    for (const [label, run, expected] of cases) {
      faults.rm = /[/\\]run-[^/\\]+$/u;
      let outcome: ConfinedResult;
      try {
        outcome = await gitRunner(undefined, sandbox(run)).add(target, ["."]);
      } finally {
        faults.rm = undefined;
      }
      const left = await scratchLeft();
      expect(left, label).toEqual([expect.stringMatching(/^run-/u)]);
      expect(outcome, label).toMatchObject({
        ...expected,
        cleanup: { failed: [join(scratch, left[0] ?? "")] },
      });
      await rm(join(scratch, left[0] ?? ""), { recursive: true });
    }
  });
});
