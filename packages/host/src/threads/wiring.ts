// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { realpathSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import type { Tool } from "@github/copilot-sdk";
import type { Exec } from "@spi-code/core";
import { createToolOutputRedactor, ThreadEngine, type ToolOutputRedactor } from "@spi-code/threads";
import type { CopilotRuntime } from "../copilot/runtime.js";
import type { CommitIdentity, PrivilegedGit } from "../scopes/git.js";
import type { ScopeRegistry } from "../scopes/registry.js";
import type { ScopeWorkspaces } from "../scopes/workspace.js";
import { spiGuideTool } from "../tools/spi-guide.js";
import { offeredTools, spiReadTools, spiToolProvider } from "../tools/spi-reads.js";
import { type AskingTurnWorkspace, CopilotThreadAdapter } from "./adapter.js";
import {
  type CommitOutcome,
  commitChanges,
  type FileDiff,
  readChanges,
  readFileDiff,
  type ThreadChanges,
} from "./changes.js";
import { pathRuleForWorktree, withPathOwners } from "./changes-owner.js";
import { startThreadCleanup } from "./cleanup.js";
import { chipFromSweep } from "./context/draft.js";
import { FINDING_PREFIX, packFinding } from "./context/finding.js";
import { threadContext } from "./context/provider.js";
import { redactSpiText, type SpiRedactor } from "./context/redaction.js";
import type { LatestSweep } from "./context/sweep.js";
import { operatorIdentity } from "./identity.js";
import {
  observePublication,
  preparePublication,
  publishChanges,
  requestFromLanding,
} from "./publication.js";

export interface ThreadHostOptions {
  db: DatabaseSync;
  storePath: string;
  scopes: ScopeRegistry;
  savedSweep: LatestSweep;
  git: () => Promise<PrivilegedGit>;
  exec?: Exec;
  forgeCwd?: string;
  workspaces: (git: PrivilegedGit) => ScopeWorkspaces;
  runtime: (onCredential: (token: string) => void) => Promise<CopilotRuntime>;
  env: NodeJS.ProcessEnv;
  /** The operator's name and email for a commit; undefined when they are not known. */
  identity?: () => Promise<CommitIdentity | undefined>;
  onThreadsChanged?: () => void;
}

const reason = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

export function openThreadHost(options: ThreadHostOptions) {
  const { db, storePath, scopes } = options;
  const exec: Exec = options.exec ?? {
    runJSON: async () => ({ ok: false, error: "Forge tools are unavailable.", code: null }),
    runText: async () => ({ ok: false, error: "Forge tools are unavailable.", code: null }),
  };
  const forgeCwd = options.forgeCwd ?? join(dirname(storePath), "forge");
  const lock = new DatabaseSync(`${realpathSync(storePath)}.threads-lock`);
  let cleanup: ReturnType<typeof startThreadCleanup> | undefined;
  let lockClose: Promise<void> | undefined;
  const closeLock = () => {
    lockClose ??= Promise.resolve().then(() => lock.close());
    return lockClose;
  };
  const closeLockNow = () => {
    if (lockClose) return;
    try {
      lock.close();
      lockClose = Promise.resolve();
    } catch {
      lockClose = Promise.resolve();
    }
  };
  const closeLockAfter = (...settled: Promise<unknown>[]) => {
    if (!lockClose) void Promise.allSettled(settled).then(closeLock);
  };
  try {
    // The rollback-mode lock is released by SQLite even if the host process dies.
    lock.exec("BEGIN EXCLUSIVE");
    db.exec(
      `CREATE TABLE IF NOT EXISTS thread_session_ids (
         id TEXT PRIMARY KEY,
         session_id TEXT NOT NULL
       ) STRICT;
       CREATE TABLE IF NOT EXISTS thread_pending_cleanup (
         thread_id TEXT PRIMARY KEY,
         session_id TEXT
       ) STRICT`,
    );
    const read = db.prepare(`
      SELECT CASE WHEN instr(CAST(session_id AS BLOB), x'00') = 0 THEN session_id END AS session_id
      FROM thread_session_ids WHERE id = ?
    `);
    const write = db.prepare(
      "INSERT INTO thread_session_ids VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id",
    );
    const unlink = db.prepare("DELETE FROM thread_session_ids WHERE id = ?");
    const queueCleanup = db.prepare(
      "INSERT INTO thread_pending_cleanup (thread_id, session_id) VALUES (?, ?)",
    );
    const queueDeletion = (id: string) => {
      const session = read.get(id);
      queueCleanup.run(id, session?.session_id == null ? null : String(session.session_id));
      unlink.run(id);
    };
    const secrets = new Set(
      Object.entries(options.env)
        .filter(([name]) =>
          /^(?:COPILOT_GITHUB_TOKEN|GH_TOKEN|GITHUB_TOKEN|GITLAB_TOKEN|GLAB_TOKEN|GITLAB_ACCESS_TOKEN)$/iu.test(
            name,
          ),
        )
        .map(([, value]) => value)
        .filter((value): value is string => Boolean(value)),
    );
    let profiles = createToolOutputRedactor(secrets);
    const modelRedactor: ToolOutputRedactor = {
      text: (value) => profiles.model.text(value),
      value: (value) => profiles.model.value(value),
      chunks: (value) => profiles.model.chunks(value),
    };
    const spiRedactor: SpiRedactor = { value: (value) => profiles.journal.value(value) };
    const chipRedactor = {
      text(value: string) {
        try {
          return redactSpiText(value, spiRedactor);
        } catch {
          return "Context chip withheld.";
        }
      },
    };
    const remember = (token: string) => {
      if (secrets.has(token)) return;
      secrets.add(token);
      profiles = createToolOutputRedactor(secrets);
    };
    let adapter: Promise<CopilotThreadAdapter> | undefined;
    const getAdapter = () => {
      adapter ??= options
        .runtime(remember)
        .then(
          (runtime) =>
            new CopilotThreadAdapter(
              runtime,
              {
                get: (id) => {
                  const sessionId = read.get(id)?.session_id;
                  return sessionId == null ? undefined : String(sessionId);
                },
                set: (id, sessionId) => {
                  write.run(id, sessionId);
                },
              },
              modelRedactor,
            ),
        )
        .catch((error: unknown) => {
          adapter = undefined;
          throw error;
        });
      return adapter;
    };
    let workspaces: ScopeWorkspaces | undefined;
    const tools = [...spiReadTools(options.savedSweep, spiRedactor), spiGuideTool()];
    const engine = new ThreadEngine<Tool>(db, {
      runtime: { run: async (input, events) => (await getAdapter()).run(input, events) },
      workspace: {
        async resolve({ threadId, thread, signal }, preparation): Promise<AskingTurnWorkspace> {
          const scope = scopes.lookup(thread.scope);
          if (!scope) throw new Error("Thread scope is unavailable.");
          const git = await options.git();
          workspaces ??= options.workspaces(git);
          const prepared = await workspaces.prepareThread(db, scope, threadId, thread.landsIn, {
            signal,
            onPrepare: ({ phase, operation }) =>
              phase === "started" ? preparation.started(operation) : preparation.finished(),
          });
          if (!prepared.ok) throw new Error(prepared.error);
          signal.throwIfAborted();
          const temp = join(await git.dataRoot(), "thread-temp", threadId);
          await mkdir(temp, { recursive: true, mode: 0o700 });
          const tempPath = await realpath(temp);
          if (prepared.workspace.kind === "program")
            return { cwd: tempPath, sandbox: { tempPath } };
          const { cwd } = prepared.workspace;
          const isWorktree = prepared.workspace.kind === "worktree";
          const target = isWorktree
            ? {
                clone: prepared.workspace.clonePath,
                worktree: {
                  id: prepared.workspace.worktreeId,
                  cwd,
                },
              }
            : { clone: cwd };
          const head = await git.head(target, { signal });
          const sha = head.ok ? head.data.trim() : "";
          return {
            cwd,
            sandbox: {
              clonePath: isWorktree ? prepared.workspace.clonePath : cwd,
              ...(isWorktree ? { worktreePath: cwd } : {}),
              tempPath,
            },
            reading: {
              head: /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(sha) ? sha : "not known",
              ...(!isWorktree && prepared.workspace.fetchError
                ? {
                    fetch: {
                      state: "not fetched",
                      ...prepared.workspace.fetchError,
                    },
                  }
                : { fetch: { state: "fetched" } }),
            },
          };
        },
      },
      context: threadContext({ scopes, tools: offeredTools(tools), redactor: chipRedactor }),
      tools: spiToolProvider(tools),
      redactor: {
        text: (value) => profiles.journal.text(value),
        value: (value) => profiles.journal.value(value),
        chunks: (value) => profiles.journal.chunks(value),
        assistantText: () => {
          let writer: ReturnType<typeof profiles.journal.assistantText> | undefined;
          return {
            push: (value) => {
              writer ??= profiles.journal.assistantText();
              return writer.push(value);
            },
            flush: () => writer?.flush() ?? "",
          };
        },
      },
      onUnreadableThread: () => console.error("A damaged thread journal was set aside."),
      recoverDeletedThread: queueDeletion,
    });
    cleanup = startThreadCleanup(db, realpathSync(dirname(storePath)));
    const settlement = setInterval(
      () => {
        try {
          if (engine.autoSettle() > 0) options.onThreadsChanged?.();
        } catch (error) {
          console.error("Automatic thread settlement could not finish.", error);
        }
      },
      60 * 60 * 1000,
    );
    settlement.unref();
    const scopeFor = (id: string) => {
      const scope = scopes.lookup(engine.read(id).thread.scope);
      if (!scope) throw new Error("Thread scope is unavailable.");
      return scope;
    };
    /** The thread's own worktree and the commit its branch was cut from; undefined while Asking. */
    const worktreeOf = async (id: string) => {
      const { landsIn } = engine.read(id).thread;
      if (!landsIn || landsIn.target === "asking") return undefined;
      const git = await options.git();
      workspaces ??= options.workspaces(git);
      const prepared = await workspaces.prepareThread(db, scopeFor(id), id, landsIn);
      if (!prepared.ok) throw new Error(prepared.error);
      const { workspace } = prepared;
      if (workspace.kind !== "worktree") throw new Error("The thread has no worktree.");
      const target = {
        clone: workspace.clonePath,
        worktree: { id: workspace.worktreeId, cwd: workspace.cwd },
      };
      return { git, target, base: landsIn.head };
    };
    const identity = options.identity ?? (() => operatorIdentity(options.env));
    let stopping: Promise<void> | undefined;
    return {
      changes: async (id: string): Promise<ThreadChanges> => {
        try {
          const at = await worktreeOf(id);
          if (!at) return { state: "asking" };
          const changes = await readChanges(at.git, at.target, at.base);
          const rule = await pathRuleForWorktree(scopeFor(id).id, at.target.worktree.cwd);
          return withPathOwners(changes, rule);
        } catch (error) {
          return { state: "not read", reason: chipRedactor.text(reason(error, "Git failed.")) };
        }
      },
      diff: async (id: string, path: string): Promise<FileDiff> => {
        try {
          const at = await worktreeOf(id);
          if (!at) return { state: "not read", reason: "An Asking thread has no worktree." };
          return await readFileDiff(at.git, at.target, at.base, path);
        } catch (error) {
          return { state: "not read", reason: chipRedactor.text(reason(error, "Git failed.")) };
        }
      },
      commit: async (id: string, message: string): Promise<CommitOutcome> => {
        if (engine.isRunning(id))
          return { outcome: "refused", reason: "A turn is running. Commit when it finishes." };
        try {
          return await engine.transition(id, async (): Promise<CommitOutcome> => {
            const at = await worktreeOf(id);
            if (!at)
              return { outcome: "refused", reason: "An Asking thread has nothing to commit." };
            const operator = await identity();
            if (!operator)
              return {
                outcome: "refused",
                reason: "Set user.name and user.email in your git config to commit.",
              };
            return commitChanges(at.git, at.target, message, operator);
          });
        } catch (error) {
          return { outcome: "refused", reason: chipRedactor.text(reason(error, "Git failed.")) };
        }
      },
      publication: async (id: string) => {
        try {
          const summary = engine.read(id);
          const scope = scopeFor(id);
          await mkdir(forgeCwd, { recursive: true, mode: 0o700 });
          const prepared = await preparePublication(exec, scope, summary.thread, forgeCwd);
          if (!prepared.ok) return prepared.publication;
          const at = await worktreeOf(id);
          if (!at)
            return {
              state: "not read" as const,
              reason: "The thread's worktree was not available.",
            };
          return await observePublication(at.git, at.target, prepared, at.base);
        } catch (error) {
          return {
            state: "not read" as const,
            reason: chipRedactor.text(reason(error, "The publish destination failed to read.")),
          };
        }
      },
      publish: async (
        id: string,
        displayedHead: string,
        observedHead: string | null,
        githubConfirmation?: string,
      ) => {
        if (engine.isRunning(id))
          return {
            outcome: "refused" as const,
            reason: "A turn is running. Publish when it finishes.",
          };
        try {
          return await engine.transition(id, async () => {
            const summary = engine.read(id);
            await mkdir(forgeCwd, { recursive: true, mode: 0o700 });
            const prepared = await preparePublication(exec, scopeFor(id), summary.thread, forgeCwd);
            if (!prepared.ok)
              return {
                outcome: "refused" as const,
                reason:
                  prepared.publication.state === "unavailable" ||
                  prepared.publication.state === "not read"
                    ? prepared.publication.reason
                    : "An Asking thread has nothing to push.",
              };
            const at = await worktreeOf(id);
            if (!at || !summary.thread.landsIn || summary.thread.landsIn.target === "asking")
              return { outcome: "refused" as const, reason: "The thread has no worktree." };
            const result = await publishChanges(
              exec,
              at.git,
              at.target,
              id,
              summary.thread.title,
              summary.thread.landsIn.head,
              displayedHead,
              observedHead,
              prepared,
              forgeCwd,
              githubConfirmation,
            );
            if (result.pushedHead) {
              engine.publish(id, {
                head: result.pushedHead,
                ...(result.request ? { request: result.request } : {}),
              });
              options.onThreadsChanged?.();
            }
            return result.publication;
          });
        } catch (error) {
          return {
            outcome: "failed" as const,
            reason: chipRedactor.text(reason(error, "Publishing failed.")),
          };
        }
      },
      engine,
      remember,
      chip: async (id: string) =>
        id.startsWith(FINDING_PREFIX)
          ? packFinding(engine, id, spiRedactor)
          : chipFromSweep(options.savedSweep, id, spiRedactor),
      redact: chipRedactor.text,
      land: async (id: string, request: Parameters<ScopeWorkspaces["land"]>[3]) => {
        return engine.transition(id, async () => {
          const git = await options.git();
          workspaces ??= options.workspaces(git);
          const result = await workspaces.land(db, scopeFor(id), id, request);
          if (!result.ok) return result;
          try {
            const scope = scopeFor(id);
            const landingRequest =
              result.landsIn.target === "request" && scope.kind !== "program"
                ? requestFromLanding(result.landsIn, scope)
                : undefined;
            engine.land(id, result.landsIn, landingRequest);
          } catch (error) {
            await workspaces.rollbackLanding(db, id);
            throw error;
          }
          return result;
        });
      },
      delete: async (id: string) => {
        return engine.transition(id, async () => {
          const git = await options.git();
          workspaces ??= options.workspaces(git);
          const activeWorkspaces = workspaces;
          return engine.delete(id, () => {
            const kept = activeWorkspaces.keepWorktree(db, id);
            queueDeletion(id);
            return kept;
          });
        });
      },
      worktrees: async () => {
        const git = await options.git();
        workspaces ??= options.workspaces(git);
        return workspaces.keptWorktrees(db);
      },
      stop: () => {
        cleanup?.stop();
        stopping ??= Promise.resolve()
          .then(() => {
            clearInterval(settlement);
            return engine.shutdown();
          })
          .finally(async () => {
            try {
              if (adapter) {
                const controller = new AbortController();
                try {
                  await Promise.race([
                    adapter.then((instance) => instance.stop()),
                    setTimeout(1500, undefined, { signal: controller.signal }),
                  ]);
                } finally {
                  controller.abort();
                }
              }
            } finally {
              const removalsDone = cleanup?.stop();
              if (removalsDone) closeLockAfter(removalsDone);
              else await closeLock();
            }
          });
        return stopping;
      },
    };
  } catch (error) {
    if (cleanup) {
      const removalsDone = cleanup.stop();
      if (removalsDone) closeLockAfter(removalsDone);
      else closeLockNow();
    } else {
      closeLockNow();
    }
    throw error;
  }
}
