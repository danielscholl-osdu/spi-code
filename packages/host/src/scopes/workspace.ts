// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type ExecResult, execRedactor } from "@spi-code/core";
import type { LandingRequest, ThreadLanding } from "@spi-code/threads";
import type { CloneRemotes, PrivilegedGit, RecordedWorktree, WorktreeTarget } from "./git.js";
import type { RepositoryScope, Scope, ScopeRemote } from "./registry.js";

type RemoteName = "origin" | "upstream";
type GitStep =
  | { readonly operation: "clone" }
  | {
      readonly operation: "fetch";
      readonly remote: RemoteName;
    };

export type AskingWorkspace =
  | { readonly kind: "program" }
  | {
      readonly kind: "clone";
      readonly cwd: string;
      readonly gitDirectory: string;
      readonly readOnly: true;
      readonly fetchError?: FetchError;
    };

type FetchError = {
  readonly operation: "fetch";
  readonly remote: RemoteName;
  readonly error: string;
};
type WorkspaceFailure = GitStep & { readonly ok: false; readonly error: string };

export type WorkspaceResult =
  | { readonly ok: true; readonly workspace: AskingWorkspace }
  | WorkspaceFailure;
export type ThreadWorktree = {
  readonly kind: "worktree";
  readonly cwd: string;
  readonly gitDirectory: string;
  readonly readOnly: false;
  readonly clonePath: string;
  readonly worktreeId: string;
};
export type ThreadWorkspaceResult =
  | { readonly ok: true; readonly workspace: AskingWorkspace | ThreadWorktree }
  | WorkspaceFailure;
export type LandingResult =
  | {
      readonly ok: true;
      readonly landsIn: ThreadLanding;
      /** Takes back what this landing made, for a caller that could not record it. */
      readonly undo?: () => Promise<void>;
    }
  | { readonly ok: false; readonly error: string };

interface PrepareOptions {
  readonly signal?: AbortSignal;
  /** When the repository is being cloned or fetched for a thread, from start to end. */
  readonly onPrepare?: (event: {
    readonly phase: "started" | "finished";
    readonly operation: "clone" | "fetch";
    /** Why no copy came of it. */
    readonly error?: string;
  }) => void;
}

/**
 * Runs Git that changes the clone. A stop ends the wait for it, never the Git: killing it can leave
 * a lock that fails every later start, so the repository stays taken until it ends by itself.
 */
type ChangeClone = <T>(change: () => Promise<T>) => Promise<T>;

interface BranchStart {
  readonly clone: string;
  readonly commit: string;
  readonly recorded: readonly RecordedWorktree[];
  readonly signal: AbortSignal | undefined;
}

interface LandOptions extends PrepareOptions {
  /** Words the branch is named from; the thread's id names it when they give no free name. */
  readonly name?: string | undefined;
  /** The thread's branch this start takes the place of. That one stays on disk, and nothing here removes it. */
  readonly replaces?: ReplacedBranch;
}

interface ReplacedBranch {
  readonly landing: Exclude<ThreadLanding, { target: "asking" } | { target: "request" }>;
  /** What else keeps the thread on the branch: a push, or a command at work in it. */
  readonly held: () => Promise<string | undefined>;
  /** Moves the thread to the new branch, right after the last read of `held`; it may refuse. */
  readonly record: (landsIn: ThreadLanding) => void;
}

/** A branch name's words: lower case, at most 40 characters, cut between words. */
export function branchSlug(name: string | undefined): string | undefined {
  const words = (name ?? "").toLowerCase().match(/[a-z0-9]+/gu) ?? [];
  let slug = "";
  for (const word of words) {
    const next = slug ? `${slug}-${word}` : word;
    if (next.length > 40) break;
    slug = next;
  }
  return slug || undefined;
}

function check<T>(result: ExecResult<T>): T {
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

function throwIfStopped(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("Command aborted.");
}

/** The work's result, unless the operator stops first; the work itself goes on. */
async function untilStopped<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  let stop = () => {};
  const stopped = new Promise<never>((_, reject) => {
    // One step late, so that work ending in the stop's own step still gives its result.
    stop = () => queueMicrotask(() => reject(new Error("Command aborted.")));
  });
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

function noSuchRef(result: ExecResult<string>): boolean {
  return !result.ok && result.error.includes("Needed a single revision");
}

const redactError = execRedactor({});

function failure(error: unknown): string {
  return redactError(error instanceof Error ? error.message : String(error));
}

async function step<T extends GitStep>(
  job: T,
  action: () => Promise<void>,
): Promise<(T & { ok: false; error: string }) | undefined> {
  try {
    await action();
  } catch (error) {
    return { ...job, ok: false, error: failure(error) };
  }
}

async function exists(directory: string): Promise<boolean> {
  try {
    await lstat(directory);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function createClone(
  git: PrivilegedGit,
  directory: string,
  remotes: CloneRemotes,
): Promise<void> {
  const parent = dirname(directory);
  await mkdir(parent, { recursive: true });
  if (relative(parent, await realpath(parent))) {
    throw new Error("Managed repository directory is not at its recorded path.");
  }
  const staging = await mkdtemp(join(parent, ".clone-"));
  try {
    check(await git.clone(staging, remotes));
    await rename(staging, directory);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

interface StoredWorktree {
  readonly repository: string;
  readonly clonePath: string;
  readonly path: string;
  readonly worktreeId: string;
  readonly branch: string;
  readonly baseRef: string;
}

const worktreeTarget = ({ clonePath, worktreeId, path }: StoredWorktree): WorktreeTarget => ({
  clone: clonePath,
  worktree: { id: worktreeId, cwd: path },
});

const askingRef = "refs/spi/asking";
const upstreamRef = "refs/spi/upstream";
/** The remote a push through the operator's own GitLab fork adds to the clone. */
const OPERATOR_REMOTE = "operator";

/** Keeps one shared, read-only checkout per repository. Writes are for host preparation only. */
export class ScopeWorkspaces {
  /** When each repository is free again. */
  private readonly turns = new Map<string, Promise<void>>();

  constructor(
    private readonly git: PrivilegedGit,
    private readonly remoteUrl: (remote: ScopeRemote) => string = (remote) => remote.url,
  ) {}

  async prepareAsking(scope: Scope, options: PrepareOptions = {}): Promise<WorkspaceResult> {
    if (scope.kind === "program") return { ok: true, workspace: { kind: "program" } };

    try {
      return await this.inTurn(scope, options.signal, (change) =>
        this.prepareRepository(scope, options, change),
      );
    } catch (error) {
      return { ok: false, operation: "clone", error: failure(error) };
    }
  }

  async prepareThread(
    db: DatabaseSync,
    scope: Scope,
    threadId: string,
    landsIn: ThreadLanding | undefined,
    options: PrepareOptions = {},
  ): Promise<ThreadWorkspaceResult> {
    if (!landsIn || landsIn.target === "asking") return this.prepareAsking(scope, options);
    const stored = this.storedWorktree(db, threadId);
    if (!stored || stored.path !== landsIn.worktree || stored.branch !== landsIn.branch)
      return {
        ok: false,
        operation: "fetch",
        remote: "origin",
        error: "The thread's recorded worktree is unavailable.",
      };
    if (scope.kind === "program" || stored.repository !== scope.origin.repo.toLowerCase())
      return {
        ok: false,
        operation: "fetch",
        remote: "origin",
        error: "The thread's worktree does not belong to its scope.",
      };
    const clone = await this.clonePath(scope);
    if (!(await exists(stored.path)) || !(await exists(clone)))
      return {
        ok: false,
        operation: "fetch",
        remote: "origin",
        error: "The thread's recorded worktree was removed.",
      };
    return {
      ok: true,
      workspace: {
        kind: "worktree",
        cwd: stored.path,
        gitDirectory: join(clone, ".git"),
        clonePath: clone,
        worktreeId: stored.worktreeId,
        readOnly: false,
      },
    };
  }

  async land(
    db: DatabaseSync,
    scope: Scope,
    threadId: string,
    request: LandingRequest,
    options: LandOptions = {},
  ): Promise<LandingResult> {
    this.storage(db);
    const existing = this.storedWorktree(db, threadId);
    if (request.target === "asking") {
      return existing
        ? { ok: false, error: "Remove the thread's worktree before returning it to Asking." }
        : { ok: true, landsIn: { target: "asking" } };
    }
    if (scope.kind === "program") return { ok: false, error: "Program threads change no code." };
    try {
      return await this.inTurn(scope, options.signal, (change) =>
        this.landInTurn(db, scope, threadId, request, options, change),
      );
    } catch (error) {
      return { ok: false, error: failure(error) };
    }
  }

  private async landInTurn(
    db: DatabaseSync,
    scope: RepositoryScope,
    threadId: string,
    request: Exclude<LandingRequest, { readonly target: "asking" }>,
    options: LandOptions,
    change: ChangeClone,
  ): Promise<LandingResult> {
    this.storage(db);
    const existing = this.storedWorktree(db, threadId);
    const prepared = await this.prepareRepository(scope, options, change);
    if (!prepared.ok) return { ok: false, error: prepared.error };
    const workspace = prepared.workspace;
    if (workspace.kind !== "clone")
      return { ok: false, error: "The scope has no writable repository." };
    if (workspace.fetchError)
      return { ok: false, error: `${workspace.fetchError.remote}: ${workspace.fetchError.error}` };
    const repository = scope.origin.repo.toLowerCase();
    const { replaces } = options;
    if (existing && !replaces)
      return { ok: false, error: `Thread ${threadId} already holds ${existing.branch}.` };
    if (
      replaces &&
      (request.target === "request" ||
        existing?.path !== replaces.landing.worktree ||
        existing.branch !== replaces.landing.branch)
    )
      return { ok: false, error: "The thread's recorded worktree is unavailable." };
    let baseRef: string;
    let sourceRepository: string | undefined;
    let sourceBranch: string | undefined;
    if (request.target === "fork-main") {
      if (scope.kind === "service" || scope.kind === "template" || scope.kind === "environment") {
        baseRef = "refs/remotes/origin/main";
      } else {
        return { ok: false, error: "That scope cannot land in Fork main." };
      }
    } else if (request.target === "fork-integration") {
      if (scope.kind !== "service")
        return { ok: false, error: "Only a service can land in fork_integration." };
      baseRef = "refs/remotes/origin/fork_integration";
    } else if (request.target === "upstream") {
      if (scope.kind !== "service" || !scope.upstream)
        return { ok: false, error: "Only a service can land upstream." };
      baseRef = upstreamRef;
    } else if (request.target === "request") {
      const origin = scope.origin.repo.toLowerCase();
      const upstream = scope.upstream?.repo.toLowerCase();
      const requestRepository = request.repository.toLowerCase();
      if (requestRepository !== origin && requestRepository !== upstream)
        return { ok: false, error: "The request branch is not in this scope's repository." };
      const remote =
        request.forge === "github" && requestRepository === origin
          ? "origin"
          : request.forge === "gitlab" && requestRepository === upstream
            ? "upstream"
            : undefined;
      if (!remote)
        return { ok: false, error: "The request identity does not match this scope's forge." };
      baseRef = `refs/spi/requests/${request.forge}/${request.requestNumber}`;
      const requestRef =
        request.forge === "github"
          ? `refs/pull/${request.requestNumber}/head`
          : `refs/merge-requests/${request.requestNumber}/head`;
      const fetched = await change(() =>
        this.git.fetch(
          { clone: workspace.cwd },
          {
            remote,
            tags: false,
            ref: { source: requestRef, destination: baseRef },
          },
        ),
      );
      if (!fetched.ok) return { ok: false, error: fetched.error };
      sourceRepository = request.repository;
      sourceBranch = request.branch;
    } else {
      return { ok: false, error: "That Lands in choice is unavailable." };
    }
    const clone = workspace.cwd;
    const base = await this.git.resolveRef({ clone }, baseRef, options);
    if (noSuchRef(base)) return { ok: false, error: `The repository has no ${baseRef}.` };
    const commit = check(base).trim();
    if (request.target === "request" && commit !== request.head)
      return { ok: false, error: "The fetched request head does not match the observed head." };
    const old = replaces && existing;
    const kept = old && (await this.whyKept(old, replaces));
    if (kept) return { ok: false, error: kept };
    return change(async () => {
      const recorded = check(await this.git.worktrees(clone));
      const target = await this.freeWorktree(db, clone, threadId, recorded);
      const start = { clone, commit, recorded, signal: options.signal };
      const { branch, made } =
        request.target === "request"
          ? await this.requestBranch(db, repository, request.branch, start)
          : await this.newBranch(db, repository, threadId, options.name, request.target, start);
      let added = false;
      const undo = () => this.undoStart(db, target, { branch, commit, made, added });
      let landsIn: ThreadLanding;
      try {
        throwIfStopped(options.signal);
        check(await this.git.addBranchWorktree(clone, target.worktree.id, branch));
        added = true;
        const head = check(await this.git.head(target, options)).trim();
        // The last stop that counts: once the row is written, the landing is returned.
        throwIfStopped(options.signal);
        const row = {
          path: target.worktree.cwd,
          worktreeId: target.worktree.id,
          branch,
          baseRef,
          head,
          target: request.target,
        };
        const landed = { branch, baseRef, worktree: target.worktree.cwd, head };
        landsIn =
          request.target === "request"
            ? {
                ...landed,
                target: request.target,
                forge: request.forge,
                repository: request.repository,
                requestNumber: request.requestNumber,
                sourceBranch: request.branch,
              }
            : { ...landed, target: request.target };
        if (old) {
          const why = await replaces.held();
          if (why) throw new Error(why);
          this.moveRow(db, threadId, old.branch, row);
          try {
            replaces.record(landsIn);
          } catch (error) {
            const { head, target } = replaces.landing;
            this.moveRow(db, threadId, branch, { ...old, head, target });
            throw error;
          }
        } else
          db.prepare(
            `INSERT INTO thread_workspaces
             (thread_id, repository, clone_path, path, worktree_id, branch, base_ref, head_sha, target, source_repository, source_branch, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            threadId,
            repository,
            clone,
            row.path,
            row.worktreeId,
            row.branch,
            row.baseRef,
            row.head,
            row.target,
            sourceRepository ?? null,
            sourceBranch ?? null,
            Date.now(),
          );
      } catch (error) {
        const why = this.databaseError(db, repository, branch, error);
        if (old) {
          const unused = added ? ` ${branch} was left unused at ${target.worktree.cwd}.` : "";
          return { ok: false, error: `${why}${unused}` };
        }
        await undo();
        return { ok: false, error: why };
      }
      return {
        ok: true,
        landsIn,
        ...(old
          ? {}
          : {
              undo: async () => {
                db.prepare("DELETE FROM thread_workspaces WHERE thread_id = ?").run(threadId);
                await this.inTurn(scope, undefined, undo);
              },
            }),
      };
    });
  }

  /** Points the thread's row from the branch it holds to another of its own. */
  private moveRow(
    db: DatabaseSync,
    threadId: string,
    from: string,
    to: {
      readonly path: string;
      readonly worktreeId: string;
      readonly branch: string;
      readonly baseRef: string;
      readonly head: string;
      readonly target: string;
    },
  ): void {
    const { changes } = db
      .prepare(
        `UPDATE thread_workspaces
         SET path = ?, worktree_id = ?, branch = ?, base_ref = ?, head_sha = ?, target = ?
         WHERE thread_id = ? AND branch = ? AND deleted_at IS NULL`,
      )
      .run(to.path, to.worktreeId, to.branch, to.baseRef, to.head, to.target, threadId, from);
    if (Number(changes) !== 1) throw new Error("The thread's recorded worktree is unavailable.");
  }

  /** Why a branch may not be replaced: any file or commit of its own, a push, or a read that failed. */
  private async whyKept(
    old: StoredWorktree,
    { landing, held }: ReplacedBranch,
  ): Promise<string | undefined> {
    const target = worktreeTarget(old);
    const status = await this.git.statusAll(target);
    if (!status.ok) return `The worktree was not read. ${failure(status.error)}`;
    const [entry] = status.data.split("\0");
    if (entry)
      return `${old.branch} holds ${entry.startsWith("!!") ? "a file Git ignores" : "a change"}: ${entry.slice(3)}.`;
    for (const read of [
      await this.git.head(target),
      await this.git.resolveRef({ clone: old.clonePath }, `refs/heads/${old.branch}`),
    ]) {
      if (!read.ok) return `The branch was not read. ${failure(read.error)}`;
      if (read.data.trim() !== landing.head) return `${old.branch} holds a commit of its own.`;
    }
    return held();
  }

  /** A worktree nothing holds: no row, no folder and no entry in Git. */
  private async freeWorktree(
    db: DatabaseSync,
    clone: string,
    threadId: string,
    recorded: readonly RecordedWorktree[],
  ): Promise<WorktreeTarget> {
    const root = join(await this.git.dataRoot(), "worktrees");
    const own = `thread-${threadId}`;
    for (const id of [own, `${own}-${randomUUID().slice(0, 8)}`]) {
      const cwd = join(root, id);
      const held =
        this.namesPath(db, cwd) ||
        recorded.some(({ path }) => !relative(path, cwd)) ||
        (await exists(cwd)) ||
        (await exists(join(clone, ".git", "worktrees", id)));
      if (!held) return { clone, worktree: { id, cwd } };
    }
    throw new Error("No folder is free for the thread's worktree.");
  }

  private namesPath(db: DatabaseSync, path: string): boolean {
    return !!db.prepare("SELECT 1 FROM thread_workspaces WHERE path = ?").get(path);
  }

  /**
   * Creates the branch under the first name no thread, worktree or ref holds: here, on origin, or
   * for upstream on either remote its push may go to.
   */
  private async newBranch(
    db: DatabaseSync,
    repository: string,
    threadId: string,
    name: string | undefined,
    target: Exclude<LandingRequest["target"], "asking" | "request">,
    { clone, commit, recorded, signal }: BranchStart,
  ): Promise<{ branch: string; made: true }> {
    const slug = branchSlug(name);
    const own = `spi/${threadId}`;
    const named = slug ? [`spi/${slug}`, `spi/${slug}-${threadId.slice(0, 6)}`] : [];
    const remotes = target === "upstream" ? ["origin", "upstream"] : ["origin"];
    // Only a push adds the operator's own GitLab fork, and nothing here fetches it.
    const operator =
      target === "upstream" && (await this.git.remoteUrl({ clone }, OPERATOR_REMOTE)).ok;
    const free = async (branch: string) => {
      for (const remote of remotes)
        if (!noSuchRef(await this.git.resolveRef({ clone }, `refs/remotes/${remote}/${branch}`)))
          return false;
      return (
        !operator || check(await this.git.remoteHead({ clone }, OPERATOR_REMOTE, branch)) === null
      );
    };
    let error = "No branch name is free.";
    for (const branch of [...named, own, `${own}-${randomUUID().slice(0, 8)}`]) {
      throwIfStopped(signal);
      const held = db
        .prepare("SELECT 1 FROM thread_workspaces WHERE repository = ? AND branch = ?")
        .get(repository, branch);
      if (held || recorded.some((worktree) => worktree.branch === branch)) continue;
      if (!(await free(branch))) continue;
      throwIfStopped(signal);
      const created = await this.git.createBranch(clone, branch, commit);
      if (created.ok) return { branch, made: true };
      error = created.error;
    }
    throw new Error(error);
  }

  /** The request's own branch, made here unless the clone already has it at the request's head. */
  private async requestBranch(
    db: DatabaseSync,
    repository: string,
    branch: string,
    { clone, commit, recorded, signal }: BranchStart,
  ): Promise<{ branch: string; made: boolean }> {
    const holder = this.branchHolder(db, repository, branch);
    if (holder) throw new Error(holder);
    const worktree = recorded.find((entry) => entry.branch === branch);
    if (worktree) throw new Error(`Branch ${branch} is already checked out in ${worktree.path}.`);
    throwIfStopped(signal);
    const existing = await this.git.resolveRef({ clone }, `refs/heads/${branch}`);
    if (noSuchRef(existing)) {
      throwIfStopped(signal);
      check(await this.git.createBranch(clone, branch, commit));
    } else if (check(existing).trim() !== commit)
      throw new Error(`Branch ${branch} no longer points at the observed request head.`);
    return { branch, made: !existing.ok };
  }

  /**
   * Removes what one start made, while Git still has it as that start left it. The rest stays, and
   * the next start goes round it.
   */
  private async undoStart(
    db: DatabaseSync,
    target: WorktreeTarget,
    start: {
      readonly branch: string;
      readonly commit: string;
      readonly made: boolean;
      readonly added: boolean;
    },
  ): Promise<void> {
    const { clone, worktree } = target;
    try {
      const own = check(await this.git.worktrees(clone)).some(
        ({ path, branch, head }) =>
          !relative(path, worktree.cwd) && branch === start.branch && head === start.commit,
      );
      if (start.added && own) {
        if (this.namesPath(db, worktree.cwd)) throw new Error("A thread names the worktree.");
        check(await this.git.rollbackWorktree(target, false));
      }
      const recorded = check(await this.git.worktrees(clone));
      if (start.made && !recorded.some(({ branch }) => branch === start.branch))
        check(await this.git.deleteBranch(clone, start.branch, start.commit));
    } catch {
      console.error("What a stopped start made was kept.");
    }
  }

  keepWorktree(
    db: DatabaseSync,
    threadId: string,
  ): { readonly worktree: "kept"; readonly reason: string } | undefined {
    const stored = this.storedWorktree(db, threadId);
    if (!stored) return undefined;
    const reason = "The thread was deleted; its worktree and branch were kept.";
    db.prepare("UPDATE thread_workspaces SET deleted_at = ?, reason = ? WHERE thread_id = ?").run(
      Date.now(),
      reason,
      threadId,
    );
    return { worktree: "kept", reason };
  }

  /** The clone the thread's worktree belongs to. */
  cloneOf(db: DatabaseSync, threadId: string): string | undefined {
    return this.storedWorktree(db, threadId)?.clonePath;
  }

  /** Removes the thread's worktree and its local branch; nothing on a forge changes. */
  async rollbackLanding(db: DatabaseSync, threadId: string): Promise<{ branch: string }> {
    const stored = this.storedWorktree(db, threadId);
    if (!stored) throw new Error("The allocated thread worktree is unavailable for rollback.");
    const head = await this.git.resolveRef(
      { clone: stored.clonePath },
      `refs/heads/${stored.branch}`,
    );
    const removed = await this.git.rollbackWorktree({
      clone: stored.clonePath,
      worktree: { id: stored.worktreeId, cwd: stored.path },
    });
    if (!removed.ok) throw new Error(removed.error);
    db.prepare("DELETE FROM thread_workspaces WHERE thread_id = ?").run(threadId);
    const dropped = head.ok
      ? await this.git.deleteBranch(stored.clonePath, stored.branch, head.data.trim())
      : head;
    if (!dropped.ok) console.error("The discarded worktree's local branch was kept.");
    return { branch: stored.branch };
  }

  private async prepareRepository(
    scope: RepositoryScope,
    options: PrepareOptions,
    change: ChangeClone,
  ): Promise<WorkspaceResult> {
    const [owner, repo, ...rest] = scope.origin.repo.toLowerCase().split("/");
    if (
      rest.length ||
      !owner ||
      !repo ||
      !/^[a-z0-9][a-z0-9-]*$/u.test(owner) ||
      !/^[a-z0-9_][a-z0-9_.-]*$/u.test(repo) ||
      repo.endsWith(".")
    ) {
      return { ok: false, operation: "clone", error: "Scope does not name a GitHub repository." };
    }
    const directory = join(await this.git.dataRoot(), "repos", owner, repo);
    const remotes: CloneRemotes = {
      origin: this.remoteUrl(scope.origin),
      ...(scope.upstream === undefined ? {} : { upstream: this.remoteUrl(scope.upstream) }),
    };
    const target = { clone: join(directory, "checkout") };
    // A folder that cannot be read is there, so its own check says what is wrong with it.
    const existed = await exists(directory).catch(() => true);
    const operation = existed ? "fetch" : "clone";
    options.onPrepare?.({ phase: "started", operation });
    let error: string | undefined;
    try {
      const prepared = await this.prepareCheckout(
        directory,
        options,
        remotes,
        target,
        existed,
        change,
      );
      if (!prepared.ok) error = prepared.error;
      return prepared;
    } catch (thrown) {
      error = failure(thrown);
      throw thrown;
    } finally {
      const failed = error && !options.signal?.aborted ? { error } : {};
      options.onPrepare?.({ phase: "finished", operation, ...failed });
    }
  }

  private async prepareCheckout(
    directory: string,
    options: PrepareOptions,
    remotes: CloneRemotes,
    target: { clone: string },
    existed: boolean,
    change: ChangeClone,
  ): Promise<WorkspaceResult> {
    const signal = options.signal ? { signal: options.signal } : {};
    if (!existed) {
      const failed = await step({ operation: "clone" }, () =>
        change(() => createClone(this.git, directory, remotes)),
      );
      if (failed) return failed;
    }
    const workspace = {
      kind: "clone",
      cwd: target.clone,
      gitDirectory: join(target.clone, ".git"),
      readOnly: true,
    } as const;
    // Validate the recorded remotes before allowing a stale checkout to be used.
    for (const remote of ["origin", "upstream"] as const) {
      const url = remotes[remote];
      if (
        url !== undefined &&
        check(await this.git.remoteUrl(target, remote, signal)).trim() !== url
      ) {
        throw new Error(`Managed clone's ${remote} remote no longer matches the scope.`);
      }
    }
    // A detached checkout follows the fork's current default even when the forge renames it.
    for (const remote of ["origin", "upstream"] as const) {
      const url = remotes[remote];
      if (url === undefined) continue;
      let fetched = false;
      const failed = await step({ operation: "fetch", remote }, async () => {
        const origin = remote === "origin";
        check(
          await change(() =>
            this.git.fetch(target, {
              remote,
              tags: origin,
              head: origin ? askingRef : upstreamRef,
            }),
          ),
        );
        fetched = true;
        if (origin) check(await change(() => this.git.checkoutDetached(target, askingRef)));
      });
      if (failed) {
        if (fetched || !existed || options.signal?.aborted) return failed;
        const { operation, remote, error } = failed;
        return { ok: true, workspace: { ...workspace, fetchError: { operation, remote, error } } };
      }
    }
    return { ok: true, workspace };
  }

  private async clonePath(scope: RepositoryScope): Promise<string> {
    const [owner, repo] = scope.origin.repo.toLowerCase().split("/");
    return join(await this.git.dataRoot(), "repos", owner ?? "", repo ?? "", "checkout");
  }

  private storage(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS thread_workspaces (
        thread_id TEXT PRIMARY KEY NOT NULL,
        repository TEXT NOT NULL,
        clone_path TEXT NOT NULL,
        path TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        base_ref TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        target TEXT NOT NULL,
        source_repository TEXT,
        source_branch TEXT,
        created_at INTEGER NOT NULL,
        deleted_at INTEGER,
        reason TEXT
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS thread_workspaces_branch
        ON thread_workspaces(repository, branch) WHERE deleted_at IS NULL;
    `);
  }

  private storedWorktree(db: DatabaseSync, threadId: string): StoredWorktree | undefined {
    this.storage(db);
    const row = db
      .prepare(
        `SELECT repository, clone_path, path, worktree_id, branch, base_ref, deleted_at
         FROM thread_workspaces WHERE thread_id = ?`,
      )
      .get(threadId);
    if (!row || row.deleted_at !== null) return undefined;
    return {
      repository: String(row.repository),
      clonePath: String(row.clone_path),
      path: String(row.path),
      worktreeId: String(row.worktree_id),
      branch: String(row.branch),
      baseRef: String(row.base_ref),
    };
  }

  /**
   * One start at a time on a repository, whatever its scope. A stop leaves the line at once; Git
   * that a stopped start left running still holds its place.
   */
  private inTurn<T>(
    scope: RepositoryScope,
    signal: AbortSignal | undefined,
    action: (change: ChangeClone) => Promise<T>,
  ): Promise<T> {
    const repository = scope.origin.repo.toLowerCase();
    const previous = this.turns.get(repository) ?? Promise.resolve();
    let running: Promise<unknown> = previous;
    const result = untilStopped(previous, signal).then(() => {
      throwIfStopped(signal);
      return action((change) => {
        throwIfStopped(signal);
        const work = change();
        running = work;
        return untilStopped(work, signal);
      });
    });
    const free = Promise.allSettled([result])
      .then(() => Promise.allSettled([running]))
      .then(() => {
        if (this.turns.get(repository) === free) this.turns.delete(repository);
      });
    this.turns.set(repository, free);
    return result;
  }

  private databaseError(
    db: DatabaseSync,
    repository: string,
    branch: string,
    error: unknown,
  ): string {
    const message = failure(error);
    if (!/UNIQUE constraint/u.test(message)) return message;
    return (
      this.branchHolder(db, repository, branch) ?? "That branch is already held by another thread."
    );
  }

  private branchHolder(db: DatabaseSync, repository: string, branch: string): string | undefined {
    const holder = db
      .prepare(
        `SELECT thread_id FROM thread_workspaces
         WHERE repository = ? AND branch = ? AND deleted_at IS NULL`,
      )
      .get(repository, branch);
    return holder && `Branch ${branch} is already held by thread ${String(holder.thread_id)}.`;
  }
}
