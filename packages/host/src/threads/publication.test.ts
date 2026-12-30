// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { changesBar } from "@spi-code/contracts";
import type { ExecOptions, ExecResult } from "@spi-code/core";
import type { ThreadDefinition } from "@spi-code/threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostExec, type HostExecLog } from "../exec/host-exec.js";
import { SendCredential, type SendExec } from "../exec/send-credential.js";
import { PrivilegedGit, type PushResult } from "../scopes/git.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { spiReadTools } from "../tools/spi-reads.js";
import {
  observePublication,
  PUSHED,
  type PublicationGit,
  preparePublication,
  publishChanges,
  pushedUnrecorded,
} from "./publication.js";

const execFileAsync = promisify(execFile);

const BASE = "1".repeat(40);
const OBSERVED = "2".repeat(40);
const HEAD = "3".repeat(40);
const COMMITTED = "c".repeat(40);
const TOKEN = "fixture-glab-secret";
const GITHUB = "Azure/osdu-spi-partition";
const GITLAB = "osdu/platform/system/partition";
const GITLAB_HOST = "community.opengroup.org";
/** A draft request being opened, as the fixture records a command: `gh ["pr","create",...]`. */
const CREATES_REQUEST = /"[pm]r","create"/u;

let root: string;
let forgeCwd: string;
let record: string;

type ForgeMode =
  | "direct"
  | "fork"
  | "none"
  | "token"
  | "unparsed"
  | "timeout"
  | "refused"
  | "not-started"
  | "bad-url"
  | "spoof-fork"
  | "source-fork";

class ForgeExec implements SendExec {
  /** Why the sign-in was not read, when it was not. */
  unread: string | undefined;
  /** Each sign-in read, and the one each command carried. */
  readonly signIns: SendCredential[] = [];
  readonly carried: [string, ExecOptions["credential"]][] = [];
  /** The number of the request open for the branch. */
  open: number | undefined;
  /** The number of a request open for the branch into another base. */
  elsewhere: number | undefined;
  /** Lists that one after the thread's own. */
  elsewhereLast = false;
  /** The number the next request opened takes. */
  next: number | undefined;
  /** What a list of the branch's requests answers instead. */
  listed: ExecResult<unknown> | undefined;

  constructor(public mode: ForgeMode) {}

  async runJSON<T = unknown>(
    cmd: string,
    args: string[],
    opts: ExecOptions = {},
  ): Promise<ExecResult<T>> {
    this.record(cmd, args, opts);
    if (this.listed && args[1] === "list") return this.listed as ExecResult<T>;
    if (cmd === "gh" && args[0] === "pr" && args[1] === "list")
      return {
        ok: true,
        data: this.requests((number, into) => ({
          url: `https://github.com/${GITHUB}/pull/${number}`,
          number,
          baseRefName: into ?? "main",
          isCrossRepository: false,
          headRepositoryOwner: { login: "Azure" },
        })) as T,
        exitCode: 0,
      };
    if (cmd === "glab" && args[0] === "mr" && args[1] === "list")
      return {
        ok: true,
        data: this.requests((number, into) => ({
          web_url: `https://${GITLAB_HOST}/${GITLAB}/-/merge_requests/${number}`,
          iid: number,
          target_branch: into ?? "trunk",
          source_project_id:
            this.mode === "fork" || this.mode === "source-fork" || this.mode === "spoof-fork"
              ? 102
              : 101,
        })) as T,
        exitCode: 0,
      };
    if (cmd !== "glab" || args[0] !== "api" || !args.includes(`--hostname`))
      return { ok: false, error: "unexpected fixture JSON command", code: 2 };
    const endpoint = args[1] ?? "";
    if (endpoint.includes("/merge_requests/")) {
      return {
        ok: true,
        data: {
          source_branch: `spi/thread-request`,
          source_project_id: this.mode === "source-fork" ? 102 : 101,
        } as T,
        exitCode: 0,
      };
    }
    if (
      endpoint === "projects/101" ||
      (endpoint.startsWith("projects/") && !endpoint.includes("?"))
    ) {
      const sourceFork = endpoint === "projects/102";
      return {
        ok: true,
        data: {
          id: sourceFork ? 102 : 101,
          path_with_namespace: sourceFork ? "operator/partition" : GITLAB,
          web_url: `https://${GITLAB_HOST}/${sourceFork ? "operator/partition" : GITLAB}`,
          default_branch: "trunk",
          permissions: {
            project_access: {
              access_level:
                sourceFork || !["fork", "none", "source-fork", "spoof-fork"].includes(this.mode)
                  ? 40
                  : 10,
            },
          },
          ...(sourceFork ? { forked_from_project: { path_with_namespace: GITLAB } } : {}),
        } as T,
        exitCode: 0,
      };
    }
    return {
      ok: true,
      data: (this.mode === "fork" || this.mode === "spoof-fork"
        ? [
            {
              id: 102,
              path_with_namespace: "operator/partition",
              web_url:
                this.mode === "spoof-fork"
                  ? `https://${GITLAB_HOST}@evil.example.invalid/operator/partition`
                  : `https://${GITLAB_HOST}/operator/partition`,
              forked_from_project: { path_with_namespace: GITLAB },
            },
          ]
        : []) as T,
      exitCode: 0,
    };
  }

  async sendCredential(host: string): Promise<ExecResult<SendCredential>> {
    appendFileSync(record, `sign-in ${host}\n`);
    if (this.unread) return { ok: false, error: this.unread, code: 1 };
    const data = new SendCredential(host, "oauth2", TOKEN);
    this.signIns.push(data);
    return { ok: true, data, exitCode: 0 };
  }

  async runText(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult<string>> {
    this.record(cmd, args, opts);
    this.carried.push([`${args[0]} ${args[1]}`, opts.credential]);
    if (cmd === "gh" && args[0] === "pr" && args[1] === "create") {
      if (this.mode === "not-started")
        return { ok: false, error: "spawn gh EMFILE", code: null, notStarted: true };
      if (this.mode === "refused") {
        this.mode = "direct";
        return { ok: false, error: "HTTP 422: Validation Failed", code: 1 };
      }
      this.open = this.next ?? 42;
      if (this.mode === "timeout")
        return { ok: false, error: "Command timed out after 30000ms.", code: null };
      return {
        ok: true,
        data:
          this.mode === "unparsed"
            ? "created, see the web UI"
            : `https://github.com/${GITHUB}/pull/${this.open}`,
        exitCode: 0,
      };
    }
    if (cmd === "glab" && args[0] === "mr" && args[1] === "create") {
      this.open = this.next ?? 73;
      if (args.includes("--source-project"))
        return { ok: false, error: "unknown flag: --source-project", code: 2 };
      if (!args.includes("--head")) return { ok: false, error: "missing --head", code: 2 };
      if (this.mode === "token") return { ok: false, error: "<redacted>", code: 1 };
      return {
        ok: true,
        data:
          this.mode === "bad-url"
            ? `https://user:${TOKEN}@evil.example.invalid/${GITLAB}/-/merge_requests/7`
            : this.mode === "unparsed"
              ? "created, see the web UI"
              : `https://${GITLAB_HOST}/${GITLAB}/-/merge_requests/${this.open}`,
        exitCode: 0,
      };
    }
    return { ok: false, error: "unexpected fixture command", code: 2 };
  }

  private requests(entry: (number: number, into?: string) => object): object[] {
    const listed = [
      ...(this.elsewhere ? [entry(this.elsewhere, "other")] : []),
      ...(this.open ? [entry(this.open)] : []),
    ];
    return this.elsewhereLast ? listed.reverse() : listed;
  }

  private record(cmd: string, args: string[], opts: ExecOptions) {
    if (opts.cwd !== forgeCwd)
      throw new Error(`Forge fixture ran outside its host directory: ${opts.cwd ?? "none"}`);
    appendFileSync(record, `${cmd} ${JSON.stringify(args)}\n`);
  }
}

class ListedRequestExec extends ForgeExec {
  constructor(
    mode: ForgeMode,
    readonly ownership: "own" | "foreign" | "foreign-own",
  ) {
    super(mode);
  }

  override async runJSON<T = unknown>(
    cmd: string,
    args: string[],
    opts: ExecOptions = {},
  ): Promise<ExecResult<T>> {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "list") {
      appendFileSync(record, `${cmd} ${JSON.stringify(args)}\n`);
      const owners = this.ownership === "foreign-own" ? ["foreign", "own"] : [this.ownership];
      return {
        ok: true,
        data: owners.map((ownership, index) => ({
          url: `https://github.com/${GITHUB}/pull/${666 + index}`,
          number: 666 + index,
          baseRefName: "main",
          isCrossRepository: ownership === "foreign",
          headRepositoryOwner: {
            login: ownership === "foreign" ? "stranger" : "Azure",
          },
        })) as T,
        exitCode: 0,
      };
    }
    if (cmd === "glab" && args[0] === "mr" && args[1] === "list") {
      appendFileSync(record, `${cmd} ${JSON.stringify(args)}\n`);
      const owners = this.ownership === "foreign-own" ? ["foreign", "own"] : [this.ownership];
      return {
        ok: true,
        data: owners.map((ownership, index) => ({
          web_url: `https://${GITLAB_HOST}/${GITLAB}/-/merge_requests/${666 + index}`,
          iid: 666 + index,
          target_branch: "trunk",
          source_project_id: ownership === "foreign" ? 999 : 102,
        })) as T,
        exitCode: 0,
      };
    }
    return super.runJSON<T>(cmd, args, opts);
  }
}

function forge(mode: ForgeMode = "direct"): ForgeExec {
  return new ForgeExec(mode);
}

function gitTarget() {
  return { clone: join(root, "clone"), worktree: { id: "thread-1", cwd: root } } as const;
}

function runner({
  remote = null,
  pushResult = { ok: true, data: "pushed" },
  paths = [],
  changedPathsError,
  status = "",
  committedPaths,
}: {
  remote?: string | null;
  pushResult?: PushResult;
  paths?: string[];
  changedPathsError?: string;
  /** The worktree's porcelain status until it is committed. */
  status?: string;
  /** What the range to the new commit changes. */
  committedPaths?: string[];
} = {}) {
  const calls = {
    remote: [] as { remote: string; url: string }[],
    push: [] as Parameters<PrivilegedGit["push"]>[1][],
    credentials: [] as unknown[],
    ranges: [] as { from: string; to: string }[],
    commits: [] as string[],
  };
  const committed = () => calls.commits.length > 0;
  const git: PublicationGit = {
    statusAll: async () => ({ ok: true, data: committed() ? "" : status }),
    numstat: async () => ({ ok: true, data: "" }),
    ahead: async () => ({ ok: true, data: "1\n" }),
    head: async () => ({ ok: true, data: `${committed() ? COMMITTED : HEAD}\n` }),
    hashFiles: async () => {
      throw new Error("No new file should be read");
    },
    blob: async () => ({ ok: true, data: "" }),
    diff: async () => ({ ok: true, data: "" }),
    diffBlob: async () => ({ ok: true, data: "" }),
    treeEntry: async () => ({ ok: false, error: "No entry", code: null }),
    keepsModes: async () => ({ ok: true, data: true }),
    add: async () => ({ ok: true, data: "", afterExit: "not-known" }),
    commit: async (_target, message) => {
      appendFileSync(record, "git commit\n");
      calls.commits.push(message);
      return { ok: true, data: "", afterExit: "not-known" };
    },
    addRemote: async (_target, remoteName, url) => {
      calls.remote.push({ remote: remoteName, url });
      return { ok: true, data: url };
    },
    changedPaths: async (_target, from, to) => {
      calls.ranges.push({ from, to });
      return changedPathsError
        ? { ok: false, error: changedPathsError, code: 128 }
        : { ok: true, data: to === COMMITTED ? (committedPaths ?? paths) : paths };
    },
    isAncestor: async () => ({ ok: true, data: false }),
    remoteHead: async () => ({ ok: true, data: remote }),
    push: async (_target, request, options) => {
      appendFileSync(record, "git push\n");
      calls.push.push(request);
      calls.credentials.push(options?.credential);
      return pushResult;
    },
  };
  return { git, calls };
}

function landing(
  target: "fork-main" | "fork-integration" | "upstream" | "request",
  branch = `spi/thread-${target}`,
): ThreadDefinition {
  const common = { branch, baseRef: "refs/remotes/origin/main", worktree: "fixture", head: BASE };
  return {
    scope: "partition",
    title: "Retry the port",
    landsIn:
      target === "request"
        ? {
            ...common,
            target,
            forge: "github",
            repository: GITHUB,
            requestNumber: 8,
            sourceBranch: branch,
          }
        : { ...common, target },
  };
}

function gitlabRequest(): ThreadDefinition {
  const base = landing("request");
  if (base.landsIn?.target !== "request") throw new Error("Expected a request landing");
  return {
    ...base,
    landsIn: {
      ...base.landsIn,
      forge: "gitlab",
      repository: GITLAB,
      requestNumber: 8,
      sourceBranch: base.landsIn.branch,
      head: BASE,
    },
  };
}

function branchOf(thread: ThreadDefinition): string {
  if (!thread.landsIn || thread.landsIn.target === "asking") throw new Error("No branch");
  return thread.landsIn.branch;
}

/** A real clone and worktree on `branch`, with bare repositories behind origin and upstream. */
async function realBranch(branch: string, seedFile: string) {
  const physical = await realpath(root);
  const capturedPath = process.env.PATH ?? process.env.Path ?? "";
  const run = async (cwd: string, ...args: string[]) => {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      windowsHide: true,
      env: {
        PATH: capturedPath,
        ...(process.platform === "win32"
          ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" }
          : {}),
        HOME: physical,
        USERPROFILE: physical,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: join(physical, "empty-config"),
        GIT_ALLOW_PROTOCOL: "file",
      },
    });
    return stdout.trim();
  };
  const id = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
  const seed = join(physical, "seed");
  await run(physical, "init", "--initial-branch", "main", seed);
  await mkdir(dirname(join(seed, seedFile)), { recursive: true });
  await writeFile(join(seed, seedFile), "fixture\n");
  await run(seed, "add", "--", seedFile);
  await run(seed, ...id, "commit", "-m", "Initial commit");
  const baseHead = await run(seed, "rev-parse", "HEAD");
  const bare = async (name: string) => {
    await run(physical, "clone", "--bare", seed, join(physical, name));
    return pathToFileURL(join(physical, name)).href;
  };
  const remotes = { origin: await bare("origin.git"), upstream: await bare("upstream.git") };

  const git = new PrivilegedGit({
    appData: join(physical, "app-data"),
    capturedPath,
    allowLocalRemotes: true,
  });
  const cloneParent = join(await git.dataRoot(), "repos", "azure", "osdu-spi-partition");
  await mkdir(cloneParent, { recursive: true });
  const cloned = await git.clone(cloneParent, remotes);
  if (!cloned.ok) throw new Error(cloned.error);
  const clone = join(cloneParent, "checkout");
  await git.createBranch(clone, branch, baseHead);
  const worktree = await git.addBranchWorktree(clone, "thread-real", branch);
  if (!worktree.ok) throw new Error(worktree.error);
  const { cwd } = worktree.data.worktree;
  return {
    git,
    target: worktree.data,
    baseHead,
    run: (...args: string[]) => run(cwd, ...args),
    write: async (path: string, text: string) => {
      await mkdir(dirname(join(cwd, path)), { recursive: true });
      await writeFile(join(cwd, path), text);
    },
    commit: async (message: string) => {
      await run(cwd, ...id, "commit", "-m", message);
      return run(cwd, "rev-parse", "HEAD");
    },
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "spi-publication-"));
  forgeCwd = join(root, "forge");
  record = join(root, "commands.txt");
  await mkdir(forgeCwd, { recursive: true });
  writeFileSync(record, "");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("publication destinations", () => {
  it.each([
    ["fork-main" as const, "main", "origin"],
    ["fork-integration" as const, "fork_integration", "origin"],
  ])("pushes %s with the recorded GitHub draft command", async (target, base, remote) => {
    const exec = forge("direct");
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const thread = landing(target);
    const prepared = await preparePublication(exec, scope, thread, forgeCwd);
    if (!prepared.ok) throw new Error(JSON.stringify(prepared.publication));
    const { git, calls } = runner();
    const result = await publishChanges(
      exec,
      git,
      gitTarget(),
      "thread-1",
      thread.title,
      BASE,
      HEAD,
      null,
      prepared,
      forgeCwd,
    );
    expect(result.publication).toMatchObject({
      outcome: "published",
      head: HEAD,
      request: { forge: "github", requestNumber: 42 },
    });
    expect(calls.push).toEqual([
      {
        remote,
        source: HEAD,
        destination: `refs/heads/${branchOf(thread)}`,
        expectedHead: null,
      },
    ]);
    const commands = await readFile(record, "utf8");
    expect(commands).toContain(
      `"--repo","${GITHUB}","--head","${branchOf(thread)}","--base","${base}","--draft"`,
    );
    expect(commands).not.toMatch(/\bauth\b/u);
  });

  it.each([
    ["updates it", 8],
    ["claims no update once the button named only its branch", undefined],
  ])(
    "pushes an existing request branch without opening another request, and %s",
    async (_, updates) => {
      const exec = forge("direct");
      const scope = new ScopeRegistry().lookup("partition");
      if (!scope) throw new Error("Missing partition");
      const thread = landing("request");
      const prepared = await preparePublication(exec, scope, thread, forgeCwd);
      if (!prepared.ok) throw new Error(JSON.stringify(prepared.publication));
      const { git, calls } = runner({ remote: BASE });
      const result = await publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        thread.title,
        BASE,
        HEAD,
        BASE,
        prepared,
        forgeCwd,
        undefined,
        undefined,
        updates,
      );
      expect(result.publication).toMatchObject({ outcome: "pushed", head: HEAD });
      expect(result.request?.requestNumber).toBe(updates);
      expect(calls.push[0]).toEqual({
        remote: "origin",
        source: HEAD,
        destination: `refs/heads/${branchOf(thread)}`,
        expectedHead: BASE,
      });
      expect(await readFile(record, "utf8")).not.toMatch(CREATES_REQUEST);
    },
  );

  it("pushes a newly created request again without opening a duplicate", async () => {
    const exec = forge("direct");
    exec.open = 42;
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const thread: ThreadDefinition = {
      ...landing("fork-main"),
      pushedHead: BASE,
      request: {
        forge: "github",
        repository: GITHUB,
        requestNumber: 42,
        url: `https://github.com/${GITHUB}/pull/42`,
      },
    };
    const prepared = await preparePublication(exec, scope, thread, forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    expect(prepared.publication.opens).toBe("none");
    const { git } = runner({ remote: BASE });
    await expect(
      publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        HEAD,
        BASE,
        prepared,
        forgeCwd,
      ),
    ).resolves.toMatchObject({ publication: { outcome: "pushed", head: HEAD } });
    expect(await readFile(record, "utf8")).not.toMatch(CREATES_REQUEST);
  });

  it.each(["direct", "fork"] as const)(
    "pushes upstream through %s access and opens the recorded draft merge request",
    async (mode) => {
      const exec = forge(mode);
      const scope = new ScopeRegistry().lookup("partition");
      if (!scope) throw new Error("Missing partition");
      const thread = landing("upstream");
      const prepared = await preparePublication(exec, scope, thread, forgeCwd);
      if (!prepared.ok) throw new Error(JSON.stringify(prepared.publication));
      const { git, calls } = runner();
      await expect(
        publishChanges(
          exec,
          git,
          gitTarget(),
          "thread-1",
          thread.title,
          BASE,
          HEAD,
          null,
          prepared,
          forgeCwd,
        ),
      ).resolves.toMatchObject({
        publication: {
          outcome: "published",
          request: { forge: "gitlab", requestNumber: 73 },
        },
      });
      expect(calls.push[0]?.remote).toBe(mode === "direct" ? "upstream" : "operator");
      expect(calls.remote).toEqual(
        mode === "fork"
          ? [
              {
                remote: "operator",
                url: `https://${GITLAB_HOST}/operator/partition.git`,
              },
            ]
          : [],
      );
      const commands = await readFile(record, "utf8");
      expect(commands).toContain(
        `"mr","create","--repo","https://${GITLAB_HOST}/${GITLAB}","--head","${
          mode === "direct" ? GITLAB : "operator/partition"
        }"`,
      );
      expect(commands).toContain(`"--target-branch","trunk","--draft"`);
      expect(commands).not.toMatch(/\bauth\b/u);
    },
  );

  const sources = [
    ["fork-main", "direct"],
    ["upstream", "direct"],
    ["upstream", "fork"],
  ] as const;
  const publishAs = async (
    exec: ForgeExec,
    git: PublicationGit,
    thread: ThreadDefinition,
    remote: string | null,
    copilot = false,
  ) => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const prepared = await preparePublication(exec, scope, thread, forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const seen = await observePublication(exec, git, gitTarget(), prepared, BASE, forgeCwd);
    const sent = await publishChanges(
      exec,
      git,
      gitTarget(),
      "thread-1",
      undefined,
      BASE,
      HEAD,
      remote,
      prepared,
      forgeCwd,
      undefined,
      undefined,
      undefined,
      copilot
        ? { body: "Body", signal: new AbortController().signal, approve: async () => true }
        : undefined,
    );
    return { seen, sent };
  };

  it.each(
    sources.flatMap(([target, mode]) => [
      [target, mode, "the changes bar", false] as const,
      [target, mode, "Copilot", true] as const,
    ]),
  )(
    "never pushes %s over %s access from %s onto a branch the thread did not push",
    async (target, mode, _by, copilot) => {
      const exec = forge(mode);
      exec.open = 99;
      const { git, calls } = runner({ remote: BASE });
      const thread = landing(target, "spi/other-maintainer");
      const { seen, sent } = await publishAs(exec, git, thread, BASE, copilot);
      expect(calls.push).toEqual([]);
      expect(sent).toEqual({
        publication: {
          outcome: "refused",
          reason: expect.stringMatching(/^spi\/other-maintainer is already on .* no record of/u),
        },
      });
      expect(seen).toMatchObject({ state: "unavailable" });
      expect(seen).not.toHaveProperty("request");
      expect(await readFile(record, "utf8")).not.toMatch(CREATES_REQUEST);
    },
  );

  it.each(
    sources
      .filter(([target, mode]) => target === "fork-main" || mode === "fork")
      .flatMap(([target, mode]) =>
        (["own", "foreign", "foreign-own"] as const).map((from) => [target, mode, from] as const),
      ),
  )(
    "sends nothing first to %s over %s access while a request (%s) is open from that name",
    async (target, mode, from) => {
      const { git, calls } = runner();
      const exec = new ListedRequestExec(mode, from);
      const { sent } = await publishAs(exec, git, landing(target), null);
      expect(sent).toEqual({
        publication: {
          outcome: "refused",
          reason: expect.stringMatching(/did not (?:open it|match)/u),
        },
      });
      expect(calls.push).toEqual([]);
      expect(await readFile(record, "utf8")).not.toMatch(CREATES_REQUEST);
    },
  );

  it.each([
    ["does not take a request opened during its first push", undefined, "not known"],
    ["takes a request opened during a later push", BASE, "published"],
  ] as const)("%s", async (_name, pushedHead, outcome) => {
    const exec = forge("direct");
    const { git, calls } = runner({ remote: pushedHead ?? null });
    const push = git.push.bind(git);
    git.push = async (...args) => {
      exec.open = 99;
      return push(...args);
    };
    const thread = { ...landing("fork-main"), ...(pushedHead ? { pushedHead } : {}) };
    const { sent } = await publishAs(exec, git, thread, pushedHead ?? null);
    expect(calls.push).toHaveLength(1);
    expect(sent).toMatchObject({ publication: { outcome }, pushedHead: HEAD });
    expect(sent.request?.requestNumber).toBe(pushedHead && 99);
    expect(await readFile(record, "utf8")).not.toMatch(CREATES_REQUEST);
  });

  it("creates its branch only where the remote still has none", async () => {
    const real = await realBranch("spi/late", "README.md");
    await real.write("mine.txt", "mine\n");
    await real.run("add", "mine.txt");
    const head = await real.commit("Mine");
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("direct");
    const prepared = await preparePublication(
      exec,
      scope,
      landing("fork-main", "spi/late"),
      forgeCwd,
    );
    if (!prepared.ok) throw new Error("Expected ready");
    const send = exec.sendCredential.bind(exec);
    exec.sendCredential = async (host) => {
      await real.run("push", "origin", `${real.baseHead}:refs/heads/spi/late`);
      return send(host);
    };
    const sent = await publishChanges(
      exec,
      real.git,
      real.target,
      "thread-1",
      undefined,
      real.baseHead,
      head,
      null,
      prepared,
      forgeCwd,
    );
    expect(sent.publication.outcome).toBe("failed");
    expect(sent).not.toHaveProperty("pushedHead");
    expect(await real.git.remoteHead(real.target, "origin", "spi/late")).toEqual({
      ok: true,
      data: real.baseHead,
    });
  });

  it.each([
    ["own", 666],
    ["foreign-own", 667],
  ] as const)(
    "reads the open request again after its own earlier push (%s)",
    async (from, number) => {
      for (const [target, mode] of [sources[0], sources[2]]) {
        const { git } = runner({ remote: BASE });
        const thread = { ...landing(target), pushedHead: BASE };
        const exec = new ListedRequestExec(mode, from);
        const { sent } = await publishAs(exec, git, thread, BASE);
        expect(sent).toMatchObject({
          publication: { outcome: "pushed", request: { requestNumber: number } },
          request: { requestNumber: number },
        });
      }
      const commands = await readFile(record, "utf8");
      expect(commands).toContain(
        '"--json","url,number,baseRefName,isCrossRepository,headRepositoryOwner,isDraft"',
      );
      expect(commands).not.toMatch(CREATES_REQUEST);
    },
  );

  it("does not count a push to the operator's fork as one to upstream", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const thread = { ...landing("upstream"), pushedHead: BASE };
    const prepare = (mode: ForgeMode, to?: "operator-fork") =>
      preparePublication(forge(mode), scope, thread, forgeCwd, to);
    expect(await prepare("fork", "operator-fork")).toMatchObject({ previousHead: BASE });
    expect(await prepare("direct")).toMatchObject({ previousHead: BASE });
    expect(await prepare("direct", "operator-fork")).not.toHaveProperty("previousHead");
  });

  it("runs every forge command from the host-owned empty directory", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("direct");
    const prepared = await preparePublication(exec, scope, landing("upstream"), forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const { git } = runner();
    await publishChanges(
      exec,
      git,
      gitTarget(),
      "thread-1",
      undefined,
      BASE,
      HEAD,
      null,
      prepared,
      forgeCwd,
    );
    expect(await readFile(record, "utf8")).toContain(`glab ["api"`);
    expect(await readFile(record, "utf8")).not.toContain(gitTarget().worktree.cwd);
  });

  it.each(["direct", "fork"] as const)(
    "names the upstream host on GitLab API reads for %s access",
    async (mode) => {
      const scope = new ScopeRegistry().lookup("partition");
      if (!scope) throw new Error("Missing partition");
      await preparePublication(forge(mode), scope, landing("upstream"), forgeCwd);
      const commands = await readFile(record, "utf8");
      expect(commands).toContain(`"--hostname","${GITLAB_HOST}"`);
      for (const line of commands.split("\n").filter((line) => line.startsWith("glab [")))
        if (line.includes('"api"')) expect(line).toContain(`"--hostname","${GITLAB_HOST}"`);
    },
  );

  it("refuses an existing GitLab request whose source is upstream and cannot be pushed", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const prepared = await preparePublication(forge("fork"), scope, gitlabRequest(), forgeCwd);
    expect(prepared).toMatchObject({
      ok: false,
      publication: {
        state: "unavailable",
        reason: expect.stringContaining("source branch is in upstream"),
      },
    });
  });

  it("selects the operator remote for an existing request sourced from that GitLab fork", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const prepared = await preparePublication(
      forge("source-fork"),
      scope,
      gitlabRequest(),
      forgeCwd,
    );
    expect(prepared).toMatchObject({
      ok: true,
      publication: { remote: "operator", opens: "none" },
      sourceRepository: "operator/partition",
      remoteUrl: `https://${GITLAB_HOST}/operator/partition.git`,
    });
  });

  it.each([
    ["adopts the request an unread answer opened", "unparsed", "not known", "pushed", 1],
    ["adopts the request a timed-out command opened", "timeout", "not known", "pushed", 1],
    ["opens the request the forge refused", "refused", "failed", "published", 2],
    ["opens the request a gh that never ran did not", "not-started", "failed", "published", 2],
  ] as const)(
    "%s when the pushed branch is published again",
    async (_, mode, outcome, then, creates) => {
      const scope = new ScopeRegistry().lookup("partition");
      if (!scope) throw new Error("Missing partition");
      const exec = forge(mode);
      const prepared = await preparePublication(exec, scope, landing("fork-main"), forgeCwd);
      if (!prepared.ok) throw new Error("Expected ready");
      const { git } = runner();
      await expect(
        publishChanges(
          exec,
          git,
          gitTarget(),
          "thread-1",
          undefined,
          BASE,
          HEAD,
          null,
          prepared,
          forgeCwd,
        ),
      ).resolves.toMatchObject({ publication: { outcome, pushed: true }, pushedHead: HEAD });
      const again = await preparePublication(
        exec,
        scope,
        { ...landing("fork-main"), pushedHead: HEAD },
        forgeCwd,
      );
      if (!again.ok) throw new Error("Expected ready");
      if (mode === "not-started") exec.mode = "direct";
      await expect(
        publishChanges(
          exec,
          runner({ remote: HEAD }).git,
          gitTarget(),
          "thread-1",
          undefined,
          BASE,
          HEAD,
          HEAD,
          again,
          forgeCwd,
        ),
      ).resolves.toMatchObject({
        publication: {
          outcome: then,
          request: { requestNumber: 42 },
        },
      });
      const commands = await readFile(record, "utf8");
      expect(commands.match(/"pr","create"/gu)).toHaveLength(creates);
    },
  );

  it.each([
    ["a failed read", { ok: false, error: "HTTP 502", code: 1 }],
    ["an empty answer", { ok: true, data: null, exitCode: 0 }],
    [
      "a request without its base",
      {
        ok: true,
        data: [
          {
            url: `https://github.com/${GITHUB}/pull/42`,
            number: 42,
            isCrossRepository: false,
            headRepositoryOwner: { login: "Azure" },
          },
        ],
        exitCode: 0,
      },
    ],
  ] as const)(
    "commits, pushes and opens nothing from a pushed branch on %s of its requests",
    async (_, listed) => {
      const scope = new ScopeRegistry().lookup("partition");
      if (!scope) throw new Error("Missing partition");
      const exec = forge();
      exec.listed = listed;
      const thread = { ...landing("fork-main"), pushedHead: OBSERVED };
      const prepared = await preparePublication(exec, scope, thread, forgeCwd);
      if (!prepared.ok) throw new Error("Expected ready");
      const { git, calls } = runner({ remote: OBSERVED, status: " M src/app.ts\0" });
      const reason = expect.stringMatching(/request was not read/u);
      await expect(
        observePublication(exec, git, gitTarget(), prepared, BASE, forgeCwd),
      ).resolves.toEqual({ state: "not read", reason });
      const result = await publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        HEAD,
        OBSERVED,
        prepared,
        forgeCwd,
        undefined,
        { message: "Retry", identity: async () => ({ name: "O", email: "o@example.com" }) },
      );
      expect(result).toEqual({ publication: { outcome: "refused", reason } });
      expect(calls).toMatchObject({ commits: [], push: [] });
      expect(await readFile(record, "utf8")).not.toMatch(CREATES_REQUEST);
    },
  );

  it.each([
    ["GitHub", "fork-main", "origin", 42, "PR #42", "main"],
    ["GitLab", "upstream", "upstream", 73, "MR !73", "trunk"],
  ] as const)(
    "asks %s what is open before a pushed branch commits or pushes more",
    async (_, target, remote, number, name, base) => {
      const branch = `spi/${target}-again`;
      const real = await realBranch(branch, "README.md");
      const scope = new ScopeRegistry().lookup("partition");
      if (!scope) throw new Error("Missing partition");
      const exec = forge("unparsed");
      let thread = landing(target, branch);
      const press = async ({
        updates,
        typed,
        message,
      }: {
        updates?: number;
        typed?: string;
        message?: string;
      } = {}) => {
        const prepared = await preparePublication(exec, scope, thread, forgeCwd);
        if (!prepared.ok) throw new Error("Expected ready");
        const observed = await real.git.remoteHead(real.target, remote, branch);
        if (!observed.ok) throw new Error(observed.error);
        const { publication, pushedHead, request } = await publishChanges(
          exec,
          real.git,
          real.target,
          "thread-1",
          undefined,
          real.baseHead,
          await real.run("rev-parse", "HEAD"),
          observed.data,
          prepared,
          forgeCwd,
          typed,
          message
            ? { message, identity: async () => ({ name: "O", email: "o@example.com" }) }
            : undefined,
          updates,
        );
        if (pushedHead) {
          const { request: _old, ...rest } = thread;
          thread = { ...rest, pushedHead, ...(request ? { request } : {}) };
        }
        return publication;
      };
      const onRemote = async () => {
        const head = await real.git.remoteHead(real.target, remote, branch);
        return head.ok ? head.data : head.error;
      };
      const change = async (path: string, text: string) => {
        await real.write(path, text);
        await real.run("add", "--", path);
      };
      const creates = async () =>
        (await readFile(record, "utf8")).split("\n").filter((line) => CREATES_REQUEST.test(line))
          .length;

      await change("src/app.ts", "one\n");
      const first = await real.commit("One");
      expect(await press()).toMatchObject({ outcome: "not known", pushed: true });
      expect(await onRemote()).toBe(first);

      await change(".github/workflows/ci.yml", "name: CI\n");
      expect(await press({ typed: base, message: "Two" })).toEqual({
        outcome: "refused",
        code: "confirm",
        reason: `This push changes .github/. Type request number ${number} to confirm.`,
      });
      expect(await real.run("rev-parse", "HEAD")).toBe(first);
      expect(await onRemote()).toBe(first);
      const second = await real.commit("Two");
      expect(await press({ typed: String(number) })).toMatchObject({
        outcome: "pushed",
        request: { requestNumber: number },
      });
      expect(await onRemote()).toBe(second);

      await change("src/app.ts", "three\n");
      const third = await real.commit("Three");
      expect(await press({ updates: number })).toMatchObject({ outcome: "pushed" });
      expect(await onRemote()).toBe(third);

      await change(".github/workflows/ci.yml", "name: Build\n");
      exec.open = undefined;
      exec.elsewhere = number;
      const elsewhere = `${name} is open from ${branch} into other.`;
      for (const asked of [{ updates: number, typed: String(number) }, { typed: base }])
        expect(await press({ ...asked, message: "Four" })).toEqual({
          outcome: "refused",
          reason: elsewhere,
        });
      const prepared = await preparePublication(exec, scope, thread, forgeCwd);
      expect(
        await observePublication(exec, real.git, real.target, prepared, real.baseHead, forgeCwd),
      ).toMatchObject({
        state: "ready",
        observedHead: third,
        opens: "none",
        request: { requestNumber: number },
        elsewhere: { base: "other", reason: elsewhere },
      });
      exec.open = number;
      exec.elsewhere = 91;
      for (const last of [false, true]) {
        exec.elsewhereLast = last;
        expect(await press({ updates: number, typed: String(number), message: "Four" })).toEqual({
          outcome: "refused",
          reason: elsewhere.replace(String(number), "91"),
        });
      }
      expect(await real.run("rev-parse", "HEAD")).toBe(third);
      expect(await onRemote()).toBe(third);
      exec.elsewhere = undefined;
      const fourth = await real.commit("Four");
      expect(await press({ updates: number, typed: String(number) })).toMatchObject({
        outcome: "pushed",
        request: { requestNumber: number },
      });
      expect(await onRemote()).toBe(fourth);
      expect(await readFile(record, "utf8")).not.toMatch(/"list".*"--(?:base|target-branch)"/u);

      exec.open = undefined;
      await change("src/app.ts", "five\n");
      const fifth = await real.commit("Five");
      expect(await press({ updates: number })).toEqual({
        outcome: "refused",
        reason: `${name} is no longer open from ${branch} into ${base}.`,
      });
      exec.listed = { ok: false, error: "HTTP 502", code: 1 };
      for (const updates of [{ updates: number }, {}])
        expect(await press(updates)).toEqual({
          outcome: "refused",
          reason: "The branch's request was not read. HTTP 502",
        });
      expect(await onRemote()).toBe(fourth);
      expect(await creates()).toBe(1);

      exec.listed = undefined;
      exec.mode = "direct";
      exec.next = 90;
      expect(await press()).toMatchObject({
        outcome: "published",
        request: { requestNumber: 90 },
      });
      expect(await onRemote()).toBe(fifth);
      expect(await creates()).toBe(2);
      expect(thread.request?.requestNumber).toBe(90);
    },
    60_000,
  );

  it.each([
    ["the open request's number", 42, OBSERVED, { kind: "request", value: "42" }],
    ["the target branch once it finished", undefined, OBSERVED, { kind: "branch", value: "main" }],
    [
      "the target branch once it finished and its branch went",
      undefined,
      null,
      { kind: "branch", value: "main" },
    ],
  ] as const)(
    "reads the forge for a recorded request and asks for %s",
    async (_, open, remote, githubConfirmation) => {
      const scope = new ScopeRegistry().lookup("partition");
      if (!scope) throw new Error("Missing partition");
      const exec = forge();
      exec.open = open;
      const url = `https://github.com/${GITHUB}/pull/42`;
      const request = { forge: "github", repository: GITHUB, requestNumber: 42, url } as const;
      const thread = { ...landing("fork-main"), pushedHead: OBSERVED, request };
      const prepared = await preparePublication(exec, scope, thread, forgeCwd);
      const { git } = runner({ remote, paths: [".github/CODEOWNERS"] });
      const read = await observePublication(exec, git, gitTarget(), prepared, BASE, forgeCwd);
      expect(read).toMatchObject({
        state: "ready",
        observedHead: remote,
        opens: open ? "none" : "pull-request",
        githubConfirmation,
      });
      expect("request" in read).toBe(open !== undefined);
    },
  );

  it("refuses a protected branch before any git or forge write", async () => {
    const exec = forge("direct");
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    for (const branch of ["main", "fork_integration"]) {
      const thread = landing("request", branch);
      await expect(preparePublication(exec, scope, thread, forgeCwd)).resolves.toMatchObject({
        ok: false,
        publication: { state: "unavailable", reason: expect.stringContaining("protected") },
      });
    }
    await expect(readFile(record, "utf8").catch(() => "")).resolves.toBe("");
  });

  it("names the missing upstream fork and runs no push or create", async () => {
    const exec = forge("none");
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const prepared = await preparePublication(exec, scope, landing("upstream"), forgeCwd);
    expect(prepared).toMatchObject({
      ok: false,
      publication: {
        state: "unavailable",
        reason:
          "You cannot push to upstream, and your sign-in has no fork of it. SPI Code did not create one.",
        url: `https://${GITLAB_HOST}/${GITLAB}`,
        base: "trunk",
      },
    });
    const commands = await readFile(record, "utf8");
    expect(commands).not.toMatch(/(?:push|\bmr\b.*create|\bpr\b.*create)/u);
  });

  it("rejects a GitLab fork URL whose host is spoofed", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    await expect(
      preparePublication(forge("spoof-fork"), scope, landing("upstream"), forgeCwd),
    ).resolves.toMatchObject({
      ok: false,
      publication: { state: "unavailable", reason: expect.stringContaining("has no fork") },
    });
  });
});

describe("publication gates", () => {
  it("carries the remote head the Thread tab observed into a later fast-forward push", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("direct");
    const prepared = await preparePublication(
      exec,
      scope,
      { ...landing("fork-main"), pushedHead: OBSERVED },
      forgeCwd,
    );
    if (!prepared.ok) throw new Error("Expected ready");
    const { git, calls } = runner({ remote: OBSERVED });
    await expect(
      observePublication(exec, git, gitTarget(), prepared, BASE, forgeCwd),
    ).resolves.toEqual({
      ...prepared.publication,
      observedHead: OBSERVED,
      repository: prepared.repository,
    });
    await publishChanges(
      exec,
      git,
      gitTarget(),
      "thread-1",
      undefined,
      BASE,
      HEAD,
      OBSERVED,
      prepared,
      forgeCwd,
    );
    expect(calls.push).toEqual([expect.objectContaining({ expectedHead: OBSERVED })]);
  });

  it("tells a remote branch that went back from one that moved on, and pushes it again", async () => {
    const real = await realBranch("spi/moved", "README.md");
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("direct");
    exec.open = 42;
    const commit = async (text: string) => {
      await real.write("src/app.ts", text);
      await real.run("add", "--", "src/app.ts");
      return real.commit(text);
    };
    const first = await commit("one\n");
    const second = await commit("two\n");
    const third = await commit("three\n");
    const origin = join(await realpath(root), "origin.git");
    const remote = (head: string) =>
      real.run("push", "--quiet", "--force", origin, `${head}:refs/heads/spi/moved`);
    const thread = { ...landing("fork-main", "spi/moved"), pushedHead: second };
    const observe = async () => {
      const prepared = await preparePublication(exec, scope, thread, forgeCwd);
      if (!prepared.ok) throw new Error("Expected ready");
      const { git, target, baseHead } = real;
      return [
        prepared,
        await observePublication(exec, git, target, prepared, baseHead, forgeCwd),
      ] as const;
    };
    await remote(third);
    await real.run("reset", "--quiet", "--hard", second);
    expect((await observe())[1]).not.toHaveProperty("movedBack");
    await remote(first);
    const [prepared, back] = await observe();
    expect(back).toMatchObject({ observedHead: first, movedBack: true });
    exec.open = undefined;
    exec.elsewhere = 42;
    expect((await observe())[1]).toMatchObject({
      elsewhere: { base: "other" },
      movedBack: true,
    });
    exec.elsewhere = undefined;
    exec.open = 42;
    const { publication } = await publishChanges(
      exec,
      real.git,
      real.target,
      "thread-1",
      undefined,
      real.baseHead,
      second,
      first,
      prepared,
      forgeCwd,
      undefined,
      undefined,
      42,
    );
    expect(publication).toMatchObject({ outcome: "pushed", head: second });
    expect(await real.git.remoteHead(real.target, "origin", "spi/moved")).toMatchObject({
      data: second,
    });
  }, 60_000);

  it("opens no request when the branch moves after it was read, though nothing was left to push", async () => {
    const real = await realBranch("spi/raced", "README.md");
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const commit = async (path: string) => {
      await real.write(path, "one\n");
      await real.run("add", "--", path);
      return real.commit(path);
    };
    const shown = await commit("src/app.ts");
    const theirs = await commit(".github/workflows/ci.yml");
    await real.run("reset", "--quiet", "--hard", shown);
    const origin = join(await realpath(root), "origin.git");
    const remote = (head: string) =>
      real.run("push", "--quiet", origin, `${head}:refs/heads/spi/raced`);
    await remote(shown);
    const exec = forge("direct");
    const signIn = exec.sendCredential.bind(exec);
    exec.sendCredential = async (host) => {
      await remote(theirs);
      return signIn(host);
    };
    const thread = { ...landing("fork-main", "spi/raced"), pushedHead: shown };
    const prepared = await preparePublication(exec, scope, thread, forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const result = await publishChanges(
      exec,
      real.git,
      real.target,
      "thread-1",
      undefined,
      real.baseHead,
      shown,
      shown,
      prepared,
      forgeCwd,
    );
    expect(result).toEqual({
      publication: { outcome: "failed", reason: expect.stringContaining("failed to push") },
    });
    expect(
      (await readFile(record, "utf8")).split("\n").filter((line) => CREATES_REQUEST.test(line)),
    ).toEqual([]);
  }, 60_000);

  it.each([
    ["fork-main", "origin"],
    ["fork-integration", "origin"],
    ["upstream", "upstream"],
    ["upstream", "operator"],
  ] as const)(
    "finds a push of a branch landing in %s that only %s knows",
    async (target, remote) => {
      const real = await realBranch("spi/lost", "README.md");
      const { landsIn } = landing(target, "spi/lost");
      if (!landsIn || landsIn.target === "asking") throw new Error("No branch");
      const at = { clone: real.target.clone };
      expect(await pushedUnrecorded(real.git, at, landsIn)).toBeUndefined();
      const bare = join(await realpath(root), `${remote}.git`);
      if (remote === "operator") {
        await real.run("clone", "--quiet", "--bare", real.target.clone, bare);
        await real.run("--git-dir", bare, "branch", "-D", "spi/lost");
        await real.run("remote", "add", remote, pathToFileURL(bare).href);
        // The host keeps its own copy of the clone's config and refuses one that differs.
        const config = await real.run(
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "config",
        );
        await copyFile(config, join(dirname(at.clone), "clone.config"));
        expect(await pushedUnrecorded(real.git, at, landsIn)).toBeUndefined();
      }
      await real.run("push", "--quiet", bare, "HEAD:refs/backup/refs/heads/spi/lost");
      expect(await pushedUnrecorded(real.git, at, landsIn)).toBeUndefined();
      await real.run("push", "--quiet", bare, "HEAD:refs/heads/spi/lost");
      expect(await pushedUnrecorded(real.git, at, landsIn)).toBe(PUSHED);
      await rm(bare, { recursive: true });
      expect(await pushedUnrecorded(real.git, at, landsIn)).toMatch(
        /^The remote branch was not read\. ./u,
      );
    },
    60_000,
  );

  it("refuses when the worktree head differs from the Thread tab's displayed head", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("direct");
    const prepared = await preparePublication(exec, scope, landing("fork-main"), forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const { git, calls } = runner();
    await expect(
      publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        OBSERVED,
        null,
        prepared,
        forgeCwd,
      ),
    ).resolves.toMatchObject({
      publication: { outcome: "refused", reason: expect.stringContaining("branch head moved") },
    });
    expect(calls.push).toEqual([]);
  });

  it("names a remote branch deleted when the Thread tab is first observed", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const thread = { ...landing("fork-main"), pushedHead: BASE };
    const prepared = await preparePublication(forge("direct"), scope, thread, forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const { git } = runner();
    await expect(
      observePublication(forge(), git, gitTarget(), prepared, BASE, forgeCwd),
    ).resolves.toEqual({
      state: "unavailable",
      reason: "The remote branch was deleted. Update the thread's landing before pushing.",
      gone: true,
    });
  });

  it("refuses a non-fast-forward remote without sending a branch", async () => {
    const exec = forge("direct");
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const prepared = await preparePublication(
      exec,
      scope,
      { ...landing("fork-main"), pushedHead: OBSERVED },
      forgeCwd,
    );
    if (!prepared.ok) throw new Error("Expected ready");
    const { git, calls } = runner({
      remote: OBSERVED,
      pushResult: {
        ok: false,
        error: "The expected remote head is not an ancestor of the source commit.",
        code: 1,
        ancestryRefused: true,
      },
    });
    await expect(
      publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        HEAD,
        OBSERVED,
        prepared,
        forgeCwd,
      ),
    ).resolves.toMatchObject({
      publication: { outcome: "refused", reason: expect.stringContaining("not an ancestor") },
    });
    expect(calls.push).toEqual([expect.objectContaining({ expectedHead: OBSERVED, source: HEAD })]);
  });

  it.each([
    "Commit abc did not match its object id. Refusing to push.",
    "Commit abc is missing. Refusing to push.",
    "Object abc is not a commit. Refusing to push.",
    "The ancestry walk exceeded its commit limit.",
  ])("puts a verified ancestry refusal on the Thread tab: %s", async (reason) => {
    const exec = forge("direct");
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const prepared = await preparePublication(
      exec,
      scope,
      { ...landing("fork-main"), pushedHead: OBSERVED },
      forgeCwd,
    );
    if (!prepared.ok) throw new Error("Expected ready");
    const { git, calls } = runner({
      remote: OBSERVED,
      pushResult: { ok: false, error: reason, code: 1, ancestryRefused: true },
    });
    await expect(
      publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        HEAD,
        OBSERVED,
        prepared,
        forgeCwd,
      ),
    ).resolves.toMatchObject({
      publication: { outcome: "refused", reason },
    });
    expect(calls.push).toEqual([expect.objectContaining({ expectedHead: OBSERVED, source: HEAD })]);
  });

  it("refuses a remote that moved after the thread last observed it", async () => {
    const exec = forge("direct");
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const thread = {
      ...landing("fork-main"),
      pushedHead: BASE,
    };
    const prepared = await preparePublication(exec, scope, thread, forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const { git, calls } = runner({ remote: OBSERVED });
    await expect(
      publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        HEAD,
        BASE,
        prepared,
        forgeCwd,
      ),
    ).resolves.toMatchObject({
      publication: { outcome: "refused", reason: expect.stringContaining("moved") },
    });
    expect(calls.push).toEqual([]);
  });

  it("refuses an existing request whose branch moved past its landing head", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("direct");
    const prepared = await preparePublication(exec, scope, landing("request"), forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const { git, calls } = runner({ remote: OBSERVED });
    await expect(
      publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        HEAD,
        BASE,
        prepared,
        forgeCwd,
      ),
    ).resolves.toMatchObject({
      publication: { outcome: "refused", reason: expect.stringContaining("moved") },
    });
    expect(calls.push).toEqual([]);
  });

  it("names a remote branch deleted after the Thread tab observed it", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("direct");
    const prepared = await preparePublication(exec, scope, landing("fork-main"), forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const { git, calls } = runner();
    await expect(
      publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        HEAD,
        BASE,
        prepared,
        forgeCwd,
      ),
    ).resolves.toMatchObject({
      publication: { outcome: "refused", reason: expect.stringContaining("was deleted") },
    });
    expect(calls.push).toEqual([]);
  });

  it("refuses a protected upstream default even after a ready plan", async () => {
    const exec = forge("direct");
    const prepared = {
      ok: true as const,
      publication: {
        state: "ready" as const,
        remote: "upstream",
        branch: "trunk",
        base: "trunk",
        opens: "merge-request" as const,
      },
      repository: GITLAB,
      repositoryUrl: `https://${GITLAB_HOST}/${GITLAB}`,
      sourceRepository: GITLAB,
      base: "trunk",
      forgeHost: GITLAB_HOST,
    };
    const { git, calls } = runner();
    await expect(
      publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        HEAD,
        null,
        prepared,
        forgeCwd,
      ),
    ).resolves.toMatchObject({ publication: { outcome: "refused" } });
    expect(calls.push).toEqual([]);
  });

  it("keeps credentials out of logs and the recorded failure", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const thread = landing("upstream");
    const prepared = await preparePublication(forge("direct"), scope, thread, forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const exec = forge("token");
    const { git } = runner();
    const result = await publishChanges(
      exec,
      git,
      gitTarget(),
      "thread-1",
      thread.title,
      BASE,
      HEAD,
      null,
      prepared,
      forgeCwd,
    );
    const commands = await readFile(record, "utf8");
    const recorded = JSON.stringify({ result, commands });
    expect(recorded).not.toContain(TOKEN);
    expect(result.publication).toMatchObject({ outcome: "failed" });
  });

  it("keeps a token the forge prints out of the result, the commands and the log", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const thread = landing("upstream");
    const prepared = await preparePublication(forge("direct"), scope, thread, forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const script = join(root, "fake-glab.cjs");
    await writeFile(
      script,
      `process.stderr.write("POST https://oauth2:${TOKEN}@${GITLAB_HOST}: 401\\n"); process.exit(1);`,
    );
    const logs: HostExecLog[] = [];
    const host = new HostExec({
      appData: root,
      capturedPath: process.env.PATH ?? "",
      installer: { binDir: async () => undefined },
      env: { ...process.env, GITLAB_TOKEN: TOKEN },
      log: (entry) => logs.push(entry),
    });
    const recorder = forge("direct");
    const exec: SendExec = {
      sendCredential: (host) => recorder.sendCredential(host),
      runJSON: (cmd, args, opts) => recorder.runJSON(cmd, args, opts),
      runText: async (cmd, args, opts) => {
        await recorder.runText(cmd, args, opts);
        return host.runText(process.execPath, [script, ...args], opts);
      },
    };
    const { git } = runner();
    const result = await publishChanges(
      exec,
      git,
      gitTarget(),
      "thread-1",
      thread.title,
      BASE,
      HEAD,
      null,
      prepared,
      forgeCwd,
    );
    const commands = await readFile(record, "utf8");
    expect(commands).toMatch(CREATES_REQUEST);
    const recorded = JSON.stringify({ result, commands, logs });
    expect(recorded).not.toContain(TOKEN);
    expect(result.publication).toEqual({
      outcome: "failed",
      reason: expect.stringContaining(`@${GITLAB_HOST}: 401`),
      pushed: true,
    });
    expect(logs).toEqual([expect.objectContaining({ exit: 1 })]);
  });

  it("rejects merge request URLs with another host or userinfo", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("bad-url");
    const prepared = await preparePublication(exec, scope, landing("upstream"), forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const result = await publishChanges(
      exec,
      { ...runner().git, remoteHead: async () => ({ ok: true, data: null }) },
      gitTarget(),
      "thread-1",
      undefined,
      BASE,
      HEAD,
      null,
      prepared,
      forgeCwd,
    );
    expect(result.publication).toMatchObject({ outcome: "not known" });
    expect(result).not.toHaveProperty("request");
  });

  it("keeps publication out of the read tools", () => {
    const tools = spiReadTools(() => undefined, { value: (value) => value });
    const names = tools.map(({ name }) => name);
    expect(names).not.toHaveLength(0);
    for (const name of ["thread.publish", "thread.push", "publish", "push_branch"])
      expect(names).not.toContain(name);
    expect(JSON.stringify(names)).not.toMatch(/publish|push/u);
  });
});

describe(".github/ push gate", () => {
  const recorded = (requestNumber: number, forge: "github" | "gitlab" = "github") => ({
    forge,
    repository: forge === "github" ? GITHUB : GITLAB,
    requestNumber,
    url:
      forge === "github"
        ? `https://github.com/${GITHUB}/pull/${requestNumber}`
        : `https://${GITLAB_HOST}/${GITLAB}/-/merge_requests/${requestNumber}`,
  });
  const fork = { ...landing("fork-main"), pushedHead: OBSERVED };
  const above = { ...landing("upstream"), pushedHead: OBSERVED };
  it.each([
    ["a first PR", fork, undefined, undefined, "Create draft PR…", "main"],
    ["a first MR", above, undefined, undefined, "Create draft MR…", "trunk"],
    ["a PR after one finished", fork, 42, "finished", "Create draft PR…", "main"],
    ["an MR after one finished", above, 73, "finished", "Create draft MR…", "trunk"],
    ["a push to an open PR", fork, 42, "open", "Push to PR #42", "42"],
    ["a push to an open MR", above, 73, "open", "Push to MR !73", "73"],
    ["the PR it started from", landing("request"), 8, "open", "Push to PR #8", "8"],
    ["that PR, finished", landing("request"), 8, "finished", "Push to PR #8's branch", "8"],
    ["the MR it started from", gitlabRequest(), 8, "open", "Push to MR !8", "8"],
    ["that MR, finished", gitlabRequest(), 8, "finished", "Push to MR !8's branch", "8"],
  ] as const)("takes the word the bar asks for on %s", async (...row) => {
    const [, started, number, requestState, words, word] = row;
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const gitlab = words.includes("MR");
    const request = number ? recorded(number, gitlab ? "gitlab" : "github") : undefined;
    const thread: ThreadDefinition = { ...started, ...(request ? { request } : {}) };
    const exec = forge("direct");
    if (requestState === "open") exec.open = number;
    const prepared = await preparePublication(exec, scope, thread, forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const { git, calls } = runner({ remote: OBSERVED, paths: [".github/CODEOWNERS"] });
    const read = await observePublication(exec, git, gitTarget(), prepared, BASE, forgeCwd);
    if (read.state !== "ready") throw new Error("Expected ready");
    const file = { path: ".github/CODEOWNERS", added: 1, removed: 0, untracked: false };
    const bar = changesBar({
      scope: "service",
      thread,
      journey: { writes: [] },
      changes: { state: "read", head: HEAD, ahead: 1, uncommitted: false, files: [file] },
      publication: { ...read, githubConfirmation: { kind: "branch", value: "older" } },
      requestState,
      clock: String,
    });
    expect(bar?.action?.words).toBe(words);
    expect(bar?.guard).toEqual({
      path: file.path,
      expects: word,
      kind: read.githubConfirmation?.kind,
    });
    const press = async (typed: string | undefined) => {
      const updates = bar?.action?.kind === "push" ? bar.action.updates : undefined;
      const { publication } = await publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        HEAD,
        OBSERVED,
        prepared,
        forgeCwd,
        typed,
        undefined,
        updates,
      );
      return publication.outcome;
    };
    expect(await press("older")).toBe("refused");
    expect(calls.push).toHaveLength(0);
    expect(await press(bar?.guard?.expects)).toMatch(/^(?:pushed|published)$/u);
    expect(calls.push).toHaveLength(1);
  });

  it("refuses an existing request push that changes .github/ until the request number matches", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("direct");
    const prepared = await preparePublication(exec, scope, landing("request"), forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const { git, calls } = runner({
      remote: OBSERVED,
      paths: [".github/workflows/validate.yml", "src/app.ts"],
    });

    await expect(
      observePublication(exec, git, gitTarget(), prepared, BASE, forgeCwd),
    ).resolves.toEqual({
      ...prepared.publication,
      observedHead: OBSERVED,
      repository: prepared.repository,
      githubConfirmation: { kind: "request", value: "8" },
      guardedPath: ".github/workflows/validate.yml",
    });
    expect(calls.ranges.at(-1)).toEqual({ from: OBSERVED, to: HEAD });

    for (const wrong of [undefined, "", "   ", "9", "#8", "main"]) {
      await expect(
        publishChanges(
          exec,
          git,
          gitTarget(),
          "thread-1",
          undefined,
          BASE,
          HEAD,
          OBSERVED,
          prepared,
          forgeCwd,
          wrong,
        ),
        `value=${String(wrong)}`,
      ).resolves.toMatchObject({
        publication: {
          outcome: "refused",
          reason: "This push changes .github/. Type request number 8 to confirm.",
        },
      });
    }
    expect(calls.push).toEqual([]);

    await expect(
      publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        HEAD,
        OBSERVED,
        prepared,
        forgeCwd,
        " 8 ",
      ),
    ).resolves.toMatchObject({ publication: { outcome: "pushed", head: HEAD } });
    expect(calls.push).toHaveLength(1);
  });

  it("asks for the existing request number after a thread has already opened a draft PR", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("direct");
    exec.open = 42;
    const thread: ThreadDefinition = {
      ...landing("fork-main"),
      pushedHead: OBSERVED,
      request: {
        forge: "github",
        repository: GITHUB,
        requestNumber: 42,
        url: `https://github.com/${GITHUB}/pull/42`,
      },
    };
    const prepared = await preparePublication(exec, scope, thread, forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const { git, calls } = runner({
      remote: OBSERVED,
      paths: [".github/CODEOWNERS"],
    });

    await expect(
      observePublication(exec, git, gitTarget(), prepared, BASE, forgeCwd),
    ).resolves.toMatchObject({
      githubConfirmation: { kind: "request", value: "42" },
    });
    await expect(
      publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        HEAD,
        OBSERVED,
        prepared,
        forgeCwd,
        "main",
      ),
    ).resolves.toMatchObject({
      publication: {
        outcome: "refused",
        reason: "This push changes .github/. Type request number 42 to confirm.",
      },
    });
    expect(calls.push).toEqual([]);
    await expect(
      publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        HEAD,
        OBSERVED,
        prepared,
        forgeCwd,
        "42",
      ),
    ).resolves.toMatchObject({ publication: { outcome: "pushed", head: HEAD } });
    expect(calls.push).toHaveLength(1);
  });

  it.each([
    ["fork-main" as const, "main", "fork_integration"],
    ["fork-integration" as const, "fork_integration", "main"],
    ["upstream" as const, "trunk", "main"],
  ])(
    "refuses a new %s request touching .github/ until target branch %s matches",
    async (target, expectedBranch, wrongBranch) => {
      const scope = new ScopeRegistry().lookup("partition");
      if (!scope) throw new Error("Missing partition");
      const exec = forge("direct");
      const prepared = await preparePublication(exec, scope, landing(target), forgeCwd);
      if (!prepared.ok) throw new Error("Expected ready");
      const { git, calls } = runner({ paths: [".github/workflows/cascade.yml"] });

      await expect(
        observePublication(exec, git, gitTarget(), prepared, BASE, forgeCwd),
      ).resolves.toEqual({
        ...prepared.publication,
        observedHead: null,
        repository: prepared.repository,
        githubConfirmation: { kind: "branch", value: expectedBranch },
        guardedPath: ".github/workflows/cascade.yml",
      });
      expect(calls.ranges.at(-1)).toEqual({ from: BASE, to: HEAD });

      for (const wrong of [undefined, "", wrongBranch, expectedBranch.toUpperCase(), "8"]) {
        await expect(
          publishChanges(
            exec,
            git,
            gitTarget(),
            "thread-1",
            undefined,
            BASE,
            HEAD,
            null,
            prepared,
            forgeCwd,
            wrong,
          ),
          `value=${String(wrong)}`,
        ).resolves.toMatchObject({
          publication: {
            outcome: "refused",
            reason: `This push changes .github/. New requests have no number yet; type target branch ${expectedBranch} to confirm.`,
          },
        });
      }
      expect(calls.push).toEqual([]);

      await expect(
        publishChanges(
          exec,
          git,
          gitTarget(),
          "thread-1",
          undefined,
          BASE,
          HEAD,
          null,
          prepared,
          forgeCwd,
          expectedBranch,
        ),
      ).resolves.toMatchObject({ publication: { outcome: "published", head: HEAD } });
      expect(calls.push).toHaveLength(1);
    },
  );

  it("asks for nothing when the pushed range has no .github/ change", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("direct");
    const prepared = await preparePublication(exec, scope, landing("fork-main"), forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const { git, calls } = runner({
      paths: ["src/index.ts", ".github-notes/readme.md", "docs/.github/guide.md"],
    });

    const observed = await observePublication(exec, git, gitTarget(), prepared, BASE, forgeCwd);
    expect(observed).toEqual({
      ...prepared.publication,
      observedHead: null,
      repository: prepared.repository,
    });
    expect(observed).not.toHaveProperty("githubConfirmation");

    await expect(
      publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        HEAD,
        null,
        prepared,
        forgeCwd,
      ),
    ).resolves.toMatchObject({ publication: { outcome: "published", head: HEAD } });
    expect(calls.push).toHaveLength(1);
  });

  it("reports not read and refuses to push when the pushed range cannot be read", async () => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("direct");
    const prepared = await preparePublication(exec, scope, landing("fork-main"), forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const { git, calls } = runner({ changedPathsError: "fatal: bad object" });

    await expect(
      observePublication(exec, git, gitTarget(), prepared, BASE, forgeCwd),
    ).resolves.toMatchObject({
      state: "not read",
      reason: expect.stringContaining("pushed range was not read"),
    });
    await expect(
      publishChanges(
        exec,
        git,
        gitTarget(),
        "thread-1",
        undefined,
        BASE,
        HEAD,
        null,
        prepared,
        forgeCwd,
        "main",
      ),
    ).resolves.toMatchObject({ publication: { outcome: "failed" } });
    expect(calls.push).toEqual([]);
  });

  it("gates a real-git rename moving a file out of .github/", async () => {
    const { git, target, baseHead, run, commit } = await realBranch(
      "spi/rename-out",
      ".github/workflows/ci.yml",
    );
    await run("mv", ".github/workflows/ci.yml", "ci.yml");
    const renamedHead = await commit("Move workflow out");

    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("direct");
    const thread = landing("fork-main", "spi/rename-out");
    const prepared = await preparePublication(exec, scope, thread, forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");

    await expect(
      observePublication(exec, git, target, prepared, baseHead, forgeCwd),
    ).resolves.toMatchObject({
      state: "ready",
      observedHead: null,
      githubConfirmation: { kind: "branch", value: "main" },
    });

    await expect(
      publishChanges(
        exec,
        git,
        target,
        "thread-rename",
        thread.title,
        baseHead,
        renamedHead,
        null,
        prepared,
        forgeCwd,
      ),
    ).resolves.toMatchObject({
      publication: {
        outcome: "refused",
        reason: expect.stringContaining(".github/"),
      },
    });
    expect(await git.remoteHead(target, "origin", "spi/rename-out")).toEqual({
      ok: true,
      data: null,
    });

    await expect(
      publishChanges(
        exec,
        git,
        target,
        "thread-rename",
        thread.title,
        baseHead,
        renamedHead,
        null,
        prepared,
        forgeCwd,
        "main",
      ),
    ).resolves.toMatchObject({
      publication: { outcome: "published", head: renamedHead },
    });
    expect(await git.remoteHead(target, "origin", "spi/rename-out")).toEqual({
      ok: true,
      data: renamedHead,
    });

    await expect(
      publishChanges(
        exec,
        git,
        target,
        "thread-rename",
        thread.title,
        baseHead,
        renamedHead,
        renamedHead,
        { ...prepared, previousHead: renamedHead },
        forgeCwd,
      ),
    ).resolves.toMatchObject({
      publication: { outcome: "pushed", head: renamedHead, request: { requestNumber: 42 } },
    });
    expect((await readFile(record, "utf8")).match(/"pr","create"/gu)).toHaveLength(1);
  }, 60_000);

  it("gates a real-git push adding .github/actions as a gitlink", async () => {
    const { git, target, baseHead, run, write, commit } = await realBranch(
      "spi/gitlink-add",
      "README.md",
    );
    await write(".github/actions/.keep", "");
    await run("update-index", "--add", "--cacheinfo", `160000,${baseHead},.github/actions`);
    const gitlinkHead = await commit("Add actions gitlink");

    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("direct");
    const thread = landing("fork-main", "spi/gitlink-add");
    const prepared = await preparePublication(exec, scope, thread, forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");

    await expect(
      observePublication(exec, git, target, prepared, baseHead, forgeCwd),
    ).resolves.toMatchObject({
      state: "ready",
      observedHead: null,
      githubConfirmation: { kind: "branch", value: "main" },
    });

    await expect(
      publishChanges(
        exec,
        git,
        target,
        "thread-gitlink",
        thread.title,
        baseHead,
        gitlinkHead,
        null,
        prepared,
        forgeCwd,
      ),
    ).resolves.toMatchObject({
      publication: {
        outcome: "refused",
        reason: expect.stringContaining(".github/"),
      },
    });
    expect(await git.remoteHead(target, "origin", "spi/gitlink-add")).toEqual({
      ok: true,
      data: null,
    });

    await expect(
      publishChanges(
        exec,
        git,
        target,
        "thread-gitlink",
        thread.title,
        baseHead,
        gitlinkHead,
        null,
        prepared,
        forgeCwd,
        "main",
      ),
    ).resolves.toMatchObject({
      publication: { outcome: "published", head: gitlinkHead },
    });
    expect(await git.remoteHead(target, "origin", "spi/gitlink-add")).toEqual({
      ok: true,
      data: gitlinkHead,
    });
  }, 60_000);
});

describe("Push with uncommitted work", () => {
  const operator = { name: "Operator", email: "operator@example.com" };
  const publish = async (
    options: Parameters<typeof runner>[0],
    confirmation?: string,
    identity: () => Promise<typeof operator | undefined> = async () => operator,
  ) => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const exec = forge("direct");
    const prepared = await preparePublication(exec, scope, landing("fork-main"), forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    const { git, calls } = runner(options);
    const observed = await observePublication(exec, git, gitTarget(), prepared, BASE, forgeCwd);
    const result = await publishChanges(
      exec,
      git,
      gitTarget(),
      "thread-1",
      "fix: retry the port",
      BASE,
      HEAD,
      null,
      prepared,
      forgeCwd,
      confirmation,
      { message: "fix: retry the port", identity },
    );
    return { observed, result, calls };
  };

  it("commits it under the request's title and pushes the new commit", async () => {
    const { result, calls } = await publish({ status: " M src/app.ts\0" });
    expect(calls.commits).toEqual(["fix: retry the port"]);
    expect(calls.push).toEqual([expect.objectContaining({ source: COMMITTED })]);
    expect(result).toMatchObject({
      publication: { outcome: "published", head: COMMITTED },
      pushedHead: COMMITTED,
      opened: true,
    });
  });

  it("asks before it commits a .github/ change, including a renamed one", async () => {
    const status = "R  src/build.yml\0.github/workflows/build.yml\0";
    const { observed, result, calls } = await publish({ status });
    expect(observed).toMatchObject({
      githubConfirmation: { kind: "branch", value: "main" },
      guardedPath: ".github/workflows/build.yml",
    });
    expect(result.publication).toMatchObject({ outcome: "refused" });
    expect(calls.commits).toEqual([]);
    expect(calls.push).toEqual([]);
    expect((await publish({ status }, "main")).calls.push).toHaveLength(1);
  });

  it("pushes nothing when the commit turns out to hold a .github/ change", async () => {
    const { result, calls } = await publish({
      status: " M src/app.ts\0",
      committedPaths: [".github/CODEOWNERS"],
    });
    expect(result.publication).toMatchObject({ outcome: "refused" });
    expect(calls.push).toEqual([]);
  });

  it("commits nothing without the operator's identity or when the remote moved", async () => {
    const unnamed = await publish({ status: " M src/app.ts\0" }, undefined, async () => undefined);
    expect(unnamed.result.publication).toMatchObject({ outcome: "refused" });
    const moved = await publish({ status: " M src/app.ts\0", remote: OBSERVED });
    expect(moved.result.publication).toMatchObject({ outcome: "refused", code: "moved" });
    for (const { calls } of [unnamed, moved]) {
      expect(calls.commits).toEqual([]);
      expect(calls.push).toEqual([]);
    }
  });
});

describe("The sign-in a send carries", () => {
  const publish = async (
    target: "fork-main" | "upstream",
    options: Parameters<typeof runner>[0] = {},
    exec = forge("direct"),
  ) => {
    const scope = new ScopeRegistry().lookup("partition");
    if (!scope) throw new Error("Missing partition");
    const thread = {
      ...landing(target),
      ...(options.remote ? { pushedHead: options.remote } : {}),
    };
    const prepared = await preparePublication(exec, scope, thread, forgeCwd);
    if (!prepared.ok) throw new Error("Expected ready");
    writeFileSync(record, "");
    const { git, calls } = runner(options);
    const result = await publishChanges(
      exec,
      git,
      gitTarget(),
      "thread-1",
      "Retry the port",
      BASE,
      HEAD,
      options.remote ?? null,
      prepared,
      forgeCwd,
      undefined,
      {
        message: "Retry the port",
        identity: async () => ({ name: "O", email: "o@example.com" }),
      },
    );
    const steps = (await readFile(record, "utf8")).trim().split("\n");
    return {
      exec,
      calls,
      result,
      steps: steps.map((step) => step.replace(/^(gh|glab) \["(\w+)","(\w+)".*/u, "$1 $2 $3")),
    };
  };

  it.each([
    ["fork-main", "github.com", ["gh pr list", "gh pr create"]],
    ["upstream", GITLAB_HOST, ["glab mr list", "glab mr create"]],
  ] as const)(
    "is read once before the commit and the push to %s",
    async (target, host, request) => {
      const { exec, calls, result, steps } = await publish(target, { status: " M src/app.ts\0" });
      expect(result.publication).toMatchObject({ outcome: "published" });
      // The list uses glab's stored sign-in and is left to finish, so the create finds it renewed.
      expect(steps).toEqual([request[0], `sign-in ${host}`, "git commit", "git push", ...request]);
      const [signIn] = exec.signIns;
      expect(signIn).toBeDefined();
      expect(calls.credentials).toEqual([signIn]);
      expect(calls.credentials[0]).toBe(signIn);
      expect(exec.carried).toHaveLength(1);
      expect(exec.carried[0]?.[1]).toBe(target === "fork-main" ? signIn : undefined);
    },
  );

  it.each([
    ["fork-main", "GitHub", " M src/app.ts\0"],
    ["upstream", "GitLab", ""],
  ] as const)(
    "not read, commits and pushes nothing to %s and says so",
    async (target, name, status) => {
      const exec = forge("direct");
      exec.unread = "exit 1";
      const { result, calls, steps } = await publish(target, { status }, exec);
      expect(result).toEqual({
        publication: {
          outcome: "refused",
          reason: `The ${name} sign-in was not read. exit 1. Nothing was pushed.`,
        },
      });
      expect(calls).toMatchObject({ commits: [], push: [] });
      expect(steps).toHaveLength(2);
    },
  );

  it("not read, leaves the operator's tree, index and branches as they were", async () => {
    const real = await realBranch("spi/unread", "README.md");
    // Confined Git refuses on Windows, which would hide a file staged too early.
    const done = { ok: true, data: "", afterExit: "not-known" } as const;
    vi.spyOn(real.git, "add").mockImplementation(async (_target, paths) => {
      await real.run("add", "--", ...paths);
      return done;
    });
    vi.spyOn(real.git, "commit").mockImplementation(async (_target, message) => {
      await real.commit(message);
      return done;
    });
    await real.write("staged.ts", "one\n");
    await real.run("add", "--", "staged.ts");
    await real.write("staged.ts", "two\n");
    await real.write("new.ts", "three\n");
    const state = async () => [
      await real.run("status", "--porcelain=v2", "--branch", "--untracked-files=all"),
      await real.run("ls-files", "--stage"),
      await real.run("for-each-ref"),
      await readFile(join(real.target.worktree.cwd, "staged.ts"), "utf8"),
      await readFile(join(real.target.worktree.cwd, "new.ts"), "utf8"),
    ];
    const before = await state();
    const exec = forge("direct");
    const press = async () => {
      const scope = new ScopeRegistry().lookup("partition");
      if (!scope) throw new Error("Missing partition");
      const thread = landing("fork-main", "spi/unread");
      const prepared = await preparePublication(exec, scope, thread, forgeCwd);
      if (!prepared.ok) throw new Error("Expected ready");
      const { publication } = await publishChanges(
        exec,
        real.git,
        real.target,
        "thread-1",
        undefined,
        real.baseHead,
        await real.run("rev-parse", "HEAD"),
        null,
        prepared,
        forgeCwd,
        undefined,
        { message: "Mine", identity: async () => ({ name: "O", email: "o@example.com" }) },
      );
      return publication;
    };
    exec.unread = "exit 1";
    expect(await press()).toEqual({
      outcome: "refused",
      reason: "The GitHub sign-in was not read. exit 1. Nothing was pushed.",
    });
    expect(await state()).toEqual(before);
    exec.unread = undefined;
    const published = await press();
    expect(published).toEqual({
      outcome: "published",
      head: await real.run("rev-parse", "HEAD"),
      request: expect.objectContaining({ requestNumber: 42 }),
    });
    expect(await state()).not.toEqual(before);
  });

  it.each(["fork-main", "upstream"] as const)(
    "not read, says nothing of a push when only the request to %s is missing",
    async (target) => {
      const exec = forge("direct");
      exec.unread = "Command timed out after 30000ms.";
      const { result, calls } = await publish(target, { remote: HEAD }, exec);
      expect(result).toEqual({
        publication: {
          outcome: "failed",
          reason: `The ${target === "upstream" ? "GitLab" : "GitHub"} sign-in was not read. Command timed out after 30000ms.`,
          pushed: true,
        },
      });
      expect(calls.push).toEqual([]);
      const ahead = await publish(target, { remote: OBSERVED }, exec);
      expect(ahead.result.publication).toMatchObject({
        reason: expect.stringMatching(/Nothing was pushed\.$/u),
      });
    },
  );

  it("is not left in doubt by a push that never started, only by one that did", async () => {
    const failed = { ok: false, error: "spawn git EMFILE", code: null } as const;
    const never = await publish("fork-main", { pushResult: { ...failed, notStarted: true } });
    expect(never.result).toEqual({
      publication: { outcome: "failed", reason: "spawn git EMFILE" },
    });
    const cut = await publish("fork-main", { pushResult: failed });
    expect(cut.result.publication).toMatchObject({ outcome: "not known" });
    const held = await publish("fork-main", { pushResult: { ...failed, code: 0 } });
    expect(held.result.publication).toMatchObject({ outcome: "not known" });
    for (const { steps } of [never, cut, held])
      expect(steps.filter((step) => step === "git push")).toHaveLength(1);
  });
});
