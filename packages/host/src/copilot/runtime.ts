// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { accessSync, constants } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import {
  CopilotClient,
  type CopilotClientOptions,
  type CopilotSession,
  type CreateSessionOptions,
  type PermissionHandler,
  RuntimeConnection,
  type SpawnedStdioRuntimeConnection,
  type Tool,
} from "@microsoft/copilot-sdk";
import type { ToolInstaller } from "@spi-code/tools";
import { ghAuthToken } from "../env/shell-environment.js";
import {
  buildManagedToolEnvironment,
  createManagedToolEnvironment,
} from "../env/tool-environment.js";
import { windowsConfinementEnabled } from "../scopes/windows-confinement.js";
import { openWithin, RuntimeOpenTimeout } from "./runtime-open.js";
import {
  canonicalSandboxWorkspace,
  linkWindowsPackages,
  type SandboxWorkspace,
} from "./sandbox.js";
import {
  openSandboxedThread,
  type ThreadCopilotSession,
  type ThreadSessionOptions,
} from "./thread-session.js";
import { unlinkWindowsPackages, windowsPackagesLocal } from "./windows-packages.js";

export type { SandboxWorkspace } from "./sandbox.js";
export type { ThreadCopilotSession, ThreadSessionOptions } from "./thread-session.js";

const ACCOUNT_NOT_CHECKED =
  "GitHub did not say which account the new token belongs to, so nothing was sent. Send again.";
const threadClientIdleMs = 30_000;
const threadDetachMs = 700;
const runtimePingMs = 500;
const runtimeStopMs = 3000;
const quitRuntimeStopMs = 500;
const runtimeForceStopMs = 11_000;

async function withinRuntimeDeadline<T>(
  operation: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T | undefined> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abort = () => {};
  try {
    return await Promise.race([
      operation,
      new Promise<undefined>((resolve) => {
        abort = () => resolve(undefined);
        if (signal?.aborted) return abort();
        signal?.addEventListener("abort", abort, { once: true });
        timeout = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

export type TokenSource = () => Promise<string>;
export type ModelCatalog = Awaited<ReturnType<CopilotClient["rpc"]["models"]["list"]>>;
type AccountQuota = Awaited<ReturnType<CopilotClient["rpc"]["account"]["getQuota"]>>;
export type RuntimeModelCatalog = {
  catalog: ModelCatalog;
  login: string | undefined;
  premium: AccountQuota["quotaSnapshots"][string];
};
const sessionTokens = new WeakMap<
  CopilotSession,
  { initial: ReadonlySet<string>; current: ReadonlySet<string> }
>();

function validateToken(token: string): string {
  if (!token || /[\s\p{Cc}]/u.test(token)) {
    throw new Error(
      "Invalid GitHub credential: expected a non-empty token without whitespace or control characters.",
    );
  }
  return token;
}

function redactError(error: unknown, tokens: ReadonlySet<string>): unknown {
  const seen = new WeakMap<object, unknown>();
  const redact = (value: unknown): unknown => {
    if (typeof value === "string") {
      let text = value;
      for (const token of tokens) {
        if (token) text = text.replaceAll(token, "[redacted]");
      }
      return text;
    }
    if (!value || typeof value !== "object") return value;
    if (seen.has(value)) return seen.get(value);
    if (value instanceof Error) {
      const copy = value instanceof AggregateError ? new AggregateError([], "") : new Error();
      seen.set(value, copy);
      copy.message = String(redact(value.message));
      copy.name = String(redact(value.name));
      if (value.stack !== undefined) copy.stack = String(redact(value.stack));
      if ("cause" in value) copy.cause = redact(value.cause);
      if (value instanceof AggregateError && copy instanceof AggregateError) {
        copy.errors = value.errors.map(redact);
      }
      return copy;
    }
    const copy: unknown[] | Record<string, unknown> = Array.isArray(value) ? [] : {};
    seen.set(value, copy);
    for (const [key, entry] of Object.entries(value)) {
      Object.defineProperty(copy, String(redact(key)), {
        value: redact(entry),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return copy;
  };
  return redact(error);
}

export interface SessionToolSource {
  readonly availableTools: string[];
  readonly tools?: Tool[];
  readonly onPermissionRequest: PermissionHandler;
}

export const stubToolSource: SessionToolSource = {
  availableTools: [],
  onPermissionRequest: () => ({ kind: "denied-interactively-by-user" }),
};

export interface RuntimeOptions {
  readonly appDataDir: string;
  readonly capturedPath: string;
  readonly installer?: Pick<ToolInstaller, "binDir">;
  readonly env?: NodeJS.ProcessEnv;
  readonly cliPath?: string;
  readonly onCredential?: (token: string) => void;
}

export function resolveRuntimePath(): string {
  const platform = `${process.platform}-${process.arch}`;
  const require = createRequire(import.meta.url);
  const root = dirname(require.resolve(`@microsoft/copilot-sdk-${platform}/package.json`));
  const path = unpackRuntimePath(
    join(
      root,
      "prebuilds",
      platform,
      process.platform === "win32" ? "copilot-runtime.exe" : "copilot-runtime",
    ),
  );
  accessSync(path, constants.X_OK);
  return path;
}

export function unpackRuntimePath(path: string): string {
  return path.replace(/([\\/])app\.asar([\\/])/, "$1app.asar.unpacked$2");
}

export async function buildAuthEnvironment(options: RuntimeOptions): Promise<NodeJS.ProcessEnv> {
  return createManagedToolEnvironment({
    appData: options.appDataDir,
    capturedPath: options.capturedPath,
    installer: options.installer ?? { binDir: async () => undefined },
    ...(options.env ? { env: options.env } : {}),
  });
}

export function buildClientOptions(
  options: RuntimeOptions,
  authEnvironment?: NodeJS.ProcessEnv | string,
  runtimeTemp?: string,
): CopilotClientOptions & { runtime: SpawnedStdioRuntimeConnection } {
  const cliPath = options.cliPath ?? resolveRuntimePath();
  if (!isAbsolute(cliPath) || !isAbsolute(options.appDataDir)) {
    throw new Error("Copilot runtime and app data paths must be absolute.");
  }
  const home = join(options.appDataDir, "copilot", "home");
  const homes: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    APPDATA: join(home, "AppData", "Roaming"),
    // The SDK overwrites COPILOT_HOME with baseDirectory when spawning the runtime.
    COPILOT_HOME: join(options.appDataDir, "copilot"),
  };
  const source =
    typeof authEnvironment === "object"
      ? authEnvironment
      : buildManagedToolEnvironment({
          appData: options.appDataDir,
          capturedPath: options.capturedPath,
          toolsDir: authEnvironment ?? "",
          ...(options.env ? { env: options.env } : {}),
        });
  const env: NodeJS.ProcessEnv = {};
  for (const name of [
    "PATH",
    "LANG",
    "LANGUAGE",
    "LC_ALL",
    "LC_CTYPE",
    "LC_MESSAGES",
    "LC_COLLATE",
    "LC_NUMERIC",
    "LC_TIME",
    "LC_MONETARY",
    "SystemRoot",
    "WINDIR",
    "ComSpec",
    "PATHEXT",
  ]) {
    const key = Object.keys(source).find((key) => key.toUpperCase() === name.toUpperCase());
    if (key !== undefined) env[name] = source[key];
  }
  if (runtimeTemp) {
    env.TMPDIR = runtimeTemp;
    env.TMP = runtimeTemp;
    env.TEMP = runtimeTemp;
  }
  Object.assign(env, {
    COPILOT_TELEMETRY_DISABLED: "true",
    COPILOT_AUTO_UPDATE: "false",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GH_PROMPT_DISABLED: "1",
  });
  return {
    runtime: RuntimeConnection.forSpawnedStdio({
      path: cliPath,
      baseDirectory: join(options.appDataDir, "copilot"),
      workingDirectory: options.appDataDir,
      env: { ...env, ...homes },
    }),
    mode: "empty",
    github: { useLoggedInUser: false },
    observability: { logLevel: "none" },
  };
}

export function buildSessionOptions(source: SessionToolSource, model = "auto") {
  return {
    model,
    github: { telemetryEnabled: false },
    events: { streaming: true },
    tools: {
      availableTools: [...source.availableTools],
      ...(source.tools ? { definitions: source.tools } : {}),
    },
    permissions: { onRequest: source.onPermissionRequest },
  } satisfies CreateSessionOptions;
}

export function listModelsWithToken<T>(
  client: { rpc: { models: { list: (options: { gitHubToken: string }) => Promise<T> } } },
  gitHubToken: string,
): Promise<T> {
  validateToken(gitHubToken);
  return client.rpc.models.list({ gitHubToken });
}

type CredentialMode = "client" | "thread";

function confinedHost(): boolean {
  return process.platform === "win32" && windowsConfinementEnabled();
}

function connected(client: CopilotClient): boolean {
  try {
    return client.rpc !== undefined;
  } catch {
    return false;
  }
}

export class CopilotRuntime {
  private client: CopilotClient | undefined;
  private retiringClient: CopilotClient | undefined;
  private disposing: Promise<void> | undefined;
  private readonly shutdown = new AbortController();
  private token: string | undefined;
  private login: string | undefined;
  private mode: CredentialMode | undefined;
  private readonly readToken: (env?: NodeJS.ProcessEnv) => Promise<string>;
  private pending: Promise<unknown> = Promise.resolve();
  private readonly tokens = new Set<string>();
  private readonly threadSessions = new Map<string, ThreadCopilotSession>();
  private readonly openingThreads = new Map<CopilotClient, number>();
  /** Released sessions whose token GitHub has not answered for yet, by session ID. */
  private readonly leaving = new Map<string, Promise<void>>();
  private threadIdleTimer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;
  private packagesLinked = false;
  private linking: Promise<void> | undefined;
  private unlinking: Promise<void> | undefined;

  get clientGeneration(): number {
    return this.generation;
  }

  constructor(
    private readonly options: RuntimeOptions,
    readToken?: TokenSource,
    private readonly source: SessionToolSource = stubToolSource,
    ghRunner: typeof ghAuthToken = ghAuthToken,
  ) {
    this.readToken = async (env) => {
      const token = readToken
        ? await readToken()
        : await ghRunner(env ?? (await buildAuthEnvironment(options)), {
            hostname: "github.com",
            timeoutMs: 5000,
          });
      this.tokens.clear();
      if (this.token) this.tokens.add(this.token);
      this.tokens.add(token);
      const checked = validateToken(token);
      this.options.onCredential?.(checked);
      return checked;
    };
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation, operation).catch((error: unknown) => {
      throw redactError(error, this.tokens);
    });
    this.pending = result;
    return result;
  }

  private get threadRuntimeTemp(): string {
    return join(this.options.appDataDir, "copilot", "runtime-temp");
  }

  private async acquire(
    mode: CredentialMode = this.mode ?? "client",
  ): Promise<{ client: CopilotClient; token: string }> {
    const { signal } = this.shutdown;
    signal.throwIfAborted();
    const env = await buildAuthEnvironment(this.options);
    const token = await this.readToken(env);
    signal.throwIfAborted();
    validateToken(token);
    // A thread session takes a new token itself, once `sameAccount` can say whose it is.
    if (
      this.client &&
      this.mode === mode &&
      (token === this.token || (mode === "thread" && this.login)) &&
      connected(this.client)
    ) {
      return { client: this.client, token };
    }
    await this.disposeClient();
    const runtimeTemp = mode === "thread" ? this.threadRuntimeTemp : undefined;
    if (runtimeTemp) await mkdir(runtimeTemp, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    const config = buildClientOptions(this.options, env, runtimeTemp);
    if (mode === "client") config.github = { ...config.github, token };
    const client = new CopilotClient(config);
    this.client = client;
    try {
      await openWithin("runtime startup", () => client.start(), signal);
      signal.throwIfAborted();
    } catch (error) {
      return this.failedOpen(error, "Copilot startup failed.");
    }
    this.mode = mode;
    this.token = token;
    this.generation++;
    return { client, token };
  }

  /** Whether a login shows that `token` belongs to the account this client's threads use. */
  private sameAccount(token: string, login: string | undefined): boolean {
    if (token !== this.token && (!login || login !== this.login)) return false;
    this.token = token;
    this.login ??= login;
    return true;
  }

  private retireAccount(client: CopilotClient): Promise<void> {
    return this.serialize(async () => {
      if (this.client === client) await this.disposeClient();
    });
  }

  private async failedOpen(error: unknown, message: string): Promise<never> {
    try {
      if (!this.shutdown.signal.aborted)
        await this.disposeClient(error instanceof RuntimeOpenTimeout);
    } catch (shutdownError) {
      throw new AggregateError(
        [error, shutdownError],
        error instanceof RuntimeOpenTimeout ? error.message : message,
      );
    }
    throw error;
  }

  private async openSession<T>(operation: () => Promise<T>, transient = false): Promise<T> {
    try {
      const session = await operation();
      this.shutdown.signal.throwIfAborted();
      return session;
    } catch (error) {
      if (!transient && error instanceof RuntimeOpenTimeout)
        return this.failedOpen(error, error.message);
      throw error;
    }
  }

  start(): Promise<void> {
    return this.serialize(async () => {
      await this.acquire();
    });
  }

  listModels(): Promise<ModelCatalog> {
    return this.serialize(async () => {
      const { client, token } = await this.acquire();
      return listModelsWithToken(client, token);
    });
  }

  listModelCatalog(): Promise<RuntimeModelCatalog> {
    return this.serialize(async () => {
      const { client, token } = await this.acquire();
      const [catalog, account, quota] = await Promise.all([
        listModelsWithToken(client, token),
        client.getAuthStatus().catch(() => undefined),
        client.rpc.account.getQuota({ gitHubToken: token }).catch(() => undefined),
      ]);
      return {
        catalog,
        login: account?.login,
        premium: quota?.quotaSnapshots.premium_interactions,
      };
    });
  }

  createSession(model = "auto"): Promise<CopilotSession> {
    return this.serialize(async () => {
      const { client } = await this.acquire("client");
      const session = await this.openSession(() =>
        openWithin(
          "session creation",
          () => client.createSession(buildSessionOptions(this.source, model)),
          this.shutdown.signal,
        ),
      );
      sessionTokens.set(session, { initial: new Set(this.tokens), current: this.tokens });
      return session;
    });
  }

  private async detachThread(
    thread: ThreadCopilotSession,
    reopenClient?: CopilotClient,
  ): Promise<void> {
    const { client } = this;
    const checked = thread.checkingToken;
    const detach = () =>
      withinRuntimeDeadline(
        Promise.resolve()
          .then(() => thread.release())
          .then(
            () => true,
            () => false,
          ),
        threadDetachMs,
      );
    const detached = await detach();
    if (detached === undefined && checked && client && this.hasRunningTurn(client)) {
      // Copilot ends a session only after its token check, so a running turn keeps the client.
      const left = checked
        .then(detach)
        .then((ended) =>
          ended === undefined
            ? this.serialize(async () => {
                if (this.client === client) await this.disposeClient(true);
              })
            : undefined,
        )
        .catch(() => console.error("Copilot runtime shutdown failed."))
        .finally(() => this.leaving.delete(thread.sessionId));
      this.leaving.set(thread.sessionId, left);
    } else if (detached === undefined) {
      await this.disposeClient(true);
    } else if (!detached && reopenClient) {
      // Ping the existing transport. CopilotClient.ping() can start a process.
      const alive = await withinRuntimeDeadline(
        Promise.resolve()
          .then(() => reopenClient.rpc.ping({}))
          .then(
            () => true,
            () => false,
          ),
        runtimePingMs,
      );
      if (!alive) await this.disposeClient(true);
    }
  }

  openThreadSession(
    workspace: SandboxWorkspace,
    options: ThreadSessionOptions,
  ): Promise<ThreadCopilotSession> {
    return this.openThread(workspace, options);
  }

  private async openThread(
    workspace: SandboxWorkspace,
    options: ThreadSessionOptions,
  ): Promise<ThreadCopilotSession> {
    const canonical = await canonicalSandboxWorkspace(workspace);
    const canaryRoot = join(this.options.appDataDir, "sandbox-checks");
    await mkdir(canaryRoot, { recursive: true, mode: 0o700 });
    const confined = confinedHost();
    const prepare = () =>
      this.serialize(async () => {
        let { client, token } = await this.acquire("thread");
        clearTimeout(this.threadIdleTimer);
        if (options.resumeId !== undefined) {
          const previous = this.threadSessions.get(options.resumeId);
          this.threadSessions.delete(options.resumeId);
          if (previous) {
            await this.detachThread(previous, client);
            ({ client, token } = await this.acquire("thread"));
          }
          const leaving = this.leaving.get(options.resumeId);
          if (leaving) {
            if (this.hasRunningTurn(client)) return { leaving };
            await this.disposeClient(true);
            ({ client, token } = await this.acquire("thread"));
          }
        }
        this.openingThreads.set(client, (this.openingThreads.get(client) ?? 0) + 1);
        try {
          const packages = confined ? await this.linkPackages() : undefined;
          return { client, packages, token };
        } catch (error) {
          this.finishThreadOpen(client);
          throw error;
        }
      });
    let prepared: Exclude<Awaited<ReturnType<typeof prepare>>, { leaving: Promise<void> }>;
    try {
      let next = await prepare();
      while ("leaving" in next) {
        const { leaving } = next;
        await openWithin("session resume", () => leaving, this.shutdown.signal);
        next = await prepare();
      }
      prepared = next;
    } catch (error) {
      let cleanupError: unknown;
      if (confined && this.client && !this.shutdown.signal.aborted)
        cleanupError = await this.unlinkWhenIdle(this.client).catch((failure: unknown) => failure);
      if (cleanupError)
        throw new AggregateError([error, cleanupError], "Copilot session cleanup failed.");
      throw error;
    }
    const { client, token } = prepared;
    const credentials = new Set([token]);
    let held: string | undefined = token;
    let released = false;
    let opened: ThreadCopilotSession | undefined;
    let registered = false;
    const otherAccount = new Error("The GitHub account changed while the session opened.");
    // A forced stop retires the client through the runtime, so its Packages link goes with it.
    const forceStop = async () => {
      if (options.transient) {
        console.error("Could not disconnect the rollout's Copilot report session.");
        return;
      }
      if (opened && this.threadSessions.get(opened.sessionId) === opened)
        this.threadSessions.delete(opened.sessionId);
      if (this.client === client) await this.disposeClient(true);
      else await client.forceStop();
    };
    try {
      opened = await this.openSession(
        () =>
          openSandboxedThread(
            client,
            token,
            canonical,
            {
              canaryRoot,
              tempPath: this.threadRuntimeTemp,
              sessionState: join(this.options.appDataDir, "copilot", "session-state"),
              ...(prepared.packages ? { packages: prepared.packages } : {}),
            },
            options,
            () => !released && this.client === client && connected(client),
            (operation, adopt) =>
              this.serialize(() => this.acquire("thread"))
                .then(async (current) => {
                  if (!released && current.client === client && current.token !== held) {
                    credentials.add(current.token);
                    held = undefined;
                    const login = await adopt(current.token).catch(() => undefined);
                    if (this.client === client) {
                      if (!login) throw new Error(ACCOUNT_NOT_CHECKED);
                      if (this.sameAccount(current.token, login)) held = current.token;
                      else await this.retireAccount(client);
                    }
                  }
                  return operation();
                })
                .catch((error: unknown) => {
                  throw redactError(error, credentials);
                }),
            process.platform,
            this.shutdown.signal,
            confined || options.transient ? forceStop : undefined,
          ),
        options.transient,
      );
      const login = await opened.account?.().catch(() => undefined);
      this.shutdown.signal.throwIfAborted();
      if (this.client !== client || !connected(client))
        throw new Error("Copilot session opening was interrupted.");
      if (!this.sameAccount(token, login)) throw otherAccount;
      this.threadSessions.set(opened.sessionId, opened);
      registered = true;
      this.finishThreadOpen(client);
    } catch (error) {
      let cleanupError: unknown;
      if (opened && !registered) {
        cleanupError = await opened.release().catch((failure: unknown) => failure);
      }
      if (!registered) this.finishThreadOpen(client);
      if (confined && this.client === client && !this.shutdown.signal.aborted) {
        cleanupError ??= await this.unlinkWhenIdle(client).catch((failure: unknown) => failure);
      }
      if (error === otherAccount) {
        await this.retireAccount(client);
        return this.openThread(workspace, options);
      }
      throw redactError(
        cleanupError
          ? new AggregateError([error, cleanupError], "Copilot session cleanup failed.")
          : error,
        credentials,
      );
    }
    const thread = opened;
    const tokens = this.tokens;
    return {
      sessionId: thread.sessionId,
      tokenReplaced: () =>
        this.serialize(() => this.readToken()).then(
          (current) => current !== held,
          () => false,
        ),
      get checkingToken() {
        return thread.checkingToken;
      },
      get connected() {
        return thread.connected;
      },
      get sandbox() {
        return thread.sandbox;
      },
      get sandboxRecovery() {
        return thread.sandboxRecovery;
      },
      get sandboxFailure() {
        const failure = redactError(thread.sandboxFailure, new Set([...tokens, ...credentials]));
        return failure instanceof Error ? failure : undefined;
      },
      on: thread.on,
      getEvents: thread.getEvents,
      abort: thread.abort,
      setModel: thread.setModel,
      send: thread.send,
      ...(thread.steer ? { steer: thread.steer } : {}),
      release: () => {
        released = true;
        if (options.transient)
          return thread.release().finally(() =>
            this.serialize(async () => {
              if (this.threadSessions.get(thread.sessionId) === thread)
                this.threadSessions.delete(thread.sessionId);
              if (confined) await this.unlinkWhenIdle(client);
              else this.retireWhenIdle(client);
            }),
          );
        return this.serialize(async () => {
          try {
            if (this.threadSessions.get(thread.sessionId) === thread) {
              this.threadSessions.delete(thread.sessionId);
              await this.detachThread(thread);
            }
          } finally {
            if (confined) await this.unlinkWhenIdle(client);
            else this.retireWhenIdle(client);
          }
        });
      },
    };
  }

  private finishThreadOpen(client: CopilotClient) {
    const remaining = (this.openingThreads.get(client) ?? 1) - 1;
    if (remaining > 0) this.openingThreads.set(client, remaining);
    else this.openingThreads.delete(client);
  }

  private hasThreadWork(client: CopilotClient) {
    return (
      this.openingThreads.has(client) || (this.client === client && this.threadSessions.size > 0)
    );
  }

  private hasRunningTurn(client: CopilotClient) {
    return (
      this.openingThreads.has(client) ||
      (this.client === client &&
        [...this.threadSessions.values()].some(({ running }) => running !== false))
    );
  }

  private async unlinkWhenIdle(client: CopilotClient): Promise<void> {
    this.retireWhenIdle(client);
    if (this.client === client && !this.hasThreadWork(client)) await this.unlinkPackages();
  }

  private retireWhenIdle(client: CopilotClient): void {
    if (this.client !== client || this.hasThreadWork(client)) return;
    clearTimeout(this.threadIdleTimer);
    this.threadIdleTimer = setTimeout(() => {
      void this.serialize(async () => {
        if (this.client === client && !this.hasThreadWork(client)) await this.disposeClient();
      }).catch(() => console.error("Copilot runtime shutdown failed."));
    }, threadClientIdleMs);
    this.threadIdleTimer.unref();
  }

  // Stop and retirement wait for a link being made, so none appears after they finish.
  private async linkPackages() {
    const { signal } = this.shutdown;
    signal.throwIfAborted();
    this.packagesLinked = true;
    const made = linkWindowsPackages(
      windowsPackagesLocal(this.options.appDataDir),
      process.env.LOCALAPPDATA,
    );
    const linking = made.then(async () => {
      if (signal.aborted) await this.unlinkPackages();
    });
    this.linking = linking;
    try {
      await linking;
    } finally {
      if (this.linking === linking) this.linking = undefined;
    }
    signal.throwIfAborted();
    return made;
  }

  // The link stays pending until its removal is confirmed, so a later stop tries again.
  private unlinkPackages(): Promise<void> {
    if (!this.packagesLinked) return Promise.resolve();
    this.unlinking ??= unlinkWindowsPackages(this.options.appDataDir)
      .then(() => {
        this.packagesLinked = false;
      })
      .finally(() => {
        this.unlinking = undefined;
      });
    return this.unlinking;
  }

  private disposeClient(force = false): Promise<void> {
    this.disposing ??= this.retireClient(force).finally(() => {
      this.disposing = undefined;
    });
    return this.disposing;
  }

  private retireClient(force: boolean): Promise<void> {
    if (!this.linking && !this.packagesLinked && !confinedHost()) return this.stopClient(force);
    return this.retireLinkedClient(force);
  }

  private async retireLinkedClient(force: boolean): Promise<void> {
    if (this.shutdown.signal.aborted && !this.linking && this.packagesLinked) {
      const results = await Promise.allSettled([this.stopClient(force), this.unlinkPackages()]);
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
      return;
    }
    try {
      await this.stopClient(force);
    } finally {
      if (this.linking || this.packagesLinked) {
        await this.linking?.catch(() => {});
        await this.unlinkPackages();
      }
    }
  }

  private async stopClient(force: boolean): Promise<void> {
    clearTimeout(this.threadIdleTimer);
    const activeClient = this.client;
    const client = activeClient ?? this.retiringClient;
    this.client = undefined;
    this.mode = undefined;
    this.token = undefined;
    this.login = undefined;
    const threads = [...this.threadSessions.values()];
    this.threadSessions.clear();
    if (!client) return;
    // Keep the client owned until the SDK confirms termination, including across retries.
    this.retiringClient = client;
    try {
      if (activeClient && !force) {
        const { signal } = this.shutdown;
        const errors = await withinRuntimeDeadline(
          client.stop().catch(() => undefined),
          signal.aborted ? quitRuntimeStopMs : runtimeStopMs,
          signal.aborted ? undefined : signal,
        );
        if (errors?.length === 0) {
          this.retiringClient = undefined;
          return;
        }
        console.warn("Copilot runtime could not shut down cleanly. Forcing it to stop.");
      }
      const stopped = await withinRuntimeDeadline(
        client.forceStop().then(() => true),
        runtimeForceStopMs,
      ).catch((cause: unknown) => {
        throw new Error("Copilot runtime shutdown failed.", { cause });
      });
      if (!stopped) throw new Error("Copilot runtime shutdown timed out.");
      this.retiringClient = undefined;
    } finally {
      const released = await withinRuntimeDeadline(
        Promise.allSettled(threads.map(async (thread) => thread.release())),
        threadDetachMs,
      );
      if (!released) console.warn("Copilot sessions did not finish detaching.");
    }
  }

  reset(): Promise<void> {
    return this.serialize(() => this.disposeClient());
  }

  stop(): Promise<void> {
    this.shutdown.abort(new Error("Copilot runtime is stopped."));
    const linking = this.linking;
    if (!linking)
      return this.disposeClient().catch((error: unknown) => {
        throw redactError(error, this.tokens);
      });
    return this.stopLinking(linking);
  }

  private async stopLinking(link: Promise<void>): Promise<void> {
    const [disposed, linking] = await Promise.allSettled([this.disposeClient(), link]);
    if (disposed.status === "rejected") throw redactError(disposed.reason, this.tokens);
    // The link's own unlink can fail and retirement's retry remove it: report what is left.
    if (linking.status === "rejected" && this.packagesLinked)
      throw redactError(linking.reason, this.tokens);
  }

  restartThreadClient(generation: number): Promise<void> {
    return this.serialize(async () => {
      if (this.generation === generation && this.mode === "thread") await this.disposeClient(true);
    });
  }
}

export async function streamTurn(
  session: CopilotSession,
  prompt: string,
  onDelta: (text: string) => void,
  timeoutMs = 60_000,
): Promise<void> {
  try {
    const unsubscribe = session.on("assistant.message_delta", (event) => {
      if (event.data.deltaContent) onDelta(event.data.deltaContent);
    });
    try {
      await session.sendAndWait({ prompt }, timeoutMs);
    } finally {
      unsubscribe();
    }
  } catch (error) {
    const tokens = sessionTokens.get(session);
    throw redactError(error, new Set([...(tokens?.initial ?? []), ...(tokens?.current ?? [])]));
  }
}
