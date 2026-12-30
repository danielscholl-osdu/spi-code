// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  CopilotClient,
  CopilotSession,
  CreateSessionOptions,
  MessageOptions,
  PermissionHandler,
  PermissionRequest,
  SandboxConfig,
  SessionEvent,
} from "@microsoft/copilot-sdk";
import type { FusionTier } from "@spi-code/contracts";
import type { ApprovalCheck } from "@spi-code/threads";
import { resolveRuntimePath } from "./runtime.js";
import { openWithin } from "./runtime-open.js";
import {
  agreesWithSandboxDecision,
  buildSandboxConfig,
  buildWindowsSandboxConfig,
  type CopilotSandboxState,
  canonicalSandboxWorkspace,
  checkSandboxState,
  checkWindowsTempIsolation,
  isPlainWindowsPath,
  nativeSandboxRealpath,
  type PreflightInvocation,
  quoteShell,
  runSandboxPreflight,
  runWindowsSandboxPreflight,
  type SandboxRuntimePaths,
  SandboxTimeout,
  type SandboxWorkspace,
  sandboxBackend,
  sandboxFailureMessage,
  sandboxHostRefusal,
  sandboxRpc,
  sandboxTimeoutMs,
  sandboxToolList,
  sandboxUnavailable,
  type WindowsConfinedReport,
  windowsSandboxHostRefusal,
  windowsShell,
} from "./sandbox.js";
import {
  checkWindowsTurnCompiles,
  type WindowsCompileBaseline,
  WindowsCompileDeadline,
} from "./windows-policy.js";

export type CheckedPermissionHandler = (
  ...args: [...Parameters<PermissionHandler>, check?: ApprovalCheck]
) => ReturnType<PermissionHandler>;

type SandboxRecovery = "next-send" | "reopen" | "new-thread";
type ProofLoss = { cause: string; recovery: SandboxRecovery };
const openingProofMs = sandboxTimeoutMs / 2;
const windowsProofMs = 32_000;
const withdrawToolsMs = 500;
const maxFailedReproofs = 3;

// A reopen proves the same session again. A new thread is a new session, needed when the session's
// own folder keeps what refused the proof.
const needsNewProof = (recovery?: SandboxRecovery) =>
  recovery === "reopen" || recovery === "new-thread";

export function sandboxRecoveryMessage(cause: string, recovery?: SandboxRecovery): string {
  if (recovery === "new-thread")
    return `${cause} This Copilot session keeps that policy, so reopening this thread would fail the same way. Start a new thread to work confined.`;
  if (recovery === "reopen")
    return `${cause} Leave and reopen this thread to check confinement before the next send.`;
  if (recovery === "next-send") return `${cause} The next send will check confinement again.`;
  return cause;
}

class SandboxProofBlocked extends Error {
  override name = "SandboxProofBlocked";

  constructor(cause: string, recovery?: SandboxRecovery) {
    super(sandboxRecoveryMessage(cause, recovery), { cause: recovery });
  }
}

export function isSandboxProofBlocked(
  error: unknown,
): error is Error & { cause?: SandboxRecovery } {
  return (
    error instanceof Error &&
    error.name === "SandboxProofBlocked" &&
    (error.cause === undefined ||
      error.cause === "next-send" ||
      error.cause === "reopen" ||
      error.cause === "new-thread")
  );
}

export type ThreadSessionOptions = Pick<CreateSessionOptions, "model" | "systemMessage"> & {
  /** Whether this thread has a turn under way, from before it opens or sends until it ends. */
  readonly running?: () => boolean;
  readonly reasoningEffort?: NonNullable<CreateSessionOptions["inference"]>["reasoningEffort"];
  readonly fusionTier?: FusionTier;
  readonly tools?: NonNullable<CreateSessionOptions["tools"]>["definitions"];
  readonly hooks?: NonNullable<CreateSessionOptions["hooks"]>["handlers"];
  readonly resumeId?: string;
  readonly onPermissionRequest: CheckedPermissionHandler;
  readonly onPermissionDenied?: PermissionHandler;
  readonly skipSandboxProof?: boolean;
  readonly sandboxRetry?: { failures: number; interrupted?: boolean };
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
  readonly sandboxFailure?: Error | undefined;
  readonly connected: boolean;
  readonly on: CopilotSession["on"];
  readonly getEvents: CopilotSession["getEvents"];
  readonly abort: CopilotSession["abort"];
  setModel(
    model: string,
    reasoningEffort: ThreadSessionOptions["reasoningEffort"],
    fusionTier?: FusionTier,
  ): Promise<"confirmed" | "not known">;
  send(message: MessageOptions): Promise<{ messageId: string; sandbox: CopilotSandboxState }>;
  /** The GitHub login the session acts as, or undefined when Copilot does not know it. */
  account?(): Promise<string | undefined>;
  /** Set while a send or model change waits for the token gh holds. Ends when GitHub answers. */
  readonly checkingToken?: Promise<void> | undefined;
  /** Unless false, a turn may be under way, so nothing else may stop the client. */
  readonly running?: boolean | undefined;
  /** Whether gh now holds another token than the one this session uses. */
  tokenReplaced?(): Promise<boolean>;
  /** Adds to the run in flight, under the confinement that run already has. */
  steer?(prompt: string): Promise<void>;
  release(): Promise<void>;
}

export async function openSandboxedThread(
  client: CopilotClient,
  openingToken: string,
  requestedWorkspace: SandboxWorkspace,
  runtimePaths: SandboxRuntimePaths,
  options: ThreadSessionOptions,
  isCurrent: () => boolean,
  withCurrentCredential: <T>(
    operation: () => Promise<T>,
    adopt: (token: string) => Promise<string | undefined>,
  ) => Promise<T>,
  platform: NodeJS.Platform = process.platform,
  runtimeSignal?: AbortSignal,
  forceStop: () => Promise<void> = () => client.forceStop(),
): Promise<ThreadCopilotSession> {
  let token = openingToken;
  const backend = sandboxBackend(platform);
  const windows = backend === "process_container";
  const resolvedWorkspace = windows
    ? await canonicalSandboxWorkspace(requestedWorkspace, nativeSandboxRealpath).catch(
        () => undefined,
      )
    : requestedWorkspace;
  const workspace = resolvedWorkspace ?? requestedWorkspace;
  const sandboxConfig = windows
    ? resolvedWorkspace &&
      (await Promise.resolve()
        .then(() =>
          buildWindowsSandboxConfig(
            workspace,
            runtimePaths.tempPath,
            runtimePaths.binaryFolder ?? dirname(dirname(dirname(resolveRuntimePath()))),
          ),
        )
        .catch(() => undefined))
    : buildSandboxConfig(workspace, runtimePaths.tempPath);
  const customTools = options.tools?.map(({ name }) => name) ?? [];
  const preflights =
    backend !== undefined && workspace.clonePath !== undefined && !options.skipSandboxProof;
  let policy: SandboxConfig = sandboxConfig ?? {
    enabled: true,
    allowBypass: false,
    addCurrentWorkingDirectory: false,
    allowDevToolAccess: false,
    allowTempStorage: false,
    auth: { git: false, gh: false },
    userPolicy: {
      capabilities: [],
      filesystem: { readwritePaths: [], readonlyPaths: [], deniedPaths: [] },
      network: { allowOutbound: false, allowLocalNetwork: false },
      seatbelt: { keychainAccess: false },
    },
  };
  let state: CopilotSandboxState = sandboxUnavailable(
    backend ? "preflight-not-run" : "unsupported-platform",
  );
  let released = false;
  let opening = true;
  let loss: ProofLoss | undefined;
  const retry: NonNullable<ThreadSessionOptions["sandboxRetry"]> = options.sandboxRetry ?? {
    failures: 0,
  };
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
  const idleScans = new Set<Promise<void>>();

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
      (!windows ||
        (!("requestSandboxPermissive" in request && request.requestSandboxPermissive) &&
          !("sandboxPathGrant" in request && request.sandboxPathGrant !== undefined))) &&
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
    let accept: () => boolean | "decide again" = () => true;
    const check: ApprovalCheck = {
      signal: approval.signal,
      onConfirmed: (confirmed) => {
        accept = confirmed;
      },
    };
    const revoked = new Promise<false>((resolve) => {
      approval.signal.addEventListener("abort", () => resolve(false), { once: true });
    });
    const decide = async (asked: PermissionRequest = request) =>
      Promise.race([revoked, options.onPermissionRequest(asked, invocation, check)]);
    try {
      let decision = await decide();
      if (!decision || decision.kind === "reject") return reject;

      let afterDecision = readsStarted;
      let deadline = performance.now() + sandboxTimeoutMs;
      while (hasProof()) {
        if (!(await Promise.race([revoked, refreshProof(deadline)]))) return reject;
        if (canApprove() && !approval.signal.aborted && verifiedRead > afterDecision) {
          if (windows && !(await Promise.race([revoked, checkTurnCompiles(deadline)])))
            return reject;
          if (!canApprove() || approval.signal.aborted) continue;
          const accepted = accept();
          if (accepted !== "decide again") return accepted ? decision : reject;
          // Supervised held this, so the operator answers even if it is off again by now.
          decision = await decide({ ...request, managedApprovalRequired: true });
          if (!decision || decision.kind === "reject") return reject;
          afterDecision = readsStarted;
          deadline = performance.now() + sandboxTimeoutMs;
        }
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
  const model = options.model ?? "auto";
  const fusionTier = model === "auto" ? options.fusionTier : undefined;
  const config: CreateSessionOptions = {
    model,
    ...(model === "auto" || options.reasoningEffort === undefined
      ? {}
      : { inference: { reasoningEffort: options.reasoningEffort } }),
    ...(options.systemMessage ? { systemMessage: options.systemMessage } : {}),
    // Copilot can edit the worktree unseen, and a hook file there would run a command.
    hooks: {
      enableRepositoryHooks: false,
      ...(options.hooks ? { handlers: options.hooks } : {}),
    },
    tools: {
      ...(options.tools ? { definitions: options.tools } : {}),
      availableTools: initialTools,
      search: { enabled: false },
    },
    github: { token, telemetryEnabled: false, ...(fusionTier ? { capi: { fusionTier } } : {}) },
    workingDirectory: workspace.worktreePath ?? workspace.clonePath ?? workspace.tempPath,
    enableConfigDiscovery: false,
    events: { streaming: true, onEvent: observe },
    permissions: { sandbox: policy, onRequest: permission },
  };
  const { resumeId } = options;
  const create = () => client.createSession(config);
  const session =
    resumeId === undefined
      ? await openWithin("session creation", create, runtimeSignal)
      : await openWithin(
          "session resume",
          () => client.resumeSession(resumeId, { ...config, continuePendingWork: false }),
          runtimeSignal,
        );
  const switchModel = (
    modelId: string,
    reasoningEffort: ThreadSessionOptions["reasoningEffort"],
    tier?: FusionTier,
  ) =>
    session.rpc.model.switchTo({
      modelId,
      reasoningEffort: modelId === "auto" ? null : (reasoningEffort ?? null),
      ...(modelId === "auto" ? (tier ? { fusionTier: tier } : { autoTier: null }) : {}),
      requireAvailable: true,
    });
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
  let stopped = () => {};
  const stopping = new Promise<void>((resolve) => {
    stopped = resolve;
  });
  function stop() {
    released = true;
    proof = undefined;
    stopped();
    refusePending("The Copilot session closed before the approval could run.");
  }
  let release: Promise<void> | undefined;
  const disconnect = () => {
    stop();
    release ??= sandboxRpc(() => session.disconnect(), 700)
      .catch(() => sandboxRpc(forceStop).catch(() => {}))
      .then(() => cleanSetup().catch(() => {}));
    return release;
  };
  function invalidate(cause: string, recovery: ProofLoss["recovery"] = "reopen") {
    const previous = loss;
    if (previous && (needsNewProof(previous.recovery) || recovery === "next-send")) return;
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

  function failedRead(check: string, error: unknown) {
    const timedOut = error instanceof SandboxTimeout || error instanceof WindowsCompileDeadline;
    if (active()) invalidate(`The ${check} ${timedOut ? "timed out" : "failed"}.`, "next-send");
  }

  async function readSandbox<T>(read: () => Promise<T>, check: string, timeout?: number) {
    try {
      return { value: await sandboxRpc(read, timeout) };
    } catch (error) {
      failedRead(check, error);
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
      needsNewProof(loss?.recovery) ||
      (!opening && state.kind !== "confined" && !loss)
    )
      return;
    const type: string = event.type;
    if (type === "session.idle") {
      if (windows && !opening && !loss && state.kind === "confined") {
        const scan: Promise<void> = checkTurnCompiles()
          .then(
            () => {},
            () => {},
          )
          .finally(() => idleScans.delete(scan));
        idleScans.add(scan);
      }
      return;
    }
    if (type !== "sandbox.decision" && type !== "session.sandbox_state_changed") return;
    if (windows && readsStarted === 0) return;
    eventEpoch++;
    let cause: string | undefined;
    if (type === "sandbox.decision") {
      if (!agreesWithSandboxDecision(event.data, backend))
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
    if (!reply || !active() || needsNewProof(getLoss()?.recovery)) return false;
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

  const confined = { kind: "confined", backend: backend ?? "seatbelt" } as const;
  let windowsReport: WindowsConfinedReport | undefined;
  let compileBaseline: WindowsCompileBaseline | undefined;

  // The runtime compiles the policy again for each turn and for its search tools; none of those
  // compiles may grant more than the one the proof checked.
  async function checkTurnCompiles(deadline = performance.now() + sandboxTimeoutMs) {
    if (!active() || loss) return false;
    const baseline = compileBaseline;
    if (!baseline) {
      invalidate("Copilot could not check the compiled sandbox policy.", "next-send");
      return false;
    }
    const scan = await readSandbox(
      () => checkWindowsTurnCompiles(baseline, deadline),
      "compiled sandbox policy check",
      deadline - performance.now(),
    );
    if (!scan || !active()) return false;
    if (scan.value?.contradicts) {
      // A wider compile is the sandbox contradicting the proof, so only a reopen proves again.
      invalidate(scan.value.cause, "reopen");
      return false;
    }
    if (loss) return false;
    if (scan.value) {
      invalidate(scan.value.cause, "next-send");
      return false;
    }
    return true;
  }

  async function waitForIdleScans(deadline: number) {
    if (idleScans.size === 0 || !active()) return true;
    const left = deadline - performance.now();
    if (left <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), left);
    });
    try {
      return (await Promise.race([Promise.all(idleScans), stopping, late])) !== "late";
    } finally {
      clearTimeout(timer);
    }
  }
  async function proofUpdate(operation: () => Promise<void>) {
    try {
      await operation();
      return true;
    } catch (error) {
      if (windows || error instanceof SandboxTimeout) throw error;
      if (active()) invalidate("Copilot could not update the sandbox options.", "next-send");
      return false;
    }
  }

  async function prove(deadline: number) {
    if (!sandboxConfig) return;
    let grant: { path: string; contents: string };
    windowsReport = undefined;
    compileBaseline = undefined;
    try {
      await cleanSetup();
      setupDir = await mkdtemp(join(runtimePaths.canaryRoot, "shell-"));
      const path = windows
        ? join(await nativeSandboxRealpath(setupDir), "granted.txt")
        : join(await realpath(setupDir), "env.sh");
      if (windows && !isPlainWindowsPath(path)) throw new Error("Invalid Windows canary path.");
      const threadTemp = quoteShell(workspace.tempPath);
      const contents = windows
        ? "SPI sandbox read control"
        : `export TMPDIR=${threadTemp} TMP=${threadTemp} TEMP=${threadTemp}\n`;
      await writeFile(path, contents, { flag: "wx", mode: 0o600 });
      grant = { path, contents };
    } catch {
      if (!loss) state = sandboxUnavailable("preflight-failed");
      return;
    }
    if (loss || !active()) return;

    const filesystem = sandboxConfig.userPolicy?.filesystem;
    // Copilot grants its own research folder to built-in tools before asking the host.
    const research =
      backend === "seatbelt" && runtimePaths.sessionState
        ? join(runtimePaths.sessionState, session.sessionId, "research")
        : undefined;
    policy = {
      ...sandboxConfig,
      userPolicy: {
        ...sandboxConfig.userPolicy,
        filesystem: {
          ...filesystem,
          readonlyPaths: [...(filesystem?.readonlyPaths ?? []), grant.path],
          ...(research ? { deniedPaths: [...(filesystem?.deniedPaths ?? []), research] } : {}),
        },
      },
    } satisfies SandboxConfig;
    proof = undefined;
    if (
      !(await proofUpdate(() =>
        update(
          {
            tools: {
              availableTools: [...initialTools, windows ? "builtin:powershell" : "builtin:bash"],
              filterPrecedence: "excluded",
              shell: windows
                ? windowsShell
                : { initScripts: [{ path: grant.path, shell: "bash" }] },
            },
            permissions: { sandbox: policy },
          },
          deadline,
        ),
      ))
    )
      return;
    if (!(await readState(deadline))) return;
    const initialized = await sandboxRpc(
      () => session.rpc.tools.initializeAndValidate(),
      deadline - performance.now(),
    ).catch(() => undefined);
    if (loss || !active()) return;
    const authorize = (invocation: PreflightInvocation | undefined) => {
      preflight = loss ? undefined : invocation;
    };
    const failure =
      initialized && typeof initialized === "object" && !Array.isArray(initialized)
        ? windows
          ? await proveWindows(grant, authorize, deadline)
          : await runSandboxPreflight(session, workspace, policy, grant, authorize, deadline)
        : "preflight-failed";
    if (loss || !active()) return;
    if (failure) {
      state = sandboxUnavailable(failure);
      return;
    }
    if (!(await readState(deadline))) return;

    publishing = true;
    try {
      if (
        !(await proofUpdate(() =>
          updateTools(sandboxToolList(customTools, confined, workspace), deadline),
        ))
      )
        return;
      toolListUpdated = true;
    } finally {
      publishing = false;
    }
    return true;
  }

  async function proveWindows(
    grant: { path: string; contents: string },
    authorize: (invocation: PreflightInvocation | undefined) => void,
    deadline: number,
  ) {
    const listed = await sandboxRpc(
      () => session.rpc.tools.getCurrentMetadata(),
      deadline - performance.now(),
    ).catch(() => undefined);
    if (
      loss ||
      !active() ||
      !Array.isArray(listed?.tools) ||
      listed.tools.filter((tool) => tool?.name === "powershell").length !== 1
    )
      return "preflight-failed";
    return runWindowsSandboxPreflight(
      session,
      workspace,
      policy,
      grant,
      authorize,
      deadline,
      async (paths) => {
        let probe: PreflightInvocation | undefined;
        let closing = false;
        let readingState = false;
        let contradiction = false;
        let identity: { incarnation: number; revision: number } | undefined;
        const pending = client.createSession({
          model: config.model ?? "auto",
          workingDirectory: workspace.worktreePath ?? workspace.clonePath ?? workspace.tempPath,
          enableConfigDiscovery: false,
          github: { token, telemetryEnabled: false },
          tools: { availableTools: [] },
          events: {
            onEvent: (event) => {
              if (!readingState) return;
              const type: string = event.type;
              if (type === "sandbox.decision" && !agreesWithSandboxDecision(event.data, backend))
                contradiction = true;
              if (type === "session.sandbox_state_changed") {
                const state = checkSandboxState(event.data, policy);
                if (
                  "cause" in state ||
                  (identity &&
                    (state.identity.incarnation !== identity.incarnation ||
                      state.identity.revision !== identity.revision))
                )
                  contradiction = true;
              }
            },
          },
          permissions: {
            sandbox: policy,
            onRequest: (request) => ({
              kind:
                !closing &&
                !contradiction &&
                active() &&
                !loss &&
                probe &&
                request.kind === "shell" &&
                request.toolCallId === probe.id &&
                request.fullCommandText === probe.command &&
                !request.managedApprovalRequired &&
                !request.requestSandboxBypass &&
                !("requestSandboxPermissive" in request && request.requestSandboxPermissive) &&
                !("sandboxPathGrant" in request && request.sandboxPathGrant !== undefined)
                  ? "approve-once"
                  : "reject",
            }),
          },
        });
        try {
          const other = await sandboxRpc(() => pending, deadline - performance.now());
          const updated = await sandboxRpc(
            () =>
              other.rpc.options.update({
                tools: {
                  availableTools: ["builtin:powershell"],
                  filterPrecedence: "excluded",
                  shell: windowsShell,
                },
              }),
            deadline - performance.now(),
          );
          if (updated?.success !== true) return false;
          await sandboxRpc(
            () => other.rpc.tools.initializeAndValidate(),
            deadline - performance.now(),
          );
          const live = await sandboxRpc(() => {
            readingState = true;
            return other.rpc.sandbox.getState();
          }, deadline - performance.now());
          const before = checkSandboxState(live, policy);
          if (contradiction || !("identity" in before)) return false;
          identity = before.identity;
          const isolated = await checkWindowsTempIsolation(
            other,
            paths,
            grant,
            (next) => {
              probe = next;
            },
            deadline,
          );
          if (!isolated) return false;
          const after = checkSandboxState(
            await sandboxRpc(() => other.rpc.sandbox.getState(), deadline - performance.now()),
            policy,
          );
          return (
            !contradiction &&
            "identity" in after &&
            before.identity.incarnation === after.identity.incarnation &&
            before.identity.revision === after.identity.revision
          );
        } finally {
          closing = true;
          const closed = pending.then((other) => other.disconnect()).catch(() => {});
          await sandboxRpc(() => closed, deadline - performance.now()).catch(() => {});
        }
      },
      runtimePaths.packages,
      runtimePaths.sessionState === undefined
        ? undefined
        : {
            sessionDir: join(runtimePaths.sessionState, session.sessionId),
            report: (report, baseline) => {
              windowsReport = report;
              compileBaseline = baseline;
            },
            refuseEarlier: (cause) => {
              if (active()) invalidate(cause, "new-thread");
            },
          },
    );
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

  function recordFailure(
    failure: Extract<CopilotSandboxState, { kind: "not-confined" }>,
    count: boolean,
  ) {
    const recovery =
      loss?.recovery ??
      (failure.reason === "unsupported-host" || failure.reason === "unsupported-windows-host"
        ? undefined
        : failure.reason === "preflight-failed"
          ? "next-send"
          : "reopen");
    if (recovery === "next-send" && count && ++retry.failures >= maxFailedReproofs) {
      const detail = `${sandboxFailureMessage(failure)} Three attempts to check confinement failed.`;
      state = { ...failure, detail };
      loss = { cause: detail, recovery: "reopen" };
    } else if (recovery) {
      loss ??= { cause: sandboxFailureMessage(failure), recovery };
    }
  }

  async function openProof(deadline: number, beforeSend = false) {
    try {
      if (preflights && !sandboxConfig) state = sandboxUnavailable("preflight-failed");
      if (preflights && sandboxConfig && !loss) {
        const proofDeadline = deadline - withdrawToolsMs;
        let hostCheckUnanswered = false;
        const refusal = windows
          ? await windowsSandboxHostRefusal(
              client,
              token,
              platform,
              proofDeadline - performance.now(),
              !!sandboxConfig?.userPolicy?.filesystem?.enumeratePaths?.length,
              () => {
                hostCheckUnanswered = true;
              },
            )
          : await sandboxHostRefusal(client, token, proofDeadline - performance.now()).catch(
              (error: unknown) => failedRead("sandbox host support check", error),
            );
        if (refusal && !getLoss()) {
          state = refusal;
          if (hostCheckUnanswered)
            loss = { cause: sandboxFailureMessage(refusal), recovery: "next-send" };
        }
        if (!refusal && !getLoss() && (await prove(proofDeadline))) {
          if (beforeSend && !getLoss()) await checkEnforcement(proofDeadline);
          let verified: boolean;
          do {
            verified = await confirmLatest(proofDeadline);
          } while (verified && verifiedEpoch !== eventEpoch);
          if (verified && active() && !getLoss()) {
            state = windowsReport ? { ...confined, ...windowsReport } : confined;
            retry.failures = 0;
          }
        }
      }
      if (state.kind !== "confined")
        await updateTools(initialTools, preflights ? deadline : undefined);
    } catch (error) {
      if (!preflights) throw error;
      // A pending update may still change the tool list. Send nothing on this session.
      if (
        state.kind === "not-confined" &&
        (state.reason === "unsupported-host" || state.reason === "unsupported-windows-host") &&
        !getLoss()
      )
        throw new SandboxProofBlocked(sandboxFailureMessage(state));

      const cause =
        error instanceof SandboxTimeout
          ? "The sandbox options update timed out."
          : "Copilot could not confirm the sandbox options update.";
      if (!getLoss() && state.kind === "not-confined" && state.reason !== "preflight-not-run")
        recordFailure(state, false);
      if (!needsNewProof(getLoss()?.recovery)) {
        loss = undefined;
        invalidate(cause, "next-send");
      }
      if (state.kind === "not-confined") recordFailure(state, beforeSend || !!retry.interrupted);
      retry.interrupted = getLoss()?.recovery === "next-send";
      throw new SandboxProofBlocked(getLoss()?.cause ?? cause, getLoss()?.recovery);
    }
    opening = false;
    retry.interrupted = false;
  }

  try {
    if (resumeId !== undefined && options.model === "auto" && !fusionTier) {
      // A cold resume restores a previous routing preference when the new configuration omits it.
      const switched = await openWithin(
        "Fusion routing preference reset",
        () => switchModel(model, undefined),
        runtimeSignal,
      );
      if (switched.deferred || switched.confirmation)
        throw new Error("Copilot did not clear the previous Fusion tier.");
    }
    await openProof(performance.now() + (windows ? windowsProofMs : openingProofMs));
    if (preflights && state.kind === "not-confined") recordFailure(state, false);
  } catch (error) {
    await disconnect();
    throw error;
  }

  let retryAfterOpen = getLoss()?.recovery === "next-send";
  let sandboxFailure: Error | undefined;
  async function retryProof() {
    const deadline =
      performance.now() +
      (windows ? windowsProofMs : retryAfterOpen ? openingProofMs : sandboxTimeoutMs);
    retryAfterOpen = false;
    await Promise.race([withdrawal, stopping]);
    if (!active()) {
      options.onSandboxRetryFailed?.(sandboxUnavailable("session-released"));
      return;
    }
    withdrawal = undefined;
    await refresh;
    if (!active()) {
      options.onSandboxRetryFailed?.(sandboxUnavailable("session-released"));
      return;
    }
    if (loss?.recovery !== "next-send") return;
    opening = true;
    loss = undefined;
    state = sandboxUnavailable("preflight-not-run");
    toolListUpdated = false;
    try {
      await openProof(deadline, true);
    } catch (error) {
      if (isSandboxProofBlocked(error)) sandboxFailure = error;
      await disconnect();
      throw error;
    }
    if (state.kind === "not-confined") {
      const retryLoss = getLoss();
      if (needsNewProof(retryLoss?.recovery)) {
        options.onSandboxLost?.(retryLoss);
      } else if (!active()) {
        options.onSandboxRetryFailed?.(sandboxUnavailable("session-released"));
      } else {
        recordFailure(state, true);
        options.onSandboxRetryFailed?.(state, getLoss()?.recovery);
      }
    }
  }

  const account = async () => (await sandboxRpc(() => session.rpc.gitHubAuth.getStatus())).login;
  let checkingToken: Promise<void> | undefined;
  const endCheck = (check: Promise<void>) => {
    if (checkingToken === check) checkingToken = undefined;
  };
  // The SDK takes any token, so the login it reports afterwards is what shows whose it is.
  async function adopt(next: string) {
    token = next;
    const taken = session.rpc.gitHubAuth.setCredentials({
      credentials: { type: "token", host: "https://github.com", token: next },
    });
    const check: Promise<void> = taken.then(
      () => endCheck(check),
      () => endCheck(check),
    );
    checkingToken = check;
    const answer = await sandboxRpc(() => Promise.race([taken, stopping]));
    return answer?.copilotUserResolved ? account() : undefined;
  }
  function onCurrentToken<T>(operation: () => Promise<T>): Promise<T> {
    const check = Promise.resolve();
    checkingToken = check;
    return withCurrentCredential(() => {
      endCheck(check);
      return operation();
    }, adopt).finally(() => endCheck(check));
  }

  return {
    sessionId: session.sessionId,
    account,
    get checkingToken() {
      return checkingToken;
    },
    get running() {
      return options.running?.();
    },
    get connected() {
      return active();
    },
    get sandbox() {
      return currentState();
    },
    get sandboxRecovery() {
      return active() ? loss?.recovery : undefined;
    },
    get sandboxFailure() {
      return sandboxFailure;
    },
    on: session.on.bind(session),
    getEvents: session.getEvents.bind(session),
    abort: () => (active() ? session.abort() : Promise.resolve()),
    async setModel(model, reasoningEffort, fusionTier) {
      // Copilot may ask GitHub for the models, so a replaced token fails here too.
      const switched = await onCurrentToken(async () => {
        if (!active()) throw new Error("Reopen the Copilot session before sending.");
        return switchModel(model, reasoningEffort, fusionTier);
      });
      if (!switched.deferred && !switched.confirmation) {
        if (switched.modelId === model) return "confirmed";
        if (model === "auto") return "not known";
      }
      throw new Error("Copilot did not confirm the selected model and effort.");
    },
    async send(message) {
      if (!active()) throw new Error("Reopen the Copilot session before sending.");
      return onCurrentToken(async () => {
        if (!active()) throw new Error("Reopen the Copilot session before sending.");
        // Every compile check started before the dispatch must end first, including those a
        // turn ends while this send waits; one that outlasts the deadline is unchecked.
        const scansBy = performance.now() + sandboxTimeoutMs;
        const waitForScans = async () => {
          while (idleScans.size > 0 && active()) {
            if (await waitForIdleScans(scansBy)) continue;
            if (active() && state.kind === "confined")
              invalidate("The compiled sandbox policy check timed out.", "next-send");
            return;
          }
        };
        await waitForScans();
        if (loss?.recovery === "next-send") {
          await retryProof();
        } else if (state.kind === "confined" && (await checkEnforcement())) {
          const deadline = performance.now() + sandboxTimeoutMs;
          await refreshProof(deadline);
          while (!canApprove() && active() && !loss) await refreshProof(deadline);
        }
        for (;;) {
          await waitForScans();
          if (withdrawal) {
            const withdrawing = withdrawal;
            await Promise.race([withdrawing, stopping]);
            if (withdrawal === withdrawing) withdrawal = undefined;
          }
          if (!active() || idleScans.size === 0 || performance.now() >= scansBy) break;
        }
        if (!active()) throw new Error("Reopen the Copilot session before sending.");
        const messageId = await session.send(message);
        return { messageId, sandbox: currentState() };
      });
    },
    async steer(prompt) {
      if (!active()) throw new Error("Reopen the Copilot session before sending.");
      await session.send({ prompt, mode: "immediate" });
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
