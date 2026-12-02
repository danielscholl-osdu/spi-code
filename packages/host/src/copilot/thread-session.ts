// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  CopilotClient,
  CopilotSession,
  CreateSessionOptions,
  MessageOptions,
  PermissionHandler,
  SandboxConfig,
  SessionEvent,
} from "@microsoft/copilot-sdk";
import type { ApprovalCheck } from "@spi-code/threads";
import { openWithin } from "./runtime-open.js";
import {
  agreesWithSandboxDecision,
  buildSandboxConfig,
  type CopilotSandboxState,
  checkSandboxState,
  type PreflightInvocation,
  quoteShell,
  runSandboxPreflight,
  type SandboxRuntimePaths,
  SandboxTimeout,
  type SandboxWorkspace,
  sandboxFailureMessage,
  sandboxHostRefusal,
  sandboxRpc,
  sandboxTimeoutMs,
  sandboxToolList,
  sandboxUnavailable,
} from "./sandbox.js";

export type CheckedPermissionHandler = (
  ...args: [...Parameters<PermissionHandler>, check?: ApprovalCheck]
) => ReturnType<PermissionHandler>;

type ProofLoss = { cause: string; recovery: "next-send" | "reopen" };
const openingProofMs = sandboxTimeoutMs / 2;
const withdrawToolsMs = 500;
const maxFailedReproofs = 3;

export type ThreadSessionOptions = Pick<CreateSessionOptions, "model" | "systemMessage"> & {
  readonly reasoningEffort?: NonNullable<CreateSessionOptions["inference"]>["reasoningEffort"];
  readonly tools?: NonNullable<CreateSessionOptions["tools"]>["definitions"];
  readonly hooks?: NonNullable<CreateSessionOptions["hooks"]>["handlers"];
  readonly resumeId?: string;
  readonly onPermissionRequest: CheckedPermissionHandler;
  readonly onPermissionDenied?: PermissionHandler;
  readonly skipSandboxProof?: boolean;
  readonly sandboxRetry?: { failures: number };
  readonly onSandboxLost?: (loss: ProofLoss) => void;
  readonly onSandboxRetryFailed?: (
    state: Extract<CopilotSandboxState, { kind: "not-confined" }>,
    recovery?: ProofLoss["recovery"],
  ) => void;
};

export interface ThreadCopilotSession {
  readonly sessionId: string;
  readonly sandbox: CopilotSandboxState;
  readonly sandboxRecovery?: ProofLoss["recovery"] | undefined;
  readonly connected: boolean;
  readonly on: CopilotSession["on"];
  readonly getEvents: CopilotSession["getEvents"];
  readonly abort: CopilotSession["abort"];
  setModel(
    model: string,
    reasoningEffort: ThreadSessionOptions["reasoningEffort"],
  ): Promise<"confirmed" | "not known">;
  send(message: MessageOptions): Promise<{ messageId: string; sandbox: CopilotSandboxState }>;
  release(): Promise<void>;
}

export async function openSandboxedThread(
  client: CopilotClient,
  token: string,
  workspace: SandboxWorkspace,
  runtimePaths: SandboxRuntimePaths,
  options: ThreadSessionOptions,
  isCurrent: () => boolean,
  withCurrentCredential: <T>(operation: () => Promise<T>) => Promise<T>,
  platform: NodeJS.Platform = process.platform,
  runtimeSignal?: AbortSignal,
): Promise<ThreadCopilotSession> {
  const sandboxConfig = buildSandboxConfig(workspace, runtimePaths.tempPath);
  const customTools = options.tools?.map(({ name }) => name) ?? [];
  const preflights =
    platform === "darwin" && workspace.clonePath !== undefined && !options.skipSandboxProof;
  let policy = sandboxConfig;
  let state: CopilotSandboxState = sandboxUnavailable(
    platform === "darwin" ? "preflight-not-run" : "unsupported-platform",
  );
  let released = false;
  let opening = true;
  let loss: ProofLoss | undefined;
  const retry = options.sandboxRetry ?? { failures: 0 };
  const getLoss = () => loss;
  let preflight: PreflightInvocation | undefined;
  let eventEpoch = 0;
  let verifiedEpoch = 0;
  let readsStarted = 0;
  let verifiedRead = 0;
  let proof: { incarnation: number; revision: number } | undefined;
  let publishing = false;
  let toolListUpdated = false;
  let withdrawal: Promise<void> | undefined;
  const pendingApprovals = new Set<AbortController>();

  const active = () => !released && isCurrent();
  const currentState = () => (active() ? state : sandboxUnavailable("session-released"));
  const hasProof = () => active() && !opening && state.kind === "confined";
  const canApprove = () => hasProof() && verifiedEpoch === eventEpoch;
  const refusePending = (reason: string) => {
    for (const approval of pendingApprovals) approval.abort(reason);
    pendingApprovals.clear();
  };
  const permission: PermissionHandler = async (request, invocation) => {
    const reject = { kind: "reject" } as const;
    const deny = async () => {
      await options.onPermissionDenied?.(request, invocation);
      return reject;
    };
    if (!active()) return reject;
    if ("requestSandboxBypass" in request && request.requestSandboxBypass) return deny();
    if (
      preflight &&
      request.kind === "shell" &&
      !request.managedApprovalRequired &&
      request.toolCallId === preflight.id &&
      request.fullCommandText === preflight.command
    ) {
      return { kind: "approve-once" };
    }
    if (request.kind !== "read" && request.kind !== "write" && request.kind !== "shell") {
      return options.onPermissionRequest(request, invocation);
    }
    if (!hasProof() || !(request.kind === "read" ? workspace.clonePath : workspace.worktreePath))
      return deny();

    const approval = new AbortController();
    pendingApprovals.add(approval);
    let accept = () => true;
    const check: ApprovalCheck = {
      signal: approval.signal,
      onConfirmed: (confirmed) => {
        accept = confirmed;
      },
    };
    const revoked = new Promise<false>((resolve) => {
      approval.signal.addEventListener("abort", () => resolve(false), { once: true });
    });
    try {
      const decision = await Promise.race([
        revoked,
        options.onPermissionRequest(request, invocation, check),
      ]);
      if (!decision || decision.kind === "reject") return reject;

      const afterDecision = readsStarted;
      const deadline = performance.now() + sandboxTimeoutMs;
      while (hasProof()) {
        if (!(await Promise.race([revoked, refreshProof(deadline)]))) return reject;
        if (canApprove() && !approval.signal.aborted && verifiedRead > afterDecision)
          return accept() ? decision : reject;
      }
      return reject;
    } finally {
      if (!approval.signal.aborted)
        approval.abort(
          active()
            ? "Copilot could not confirm the approval."
            : "The Copilot session closed before the approval could run.",
        );
      pendingApprovals.delete(approval);
    }
  };

  let setupDir: string | undefined;
  const cleanSetup = () =>
    setupDir ? rm(setupDir, { recursive: true, force: true }) : Promise.resolve();
  const initialTools = sandboxToolList(customTools, state, workspace);
  const config: CreateSessionOptions = {
    model: options.model ?? "auto",
    ...(options.reasoningEffort === undefined
      ? {}
      : { inference: { reasoningEffort: options.reasoningEffort } }),
    ...(options.systemMessage ? { systemMessage: options.systemMessage } : {}),
    ...(options.hooks ? { hooks: { handlers: options.hooks } } : {}),
    tools: {
      ...(options.tools ? { definitions: options.tools } : {}),
      availableTools: initialTools,
      search: { enabled: false },
    },
    github: { token, telemetryEnabled: false },
    workingDirectory: workspace.worktreePath ?? workspace.clonePath ?? workspace.tempPath,
    enableConfigDiscovery: false,
    events: { streaming: true, onEvent: observe },
    permissions: { sandbox: sandboxConfig, onRequest: permission },
  };
  const { resumeId } = options;
  const session =
    resumeId === undefined
      ? await openWithin("session creation", () => client.createSession(config), runtimeSignal)
      : await openWithin(
          "session resume",
          () => client.resumeSession(resumeId, { ...config, continuePendingWork: false }),
          runtimeSignal,
        );
  const update = async (
    params: Parameters<typeof session.rpc.options.update>[0],
    deadline?: number,
  ) => {
    const reply = await sandboxRpc(
      () => session.rpc.options.update(params),
      deadline === undefined ? undefined : deadline - performance.now(),
    );
    if (reply?.success !== true) throw new Error("Copilot declined the session options update.");
  };
  const updateTools = (availableTools: string[], deadline?: number) =>
    update({ tools: { availableTools, filterPrecedence: "excluded" } }, deadline);
  function stop() {
    released = true;
    proof = undefined;
    refusePending("The Copilot session closed before the approval could run.");
  }
  const disconnect = async () => {
    stop();
    try {
      await sandboxRpc(() => session.disconnect(), 700);
    } catch {
      await sandboxRpc(() => client.forceStop()).catch(() => {});
    }
    await cleanSetup().catch(() => {});
  };
  function invalidate(cause: string, recovery: ProofLoss["recovery"] = "reopen") {
    const previous = loss;
    if (previous && (previous.recovery === "reopen" || recovery === "next-send")) return;
    const withdraw = !opening && state.kind === "confined";
    loss = { cause, recovery };
    preflight = undefined;
    state = { kind: "not-confined", reason: "sandbox-not-attested", detail: cause };
    refusePending(cause);
    try {
      if (withdraw || (!opening && previous)) options.onSandboxLost?.(loss);
    } finally {
      if (withdraw) withdrawal = updateTools(initialTools).catch(disconnect);
    }
  }

  async function readSandbox<T>(read: () => Promise<T>, check: string, timeout?: number) {
    try {
      return { value: await sandboxRpc(read, timeout) };
    } catch (error) {
      if (active())
        invalidate(
          `The ${check} ${error instanceof SandboxTimeout ? "timed out" : "failed"}.`,
          "next-send",
        );
    }
  }

  function identityMismatch(next: NonNullable<typeof proof>, mayRecordRevision: boolean) {
    if (!proof) return;
    if (proof.incarnation !== next.incarnation) return "The sandbox session incarnation changed.";
    if (proof.revision !== next.revision && !(mayRecordRevision && next.revision > proof.revision))
      return "The sandbox policy revision changed.";
  }

  function observe(event: SessionEvent) {
    if (event.type === "session.shutdown") {
      stop();
      void cleanSetup().catch(() => {});
      return;
    }
    if (
      !preflights ||
      !active() ||
      loss?.recovery === "reopen" ||
      (!opening && state.kind !== "confined" && !loss)
    )
      return;
    const type: string = event.type;
    if (type !== "sandbox.decision" && type !== "session.sandbox_state_changed") return;
    eventEpoch++;
    let cause: string | undefined;
    if (type === "sandbox.decision") {
      if (!agreesWithSandboxDecision(event.data))
        cause = "Copilot reported a conflicting sandbox decision.";
    } else {
      const check = checkSandboxState(event.data, policy);
      cause =
        "identity" in check
          ? identityMismatch(check.identity, publishing || toolListUpdated)
          : check.cause;
    }
    if (cause) invalidate(cause);
    else if (!opening && !loss) void refreshProof();
  }

  async function readState(deadline: number) {
    if (loss || !active()) return false;
    const reply = await readSandbox(
      () => {
        readsStarted++;
        return session.rpc.sandbox.getState();
      },
      "sandbox state check",
      deadline - performance.now(),
    );
    if (!reply || !active() || getLoss()?.recovery === "reopen") return false;
    const check = checkSandboxState(reply.value, policy);
    const mayRecordRevision = toolListUpdated;
    toolListUpdated = false;
    if ("cause" in check) {
      invalidate(check.cause);
      return false;
    }
    const mismatch = identityMismatch(check.identity, mayRecordRevision);
    if (mismatch) {
      invalidate(mismatch);
      return false;
    }
    if (getLoss()) return false;
    proof = check.identity;
    return true;
  }

  async function confirmLatest(deadline: number) {
    do {
      const started = eventEpoch;
      if (!(await readState(deadline))) return false;
      verifiedEpoch = started;
      verifiedRead = readsStarted;
    } while (verifiedEpoch !== eventEpoch);
    return active() && !loss;
  }

  let refresh: Promise<boolean> | undefined;
  function refreshProof(deadline = performance.now() + sandboxTimeoutMs): Promise<boolean> {
    if (!active() || loss) return Promise.resolve(false);
    refresh ??= Promise.resolve()
      .then(() => confirmLatest(deadline))
      .finally(() => {
        refresh = undefined;
        if (active() && !loss && verifiedEpoch !== eventEpoch) void refreshProof(deadline);
      });
    return refresh;
  }

  const confined = { kind: "confined", backend: "seatbelt" } as const;
  async function prove(deadline: number) {
    let grant: { path: string; contents: string };
    try {
      await cleanSetup();
      setupDir = await mkdtemp(join(runtimePaths.canaryRoot, "shell-"));
      const path = join(await realpath(setupDir), "env.sh");
      const threadTemp = quoteShell(workspace.tempPath);
      const contents = `export TMPDIR=${threadTemp} TMP=${threadTemp} TEMP=${threadTemp}\n`;
      await writeFile(path, contents, { flag: "wx", mode: 0o600 });
      grant = { path, contents };
    } catch {
      if (!loss) state = sandboxUnavailable("preflight-failed");
      return;
    }
    if (loss || !active()) return;

    const filesystem = sandboxConfig.userPolicy?.filesystem;
    policy = {
      ...sandboxConfig,
      userPolicy: {
        ...sandboxConfig.userPolicy,
        filesystem: {
          ...filesystem,
          readonlyPaths: [...(filesystem?.readonlyPaths ?? []), grant.path],
        },
      },
    } satisfies SandboxConfig;
    proof = undefined;
    await update(
      {
        tools: {
          availableTools: [...initialTools, "builtin:bash"],
          filterPrecedence: "excluded",
          shell: { initScripts: [{ path: grant.path, shell: "bash" }] },
        },
        permissions: { sandbox: policy },
      },
      deadline,
    );
    if (!(await readState(deadline))) return;
    const initialized = await sandboxRpc(
      () => session.rpc.tools.initializeAndValidate(),
      deadline - performance.now(),
    ).catch(() => undefined);
    if (loss || !active()) return;
    const failure =
      initialized && typeof initialized === "object" && !Array.isArray(initialized)
        ? await runSandboxPreflight(
            session,
            workspace,
            policy,
            grant,
            (invocation) => {
              preflight = loss ? undefined : invocation;
            },
            deadline,
          )
        : "preflight-failed";
    if (loss || !active()) return;
    if (failure) {
      state = sandboxUnavailable(failure);
      return;
    }
    if (!(await readState(deadline))) return;

    publishing = true;
    try {
      await updateTools(sandboxToolList(customTools, confined, workspace), deadline);
      toolListUpdated = true;
    } finally {
      publishing = false;
    }
    return true;
  }

  async function checkEnforcement(deadline?: number) {
    const status = await readSandbox(
      () => session.rpc.sandbox.getEnforcementStatus(),
      "sandbox enforcement check",
      deadline === undefined ? undefined : deadline - performance.now(),
    );
    if (active() && status && status.value?.blocked !== false)
      invalidate(
        status.value?.blocked === true
          ? "Copilot reported blocked sandbox enforcement."
          : "Copilot did not report valid sandbox enforcement status.",
      );
    return !loss && status?.value?.blocked === false;
  }

  async function openProof(deadline: number, beforeSend = false) {
    if (preflights && !loss) {
      const proofDeadline = deadline - withdrawToolsMs;
      const refusal = await sandboxHostRefusal(client, token, proofDeadline - performance.now());
      if (refusal && !getLoss()) state = refusal;
      if (!refusal && !getLoss() && (await prove(proofDeadline))) {
        if (beforeSend && !getLoss()) await checkEnforcement(proofDeadline);
        let verified: boolean;
        do {
          verified = await confirmLatest(proofDeadline);
        } while (verified && verifiedEpoch !== eventEpoch);
        if (verified && active() && !getLoss()) {
          state = confined;
          retry.failures = 0;
        }
      }
    }
    if (state.kind !== "confined")
      await updateTools(initialTools, preflights ? deadline : undefined);
    opening = false;
  }

  const recoveryFor = (failure: Extract<CopilotSandboxState, { kind: "not-confined" }>) =>
    failure.reason === "preflight-failed" ? "next-send" : "reopen";
  try {
    await openProof(performance.now() + openingProofMs);
    if (preflights && state.kind === "not-confined")
      loss ??= { cause: sandboxFailureMessage(state), recovery: recoveryFor(state) };
  } catch (error) {
    await disconnect();
    throw error;
  }

  let retryAfterOpen = getLoss()?.recovery === "next-send";
  async function retryProof() {
    const deadline = performance.now() + (retryAfterOpen ? openingProofMs : sandboxTimeoutMs);
    retryAfterOpen = false;
    await withdrawal;
    withdrawal = undefined;
    await refresh;
    if (!active()) {
      options.onSandboxRetryFailed?.(sandboxUnavailable("session-released"));
      return;
    }
    if (loss?.recovery !== "next-send") return;
    opening = true;
    loss = undefined;
    toolListUpdated = false;
    try {
      await openProof(deadline, true);
    } catch (error) {
      try {
        options.onSandboxRetryFailed?.(
          {
            kind: "not-confined",
            reason: "preflight-failed",
            detail: "Copilot could not finish setting up the sandbox.",
          },
          "reopen",
        );
      } finally {
        await disconnect();
      }
      throw error;
    }
    if (state.kind === "not-confined") {
      const retryLoss = getLoss();
      if (retryLoss?.recovery === "reopen") {
        options.onSandboxLost?.(retryLoss);
      } else if (!active()) {
        options.onSandboxRetryFailed?.(sandboxUnavailable("session-released"));
      } else {
        const recovery = retryLoss?.recovery ?? recoveryFor(state);
        if (recovery === "next-send" && ++retry.failures >= maxFailedReproofs) {
          const detail = `${sandboxFailureMessage(state)} Three attempts to check confinement failed.`;
          state = { ...state, detail };
          loss = { cause: detail, recovery: "reopen" };
        } else {
          loss ??= { cause: sandboxFailureMessage(state), recovery };
        }
        options.onSandboxRetryFailed?.(state, loss.recovery);
      }
    }
  }

  let release: Promise<void> | undefined;
  return {
    sessionId: session.sessionId,
    get connected() {
      return active();
    },
    get sandbox() {
      return currentState();
    },
    get sandboxRecovery() {
      return active() ? loss?.recovery : undefined;
    },
    on: session.on.bind(session),
    getEvents: session.getEvents.bind(session),
    abort: () => (active() ? session.abort() : Promise.resolve()),
    async setModel(model, reasoningEffort) {
      const switched = await session.rpc.model.switchTo({
        modelId: model,
        reasoningEffort: reasoningEffort ?? null,
        requireAvailable: true,
      });
      if (!switched.deferred && !switched.confirmation) {
        if (switched.modelId === model) return "confirmed";
        if (model === "auto") return "not known";
      }
      throw new Error("Copilot did not confirm the selected model and effort.");
    },
    async send(message) {
      if (!active()) throw new Error("Reopen the Copilot session before sending.");
      return withCurrentCredential(async () => {
        if (!active()) throw new Error("Reopen the Copilot session before sending.");
        if (loss?.recovery === "next-send") {
          await retryProof();
        } else if (state.kind === "confined" && (await checkEnforcement())) {
          const deadline = performance.now() + sandboxTimeoutMs;
          await refreshProof(deadline);
          while (!canApprove() && active() && !loss) await refreshProof(deadline);
        }
        if (withdrawal) await withdrawal;
        if (!active()) throw new Error("Reopen the Copilot session before sending.");
        const messageId = await session.send(message);
        return { messageId, sandbox: currentState() };
      });
    },
    release() {
      if (!release) {
        stop();
        release = session.disconnect().finally(cleanSetup);
      }
      return release;
    },
  };
}
