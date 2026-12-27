// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { afterEach, expect, it, vi } from "vitest";
import {
  captureDescendants,
  DESCENDANT_KILL_MS,
  DESCENDANT_REAP_MS,
  execText,
  type GhProcess,
  type HostDescendant,
  hostGhPids,
  identifyProcesses,
  reapProcesses,
  stopHostTree,
  system32,
} from "./host-tree.js";
import type { ExecResult } from "./smoke-listeners.js";

const POWERSHELL_START_MS = 60_000;
const powershell = String.raw`WindowsPowerShell\v1.0\powershell.exe`;
const system32PowerShell = String.raw`D:\WinNT\System32\WindowsPowerShell\v1.0\powershell.exe`;
const system32Taskkill = String.raw`D:\WinNT\System32\taskkill.exe`;

afterEach(() => {
  vi.unstubAllEnvs();
});

const ok = (stdout: string): ExecResult => ({ status: 0, stdout, stderr: "" });
const none: ExecResult = { status: 1, stdout: "", stderr: "" };
const calls = (exec: { mock: { calls: unknown[][] } }) =>
  exec.mock.calls.map(([file, args]) => [file, ...(args as string[])]);

function fakeProcesses(table: Record<number, string>) {
  const live = new Map(Object.entries(table).map(([pid, started]) => [Number(pid), started]));
  return {
    live,
    alive: (pid: number) => live.has(pid),
    identify: vi.fn(
      async (pids: readonly number[]) =>
        new Map(pids.flatMap((pid) => (live.has(pid) ? [[pid, live.get(pid) ?? ""]] : []))),
    ),
    kill: vi.fn((pid: number) => {
      live.delete(pid);
    }),
  };
}

it("walks the host's children with pgrep -P and reads their start times in one ps call", async () => {
  const tree: Record<string, string> = { "10": "20\n21\n22\n", "20": "30\n" };
  const exec = vi.fn(async (file: string, args: readonly string[]) => {
    if (file === "ps")
      return ok(
        [
          "   10     1 Fri Nov  6 01:00:00 2026     /Applications/SPI Code.app/SPI Code",
          "   20    10 Fri Nov  6 01:00:01 2026     /Users/x/Application Support/tools/gh",
          "   21     1 Fri Nov  6 01:00:09 2026     /usr/bin/git",
          "   22    10 Fri Nov  6 01:00:01 2026     /opt/homebrew/bin/glab",
          "   30    20 Fri Nov  6 01:00:02 2026     /usr/bin/security",
        ].join("\n"),
      );
    const children = tree[args[1] ?? ""];
    return children ? ok(children) : none;
  });
  await expect(captureDescendants(10, { platform: "darwin", exec })).resolves.toEqual([
    { pid: 20, started: "Fri Nov  6 01:00:01 2026", ppid: 10, gh: true },
    { pid: 22, started: "Fri Nov  6 01:00:01 2026", ppid: 10, gh: true },
    { pid: 30, started: "Fri Nov  6 01:00:02 2026", ppid: 20, gh: false },
  ]);
  expect(calls(exec)).toEqual([
    ["pgrep", "-P", "10"],
    ["pgrep", "-P", "20"],
    ["pgrep", "-P", "21"],
    ["pgrep", "-P", "22"],
    ["pgrep", "-P", "30"],
    ["ps", "-o", "pid=,ppid=,lstart=,comm=", "-p", "10,20,21,22,30"],
  ]);
});

it("refuses a failed or overdue capture", async () => {
  await expect(
    captureDescendants(10, {
      platform: "darwin",
      exec: async () => ({ status: 2, stdout: "", stderr: "bad" }),
    }),
  ).rejects.toThrow("pgrep failed: bad");
  let clock = 0;
  await expect(
    captureDescendants(10, {
      platform: "darwin",
      now: () => clock,
      timeoutMs: 100,
      exec: async () => {
        clock += 150;
        return ok("20\n");
      },
    }),
  ).rejects.toThrow("Host descendants not captured within 100 ms");
});

it.each([
  [{ SystemRoot: String.raw`D:\WinNT` }, powershell, system32PowerShell],
  [{ SystemRoot: String.raw`D:\WinNT` }, "taskkill.exe", system32Taskkill],
  [{}, powershell, String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`],
  [{ SystemRoot: "" }, "taskkill.exe", String.raw`C:\Windows\System32\taskkill.exe`],
  [{ SystemRoot: "WinNT" }, "taskkill.exe", String.raw`C:\Windows\System32\taskkill.exe`],
  [
    { SystemRoot: String.raw`\WinNT` },
    "taskkill.exe",
    String.raw`C:\Windows\System32\taskkill.exe`,
  ],
])("with %j, finds %s under System32, never by bare name", (env, program, path) => {
  expect(system32(program, env)).toBe(path);
});

it("captures Windows descendants with their creation times from the host down", async () => {
  vi.stubEnv("SystemRoot", String.raw`D:\WinNT`);
  const exec = vi.fn(async () =>
    ok("20:134000000000000001:10:True,21:134000000000000002:20:False\r\n"),
  );
  await expect(captureDescendants(10, { platform: "win32", exec })).resolves.toEqual([
    { pid: 20, started: "134000000000000001", ppid: 10, gh: true },
    { pid: 21, started: "134000000000000002", ppid: 20, gh: false },
  ]);
  expect(exec).toHaveBeenCalledOnce();
  const [[file, args]] = exec.mock.calls as unknown as [[string, string[]]];
  expect(file).toBe(system32PowerShell);
  const script = args.at(-1) ?? "";
  expect(script.match(/Get-CimInstance/g)).toHaveLength(1);
  expect(script).toContain(
    "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name",
  );
  expect(script).toContain("if ($p.ProcessId -eq 10) { $queue = @($p) }");
  expect(script).toContain("$children[$p.ParentProcessId] += @($p)");
  expect(script).toContain("CreationDate -ge $p.CreationDate");
  expect(script).toContain("$($_.CreationDate.ToFileTimeUtc())");
  expect(script).toContain("$_.Name -in 'gh.exe', 'glab.exe'");
});

it.runIf(process.platform === "win32")(
  "walks a child and its grandchild when the capture script runs over a synthetic tree",
  async () => {
    const at = (time: string) => `[datetime]::Parse("${time}").ToUniversalTime()`;
    const fileTime = (time: string) =>
      String((BigInt(Date.parse(time)) + 11644473600000n) * 10000n);
    const tree = [
      [0, 0, "2026-11-06T00:00:00Z"],
      [10, 1, "2026-11-06T01:00:00Z"],
      [20, 10, "2026-11-06T01:00:01Z", "gh.exe"],
      [30, 20, "2026-11-06T01:00:02Z"],
      [40, 1, "2026-11-06T01:00:03Z"],
      [50, 10, "2026-11-06T00:59:00Z"],
      [60, 10, "2026-11-06T01:00:01Z", "glab.exe"],
    ] as const;
    const synthetic = `@(${tree
      .map(
        ([pid, ppid, time, name = "other.exe"]) =>
          `[pscustomobject]@{ ProcessId = ${pid}; ParentProcessId = ${ppid}; CreationDate = ${at(time)}; Name = "${name}" }`,
      )
      .join(", ")})`;
    // A loaded runner can take over 10 s to start its first PowerShell; the capture's limit has its own test.
    const exec = vi.fn((file: string, args: readonly string[], _limit: number) =>
      execText(
        file,
        [
          ...args.slice(0, -1),
          (args.at(-1) ?? "").replace(
            "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name",
            synthetic,
          ),
        ],
        POWERSHELL_START_MS,
      ),
    );
    await expect(captureDescendants(10, { platform: "win32", exec })).resolves.toEqual([
      { pid: 20, started: fileTime("2026-11-06T01:00:01Z"), ppid: 10, gh: true },
      { pid: 60, started: fileTime("2026-11-06T01:00:01Z"), ppid: 10, gh: true },
      { pid: 30, started: fileTime("2026-11-06T01:00:02Z"), ppid: 20, gh: false },
    ]);
    expect(exec).toHaveBeenCalledOnce();
    expect(exec.mock.calls[0]?.[1].at(-1)?.match(/Get-CimInstance Win32_Process/g)).toHaveLength(1);
  },
  POWERSHELL_START_MS + 15_000,
);

it("runs the same capture on every retry", async () => {
  let clock = 0;
  const exec = vi.fn(async (_file: string, _args: readonly string[], _timeout: number) => {
    clock += 400;
    if (exec.mock.calls.length < 3)
      throw Object.assign(new Error("Command failed"), { signal: "SIGTERM" });
    return ok("20:134000000000000001:10:False\r\n");
  });
  await expect(
    captureDescendants(10, {
      platform: "win32",
      exec,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }),
  ).resolves.toEqual([{ pid: 20, started: "134000000000000001", ppid: 10, gh: false }]);
  const [first, ...retries] = exec.mock.calls.map(([file, args]) => ({ file, args }));
  expect(first?.args.at(-1)).toContain("CreationDate -ge $p.CreationDate");
  expect(retries).toEqual([first, first]);
  expect(exec.mock.calls.map(([, , timeout]) => timeout)).toEqual([3000, 2350, 1700]);
});

it("kills a command that outlives its time limit", async () => {
  await expect(
    execText(process.execPath, ["-e", "setTimeout(() => {}, 10_000)"], 300),
  ).rejects.toMatchObject({ killed: true, signal: "SIGTERM" });
});

it("gives a Windows capture the measured 3 s and refuses one that overruns it", async () => {
  let clock = 0;
  const timeouts: number[] = [];
  const exec = vi.fn(async (_file: string, _args: readonly string[], timeout: number) => {
    timeouts.push(timeout);
    clock += timeout;
    throw Object.assign(new Error("Command failed"), { signal: "SIGTERM" });
  });
  await expect(
    captureDescendants(10, { platform: "win32", exec, now: () => clock, sleep: async () => {} }),
  ).rejects.toThrow(
    "Windows process query failed after 1 attempts: Command failed (signal SIGTERM)",
  );
  expect(timeouts).toEqual([3000]);
});

it("reads current identities with ps or CIM, leaving out pids that are gone", async () => {
  const ps = vi.fn(async () => ok("   20 Fri Nov  6 01:00:01 2026\n"));
  await expect(identifyProcesses({ platform: "darwin", exec: ps })([20, 21], 300)).resolves.toEqual(
    new Map([[20, "Fri Nov  6 01:00:01 2026"]]),
  );
  expect(calls(ps)).toEqual([["ps", "-o", "pid=,lstart=", "-p", "20,21"]]);
  await expect(
    identifyProcesses({ platform: "darwin", exec: async () => none })([20], 300),
  ).resolves.toEqual(new Map());
  vi.stubEnv("SystemRoot", String.raw`D:\WinNT`);
  const cim = vi.fn(async () => ok("21:134000000000000002\r\n"));
  await expect(identifyProcesses({ platform: "win32", exec: cim })([20, 21], 300)).resolves.toEqual(
    new Map([[21, "134000000000000002"]]),
  );
  const [[file, args]] = cim.mock.calls as unknown as [[string, string[]]];
  expect(file).toBe(system32PowerShell);
  expect(args.at(-1)).toContain('-Filter "ProcessId=20 OR ProcessId=21"');
});

const GH_START = "Fri Nov  6 01:00:01 2026";
const LATER = "Fri Nov  6 01:00:08 2026";
const child = (over: Partial<HostDescendant> = {}): HostDescendant => ({
  pid: 20,
  ppid: 10,
  started: GH_START,
  gh: false,
  ...over,
});
const NEXT = "Fri Nov  6 01:00:02 2026";
const started = Date.parse(`${GH_START} UTC`);
const read: GhProcess = { pid: 20, started: started + 400, mayBeEnded: false };
const send: GhProcess = { pid: 20, started: started + 400, mayBeEnded: true };
const ended = started + 900;

it.each<[string, HostDescendant[], [number, GhProcess][], number[]]>([
  ["a reported gh and its child", [child(), child({ pid: 30, ppid: 20 })], [[20, read]], [20, 30]],
  [
    "a reported wrapper and the gh under it",
    [child(), child({ pid: 30, ppid: 20, gh: true })],
    [[20, read]],
    [20, 30],
  ],
  [
    "the gh a wrapper left when it ended after the capture",
    [child(), child({ pid: 30, ppid: 20, gh: true })],
    [[20, { ...read, ended }]],
    [20, 30],
  ],
  [
    "a gh soon in an ended send's pid",
    [child({ gh: true, started: NEXT })],
    [[20, { ...send, ended }]],
    [20],
  ],
  [
    "not another process soon in an ended read's pid",
    [child({ started: NEXT })],
    [[20, { ...read, ended }]],
    [],
  ],
  ["a gh whose report was lost", [child({ gh: true })], [], [20]],
  ["a gh in a dead send's pid", [child({ gh: true, started: LATER })], [[20, send]], [20]],
  ["not a send, though it is a gh", [child({ gh: true })], [[20, send]], []],
  ["not a thread's gh", [child(), child({ pid: 30, ppid: 20, gh: true })], [], []],
  ["not another process in a dead read's pid", [child({ started: LATER })], [[20, read]], []],
  ["not anything else the host runs", [child()], [], []],
])("quit leaves %s", (_what, descendants, reported, left) => {
  expect([...hostGhPids(10, descendants, new Map(reported))]).toEqual(left);
  const windows = descendants.map((one) => ({
    ...one,
    started: String((BigInt(Date.parse(`${one.started} UTC`)) + 11644473600000n) * 10000n),
  }));
  expect([...hostGhPids(10, windows, new Map(reported))]).toEqual(left);
});

it("matches a report in the hour that local time repeats", () => {
  vi.stubEnv("TZ", "America/New_York");
  for (const hour of [5, 6]) {
    const at = { started: Date.UTC(2026, 10, 1, hour, 30, 0, 400) };
    const rows = [20, 21].map((pid) =>
      child({ pid, gh: pid === 21, started: `Sun Nov  1 0${hour}:30:00 2026` }),
    );
    const reported = new Map([
      [20, { ...at, pid: 20, mayBeEnded: false }],
      [21, { ...at, pid: 21, mayBeEnded: true }],
    ]);
    expect([...hostGhPids(10, rows, reported)]).toEqual([20]);
  }
});

it.skipIf(process.platform === "win32")("asks ps for start times in UTC", async () => {
  vi.stubEnv("TZ", "America/New_York");
  const own = (await identifyProcesses()([process.pid], 5000)).get(process.pid);
  expect(Math.abs(Date.parse(`${own} UTC`) - performance.timeOrigin)).toBeLessThan(3000);
});

it("counts a report that arrives between the host's end and the kill", async () => {
  const processes = fakeProcesses({ 20: GH_START, 21: GH_START });
  const reported = new Map<number, GhProcess>();
  const identify = vi.fn(async (pids: readonly number[]) => {
    reported.set(20, read);
    return processes.identify(pids);
  });
  await stopHostTree(10, async () => {}, {
    capture: async () => [child(), child({ pid: 21 })],
    reap: (targets, waitMs, spared) =>
      reapProcesses(targets, { platform: "darwin", ...processes, identify, waitMs, spared }),
    reported,
  });
  expect([...processes.live.keys()]).toEqual([20]);
});

it("ends nothing when the host was already gone", async () => {
  const capture = vi.fn();
  const reap = vi.fn();
  const stop = vi.fn(async () => {});
  await stopHostTree(undefined, stop, { capture, reap, reported: new Map([[20, read]]) });
  expect(stop).toHaveBeenCalledOnce();
  expect(capture).not.toHaveBeenCalled();
  expect(reap).not.toHaveBeenCalled();
});

it("kills a surviving descendant and confirms it is gone", async () => {
  const processes = fakeProcesses({ 20: "a" });
  await expect(
    reapProcesses([{ pid: 20, started: "a" }], { platform: "darwin", ...processes }),
  ).resolves.toEqual([]);
  expect(processes.kill).toHaveBeenCalledWith(20, expect.any(Number));
});

it("leaves an already-exited descendant alone", async () => {
  const processes = fakeProcesses({});
  await expect(
    reapProcesses([{ pid: 20, started: "a" }], { platform: "darwin", ...processes }),
  ).resolves.toEqual([]);
  expect(processes.identify).not.toHaveBeenCalled();
  expect(processes.kill).not.toHaveBeenCalled();
});

it("kills nothing when the identities cannot be read", async () => {
  const kill = vi.fn();
  await expect(
    reapProcesses([{ pid: 20, started: "a" }], {
      platform: "darwin",
      alive: () => true,
      identify: async () => {
        throw new Error("ps timed out");
      },
      kill,
    }),
  ).rejects.toThrow("ps timed out");
  expect(kill).not.toHaveBeenCalled();
});

it("reports a descendant still running as itself when the reap wait ends", async () => {
  let clock = 0;
  const sleep = vi.fn(async (ms: number) => {
    clock += ms;
  });
  const processes = fakeProcesses({ 20: "a", 21: "b" });
  const kill = vi.fn(() => {
    throw Object.assign(new Error("not permitted"), { code: "EPERM" });
  });
  await expect(
    reapProcesses(
      [
        { pid: 20, started: "a" },
        { pid: 21, started: "b" },
      ],
      { platform: "darwin", ...processes, kill, now: () => clock, sleep, waitMs: 100 },
    ),
  ).resolves.toEqual([
    { pid: 20, started: "a" },
    { pid: 21, started: "b" },
  ]);
  expect(kill).toHaveBeenCalledTimes(2);
  expect(sleep).toHaveBeenCalledTimes(4);
});

it("leaves taskkill its own time when the identity query before it runs to its timeout", async () => {
  let clock = 0;
  const live = new Set([20]);
  const identify = vi.fn(async (pids: readonly number[], timeoutMs: number) => {
    clock += timeoutMs;
    return new Map(pids.filter((pid) => live.has(pid)).map((pid) => [pid, "a"]));
  });
  const kill = vi.fn(async (pid: number) => {
    live.delete(pid);
  });
  await expect(
    reapProcesses([{ pid: 20, started: "a" }], {
      platform: "win32",
      identify,
      kill,
      alive: (pid) => live.has(pid),
      now: () => clock,
    }),
  ).resolves.toEqual([]);
  expect(identify.mock.calls[0]?.[1]).toBe(DESCENDANT_REAP_MS - DESCENDANT_KILL_MS);
  expect(kill).toHaveBeenCalledWith(20, DESCENDANT_KILL_MS);
});

it("never signals a POSIX pid that an unrelated process took over after capture", async () => {
  const live = new Map([
    [20, "Fri Nov  6 01:00:05 2026"],
    [21, "Fri Nov  6 01:00:02 2026"],
  ]);
  const exec = vi.fn(async (_file: string, args: readonly string[]) => {
    const rows = (args.at(-1) ?? "")
      .split(",")
      .map(Number)
      .flatMap((pid) => (live.has(pid) ? [`${pid} ${live.get(pid)}`] : []));
    return rows.length ? ok(rows.join("\n")) : none;
  });
  const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
    live.delete(Number(pid));
    return true;
  });
  try {
    await expect(
      reapProcesses(
        [
          { pid: 20, started: "Fri Nov  6 01:00:01 2026" },
          { pid: 21, started: "Fri Nov  6 01:00:02 2026" },
        ],
        { platform: "darwin", exec, alive: (pid) => live.has(pid) },
      ),
    ).resolves.toEqual([]);
    expect(kill.mock.calls).toEqual([[21, "SIGKILL"]]);
    expect(live.has(20)).toBe(true);
  } finally {
    kill.mockRestore();
  }
});

it("never runs taskkill on a Windows pid that an unrelated process took over, and never with /T", async () => {
  const live = new Map([
    [20, "134000000000000009"],
    [21, "134000000000000002"],
  ]);
  vi.stubEnv("SystemRoot", String.raw`D:\WinNT`);
  const exec = vi.fn(async (file: string, args: readonly string[]) => {
    if (file === system32Taskkill) {
      live.delete(Number(args[1]));
      return ok("");
    }
    return ok(
      [...live]
        .filter(([pid]) => (args.at(-1) ?? "").includes(`ProcessId=${pid}`))
        .map(([pid, started]) => `${pid}:${started}`)
        .join(","),
    );
  });
  await expect(
    reapProcesses(
      [
        { pid: 20, started: "134000000000000001" },
        { pid: 21, started: "134000000000000002" },
      ],
      { platform: "win32", exec, alive: (pid) => live.has(pid) },
    ),
  ).resolves.toEqual([]);
  expect(calls(exec).filter(([file]) => file !== system32PowerShell)).toEqual([
    [system32Taskkill, "/pid", "21", "/F"],
  ]);
  expect(live.has(20)).toBe(true);
});
