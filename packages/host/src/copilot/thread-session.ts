// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  CopilotClient,
  CopilotSession,
  CreateSessionOptions,
  MessageOptions,
  PermissionHandler,
} from "@microsoft/copilot-sdk";
import {
  buildSandboxConfig,
  type CopilotSandboxState,
  type PreflightInvocation,
  quoteShell,
  runSandboxPreflight,
  type SandboxRuntimePaths,
  type SandboxWorkspace,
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
  let state = sandboxUnavailable(
    platform === "darwin" ? "preflight-not-run" : "unsupported-platform",
  );
  let released = false;
  let preflight: PreflightInvocation | undefined;

  const currentState = () =>
    released || !isCurrent() ? sandboxUnavailable("session-released") : state;
  const permission: PermissionHandler = async (request, invocation) => {
    const deny = async () => {
      await options.onPermissionDenied?.(request, invocation);
      return { kind: "reject" } as const;
    };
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
    if (released || !isCurrent()) return { kind: "reject" };
    if (
      (request.kind === "read" && (!workspace.clonePath || state.kind !== "confined")) ||
      ((request.kind === "shell" || request.kind === "write") &&
        (!workspace.worktreePath || state.kind !== "confined"))
    ) {
      return deny();
    }
    return options.onPermissionRequest(request, invocation);
  };

  const preflights = platform === "darwin" && workspace.clonePath !== undefined;
  const initialTools = sandboxToolList(customTools, state, workspace);
  if (preflights) initialTools.push("builtin:bash");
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
    github: { token },
    workingDirectory: workspace.worktreePath ?? workspace.clonePath ?? workspace.tempPath,
    enableConfigDiscovery: false,
    events: { streaming: true },
    permissions: { sandbox: sandboxConfig, onRequest: permission },
  };
  let setupDir: string | undefined;
  const cleanSetup = () =>
    setupDir ? rm(setupDir, { recursive: true, force: true }) : Promise.resolve();
  const session =
    options.resumeId === undefined
      ? await client.createSession(config)
      : await client.resumeSession(options.resumeId, { ...config, continuePendingWork: false });
  const unsubscribe = session.on("session.shutdown", () => {
    released = true;
    void cleanSetup().catch(() => {});
  });
  const updateTools = (availableTools: string[]) =>
    session.rpc.options.update({ tools: { availableTools, filterPrecedence: "excluded" } });
  try {
    if (preflights) {
      try {
        setupDir = await mkdtemp(join(runtimePaths.canaryRoot, "shell-"));
        const script = join(setupDir, "env.sh");
        const threadTemp = quoteShell(workspace.tempPath);
        await writeFile(
          script,
          `export TMPDIR=${threadTemp} TMP=${threadTemp} TEMP=${threadTemp}\n`,
          {
            flag: "wx",
            mode: 0o600,
          },
        );
        const filesystem = sandboxConfig.userPolicy?.filesystem;
        await session.rpc.options.update({
          tools: {
            availableTools: initialTools,
            filterPrecedence: "excluded",
            shell: { initScripts: [{ path: script, shell: "bash" }] },
          },
          permissions: {
            sandbox: {
              ...sandboxConfig,
              userPolicy: {
                ...sandboxConfig.userPolicy,
                filesystem: {
                  ...filesystem,
                  readonlyPaths: [...(filesystem?.readonlyPaths ?? []), script],
                },
              },
            },
          },
        });
        await session.rpc.tools.initializeAndValidate();
        state = await runSandboxPreflight(
          session,
          runtimePaths.canaryRoot,
          sandboxConfig,
          (invocation) => {
            preflight = invocation;
          },
          platform,
        );
      } catch {
        state = sandboxUnavailable("preflight-failed");
      }
    }
    await updateTools(sandboxToolList(customTools, currentState(), workspace));
  } catch (error) {
    released = true;
    unsubscribe();
    await session.disconnect().catch(() => {});
    await cleanSetup().catch(() => {});
    throw error;
  }

  let release: Promise<void> | undefined;
  return {
    sessionId: session.sessionId,
    get connected() {
      return !released && isCurrent();
    },
    get sandbox() {
      return currentState();
    },
    on: session.on.bind(session),
    getEvents: session.getEvents.bind(session),
    abort: () => (released || !isCurrent() ? Promise.resolve() : session.abort()),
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
      if (released || !isCurrent()) throw new Error("Reopen the Copilot session before sending.");
      return withCurrentCredential(async () => {
        if (released || !isCurrent()) throw new Error("Reopen the Copilot session before sending.");
        if (state.kind === "confined") {
          const status = await Promise.resolve()
            .then(() => session.rpc.sandbox.getEnforcementStatus())
            .catch(() => undefined);
          if (status?.blocked !== false) {
            state = sandboxUnavailable("sandbox-not-attested");
            try {
              await updateTools(sandboxToolList(customTools, state, workspace));
            } catch (error) {
              released = true;
              unsubscribe();
              await session.disconnect().catch(() => {});
              await cleanSetup().catch(() => {});
              throw error;
            }
          }
        }
        if (released || !isCurrent()) throw new Error("Reopen the Copilot session before sending.");
        const messageId = await session.send(message);
        return { messageId, sandbox: currentState() };
      });
    },
    release() {
      if (!release) {
        released = true;
        unsubscribe();
        release = session.disconnect().finally(cleanSetup);
      }
      return release;
    },
  };
}
