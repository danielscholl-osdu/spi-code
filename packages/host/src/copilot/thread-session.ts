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
import {
  agreesWithSandboxDecision,
  buildSandboxConfig,
  type CopilotSandboxState,
  type PreflightInvocation,
  quoteShell,
  runSandboxPreflight,
  type SandboxRuntimePaths,
  type SandboxWorkspace,
  sandboxHostRefusal,
  sandboxRpc,
  sandboxStateIdentity,
  sandboxTimeoutMs,
  sandboxToolList,
  sandboxUnavailable,
} from "./sandbox.js";

export type ThreadSessionOptions = Pick<CreateSessionOptions, "model" | "systemMessage"> & {
  readonly reasoningEffort?: NonNullable<CreateSessionOptions["inference"]>["reasoningEffort"];
  readonly tools?: NonNullable<CreateSessionOptions["tools"]>["definitions"];
  readonly hooks?: NonNullable<CreateSessionOptions["hooks"]>["handlers"];
  readonly resumeId?: string;
  readonly onPermissionRequest: PermissionHandler;
  readonly onPermissionDenied?: PermissionHandler;
};

export interface ThreadCopilotSession {
  readonly sessionId: string;
  readonly sandbox: CopilotSandboxState;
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
): Promise<ThreadCopilotSession> {
  const sandboxConfig = buildSandboxConfig(workspace, runtimePaths.tempPath);
  const customTools = options.tools?.map(({ name }) => name) ?? [];
  const preflights = platform === "darwin" && workspace.clonePath !== undefined;
  let policy = sandboxConfig;
  let state = sandboxUnavailable(
    platform === "darwin" ? "preflight-not-run" : "unsupported-platform",
  );
  let released = false;
  let opening = true;
  let invalidated = false;
  let preflight: PreflightInvocation | undefined;
  let eventEpoch = 0;
  let verifiedEpoch = 0;
  let readsStarted = 0;
  let verifiedRead = 0;
  let proof: ReturnType<typeof sandboxStateIdentity>;
  let withdrawal: Promise<void> | undefined;
  const pendingApprovals = new Set<() => void>();

  const active = () => !released && isCurrent();
  const currentState = () => (active() ? state : sandboxUnavailable("session-released"));
  const hasProof = () => active() && !opening && state.kind === "confined";
  const canApprove = () => hasProof() && verifiedEpoch === eventEpoch;
  const refusePending = () => {
    for (const refuse of pendingApprovals) refuse();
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

    let refuse = () => {};
    const revoked = new Promise<false>((resolve) => {
      refuse = () => resolve(false);
      pendingApprovals.add(refuse);
    });
    try {
      const decision = await Promise.race([
        revoked,
        options.onPermissionRequest(request, invocation),
      ]);
      if (!decision || decision.kind === "reject") return reject;

      const afterDecision = readsStarted;
      const deadline = performance.now() + sandboxTimeoutMs;
      while (hasProof()) {
        if (!(await Promise.race([revoked, refreshProof(deadline)]))) return reject;
        if (canApprove() && verifiedRead > afterDecision) return decision;
      }
      return reject;
    } finally {
      pendingApprovals.delete(refuse);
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
  const hostRefusal = preflights ? await sandboxHostRefusal(client, token) : undefined;
  const session =
    options.resumeId === undefined
      ? await client.createSession(config)
      : await client.resumeSession(options.resumeId, { ...config, continuePendingWork: false });
  let toolListUpdated = false;
  const update = async (params: Parameters<typeof session.rpc.options.update>[0]) => {
    const reply = await sandboxRpc(() => session.rpc.options.update(params));
    if (reply?.success !== true) throw new Error("Copilot declined the session options update.");
  };
  const updateTools = (availableTools: string[]) =>
    update({ tools: { availableTools, filterPrecedence: "excluded" } });
  function stop() {
    released = true;
    proof = undefined;
    refusePending();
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
  function invalidate() {
    const withdraw = !opening && state.kind === "confined";
    invalidated = true;
    proof = undefined;
    preflight = undefined;
    state = sandboxUnavailable("sandbox-not-attested");
    refusePending();
    if (withdraw) withdrawal = updateTools(initialTools).catch(disconnect);
  }

  function observe(event: SessionEvent) {
    if (event.type === "session.shutdown") {
      stop();
      void cleanSetup().catch(() => {});
      return;
    }
    if (!preflights || !active() || invalidated || (!opening && state.kind !== "confined")) return;
    const type: string = event.type;
    if (type !== "sandbox.decision" && type !== "session.sandbox_state_changed") return;
    eventEpoch++;
    const agrees =
      type === "sandbox.decision"
        ? agreesWithSandboxDecision(event.data)
        : sandboxStateIdentity(event.data, policy) !== undefined;
    if (!agrees) invalidate();
    else if (!opening) void refreshProof();
  }

  async function readState(deadline: number) {
    if (invalidated || !active()) return false;
    const reply = await sandboxRpc(() => {
      readsStarted++;
      return session.rpc.sandbox.getState();
    }, deadline - performance.now()).catch(() => undefined);
    if (invalidated || !active()) return false;
    const next = sandboxStateIdentity(reply, policy);
    const mayRecordRevision = toolListUpdated;
    toolListUpdated = false;
    if (
      !next ||
      (proof &&
        (proof.incarnation !== next.incarnation ||
          (proof.revision !== next.revision &&
            !(mayRecordRevision && next.revision > proof.revision))))
    ) {
      invalidate();
      return false;
    }
    proof = next;
    return true;
  }

  async function confirmLatest(deadline: number) {
    do {
      const started = eventEpoch;
      if (!(await readState(deadline))) return false;
      verifiedEpoch = started;
      verifiedRead = readsStarted;
    } while (verifiedEpoch !== eventEpoch);
    return active() && !invalidated;
  }

  let refresh: Promise<boolean> | undefined;
  function refreshProof(deadline = performance.now() + sandboxTimeoutMs): Promise<boolean> {
    if (!active() || invalidated) return Promise.resolve(false);
    refresh ??= Promise.resolve()
      .then(() => confirmLatest(deadline))
      .finally(() => {
        refresh = undefined;
        if (active() && !invalidated && verifiedEpoch !== eventEpoch) void refreshProof(deadline);
      });
    return refresh;
  }

  const confined = { kind: "confined", backend: "seatbelt" } as const;
  async function prove(deadline: number) {
    let grant: { path: string; contents: string };
    try {
      setupDir = await mkdtemp(join(runtimePaths.canaryRoot, "shell-"));
      const path = join(await realpath(setupDir), "env.sh");
      const threadTemp = quoteShell(workspace.tempPath);
      const contents = `export TMPDIR=${threadTemp} TMP=${threadTemp} TEMP=${threadTemp}\n`;
      await writeFile(path, contents, { flag: "wx", mode: 0o600 });
      grant = { path, contents };
    } catch {
      if (!invalidated) state = sandboxUnavailable("preflight-failed");
      return;
    }
    if (invalidated || !active()) return;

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
    await update({
      tools: {
        availableTools: [...initialTools, "builtin:bash"],
        filterPrecedence: "excluded",
        shell: { initScripts: [{ path: grant.path, shell: "bash" }] },
      },
      permissions: { sandbox: policy },
    });
    if (!(await readState(deadline))) return;
    const initialized = await sandboxRpc(
      () => session.rpc.tools.initializeAndValidate(),
      deadline - performance.now(),
    ).catch(() => undefined);
    if (invalidated || !active()) return;
    const failure =
      initialized && typeof initialized === "object" && !Array.isArray(initialized)
        ? await runSandboxPreflight(session, workspace, policy, grant, (invocation) => {
            preflight = invalidated ? undefined : invocation;
          })
        : "preflight-failed";
    if (invalidated || !active()) return;
    if (failure) {
      state = sandboxUnavailable(failure);
      return;
    }
    if (!(await readState(deadline))) return;

    await updateTools(sandboxToolList(customTools, confined, workspace));
    toolListUpdated = true;
    return true;
  }

  try {
    if (hostRefusal && !invalidated) state = hostRefusal;
    if (preflights && !hostRefusal && !invalidated) {
      const deadline = performance.now() + sandboxTimeoutMs;
      if (await prove(deadline)) {
        let verified: boolean;
        do {
          verified = await confirmLatest(deadline);
        } while (verified && verifiedEpoch !== eventEpoch);
        if (verified && active() && !invalidated) state = confined;
      }
    }
    if (state.kind !== "confined") await updateTools(initialTools);
    opening = false;
  } catch (error) {
    await disconnect();
    throw error;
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
        if (state.kind === "confined") {
          const status = await sandboxRpc(() => session.rpc.sandbox.getEnforcementStatus()).catch(
            () => undefined,
          );
          if (status?.blocked !== false) invalidate();
          else {
            const deadline = performance.now() + sandboxTimeoutMs;
            await refreshProof(deadline);
            while (!canApprove() && active() && !invalidated) await refreshProof(deadline);
          }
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
