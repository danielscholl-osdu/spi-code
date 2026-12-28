// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildToolEnvironment,
  captureLoginShellPath,
  ghAuthToken,
  LoginPath,
  type LoginShellPath,
  parseLoginShellPath,
} from "./shell-environment.js";

// Real processes start slowly when the machine is busy; waitFor defaults to 1s.
const PROCESS_WAIT = { timeout: 15_000 };

const start = "__SPICODE_ENV_PATH_START__";
const end = "__SPICODE_ENV_PATH_END__";
const secret = "sensitive-env-fixture";
const inheritedGhNames = [
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_HOST",
  "GH_CONFIG_DIR",
] as const;
const directories: string[] = [];

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "spi-code-env-"));
  directories.push(directory);
  return directory;
}

async function script(directory: string, name: string, body: string) {
  const file = join(directory, name);
  await writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  return file;
}

async function waitForPid(file: string): Promise<number> {
  const deadline = Date.now() + PROCESS_WAIT.timeout;
  while (Date.now() < deadline) {
    try {
      const pid = Number(await readFile(file, "utf8"));
      if (Number.isInteger(pid) && pid > 0) return pid;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    await delay(10);
  }
  throw new Error("Child did not report readiness.");
}

function toolEnvironment(capturedPath: string, env = process.env) {
  return buildToolEnvironment({
    platform: "linux",
    toolsDir: join(tmpdir(), "spi-code-app-tools"),
    capturedPath,
    kubeconfig: join(tmpdir(), "spi-code-app-config", "kubeconfig"),
    azureConfigDir: join(tmpdir(), "spi-code-app-config", "azure"),
    env,
  });
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("login-shell PATH", () => {
  it("parses markers amid startup chatter and CRLF", () => {
    expect(parseLoginShellPath(`banner\r\n${start}\r\n/opt/bin:/usr/bin\r\n${end}\r\nbye`)).toBe(
      "/opt/bin:/usr/bin",
    );
    expect(parseLoginShellPath(`prefix${start}\n/opt/bin\n${end}suffix`)).toBe("/opt/bin");
    expect(parseLoginShellPath(`prefix${start}/opt/bin${end}suffix`)).toBe("/opt/bin");
    for (const output of [
      "/opt/bin",
      `${start}\n/opt/bin`,
      `${start}\n\n${end}`,
      `${start}\n/opt/bin\nnoise\n${end}`,
      `${start}\n/opt/bin\0\n${end}`,
    ]) {
      expect(parseLoginShellPath(output)).toBeUndefined();
    }
  });

  it.each(["PATH", "Path", "path", "pAtH"])(
    "uses Windows %s without running a shell",
    async (name) => {
      expect(
        await captureLoginShellPath({
          platform: "win32",
          env: { [name]: "C:\\Windows;C:\\Tools" },
          shells: ["/does/not/exist"],
        }),
      ).toEqual({ path: "C:\\Windows;C:\\Tools", captured: false, failures: [] });
    },
  );

  it.each([
    { Path: "C:\\stale", PATH: "C:\\current" },
    { PATH: "C:\\current", Path: "C:\\stale" },
    { path: "C:\\stale", Path: "C:\\current" },
    { path: "C:\\stale", Path: "C:\\older", PATH: "C:\\current" },
  ])("uses Node's sorted-key precedence for conflicting Windows PATH names: %j", async (env) => {
    const result = await captureLoginShellPath({ platform: "win32", env });
    expect(result.path).toBe("C:\\current");
  });

  it.skipIf(process.platform === "win32")("falls back on garbage and spawn failure", async () => {
    const directory = await fixture();
    const shell = await script(directory, "shell", "printf 'startup garbage'");
    const result = await captureLoginShellPath({
      platform: "linux",
      env: { PATH: "/usr/bin:/bin" },
      shells: ["/does/not/exist", shell],
    });
    expect(result).toEqual({
      path: "/usr/bin:/bin",
      captured: false,
      failures: ["failed", "invalid-output"],
    });
  });

  it.skipIf(process.platform === "win32")(
    "scrubs tokens and guard bypasses before shell capture",
    async () => {
      for (const name of [
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "COPILOT_GITHUB_TOKEN",
        "SPI_SKIP_GUARD",
        ...inheritedGhNames,
      ]) {
        vi.stubEnv(name, secret);
      }
      const directory = await fixture();
      const shell = await script(
        directory,
        "shell",
        [
          'test -z "$GH_TOKEN$GITHUB_TOKEN$COPILOT_GITHUB_TOKEN$SPI_SKIP_GUARD" || exit 2',
          'test -z "$GH_ENTERPRISE_TOKEN$GITHUB_ENTERPRISE_TOKEN$GH_HOST$GH_CONFIG_DIR" || exit 3',
          `printf '%s\\n' '${start}' '/captured/bin' '${end}'`,
        ].join("\n"),
      );
      const result = await captureLoginShellPath({ shells: [shell], timeoutMs: 25_000 });
      expect(result.captured).toBe(true);
      expect(result.path.split(":")[0]).toBe("/captured/bin");
      expect(result.failures).toEqual([]);
      expect(process.env.GH_TOKEN === secret).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "kills an uncooperative shell on timeout and falls back",
    async () => {
      const directory = await fixture();
      const pidFile = join(directory, "pid");
      const shell = await script(
        directory,
        "shell",
        ["trap '' TERM", `printf '%s' "$$" > '${pidFile}'`, "while :; do :; done"].join("\n"),
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const result = captureLoginShellPath({
        platform: "linux",
        shells: [shell],
        timeoutMs: 150,
        env: { PATH: "/usr/bin:/bin" },
      });
      let pid: number;
      try {
        pid = await waitForPid(pidFile);
        process.kill(pid, "SIGTERM");
        await delay(10);
        process.kill(pid, 0);
      } finally {
        await vi.advanceTimersByTimeAsync(150);
      }
      expect(await result).toEqual({
        path: "/usr/bin:/bin",
        captured: false,
        failures: ["timeout"],
      });
      vi.useRealTimers();
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), PROCESS_WAIT);
    },
  );
});

it.skipIf(process.platform === "win32")(
  "falls back when no file descriptor is left to start the login shell",
  async () => {
    const host = `
      import { closeSync, openSync } from "node:fs";
      const { captureLoginShellPath } = await import(${JSON.stringify(new URL("../../dist/env/shell-environment.js", import.meta.url).href)});
      const capture = () => captureLoginShellPath({ env: { PATH: "/usr/bin:/bin" }, shells: ["/bin/sh"] });
      await capture();
      const held = [];
      try { for (;;) held.push(openSync("/dev/null")); } catch {}
      const refused = await capture();
      for (const fd of held) closeSync(fd);
      console.log(JSON.stringify([refused, (await capture()).captured]));
    `;
    const child = spawn(
      "/bin/sh",
      ["-c", 'ulimit -n 256; exec "$0" "$@"', process.execPath, "--input-type=module", "-e", host],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let said = "";
    child.stdout.on("data", (chunk) => {
      said += chunk;
    });
    const [code] = await once(child, "close");
    expect(code).toBe(0);
    expect(JSON.parse(said)).toEqual([
      { path: "/usr/bin:/bin", captured: false, failures: ["failed"] },
      true,
    ]);
  },
  20_000,
);

describe("LoginPath", () => {
  const failed: LoginShellPath = {
    path: `/bare/${secret}`,
    captured: false,
    failures: ["timeout", "invalid-output"],
  };
  const worked: LoginShellPath = { path: "/captured/bin", captured: true, failures: ["timeout"] };
  const windows: LoginShellPath = { path: "C:\\Tools", captured: false, failures: [] };

  function loginPath(...results: LoginShellPath[]) {
    const capture = vi.fn(async () => results.shift() ?? Promise.reject(new Error("No capture.")));
    const log = vi.fn<(message: string) => void>();
    return { capture, log, login: new LoginPath(capture, log) };
  }

  it("reads a failed capture again on retry and says why without the PATH", async () => {
    const { capture, log, login } = loginPath(failed, failed, worked);
    expect(() => login.path).toThrow("was not captured");
    await Promise.all([login.ready(), login.ready()]);
    await login.ready();
    expect(capture).toHaveBeenCalledOnce();
    expect(login.path).toBe(failed.path);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("login shell (timeout, invalid-output)"),
    );
    expect(log.mock.calls.join()).not.toContain(secret);
    await login.retry();
    expect(login.path).toBe(failed.path);
    const retries = [login.retry(), login.retry()];
    expect(login.path).toBe(failed.path);
    await Promise.all(retries);
    expect(capture).toHaveBeenCalledTimes(3);
    expect(login.path).toBe(worked.path);
  });

  it.each([
    ["a later shell answered", worked],
    ["Windows needs no shell", windows],
  ])("keeps the first capture when %s", async (_label, value) => {
    const { capture, log, login } = loginPath(value);
    await login.ready();
    await login.retry();
    expect(capture).toHaveBeenCalledOnce();
    expect(login.path).toBe(value.path);
    expect(log).not.toHaveBeenCalled();
  });

  it("keeps the last PATH when a retry cannot run", async () => {
    const { login } = loginPath(failed);
    await login.ready();
    await expect(login.retry()).rejects.toThrow("No capture.");
    expect(login.path).toBe(failed.path);
  });
});

describe("tool environment", () => {
  it("preserves guard-bypass lookalikes that are not whole underscore-separated components", () => {
    const lookalikes = {
      SKIP_GUARDIAN_CHECKS: "enabled",
      SKIPPING_GUARD: "enabled",
      GUARD_BYPASSING: "enabled",
      GUARD_DISABLED: "enabled",
    };
    const env = toolEnvironment("/usr/bin", lookalikes);
    for (const [name, value] of Object.entries(lookalikes)) {
      expect(env[name]).toBe(value);
    }
  });

  it("scrubs inherited credentials and guard bypasses without mutating process.env", () => {
    for (const name of [
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "COPILOT_GITHUB_TOKEN",
      "SPI_SKIP_GUARD",
      "SPI_BYPASS_GUARD",
      "OTHER_DISABLE_GUARD",
      "SPI_GUARD_BYPASS",
      ...inheritedGhNames,
    ]) {
      vi.stubEnv(name, secret);
    }
    const env = toolEnvironment("/captured/bin:/usr/bin");
    expect(Object.values(env).includes(secret)).toBe(false);
    expect(env.PATH).toBe(`${join(tmpdir(), "spi-code-app-tools")}:/captured/bin:/usr/bin`);
    expect(env.KUBECONFIG).toBe(join(tmpdir(), "spi-code-app-config", "kubeconfig"));
    expect(env.AZURE_CONFIG_DIR).toBe(join(tmpdir(), "spi-code-app-config", "azure"));
    expect(process.env.GH_TOKEN === secret).toBe(true);
    for (const name of inheritedGhNames) {
      expect(Object.hasOwn(env, name)).toBe(false);
      expect(process.env[name] === secret).toBe(true);
    }
    expect(inspect(env).includes(secret)).toBe(false);
  });

  it.each(["uppercase", "lowercase", "mixed", "conflicting"])(
    "strips %s Windows gh overrides regardless of sorted-key precedence",
    (variant) => {
      const inherited: NodeJS.ProcessEnv = {};
      for (const name of inheritedGhNames) {
        if (variant === "uppercase" || variant === "conflicting") inherited[name] = secret;
        if (variant === "lowercase" || variant === "conflicting") {
          inherited[name.toLowerCase()] = secret;
        }
        if (variant === "mixed" || variant === "conflicting") {
          inherited[name.toLowerCase().replace("gh", "Gh")] = secret;
        }
      }
      const before = { ...inherited };
      const env = buildToolEnvironment({
        platform: "win32",
        toolsDir: "C:\\App\\tools",
        capturedPath: "C:\\Windows",
        kubeconfig: "C:\\App\\kubeconfig",
        azureConfigDir: "C:\\App\\azure",
        env: inherited,
      });
      expect(env).toEqual({
        PATH: "C:\\App\\tools;C:\\Windows",
        KUBECONFIG: "C:\\App\\kubeconfig",
        AZURE_CONFIG_DIR: "C:\\App\\azure",
      });
      expect(inspect(env).includes(secret)).toBe(false);
      expect(inherited).toEqual(before);
    },
  );

  it("normalizes Windows names and PATH while removing case-variant secrets", () => {
    const env = buildToolEnvironment({
      platform: "win32",
      toolsDir: "C:\\App\\tools",
      capturedPath: 'C:\\TOOLS;"C:\\App\\tools";C:\\Windows',
      kubeconfig: "C:\\App\\kubeconfig",
      azureConfigDir: "C:\\App\\azure",
      env: { Path: "old", gh_token: secret, Spi_Skip_Guard: secret, azure_config_dir: "old" },
    });
    expect(env).toEqual({
      PATH: "C:\\App\\tools;C:\\TOOLS;C:\\Windows",
      KUBECONFIG: "C:\\App\\kubeconfig",
      AZURE_CONFIG_DIR: "C:\\App\\azure",
    });
  });

  it("only admits tokens explicitly named in Settings", () => {
    const env = buildToolEnvironment({
      platform: "linux",
      toolsDir: "/app/tools",
      capturedPath: "/usr/bin",
      kubeconfig: "/app/kubeconfig",
      azureConfigDir: "/app/azure",
      env: {
        GH_TOKEN: secret,
        GITHUB_TOKEN: secret,
        GH_ENTERPRISE_TOKEN: secret,
        GITHUB_ENTERPRISE_TOKEN: secret,
        GH_HOST: "fake-ghe.invalid",
        GH_CONFIG_DIR: "/fake/gh-config",
      },
      configuredTokens: { GITHUB_TOKEN: "configured-fixture" },
    });
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBe("configured-fixture");
    for (const name of inheritedGhNames) expect(Object.hasOwn(env, name)).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("gh auth token", () => {
  it.each([{}, { hostname: "" }])(
    "defaults to github.com with an inherited enterprise GH_HOST (%j)",
    async (options) => {
      const directory = await fixture();
      await script(
        directory,
        "gh",
        [
          'test "$1 $2" = "auth token" || exit 2',
          'test "$GH_HOST" = "enterprise.example.test" || exit 3',
          'host="$GH_HOST"',
          'if [ "$3" = "--hostname" ] && [ -n "$4" ]; then host="$4"; fi',
          'case "$host" in',
          '  github.com) printf "github-com-fixture\\n";;',
          '  enterprise.example.test) printf "enterprise-fixture\\n";;',
          "  *) exit 4;;",
          "esac",
        ].join("\n"),
      );
      const env = { PATH: directory, GH_HOST: "enterprise.example.test" };
      expect(await ghAuthToken(env, options)).toBe("github-com-fixture");
      expect(await ghAuthToken(env, { hostname: "enterprise.example.test" })).toBe(
        "enterprise-fixture",
      );
    },
  );

  it("defensively strips caller guard bypasses while preserving configured tokens", async () => {
    const directory = await fixture();
    await script(
      directory,
      "gh",
      [
        'test -z "$SPI_SKIP_GUARD$SPI_BYPASS_GUARD$OTHER_DISABLE_GUARD$SPI_GUARD_BYPASS" || exit 2',
        'test "$SKIP_GUARDIAN_CHECKS" = "enabled" || exit 5',
        `test "$GH_TOKEN" = '${secret}' || exit 3`,
        `test "$GITHUB_TOKEN" = '${secret}' || exit 4`,
        "printf 'oauth-fixture\\n'",
      ].join("\n"),
    );
    const env = toolEnvironment(directory);
    env.SKIP_GUARDIAN_CHECKS = "enabled";
    for (const name of [
      "SPI_SKIP_GUARD",
      "SPI_BYPASS_GUARD",
      "OTHER_DISABLE_GUARD",
      "SPI_GUARD_BYPASS",
      "GH_TOKEN",
      "GITHUB_TOKEN",
    ]) {
      env[name] = secret;
    }
    expect(await ghAuthToken(env)).toBe("oauth-fixture");
    expect(env.SPI_SKIP_GUARD === secret).toBe(true);
  });

  it("finds gh only on the captured PATH and returns its stdout with no inherited tokens", async () => {
    const directory = await fixture();
    const logs = ["log", "info", "warn", "error", "debug"] as const;
    const spies = logs.map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    for (const name of [
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "COPILOT_GITHUB_TOKEN",
      "SPI_SKIP_GUARD",
      ...inheritedGhNames,
    ]) {
      vi.stubEnv(name, secret);
    }
    await script(
      directory,
      "gh",
      [
        'test "$1 $2" = "auth token" || exit 2',
        'test -z "$GH_TOKEN$GITHUB_TOKEN$COPILOT_GITHUB_TOKEN$SPI_SKIP_GUARD" || exit 3',
        'test -z "$GH_ENTERPRISE_TOKEN$GITHUB_ENTERPRISE_TOKEN$GH_HOST$GH_CONFIG_DIR" || exit 4',
        "printf 'oauth-fixture\\n'",
      ].join("\n"),
    );
    expect((process.env.PATH ?? "").split(":").includes(directory)).toBe(false);
    const shell = await script(
      directory,
      "shell",
      [
        'test "$1" = "-ilc" || exit 2',
        `export PATH='${directory}:/usr/bin:/bin'`,
        'exec /bin/sh -c "$2"',
      ].join("\n"),
    );
    const capture = await captureLoginShellPath({ shells: [shell] });
    expect(capture.captured).toBe(true);
    expect(await ghAuthToken(toolEnvironment(capture.path))).toBe("oauth-fixture");
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("never exposes failed stdout, stderr or configured tokens in errors or logs", async () => {
    for (const name of inheritedGhNames) vi.stubEnv(name, secret);
    const directory = await fixture();
    await script(directory, "gh", `printf '${secret}'; printf '${secret}' >&2; exit 1`);
    const logs = ["log", "info", "warn", "error", "debug"] as const;
    const spies = logs.map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    const env = toolEnvironment(directory);
    env.GH_TOKEN = secret;
    const error = await ghAuthToken(env).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(inspect(error).includes(secret)).toBe(false);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("rejects missing gh and empty tokens with sanitized errors", async () => {
    const directory = await fixture();
    await expect(ghAuthToken(toolEnvironment(directory))).rejects.toThrow("gh auth token failed.");
    await script(directory, "gh", "printf '\\n'");
    await expect(ghAuthToken(toolEnvironment(directory))).rejects.toThrow(
      "gh auth token returned no token.",
    );
  });

  it("sanitizes synchronous spawn errors containing an invalid configured token", async () => {
    const directory = await fixture();
    const env = toolEnvironment(directory);
    env.GH_TOKEN = `${secret}\0`;
    const error = await ghAuthToken(env).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(inspect(error).includes(secret)).toBe(false);
  });

  it("stops waiting for gh at its limit and lets it finish, since it may be storing a sign-in", async () => {
    const directory = await fixture();
    const pidFile = join(directory, "pid");
    const go = join(directory, "go");
    const stored = join(directory, "stored");
    await script(
      directory,
      "gh",
      [
        `printf '%s' "$$" > '${pidFile}'`,
        `printf '${secret}'`,
        "tries=0",
        `while [ ! -e '${go}' ] && [ $tries -lt 600 ]; do /bin/sleep 0.05; tries=$((tries + 1)); done`,
        `printf '%s' "$$" > '${stored}'`,
      ].join("\n"),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const rejected = expect(
      ghAuthToken(toolEnvironment(directory), { timeoutMs: 150 }),
    ).rejects.toThrow("gh auth token timed out.");
    const pid = await waitForPid(pidFile);
    await vi.advanceTimersByTimeAsync(150);
    await rejected;
    vi.useRealTimers();
    await writeFile(go, "");
    expect(await waitForPid(stored)).toBe(pid);
  });
});
