// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  availableFusionTier,
  type Message,
  type ModelCatalogResult,
  PROTOCOL_VERSION,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import {
  cacheSchema,
  createContext,
  emptyCache,
  emptyFacts,
  factsSchema,
  resolveSweepContext,
  Sweeper,
} from "@spi-code/core";
import { expect, it, vi } from "vitest";
import type { LoginShellPath } from "./env/shell-environment.js";
import { startHost } from "./host.js";
import type { HostConnection } from "./process/connections.js";
import type { ConversationBackend } from "./process/conversation.js";
import { WatchRoutes, watchFleet } from "./process/routes.js";
import { RolloutSender } from "./rollout/sender.js";
import type { SetupService, SetupServiceOptions } from "./setup/service.js";
import { createSnapshotStore } from "./store/snapshots.js";
import type { SweepServiceOptions } from "./sweep/service.js";
import { emptySweepStatus } from "./sweep/status.js";
import type { ThreadRoutes } from "./threads/routes.js";

const mocks = vi.hoisted(() => ({
  createBackend: vi.fn(),
  close: vi.fn(),
  realSetup: false,
  capturedPath: "/usr/bin:/bin",
  captures: [] as LoginShellPath[],
  threadOptions: [] as ConstructorParameters<typeof ThreadRoutes>[0][],
  setupConnect: vi.fn(),
  setupRoute: vi.fn(),
  setupOptions: [] as SetupServiceOptions[],
  setupServices: [] as SetupService[],
  probeSeat: vi.fn().mockResolvedValue({ kind: "seat-ok", models: ["auto"] }),
  storeOpened: vi.fn(),
  fakeStore: "/tmp/unused.sqlite",
}));
vi.mock("./store/open.js", async (original) => {
  const actual = await original<typeof import("./store/open.js")>();
  return {
    openStore: (path: string) => {
      mocks.storeOpened(path);
      return path === "/tmp/unused.sqlite" || path === mocks.fakeStore
        ? {
            close: mocks.close,
            prepare: () => ({ all: () => [], get: () => undefined, run: vi.fn() }),
          }
        : actual.openStore(path);
    },
  };
});
vi.mock("./threads/routes.js", async (original) => {
  const actual = await original<typeof import("./threads/routes.js")>();
  return {
    ThreadRoutes: class extends actual.ThreadRoutes {
      constructor(
        private readonly fixtureOptions: ConstructorParameters<typeof actual.ThreadRoutes>[0],
      ) {
        super(fixtureOptions);
        mocks.threadOptions.push(fixtureOptions);
      }

      override start(): void {
        if (
          this.fixtureOptions.storePath !== mocks.fakeStore &&
          this.fixtureOptions.storePath !== "/tmp/unused.sqlite"
        )
          super.start();
      }
    },
  };
});
// The stub records what main.ts wires; the real-wiring test swaps in the real SetupService.
vi.mock("./setup/service.js", async (original) => {
  const actual = await original<typeof import("./setup/service.js")>();
  return {
    ...actual,
    SetupService: function SetupService(options: SetupServiceOptions) {
      mocks.setupOptions.push(options);
      if (mocks.realSetup) {
        const service = new actual.SetupService(options);
        mocks.setupServices.push(service);
        return service;
      }
      return {
        routes: { "setup.install": mocks.setupRoute },
        connect: mocks.setupConnect,
        doctor: () => ({ state: "clear", problems: [] }),
        stop: async () => {},
      };
    },
  };
});
vi.mock("./setup/seat.js", () => ({
  probeCopilotSeat: mocks.probeSeat,
}));
vi.mock("./env/shell-environment.js", async (original) => ({
  ...(await original<typeof import("./env/shell-environment.js")>()),
  captureLoginShellPath: async () =>
    mocks.captures.shift() ?? { path: mocks.capturedPath, captured: true, failures: [] },
}));
vi.mock("@spi-code/tools", async (original) => {
  const actual = await original<typeof import("@spi-code/tools")>();
  return {
    ...actual,
    createToolInstaller: (appData: string) =>
      actual.createToolInstaller(
        appData,
        process.platform === "win32" ? "win32-x64" : "darwin-arm64",
      ),
  };
});
vi.mock("./process/conversation.js", async (original) => ({
  ...(await original<typeof import("./process/conversation.js")>()),
  createConversationBackend: mocks.createBackend,
}));

it("serializes backend startup and in-flight turns across reloads with correct event ids", async () => {
  let connect: (event: HostConnection) => void = () => {};
  const parentPort = {
    on: (_event: string, listener: typeof connect) => {
      connect = listener;
    },
  };
  const originalParent = Object.getOwnPropertyDescriptor(process, "parentPort");
  const originalArgs = process.argv;
  const once = vi.spyOn(process, "once").mockReturnValue(process);
  Object.defineProperty(process, "parentPort", { value: parentPort, configurable: true });
  process.argv = [originalArgs[0] ?? "node", "host", "/tmp/unused.sqlite"];
  const deferred = <T>() => {
    let resolve: (value: T) => void = () => {};
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const startup = deferred<ConversationBackend>();
  const blocked = deferred<void>();
  const started = deferred<void>();
  let observe: (event: { callId: string; name: string; outcome: "completed" }) => void = () => {};
  let active = 0;
  let peak = 0;
  const order: string[] = [];
  const backend: ConversationBackend = {
    mode: "stub",
    generation: 1,
    models: async () => ({ models: [{ id: "stub", name: "Stub" }] }),
    endSession() {},
    reset: async () => {},
    stop: async () => {},
    async turn(_model, prompt, delta) {
      active++;
      peak = Math.max(peak, active);
      order.push(prompt);
      if (prompt === "first") {
        started.resolve();
        await blocked.promise;
      }
      observe({ callId: prompt, name: "spi_brief", outcome: "completed" });
      delta(prompt);
      active--;
    },
  };
  mocks.createBackend.mockImplementation((_path, _stub, listener) => {
    observe = listener;
    return startup.promise;
  });
  const sent: Message[] = [];
  const port = () => {
    let receive: (event: { data: unknown }) => void = () => {};
    let close: () => void = () => {};
    return {
      on(event: string, listener: typeof receive | (() => void)) {
        if (event === "close") close = listener as () => void;
        else receive = listener as typeof receive;
      },
      postMessage(message: Message) {
        sent.push(message);
      },
      start() {},
      close() {
        close();
      },
      send(id: string, type: string, payload: unknown) {
        receive({ data: { version: PROTOCOL_VERSION, id, kind: "request", type, payload } });
      },
      request(id: string) {
        receive({
          data: {
            version: PROTOCOL_VERSION,
            id,
            kind: "request",
            type: "turn.start",
            payload: { modelId: "stub", prompt: id },
          },
        });
      },
    };
  };
  const ping = {
    version: PROTOCOL_VERSION,
    id: "connect",
    kind: "request",
    type: "ping",
    payload: {},
  };
  try {
    const { startHost } = await import("./host.js");
    startHost({
      storePath: process.argv[2] ?? "",
      stub: process.argv.includes("--stub-model"),
      smoke: process.argv.includes("--smoke"),
      parentPort: (
        process as typeof process & {
          parentPort: { on(event: "message", listener: (event: HostConnection) => void): void };
        }
      ).parentPort,
      env: { ...process.env, GLAB_TOKEN: "opaque0token0of0the0environment" },
      platform: process.platform,
      pid: process.pid,
      lifecycle: process,
    });
    const { failureText } = await import("./exec/live-redactor.js");
    expect(failureText("glab: opaque0token0of0the0environment")).toBe("glab: [redacted]");
    const first = port();
    connect({ data: ping, ports: [first] });
    first.request("first");
    await vi.waitFor(() => expect(mocks.createBackend).toHaveBeenCalledOnce());
    const duringStartup = port();
    connect({ data: ping, ports: [duringStartup] });
    duringStartup.request("second");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mocks.createBackend).toHaveBeenCalledOnce();
    startup.resolve(backend);
    await started.promise;
    const duringTurn = port();
    connect({ data: ping, ports: [duringTurn] });
    duringTurn.request("third");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(order).toEqual(["first"]);
    blocked.resolve();
    await vi.waitFor(() => expect(sent.filter(({ type }) => type === "turn.end")).toHaveLength(3));
    expect(peak).toBe(1);
    expect(order).toEqual(["first", "second", "third"]);
    expect(sent.filter(({ type }) => type === "tool.call").map(({ id }) => id)).toEqual([
      "first",
      "second",
      "third",
    ]);
    expect(mocks.createBackend).toHaveBeenCalledOnce();
    const setupOptions = mocks.setupOptions.at(-1);
    expect(setupOptions).toBeDefined();
    await setupOptions?.probeSeat();
    const probeOptions = mocks.probeSeat.mock.calls.at(-1)?.[0];
    expect(probeOptions).toMatchObject({
      installer: { binDir: expect.any(Function) },
    });
    expect(probeOptions).not.toHaveProperty("readToken");
    expect(mocks.createBackend.mock.calls[0]?.[0].installer).toBe(probeOptions.installer);

    expect(mocks.setupConnect).toHaveBeenCalledTimes(3);
    const toWindow = mocks.setupConnect.mock.calls.at(-1)?.[0] as (message: Message) => void;
    toWindow({
      version: PROTOCOL_VERSION,
      id: "setup-probe",
      kind: "event",
      type: "tool.call",
      payload: { callId: "setup", name: "setup", outcome: "completed", arguments: {} },
    });
    expect(sent.at(-1)?.id).toBe("setup-probe");
    duringTurn.send("install", "setup.install", { tool: "gh" });
    await vi.waitFor(() =>
      expect(mocks.setupRoute).toHaveBeenCalledWith(
        expect.objectContaining({ id: "install", type: "setup.install" }),
        expect.any(Function),
      ),
    );
  } finally {
    blocked.resolve();
    startup.resolve(backend);
    process.argv = originalArgs;
    if (originalParent) Object.defineProperty(process, "parentPort", originalParent);
    else Reflect.deleteProperty(process, "parentPort");
    once.mockRestore();
  }
});

const GH_FIXTURE = `#!/bin/sh
here="\${0%/*}"
mark="$here/../../signed-in"
case "$1 $2" in
  "api -i") printf 'HTTP/2.0 200 OK\\nX-Github-Request-Id: ABCD:1234\\r\\n\\r\\n{}'; exit 0;;
  "auth status")
    if [ -f "$mark" ]; then
      printf 'github.com\\n  Logged in to github.com account fixture (keyring)\\n  - Active account: true\\n  - Token: gho_****\\n  - Token scopes: '"'"'repo'"'"', '"'"'workflow'"'"'\\n' >&2
      exit 0
    fi
    printf 'You are not logged into any GitHub hosts.\\n' >&2
    exit 1;;
  "auth token")
    [ -f "$mark" ] && echo gho_fixture && exit 0
    exit 1;;
  "api rate_limit")
    echo check >> "$here/../../budget-checks"
    if [ -f "$here/../../budget-failed" ]; then
      printf '{"errors":[{"message":"budget unavailable"}]}'
    elif [ -f "$here/../../budget-exhausted" ]; then
      printf '{"resources":{"graphql":{"remaining":0,"reset":${Date.parse("2026-11-08T16:05:00Z") / 1000}}}}'
    else
      printf '{"resources":{"graphql":{"remaining":1234,"reset":${Date.parse("2026-11-08T16:00:00Z") / 1000}}}}'
    fi
    exit 0;;
  "--version ")
    echo "gh version 2.74.0 (2025-06-01)"
    exit 0;;
esac
echo "spi-fixture-gh $*"
`;

it("keeps explicit smoke Setup fixture-only and forbids every external command", async () => {
  vi.resetModules();
  mocks.setupConnect.mockClear();
  const originalParent = Object.getOwnPropertyDescriptor(process, "parentPort");
  const originalArgs = process.argv;
  const once = vi.spyOn(process, "once").mockReturnValue(process);
  let connect: (event: HostConnection) => void = () => {};
  Object.defineProperty(process, "parentPort", {
    value: { on: (_event: string, listener: typeof connect) => (connect = listener) },
    configurable: true,
  });
  process.argv = [
    originalArgs[0] ?? "node",
    "host",
    "/tmp/unused.sqlite",
    "--stub-model",
    "--smoke",
  ];
  try {
    const { startHost } = await import("./host.js");
    startHost({
      storePath: process.argv[2] ?? "",
      stub: process.argv.includes("--stub-model"),
      smoke: process.argv.includes("--smoke"),
      parentPort: (
        process as typeof process & {
          parentPort: { on(event: "message", listener: (event: HostConnection) => void): void };
        }
      ).parentPort,
      env: process.env,
      platform: process.platform,
      pid: process.pid,
      lifecycle: process,
    });
    const sent: Message[] = [];
    connect({
      data: {
        version: PROTOCOL_VERSION,
        id: "connect",
        kind: "request",
        type: "ping",
        payload: {},
      },
      ports: [
        {
          on() {},
          postMessage: (message: Message) => sent.push(message),
          start() {},
          close() {},
        },
      ],
    });
    expect(mocks.setupConnect).not.toHaveBeenCalled();
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "setup.state",
        payload: {
          tools: [],
          watchReady: true,
          disabledReason: null,
          checkedAt: expect.any(String),
        },
      }),
    );
    const options = mocks.setupOptions.at(-1);
    expect(options).toBeDefined();
    await expect(options?.exec.runText("gh", ["auth", "token"])).rejects.toThrow("forbidden");
    await expect(options?.exec.runJSON("glab", ["api", "fixture"])).rejects.toThrow("forbidden");
  } finally {
    process.argv = originalArgs;
    if (originalParent) Object.defineProperty(process, "parentPort", originalParent);
    else Reflect.deleteProperty(process, "parentPort");
    once.mockRestore();
  }
});

it.skipIf(process.platform === "win32")(
  "checks an exhausted budget without blocking ordinary refreshes, and maintains the Watch gate",
  async () => {
    const wait = { timeout: 15_000, interval: 10 };
    const actualStore =
      await vi.importActual<typeof import("./store/store.js")>("./store/store.js");
    const directory = mkdtempSync(join(tmpdir(), "spi-main-"));
    const storePath = join(directory, "app", "spi.sqlite");
    mkdirSync(join(directory, "app"));
    actualStore.openRunStore(storePath).close();
    const shell = join(directory, "shell", "bin");
    mkdirSync(shell, { recursive: true });
    writeFileSync(join(shell, "gh"), GH_FIXTURE);
    chmodSync(join(shell, "gh"), 0o755);
    writeFileSync(join(directory, "signed-in"), "");
    mocks.capturedPath = `${shell}:/usr/bin:/bin`;
    mocks.realSetup = true;
    vi.resetModules();
    const { SweepService } = await import("./sweep/service.js");
    const { WatchRoutes } = await import("./process/routes.js");
    const deferredAreas = [{ area: "security", reason: "insufficient budget" }];
    const status = vi.spyOn(WatchRoutes.prototype, "status", "get").mockReturnValue({
      ...emptySweepStatus(),
      remaining: 10,
      resetAt: null,
      floor: 125,
      deferredAreas,
    });
    const start = vi.spyOn(SweepService.prototype, "start").mockResolvedValue(true);
    const stop = vi.spyOn(SweepService.prototype, "stop").mockResolvedValue();
    let connect: (event: HostConnection) => void = () => {};
    const originalParent = Object.getOwnPropertyDescriptor(process, "parentPort");
    const originalArgs = process.argv;
    const once = vi.spyOn(process, "once").mockReturnValue(process);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    Object.defineProperty(process, "parentPort", {
      value: { on: (_event: string, listener: typeof connect) => (connect = listener) },
      configurable: true,
    });
    process.argv = [originalArgs[0] ?? "node", "host", storePath];
    const port = () => {
      const sent: Message[] = [];
      const completions = new Map<string, () => void>();
      let receive: (event: { data: unknown }) => void = () => {};
      return {
        sent,
        on(_event: string, listener: typeof receive) {
          receive = listener;
        },
        postMessage(message: Message) {
          sent.push(message);
          if (message.type === "setup.state") {
            completions.get(message.id)?.();
            completions.delete(message.id);
          }
        },
        start() {},
        close() {},
        signIn(id: string, token: string) {
          receive({
            data: {
              version: PROTOCOL_VERSION,
              id,
              kind: "request",
              type: "setup.signin",
              payload: { tool: "glab", token },
            },
          });
        },
        check(id: string) {
          return new Promise<void>((resolve) => {
            completions.set(id, resolve);
            receive({
              data: {
                version: PROTOCOL_VERSION,
                id,
                kind: "request",
                type: "setup.check",
                payload: {},
              },
            });
          });
        },
      };
    };
    const ping = {
      version: PROTOCOL_VERSION,
      id: "connect",
      kind: "request",
      type: "ping",
      payload: {},
    };
    const setupStates = (sent: Message[]) =>
      sent.flatMap((message) => (message.type === "setup.state" ? [message.payload] : []));
    try {
      const { startHost } = await import("./host.js");
      startHost({
        storePath: process.argv[2] ?? "",
        stub: process.argv.includes("--stub-model"),
        smoke: process.argv.includes("--smoke"),
        parentPort: (
          process as typeof process & {
            parentPort: { on(event: "message", listener: (event: HostConnection) => void): void };
          }
        ).parentPort,
        env: process.env,
        platform: process.platform,
        pid: process.pid,
        lifecycle: process,
      });
      const first = port();
      connect({ data: ping, ports: [first] });
      await vi.waitFor(() => expect(setupStates(first.sent).at(-1)?.watchReady).toBe(true), wait);
      const gh = setupStates(first.sent)
        .at(-1)
        ?.tools.find((row) => row.tool === "gh");
      expect(gh?.reason).toContain("Using gh 2.74.0 from the login-shell PATH.");
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce(), wait);
      expect(stop).not.toHaveBeenCalled();
      const wired = (start.mock.contexts[0] as unknown as { options: SweepServiceOptions }).options;
      const publishStatus = vi
        .spyOn(WatchRoutes.prototype, "publishStatus")
        .mockImplementation(() => {});
      wired.onStatus?.({ nextSweepAt: "2026-11-08T15:10:00.000Z", forceCooldownUntil: null });
      expect(publishStatus).toHaveBeenCalledExactlyOnceWith({
        nextSweepAt: "2026-11-08T15:10:00.000Z",
        forceCooldownUntil: null,
      });
      publishStatus.mockRestore();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-08T15:05:00Z"));
      mocks.probeSeat.mockClear();
      const checks = Promise.all([first.check("check-one"), first.check("check-two")]);
      await vi.waitFor(() => checks, wait);
      expect(setupStates(first.sent)).toHaveLength(4);
      expect(first.sent.filter(({ type }) => type === "sweep.status")).toHaveLength(1);
      expect(mocks.probeSeat).toHaveBeenCalledOnce();
      for (const id of ["check-one", "check-two"])
        expect(first.sent).toContainEqual(expect.objectContaining({ id, type: "setup.state" }));
      expect(setupStates(first.sent).at(-1)?.checkedAt).toBeDefined();
      expect(setupStates(first.sent).at(-1)?.checkedAt).toMatch(/^2026-11-08T15:05:/);
      expect(first.sent).toContainEqual(
        expect.objectContaining({
          type: "sweep.status",
          payload: {
            ...emptySweepStatus(),
            remaining: 1234,
            resetAt: "2026-11-08T16:00:00.000Z",
            floor: 125,
            deferredAreas,
          },
        }),
      );
      expect(readFileSync(join(directory, "budget-checks"), "utf8")).toBe("check\n");
      const service = mocks.setupServices.at(-1);
      const budget = wired.budget;
      if (!service || !budget) throw new Error("Setup service and sweep budget missing.");
      vi.setSystemTime(new Date("2026-11-08T15:05:00Z"));
      await budget.run(1, async () => ({
        value: undefined,
        rate: { cost: 1, remaining: 0, resetAt: "2026-11-08T16:05:00Z" },
      }));
      budget.hold(90_000, "fixture throttle");
      writeFileSync(join(directory, "budget-exhausted"), "");
      const check = Promise.resolve(
        service.routes["setup.check"]?.(
          {
            version: PROTOCOL_VERSION,
            id: "exhausted",
            kind: "request",
            type: "setup.check",
            payload: {},
          },
          () => {},
        ),
      );
      await vi.waitFor(() => check, wait);
      expect(setupStates(first.sent)).toHaveLength(5);
      expect(first.sent.filter(({ type }) => type === "sweep.status").at(-1)).toMatchObject({
        payload: { remaining: 0, resetAt: "2026-11-08T16:05:00.000Z", floor: 125, deferredAreas },
      });
      const refresh = service.refresh();
      await vi.waitFor(() => refresh, wait);
      expect(service.current?.watchReady).toBe(true);
      expect(start).toHaveBeenCalledOnce();
      expect(stop).not.toHaveBeenCalled();
      expect(readFileSync(join(directory, "budget-checks"), "utf8")).toBe("check\ncheck\n");

      writeFileSync(join(directory, "budget-failed"), "");
      const setupOptions = mocks.setupOptions.at(-1);
      if (!setupOptions) throw new Error("Setup options missing.");
      const error = vi.spyOn(setupOptions, "onError").mockImplementation(() => {});
      try {
        const failed = first.check("check-failed");
        await vi.waitFor(() => failed, wait);
        expect(first.sent.filter(({ type }) => type === "sweep.status")).toHaveLength(3);
        expect(first.sent.filter(({ type }) => type === "sweep.status").at(-1)).toMatchObject({
          payload: {
            remaining: null,
            resetAt: null,
            floor: 125,
            deferredAreas,
          },
        });
        expect(error).toHaveBeenCalledWith(
          expect.objectContaining({ message: "The GitHub API budget check did not complete." }),
        );
      } finally {
        error.mockRestore();
      }
      const core = await import("@spi-code/core");
      const malformed = wired.factsSchema.safeParse({
        ...core.emptyFacts(),
        auth: { data: { gh: { ok: "yes" }, glab: {} } },
      });
      expect(malformed.error?.issues).toContainEqual(
        expect.objectContaining({ path: ["auth", "data", "gh", "ok"] }),
      );

      // Any of these can be typed into the GitLab token field, and none is a credential.
      const words = ["partition", "critical", "secondary", "12345678"];
      const known = ["gh", "p_", "QZ".repeat(9), "7"].join("");
      const { KNOWN_SERVICES } = core;
      const alert = {
        number: 12345678,
        severity: "critical",
        package: "spring-core",
        ecosystem: "maven",
        manifest: "pom.xml",
        url: "https://github.com/Azure/osdu-spi-partition/security/dependabot/12345678",
        createdAt: "2026-11-01T00:00:00Z",
      };
      const throttle = "You have exceeded a secondary rate limit. Please wait 12345678 seconds.";
      const { HostExec } = await import("./exec/host-exec.js");
      const { runText } = HostExec.prototype;
      let throttled = false;
      const answer = (cmd: string, args: string[]) => {
        if (cmd === "glab") return { stdout: "", stderr: "glab: 401 Unauthorized", exit: 1 };
        const at = args.find((arg) => arg.startsWith("repos/")) ?? "";
        const reply = (stdout: unknown) => ({
          stdout: JSON.stringify(stdout),
          stderr: "",
          exit: 0,
        });
        if (args[1] === "graphql") {
          if (throttled) return { stdout: "", stderr: `gh: ${throttle} (HTTP 403)`, exit: 1 };
          const forks = KNOWN_SERVICES.map(
            ({ id }) => `  - service: ${id}\n    repo: Azure/osdu-spi-${id}`,
          );
          const text = `forks:\n${forks.join("\n")}`;
          return reply({ data: { stack: { object: { text } }, template: { object: null } } });
        }
        if (at.endsWith("SYNC_LAST_EVALUATED_SHA"))
          return { stdout: "", stderr: "gh: Not Found (HTTP 404)", exit: 1 };
        if (at.includes("/actions/variables")) return reply({ total_count: 0, variables: [] });
        if (at.startsWith("repos/Azure/osdu-spi-partition/dependabot/")) return reply(alert);
        if (at === "repos/refused")
          return { stdout: "", stderr: `gh: ${known}${"QZ".repeat(18)} refused`, exit: 1 };
        if (at.includes("/dependabot/") || at.includes("/code-scanning/"))
          return { stdout: "", stderr: "", exit: 0 };
        return undefined;
      };
      const replies = vi.spyOn(HostExec.prototype, "runText").mockImplementation(function (
        this: InstanceType<typeof HostExec>,
        cmd,
        args,
        opts,
      ) {
        const said = answer(cmd, args);
        const from = said ? Object.assign(Object.create(this), { run: async () => said }) : this;
        return runText.call(from, cmd, args, opts);
      });
      try {
        for (const token of [...words, known]) first.signIn(`sign-in-${token}`, token);
        await vi.waitFor(() => {
          const refused = first.sent.flatMap((message) =>
            message.type === "setup.signin.progress" && message.payload.state === "failed"
              ? [message.payload.requestId]
              : [],
          );
          for (const token of [...words, known]) expect(refused).toContain(`sign-in-${token}`);
        }, wait);
        const { liveText } = await import("./exec/live-redactor.js");
        for (const word of words) expect(liveText(`a ${word}`)).toBe("a [redacted]");
        const { exec, ctx } = wired;
        const clock = { now: () => new Date("2026-11-08T15:05:00Z") };
        const gh = new core.Gh(exec, undefined, new core.GraphqlBudget(clock));
        const swept = await core.readFleet(gh, undefined, clock.now());
        expect(swept.forks?.map(({ service }) => service)).toEqual(
          KNOWN_SERVICES.map(({ id }) => id),
        );
        expect(swept.forks).toHaveLength(13);
        expect(swept.reads.filter(({ failure }) => failure)).toEqual([]);
        const { data, reads } = await core.readSecurity(exec, undefined, ctx);
        expect(data["Azure/osdu-spi-partition"]?.dependabot).toMatchObject([
          { number: 12345678, severity: "critical" },
        ]);
        expect(reads.filter(({ failure }) => failure)).toEqual([]);
        expect(await exec.runText("gh", ["api", "repos/refused"])).toMatchObject({
          error: "gh: [redacted] refused",
        });
        throttled = true;
        await expect(gh.graphql("query { viewer { login } }")).rejects.toThrow(throttle);
      } finally {
        replies.mockRestore();
      }

      rmSync(join(directory, "signed-in"));
      const second = port();
      connect({ data: ping, ports: [second] });
      await vi.waitFor(() => expect(setupStates(second.sent).at(-1)?.watchReady).toBe(false), wait);
      await vi.waitFor(() => expect(stop).toHaveBeenCalled(), wait);
    } finally {
      vi.useRealTimers();
      const handler = (event: string) =>
        once.mock.calls.find(([name]) => name === event)?.[1] as (() => void) | undefined;
      handler("SIGTERM")?.();
      await vi.waitFor(() => expect(exit).toHaveBeenCalled(), wait);
      handler("exit")?.();
      mocks.realSetup = false;
      process.argv = originalArgs;
      if (originalParent) Object.defineProperty(process, "parentPort", originalParent);
      else Reflect.deleteProperty(process, "parentPort");
      once.mockRestore();
      exit.mockRestore();
      start.mockRestore();
      stop.mockRestore();
      status.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "gives every holder of the PATH the one a Readiness check reads after a slow login shell",
  async () => {
    const wait = { timeout: 15_000, interval: 10 };
    const root = await mkdtemp(join(tmpdir(), "spi-login-path-"));
    const bare = join(root, "bare");
    const shell = join(root, "shell");
    await mkdir(shell);
    await writeFile(
      join(shell, "gh"),
      '#!/bin/sh\ncase "$1 $2" in\n"auth token") echo gho_fixture;;\n"auth status") echo "You are not logged into any GitHub hosts." >&2; exit 1;;\n"--version ") echo "gh version 2.74.0";;\n*) exit 1;;\nesac\n',
      { mode: 0o755 },
    );
    await writeFile(join(shell, "git"), '#!/bin/sh\necho "git version 2.50.0"\n', { mode: 0o755 });
    const captured = `${shell}:/usr/bin:/bin`;
    const spare: LoginShellPath = { path: "/spare", captured: true, failures: [] };
    mocks.captures = [
      { path: bare, captured: false, failures: ["timeout"] },
      { path: captured, captured: true, failures: [] },
      spare,
    ];
    mocks.fakeStore = join(root, "runs.sqlite");
    mocks.realSetup = true;
    mocks.createBackend.mockReset().mockResolvedValue({
      mode: "gh",
      generation: 1,
      models: async () => ({ models: [] }),
      stop: async () => {},
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let connect: (event: HostConnection) => void = () => {};
    let receive: (event: { data: unknown }) => void = () => {};
    const sent: Message[] = [];
    const told: unknown[] = [];
    const host = startHost({
      storePath: mocks.fakeStore,
      stub: false,
      smoke: false,
      parentPort: {
        on: (_event, listener) => (connect = listener),
        postMessage: (entry) => told.push(entry),
      },
      env: { HOME: root },
      platform: process.platform,
      pid: 123,
      lifecycle: { once: vi.fn().mockReturnThis(), exit: vi.fn<() => never>() },
    });
    const message = (id: string, type: string) => ({
      version: PROTOCOL_VERSION,
      id,
      kind: "request",
      type,
      payload: {},
    });
    const ghAfter = async (id: string) => {
      receive({ data: message(id, "setup.check") });
      const state = await vi.waitFor(() => {
        const found = sent.find((entry) => entry.id === id && entry.type === "setup.state");
        if (found?.type !== "setup.state") throw new Error("No state yet.");
        return found.payload;
      }, wait);
      return state.tools.find(({ tool }) => tool === "gh");
    };
    try {
      const { exec } = mocks.setupOptions.at(-1) ?? {};
      const threads = mocks.threadOptions.at(-1);
      if (!exec || !threads) throw new Error("Host did not wire its tools");
      const tokens: string[] = [];
      const runtime = await threads.runtime((token) => {
        tokens.push(token);
        throw new Error("Stopped before the client starts.");
      });
      const git = await threads.git();
      const clone = join(root, "outside");
      expect((await exec.runText("gh", ["--version"])).ok).toBe(false);
      await expect(git.remoteUrl({ clone }, "origin")).rejects.toThrow("Git is unavailable.");
      await expect(runtime.listModelCatalog()).rejects.toThrow("gh auth token failed.");
      expect(logged.mock.calls.flat().join()).toContain("login shell (timeout)");
      expect(logged.mock.calls.flat().join()).not.toContain(root);

      connect({
        data: message("connect", "ping"),
        ports: [
          {
            on(event: string, listener: typeof receive) {
              if (event === "message") receive = listener;
            },
            postMessage: (entry: Message) => sent.push(entry),
            start() {},
            close() {},
          },
        ],
      });
      receive({ data: message("models", "models.list") });
      await vi.waitFor(() => expect(mocks.createBackend).toHaveBeenCalledOnce(), wait);
      const backend = mocks.createBackend.mock.calls[0]?.[0];
      expect(backend.capturedPath).toBe(bare);

      expect(await ghAfter("first-check")).toMatchObject({
        state: "signed-out",
        version: "2.74.0",
      });
      expect(await exec.runText("gh", ["--version"])).toMatchObject({ ok: true });
      await expect(git.remoteUrl({ clone }, "origin")).rejects.toThrow("Clone is outside");
      await expect(runtime.listModelCatalog()).rejects.toThrow("Stopped before the client starts.");
      expect(tokens).toEqual(["gho_fixture"]);
      expect(told).toContainEqual({
        type: "gh-process",
        pid: expect.any(Number),
        started: expect.any(Number),
        mayBeEnded: false,
      });
      expect(backend.capturedPath).toBe(captured);

      expect(await ghAfter("second-check")).toMatchObject({ version: "2.74.0" });
      expect(mocks.captures).toEqual([spare]);
    } finally {
      await host.stop();
      logged.mockRestore();
      mocks.realSetup = false;
      mocks.captures = [];
      mocks.fakeStore = "/tmp/unused.sqlite";
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);

it("takes rollout presses on one route", async () => {
  const directory = await mkdtemp(join(tmpdir(), "spi-host-rollout-"));
  const gone = vi.spyOn(RolloutSender.prototype, "windowGone");
  const back = vi.spyOn(RolloutSender.prototype, "windowBack");
  let connect: (event: HostConnection) => void = () => {};
  let receive: (event: { data: unknown }) => void = () => {};
  let lost = () => {};
  const sent: Message[] = [];
  const host = startHost({
    storePath: join(directory, "runs.sqlite"),
    stub: true,
    smoke: true,
    parentPort: { on: (_event, listener) => (connect = listener) },
    env: {},
    platform: process.platform,
    pid: process.pid,
    lifecycle: { once: vi.fn().mockReturnThis(), exit: vi.fn<() => never>() },
  });
  const ask = (id: string, type: string, payload: object) => {
    receive({ data: { version: PROTOCOL_VERSION, id, kind: "request", type, payload } });
    return vi.waitFor(() => {
      const answer = sent.find((message) => message.id === id);
      if (!answer) throw new Error("No answer yet.");
      return answer;
    });
  };
  try {
    connect({
      data: {
        version: PROTOCOL_VERSION,
        id: "connect",
        kind: "request",
        type: "ping",
        payload: {},
      },
      ports: [
        {
          on(event: string, listener: typeof receive) {
            if (event === "message") receive = listener;
            if (event === "close") lost = listener as () => void;
          },
          postMessage: (message: Message) => sent.push(message),
          start() {},
          close() {},
        },
      ],
    });
    // The page that just connected took the last one's place.
    expect([gone, back].map((spy) => spy.mock.calls.length)).toEqual([1, 1]);
    connect({ data: "window-gone", ports: [] });
    expect([gone, back].map((spy) => spy.mock.calls.length)).toEqual([2, 1]);
    connect({ data: "window-back", ports: [] });
    expect([gone, back].map((spy) => spy.mock.calls.length)).toEqual([2, 2]);
    const target = "a".repeat(40);
    const press = { type: "send", target, repo: "Azure/osdu-spi-legal" };
    expect(await ask("press", "rollout.command", press)).toMatchObject({
      type: "rollout.command.result",
      payload: { ok: false, reason: "Sending is turned off on this computer." },
    });
    lost();
    expect([gone, back].map((spy) => spy.mock.calls.length)).toEqual([3, 2]);
  } finally {
    await host.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

it("saves only the services file roster when the host sweep has discovered more forks", async () => {
  const pin = [{ id: "unit", repo: "Azure/osdu-spi-unit", upstream: "osdu/unit" }];
  const capture = JSON.parse(
    readFileSync(new URL("./sweep/fixtures/fleet-cursor-1342.json", import.meta.url), "utf8"),
  );
  const facts = factsSchema.parse({ ...emptyFacts(), fleet: capture.facts.fleet });
  expect(facts.fleet.data?.forks).toHaveLength(17);
  const directory = await mkdtemp(join(tmpdir(), "spi-host-fleet-"));
  const servicesFile = join(directory, "services.json");
  const storePath = join(directory, "runs.sqlite");
  const wrap = WatchRoutes.prototype.sweeper;
  const replay = vi.spyOn(WatchRoutes.prototype, "sweeper").mockImplementation(function (
    this: InstanceType<typeof WatchRoutes>,
  ) {
    return wrap.call(
      this,
      (opts) =>
        new Sweeper({
          ...opts,
          areas: [],
          cacheSchema,
          emptyCache,
          context: (facts) => resolveSweepContext(opts, facts).context,
          persist: {
            ...opts.persist,
            load: async () => ({ facts, cache: emptyCache(), reads: {} }),
          },
        }),
    );
  });
  try {
    await writeFile(servicesFile, JSON.stringify(pin));
    const host = startHost({
      storePath,
      stub: true,
      smoke: true,
      parentPort: { on() {} },
      env: { RIB_SPI_SERVICES_FILE: servicesFile },
      platform: process.platform,
      pid: process.pid,
      lifecycle: { once: vi.fn(), exit: vi.fn<() => never>() },
    });
    try {
      const sweep = mocks.setupOptions.at(-1)?.createSweep();
      if (!sweep) throw new Error("Host did not wire its sweep");
      try {
        expect(await sweep.start()).toBe(true);
        const db = new DatabaseSync(storePath, { readOnly: true });
        try {
          const saved = createSnapshotStore(db).latestSnapshot(watchFleet(createContext()));
          if (!saved?.envelope || typeof saved.envelope !== "object") {
            throw new Error("Host did not save a snapshot envelope");
          }
          const view = ViewSnapshotSchema.parse({ ...saved.envelope, cursor: saved.cursor });
          expect(view.services?.map(({ service }) => service)).toEqual(["unit"]);
        } finally {
          db.close();
        }
      } finally {
        await sweep.stop();
      }
    } finally {
      await host.stop();
    }
  } finally {
    replay.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

async function composedHost() {
  vi.resetModules();
  mocks.createBackend.mockReset();
  const { startHost } = await import("./host.js");
  let connect: (event: HostConnection) => void = () => {};
  const lifecycle = {
    once: vi.fn().mockReturnThis(),
    exit: vi.fn() as unknown as NodeJS.Process["exit"],
  };
  mocks.realSetup = true;
  let host: ReturnType<typeof startHost>;
  try {
    host = startHost({
      storePath: "/tmp/unused.sqlite",
      stub: true,
      smoke: true,
      parentPort: {
        on(_event, listener) {
          connect = listener;
        },
      },
      env: {},
      platform: process.platform,
      pid: 123,
      lifecycle,
    });
  } finally {
    mocks.realSetup = false;
  }
  const setup = mocks.setupServices.at(-1);
  if (!setup) throw new Error("Setup service missing");
  const setupStop = vi.spyOn(setup, "stop");
  const sent: Message[] = [];
  let receive: (event: { data: unknown }) => void = () => {};
  const port = {
    on(_event: "message", listener: typeof receive) {
      receive = listener;
    },
    postMessage(message: Message) {
      sent.push(message);
    },
    start() {},
    close: vi.fn(),
  };
  const attach = () =>
    connect({
      data: {
        version: PROTOCOL_VERSION,
        id: "connect",
        kind: "request",
        type: "ping",
        payload: {},
      },
      ports: [port],
    });
  const request = (
    id: string,
    type = "models.list",
    payload: Extract<Message, { kind: "request" }>["payload"] = type === "turn.start"
      ? { modelId: "stub", prompt: id }
      : {},
  ) =>
    receive({
      data: {
        version: PROTOCOL_VERSION,
        id,
        kind: "request",
        type,
        payload,
      },
    });
  return { ...host, sent, attach, request, lifecycle, port, setupStop };
}

it("the composed turn registration holds models.list on the shared queue", async () => {
  const host = await composedHost();
  let release = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const models = vi.fn(async () => ({ models: [{ id: "stub", name: "Stub" }] }));
  const turn = vi.fn(async () => {
    await blocked;
  });
  mocks.createBackend.mockResolvedValue({
    mode: "stub",
    generation: 1,
    models,
    turn,
    endSession() {},
    reset: async () => {},
    stop: async () => {},
  });
  host.attach();
  try {
    host.request("turn", "turn.start");
    await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
    host.request("list");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(models).toHaveBeenCalledOnce();
    expect(host.sent).not.toContainEqual(expect.objectContaining({ id: "list" }));
    release();
    await vi.waitFor(() =>
      expect(host.sent).toContainEqual(
        expect.objectContaining({ id: "list", type: "models.result" }),
      ),
    );
    expect(models).toHaveBeenCalledTimes(2);
  } finally {
    release();
    await host.stop();
  }
});

it.each([
  ["no tier metadata", undefined],
  ["failed catalog read", "high"],
  ["gh sign-in", "high"],
  ["glab sign-in", "standard"],
] as const)("routes Auto after %s", async (action, expectedTier) => {
  using _log = vi.spyOn(console, "error").mockImplementation(() => {});
  const host = await composedHost();
  const models = vi.fn<() => Promise<ModelCatalogResult>>().mockResolvedValue({
    models: [],
    fusionTiers: [{ tier: "standard", name: "Standard", enabled: true, visible: true }],
  });
  mocks.createBackend.mockResolvedValue({
    mode: "stub",
    generation: 1,
    models,
    stop: async () => {},
  });
  const reply = (id: string) =>
    vi.waitFor(() => {
      const message = host.sent.find((message) => message.id === id && message.kind === "response");
      if (!message) throw new Error(`No reply to ${id}`);
      return message;
    });
  host.attach();
  try {
    const tiers = mocks.threadOptions.at(-1)?.fusionTiers;
    if (!tiers) throw new Error("Host did not wire Fusion availability into thread routes");
    const routeTier = () => availableFusionTier("high", tiers());
    host.request("first-catalog");
    expect(await reply("first-catalog")).toMatchObject({ type: "models.result" });
    expect(routeTier()).toBe("standard");

    if (action === "no tier metadata" || action === "failed catalog read") {
      if (action === "no tier metadata") models.mockResolvedValueOnce({ models: [] });
      else models.mockRejectedValueOnce(new Error("Catalog could not be read."));
      host.request("new-catalog");
      expect(await reply("new-catalog")).toMatchObject({
        type: action === "no tier metadata" ? "models.result" : "error",
      });
    } else {
      const tool = action === "gh sign-in" ? "gh" : "glab";
      host.request("signin", "setup.signin", { tool });
      // The smoke host prevents external sign-in commands, after the host takes the request.
      expect(await reply("signin")).toMatchObject({ type: "error" });
    }

    expect(routeTier()).toBe(expectedTier);
  } finally {
    await host.stop();
  }
});

it("cannot route before attachment or after stop, including queued requests and late connections", async () => {
  const host = await composedHost();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const request: Message = {
    version: PROTOCOL_VERSION,
    id: "early",
    kind: "request",
    type: "models.list",
    payload: {},
  };
  try {
    const { attachHostPort } = await import("./process/port.js");
    let receive: (event: { data: unknown }) => void = () => {};
    const early: Message[] = [];
    const stopEarly = attachHostPort(
      {
        on(_event, listener) {
          receive = listener;
        },
        postMessage(message) {
          early.push(message as Message);
        },
        start() {},
      },
      123,
      host.routes,
    );
    receive({ data: request });
    await vi.waitFor(() =>
      expect(early).toContainEqual(
        expect.objectContaining({
          id: "early",
          type: "error",
          payload: { code: "host_failed", message: "Host request failed" },
        }),
      ),
    );
    stopEarly();
    expect(mocks.createBackend).not.toHaveBeenCalled();
    host.attach();
    host.request("queued");
    await host.stop();
    host.request("late");
    for (const id of ["queued", "late"])
      expect(host.sent).toContainEqual(
        expect.objectContaining({
          id,
          type: "error",
          payload: { code: "host_failed", message: "Host request failed" },
        }),
      );
    expect(() => host.routes["models.list"]?.(request, () => {})).toThrow("stopped");
    host.attach();
    expect(log).toHaveBeenCalledWith("Rejected host connection after stop");
    expect(host.port.close).toHaveBeenCalled();
    expect(mocks.createBackend).not.toHaveBeenCalled();
  } finally {
    await host.stop();
    log.mockRestore();
  }
});

it("SIGTERM stops threads while setup is pending and closes the store once", async () => {
  const host = await composedHost();
  const { ThreadRoutes } = await import("./threads/routes.js");
  using threadsStop = vi.spyOn(ThreadRoutes.prototype, "stop");
  const order: string[] = [];
  let release = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  host.setupStop.mockImplementation(async () => {
    order.push("setup");
    await blocked;
  });
  const backendStop = vi.fn(async () => {
    order.push("backend");
  });
  mocks.createBackend.mockResolvedValue({
    mode: "stub",
    generation: 1,
    models: async () => ({ models: [{ id: "stub", name: "Stub" }] }),
    turn: async () => {},
    endSession() {},
    reset: async () => {},
    stop: backendStop,
  });
  host.attach();
  host.request("list");
  await vi.waitFor(() =>
    expect(host.sent).toContainEqual(
      expect.objectContaining({ id: "list", type: "models.result" }),
    ),
  );
  mocks.close.mockClear();
  const signal = host.lifecycle.once.mock.calls.find(
    ([event]) => event === "SIGTERM",
  )?.[1] as () => void;
  try {
    signal();
    expect(order).toEqual(["setup"]);
    expect(threadsStop).toHaveBeenCalledOnce();
    expect(backendStop).not.toHaveBeenCalled();
    release();
    await host.stop();
    await vi.waitFor(() => expect(host.lifecycle.exit).toHaveBeenCalledWith(0));
    expect(order).toEqual(["setup", "backend"]);
    const exit = host.lifecycle.once.mock.calls.find(
      ([event]) => event === "exit",
    )?.[1] as () => void;
    exit();
    expect(mocks.close).toHaveBeenCalledOnce();
  } finally {
    release();
    await host.stop();
  }
});

it("refuses smoke without a stub before opening the store or attaching a connection", async () => {
  const { startHost } = await import("./host.js");
  const on = vi.fn();
  mocks.close.mockClear();
  expect(() =>
    startHost({
      storePath: "/tmp/unused.sqlite",
      stub: false,
      smoke: true,
      parentPort: { on },
      env: {},
      platform: process.platform,
      pid: 123,
      lifecycle: process,
    }),
  ).toThrow("Smoke requires the stub model");
  expect(on).not.toHaveBeenCalled();
  expect(mocks.close).not.toHaveBeenCalled();
});

it("tags detached tool callbacks with their active turn and logs callbacks with no owner", async () => {
  const host = await composedHost();
  let observe: Parameters<typeof import("./process/conversation.js").createConversationBackend>[2] =
    () => {};
  let release = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const turn = vi.fn(async () => {
    await blocked;
  });
  mocks.createBackend.mockImplementation((_path, _stub, listener) => {
    observe = listener;
    return {
      mode: "stub",
      generation: 1,
      models: async () => ({ models: [{ id: "stub", name: "Stub" }] }),
      turn,
      endSession() {},
      reset: async () => {},
      stop: async () => {},
    };
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    host.attach();
    host.request("owner", "turn.start");
    await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
    observe({ callId: "detached", name: "spi_brief", outcome: "completed" });
    expect(host.sent).toContainEqual(
      expect.objectContaining({
        id: "owner",
        type: "tool.call",
        payload: { callId: "detached", name: "spi_brief", outcome: "completed", arguments: {} },
      }),
    );
    release();
    await vi.waitFor(() =>
      expect(host.sent).toContainEqual(expect.objectContaining({ id: "owner", type: "turn.end" })),
    );
    observe({ callId: "late", name: "spi_brief", outcome: "completed" });
    expect(log).toHaveBeenCalledWith("Tool event has no active turn", "spi_brief", "completed");
    expect(host.sent.filter(({ type }) => type === "tool.call")).toHaveLength(1);
    await host.stop();
    observe({ callId: "stopped", name: "spi_brief", outcome: "completed" });
    expect(host.sent.filter(({ type }) => type === "tool.call")).toHaveLength(1);
  } finally {
    release();
    await host.stop();
    log.mockRestore();
  }
});

it("answers a backend startup failure with host_failed and retries the next serial request", async () => {
  const host = await composedHost();
  mocks.createBackend.mockRejectedValueOnce(new Error("private startup detail")).mockResolvedValue({
    mode: "stub",
    generation: 1,
    models: async () => ({ models: [{ id: "stub", name: "Stub" }] }),
    turn: async () => {},
    endSession() {},
    reset: async () => {},
    stop: async () => {},
  });
  try {
    host.attach();
    host.request("failed");
    host.request("retry");
    await vi.waitFor(() =>
      expect(host.sent).toContainEqual(
        expect.objectContaining({ id: "retry", type: "models.result" }),
      ),
    );
    expect(host.sent).toContainEqual(
      expect.objectContaining({
        id: "failed",
        type: "error",
        payload: { code: "host_failed", message: "Host request failed" },
      }),
    );
    expect(mocks.createBackend).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(host.sent)).not.toContain("private startup detail");
  } finally {
    await host.stop();
  }
});

it("stop waits for an already-started backend and never starts a queued turn", async () => {
  const host = await composedHost();
  let finishStartup: (backend: ConversationBackend) => void = () => {};
  const startup = new Promise<ConversationBackend>((resolve) => {
    finishStartup = resolve;
  });
  const turn = vi.fn();
  const backendStop = vi.fn(async () => {});
  const backend: ConversationBackend = {
    mode: "stub",
    generation: 1,
    models: async () => ({ models: [{ id: "stub", name: "Stub" }] }),
    turn,
    endSession() {},
    reset: async () => {},
    stop: backendStop,
  };
  mocks.createBackend.mockReturnValue(startup);
  try {
    host.attach();
    host.request("starting");
    await vi.waitFor(() => expect(mocks.createBackend).toHaveBeenCalledOnce());
    host.request("queued-turn", "turn.start");
    const stopped = host.stop();
    expect(backendStop).not.toHaveBeenCalled();
    finishStartup(backend);
    await stopped;
    expect(backendStop).toHaveBeenCalledOnce();
    expect(turn).not.toHaveBeenCalled();
    expect(host.sent).toContainEqual(
      expect.objectContaining({
        id: "queued-turn",
        type: "error",
        payload: { code: "host_failed", message: "Host request failed" },
      }),
    );
  } finally {
    finishStartup(backend);
    await host.stop();
  }
});

it("SIGTERM aborts a live turn before waiting for the request queue", async () => {
  const host = await composedHost();
  let abort = () => {};
  const aborted = new Promise<void>((_resolve, reject) => {
    abort = () => reject(new Error("backend stopped"));
  });
  const turn = vi.fn(() => aborted);
  const backendStop = vi.fn(async () => {
    abort();
  });
  mocks.createBackend.mockResolvedValue({
    mode: "stub",
    generation: 1,
    models: async () => ({ models: [{ id: "stub", name: "Stub" }] }),
    turn,
    endSession() {},
    reset: async () => {},
    stop: backendStop,
  });
  try {
    host.attach();
    host.request("live-turn", "turn.start");
    await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
    const signal = host.lifecycle.once.mock.calls.find(
      ([event]) => event === "SIGTERM",
    )?.[1] as () => void;
    signal();
    await vi.waitFor(() => expect(host.lifecycle.exit).toHaveBeenCalledWith(0));
    expect(backendStop).toHaveBeenCalledOnce();
    expect(host.sent).toContainEqual(
      expect.objectContaining({
        id: "live-turn",
        type: "turn.end",
        payload: { reason: "error" },
      }),
    );
  } finally {
    abort();
    await host.stop();
  }
});

it("stop prevents an in-flight turn startup from calling models or turn", async () => {
  const host = await composedHost();
  let finishStartup: (backend: ConversationBackend) => void = () => {};
  const startup = new Promise<ConversationBackend>((resolve) => {
    finishStartup = resolve;
  });
  const models = vi.fn(async () => ({ models: [{ id: "stub", name: "Stub" }] }));
  const turn = vi.fn(async () => {});
  const backendStop = vi.fn(async () => {});
  const backend: ConversationBackend = {
    mode: "stub",
    generation: 1,
    models,
    turn,
    endSession() {},
    reset: async () => {},
    stop: backendStop,
  };
  mocks.createBackend.mockReturnValue(startup);
  try {
    host.attach();
    host.request("starting-turn", "turn.start");
    await vi.waitFor(() => expect(mocks.createBackend).toHaveBeenCalledOnce());
    const stopped = host.stop();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(backendStop).not.toHaveBeenCalled();
    finishStartup(backend);
    await stopped;
    expect(models).not.toHaveBeenCalled();
    expect(turn).not.toHaveBeenCalled();
    expect(backendStop).toHaveBeenCalledOnce();
    expect(host.sent).toContainEqual(
      expect.objectContaining({
        id: "starting-turn",
        type: "error",
        payload: { code: "host_failed", message: "Host request failed" },
      }),
    );
    expect(host.sent).not.toContainEqual(
      expect.objectContaining({ id: "starting-turn", type: "models.result" }),
    );
  } finally {
    finishStartup(backend);
    await host.stop();
  }
});

it("SIGTERM during models exits without starting a turn on the stopped backend", async () => {
  const host = await composedHost();
  let releaseModels = () => {};
  const heldModels = new Promise<void>((resolve) => {
    releaseModels = resolve;
  });
  let releaseTurn = () => {};
  const heldTurn = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const models = vi.fn(async () => {
    await heldModels;
    return { models: [{ id: "stub", name: "Stub" }] };
  });
  const turn = vi.fn(() => heldTurn);
  const backendStop = vi.fn(async () => {
    await heldModels;
  });
  mocks.createBackend.mockResolvedValue({
    mode: "stub",
    generation: 1,
    models,
    turn,
    endSession() {},
    reset: async () => {},
    stop: backendStop,
  } satisfies ConversationBackend);
  try {
    host.attach();
    host.request("listing-turn", "turn.start");
    await vi.waitFor(() => expect(models).toHaveBeenCalledOnce());
    const signal = host.lifecycle.once.mock.calls.find(
      ([event]) => event === "SIGTERM",
    )?.[1] as () => void;
    const at = Date.now();
    signal();
    await vi.waitFor(() => expect(backendStop).toHaveBeenCalledOnce());
    releaseModels();
    await vi.waitFor(() => expect(host.lifecycle.exit).toHaveBeenCalledWith(0), { timeout: 1500 });
    expect(Date.now() - at).toBeLessThan(2000);
    expect(turn).not.toHaveBeenCalled();
    expect(backendStop).toHaveBeenCalledOnce();
    expect(host.sent).toContainEqual(
      expect.objectContaining({
        id: "listing-turn",
        type: "error",
        payload: { code: "host_failed", message: "Host request failed" },
      }),
    );
  } finally {
    releaseModels();
    releaseTurn();
    await host.stop();
  }
});

it("SIGTERM exits within 2000 ms while a backend turn is blocked on an internal await", async () => {
  const host = await composedHost();
  let release = () => {};
  const internalAwait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const turn = vi.fn(async () => {
    await internalAwait;
  });
  const backendStop = vi.fn(async () => {});
  mocks.createBackend.mockResolvedValue({
    mode: "stub",
    generation: 1,
    models: async () => ({ models: [{ id: "stub", name: "Stub" }] }),
    turn,
    endSession() {},
    reset: async () => {},
    stop: backendStop,
  } satisfies ConversationBackend);
  try {
    host.attach();
    host.request("blocked-turn", "turn.start");
    await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
    const signal = host.lifecycle.once.mock.calls.find(
      ([event]) => event === "SIGTERM",
    )?.[1] as () => void;
    const at = Date.now();
    signal();
    await vi.waitFor(() => expect(host.lifecycle.exit).toHaveBeenCalledWith(0), { timeout: 1500 });
    expect(Date.now() - at).toBeLessThan(2000);
    expect(backendStop).toHaveBeenCalledOnce();
    expect(host.sent).toContainEqual(
      expect.objectContaining({
        id: "blocked-turn",
        type: "error",
        payload: { code: "host_failed", message: "Host request failed" },
      }),
    );
  } finally {
    release();
    await host.stop();
  }
});

it("the guarded turn settles and drains queued work before the backend turn returns", async () => {
  const host = await composedHost();
  let release = () => {};
  const heldTurn = new Promise<void>((resolve) => {
    release = resolve;
  });
  const models = vi.fn(async () => ({ models: [{ id: "stub", name: "Stub" }] }));
  const turn = vi.fn(() => heldTurn);
  mocks.createBackend.mockResolvedValue({
    mode: "stub",
    generation: 1,
    models,
    turn,
    endSession() {},
    reset: async () => {},
    stop: async () => {},
  } satisfies ConversationBackend);
  try {
    host.attach();
    host.request("guarded-turn", "turn.start");
    await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
    host.request("queued-list");
    const stopped = host.stop();
    await vi.waitFor(() => {
      for (const id of ["guarded-turn", "queued-list"])
        expect(host.sent).toContainEqual(
          expect.objectContaining({
            id,
            type: "error",
            payload: { code: "host_failed", message: "Host request failed" },
          }),
        );
    });
    await stopped;
    expect(models).toHaveBeenCalledOnce();
    expect(turn).toHaveBeenCalledOnce();
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(host.sent).not.toContainEqual(
      expect.objectContaining({
        id: "guarded-turn",
        type: "turn.end",
        payload: { reason: "completed" },
      }),
    );
  } finally {
    release();
    await host.stop();
  }
});

it("a models call that never settles cannot keep SIGTERM alive", async () => {
  const host = await composedHost();
  const models = vi.fn(() => new Promise<never>(() => {}));
  mocks.createBackend.mockResolvedValue({
    mode: "stub",
    generation: 1,
    models,
    turn: async () => {},
    endSession() {},
    reset: async () => {},
    stop: async () => {},
  } satisfies ConversationBackend);
  host.attach();
  host.request("held-models");
  await vi.waitFor(() => expect(models).toHaveBeenCalledOnce());
  const signal = host.lifecycle.once.mock.calls.find(
    ([event]) => event === "SIGTERM",
  )?.[1] as () => void;
  signal();
  await vi.waitFor(() => expect(host.lifecycle.exit).toHaveBeenCalledWith(0));
  expect(host.sent).not.toContainEqual(
    expect.objectContaining({ id: "held-models", type: "models.result" }),
  );
  await host.stop();
});

it("drops a backend delta after stop answered its turn", async () => {
  const host = await composedHost();
  let delta = (_text: string) => {};
  const turn = vi.fn((_model, _prompt, send) => {
    delta = send;
    return new Promise<void>(() => {});
  });
  mocks.createBackend.mockResolvedValue({
    mode: "stub",
    generation: 1,
    models: async () => ({ models: [{ id: "stub", name: "Stub" }] }),
    turn,
    endSession() {},
    reset: async () => {},
    stop: async () => {},
  } satisfies ConversationBackend);
  host.attach();
  host.request("late-delta", "turn.start");
  await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
  delta("before");
  expect(host.sent).toContainEqual(
    expect.objectContaining({ type: "turn.delta", payload: { text: "before" } }),
  );
  await host.stop();
  const count = host.sent.length;
  delta("after");
  expect(host.sent).toHaveLength(count);
});

it.each([
  ["win32", false],
  ["darwin", true],
] as const)(
  "on %s, clears a stale Packages link before the store opens: kept %s",
  async (platform, kept) => {
    const root = await mkdtemp(join(tmpdir(), "spi-code-stale-packages-"));
    const local = join(root, "thread-runtime", "copilot", "home", "AppData", "Local");
    const target = join(root, "real-local", "Packages");
    const link = join(local, "Packages");
    const isLink = async () =>
      (await lstat(link).catch(() => undefined))?.isSymbolicLink() === true;
    await mkdir(join(target, "app"), { recursive: true });
    await writeFile(join(target, "app", "canary.txt"), "kept");
    await mkdir(local, { recursive: true });
    await symlink(target, link, "junction");
    let linkedAtOpen: boolean | undefined;
    mocks.fakeStore = join(root, "runs.sqlite");
    mocks.storeOpened.mockImplementation((path: string) => {
      if (path === mocks.fakeStore)
        linkedAtOpen = lstatSync(link, { throwIfNoEntry: false }) !== undefined;
    });
    try {
      const { startHost } = await import("./host.js");
      const host = startHost({
        storePath: mocks.fakeStore,
        stub: true,
        smoke: true,
        parentPort: { on: vi.fn() },
        env: {},
        platform,
        pid: 123,
        lifecycle: {
          once: vi.fn().mockReturnThis(),
          exit: vi.fn() as unknown as NodeJS.Process["exit"],
        },
      });
      expect(linkedAtOpen).toBe(kept);
      await expect(isLink()).resolves.toBe(kept);
      await expect(readFile(join(target, "app", "canary.txt"), "utf8")).resolves.toBe("kept");
      await host.stop();
    } finally {
      mocks.storeOpened.mockReset();
      mocks.fakeStore = "/tmp/unused.sqlite";
      await rm(root, { recursive: true, force: true });
    }
  },
);
