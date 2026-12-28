// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import type { Tool, ToolResultObject } from "@microsoft/copilot-sdk";
import { ReasoningEffortSchema } from "@spi-code/contracts";
import type {
  AccessMode,
  JsonValue,
  RuntimeEvents,
  RuntimeStop,
  RuntimeTurn,
  ThreadAttachment,
  ThreadRuntime,
  ToolOutputRedactor,
} from "@spi-code/threads";
import { z } from "zod";
import type {
  CopilotRuntime,
  ThreadCopilotSession,
  ThreadSessionOptions,
} from "../copilot/runtime.js";
import {
  type CopilotSandboxState,
  type SandboxWorkspace,
  sandboxFailureMessage,
} from "../copilot/sandbox.js";
import { isSandboxProofBlocked, sandboxRecoveryMessage } from "../copilot/thread-session.js";
import { isTokenRefused, trackTurn } from "./events.js";
import { askingPermission } from "./permissions.js";

type Runtime = Pick<
  CopilotRuntime,
  "openThreadSession" | "stop" | "restartThreadClient" | "clientGeneration"
>;
type Settings = {
  model: string;
  reasoningEffort?: NonNullable<ThreadSessionOptions["reasoningEffort"]>;
};
export type AskingTurnWorkspace = { cwd: string; sandbox: SandboxWorkspace; reading?: JsonValue };
type Notice = (message: string, recovery?: ThreadCopilotSession["sandboxRecovery"]) => void;

// Until a reopen, or a new thread, the thread sends unconfined without proving again.
const needsNewProof = (recovery?: ThreadCopilotSession["sandboxRecovery"]) =>
  recovery === "reopen" || recovery === "new-thread";
type Lease = {
  session: ThreadCopilotSession;
  generation: number;
  settings: Settings;
  instructions: string;
  active: { events: RuntimeEvents; signal: AbortSignal; notice: Notice } | undefined;
  tools: readonly Tool[];
  workspace: SandboxWorkspace;
  releasing?: Promise<void>;
};

const TOKEN_REPLACED = "GitHub replaced the token while Copilot was working. Send again.";

const NO_FOLDER =
  "This thread has no folder, so Copilot has no file, write or shell tools. It reads through SPI tools.";

function record(events: RuntimeEvents, name: string, result: JsonValue) {
  const callId = randomUUID();
  events.toolStarted({ callId, name, kind: "tool", arguments: null });
  events.toolFinished({ callId, outcome: "completed", result });
}

function unsupportedSandboxHost(state: CopilotSandboxState): boolean {
  return (
    state.kind === "not-confined" &&
    (state.reason === "unsupported-host" || state.reason === "unsupported-windows-host")
  );
}

function promptWith(attachments: readonly ThreadAttachment[] | undefined, prompt: string): string {
  return [...(attachments ?? []).map(({ name, content }) => `${name}\n${content}`), prompt].join(
    "\n\n",
  );
}

function redactResult(redactor: ToolOutputRedactor, result: ToolResultObject): ToolResultObject {
  return {
    resultType: result.resultType,
    textResultForLlm: redactor.text(result.textResultForLlm),
    ...(result.error === undefined ? {} : { error: redactor.text(result.error) }),
  };
}

export type SessionIds = {
  get(id: string): string | undefined;
  set(id: string, sessionId: string): void;
};

async function releaseWithin<T>(operation: Promise<T>, ms: number): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      operation,
      setTimeout(ms, undefined, { signal: timer.signal }).then(() => {
        throw new Error("Copilot did not release the session in time.");
      }),
    ]);
  } finally {
    timer.abort();
  }
}

export const DRIVE_VISIBLE =
  "Copilot is confined. File names, sizes and timestamps across the drive are visible to Copilot; their contents are not.";

export class CopilotThreadAdapter implements ThreadRuntime<Tool> {
  private readonly sessions = new Map<string, Lease>();
  private readonly opening = new Map<string, Promise<Lease>>();
  private readonly sandboxReopen = new Map<string, "required" | "requested">();
  private readonly sandboxRetries = new Map<
    string,
    NonNullable<ThreadSessionOptions["sandboxRetry"]>
  >();
  /** The lease ID of each turn under way. */
  private readonly turns = new Map<object, string>();
  private closed = false;

  constructor(
    private readonly runtime: Runtime,
    private readonly ids: SessionIds,
    private readonly modelRedactor: ToolOutputRedactor,
    private readonly reportSandbox: (
      threadId: string,
      message: string,
      report?: "confined",
    ) => void,
    /** Read at each edit, so a choice the operator makes mid-turn holds from the next one. */
    private readonly accessMode: (threadId: string) => AccessMode = () => "supervised",
  ) {}

  reopen(threadId: string): void {
    if (this.sandboxReopen.get(threadId) === "required")
      this.sandboxReopen.set(threadId, "requested");
  }

  async settle(threadId: string): Promise<void> {
    const lease = this.sessions.get(threadId);
    if (lease) await this.release(threadId, lease);
  }

  async run(input: RuntimeTurn<Tool>, events: RuntimeEvents): Promise<RuntimeStop | undefined> {
    const { threadId, message, signal } = input;
    const leaseId = input.host ? input.turnId : threadId;
    const workspace = input.workspace as AskingTurnWorkspace;
    if (workspace.reading !== undefined) record(events, "workspace.reading", workspace.reading);
    const { data: reasoningEffort } = ReasoningEffortSchema.safeParse(message.reasoningEffort);
    const settings: Settings = {
      model: message.model ?? "auto",
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    };
    let pendingNotice: string | undefined;
    let confinedNotice = false;
    const notice: Notice = (message, recovery) => {
      if (needsNewProof(recovery) || pendingNotice === undefined)
        pendingNotice = sandboxRecoveryMessage(message, recovery);
    };
    this.turns.set(input, leaseId);
    try {
      const lease = await this.open(leaseId, input, workspace.sandbox, settings, events, notice);
      if (!input.host) signal.throwIfAborted();
      const { session } = lease;
      try {
        signal.throwIfAborted();
        lease.active = { events, signal, notice };
        return await this.send(
          input,
          session,
          events,
          lease.workspace.clonePath === undefined,
          () => {
            confinedNotice = true;
          },
        );
      } catch (error) {
        const disconnected = !session.connected;
        const replaced =
          !signal.aborted &&
          !disconnected &&
          isTokenRefused(error) &&
          (await session.tokenReplaced?.());
        if (!input.host)
          await this.release(threadId, lease, disconnected && !this.closed).catch(() => {});
        if (!signal.aborted && disconnected && !isSandboxProofBlocked(error))
          throw new Error("Copilot disconnected. The in-flight tool effects are not known.");
        if (replaced) throw new Error(TOKEN_REPLACED);
        throw error;
      } finally {
        lease.active = undefined;
        if (input.host)
          void this.release(leaseId, lease).catch(() => {
            console.error("Could not release the rollout's Copilot report session.");
          });
      }
    } catch (error) {
      if (!input.host && isSandboxProofBlocked(error)) {
        this.applySandboxRecovery(threadId, error.cause);
        pendingNotice = undefined;
      }
      throw error;
    } finally {
      this.turns.delete(input);
      if (!input.host) {
        if (pendingNotice) this.reportSandbox(threadId, pendingNotice);
        else if (confinedNotice) this.reportSandbox(threadId, DRIVE_VISIBLE, "confined");
      }
    }
  }

  private applySandboxRecovery(
    threadId: string,
    recovery?: ThreadCopilotSession["sandboxRecovery"],
  ) {
    if (needsNewProof(recovery)) this.sandboxReopen.set(threadId, "required");
    else this.sandboxReopen.delete(threadId);
  }

  private async open(
    leaseId: string,
    input: RuntimeTurn<Tool>,
    workspace: SandboxWorkspace,
    settings: Settings,
    events: RuntimeEvents,
    notice: Notice,
  ): Promise<Lease> {
    if (input.host) return this.acquire(leaseId, input, workspace, settings, events, notice);
    const threadId = leaseId;
    let opening = this.opening.get(threadId);
    while (opening) {
      await opening.catch(() => {});
      opening = this.opening.get(threadId);
    }
    const acquired = this.acquire(leaseId, input, workspace, settings, events, notice).finally(
      () => {
        this.opening.delete(threadId);
      },
    );
    this.opening.set(threadId, acquired);
    return acquired;
  }

  private async acquire(
    leaseId: string,
    input: RuntimeTurn<Tool>,
    workspace: SandboxWorkspace,
    settings: Settings,
    events: RuntimeEvents,
    notice: Notice,
  ): Promise<Lease> {
    const { threadId, signal, context, tools, host } = input;
    const instructions = context.instructions;
    signal.throwIfAborted();
    if (this.closed) throw new Error("Thread runtime is shutting down.");
    const existing = this.sessions.get(leaseId);
    const reopening = !host && this.sandboxReopen.get(threadId) === "requested";
    if (
      !reopening &&
      existing?.session.connected &&
      !existing.releasing &&
      existing.instructions === instructions &&
      existing.tools.map(({ name }) => name).join() === tools.map(({ name }) => name).join() &&
      JSON.stringify(existing.workspace) === JSON.stringify(workspace)
    ) {
      if (
        existing.settings.model !== settings.model ||
        existing.settings.reasoningEffort !== settings.reasoningEffort
      ) {
        const stop = () => {
          if (existing.session.checkingToken) void this.release(threadId, existing).catch(() => {});
        };
        signal.addEventListener("abort", stop, { once: true });
        try {
          const applied = await existing.session.setModel(settings.model, settings.reasoningEffort);
          existing.settings = settings;
          if (applied === "not known") {
            record(events, "session.settings", { reasoningEffort: applied });
          }
        } catch (error) {
          const replaced =
            !signal.aborted && isTokenRefused(error) && (await existing.session.tokenReplaced?.());
          await this.release(threadId, existing, !existing.session.connected && !this.closed).catch(
            () => {},
          );
          throw replaced ? new Error(TOKEN_REPLACED) : error;
        } finally {
          signal.removeEventListener("abort", stop);
        }
      }
      existing.tools = tools;
      return existing;
    }
    if (existing) await this.release(threadId, existing);
    signal.throwIfAborted();
    if (this.closed) throw new Error("Thread runtime is shutting down.");
    if (reopening) this.sandboxReopen.set(threadId, "required");
    const sandboxRetry = (!host && this.sandboxRetries.get(threadId)) || { failures: 0 };
    if (!host && workspace.clonePath) this.sandboxRetries.set(threadId, sandboxRetry);
    if (reopening) {
      sandboxRetry.failures = 0;
      sandboxRetry.interrupted = false;
    }
    const resumeId = host ? undefined : this.ids.get(threadId);
    let lease: Lease | undefined;
    const current = () => (lease?.active?.signal.aborted ? undefined : lease?.active?.events);
    const offeredTools = new Set(tools.map(({ name }) => name));
    const report: Notice = (message, recovery) => {
      if (lease?.active) lease.active.notice(message, recovery);
      else this.reportSandbox(threadId, sandboxRecoveryMessage(message, recovery));
    };
    const openFailed = (error: unknown): never => {
      if (reopening && !isSandboxProofBlocked(error))
        notice("The Copilot session could not reopen.", "reopen");
      throw error;
    };
    const options: ThreadSessionOptions = {
      model: settings.model,
      ...(settings.reasoningEffort ? { reasoningEffort: settings.reasoningEffort } : {}),
      ...(instructions ? { systemMessage: { content: instructions } } : {}),
      tools: tools.map((tool) => ({
        ...tool,
        skipPermission: false,
        handler: async (args, invocation) => {
          const active = lease?.tools.find(({ name }) => name === tool.name);
          try {
            if (!current() || !active?.handler) throw new Error("No active thread turn.");
            const result = await active.handler(args, invocation);
            return this.modelRedactor.value(z.json().parse(result));
          } catch (error) {
            return {
              resultType: "failure",
              textResultForLlm: this.modelRedactor.text(
                error instanceof Error ? error.message : "The SPI tool could not finish.",
              ),
            };
          }
        },
      })),
      hooks: {
        onPostToolUse: ({ toolResult }) => {
          try {
            return { modifiedResult: redactResult(this.modelRedactor, toolResult) };
          } catch {
            return {
              modifiedResult: { resultType: "failure", textResultForLlm: "Tool result withheld." },
            };
          }
        },
      },
      onPermissionRequest: askingPermission(workspace, current, {
        offeredTools,
        mode: () => this.accessMode(threadId),
      }),
      onPermissionDenied: askingPermission(workspace, current, {
        gateDenied: true,
        mode: () => this.accessMode(threadId),
      }),
      sandboxRetry,
      running: () => [...this.turns.values()].includes(leaseId),
      ...(host ? { transient: true as const } : {}),
      ...(!host && !reopening && this.sandboxReopen.get(threadId) === "required"
        ? { skipSandboxProof: true }
        : {}),
      onSandboxLost: ({ cause, recovery }) => {
        if (!lease || this.sessions.get(threadId) !== lease || lease.releasing) return;
        if (needsNewProof(recovery)) this.sandboxReopen.set(threadId, "required");
        report(`Copilot lost confinement. ${cause}`, recovery);
      },
      onSandboxRetryFailed: (state, recovery) => {
        if (!lease || this.sessions.get(threadId) !== lease || lease.releasing) return;
        if (recovery || unsupportedSandboxHost(state))
          this.applySandboxRecovery(threadId, recovery);
        report(`Copilot is unconfined. ${sandboxFailureMessage(state)}`, recovery);
      },
    };
    let session: ThreadCopilotSession;
    try {
      session = await this.runtime.openThreadSession(workspace, {
        ...options,
        ...(resumeId ? { resumeId } : {}),
      });
    } catch (error) {
      if (
        !resumeId ||
        signal.aborted ||
        !(error instanceof Error) ||
        !/session.*(?:not found|does not exist)|(?:not found|no such) session/iu.test(error.message)
      )
        openFailed(error);
      session = await this.runtime.openThreadSession(workspace, options).catch(openFailed);
      record(
        events,
        "session.replaced",
        "Copilot's earlier session is unavailable. This turn starts a new session.",
      );
    }
    if (signal.aborted || this.closed) {
      await session.release();
      throw new Error("Thread was stopped before the session opened.");
    }
    if (!host) this.ids.set(threadId, session.sessionId);
    lease = {
      session,
      generation: this.runtime.clientGeneration,
      settings,
      instructions,
      workspace,
      active: undefined,
      tools,
    };
    this.sessions.set(leaseId, lease);
    const { sandbox, sandboxRecovery } = session;
    const unsupported = unsupportedSandboxHost(sandbox);
    if (!host && (sandboxRecovery || unsupported || (reopening && sandbox.kind === "confined")))
      this.applySandboxRecovery(threadId, sandboxRecovery);
    if (sandbox.kind === "not-confined" && (needsNewProof(sandboxRecovery) || unsupported))
      notice(`Copilot is unconfined. ${sandboxFailureMessage(sandbox)}`, sandboxRecovery);
    return lease;
  }

  private async send(
    { message, context, signal }: RuntimeTurn<Tool>,
    session: ThreadCopilotSession,
    events: RuntimeEvents,
    folderless: boolean,
    confined: () => void,
  ): Promise<RuntimeStop | undefined> {
    let finish: (result?: Error | RuntimeStop) => void = () => {};
    let interrupt: (reason: unknown) => void = () => {};
    const promise = new Promise<RuntimeStop | undefined>((resolve, reject) => {
      finish = (result) => (result instanceof Error ? reject(result) : resolve(result));
      interrupt = reject;
    });
    let unsubscribe: (() => void) | undefined;
    const abort = () => {
      void releaseWithin(session.abort(), 700)
        .finally(() => interrupt(signal.reason))
        .catch(() => {});
    };
    signal.addEventListener("abort", abort, { once: true });
    const check = setInterval(() => {
      if (!session.connected)
        finish(session.sandboxFailure ?? new Error("Copilot disconnected during the turn."));
    }, 250);
    try {
      signal.throwIfAborted();
      await Promise.race([
        (async () => {
          const history = await session.getEvents();
          signal.throwIfAborted();
          const steer = () => {
            if (signal.aborted || !session.steer) return;
            for (const { prompt, attachments } of events.takeSteering?.() ?? [])
              void session
                .steer(promptWith(attachments, prompt))
                .catch(() => finish(new Error("Copilot did not take the message you added.")));
          };
          const tracker = trackTurn(history, events, finish, steer);
          unsubscribe = session.on(tracker.observe);
          const prompt = promptWith(context.attachments, message.prompt);
          const { messageId, sandbox } = await session.send({ prompt });
          if (signal.aborted) return;
          if (sandbox.kind === "confined" && sandbox.deviations?.includes("drive-enumeration"))
            confined();
          if (sandbox.kind === "not-confined") {
            if (folderless) record(events, "sandbox.none", NO_FOLDER);
            else
              record(
                events,
                "sandbox.unavailable",
                sandbox.reason === "unsupported-windows-host"
                  ? { ...sandbox, message: sandboxFailureMessage(sandbox) }
                  : sandbox,
              );
          }
          tracker.sent(messageId);
        })(),
        promise,
      ]);
      return await promise;
    } finally {
      unsubscribe?.();
      clearInterval(check);
      signal.removeEventListener("abort", abort);
    }
  }

  private async release(threadId: string, lease: Lease, restart = false) {
    lease.active = undefined;
    lease.releasing ??= restart
      ? lease.session
          .release()
          .catch(() => {})
          .then(() => this.runtime.restartThreadClient(lease.generation))
      : lease.session.release();
    await lease.releasing;
    if (this.sessions.get(threadId) === lease) this.sessions.delete(threadId);
  }

  async stop() {
    this.closed = true;
    await this.runtime.stop();
    this.sessions.clear();
  }
}
