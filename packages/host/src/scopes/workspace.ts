// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type ExecResult, execRedactor } from "@spi-code/core";
import type { LandingRequest, ThreadLanding } from "@spi-code/threads";
import type { CloneRemotes, PrivilegedGit } from "./git.js";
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
  | { readonly ok: true; readonly landsIn: ThreadLanding }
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

interface LandOptions extends PrepareOptions {
  /** Words the branch is named from; the thread's id names it when they give no free name. */
  readonly name?: string | undefined;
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

function check(result: ExecResult<string>): string {
  if (!result.ok) throw new Error(result.error);
  return result.data;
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
  options: Parameters<PrivilegedGit["clone"]>[2],
): Promise<void> {
  const parent = dirname(directory);
  await mkdir(parent, { recursive: true });
  if (relative(parent, await realpath(parent))) {
    throw new Error("Managed repository directory is not at its recorded path.");
  }
  const staging = await mkdtemp(join(parent, ".clone-"));
  try {
    check(await git.clone(staging, remotes, options));
    await rename(staging, directory);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

const askingRef = "refs/spi/asking";
const upstreamRef = "refs/spi/upstream";

/** Keeps one shared, read-only checkout per repository. Writes are for host preparation only. */
export class ScopeWorkspaces {
  private readonly pending = new Map<string, Promise<WorkspaceResult>>();
  private readonly claims = new Map<string, Promise<void>>();

  constructor(
    private readonly git: PrivilegedGit,
    private readonly remoteUrl: (remote: ScopeRemote) => string = (remote) => remote.url,
  ) {}

  async prepareAsking(scope: Scope, options: PrepareOptions = {}): Promise<WorkspaceResult> {
    if (scope.kind === "program") return { ok: true, workspace: { kind: "program" } };

    // Key on the repository, not the scope id. A changed fleet can reuse a repository.
    const parts = scope.origin.repo.toLowerCase().split("/");
    const [owner, repo] = parts;
    if (
      parts.length !== 2 ||
      !owner ||
      !repo ||
      !/^[a-z0-9][a-z0-9-]*$/u.test(owner) ||
      !/^[a-z0-9_][a-z0-9_.-]*$/u.test(repo) ||
      repo.endsWith(".")
    ) {
      return { ok: false, operation: "clone", error: "Scope does not name a GitHub repository." };
    }

    try {
      const directory = join(await this.git.dataRoot(), "repos", owner, repo);
      const prepare = () => this.prepareRepository(scope, directory, options);
      const next = (this.pending.get(directory) ?? Promise.resolve()).then(prepare, prepare);
      this.pending.set(directory, next);
      try {
        return await next;
      } finally {
        if (this.pending.get(directory) === next) this.pending.delete(directory);
      }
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
    const branch = request.target === "request" ? request.branch : "spi/";
    return this.claim(`${threadId}\0thread`, () =>
      this.claim(`${scope.origin.repo.toLowerCase()}\0${branch}\0landing`, () =>
        this.landClaimed(db, scope, threadId, request, options),
      ),
    );
  }

  private async landClaimed(
    db: DatabaseSync,
    scope: RepositoryScope,
    threadId: string,
    request: Exclude<LandingRequest, { readonly target: "asking" }>,
    options: LandOptions,
  ): Promise<LandingResult> {
    this.storage(db);
    const existing = this.storedWorktree(db, threadId);
    const prepared = await this.prepareAsking(scope, options);
    if (!prepared.ok) return { ok: false, error: prepared.error };
    const workspace = prepared.workspace;
    if (workspace.kind !== "clone")
      return { ok: false, error: "The scope has no writable repository." };
    if (workspace.fetchError)
      return { ok: false, error: `${workspace.fetchError.remote}: ${workspace.fetchError.error}` };
    const repository = scope.origin.repo.toLowerCase();
    if (existing)
      return { ok: false, error: `Thread ${threadId} already holds ${existing.branch}.` };
    if (db.prepare("SELECT 1 FROM thread_workspaces WHERE thread_id = ?").get(threadId))
      return { ok: false, error: `Thread ${threadId} was deleted and its worktree was kept.` };
    const kept = await this.clearStopped(db, repository, workspace.cwd, threadId);
    if (kept) return { ok: false, error: kept };
    let branch: string;
    let baseRef: string;
    let sourceRepository: string | undefined;
    let sourceBranch: string | undefined;
    if (request.target === "fork-main") {
      if (scope.kind === "service" || scope.kind === "template" || scope.kind === "environment") {
        branch = await this.freeBranch(db, repository, workspace.cwd, threadId, options);
        baseRef = "refs/remotes/origin/main";
      } else {
        return { ok: false, error: "That scope cannot land in Fork main." };
      }
    } else if (request.target === "fork-integration") {
      if (scope.kind !== "service")
        return { ok: false, error: "Only a service can land in fork_integration." };
      branch = await this.freeBranch(db, repository, workspace.cwd, threadId, options);
      baseRef = "refs/remotes/origin/fork_integration";
    } else if (request.target === "upstream") {
      if (scope.kind !== "service" || !scope.upstream)
        return { ok: false, error: "Only a service can land upstream." };
      branch = await this.freeBranch(db, repository, workspace.cwd, threadId, options);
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
      branch = request.branch;
      baseRef = `refs/spi/requests/${request.forge}/${request.requestNumber}`;
      const requestRef =
        request.forge === "github"
          ? `refs/pull/${request.requestNumber}/head`
          : `refs/merge-requests/${request.requestNumber}/head`;
      const fetched = await this.git.fetch(
        { clone: workspace.cwd },
        {
          remote,
          tags: false,
          ref: { source: requestRef, destination: baseRef },
        },
        options,
      );
      if (!fetched.ok) return { ok: false, error: fetched.error };
      sourceRepository = request.repository;
      sourceBranch = request.branch;
      const resolved = await this.git.resolveRef({ clone: workspace.cwd }, baseRef);
      if (!resolved.ok || resolved.data.trim() !== request.head)
        return { ok: false, error: "The fetched request head does not match the observed head." };
    } else {
      return { ok: false, error: "That Lands in choice is unavailable." };
    }
    const holder = db
      .prepare(
        `SELECT thread_id FROM thread_workspaces
           WHERE repository = ? AND branch = ? AND deleted_at IS NULL`,
      )
      .get(repository, branch);
    if (holder)
      return {
        ok: false,
        error: `Branch ${branch} is already held by thread ${String(holder.thread_id)}.`,
      };
    let reuse = false;
    if (request.target === "request") {
      const existing = await this.git.resolveRef(
        { clone: workspace.cwd },
        `refs/heads/${branch}`,
        options,
      );
      if (existing.ok) {
        if (existing.data.trim() !== request.head)
          return {
            ok: false,
            error: `Branch ${branch} no longer points at the observed request head.`,
          };
        reuse = true;
      } else if (!existing.error.includes("Needed a single revision")) {
        return { ok: false, error: existing.error };
      }
    }
    if (options.signal?.aborted) return { ok: false, error: "Command aborted." };
    const undo = () =>
      this.clearStopped(db, repository, workspace.cwd, threadId, reuse ? undefined : branch)
        .then((reason) => reason && console.error("A stopped start's worktree was kept."))
        .catch(() => console.error("A stopped start's worktree could not be removed."));
    // Not given the signal: killing Git here can leave locks in the clone every thread shares.
    const added = await this.git.addBranchWorktree(
      workspace.cwd,
      `thread-${threadId}`,
      branch,
      baseRef,
      reuse,
    );
    if (!added.ok) {
      await undo();
      return { ok: false, error: added.error };
    }
    const head = await this.git.head(added.data, options);
    if (!head.ok) {
      await undo();
      return { ok: false, error: head.error };
    }
    try {
      db.prepare(
        `INSERT INTO thread_workspaces
             (thread_id, repository, clone_path, path, worktree_id, branch, base_ref, head_sha, target, source_repository, source_branch, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        threadId,
        repository,
        workspace.cwd,
        added.data.worktree.cwd,
        added.data.worktree.id,
        branch,
        baseRef,
        head.data.trim(),
        request.target,
        sourceRepository ?? null,
        sourceBranch ?? null,
        Date.now(),
      );
    } catch (error) {
      await undo();
      return { ok: false, error: this.databaseError(db, repository, branch, error) };
    }
    const landed: ThreadLanding =
      request.target === "request"
        ? {
            target: request.target,
            branch,
            baseRef,
            worktree: added.data.worktree.cwd,
            head: head.data.trim(),
            forge: request.forge,
            repository: request.repository,
            requestNumber: request.requestNumber,
            sourceBranch: request.branch,
          }
        : {
            target: request.target,
            branch,
            baseRef,
            worktree: added.data.worktree.cwd,
            head: head.data.trim(),
          };
    return {
      ok: true,
      landsIn: landed,
    };
  }

  /** Removes what a stopped start left for a thread with no recorded worktree, or says why not. */
  private async clearStopped(
    db: DatabaseSync,
    repository: string,
    clone: string,
    threadId: string,
    branch?: string,
  ): Promise<string | undefined> {
    const cleared = await this.git.clearStoppedWorktree(clone, `thread-${threadId}`);
    if (!cleared.ok) return cleared.error;
    for (const name of new Set([cleared.data, branch]))
      if (name) await this.freeName(db, repository, clone, name);
  }

  /** Whether no local branch has the name, once one with no thread, worktree or commits is dropped. */
  private async freeName(
    db: DatabaseSync,
    repository: string,
    clone: string,
    branch: string,
  ): Promise<boolean> {
    const held = db
      .prepare("SELECT 1 FROM thread_workspaces WHERE repository = ? AND branch = ?")
      .get(repository, branch);
    if (held) return false;
    const local = await this.git.localBranch(clone, branch);
    if (!local.ok || local.data.locked || local.data.worktree) return false;
    const { head } = local.data;
    if (!head) return true;
    const beyond = await this.git.commitsBeyondBases(clone, head);
    if (!beyond.ok || beyond.data) return false;
    return (await this.git.deleteBranch(clone, branch, head)).ok;
  }

  /** The first name nothing holds: no thread, no local branch in use and none on origin. */
  private async freeBranch(
    db: DatabaseSync,
    repository: string,
    clone: string,
    threadId: string,
    options: LandOptions,
  ): Promise<string> {
    const slug = branchSlug(options.name);
    const own = `spi/${threadId}`;
    const named = slug ? [`spi/${slug}`, `spi/${slug}-${threadId.slice(0, 6)}`] : [];
    for (const branch of [...named, own, `${own}-2`]) {
      const published = await this.git.resolveRef(
        { clone },
        `refs/remotes/origin/${branch}`,
        options,
      );
      if (published.ok || !published.error.includes("Needed a single revision")) continue;
      if (await this.freeName(db, repository, clone, branch)) return branch;
    }
    return own;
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

  /** Removes the thread's worktree and its local branch; nothing on a forge changes. */
  async rollbackLanding(
    db: DatabaseSync,
    threadId: string,
    options: PrepareOptions = {},
  ): Promise<{ branch: string }> {
    const stored = this.storedWorktree(db, threadId);
    if (!stored) throw new Error("The allocated thread worktree is unavailable for rollback.");
    const head = await this.git.resolveRef(
      { clone: stored.clonePath },
      `refs/heads/${stored.branch}`,
      options,
    );
    const removed = await this.git.rollbackWorktree(
      {
        clone: stored.clonePath,
        worktree: { id: stored.worktreeId, cwd: stored.path },
      },
      options,
    );
    if (!removed.ok) throw new Error(removed.error);
    db.prepare("DELETE FROM thread_workspaces WHERE thread_id = ?").run(threadId);
    const dropped = head.ok
      ? await this.git.deleteBranch(stored.clonePath, stored.branch, head.data.trim(), options)
      : head;
    if (!dropped.ok) console.error("The discarded worktree's local branch was kept.");
    return { branch: stored.branch };
  }

  private async prepareRepository(
    scope: RepositoryScope,
    directory: string,
    options: PrepareOptions,
  ): Promise<WorkspaceResult> {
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
      const prepared = await this.prepareCheckout(directory, options, remotes, target, existed);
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
  ): Promise<WorkspaceResult> {
    const signal = options.signal ? { signal: options.signal } : {};
    if (!existed) {
      const failed = await step({ operation: "clone" }, () =>
        createClone(this.git, directory, remotes, signal),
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
          await this.git.fetch(
            target,
            { remote, tags: origin, head: origin ? askingRef : upstreamRef },
            signal,
          ),
        );
        fetched = true;
        if (origin) check(await this.git.checkoutDetached(target, askingRef, signal));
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

  private storedWorktree(db: DatabaseSync, threadId: string) {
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

  private async claim<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.claims.get(key) ?? Promise.resolve();
    let release = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    this.claims.set(key, queued);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.claims.get(key) === queued) this.claims.delete(key);
    }
  }

  private databaseError(
    db: DatabaseSync,
    repository: string,
    branch: string,
    error: unknown,
  ): string {
    const message = error instanceof Error ? error.message : String(error);
    if (!/unique/iu.test(message)) return redactError(message);
    const holder = db
      .prepare(
        `SELECT thread_id FROM thread_workspaces
         WHERE repository = ? AND branch = ? AND deleted_at IS NULL`,
      )
      .get(repository, branch);
    return holder
      ? `Branch ${branch} is already held by thread ${String(holder.thread_id)}.`
      : "That branch is already held by another thread.";
  }
}
