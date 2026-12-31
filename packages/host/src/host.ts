// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type FusionTiers,
  type Message,
  PROTOCOL_VERSION,
  parseMessage,
  SweepStatusSchema,
} from "@spi-code/contracts";
import {
  contextFromEnv,
  createContext,
  type Exec,
  factsSchema,
  GraphqlBudget,
} from "@spi-code/core";
import {
  createToolInstaller,
  createWindowsGitInstaller,
  MacGitInstaller,
  type ToolInstaller,
} from "@spi-code/tools";
import { z } from "zod";
import { CopilotRuntime, type RuntimeOptions } from "./copilot/runtime.js";
import { clearStaleWindowsPackages } from "./copilot/windows-packages.js";
import { captureLoginShellPath, LoginPath, mergePaths } from "./env/shell-environment.js";
import { onGhProcess } from "./exec/gh-processes.js";
import { HostExec } from "./exec/host-exec.js";
import { remember, rememberEnvironment } from "./exec/live-redactor.js";
import { attachHostConnections, type HostConnection } from "./process/connections.js";
import {
  type ConversationBackend,
  conversationHandler,
  createConversationBackend,
} from "./process/conversation.js";
import {
  attachHostPort,
  type HostPort,
  type HostRequestQueue,
  type HostRoute,
  type HostRoutes,
  type HostSend,
} from "./process/port.js";
import { WatchRoutes, watchFleet } from "./process/routes.js";
import { probeStore } from "./process/store-probe.js";
import { RolloutSender, rolloutSends } from "./rollout/sender.js";
import { PrivilegedGit } from "./scopes/git.js";
import { ScopeRegistry } from "./scopes/registry.js";
import { windowsConfinementEnabled } from "./scopes/windows-confinement.js";
import { ScopeWorkspaces } from "./scopes/workspace.js";
import { probeCopilotSeat } from "./setup/seat.js";
import { type SetupGit, SetupService } from "./setup/service.js";
import { createKnownServiceStore } from "./store/known-services.js";
import { openStore } from "./store/open.js";
import { createSnapshotStore } from "./store/snapshots.js";
import { createRunStore } from "./store/store.js";
import { SweepService } from "./sweep/service.js";
import { ThreadRoutes } from "./threads/routes.js";

export interface HostOptions {
  storePath: string;
  stub: boolean;
  smoke: boolean;
  parentPort:
    | {
        on(event: "message", listener: (event: HostConnection) => void): unknown;
        postMessage?(message: unknown): void;
      }
    | undefined;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  pid: number;
  lifecycle: Pick<NodeJS.Process, "once" | "exit">;
  probe?: { phase: string; rowId: string; reportPath: string };
}

export function startHost(options: HostOptions) {
  const { storePath, stub, smoke, parentPort, env, platform, pid, lifecycle, probe } = options;
  if (smoke && !stub) throw new Error("Smoke requires the stub model");
  if (!storePath) throw new Error("Host requires an app-data store path");
  if (!parentPort) throw new Error("Host must run inside an Electron utilityProcess");
  onGhProcess((message) => parentPort.postMessage?.(message));
  rememberEnvironment(env);
  const appData = dirname(storePath);
  const threadRuntime = join(appData, "thread-runtime");
  if (platform === "win32") clearStaleWindowsPackages(threadRuntime);
  const managesPackages = platform === "win32" && windowsConfinementEnabled(env);
  const db = openStore(storePath);
  if (probe) probeStore(createRunStore(db), probe.phase, probe.rowId, probe.reportPath);
  const ctx = createContext({
    ...contextFromEnv(env),
    timeStyle: "instant",
    words: "app",
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  function memo<T>(load: () => Promise<T>): () => Promise<T> {
    let value: Promise<T> | undefined;
    return () => {
      value ??= load().catch((error: unknown) => {
        value = undefined;
        throw error;
      });
      return value;
    };
  }
  const loginPath = new LoginPath(captureLoginShellPath, console.error);
  const toolInstaller = memo(() => createToolInstaller(appData));
  const copilotOptions = async (): Promise<RuntimeOptions> => {
    await loginPath.ready();
    return {
      appDataDir: appData,
      get capturedPath() {
        return loginPath.path;
      },
      installer: await toolInstaller(),
    };
  };
  const gitInstaller = memo<SetupGit & { binDir?: () => Promise<string | undefined> }>(async () =>
    platform === "win32" ? createWindowsGitInstaller(appData) : new MacGitInstaller(),
  );
  const resolveExec = memo(async () => {
    const installer = await toolInstaller();
    const git = platform === "win32" ? await gitInstaller() : undefined;
    // On Windows the managed Git resolves through HostExec like gh and glab, read on every call.
    const managed: Pick<ToolInstaller, "binDir"> = {
      binDir: async (tool) => (tool === "git" ? git?.binDir?.() : installer.binDir(tool)),
    };
    await loginPath.ready();
    return new HostExec({
      appData,
      env,
      get capturedPath() {
        return loginPath.path;
      },
      installer: managed,
      ...(git ? { managedTools: ["gh", "glab", "git"] } : {}),
    });
  });
  const exec: Exec = {
    runJSON: async (cmd, args, opts) => {
      if (smoke) throw new Error("External commands are forbidden in smoke mode");
      return (await resolveExec()).runJSON(cmd, args, opts);
    },
    runText: async (cmd, args, opts) => {
      if (smoke) throw new Error("External commands are forbidden in smoke mode");
      return (await resolveExec()).runText(cmd, args, opts);
    },
  };
  const fleet = watchFleet(ctx);
  const knownServices = createKnownServiceStore(db, console.error);
  const scopes = new ScopeRegistry(ctx.fleet.services, knownServices.list(fleet));
  let rollout: RolloutSender | undefined;
  const watch = new WatchRoutes({
    db: () => db,
    fleet,
    ctx,
    appData,
    exec,
    onError: console.error,
    requestSweep: (request) => setup.requestSweep(request),
    sweepProgress: () => setup.progress,
    onResolvedServices: (services) => {
      knownServices.remember(fleet, services);
      scopes.replaceServices(services);
    },
    rolloutPage: () => rollout?.page,
  });
  let sweeps: SweepService | undefined;
  const budget = new GraphqlBudget(ctx.clock);
  // Setup gates Watch: the SweepService writes through watch.sweeper() so commits reach the subscriber.
  const snapshots = createSnapshotStore(db);
  const setup: SetupService = new SetupService({
    hasSnapshot: () => snapshots.latestCursor(fleet) !== undefined,
    stackRepo: ctx.stackRepo,
    exec,
    tools: toolInstaller,
    git: gitInstaller,
    clock: ctx.clock,
    retryPath: () => loginPath.retry(),
    probeSeat: async () => probeCopilotSeat(await copilotOptions()),
    sweepStatus: () => watch.status,
    refreshBudget: async (signal) => {
      const result = await exec.runJSON("gh", ["api", "rate_limit"], { timeoutMs: 5000, signal });
      if (!result.ok) throw new Error("The GitHub API budget query failed.");
      const {
        resources: { graphql },
      } = z
        .object({
          resources: z.object({
            graphql: z.object({ remaining: z.int().nonnegative(), reset: z.int().nonnegative() }),
          }),
        })
        .parse(result.data);
      return SweepStatusSchema.pick({ remaining: true, resetAt: true }).parse({
        remaining: graphql.remaining,
        resetAt: new Date(graphql.reset * 1000).toISOString(),
      });
    },
    createSweep: () => {
      sweeps = new SweepService({
        db,
        fleet: watchFleet(ctx),
        appData,
        ctx,
        exec,
        budget,
        factsSchema,
        ...(ctx.paths.servicesFile
          ? {
              fleetFiles: { services: ctx.paths.servicesFile },
              readFile: (path: string) => readFileSync(path, "utf8"),
            }
          : {}),
        doctor: () => setup.doctor(),
        onError: console.error,
        onProgress: (progress) => watch.publishProgress(progress),
        onStatus: (status) => watch.publishStatus(status),
        createSweeper: watch.sweeper(),
        dispatched: (facts, reads) => threads.dispatched(facts, reads),
        needsRolloutRead: () => rollout?.watched() ?? false,
        onCommitted: (covered, coveredMerge) => {
          threads.afterSweep(covered, coveredMerge);
          rollout?.afterRead(true);
        },
        onScopedCommitted: () => rollout?.afterRead(),
        onPolled: (view) => watch.publishPolled(view),
      });
      return sweeps;
    },
    onError: console.error,
  });
  let activeBackend: ConversationBackend | undefined;
  let connectedPort: HostPort | undefined;
  let handler: ReturnType<typeof conversationHandler> | undefined;
  let stopped = false;
  let closed = false;
  let stopping: Promise<void> | undefined;
  const stopListeners = new Set<() => void>();
  const ports = new Map<HostPort, () => void>();
  let observeTurn: Parameters<typeof createConversationBackend>[2] | undefined;
  let fusionTiers: FusionTiers | undefined;
  const requestQueue: HostRequestQueue = { pending: Promise.resolve() };
  function sendToWindow(message: Message): void {
    const parsed = parseMessage(message);
    if (!parsed.ok) throw new Error("Host generated an invalid message");
    if (!connectedPort) throw new Error("Host port is not connected");
    connectedPort.postMessage(parsed.message);
  }
  const conversation = async (message: Message) => {
    if (!handler) {
      activeBackend ??= await createConversationBackend(
        stub ? { appDataDir: appData, capturedPath: "" } : await copilotOptions(),
        stub,
        (event) => {
          if (!observeTurn) {
            console.error("Tool event has no active turn", event.name, event.outcome);
            return;
          }
          observeTurn(event);
        },
      );
      const backend = activeBackend;
      async function whileRunning<T>(run: () => Promise<T>): Promise<T> {
        if (stopped) throw new Error("Host is stopped");
        let onStop = () => {};
        const stopSignal = new Promise<never>((_resolve, reject) => {
          onStop = () => reject(new Error("Host is stopped"));
          stopListeners.add(onStop);
        });
        try {
          const result = await Promise.race([run(), stopSignal]);
          if (stopped) throw new Error("Host is stopped");
          return result;
        } finally {
          stopListeners.delete(onStop);
        }
      }
      handler = conversationHandler(
        {
          get mode() {
            return backend.mode;
          },
          get generation() {
            return backend.generation;
          },
          models: () =>
            whileRunning(async () => {
              try {
                const catalog = await backend.models();
                fusionTiers = catalog.fusionTiers ?? [];
                return catalog;
              } catch (error) {
                fusionTiers = undefined;
                throw error;
              }
            }),
          turn: (model, prompt, delta) =>
            whileRunning(() =>
              backend.turn(model, prompt, (text) => {
                if (!stopped) delta(text);
              }),
            ),
          endSession: () => {
            if (stopped) throw new Error("Host is stopped");
            backend.endSession();
          },
          reset: () => whileRunning(() => backend.reset()),
        },
        sendToWindow,
      );
    }
    if (stopped) throw new Error("Host is stopped");
    if (message.type === "turn.start") {
      observeTurn = (event) =>
        sendToWindow({
          version: PROTOCOL_VERSION,
          id: message.id,
          kind: "event",
          type: "tool.call",
          payload: { ...event, arguments: {} },
        });
      try {
        await handler(message);
      } finally {
        observeTurn = undefined;
      }
    } else {
      await handler(message);
    }
    if (stopped) throw new Error("Host is stopped");
  };
  let threadRuntimeStopping = false;
  let threadRuntimeInstance: CopilotRuntime | undefined;
  function stopThreadRuntime(): void {
    if (stopped) return;
    threadRuntimeStopping = true;
    void threadRuntimeInstance?.stop().catch(() => {
      console.error("Could not stop the Windows Copilot thread runtime.");
    });
  }
  const threads = new ThreadRoutes({
    db,
    storePath,
    env,
    scopes,
    savedSweep: watch.savedSweep,
    commandPath: async () => {
      if (stub) throw new Error("Commands are unavailable in stub mode.");
      await loginPath.ready();
      const installer = await toolInstaller().catch(() => undefined);
      const bins = await Promise.all(
        ["gh", "glab"].map((tool) => installer?.binDir(tool).catch(() => undefined)),
      );
      return mergePaths(platform, loginPath.path, ...bins);
    },
    requestSweep: () => setup.requestSweep({ now: true }),
    git: memo(async () => {
      if (stub) throw new Error("Threads are unavailable in stub mode.");
      await loginPath.ready();
      return new PrivilegedGit({
        appData,
        get capturedPath() {
          return loginPath.path;
        },
        env,
        ...(platform === "win32"
          ? { managedGitBinDir: async () => (await gitInstaller()).binDir?.() }
          : {}),
      });
    }),
    exec,
    rolloutPage: () => rollout?.page,
    forgeCwd: join(appData, "forge"),
    onCardError: () => console.error("Could not reconcile write cards."),
    workspaces: (git) => new ScopeWorkspaces(git),
    runtime: async (onCredential) => {
      await loginPath.ready();
      const runtime = new CopilotRuntime({
        appDataDir: threadRuntime,
        get capturedPath() {
          return loginPath.path;
        },
        installer: await toolInstaller(),
        env,
        onCredential,
      });
      if (managesPackages) {
        threadRuntimeInstance = runtime;
        if (threadRuntimeStopping) await runtime.stop();
      }
      return runtime;
    },
    fusionTiers: () => fusionTiers,
  });
  threads.start();
  try {
    rollout = new RolloutSender({
      db,
      exec,
      cwd: join(appData, "forge"),
      latest: watch.savedSweep,
      read: async (repos) => sweeps?.rolloutRead(repos),
      now: () => ctx.clock.now(),
      sends: !stub && rolloutSends(env),
      changed: () => watch.publishRollout(),
      notice: (notice) => parentPort.postMessage?.(notice),
      awake: (active) => parentPort.postMessage?.({ type: "rollout-sending", active }),
      onError: console.error,
    });
  } catch (error) {
    console.error("Could not open the rollout.", error);
  }
  const registrations: HostRoutes = {
    ...watch.routes,
    ...setup.routes,
    ...threads.routes,
    "rollout.command": (message: Message, send: HostSend) => {
      if (message.type !== "rollout.command") return;
      const reason = "The rollout could not be opened.";
      send({
        version: PROTOCOL_VERSION,
        id: message.id,
        kind: "response",
        type: "rollout.command.result",
        payload: rollout?.command(message.payload) ?? { ok: false, reason },
      });
    },
    "models.list": Object.assign((message: Message) => conversation(message), { serial: true }),
    "turn.start": Object.assign((message: Message) => conversation(message), { serial: true }),
  };
  const routes: HostRoutes = {};
  for (const [type, route] of Object.entries(registrations)) {
    if (!route) continue;
    const handle: HostRoute = (message, send) => {
      if (stopped || !connectedPort) throw new Error("Host is not connected or is stopped");
      if (message.type === "setup.signin" && message.payload.tool === "gh") fusionTiers = undefined;
      if (
        message.type === "setup.signin" &&
        message.payload.tool === "glab" &&
        message.payload.token
      )
        remember(message.payload.token.trim());
      return route(message, send);
    };
    routes[type as Message["type"]] = Object.assign(
      handle,
      route.serial === undefined ? {} : { serial: route.serial },
    );
  }
  function closeStore() {
    if (closed) return;
    closed = true;
    threads.close();
    db.close();
  }
  function stop(): Promise<void> {
    if (stopping) return stopping;
    stopped = true;
    for (const listener of stopListeners) listener();
    for (const stopPort of ports.values()) stopPort();
    const stoppedSetupAndBackend = setup
      .stop()
      .catch(console.error)
      .then(async () => {
        const backend = activeBackend;
        await backend?.stop();
        await requestQueue.pending;
        if (activeBackend !== backend) await activeBackend?.stop();
      });
    stopping = Promise.allSettled([threads.stop(), rollout?.stop(), stoppedSetupAndBackend])
      .then((results) => {
        const failure = results.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
      })
      .finally(closeStore);
    return stopping;
  }
  lifecycle.once("SIGTERM", () => {
    void stop().then(
      () => lifecycle.exit(0),
      () => {
        console.error("Copilot shutdown failed");
        lifecycle.exit(1);
      },
    );
  });
  attachHostConnections(
    parentPort,
    (port) => {
      if (stopped) {
        port.close();
        console.error("Rejected host connection after stop");
        return;
      }
      threads.disconnect();
      connectedPort = port;
      // A new page has taken the old one's place.
      rollout?.windowGone();
      rollout?.windowBack();
      (port as typeof port & { on(event: "close", listener: () => void): unknown }).on(
        "close",
        () => {
          ports.delete(port);
          if (connectedPort !== port) return;
          threads.disconnect();
          rollout?.windowGone();
        },
      );
      ports.set(port, attachHostPort(port, pid, routes, requestQueue));
      if (smoke) {
        sendToWindow({
          version: PROTOCOL_VERSION,
          id: "smoke-setup",
          kind: "event",
          type: "setup.state",
          payload: {
            tools: [],
            watchReady: true,
            disabledReason: null,
            checkedAt: ctx.clock.now().toISOString(),
          },
        });
      } else setup.connect(sendToWindow);
    },
    console.error,
    managesPackages ? stopThreadRuntime : undefined,
    (here) => (here ? rollout?.windowBack() : rollout?.windowGone()),
  );
  lifecycle.once("exit", () => {
    if (managesPackages) clearStaleWindowsPackages(threadRuntime);
    closeStore();
  });
  return { routes, stop };
}
