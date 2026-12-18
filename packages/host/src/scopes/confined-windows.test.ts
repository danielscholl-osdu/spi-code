// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawn, spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  windowsCommandLine,
  windowsEnvironment,
  windowsPowerShell,
  windowsWrapper,
} from "./confined-windows.js";

const argvSource = "process.stdout.write(JSON.stringify(process.argv.slice(1)))";
const argv = [
  "commit",
  "--message",
  "--dash \"double\" 'single' \\ % ^ & $ ` \n ‘ ’ ‚ ‛",
  "slash\\",
  "",
  'slash\\"quote',
  "slash\\\\",
  "|<>",
  'C:\\work tree "quoted"\\commit.txt',
];
const windowsSystemSpawnTimeoutMs = 30_000;

/** The Windows backslash and quote rules for arguments after the executable. */
function parseArguments(command: string): string[] {
  const args: string[] = [];
  const tokens = /\\*"|\\+|[ \t]+|[^"\\ \t]+/gu;
  let quoted = false;
  let started = false;
  let value = "";
  for (const [token] of command.matchAll(tokens)) {
    if (token.endsWith('"')) {
      const slashes = token.length - 1;
      value += "\\".repeat(Math.floor(slashes / 2));
      if (slashes % 2 === 1) value += '"';
      else quoted = !quoted;
      started = true;
    } else if (!quoted && /^[ \t]/u.test(token)) {
      if (started) args.push(value);
      value = "";
      started = false;
    } else {
      started = true;
      value += token;
    }
  }
  if (started) args.push(value);
  return args;
}

it("round-trips Windows argument boundaries and keeps a dash-prefixed message in one argument", () => {
  const named = [
    "-m",
    "--amend",
    "--message=x",
    "-",
    "--",
    "",
    '"',
    '""',
    '"""',
    "\\",
    "\\\\",
    '\\"',
    '\\\\"',
    '\\\\\\"',
    'a"b',
    'a\\"b',
    'a\\\\"b',
    "a b\\",
    "a b\\\\",
    'a" --amend "b',
    'x" "--amend',
    "%PATH%",
    "^&|<>",
    "a\nb",
    "a\r\nb",
    '" --amend --author="x <y@z>" "',
    "-leading-dash-file",
    'C:\\work tree ‘quote’\\a"b.txt',
    "C:\\dir with space\\",
    "\t",
    " ",
    "“",
    "a\u0001b",
    "%%",
    "!VAR!",
    "&fixture.exe",
    "|more",
    ">out.txt",
    "<in.txt",
    "--author=fixture <e@x>",
    "\n--amend",
    "-m x",
  ];
  for (const value of named) {
    const args = ["commit", "--no-verify", "--message", value];
    expect(parseArguments(windowsCommandLine(args))).toEqual(args);
  }
  expect(parseArguments(windowsCommandLine(argv))).toEqual(argv);
  expect(() => windowsCommandLine(["nul\0byte"])).toThrow("NUL");
});

it("round-trips deterministic argument combinations across Windows quoting boundaries", () => {
  const alphabet = [
    '"',
    "\\",
    "%",
    "^",
    "&",
    "|",
    "<",
    ">",
    "\n",
    "\r",
    "\t",
    " ",
    "-",
    "'",
    "`",
    "$",
    "‘",
    "’",
    "‚",
    "‛",
    "“",
    "”",
    "!",
    "(",
    ")",
    ";",
    ",",
    "=",
    "*",
    "?",
    "a",
    "é",
    "😀",
    "%PATH%",
    '^"',
    '\\"',
    '\\\\"',
    '""',
    "--",
  ];
  let seed = 0x9e3779b9;
  const random = (limit: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % limit;
  };
  for (let trial = 0; trial < 200_000; trial++) {
    const args = Array.from({ length: 1 + random(4) }, () =>
      Array.from({ length: random(9) }, () => alphabet[random(alphabet.length)]).join(""),
    );
    const parsed = parseArguments(windowsCommandLine(args));
    if (parsed.length !== args.length || parsed.some((value, index) => value !== args[index])) {
      expect(parsed).toEqual(args);
    }
  }
});

it("encodes every dynamic value in the wrapper as ASCII base64 of the original UTF-16LE", () => {
  const path = 'C:\\work tree it\'s "q" ‘ ’ ‚ ‛';
  const args = ["--literal-pathspecs", `--work-tree=${path}`, ...argv, "\uD800x"];
  const binary = join(path, "git.exe");
  const script = windowsWrapper({ binary, args }, path, path, path, "proof");
  const encoded = [...script.matchAll(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/gu)];
  const decoded = encoded.map(([, data]) => Buffer.from(data ?? "", "base64").toString("utf16le"));
  expect([...script].every((character) => character.charCodeAt(0) <= 127)).toBe(true);
  expect(script).not.toContain(path);
  expect(decoded).toEqual([path, path, path, binary, windowsCommandLine(args)]);
  expect(parseArguments(decoded[4] ?? "")).toEqual(args);
});

it("filters inherited variables and replaces temp paths, including case variants", () => {
  expect(
    windowsEnvironment(
      {
        PATH: "p",
        path: "q",
        LOCALAPPDATA: "h",
        Temp: "h",
        GIT_COMMON_DIR: "g",
        git_common_dir: "g2",
        GH_TOKEN: "fixture",
      },
      "T",
    ),
  ).toEqual({
    PATH: "p",
    path: "q",
    GIT_COMMON_DIR: "g",
    git_common_dir: "g2",
    LOCALAPPDATA: "T",
    TMPDIR: "T",
    TMP: "T",
    TEMP: "T",
  });
});

it.skipIf(process.platform !== "win32")(
  "round-trips Git's arguments through Windows native argv",
  () => {
    const result = spawnSync(
      process.execPath,
      [windowsCommandLine(["-e", argvSource, "--", ...argv])],
      {
        encoding: "utf8",
        windowsVerbatimArguments: true,
        argv0: windowsCommandLine([process.execPath]),
        timeout: 10_000,
      },
    );
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(argv);
  },
);

function run(program: string, args: string[]) {
  const result = spawnSync(program, args, {
    encoding: "utf8",
    timeout: windowsSystemSpawnTimeoutMs,
  });
  if (result.error) throw result.error;
  return result;
}

function runOnClose(program: string, args: string[]) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(program, args, { windowsHide: true });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, stdout, stderr }));
    },
  );
}

it.skipIf(process.platform !== "win32")(
  "runs the proof wrapper in Windows PowerShell with writable, missing and access-denied files",
  async () => {
    const systemRoot = process.env.SystemRoot ?? String.raw`C:\Windows`;
    const system32 = join(systemRoot, "System32");
    const powershell = windowsPowerShell(systemRoot);
    const root = await mkdtemp(join(tmpdir(), "spi managed app ‘quote’-"));
    const protectedDirectory = join(root, "protected");
    const config = join(root, "config");
    const script = join(root, "wrapper.ps1");
    const outside = join(protectedDirectory, "outside");
    const proof = "spi-wrapper-test:ACCESS_DENIED";
    const git = { binary: process.execPath, args: ["-e", argvSource, "--", ...argv] };

    function acl(path: string, ...args: string[]) {
      const result = run(join(system32, "icacls.exe"), [path, ...args]);
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }

    async function execute(target: string, state: string) {
      const inside = join(root, `inside-${state}`);
      await writeFile(script, windowsWrapper(git, target, inside, config, proof));
      const result = await runOnClose(powershell, [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        script,
      ]);
      return { inside, stdout: result.stdout, stderr: result.stderr, exit: result.status };
    }

    let identity: string | undefined;
    let configDenied = false;
    let outsideDenied = false;
    try {
      await mkdir(protectedDirectory);
      await writeFile(config, "[core]\n");
      const writable = await execute(outside, "writable");
      expect(writable.exit, writable.stderr).toBe(97);
      expect(writable.stdout).toBe("");
      expect(await readFile(outside)).toHaveLength(0);
      await rm(outside);

      const missing = await execute(join(root, "missing", "outside"), "missing");
      expect(missing.exit, missing.stderr).toBe(98);
      expect(missing.stdout).toBe("");

      const user = run(join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"]);
      expect(user.status, user.stderr).toBe(0);
      const sid = /S-1-[\d-]+/u.exec(user.stdout)?.[0];
      if (!sid) throw new Error("Could not resolve the Windows test account SID");
      identity = `*${sid}`;
      acl(protectedDirectory, "/deny", `${identity}:(WD)`);
      outsideDenied = true;
      const appendable = await execute(outside, "appendable");
      expect(appendable.exit, appendable.stderr).toBe(99);
      expect(appendable.stdout).toBe("");
      expect(await readFile(appendable.inside, "utf8")).toBe("x");
      expect(await readFile(config, "utf8")).toBe("[core]\n");

      acl(config, "/deny", `${identity}:(W)`);
      configDenied = true;
      const denied = await execute(outside, "denied");
      expect(denied.exit, denied.stderr).toBe(0);
      const [first, ...stdout] = denied.stdout.split(/\r?\n/u);
      expect(first).toBe(proof);
      expect(JSON.parse(stdout.join("\n"))).toEqual(argv);
      expect(await readFile(denied.inside, "utf8")).toBe("x");
      expect(await readFile(config, "utf8")).toBe("[core]\n");
      await expect(readFile(outside)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (identity && configDenied) acl(config, "/remove:d", identity);
      if (identity && outsideDenied) acl(protectedDirectory, "/remove:d", identity);
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);

it("clears inherited MXC resolver overrides before an unconfigured host refuses", async () => {
  vi.resetModules();
  const { resolvePackagedWindowsMxc } = await import("./packaged-mxc.js");
  const names = ["MXC_BIN_DIR", "MXC_FFI_DIR", "mxc_ffi_dir", "Mxc_Bin_Dir"];
  try {
    for (const name of names) vi.stubEnv(name, "fixture");
    await expect(resolvePackagedWindowsMxc()).rejects.toThrow("require a packaged SPI Code host");
    expect(Object.keys(process.env).filter((name) => /^MXC_(?:BIN|FFI)_DIR$/iu.test(name))).toEqual(
      [],
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["missing", "linked FFI", "linked executor", "linked executor parent"] as const)(
  "rejects %s packaged native files and replaces inherited resolver overrides",
  async (scenario) => {
    vi.resetModules();
    const { configurePackagedMxc, resolvePackagedWindowsMxc } = await import("./packaged-mxc.js");
    const root = await mkdtemp(join(tmpdir(), "spi-mxc-files-"));
    const resources = await realpath(root);
    const arch = process.arch;
    const bin = join(resources, "mxc-sdk", "bin");
    const ffiDir = join(
      resources,
      "app.asar.unpacked",
      "node_modules",
      "@microsoft",
      "mxc-sdk",
      "bin",
      arch,
    );
    const fixture = join(resources, "fixture");
    const ffi = join(ffiDir, "mxc_ffi.dll");
    const executor = join(bin, arch, "wxc-exec.exe");
    try {
      vi.stubEnv("mxc_bin_dir", fixture);
      vi.stubEnv("MXC_BIN_DIR", fixture);
      vi.stubEnv("MXC_FFI_DIR", fixture);
      configurePackagedMxc(resources);
      expect(process.env.MXC_FFI_DIR).toBe(ffiDir);
      expect(process.env.MXC_BIN_DIR).toBe(process.platform === "win32" ? bin : undefined);
      expect(Object.keys(process.env)).not.toContain("mxc_bin_dir");
      if (scenario === "missing") {
        await expect(resolvePackagedWindowsMxc()).rejects.toMatchObject({ code: "ENOENT" });
        return;
      }
      await mkdir(ffiDir, { recursive: true });
      await mkdir(join(bin, arch), { recursive: true });
      await writeFile(fixture, "");
      await writeFile(ffi, "");
      await writeFile(executor, "");
      if (scenario === "linked executor parent") {
        const alternate = join(resources, "alternate-bin");
        await rename(bin, alternate);
        await symlink(alternate, bin, "junction");
      } else {
        const linked = scenario === "linked FFI" ? ffi : executor;
        await rm(linked);
        await symlink(fixture, linked, "file");
      }
      await expect(resolvePackagedWindowsMxc()).rejects.toThrow("not at their packaged paths");
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);
