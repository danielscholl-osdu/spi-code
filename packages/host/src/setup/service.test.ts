// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type Message,
  PROTOCOL_VERSION,
  type SetupSigninProgress,
  type SetupState,
  type SweepStatus,
} from "@spi-code/contracts";
import {
  cacheSchema,
  createContext,
  type DoctorView,
  type Exec,
  type ExecOutput,
  emptyCache,
  type Facts,
  Sweeper,
  textResult,
} from "@spi-code/core";
import { ToolInstaller } from "@spi-code/tools";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { HostExec, type HostExecLog } from "../exec/host-exec.js";
import { openRunStore } from "../store/store.js";
import { SweepService } from "../sweep/service.js";
import { emptySweepStatus, SWEEP_SCHEDULE } from "../sweep/status.js";
import {
  GLAB_UNREAD_REASON,
  type SetupGit,
  SetupService,
  type SetupServiceOptions,
} from "./service.js";

const GH_FIXTURE = `#!/bin/sh
here="$(cd "$(dirname "$0")" && pwd)"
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
  "auth login")
    printf '! First copy your one-time code: ABCD-1234\\nOpen this URL to continue in your web browser: https://github.com/login/device\\n' >&2
    : > "$mark"
    exit 0;;
esac
echo "spi-fixture-gh $*"
`;
const GH_STATUS_OK =
  "github.com\n  Logged in to github.com account fixture (keyring)\n  - Active account: true\n  - Token: gho_****\n  - Token scopes: 'repo', 'workflow'\n";
const GH_SIGNED_OUT = "You are not logged into any GitHub hosts. To log in, run: gh auth login\n";
const GH_TIMED_OUT =
  "github.com\n  X Timeout trying to log in to github.com account fixture (keyring)\n  - Active account: true\n";
const GH_REFRESH_REJECTED =
  "github.com\n  X Refresh token for github.com account fixture was rejected\n  - Active account: true\n";
const GH_NO_TOKEN =
  "github.com\n  X Failed to log in to github.com account fixture (default)\n  - Active account: true\n  - Error: HTTP 401: Bad credentials (https://api.github.com/)\n";

let directory: string;
let appData: string;
let server: Server | undefined;
let origin: string;
let archive: Buffer;
const services: SetupService[] = [];

beforeEach(async () => {
  server = undefined;
  directory = mkdtempSync(join(tmpdir(), "spi-setup-"));
  appData = join(directory, "app");
  const fixture = join(directory, "fixture");
  mkdirSync(join(fixture, "bin"), { recursive: true });
  writeFileSync(join(fixture, "bin", "gh"), GH_FIXTURE);
  chmodSync(join(fixture, "bin", "gh"), 0o755);
  // Relative paths: GNU tar from Git for Windows reads "C:" in an archive path as a remote host.
  execFileSync("tar", ["-czf", "gh.tar.gz", "-C", "fixture", "bin/gh"], { cwd: directory });
  archive = readFileSync(join(directory, "gh.tar.gz"));
  const listening = createServer((request, response) => {
    if (request.url === "/gh.tar.gz") response.end(archive);
    else response.writeHead(404).end();
  });
  server = listening;
  listening.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listening.once("listening", resolve));
  origin = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const service of services.splice(0)) {
    await service.stop();
    await service.settled();
  }
  const listening = server;
  if (listening) await new Promise<void>((resolve) => listening.close(() => resolve()));
  rmSync(directory, { recursive: true, force: true });
});

function installer(): ToolInstaller {
  const asset = (name: string, sha256: string) => ({
    "darwin-arm64": { url: `${origin}/${name}.tar.gz`, sha256 },
    "win32-x64": { url: `${origin}/${name}.tar.gz`, sha256 },
  });
  const sha = createHash("sha256").update(archive).digest("hex");
  return new ToolInstaller(
    appData,
    {
      tools: [
        { tool: "gh", version: "2.74.0", platforms: asset("gh", sha) },
        { tool: "glab", version: "1.74.0", platforms: asset("glab", "0".repeat(64)) },
      ],
    },
    "darwin-arm64",
  );
}

const git: SetupGit = {
  readiness: async () => ({ state: "ready", version: "2.45.0" }),
  install: async () => {},
};

function setup(overrides: Partial<SetupServiceOptions> & Pick<SetupServiceOptions, "exec">) {
  const sent: Message[] = [];
  const service = new SetupService({
    hasSnapshot: () => false,
    tools: async () => installer(),
    git: async () => git,
    probeSeat: async () => ({ kind: "seat-ok", models: ["auto"] }),
    refreshBudget: async () => ({ remaining: 4000, resetAt: null, deferredAreas: [] }),
    sweepStatus: () => emptySweepStatus(),
    createSweep: () => ({ start: async () => true, sweep: async () => true, stop: async () => {} }),
    onError: (error) => {
      throw error;
    },
    ...overrides,
  });
  services.push(service);
  service.connect((message) => sent.push(message));
  const states = () =>
    sent.flatMap((message) => (message.type === "setup.state" ? [message.payload] : []));
  const progress = () =>
    sent.flatMap((message) => (message.type === "setup.signin.progress" ? [message.payload] : []));
  return { service, sent, states, progress };
}

function row(state: SetupState | undefined, tool: string) {
  return state?.tools.find((entry) => entry.tool === tool);
}

function request(
  type: "setup.install" | "setup.signin",
  payload: { tool: string; token?: string },
) {
  return {
    version: PROTOCOL_VERSION,
    id: `req-${type}`,
    kind: "request",
    type,
    payload,
  } as Message;
}

function hostExec(tools: ToolInstaller, capturedPath = "/usr/bin:/bin"): HostExec {
  return new HostExec({
    appData,
    capturedPath,
    installer: tools,
    env: { HOME: directory, PATH: "/usr/bin:/bin" },
  });
}

/** An Exec that answers each call from `answer`, given the command and its arguments. */
function fakeExec(answer: (cmd: string, args: string[]) => string | undefined): Exec {
  return {
    runText: async (cmd, args) => {
      if (cmd === "gh" && args[1] === "-i") return textResult(readable, {});
      const data = answer(cmd, args);
      return data === undefined
        ? { ok: false, error: "absent", code: null }
        : { ok: true, data, exitCode: 0 };
    },
    runJSON: async () => ({ ok: false, error: "unused", code: null }),
  };
}

const managedGh = {
  readiness: async (tool: string) =>
    tool === "gh" ? { state: "ready" as const, version: "2.74.0" } : { state: "missing" as const },
  install: async () => {},
};

const checkRequest = {
  version: PROTOCOL_VERSION,
  id: "req-setup.check",
  kind: "request",
  type: "setup.check",
  payload: {},
} as const;

it("checks every tool and auth scope, bypasses the cached seat, and publishes a refreshed budget and completion time", async () => {
  let now = new Date("2026-11-08T15:00:00Z");
  const calls: string[] = [];
  const exec = fakeExec((cmd, args) => {
    calls.push(`${cmd} ${args.join(" ")}`);
    if (cmd === "gh" && args[1] === "status") return GH_STATUS_OK;
    if (cmd === "gh" && args[1] === "token") return "gho_fixture";
    if (cmd === "glab" && args[1] === "status") return "Logged in to fixture";
    if (cmd === "glab" && args[0] === "api") return '{"scopes":["api"]}';
    return undefined;
  });
  const readiness = vi.fn(async (_tool: string) => ({
    state: "ready" as const,
    version: "2.74.0",
  }));
  const gitReadiness = vi.fn(git.readiness);
  const probeSeat = vi
    .fn<SetupServiceOptions["probeSeat"]>()
    .mockResolvedValueOnce({ kind: "seat-ok", models: ["auto"] })
    .mockResolvedValue({ kind: "no-seat", reason: "The seat was removed." });
  const refreshBudget = vi.fn(async () => ({
    remaining: 1234,
    resetAt: "2026-11-08T16:00:00Z",
  }));
  const { service, states, sent } = setup({
    exec,
    tools: async () => ({ readiness, install: async () => {} }),
    git: async () => ({ ...git, readiness: gitReadiness }),
    probeSeat,
    refreshBudget,
    clock: { now: () => now },
  });
  await service.refresh();
  expect(probeSeat).toHaveBeenCalledOnce();
  expect(refreshBudget).not.toHaveBeenCalled();
  const previousTime = states().at(-1)?.checkedAt;
  calls.length = 0;
  readiness.mockClear();
  gitReadiness.mockClear();
  now = new Date("2026-11-08T15:05:01Z");

  await service.routes["setup.check"]?.(checkRequest, () => {});

  expect(gitReadiness).toHaveBeenCalledOnce();
  expect(readiness.mock.calls.map(([tool]) => tool)).toEqual(["gh", "glab"]);
  expect(calls).toEqual(
    expect.arrayContaining([
      "gh auth status --hostname github.com",
      "gh auth token --hostname github.com",
      "glab auth status --hostname community.opengroup.org",
      "glab api personal_access_tokens/self --hostname community.opengroup.org",
    ]),
  );
  expect(probeSeat).toHaveBeenCalledTimes(2);
  expect(row(states().at(-1), "copilot")).toMatchObject({
    state: "no-seat",
    reason: "The seat was removed.",
  });
  expect(refreshBudget).toHaveBeenCalledOnce();
  expect(sent).toContainEqual(
    expect.objectContaining({
      type: "sweep.status",
      payload: {
        ...emptySweepStatus(),
        remaining: 1234,
        resetAt: "2026-11-08T16:00:00Z",
        deferredAreas: [],
      },
    }),
  );
  expect(states().at(-1)?.checkedAt).toBe("2026-11-08T15:05:01.000Z");
  expect(states().at(-1)?.checkedAt).not.toBe(previousTime);
});

it("collapses concurrent check requests into one probe, even behind an ordinary refresh", async () => {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const readiness = vi.fn(async () => {
    await held;
    return { state: "ready" as const, version: "2.74.0" };
  });
  const probeSeat = vi.fn(async () => ({ kind: "seat-ok" as const, models: ["auto"] }));
  const refreshBudget = vi.fn(async () => ({
    remaining: 4000,
    resetAt: null,
    deferredAreas: [],
  }));
  const { service, states } = setup({
    exec: fakeExec((cmd, args) =>
      cmd === "gh" && args[1] === "status" ? GH_STATUS_OK : undefined,
    ),
    tools: async () => ({ readiness, install: async () => {} }),
    probeSeat,
    refreshBudget,
    clock: { now: () => new Date("2026-11-08T15:00:00Z") },
  });
  const first = service.routes["setup.check"]?.(checkRequest, () => {});
  const second = service.routes["setup.check"]?.({ ...checkRequest, id: "second" }, () => {});
  release();
  await Promise.all([first, second]);
  expect(readiness).toHaveBeenCalledTimes(4);
  expect(probeSeat).toHaveBeenCalledTimes(2);
  expect(refreshBudget).toHaveBeenCalledOnce();
  expect(states()).toHaveLength(2);

  readiness.mockClear();
  probeSeat.mockClear();
  refreshBudget.mockClear();
  const third = service.routes["setup.check"]?.(checkRequest, () => {});
  const fourth = service.routes["setup.check"]?.({ ...checkRequest, id: "fourth" }, () => {});
  await Promise.all([third, fourth]);
  expect(readiness).toHaveBeenCalledTimes(2);
  expect(probeSeat).toHaveBeenCalledOnce();
  expect(refreshBudget).toHaveBeenCalledOnce();
  expect(states()).toHaveLength(3);
});

it("reports an unavailable budget without retaining stale points, and retries on the next check", async () => {
  const onError = vi.fn();
  const refreshBudget = vi
    .fn<SetupServiceOptions["refreshBudget"]>()
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValue({ remaining: 3000, resetAt: null });
  const deferredAreas = [{ area: "security", reason: "insufficient budget" }];
  const { service, sent, states } = setup({
    exec: fakeExec((cmd, args) =>
      cmd === "gh" && args[1] === "status" ? GH_STATUS_OK : undefined,
    ),
    tools: async () => managedGh,
    refreshBudget,
    sweepStatus: () => ({
      ...emptySweepStatus(),
      remaining: 1000,
      resetAt: null,
      floor: 75,
      deferredAreas,
    }),
    onError,
  });
  await service.refresh();
  await service.routes["setup.check"]?.(checkRequest, () => {});
  expect(onError).toHaveBeenCalledOnce();
  expect(sent).toContainEqual(
    expect.objectContaining({
      type: "sweep.status",
      payload: {
        ...emptySweepStatus(),
        remaining: null,
        resetAt: null,
        floor: 75,
        deferredAreas,
      },
    }),
  );
  expect(states().at(-1)?.checkedAt).toBeDefined();
  await service.routes["setup.check"]?.(checkRequest, () => {});
  expect(refreshBudget).toHaveBeenCalledTimes(2);
  expect(sent.filter(({ type }) => type === "sweep.status").at(-1)).toMatchObject({
    payload: { remaining: 3000, floor: 75, deferredAreas },
  });
});

it("completes a check from a fallback base when the stored sweep status cannot be read", async () => {
  const onError = vi.fn();
  const unreadable = new Error("stored snapshot is unreadable");
  const sweepStatus = vi.fn<SetupServiceOptions["sweepStatus"]>(() => {
    throw unreadable;
  });
  const { service, sent, states } = setup({
    exec: fakeExec((cmd, args) =>
      cmd === "gh" && args[1] === "status" ? GH_STATUS_OK : undefined,
    ),
    tools: async () => managedGh,
    refreshBudget: async () => ({ remaining: 2500, resetAt: "2026-11-08T16:00:00Z" }),
    sweepStatus,
    onError,
  });
  await service.refresh();
  const before = states().length;

  await service.routes["setup.check"]?.(checkRequest, () => {});

  expect(sweepStatus).toHaveBeenCalledOnce();
  expect(onError).toHaveBeenCalledExactlyOnceWith(unreadable);
  expect(states()).toHaveLength(before + 1);
  expect(states().at(-1)?.checkedAt).toBeDefined();
  expect(sent.filter(({ type }) => type === "sweep.status")).toEqual([
    expect.objectContaining({
      payload: {
        ...emptySweepStatus(),
        remaining: 2500,
        resetAt: "2026-11-08T16:00:00Z",
        deferredAreas: [],
      },
    }),
  ]);
});

it("posts checked state before a bounded budget read and leaves ordinary refreshes unblocked", async () => {
  vi.useFakeTimers();
  const refreshBudget = vi.fn<SetupServiceOptions["refreshBudget"]>(() => new Promise(() => {}));
  const onError = vi.fn();
  const { service, states } = setup({
    exec: fakeExec((cmd, args) =>
      cmd === "gh" && args[1] === "status" ? GH_STATUS_OK : undefined,
    ),
    tools: async () => managedGh,
    refreshBudget,
    onError,
  });
  try {
    await service.refresh();
    const completion = vi.fn();
    let done = false;
    const check = Promise.resolve(service.routes["setup.check"]?.(checkRequest, completion)).then(
      () => {
        done = true;
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(states()).toHaveLength(2);
    expect(states().at(-1)?.checkedAt).toBeDefined();
    expect(done).toBe(false);
    expect(completion).not.toHaveBeenCalled();
    await service.refresh();
    await vi.advanceTimersByTimeAsync(5000);
    await check;
    expect(done).toBe(true);
    expect(completion).toHaveBeenCalledExactlyOnceWith({
      version: PROTOCOL_VERSION,
      id: checkRequest.id,
      kind: "event",
      type: "setup.state",
      payload: service.current,
    });
    expect(onError).toHaveBeenCalledOnce();
    expect(refreshBudget.mock.calls[0]?.[0].aborted).toBe(true);
  } finally {
    await service.stop();
    vi.useRealTimers();
  }
});

it("merges fresh budget figures into the latest sweep floor and deferred areas", async () => {
  let release: (rate: { remaining: number; resetAt: string | null }) => void = () => {};
  const held = new Promise<{ remaining: number; resetAt: string | null }>((resolve) => {
    release = resolve;
  });
  let latest: SweepStatus = {
    ...emptySweepStatus(),
    remaining: 1000,
    resetAt: null,
    floor: 75,
  };
  const { service, sent } = setup({
    exec: fakeExec((cmd, args) =>
      cmd === "gh" && args[1] === "status" ? GH_STATUS_OK : undefined,
    ),
    tools: async () => managedGh,
    refreshBudget: () => held,
    sweepStatus: () => latest,
  });
  await service.refresh();
  const check = service.routes["setup.check"]?.(checkRequest, () => {});
  await vi.waitFor(() => expect(service.current?.checkedAt).toBeDefined());
  latest = {
    remaining: 10,
    resetAt: null,
    floor: 125,
    deferredAreas: [{ area: "radar", reason: "insufficient budget" }],
    nextSweepAt: "2026-11-08T15:05:00Z",
    forceCooldownUntil: Date.parse("2026-11-08T15:01:02Z"),
    schedule: SWEEP_SCHEDULE,
    lastSweep: {
      sweep: "sweep-1",
      startedAt: "2026-11-08T15:00:00Z",
      endedAt: "2026-11-08T15:00:02Z",
      outcome: "failed",
      code: "signin",
      requested: true,
    },
  };
  release({ remaining: 1234, resetAt: "2026-11-08T16:00:00Z" });
  await check;
  expect(sent.at(-1)).toMatchObject({ type: "sweep.status" });
  expect(sent.at(-1)?.payload).toEqual({
    ...latest,
    remaining: 1234,
    resetAt: "2026-11-08T16:00:00Z",
  });
});

it("upgrades an already queued ordinary refresh when a check arrives behind it", async () => {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const readiness = vi.fn(managedGh.readiness);
  const probeSeat = vi.fn(async () => ({ kind: "seat-ok" as const, models: ["auto"] }));
  const refreshBudget = vi.fn(async () => ({ remaining: 1000, resetAt: null }));
  const { service } = setup({
    exec: fakeExec((cmd, args) =>
      cmd === "gh" && args[1] === "status" ? GH_STATUS_OK : undefined,
    ),
    tools: async () => ({ ...managedGh, readiness }),
    probeSeat,
    refreshBudget,
  });
  await service.refresh();
  readiness.mockImplementationOnce(async (tool) => {
    await held;
    return managedGh.readiness(tool);
  });
  const running = service.refresh();
  const queued = service.refresh();
  const check = service.routes["setup.check"]?.(checkRequest, () => {});
  release();
  await Promise.all([running, queued, check]);
  expect(probeSeat).toHaveBeenCalledTimes(2);
  expect(refreshBudget).toHaveBeenCalledOnce();
});

it("stamps only forced checks and carries their timestamp through ordinary refreshes", async () => {
  let now = new Date("2026-11-08T15:00:00Z");
  const { service, states } = setup({ exec: fakeExec(() => undefined), clock: { now: () => now } });
  await service.refresh();
  expect(service.current).not.toHaveProperty("checkedAt");
  await service.routes["setup.check"]?.(checkRequest, () => {});
  expect(service.current?.checkedAt).toBe(now.toISOString());
  now = new Date("2026-11-08T15:10:00Z");
  await service.refresh();
  expect(service.current?.checkedAt).toBe("2026-11-08T15:00:00.000Z");
  expect(states()).toHaveLength(2);
});

it.each(["missing", "signed-out"] as const)("skips budget reads when gh is %s", async (state) => {
  const refreshBudget = vi.fn();
  const onError = vi.fn();
  const { service } = setup({
    exec: fakeExec(() => (state === "signed-out" ? GH_SIGNED_OUT : undefined)),
    tools: async () =>
      state === "missing"
        ? { ...managedGh, readiness: async () => ({ state: "missing" as const }) }
        : managedGh,
    refreshBudget,
    onError,
  });
  await service.refresh();
  await service.routes["setup.check"]?.(checkRequest, () => {});
  expect(row(service.current, "gh")?.state).toBe(state);
  expect(refreshBudget).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")(
  "installs gh from the pinned download and runs the managed binary through HostExec",
  async () => {
    const tools = installer();
    mkdirSync(join(appData, "tools", "gh"), { recursive: true });
    writeFileSync(join(appData, "tools", "gh", "signed-in"), "");
    const exec = hostExec(tools);
    const { service, states } = setup({ exec, tools: async () => tools });
    await service.refresh();
    expect(row(states().at(-1), "gh")).toMatchObject({ state: "missing", action: "install" });

    await service.routes["setup.install"]?.(request("setup.install", { tool: "gh" }), () => {});

    const gh = states().flatMap((state) => row(state, "gh")?.state ?? []);
    expect(gh).toEqual(["missing", "installing", "ready"]);
    expect(row(states().at(-1), "gh")).toMatchObject({
      version: "2.74.0",
      scopes: ["repo", "workflow"],
    });
    const result = await exec.runText("gh", ["--version"]);
    expect(result).toMatchObject({ ok: true, data: "spi-fixture-gh --version\n" });
    expect(await tools.binDir("gh")).toBe(join(appData, "tools", "gh", "2.74.0", "bin"));

    await service.routes["setup.install"]?.(request("setup.install", { tool: "glab" }), () => {});
    expect(row(states().at(-1), "glab")).toMatchObject({
      state: "failed",
      action: "install",
      reason: expect.stringContaining("HTTP 404"),
    });
  },
);

it.skipIf(process.platform === "win32")(
  "starts the SweepService once gh signs in with its scopes, and stops it when gh signs out",
  async () => {
    const tools = installer();
    await tools.install("gh");
    const exec = hostExec(tools);
    const path = join(directory, "store.sqlite");
    openRunStore(path).close();
    const db = new DatabaseSync(path);
    const starts: Promise<boolean>[] = [];
    const created = vi.fn();
    let sweep: SweepService | undefined;
    const { service, states, progress } = setup({
      exec,
      tools: async () => tools,
      createSweep: () => {
        created();
        const instance = new SweepService({
          db,
          fleet: "test",
          appData: directory,
          ctx: createContext({}),
          exec,
          factsSchema: z.custom<Facts>(),
          doctor: () => service.doctor(),
          onError: (error) => {
            throw error;
          },
          createSweeper: (options) =>
            new Sweeper({ ...options, areas: [], cacheSchema, emptyCache }),
        });
        sweep = instance;
        return {
          start: () => {
            const started = instance.start();
            starts.push(started);
            return started;
          },
          stop: () => instance.stop(),
          sweep: () => instance.sweep(),
        };
      },
    });
    try {
      await service.refresh();
      expect(row(states().at(-1), "gh")).toMatchObject({ state: "signed-out", action: "signin" });
      expect(states().at(-1)).toMatchObject({
        watchReady: false,
        disabledReason: expect.stringContaining("gh is not signed in"),
      });
      expect(created).not.toHaveBeenCalled();

      await service.routes["setup.signin"]?.(request("setup.signin", { tool: "gh" }), () => {});

      expect(progress().map(({ state }) => state)).toEqual([
        "starting",
        "device-code",
        "waiting",
        "completed",
      ]);
      expect(progress()[1]).toMatchObject({ deviceCode: "ABCD-1234" });
      expect(row(states().at(-1), "gh")).toMatchObject({
        state: "ready",
        scopes: ["repo", "workflow"],
      });
      expect(states().at(-1)).toMatchObject({ watchReady: true, disabledReason: null });
      expect(created).toHaveBeenCalledOnce();
      await expect(starts[0]).resolves.toBe(true);
      expect(sweep?.latest()).toBeDefined();

      await service.refresh();
      expect(created).toHaveBeenCalledOnce();

      // Signed out outside the app: the next window connect re-reads gh and stops the sweep.
      rmSync(join(appData, "tools", "gh", "signed-in"));
      const stop = vi.spyOn(sweep as SweepService, "stop");
      const refresh = vi.spyOn(service, "refresh");
      const reloaded: Message[] = [];
      service.connect((message) => reloaded.push(message));
      expect(refresh).toHaveBeenCalledOnce();
      await refresh.mock.results[0]?.value;
      expect(stop).toHaveBeenCalledOnce();
      expect(reloaded.at(-1)).toMatchObject({
        type: "setup.state",
        payload: {
          watchReady: false,
          disabledReason: expect.stringContaining("gh is not signed in"),
        },
      });
    } finally {
      await service.stop();
      db.close();
    }
  },
);

it("reports missing glab without blocking Watch", async () => {
  const exec = fakeExec((cmd) => (cmd === "gh" ? GH_STATUS_OK : undefined));
  const tools = {
    readiness: async (tool: string) =>
      tool === "gh"
        ? { state: "ready" as const, version: "2.74.0" }
        : { state: "missing" as const },
    install: async () => {},
  };
  const { service, states, progress } = setup({ exec, tools: async () => tools });
  await service.refresh();

  expect(row(states().at(-1), "glab")).toMatchObject({
    state: "missing",
    action: "install",
  });
  expect(states().at(-1)?.watchReady).toBe(true);
  expect(service.doctor()).toEqual({
    state: "partial",
    problems: [row(states().at(-1), "glab")?.reason],
  });

  await service.routes["setup.signin"]?.(request("setup.signin", { tool: "glab" }), () => {});
  expect(progress()).toEqual<SetupSigninProgress[]>([
    {
      requestId: "req-setup.signin",
      tool: "glab",
      state: "failed",
      reason: "Paste a GitLab token to sign in glab.",
    },
  ]);
});

it.each(
  (["git", "gh", "glab"] as const).flatMap((tool) =>
    [{ state: "missing" as const }, { state: "failed" as const, error: "HTTP 500" }].map(
      (readiness) => [tool, readiness.state, readiness] as const,
    ),
  ),
)(
  "offers no Install for a %s whose version probe timed out, though its managed copy is %s",
  async (tool, _state, readiness) => {
    let error = "Command timed out after 10000ms.";
    const exec: Exec = {
      runText: async () => ({ ok: false, error, code: null }),
      runJSON: async () => ({ ok: false, error: "unused", code: null }),
    };
    const { service } = setup({
      exec,
      tools: async () => ({ readiness: async () => readiness, install: async () => {} }),
      git: async () => ({ ...git, readiness: async () => readiness }),
    });
    const timedOut = row(await service.refresh(), tool);
    expect(timedOut).toMatchObject({ state: "failed", action: "attention" });
    expect(timedOut?.reason).toMatch(new RegExp(`^${tool} timed out\\.`));
    error = `spawn ${tool} ENOENT`;
    expect(row(await service.refresh(), tool)).toMatchObject({
      state: readiness.state,
      action: "install",
    });
  },
);

it.each(["git", "gh"] as const)("keeps Watch ready when %s needs an update", async (tool) => {
  const exec = fakeExec((cmd, args) => {
    if (cmd === "gh" && args[1] === "status") return GH_STATUS_OK;
    if (cmd === "gh" && args[1] === "token") return "gho_fixture";
    return undefined;
  });
  const start = vi.fn(async () => true);
  const createSweep = vi.fn(() => ({ start, sweep: async () => true, stop: async () => {} }));
  const { service, states } = setup({
    exec,
    git: async () => ({
      ...git,
      readiness: async () => ({
        state: tool === "git" ? "needs-update" : "ready",
        version: "2.45.0",
      }),
    }),
    tools: async () => ({
      ...managedGh,
      readiness: async (name) =>
        name === "gh"
          ? { state: tool === "gh" ? "needs-update" : "ready", version: "2.74.0" }
          : { state: "missing" },
    }),
    createSweep,
  });
  await service.refresh();
  expect(row(states().at(-1), tool)).toMatchObject({ state: "needs-update", action: "install" });
  expect(states().at(-1)).toMatchObject({ watchReady: true, disabledReason: null });
  expect(createSweep).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledOnce();
});

it("refuses Try again and Sweep now while a tool blocks Watch, forcing only Sweep now when ready", async () => {
  let signedIn = false;
  const sweep = vi.fn(async () => true);
  const scopedRead = vi.fn(async () => true);
  const start = vi.fn(async () => true);
  const { service } = setup({
    exec: fakeExec((cmd, args) => {
      if (cmd === "gh" && args[1] === "status") return signedIn ? GH_STATUS_OK : GH_SIGNED_OUT;
      if (cmd === "gh" && args[1] === "token" && signedIn) return "gho_fixture";
      return undefined;
    }),
    tools: async () => managedGh,
    createSweep: () => ({ start, sweep, scopedRead, stop: async () => {} }),
  });
  await expect(service.requestSweep()).rejects.toThrow("Watch is not ready");
  await service.refresh();
  await expect(service.requestSweep()).rejects.toThrow("Watch is not ready");
  await expect(service.requestSweep({ now: true })).rejects.toThrow("Watch is not ready");
  await expect(service.requestSweep({ scope: "rollout" })).rejects.toThrow("Watch is not ready");
  expect(start).not.toHaveBeenCalled();
  expect(sweep).not.toHaveBeenCalled();
  signedIn = true;
  await service.refresh();
  await expect(service.requestSweep()).resolves.toBe(true);
  expect(sweep).toHaveBeenCalledExactlyOnceWith(false, true);
  await expect(service.requestSweep({ now: true })).resolves.toBe(true);
  expect(sweep).toHaveBeenLastCalledWith(true, true);
  await expect(service.requestSweep({ scope: "rollout" })).resolves.toBe(true);
  expect(scopedRead).toHaveBeenCalledOnce();
  signedIn = false;
  await service.refresh();
  await expect(service.requestSweep()).rejects.toThrow("Watch is not ready");
  await expect(service.requestSweep({ now: true })).rejects.toThrow("Watch is not ready");
  expect(sweep).toHaveBeenCalledTimes(2);
  await service.stop();
  await expect(service.requestSweep()).rejects.toThrow("Watch is not ready");
});

it.each(["git", "gh"] as const)(
  "refuses Try again and Sweep now for blocking %s even with a sweep instance",
  async (tool) => {
    const sweep = vi.fn(async () => true);
    const start = vi.fn(async () => true);
    const { service } = setup({
      exec: fakeExec((cmd, args) => {
        if (cmd === "gh" && args[1] === "status") return GH_STATUS_OK;
        if (cmd === "gh" && args[1] === "token") return "gho_fixture";
        return undefined;
      }),
      tools: async () => managedGh,
      createSweep: () => ({ start, sweep, stop: async () => {} }),
    });
    await service.refresh();
    expect(start).toHaveBeenCalledOnce();
    const row = service.current?.tools.find((row) => row.tool === tool);
    if (!row) throw new Error("Missing readiness fixture row");
    row.state = tool === "git" ? "missing" : "signed-out";
    await expect(service.requestSweep()).rejects.toThrow("Watch is not ready");
    await expect(service.requestSweep({ now: true })).rejects.toThrow("Watch is not ready");
    expect(sweep).not.toHaveBeenCalled();
  },
);

it("sends setup.state to each fresh connection", async () => {
  const exec = fakeExec((_cmd, args) => (args[0] === "--version" ? undefined : GH_STATUS_OK));
  const tools = {
    readiness: async () => ({ state: "missing" as const }),
    install: async () => {},
  };
  const { service, states } = setup({ exec, tools: async () => tools });
  await vi.waitFor(() => expect(states()).toHaveLength(1));
  expect(states()[0]).toMatchObject({ watchReady: false });

  const reloaded: Message[] = [];
  service.connect((message) => reloaded.push(message));
  expect(reloaded.map(({ type }) => type)).toEqual(["setup.state"]);
  expect(reloaded[0]?.payload).toEqual(states()[0]);
});

it("settles a stopped service only after the reconnect read it left running has written its last file", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const late = join(appData, "kube");
  let reads = 0;
  const exec: Exec = {
    runText: async (cmd, args) => {
      if (cmd === "gh" && args[1] === "status") {
        reads += 1;
        await gate;
        mkdirSync(late, { recursive: true });
      }
      return { ok: false, error: "absent", code: null };
    },
    runJSON: async () => ({ ok: false, error: "unused", code: null }),
  };
  const { service } = setup({ exec, tools: async () => managedGh });
  await vi.waitFor(() => expect(reads).toBe(1));
  service.connect(() => {});
  await service.stop();

  let settled = false;
  const settling = service.settled().then(() => {
    settled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);

  release();
  await settling;
  expect(reads).toBe(2);
  expect(existsSync(late)).toBe(true);
  expect(row(service.current, "gh")).toMatchObject({ state: "failed" });
  rmSync(directory, { recursive: true });
  expect(existsSync(directory)).toBe(false);
});

it("probes no tool for a check still reading the PATH when Setup stops", async () => {
  let release = () => {};
  const retryPath = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const calls: string[] = [];
  const refreshBudget = vi.fn(async () => ({ remaining: 1, resetAt: null }));
  const { service, states } = setup({
    exec: fakeExec((cmd) => {
      calls.push(cmd);
      return undefined;
    }),
    tools: async () => managedGh,
    refreshBudget,
    retryPath,
  });
  await vi.waitFor(() => expect(states()).toHaveLength(1));
  await service.settled();
  calls.length = 0;

  const check = Promise.resolve(service.routes["setup.check"]?.(checkRequest, () => {}));
  const refused = expect(check).rejects.toThrow("Setup is stopped.");
  await vi.waitFor(() => expect(retryPath).toHaveBeenCalledOnce());
  await service.stop();
  release();
  await refused;
  await service.settled();
  expect(calls).toEqual([]);
  expect(refreshBudget).not.toHaveBeenCalled();
  expect(states()).toHaveLength(1);
});

it("rejects settling after its bound, naming the reads a hung gh still holds", async () => {
  vi.useFakeTimers();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    let reads = 0;
    const exec: Exec = {
      runText: async (cmd, args) => {
        if (cmd === "gh" && args[1] === "status") {
          reads += 1;
          await gate;
        }
        return { ok: false, error: "absent", code: null };
      },
      runJSON: async () => ({ ok: false, error: "unused", code: null }),
    };
    const { service } = setup({ exec, tools: async () => managedGh });
    await vi.waitFor(() => expect(reads).toBe(1));
    service.connect(() => {});
    await service.stop();

    let outcome: unknown;
    const settling = service.settled().then(
      () => {
        outcome = "settled";
      },
      (error: unknown) => {
        outcome = error;
      },
    );
    await vi.advanceTimersByTimeAsync(9_999);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await settling;
    expect(outcome).toEqual(
      new Error("Setup did not settle within 10000 ms: a queued refresh, a refresh still running."),
    );
  } finally {
    release();
    vi.useRealTimers();
  }
});

it.skipIf(process.platform === "win32")(
  "uses a signed-in gh from the login-shell PATH when no managed copy exists",
  async () => {
    const shell = join(directory, "shell", "bin");
    mkdirSync(shell, { recursive: true });
    writeFileSync(join(shell, "gh"), GH_FIXTURE);
    chmodSync(join(shell, "gh"), 0o755);
    writeFileSync(join(directory, "signed-in"), "");
    const tools = installer();
    const created = vi.fn();
    const { service, states } = setup({
      exec: hostExec(tools, `${shell}:/usr/bin:/bin`),
      tools: async () => tools,
      createSweep: () => {
        created();
        return { start: async () => true, sweep: async () => true, stop: async () => {} };
      },
    });
    await service.refresh();

    expect(await tools.readiness("gh")).toEqual({ state: "missing" });
    expect(row(states().at(-1), "gh")).toMatchObject({
      state: "ready",
      action: null,
      scopes: ["repo", "workflow"],
      reason: "Using gh from the login-shell PATH.",
    });
    expect(states().at(-1)).toMatchObject({ watchReady: true, disabledReason: null });
    expect(created).toHaveBeenCalledOnce();
  },
);

it("re-reads on its interval, stops the sweep after an outside sign-out, and re-probes the seat on an account switch", async () => {
  let signedIn = true;
  let token = "gho_first";
  const exec = fakeExec((cmd, args) => {
    if (cmd === "gh" && args[1] === "status") return signedIn ? GH_STATUS_OK : GH_SIGNED_OUT;
    if (cmd === "gh" && args[1] === "token") return signedIn ? token : undefined;
    return undefined;
  });
  const stop = vi.fn(async () => {});
  const probeSeat = vi.fn(async () => ({ kind: "seat-ok" as const, models: ["auto"] }));
  const { states } = setup({
    exec,
    tools: async () => managedGh,
    probeSeat,
    intervalMs: 20,
    createSweep: () => ({ start: async () => true, sweep: async () => true, stop }),
  });
  await vi.waitFor(() => expect(states().at(-1)?.watchReady).toBe(true));
  expect(probeSeat).toHaveBeenCalledOnce();

  token = "gho_second";
  await vi.waitFor(() => expect(probeSeat).toHaveBeenCalledTimes(2));

  signedIn = false;
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  expect(states().at(-1)).toMatchObject({ watchReady: false });
});

it.each(["auth status", "auth token", "the seat's own auth token"])(
  "keeps what it knew of gh and Copilot while gh cannot start for %s, and says why when it knew nothing",
  async (which) => {
    const full = "gh did not start: 68 gh commands have not finished.";
    let refused = true;
    const answers = fakeExec((cmd, args) => {
      if (cmd !== "gh") return undefined;
      return args[1] === "status" ? GH_STATUS_OK : args[1] === "token" ? "gho_first" : undefined;
    });
    const { service, states } = setup({
      exec: {
        ...answers,
        runText: async (cmd, args, opts) =>
          refused && cmd === "gh" && `${args[0]} ${args[1]}` === which
            ? { ok: false, error: full, code: null }
            : answers.runText(cmd, args, opts),
      },
      tools: async () => managedGh,
      probeSeat: async () =>
        refused && which.startsWith("the seat")
          ? { kind: "error", reason: full }
          : { kind: "seat-ok", models: ["auto"] },
    });
    const check = async () => {
      const seen = states().length;
      await service.routes["setup.check"]?.(checkRequest, () => {});
      await vi.waitFor(() => expect(states().length).toBeGreaterThan(seen));
      return states().at(-1);
    };
    const unread = await check();
    expect(row(unread, "copilot")).toMatchObject({ state: "failed", action: "attention" });
    expect(row(unread, which === "auth status" ? "gh" : "copilot")?.reason).toContain(
      "68 gh commands have not finished.",
    );
    refused = false;
    expect(row(await check(), "copilot")).toMatchObject({ state: "ready" });
    refused = true;
    const kept = await check();
    expect(row(kept, "copilot")).toMatchObject({ state: "ready" });
    expect(kept?.watchReady).toBe(true);
  },
);

const named = (text: string, account: string) =>
  text.replace("account fixture", `account ${account}`);
const ALICE = named(GH_STATUS_OK, "alice");
const BOB = named(GH_STATUS_OK, "bob");
const ALICE_TIMED_OUT = named(GH_TIMED_OUT, "alice");
const BOB_TIMED_OUT = named(GH_TIMED_OUT, "bob");
const KILLED = undefined;

/** One check of gh, or the one that follows an in-app sign-in with the given end. */
type GhStep = [
  gh: string | undefined,
  watch: boolean,
  copilot: string,
  signin?: "completed" | "failed",
];

it.each<[string, GhStep[]]>([
  [
    "keeps Watch on after a good check, until gh is signed out",
    [
      [GH_STATUS_OK, true, "ready"],
      [GH_TIMED_OUT, true, "ready"],
      [GH_TIMED_OUT, true, "ready"],
      [GH_SIGNED_OUT, false, "signed-out"],
      [GH_TIMED_OUT, false, "failed"],
      [GH_STATUS_OK, true, "ready"],
    ],
  ],
  [
    "keeps Watch off from the first check until a good one",
    [
      [GH_TIMED_OUT, false, "failed"],
      [GH_TIMED_OUT, false, "failed"],
      [GH_STATUS_OK, true, "ready"],
    ],
  ],
  [
    "keeps Watch off after a missing scope",
    [
      [GH_STATUS_OK, true, "ready"],
      [GH_STATUS_OK.replace(", 'workflow'", ""), false, "ready"],
      [GH_TIMED_OUT, false, "ready"],
    ],
  ],
  [
    "keeps Watch off after a rejected refresh token, whose login gh removed",
    [
      [GH_STATUS_OK, true, "ready"],
      [GH_REFRESH_REJECTED, false, "signed-out"],
      [GH_NO_TOKEN, false, "signed-out"],
      [GH_NO_TOKEN, false, "signed-out"],
      [GH_STATUS_OK, true, "ready"],
    ],
  ],
  [
    "offers Sign in from the first check after a restart, once gh removed the login",
    [
      [GH_NO_TOKEN, false, "signed-out"],
      [GH_NO_TOKEN, false, "signed-out"],
    ],
  ],
  [
    "starts Watch again by itself once a locked keyring opens",
    [
      [GH_STATUS_OK, true, "ready"],
      [GH_NO_TOKEN, false, "signed-out"],
      [GH_STATUS_OK, true, "ready"],
    ],
  ],
  [
    "keeps Watch on for the account it was proved for, or when the check names none",
    [
      [ALICE, true, "ready"],
      [ALICE_TIMED_OUT, true, "ready"],
      [KILLED, true, "ready"],
    ],
  ],
  [
    "stops Watch once a check that could not be made names another account",
    [
      [ALICE, true, "ready"],
      [BOB_TIMED_OUT, false, "failed"],
      [KILLED, false, "failed"],
      [ALICE_TIMED_OUT, false, "failed"],
      [BOB, true, "ready"],
      [BOB_TIMED_OUT, true, "ready"],
    ],
  ],
  [
    "stops Watch after a finished sign-in until a good check",
    [
      [ALICE, true, "ready"],
      [KILLED, false, "failed", "completed"],
      [ALICE_TIMED_OUT, false, "failed"],
      [ALICE, true, "ready"],
      [BOB_TIMED_OUT, false, "failed", "completed"],
    ],
  ],
  [
    "keeps Watch on after a sign-in that failed",
    [
      [ALICE, true, "ready"],
      [ALICE_TIMED_OUT, true, "failed", "failed"],
    ],
  ],
])("through a run of gh checks, %s", async (_case, steps) => {
  let gh = steps[0]?.[0];
  let login: GhStep[3];
  let running = 0;
  const { service, sent } = setup({
    exec: fakeExec((cmd, args) => {
      if (cmd !== "gh") return undefined;
      if (args[1] === "login") return login === "completed" ? "" : undefined;
      return args[1] === "status" ? gh : args[1] === "token" ? "gho_fixture" : undefined;
    }),
    tools: async () => managedGh,
    createSweep: () => ({
      start: async () => {
        running++;
        return true;
      },
      sweep: async () => true,
      stop: async () => {
        running--;
      },
    }),
  });
  for (const [index, [answer, watch, copilot, signin]] of steps.entries()) {
    await service.settled();
    gh = answer;
    login = signin;
    if (signin)
      await service.routes["setup.signin"]?.(request("setup.signin", { tool: "gh" }), () => {});
    const state = signin ? service.current : await service.refresh();
    if (!state) throw new Error("no state");
    const at = `step ${index + 1}`;
    expect(state.watchReady, at).toBe(watch);
    expect(running, at).toBe(watch ? 1 : 0);
    expect(row(state, "copilot")?.state, at).toBe(copilot);
    const requested = service.requestSweep({ now: true });
    if (watch) await expect(requested, at).resolves.toBe(true);
    else await expect(requested, at).rejects.toThrow("Watch is not ready");
    if (copilot === "signed-out") {
      expect(row(state, "gh"), at).toMatchObject({ state: "signed-out", action: "signin" });
    }
    if (answer !== KILLED && !answer.includes("Timeout")) continue;
    expect(row(state, "gh"), at).toMatchObject({ state: "failed", action: "attention" });
    if (!watch) expect(state.disabledReason, at).toContain("gh sign-in could not be checked");
  }
  expect(JSON.stringify(sent)).not.toMatch(/alice|bob/);
});

it.each([
  ["the first check", "status", true],
  ["a later check", "status", false],
  ["a check at its Copilot probe", "token", false],
])("drops %s once a sign-in that began after it has finished", async (_case, call, first) => {
  let gh: string | undefined = first ? ALICE : GH_SIGNED_OUT;
  let release = () => {};
  let held: Promise<void> | undefined;
  const hold = () => {
    held = new Promise((resolve) => {
      release = resolve;
    });
  };
  if (first) hold();
  const answers = fakeExec((cmd, args) => {
    if (cmd !== "gh") return undefined;
    return args[1] === "status" ? gh : args[1] === "token" ? "gho_fixture" : "";
  });
  const reached = vi.fn();
  const createSweep = vi.fn(() => ({
    start: async () => true,
    sweep: async () => true,
    stop: async () => {},
  }));
  const { service, progress, states } = setup({
    exec: {
      ...answers,
      runText: async (cmd, args, options) => {
        const answer = answers.runText(cmd, args, options);
        if (cmd === "gh" && args[1] === call && held) {
          reached();
          await held;
        }
        return answer;
      },
    },
    tools: async () => managedGh,
    createSweep,
  });
  if (!first) {
    await service.settled();
    gh = ALICE;
    hold();
  }
  const before = first ? undefined : service.refresh();
  await vi.waitFor(() => expect(reached).toHaveBeenCalled());
  gh = KILLED;
  const signin = service.routes["setup.signin"]?.(
    request("setup.signin", { tool: "gh" }),
    () => {},
  );
  await vi.waitFor(() => expect(progress().at(-1)?.state).toBe("completed"));
  release();
  await signin;
  await service.settled();
  if (before) expect(await before).toEqual(service.current);
  expect(createSweep).not.toHaveBeenCalled();
  expect(states().map((state) => state.watchReady)).toEqual(first ? [false] : [false, false]);
  expect(states().map((state) => row(state, "copilot")?.state)).toEqual(
    first ? ["failed"] : ["signed-out", "failed"],
  );
});

it("starts a sweep again at the next ready read after its start rejected", async () => {
  let signedIn = false;
  const errors: unknown[] = [];
  const start = vi
    .fn<() => Promise<boolean>>()
    .mockRejectedValueOnce(new Error("prune failed"))
    .mockResolvedValue(true);
  const createSweep = vi.fn(() => ({ start, sweep: async () => true, stop: async () => {} }));
  const { service, states } = setup({
    exec: fakeExec((cmd) => (cmd === "gh" && signedIn ? GH_STATUS_OK : undefined)),
    tools: async () => managedGh,
    createSweep,
    onError: (error) => errors.push(error),
  });
  await vi.waitFor(() => expect(states()).toHaveLength(1));
  signedIn = true;
  await service.refresh();
  await vi.waitFor(() => expect(errors).toHaveLength(1));
  expect(start).toHaveBeenCalledOnce();

  await service.refresh();
  expect(createSweep).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledTimes(2);
  await service.refresh();
  expect(start).toHaveBeenCalledTimes(2);
});

it("fails Check Again after sign-in while the sweep's start throws, and retries it on the next read", async () => {
  let signedIn = false;
  const errors: unknown[] = [];
  const start = vi.fn<() => Promise<boolean>>(() => {
    throw new Error("start threw");
  });
  const createSweep = vi.fn(() => ({ start, sweep: async () => true, stop: async () => {} }));
  const { service, states } = setup({
    exec: fakeExec((cmd) => (cmd === "gh" && signedIn ? GH_STATUS_OK : undefined)),
    tools: async () => managedGh,
    createSweep,
    onError: (error) => errors.push(error),
  });
  await vi.waitFor(() => expect(states()).toHaveLength(1));
  signedIn = true;

  await expect(service.routes["setup.check"]?.(checkRequest, () => {})).rejects.toThrow(
    "start threw",
  );
  await expect(service.routes["setup.check"]?.(checkRequest, () => {})).rejects.toThrow(
    "start threw",
  );
  expect(start).toHaveBeenCalledTimes(2);
  expect(errors).toEqual([]);

  start.mockResolvedValue(true);
  await service.refresh();
  expect(createSweep).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledTimes(3);
});

/** Setup whose glab and Copilot reads wait until the test answers them. */
function heldReads(overrides: Partial<SetupServiceOptions> = {}, gh = GH_STATUS_OK) {
  let answerGlab: (ready: boolean) => void = () => {};
  let answerSeat: () => void = () => {};
  const glab = new Promise<boolean>((resolve) => {
    answerGlab = resolve;
  });
  const seat = new Promise<void>((resolve) => {
    answerSeat = resolve;
  });
  const start = vi.fn(async () => true);
  const sweep = vi.fn(async () => true);
  const createSweep = vi.fn(() => ({ start, sweep, stop: async () => {} }));
  const fixture = setup({
    hasSnapshot: () => true,
    exec: {
      runText: async (cmd, args) => {
        if (cmd === "gh" && args[1] === "-i") return textResult(readable, {});
        const data =
          cmd === "gh" && args[1] === "status"
            ? gh
            : cmd === "glab" && args[1] === "status" && (await glab)
              ? "Logged in to fixture"
              : cmd === "glab" && args[0] === "api"
                ? '{"scopes":["api"]}'
                : undefined;
        return data === undefined
          ? { ok: false, error: "absent", code: null }
          : { ok: true, data, exitCode: 0 };
      },
      runJSON: async () => ({ ok: false, error: "unused", code: null }),
    },
    tools: async () => ({
      readiness: async () => ({ state: "ready", version: "2.74.0" }),
      install: async () => {},
    }),
    probeSeat: async () => {
      await seat;
      return { kind: "seat-ok", models: ["auto"] };
    },
    createSweep,
    ...overrides,
  });
  return { ...fixture, answerGlab, answerSeat, start, sweep, createSweep };
}

const ticks = () => new Promise((resolve) => setImmediate(resolve));

// gh api -i writes the status, headers and body to stdout even on HTTP failure.
// https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api#personal-access-tokens-and-saml-sso
const authorize = "https://github.com/orgs/Azure/sso?authorization_request=fixture%2B123";
const stack = "repos/Azure/osdu-spi-stack";
const template = "repos/Azure/osdu-spi";
function response(status: string, headers = "", message = "Forbidden"): ExecOutput {
  const ok = status === "200 OK";
  const body = ok
    ? '{"id":123,"description":null}'
    : JSON.stringify({ message, status: status.slice(0, 3) });
  return {
    stdout: `HTTP/2.0 ${status}\nContent-Type: application/json; charset=utf-8\r\nX-Github-Request-Id: 1A3C:27AE:1BD5:61FA:67673ACE\r\n${headers}\r\n\r\n${body}`,
    stderr: ok ? "" : `gh: ${message} (HTTP ${status.slice(0, 3)})\n`,
    exit: ok ? 0 : 1,
  };
}
const readable = response("200 OK", "X-Ratelimit-Remaining: 4123");
const hidden = response("404 Not Found", "", "Not Found");
const forbidden = response(
  "403 Forbidden",
  "X-Ratelimit-Remaining: 843",
  "Resource not accessible by integration",
);
const sso = (value: string) =>
  response(
    "403 Forbidden",
    `X-Github-Sso: ${value}\r\nX-Ratelimit-Remaining: 843`,
    "Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.",
  );

function program(hasSnapshot = false, status = ALICE, options: Partial<SetupServiceOptions> = {}) {
  const api = vi.fn(async (_repo: string): Promise<ExecOutput> => readable);
  const login: { status: string; token: string | Promise<string> } = {
    status,
    token: "gho_fixture",
  };
  const start = vi.fn(async () => true);
  const stop = vi.fn(async () => {});
  const fixture = setup({
    ...options,
    hasSnapshot: () => hasSnapshot,
    tools: async () => managedGh,
    createSweep: () => ({ start, stop, sweep: async () => true }),
    exec: {
      runJSON: async () => {
        throw new Error("unexpected JSON");
      },
      runText: async (cmd, args, opts = {}) => {
        if (cmd !== "gh") return { ok: false, error: "absent", code: null };
        if (args[0] === "auth") {
          const data =
            args[1] === "status" ? login.status : args[1] === "token" ? await login.token : "";
          return { ok: true, data, exitCode: 0 };
        }
        if (args[0] !== "api" || args[1] !== "-i" || !args[2] || !opts.timeoutMs)
          return { ok: false, error: "unexpected read", code: null };
        return textResult(await api(args[2]), opts);
      },
    },
  });
  return { ...fixture, api, login, start, stop };
}

it.each([
  [GH_SIGNED_OUT, "signed-out"],
  [GH_STATUS_OK.replace(", 'workflow'", ""), "scope-missing"],
  [GH_STATUS_OK.replace("gho_", "ghp_"), "classic-token"],
])("leaves an ineligible gh alone (%s)", async (status, state) => {
  const { service, api, start } = program(false, status);
  await service.settled();
  expect(row(service.current, "gh")?.state).toBe(state);
  expect(service.current?.watchReady).toBe(false);
  expect(start).not.toHaveBeenCalled();
  expect(api).not.toHaveBeenCalled();
});

it.each([
  [
    "401",
    response("401 Unauthorized", "", "Bad credentials"),
    { state: "signed-out", action: "signin" },
  ],
  [
    "required",
    sso(`required; url=${authorize}`),
    {
      state: "sso-required",
      action: "authorize",
      authorizeUrl: authorize,
      sso: { owner: "Azure", url: "https://github.com/orgs/Azure/sso" },
    },
  ],
  [
    "partial",
    sso("partial-results; organizations=21955855,20582480"),
    {
      state: "sso-required",
      action: "authorize",
      authorizeUrl: "https://github.com/orgs/Azure/sso",
    },
  ],
  [
    "unsafe",
    sso("required; url=https://github.com.example.org/orgs/Azure/sso"),
    {
      state: "sso-required",
      action: "authorize",
      authorizeUrl: "https://github.com/orgs/Azure/sso",
    },
  ],
  ["404", hidden, { state: "no-access", reason: expect.stringContaining("Azure/osdu-spi-stack") }],
  [
    "403",
    forbidden,
    { state: "no-access", reason: expect.stringContaining("Azure/osdu-spi-stack") },
  ],
] as const)(
  "keeps Watch off for a definite program refusal (%s) until Check all succeeds",
  async (_, answer, expected) => {
    const { service, api, sent, start } = program();
    api.mockResolvedValueOnce(answer);
    await service.settled();
    expect(row(service.current, "gh")).toMatchObject(expected);
    if (expected.state === "signed-out")
      expect(row(service.current, "copilot")?.state).toBe("signed-out");
    expect(service.current?.watchReady).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(JSON.stringify(sent)).not.toMatch(/alice|gho_fixture|example.org/);
    await service.routes["setup.check"]?.(checkRequest, () => {});
    expect(row(service.current, "gh")?.state).toBe("ready");
    expect(service.current?.watchReady).toBe(true);
    expect(start).toHaveBeenCalledOnce();
  },
);

const offline: ExecOutput = { stdout: "", stderr: "error connecting to api.github.com\n", exit: 1 };
const partial = "X-Github-Sso: partial-results; organizations=111,222";
const oldStatus =
  "github.com\n  ✓ Logged in to github.com as alice (keyring)\n  ✓ Token: gho_****\n  ✓ Token scopes: repo, workflow\n";
const uncheckedReads: [string, ExecOutput][] = [
  ["timeout", { stdout: "", stderr: "", error: "Command timed out after 10000ms.", exit: null }],
  ["offline", offline],
  ["server", response("503 Service Unavailable", "", "Service Unavailable")],
  ["gateway", response("502 Bad Gateway", "", "Bad Gateway")],
  ["rate limit", response("429 Too Many Requests", "Retry-After: 60")],
  ["primary", response("403 Forbidden", "x-ratelimit-remaining: 0")],
  ["retry after", response("403 Forbidden", "Retry-After: 60")],
  ["secondary", response("403 Forbidden", "", "You have exceeded a secondary rate limit.")],
  ["abuse", response("403 Forbidden", "", "You have triggered an abuse detection mechanism.")],
  [
    "body only",
    response(
      "403 Forbidden",
      "X-Ratelimit-Remaining: 12",
      "API rate limit exceeded for user ID 1.",
    ),
  ],
  ["stderr only", { ...forbidden, stderr: "gh: API rate limit exceeded (HTTP 403)\n" }],
  [
    "partial with primary limit",
    response("403 Forbidden", `${partial}\r\nX-Ratelimit-Remaining: 0`),
  ],
  ["partial with retry", response("403 Forbidden", `${partial}\r\nRetry-After: 60`)],
  [
    "partial with secondary limit",
    response("403 Forbidden", partial, "You have exceeded a secondary rate limit."),
  ],
  [
    "required with limit",
    response(
      "403 Forbidden",
      `X-Github-Sso: required; url=${authorize}\r\nX-Ratelimit-Remaining: 0`,
    ),
  ],
  [
    "proxy 403",
    {
      ...offline,
      stdout:
        "HTTP/1.1 403 Forbidden\r\nContent-Type: text/html\r\nServer: proxy\r\n\r\n<html>Blocked by policy</html>",
    },
  ],
  [
    "proxy 404",
    {
      ...offline,
      stdout: "HTTP/1.1 404 Not Found\r\nContent-Type: text/html\r\n\r\n<html>nope</html>",
    },
  ],
  ["no headers", { ...offline, stdout: "HTTP/1.1 403 Forbidden\r\n\r\nX-GitHub-Request-Id: body" }],
  ["nonzero 200", { ...readable, exit: 1 }],
  ["leading blank", { ...hidden, stdout: `\n${hidden.stdout}` }],
  ["empty", { ...offline, stderr: "" }],
  ["raw", { stdout: "gateway: HTTP 404", stderr: "", exit: 1 }],
];
for (const snapshot of [true, false]) {
  it.each(uncheckedReads)(
    `retries unchecked %s with snapshot ${snapshot} and caches only success`,
    async (_, answer) => {
      const { service, api, start } = program(snapshot);
      api.mockResolvedValueOnce(answer);
      await service.settled();
      expect(row(service.current, "gh")?.state).toBe(snapshot ? "ready" : "access-unchecked");
      expect(service.current?.watchReady).toBe(snapshot);
      expect(start).toHaveBeenCalledTimes(snapshot ? 1 : 0);
      await service.refresh();
      await service.refresh();
      expect(api.mock.calls.flat()).toEqual([stack, template, stack, template]);
      expect(start).toHaveBeenCalledOnce();
    },
  );
}

it("retries a thrown read on an update without blocking Watch", async () => {
  const { service, api, start } = program(true);
  api.mockRejectedValueOnce(new Error("spawn failed"));
  await service.settled();
  expect(service.current?.watchReady).toBe(true);
  expect(start).toHaveBeenCalledOnce();
  await service.refresh();
  expect(api).toHaveBeenCalledTimes(4);
});

it("ignores an SSO header quoted only in a 403 body", async () => {
  const { service, api } = program(true);
  api.mockResolvedValueOnce({
    ...forbidden,
    stdout: `${forbidden.stdout}\nX-GitHub-SSO: required; url=${authorize}`,
  });
  await service.settled();
  expect(row(service.current, "gh")?.state).toBe("no-access");
});

it("accepts a 200 with partial results and takes a 404 even on exit zero", async () => {
  const { service, api } = program();
  api
    .mockResolvedValueOnce(response("200 OK", partial))
    .mockResolvedValueOnce({ ...hidden, exit: 0 });
  await service.settled();
  expect(row(service.current, "gh")).toMatchObject({
    state: "no-access",
    reason: expect.stringMatching(/Azure\/osdu-spi$/),
  });
});

it("uses the configured stack owner for SSO without an authorization URL", async () => {
  const { service, api } = program(true, ALICE, { stackRepo: "Example/stack" });
  api.mockResolvedValueOnce(response("403 Forbidden", partial));
  await service.settled();
  expect(api.mock.calls.flat()).toEqual(["repos/Example/stack", template]);
  expect(row(service.current, "gh")).toMatchObject({
    state: "sso-required",
    reason: expect.stringContaining("Example"),
    authorizeUrl: "https://github.com/orgs/Example/sso",
    sso: { owner: "Example", url: "https://github.com/orgs/Example/sso" },
  });
});

const fallback = "https://github.com/orgs/Azure/sso";
const longUrl = `${fallback}?authorization_request=${"a".repeat(3000)}`;
it.each([
  ["http", "http://github.com/orgs/Azure/sso", fallback],
  ["userinfo", "https://github.com@evil.example/orgs/Azure/sso", fallback],
  ["credentials", "https://user:pw@github.com/orgs/Azure/sso", fallback],
  ["port", "https://github.com:443/orgs/Azure/sso?x=1", `${fallback}?x=1`],
  ["case", "https://GITHUB.COM/orgs/Azure/sso", fallback],
  ["javascript", "javascript:alert(1)", fallback],
  ["subdomain", "https://gist.github.com/orgs/Azure/sso", fallback],
  [
    "enterprise",
    "https://github.com/enterprises/fixture/sso?x=1",
    "https://github.com/enterprises/fixture/sso?x=1",
  ],
  ["backslash", "https://github.com\\@evil.example/x", "https://github.com/@evil.example/x"],
  ["long", longUrl, longUrl],
])("uses only a GitHub authorization link from CRLF headers (%s)", async (_, url, expected) => {
  const { service, api } = program(true);
  const denied = sso(`required; url=${url}; other=ignored`);
  api.mockResolvedValueOnce({
    ...denied,
    stdout: denied.stdout.replace("Forbidden\n", "Forbidden\r\n"),
  });
  await service.settled();
  expect(row(service.current, "gh")).toMatchObject({
    state: "sso-required",
    authorizeUrl: expected,
    sso: { owner: "Azure", url: fallback },
  });
});

it("does not start an update before the credential is available", async () => {
  const { service, api, login, start } = program(true);
  let release!: (token: string) => void;
  login.token = new Promise<string>((done) => {
    release = done;
  });
  await ticks();
  const before = [start.mock.calls.length, api.mock.calls.length];
  release("gho_fixture");
  await service.settled();
  expect(before).toEqual([0, 0]);
  expect(start).toHaveBeenCalledOnce();
});

it("holds the first sweep through queued refresh and Check all", async () => {
  const { service, api, start, states } = program();
  const held = heldResponse();
  api.mockReturnValueOnce(held.promise);
  await ticks();
  const extra = service.refresh();
  const check = service.routes["setup.check"]?.(checkRequest, () => {});
  await ticks();
  const before = [start.mock.calls.length, states().length];
  held.resolve(readable);
  await Promise.all([extra, check]);
  await service.settled();
  expect(before).toEqual([0, 0]);
  expect(start).toHaveBeenCalledOnce();
});

it("starts nothing when stopped during the first proof", async () => {
  const { service, api, start } = program();
  const held = heldResponse();
  api.mockReturnValueOnce(held.promise);
  await ticks();
  await service.stop();
  held.resolve(readable);
  await service.settled();
  expect(start).not.toHaveBeenCalled();
});

it("keeps Watch off across an unread sign-in after SSO refusal and checks again on return", async () => {
  const { service, api, login, start } = program(true);
  api.mockResolvedValue(sso(`required; url=${authorize}`));
  await service.settled();
  login.status = ALICE_TIMED_OUT;
  expect((await service.refresh()).watchReady).toBe(false);
  login.status = ALICE;
  expect(row(await service.refresh(), "gh")?.state).toBe("sso-required");
  expect(api).toHaveBeenCalledTimes(4);
  expect(start).not.toHaveBeenCalled();
});

it("uses no refusal from a different account and rechecks on return", async () => {
  const { service, login, api, start, sent } = program(true);
  api.mockResolvedValueOnce(hidden);
  await service.settled();
  login.status = BOB;
  login.token = "gho_bob";
  api.mockResolvedValueOnce(offline);
  expect((await service.refresh()).watchReady).toBe(true);
  login.status = ALICE;
  login.token = "gho_fixture";
  expect((await service.refresh()).watchReady).toBe(true);
  expect(api).toHaveBeenCalledTimes(6);
  expect(start).toHaveBeenCalledOnce();
  expect(JSON.stringify(sent)).not.toMatch(/alice|bob|gho_/);
});

it("caches two successful reads by account and fingerprint, and invalidates on sign-in", async () => {
  const { service, login, api, sent, start } = program();
  await service.settled();
  await service.refresh();
  expect(api.mock.calls.flat()).toEqual([stack, template]);
  expect(service.current?.watchReady).toBe(true);
  expect(start).toHaveBeenCalledOnce();
  login.status = BOB;
  await service.refresh();
  expect(api).toHaveBeenCalledTimes(4);
  login.token = "gho_second";
  await service.refresh();
  expect(api).toHaveBeenCalledTimes(6);
  api.mockResolvedValueOnce(readable).mockResolvedValueOnce(hidden);
  await service.routes["setup.signin"]?.(request("setup.signin", { tool: "gh" }), () => {});
  expect(api).toHaveBeenCalledTimes(8);
  expect(row(service.current, "gh")?.reason).toMatch(/Azure\/osdu-spi$/);
  expect(service.current?.watchReady).toBe(false);
  expect(JSON.stringify(sent)).not.toMatch(/alice|bob|gho_fixture|gho_second/);
});

it("reports a missing scope ahead of a cached SSO refusal", async () => {
  const { service, login, api } = program();
  api.mockResolvedValueOnce(sso(`required; url=${authorize}`));
  await service.settled();
  login.status = ALICE.replace(", 'workflow'", "");
  expect(row(await service.refresh(), "gh")?.state).toBe("scope-missing");
  expect(api).toHaveBeenCalledTimes(2);
});

it.each([
  ["account only", ALICE, ""],
  ["fingerprint only", oldStatus, "gho_fixture"],
  ["neither", oldStatus, ""],
])("caches success with %s until Check all or sign-in", async (_, status, token) => {
  const { service, api, login } = program(true, status);
  login.token = token;
  await service.settled();
  await service.refresh();
  expect(api).toHaveBeenCalledTimes(2);
  await service.routes["setup.check"]?.(checkRequest, () => {});
  expect(api).toHaveBeenCalledTimes(4);
  await service.routes["setup.signin"]?.(request("setup.signin", { tool: "gh" }), () => {});
  expect(api).toHaveBeenCalledTimes(6);
  login.token = "gho_new";
  await service.refresh();
  expect(api).toHaveBeenCalledTimes(8);
});

it.each([
  [true, ALICE, "gho_fixture", hidden, "no-access"],
  [false, ALICE, "gho_fixture", hidden, "no-access"],
  [true, ALICE, "", hidden, "no-access"],
  [true, oldStatus, "gho_fixture", sso(`required; url=${authorize}`), "sso-required"],
  [true, oldStatus, "", hidden, "no-access"],
] as const)(
  "keeps a %s snapshot refusal across retries (%s, %s) until both reads succeed",
  async (snapshot, status, token, answer, state) => {
    const { service, login, api, start, states } = program(snapshot, status);
    login.token = token;
    api.mockResolvedValueOnce(answer);
    await service.settled();
    expect(row(service.current, "gh")?.state).toBe(state);
    for (const reply of [answer, offline]) {
      api.mockResolvedValueOnce(reply);
      await service.refresh();
      expect(row(service.current, "gh")?.state).toBe(state);
    }
    expect(api).toHaveBeenCalledTimes(6);
    expect(states().map((s) => s.watchReady)).toEqual([false]);
    expect(start).not.toHaveBeenCalled();
    await service.refresh();
    expect(api).toHaveBeenCalledTimes(8);
    expect(service.current?.watchReady).toBe(true);
    expect(start).toHaveBeenCalledOnce();
  },
);

it.each([true, false])(
  "holds a refusal during Check all and after an unchecked answer (snapshot %s)",
  async (snapshot) => {
    const { service, api, states, start } = program(snapshot);
    api.mockResolvedValueOnce(hidden);
    await service.settled();
    for (const answer of [hidden, offline]) {
      const held = heldResponse();
      api.mockReturnValueOnce(held.promise);
      const check = service.routes["setup.check"]?.(checkRequest, () => {});
      await ticks();
      const during = service.current;
      const starts = start.mock.calls.length;
      held.resolve(answer);
      await check;
      expect(starts).toBe(0);
      expect(row(during, "gh")?.state).toBe("no-access");
      expect(row(service.current, "gh")?.state).toBe("no-access");
      expect(states().every((s) => !s.watchReady)).toBe(true);
      expect(start).not.toHaveBeenCalled();
    }
    await service.refresh();
    expect(start).toHaveBeenCalledOnce();
  },
);

it("keeps the first-run retry row and git blocker steady during an unchecked retry", async () => {
  const { service, api, states } = program(false, ALICE, {
    git: async () => ({ ...git, readiness: async () => ({ state: "missing" }) }),
  });
  api.mockResolvedValue(offline);
  await service.settled();
  const held = heldResponse();
  api.mockReturnValueOnce(held.promise);
  const next = service.refresh();
  await ticks();
  held.resolve(offline);
  await next;
  expect(states()).toHaveLength(1);
  expect(service.current?.disabledReason).toContain("git");
  expect(row(service.current, "gh")?.state).toBe("access-unchecked");
});

it.each([true, false])(
  "discards a refusal that arrives after a new gh sign-in (snapshot %s)",
  async (snapshot) => {
    const { service, api, states, start, progress } = program(snapshot);
    const held = heldResponse();
    api.mockReturnValueOnce(held.promise);
    await ticks();
    const signin = service.routes["setup.signin"]?.(
      request("setup.signin", { tool: "gh" }),
      () => {},
    );
    await ticks();
    held.resolve(hidden);
    await signin;
    await service.settled();
    expect(progress().at(-1)?.state).toBe("completed");
    expect(states().map((state) => state.watchReady)).toEqual([true]);
    expect(api).toHaveBeenCalledTimes(4);
    expect(start).toHaveBeenCalledOnce();
  },
);

it.skipIf(process.platform === "win32")(
  "keeps gh api's 403 headers through HostExec when the other read is offline",
  async () => {
    const bin = join(directory, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
case "$1 $2" in
  "auth status") printf '%s' "${GH_STATUS_OK}" >&2;;
  "auth token") echo gho_fixture;;
  "api -i")
    if [ "$3" = "${template}" ]; then
      printf '%s' '${sso(`required; url=${authorize}`).stdout}'
      echo "gh: Resource protected by organization SAML enforcement. (HTTP 403)" >&2
    else
      echo "error connecting to api.github.com" >&2
    fi
    exit 1;;
  *) exit 1;;
esac
`,
      { mode: 0o755 },
    );
    const { service } = setup({
      exec: hostExec(installer(), `${bin}:/usr/bin:/bin`),
      tools: async () => managedGh,
    });
    await service.settled();
    expect(row(service.current, "gh")).toMatchObject({
      state: "sso-required",
      authorizeUrl: authorize,
    });
    expect(service.current?.watchReady).toBe(false);
  },
);

function heldResponse() {
  let resolve!: (output: ExecOutput) => void;
  const promise = new Promise<ExecOutput>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each([true, false])(
  "waits for proof at launch and on credential change (snapshot %s)",
  async (snapshot) => {
    const { service, api, start, stop, login, states } = program(snapshot);
    const held = heldResponse();
    api.mockReturnValueOnce(held.promise);
    await ticks();
    const pending = service.current;
    const starts = start.mock.calls.length;
    held.resolve(hidden);
    await service.settled();
    expect(starts).toBe(0);
    expect(pending).toBeUndefined();
    expect(states().map((s) => s.watchReady)).toEqual([false]);
    expect(row(states()[0], "gh")?.state).toBe("no-access");
    expect(stop).not.toHaveBeenCalled();

    const changed = heldResponse();
    api.mockReturnValueOnce(changed.promise);
    login.token = "gho_changed";
    const next = service.refresh();
    await ticks();
    const changing = service.current;
    const startsWhileChanged = start.mock.calls.length;
    changed.resolve(readable);
    await next;
    expect(startsWhileChanged).toBe(0);
    expect(changing?.watchReady).toBe(false);
    expect(service.current?.watchReady).toBe(true);
    expect(api).toHaveBeenCalledTimes(4);
    expect(start).toHaveBeenCalledOnce();
  },
);

it("bounds a hung repository read to ten seconds before the update sweep", async () => {
  vi.useFakeTimers();
  const held = heldResponse();
  try {
    const { service, api, start } = program(true);
    api.mockReturnValueOnce(held.promise);
    await vi.advanceTimersByTimeAsync(9999);
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(start).toHaveBeenCalledOnce();
    expect(service.current?.watchReady).toBe(true);
    held.resolve(hidden);
    await service.refresh();
    expect(api).toHaveBeenCalledTimes(4);
    expect(service.current?.watchReady).toBe(true);
  } finally {
    held.resolve(hidden);
    vi.useRealTimers();
  }
});

it("waits for glab and the seat on an empty store and starts exactly once", async () => {
  const { service, start, sweep, answerGlab, answerSeat } = heldReads({ hasSnapshot: () => false });
  await ticks();
  const beforeGlab = start.mock.calls.length;
  answerGlab(false);
  await ticks();
  const beforeSeat = start.mock.calls.length;
  answerSeat();
  await service.settled();
  expect([beforeGlab, beforeSeat]).toEqual([0, 0]);
  expect(service.current?.watchReady).toBe(true);
  expect(start).toHaveBeenCalledOnce();
  expect(sweep).not.toHaveBeenCalled();
});

it("starts the update sweep once, before glab or the Copilot seat answers", async () => {
  const { service, states, answerGlab, answerSeat, start, sweep, createSweep } = heldReads();
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(states()).toHaveLength(0);
  await expect(service.requestSweep({ now: true })).resolves.toBe(true);
  sweep.mockClear();
  answerGlab(true);
  await ticks();
  expect(states()).toHaveLength(0);
  answerSeat();
  await service.settled();
  expect(states()).toHaveLength(1);
  expect(states()[0]).toMatchObject({ watchReady: true });
  await service.refresh();
  expect(createSweep).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledOnce();
  expect(sweep).not.toHaveBeenCalled();
});

it.each(["git", "gh"] as const)("holds the first sweep for a failing %s", async (tool) => {
  const { service, answerGlab, answerSeat, createSweep } = heldReads(
    tool === "git"
      ? { git: async () => ({ ...git, readiness: async () => ({ state: "installing" }) }) }
      : {},
    tool === "gh" ? "" : GH_STATUS_OK,
  );
  await ticks();
  expect(createSweep).not.toHaveBeenCalled();
  answerGlab(true);
  answerSeat();
  await service.settled();
  expect(service.current).toMatchObject({ watchReady: false });
  expect(createSweep).not.toHaveBeenCalled();
});

it("leaves a first sweep that failed to start to the next read, not the end of its own", async () => {
  const errors: unknown[] = [];
  const start = vi
    .fn<() => Promise<boolean>>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(true);
  const sweep = vi.fn(async () => true);
  const { service, answerGlab, answerSeat } = heldReads({
    createSweep: () => ({ start, sweep, stop: async () => {} }),
    onError: (error) => errors.push(error),
  });
  await vi.waitFor(() => expect(errors).toHaveLength(1));
  service.doctor();
  answerGlab(true);
  answerSeat();
  await service.settled();
  expect(start).toHaveBeenCalledOnce();
  expect(sweep).not.toHaveBeenCalled();
  await service.refresh();
  expect(start).toHaveBeenCalledTimes(2);
});

it("publishes Setup when building the first sweep fails, and leaves no read unhandled", async () => {
  const errors: unknown[] = [];
  const { service, states, answerGlab, answerSeat } = heldReads({
    createSweep: () => {
      throw new Error("store unavailable");
    },
    onError: (error) => errors.push(error),
  });
  answerGlab(true);
  answerSeat();
  await service.settled();
  expect(states()).toHaveLength(1);
  expect(errors.length).toBeGreaterThan(0);

  const rejected = setup({
    exec: {
      runText: () => Promise.reject(new Error("no login shell")),
      runJSON: () => Promise.reject(new Error("no login shell")),
    },
    onError: (error) => errors.push(error),
  });
  await expect(rejected.service.refresh()).rejects.toThrow("no login shell");
  await ticks();
});

it.each([true, false])(
  "saves a sweep that beat glab as partial, and sweeps again when glab answers (signed in: %s)",
  async (signedIn) => {
    const path = join(directory, "store.sqlite");
    openRunStore(path).close();
    const db = new DatabaseSync(path);
    let instance: SweepService | undefined;
    let started: (run: Promise<boolean>) => void = () => {};
    let corrected: (run: Promise<boolean>) => void = () => {};
    const first = new Promise<boolean>((resolve) => {
      started = resolve;
    });
    const second = new Promise<boolean>((resolve) => {
      corrected = resolve;
    });
    const { service, answerGlab, answerSeat } = heldReads({
      createSweep: () => {
        const sweeps = new SweepService({
          db,
          fleet: "test",
          appData: directory,
          ctx: createContext({}),
          exec: fakeExec(() => undefined),
          factsSchema: z.custom<Facts>(),
          doctor: () => service.doctor(),
          onError: (error) => {
            throw error;
          },
          createSweeper: (options) =>
            new Sweeper({ ...options, areas: [], cacheSchema, emptyCache }),
        });
        instance = sweeps;
        return {
          start: () => {
            const run = sweeps.start();
            started(run);
            return run;
          },
          sweep: () => {
            const run = sweeps.sweep();
            corrected(run);
            return run;
          },
          stop: () => sweeps.stop(),
        };
      },
    });
    try {
      expect(await first).toBe(true);
      expect(instance?.latest()?.briefing.doctor).toEqual({
        state: "partial",
        problems: [GLAB_UNREAD_REASON],
      });
      const cursor = instance?.latest()?.cursor ?? 0;
      answerGlab(signedIn);
      // The seat is still unread, so the correction waited for glab alone.
      expect(await second).toBe(true);
      expect(instance?.latest()?.cursor).toBe(cursor + 1);
      expect(instance?.latest()?.briefing.doctor).toEqual(
        signedIn
          ? { state: "clear", problems: [] }
          : { state: "partial", problems: [expect.stringContaining("glab")] },
      );
      expect(service.current).toBeUndefined();
      answerSeat();
      await service.settled();
      await service.refresh();
      expect(instance?.latest()?.cursor).toBe(cursor + 1);
    } finally {
      await service.stop();
      db.close();
    }
  },
);

it("starts no sweep early on the read after a first read that rejected", async () => {
  const errors: unknown[] = [];
  let answerGlab: () => void = () => {};
  const glab = new Promise<void>((resolve) => {
    answerGlab = resolve;
  });
  const ghStatus = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(new Error("no login shell"))
    .mockResolvedValue(GH_STATUS_OK);
  const exec: Exec = {
    runText: async (cmd, args) => {
      const data =
        cmd === "gh" && args[1] === "status"
          ? await ghStatus()
          : cmd === "glab" && args[1] === "status"
            ? await glab.then(() => "Logged in to fixture")
            : cmd === "glab" && args[0] === "api"
              ? '{"scopes":["api"]}'
              : undefined;
      return data === undefined
        ? { ok: false, error: "absent", code: null }
        : { ok: true, data, exitCode: 0 };
    },
    runJSON: async () => ({ ok: false, error: "unused", code: null }),
  };
  const { service, answerSeat, createSweep } = heldReads({
    exec,
    onError: (error) => errors.push(error),
  });
  await vi.waitFor(() => expect(errors).toHaveLength(1));
  const second = service.refresh();
  await vi.waitFor(() => expect(ghStatus).toHaveBeenCalledTimes(2));
  await ticks();
  expect(createSweep).not.toHaveBeenCalled();
  answerGlab();
  answerSeat();
  await expect(second).resolves.toMatchObject({ watchReady: true });
  expect(createSweep).toHaveBeenCalledOnce();
});

it.each(["build", "start"] as const)(
  "leaves a first sweep whose %s threw to the next read",
  async (step) => {
    const errors: unknown[] = [];
    const start = vi
      .fn<() => Promise<boolean>>()
      .mockImplementationOnce(() => {
        if (step === "start") throw new Error("start threw");
        return Promise.resolve(true);
      })
      .mockResolvedValue(true);
    const instance = { start, sweep: async () => true, stop: async () => {} };
    const createSweep = vi
      .fn<() => typeof instance>()
      .mockImplementationOnce(() => {
        if (step === "build") throw new Error("store unavailable");
        return instance;
      })
      .mockReturnValue(instance);
    const { service, answerGlab, answerSeat } = heldReads({
      createSweep,
      onError: (error) => errors.push(error),
    });
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    answerGlab(true);
    answerSeat();
    await service.settled();
    expect(createSweep).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledTimes(step === "start" ? 1 : 0);
    await service.refresh();
    expect(start).toHaveBeenCalledTimes(step === "start" ? 2 : 1);
    expect(createSweep).toHaveBeenCalledTimes(step === "build" ? 2 : 1);
    expect(errors).toHaveLength(1);
  },
);

it("sweeps once more after the partial sweep that glab answered during, and no more", async () => {
  const doctors: DoctorView[] = [];
  let finish: () => void = () => {};
  let running: Promise<boolean> | undefined;
  const sweep = vi.fn(() => {
    running ??= new Promise<boolean>((resolve) => {
      doctors.push(service.doctor());
      finish = () => {
        running = undefined;
        resolve(true);
      };
    });
    return running;
  });
  const { service, answerGlab, answerSeat } = heldReads({
    createSweep: () => ({ start: () => sweep(), sweep, stop: async () => {} }),
  });
  await vi.waitFor(() => expect(doctors).toHaveLength(1));
  answerGlab(true);
  await vi.waitFor(() => expect(sweep).toHaveBeenCalledTimes(2));
  await ticks();
  expect(doctors).toHaveLength(1);
  finish();
  await vi.waitFor(() => expect(doctors).toHaveLength(2));
  expect(doctors).toEqual([
    { state: "partial", problems: [GLAB_UNREAD_REASON] },
    { state: "clear", problems: [] },
  ]);
  finish();
  answerSeat();
  await service.settled();
  await service.refresh();
  await ticks();
  expect(sweep).toHaveBeenCalledTimes(3);
  expect(doctors).toHaveLength(2);
});

it("runs one gh sign-in flow when copilot and gh ask together", async () => {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const logins = vi.fn();
  const exec: Exec = {
    runText: async (cmd, args) => {
      if (cmd === "gh" && args[1] === "login") {
        logins();
        await held;
        return { ok: true, data: "", exitCode: 0 };
      }
      return { ok: false, error: "absent", code: null };
    },
    runJSON: async () => ({ ok: false, error: "unused", code: null }),
  };
  const { service } = setup({ exec, tools: async () => managedGh });
  const copilot = service.routes["setup.signin"]?.(
    request("setup.signin", { tool: "copilot" }),
    () => {},
  );
  const gh = service.routes["setup.signin"]?.(request("setup.signin", { tool: "gh" }), () => {});
  await gh;
  release();
  await copilot;
  expect(logins).toHaveBeenCalledOnce();
});

type Held = {
  cmd: string;
  args: string[];
  opts: Parameters<Exec["runText"]>[2];
  release: (data?: string) => void;
};

/** An Exec whose sign-in calls wait until the test releases them; other calls answer at once. */
function heldExec(answer: (cmd: string, args: string[]) => string | undefined = () => undefined) {
  const held: Held[] = [];
  const exec: Exec = {
    runText: async (cmd, args, opts) => {
      const signin =
        (cmd === "gh" && args[1] === "login") ||
        (cmd === "glab" && args[0] === "api" && !!opts?.env?.GITLAB_TOKEN) ||
        (cmd === "glab" && args[1] === "login");
      if (!signin) {
        const data = answer(cmd, args);
        return data === undefined
          ? { ok: false, error: "absent", code: null }
          : { ok: true, data, exitCode: 0 };
      }
      // Ignores the abort signal, the worst case: the old flow runs to its end.
      return new Promise((resolve) => {
        held.push({
          cmd,
          args,
          opts,
          release: (data) =>
            resolve(
              data === undefined
                ? { ok: false, error: "absent", code: null }
                : { ok: true, data, exitCode: 0 },
            ),
        });
      });
    },
    runJSON: async () => ({ ok: false, error: "unused", code: null }),
  };
  return { exec, held };
}

/** Releases every held call, including ones made later, until the flow settles. */
async function drain(flow: unknown, held: Held[], data?: string) {
  let done = false;
  void Promise.resolve(flow).then(() => {
    done = true;
  });
  await vi.waitFor(() => {
    for (const call of held) call.release(data);
    expect(done).toBe(true);
  });
}

function signinRequest(id: string, payload: { tool: string; token?: string }) {
  return { ...request("setup.signin", payload), id };
}

function cancelRequest(requestId: string): Message {
  return {
    version: PROTOCOL_VERSION,
    id: `cancel-${requestId}`,
    kind: "request",
    type: "setup.signin.cancel",
    payload: { requestId },
  };
}

function killFixtureProcess(pid: number): void {
  if (pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
  }
}

const DEVICE_OUTPUT =
  "! First copy your one-time code: WXYZ-9876\nOpen this URL to continue in your web browser: https://github.com/login/device\n";
const PAT_SELF = JSON.stringify({ scopes: ["api"] });

function progressOf(messages: Message[]) {
  return messages.flatMap((message) =>
    message.type === "setup.signin.progress" ? [message.payload] : [],
  );
}

it.each(["gh", "copilot"])(
  "cancels only the requested %s flow and ignores unknown, rejected and stale requests",
  async (tool) => {
    const { exec, held } = heldExec((cmd, args) =>
      cmd === "glab" && args[0] === "api" ? PAT_SELF : undefined,
    );
    const { service, progress } = setup({ exec, tools: async () => managedGh });
    const route = service.routes["setup.signin"];
    const cancel = service.routes["setup.signin.cancel"];
    expect(cancel).toBeTypeOf("function");
    const first = route?.(signinRequest("req-first", { tool }), () => {});
    const other = route?.(
      signinRequest("req-glab", { tool: "glab", token: "glpat-OtherFlow0123456789" }),
      () => {},
    );
    await vi.waitFor(() => expect(held).toHaveLength(2));
    await route?.(
      signinRequest("req-rejected", { tool: tool === "gh" ? "copilot" : "gh" }),
      () => {},
    );
    const before = [...progress()];
    await cancel?.(cancelRequest("req-unknown"), () => {});
    await cancel?.(cancelRequest("req-rejected"), () => {});
    await cancel?.(cancelRequest("req-glab"), () => {});
    expect(progress()).toEqual(before);
    expect(held.every((call) => !call.opts?.signal?.aborted)).toBe(true);

    await cancel?.(cancelRequest("req-first"), () => {});
    await cancel?.(cancelRequest("req-first"), () => {});
    expect(held[0]?.opts?.signal?.aborted).toBe(true);
    expect(held[1]?.opts?.signal?.aborted).toBe(false);
    held[0]?.opts?.onOutput?.("stderr", DEVICE_OUTPUT);
    held[0]?.release();
    await first;
    expect(progress().filter(({ requestId }) => requestId === "req-first")).toEqual([
      { requestId: "req-first", tool, state: "starting" },
      { requestId: "req-first", tool, state: "failed", reason: "Sign-in was cancelled." },
    ]);
    expect(progress().filter(({ requestId }) => requestId === "req-glab")).toEqual([
      { requestId: "req-glab", tool: "glab", state: "starting" },
      { requestId: "req-glab", tool: "glab", state: "waiting" },
    ]);

    const fresh = route?.(signinRequest("req-fresh", { tool }), () => {});
    await vi.waitFor(() => expect(held).toHaveLength(3));
    const after = [...progress()];
    await cancel?.(cancelRequest("req-first"), () => {});
    expect(held[2]?.opts?.signal?.aborted).toBe(false);
    expect(progress()).toEqual(after);
    held[2]?.release("");
    await fresh;
    const finished = [...progress()];
    await cancel?.(cancelRequest("req-fresh"), () => {});
    expect(held[2]?.opts?.signal?.aborted).toBe(false);
    expect(progress()).toEqual(finished);
    await drain(other, held, PAT_SELF);
    expect(progress().at(-1)).toEqual({
      requestId: "req-glab",
      tool: "glab",
      state: "completed",
    });
  },
);

it.each(["gh", "copilot"])(
  "reports completed when %s exits successfully before cancellation but before terminal progress",
  async (tool) => {
    const { exec, held } = heldExec();
    const { service, progress } = setup({ exec, tools: async () => managedGh });
    const flow = service.routes["setup.signin"]?.(signinRequest("req-exited", { tool }), () => {});
    await vi.waitFor(() => expect(held).toHaveLength(1));
    held[0]?.release("");
    expect(progress()).toEqual([{ requestId: "req-exited", tool, state: "starting" }]);
    await service.routes["setup.signin.cancel"]?.(cancelRequest("req-exited"), () => {});
    expect(held[0]?.opts?.signal?.aborted).toBe(true);
    await flow;
    expect(progress()).toEqual([
      { requestId: "req-exited", tool, state: "starting" },
      { requestId: "req-exited", tool, state: "completed" },
    ]);
  },
);

it("ignores cancellation once terminal progress is published, before the flow unwinds", async () => {
  const { exec, held } = heldExec();
  const { service } = setup({ exec, tools: async () => managedGh });
  service.connect((message) => {
    if (message.type === "setup.signin.progress" && message.payload.state === "completed") {
      void service.routes["setup.signin.cancel"]?.(cancelRequest("req-gh"), () => {});
    }
  });
  const flow = service.routes["setup.signin"]?.(signinRequest("req-gh", { tool: "gh" }), () => {});
  await vi.waitFor(() => expect(held).toHaveLength(1));
  held[0]?.release("");
  await flow;
  expect(held[0]?.opts?.signal?.aborted).toBe(false);
});

it.skipIf(process.platform === "win32").each(["gh", "copilot"])(
  "reports completed when fixture gh exits zero with updated credentials and open pipes before %s is cancelled",
  async (tool) => {
    const bin = join(directory, "exited-bin");
    const pidFile = join(directory, "exited-pid");
    const grandchildPidFile = join(directory, "exited-grandchild-pid");
    const credentials = join(directory, "exited-hosts.yml");
    mkdirSync(bin);
    writeFileSync(credentials, "stored-fixture-credential\n");
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
case "$1 $2" in
  "auth login")
    echo $$ > "${pidFile}"
    printf 'replacement-fixture-credential\\n' > "${credentials}"
    sleep 30 &
    echo $! > "${grandchildPidFile}"
    exit 0;;
  *) exit 1;;
esac
`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    const logs: HostExecLog[] = [];
    const exec = new HostExec({
      appData,
      capturedPath: `${bin}:/usr/bin:/bin`,
      installer: { binDir: async () => undefined },
      env: { HOME: directory, PATH: "/usr/bin:/bin" },
      log: (entry) => logs.push(entry),
    });
    const { service, progress } = setup({ exec, tools: async () => managedGh });
    const flow = service.routes["setup.signin"]?.(
      signinRequest("req-exited-pipes", { tool }),
      () => {},
    );
    let grandchildPid = 0;
    try {
      await vi.waitFor(
        () => {
          const pid = Number(readFileSync(pidFile, "utf8"));
          grandchildPid = Number(readFileSync(grandchildPidFile, "utf8"));
          expect(pid).toBeGreaterThan(0);
          expect(grandchildPid).toBeGreaterThan(0);
          expect(() => process.kill(pid, 0)).toThrow();
          expect(() => process.kill(grandchildPid, 0)).not.toThrow();
        },
        { timeout: 5000 },
      );
      expect(progress()).toEqual([{ requestId: "req-exited-pipes", tool, state: "starting" }]);
      await service.routes["setup.signin.cancel"]?.(cancelRequest("req-exited-pipes"), () => {});
      await flow;
      expect(logs.find(({ args }) => args[1] === "login")).toMatchObject({
        exit: 0,
        error: "Command aborted.",
      });
      expect(progress()).toEqual([
        { requestId: "req-exited-pipes", tool, state: "starting" },
        { requestId: "req-exited-pipes", tool, state: "completed" },
      ]);
      expect(readFileSync(credentials, "utf8")).toBe("replacement-fixture-credential\n");
    } finally {
      service.connect(() => {});
      killFixtureProcess(grandchildPid);
      await flow;
    }
  },
  25_000,
);

it.skipIf(process.platform === "win32").each(["gh", "copilot"])(
  "kills the fixture gh child and grandchild when %s is cancelled without changing stored credentials",
  async (tool) => {
    const bin = join(directory, "cancel-bin");
    const pidFile = join(directory, "login-pid");
    const grandchildPidFile = join(directory, "login-grandchild-pid");
    const config = join(directory, "gh-config");
    const credentials = join(config, "hosts.yml");
    mkdirSync(bin);
    mkdirSync(config);
    writeFileSync(credentials, "stored-fixture-credential\n");
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
case "$1 $2" in
  "auth login")
    echo $$ > "${pidFile}"
    sleep 300 &
    echo $! > "${grandchildPidFile}"
    printf '${DEVICE_OUTPUT}' >&2
    while [ ! -f "${config}/finish" ]; do sleep 1; done
    printf 'replacement-fixture-credential\\n' > "${credentials}";;
  "auth logout") : > "${credentials}";;
  *) exit 1;;
esac
`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    const logs: { args: string[] }[] = [];
    const exec = new HostExec({
      appData,
      capturedPath: `${bin}:/usr/bin:/bin`,
      installer: { binDir: async () => undefined },
      env: { HOME: directory, PATH: "/usr/bin:/bin", GH_CONFIG_DIR: config },
      log: (entry) => logs.push(entry),
    });
    const { service, progress } = setup({ exec, tools: async () => managedGh });
    expect(service.routes["setup.signin.cancel"]).toBeTypeOf("function");
    const flow = service.routes["setup.signin"]?.(signinRequest("req-cancel", { tool }), () => {});
    let pid = 0;
    let grandchildPid = 0;
    try {
      await vi.waitFor(
        () => {
          pid = Number(readFileSync(pidFile, "utf8"));
          grandchildPid = Number(readFileSync(grandchildPidFile, "utf8"));
          expect(pid).toBeGreaterThan(0);
          expect(grandchildPid).toBeGreaterThan(0);
          expect(() => process.kill(grandchildPid, 0)).not.toThrow();
          expect(progress().at(-1)?.state).toBe("waiting");
        },
        { timeout: 5000 },
      );
      await service.routes["setup.signin.cancel"]?.(cancelRequest("req-cancel"), () => {});
      await flow;
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), {
        timeout: 10_000,
        interval: 50,
      });
      await vi.waitFor(() => expect(() => process.kill(grandchildPid, 0)).toThrow(), {
        timeout: 10_000,
        interval: 50,
      });
      expect(progress().at(-1)).toEqual({
        requestId: "req-cancel",
        tool,
        state: "failed",
        reason: "Sign-in was cancelled.",
      });
      expect(progress().every(({ requestId }) => requestId === "req-cancel")).toBe(true);
      expect(readFileSync(credentials, "utf8")).toBe("stored-fixture-credential\n");
      expect(logs.some(({ args }) => args.includes("logout"))).toBe(false);
    } finally {
      service.connect(() => {});
      killFixtureProcess(grandchildPid);
      await flow;
    }
  },
  25_000,
);

it("stamps every sign-in progress with the id of the request that started it", async () => {
  const { exec, held } = heldExec();
  const { service, progress } = setup({ exec, tools: async () => managedGh });
  const flow = service.routes["setup.signin"]?.(signinRequest("req-gh", { tool: "gh" }), () => {});
  await vi.waitFor(() => expect(held).toHaveLength(1));
  held[0]?.opts?.onOutput?.("stderr", DEVICE_OUTPUT);
  held[0]?.release("");
  await flow;
  expect(progress()).toEqual([
    { requestId: "req-gh", tool: "gh", state: "starting" },
    {
      requestId: "req-gh",
      tool: "gh",
      state: "device-code",
      deviceCode: "WXYZ-9876",
      url: "https://github.com/login/device",
    },
    { requestId: "req-gh", tool: "gh", state: "waiting" },
    { requestId: "req-gh", tool: "gh", state: "completed" },
  ]);
});

it("retires an in-flight gh flow on reconnect: none of its progress reaches the new connection, and a new request starts fresh", async () => {
  const { exec, held } = heldExec();
  const { service, progress: before } = setup({ exec, tools: async () => managedGh });
  const old = service.routes["setup.signin"]?.(signinRequest("req-old", { tool: "gh" }), () => {});
  await vi.waitFor(() => expect(held).toHaveLength(1));

  const after: Message[] = [];
  service.connect((message) => after.push(message));
  expect(held[0]?.opts?.signal?.aborted).toBe(true);

  const fresh = service.routes["setup.signin"]?.(
    signinRequest("req-new", { tool: "copilot" }),
    () => {},
  );
  await vi.waitFor(() => expect(held).toHaveLength(2));
  // The old flow's late device code, waiting and terminal arrive during the new pending request.
  held[0]?.opts?.onOutput?.("stderr", DEVICE_OUTPUT);
  held[0]?.release("");
  await old;
  expect(progressOf(after)).toEqual([{ requestId: "req-new", tool: "copilot", state: "starting" }]);

  held[1]?.opts?.onOutput?.("stderr", DEVICE_OUTPUT);
  held[1]?.release("");
  await fresh;
  expect(progressOf(after).map(({ requestId, state }) => `${requestId}:${state}`)).toEqual([
    "req-new:starting",
    "req-new:device-code",
    "req-new:waiting",
    "req-new:completed",
  ]);
  expect(before()).toEqual([{ requestId: "req-old", tool: "gh", state: "starting" }]);
});

it.each(["accepts", "rejects"] as const)(
  "retires an in-flight glab flow on reconnect so no terminal reaches the new connection when GitLab %s the token",
  async (end) => {
    const token = "glpat-OldFlow0123456789";
    const { exec, held } = heldExec((cmd, args) =>
      cmd === "glab" && args[0] === "api" ? PAT_SELF : undefined,
    );
    const { service, progress: before } = setup({ exec, tools: async () => managedGh });
    const old = service.routes["setup.signin"]?.(
      signinRequest("req-old", { tool: "glab", token }),
      () => {},
    );
    await vi.waitFor(() => expect(held).toHaveLength(1));
    expect(before().map(({ state }) => state)).toEqual(["starting", "waiting"]);

    const after: Message[] = [];
    service.connect((message) => after.push(message));
    held[0]?.release(end === "accepts" ? PAT_SELF : undefined);
    await drain(old, held, "");
    expect(progressOf(after)).toEqual([]);
    expect(before().map(({ state }) => state)).toEqual(["starting", "waiting"]);
  },
);

const TYPED = { tool: "glab", token: "glpat-Stopping0123456789" };

it("ends the check of a typed token at stop, waits for it to end, and reads nothing after it", async () => {
  const { exec, held } = heldExec();
  const { service, progress } = setup({ exec, tools: async () => managedGh });
  await service.settled();
  const flow = service.routes["setup.signin"]?.(signinRequest("req-typed", TYPED), () => {});
  await vi.waitFor(() => expect(held).toHaveLength(1));
  const before = progress().length;
  const refresh = vi.spyOn(service, "refresh");
  let stopped = false;
  const stopping = service.stop().then(() => {
    stopped = true;
  });
  expect(held[0]?.opts?.signal?.aborted).toBe(true);
  await new Promise((resolve) => setImmediate(resolve));
  expect(stopped).toBe(false);
  held[0]?.release();
  await stopping;
  await flow;
  expect(refresh).not.toHaveBeenCalled();
  expect(progress()).toHaveLength(before);
});

it.each([TYPED, { tool: "gh" }])("starts no $tool sign-in after stop", async (request) => {
  const { exec, held } = heldExec();
  const { service, progress } = setup({ exec, tools: async () => managedGh });
  await service.stop();
  await service.routes["setup.signin"]?.(signinRequest("req-late", request), () => {});
  expect(held).toEqual([]);
  expect(progress()).toEqual([]);
});

it("waits at stop for the check a reconnect retired", async () => {
  const { exec, held } = heldExec();
  const { service } = setup({ exec, tools: async () => managedGh });
  const flow = service.routes["setup.signin"]?.(signinRequest("req-typed", TYPED), () => {});
  await vi.waitFor(() => expect(held).toHaveLength(1));
  service.connect(() => {});
  let stopped = false;
  const stopping = service.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(stopped).toBe(false);
  held[0]?.release();
  await Promise.all([stopping, flow]);
});

it("stops within a second when a sign-in check does not end", async () => {
  const { exec, held } = heldExec();
  const { service } = setup({ exec, tools: async () => managedGh });
  const flow = service.routes["setup.signin"]?.(signinRequest("req-typed", TYPED), () => {});
  await vi.waitFor(() => expect(held).toHaveLength(1));
  const asked = performance.now();
  await service.stop();
  expect(performance.now() - asked).toBeLessThan(1_500);
  held[0]?.release();
  await flow;
});

it("answers a second request for a running flow on the same connection instead of dropping it", async () => {
  const { exec, held } = heldExec();
  const { service, progress } = setup({ exec, tools: async () => managedGh });
  const first = service.routes["setup.signin"]?.(signinRequest("req-gh", { tool: "gh" }), () => {});
  await vi.waitFor(() => expect(held).toHaveLength(1));
  await service.routes["setup.signin"]?.(
    signinRequest("req-copilot", { tool: "copilot" }),
    () => {},
  );
  expect(progress()).toContainEqual({
    requestId: "req-copilot",
    tool: "copilot",
    state: "failed",
    reason: "A gh sign-in is already running.",
  });
  held[0]?.release("");
  await first;
  expect(held).toHaveLength(1);
});

it("keeps a planted glab token out of every message, on both connections, and every error", async () => {
  const token = "glpat-Planted0123456789abcdef";
  const errors: unknown[] = [];
  const logs = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
    vi.spyOn(console, method),
  );
  const cases = [
    { probe: undefined, reconnect: false, last: "failed" },
    { probe: JSON.stringify({ scopes: ["read_user"] }), reconnect: false, last: "failed" },
    { probe: PAT_SELF, reconnect: false, last: "completed" },
    { probe: PAT_SELF, reconnect: true, last: "waiting" },
  ];
  for (const [index, { probe, reconnect, last }] of cases.entries()) {
    const { exec, held } = heldExec((cmd, args) =>
      cmd === "glab" && args[0] === "api" ? PAT_SELF : undefined,
    );
    const { service, sent, progress } = setup({
      exec,
      tools: async () => managedGh,
      onError: (error) => errors.push(error),
    });
    const later: Message[] = [];
    const flow = service.routes["setup.signin"]?.(
      signinRequest(`req-${index}`, { tool: "glab", token }),
      () => {},
    );
    await vi.waitFor(() => expect(held).toHaveLength(1));
    if (reconnect) service.connect((message) => later.push(message));
    held[0]?.release(probe);
    await drain(flow, held, "");
    expect(progress().at(-1)?.state).toBe(last);
    const scanned = JSON.stringify([sent, later]);
    expect(scanned).not.toContain(token);
    expect(scanned).not.toContain("Planted");
  }
  expect(JSON.stringify(errors.map(String))).not.toContain(token);
  for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(token);
});
