// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { withMacSigningKey } from "./mac-release-signing.mjs";

const signing = {
  CSC_LINK: "fixture-certificate",
  CSC_KEY_PASSWORD: "fixture-password",
  APPLE_API_KEY: "fixture-key-header\nfixture-key-body",
  APPLE_API_KEY_ID: "fixture-key-id",
  APPLE_API_ISSUER: "fixture-issuer",
};
const runner = new URL("./mac-release-signing.mjs", import.meta.url).href;
const root = fileURLToPath(new URL("..", import.meta.url));
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
const prefix = `
  import { runMacReleaseBuilder } from ${JSON.stringify(runner)};
  const signing = ${JSON.stringify(signing)};
`;

it("reports sanitized signing and notarization failures without forwarding builder output", () => {
  const id = "1af61474-1a8c-4531-b93c-5bcab492a509";
  const child = `
    import { readFileSync } from "node:fs";
    const { APPLE_API_KEY: keyPath, APPLE_API_KEY_ID: keyId, APPLE_API_ISSUER: issuer,
      CSC_LINK: link, CSC_KEY_PASSWORD: password } = process.env;
    const [header, body] = readFileSync(keyPath, "utf8").split("\\n");
    console.log("private stdout " + link, keyPath);
    console.error("private stderr " + password);
    console.error("Failed to notarize via notarytool\\n");
    console.error(JSON.stringify({ id: "${id}", status: "Invalid" }, null, 2));
    console.error("Diagnostics from notarytool log: " + JSON.stringify({
      jobId: "${id}", issues: [{ message: "The signature is invalid " + keyId + " " + issuer,
        path: keyPath + " " + header + " " + body }],
    }, null, 2));
    console.error("Error: Command failed: codesign " + password);
    console.error("codesign: signing rejected " + link + " " + password);
    process.exitCode = 1;
  `;
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `${prefix}
    await runMacReleaseBuilder(["-e", ${JSON.stringify(child)}], process.cwd(), signing);
  `,
    ],
    { cwd: root, env, encoding: "utf8", timeout: 10_000 },
  );
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(`Notary submission ${id}`);
  expect(result.stderr).toContain("Notary issue: The signature is invalid [redacted] [redacted]");
  expect(result.stderr).toContain("codesign: signing rejected [redacted] [redacted]");
  for (const value of [
    ...Object.values(signing).flatMap((value) => value.split("\n")),
    "private stdout",
    "private stderr",
    "Command failed: codesign",
    "AuthKey.p8",
  ]) {
    expect(result.stderr).not.toContain(value);
  }
  expect(result.stderr).not.toContain("cause:");
});

it.each(["child_process", "CHILD_PROCESS", "*", "child*", ""])(
  "keeps signing values away from the parent Node tracer with NODE_DEBUG=%j",
  (debug) => {
    const probe = spawnSync(
      process.execPath,
      [
        "-e",
        `
      const { execFileSync } = require("node:child_process");
      execFileSync(process.execPath, ["-e", ""], {
        env: { PROBE_SECRET: "synthetic-trace-probe" }, stdio: "ignore",
      });
    `,
      ],
      { env: { ...env, NODE_DEBUG: debug }, encoding: "utf8" },
    );
    expect(probe.status).toBe(0);
    expect(probe.stderr.includes("synthetic-trace-probe")).toBe(Boolean(debug));

    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `${prefix}
      await runMacReleaseBuilder(["-e", ""], process.cwd(), signing);
    `,
      ],
      { cwd: root, env: { ...env, NODE_DEBUG: debug }, encoding: "utf8", timeout: 10_000 },
    );
    expect(result.status).toBe(debug ? 1 : 0);
    if (debug) expect(result.stderr).toContain("Disable Node child-process tracing before signing");
    expect(result.stderr).not.toContain(signing.CSC_LINK);
  },
);

it.each(["exit", "missing"])(
  "a raw execFileSync error for %s omits the child environment",
  (failure) => {
    const file = failure === "exit" ? process.execPath : join(root, "fixture-no-such-binary");
    try {
      execFileSync(file, ["-e", "process.exitCode = 1"], {
        env: { ...env, PROBE_SECRET: "fixture-in-child-only" },
        stdio: "pipe",
      });
      throw new Error("Expected the child to fail");
    } catch (error) {
      expect(error).toMatchObject(failure === "exit" ? { status: 1 } : { code: "ENOENT" });
      expect(error).not.toHaveProperty("env");
      expect(String(error)).not.toContain("fixture-in-child-only");
    }
  },
);

it("removes the private key directory when the build callback throws synchronously", async () => {
  const failure = new Error("fixture signing failure");
  let path = "";
  await expect(
    withMacSigningKey(signing, (env) => {
      path = env.APPLE_API_KEY ?? "";
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(path).toContain("AuthKey.p8");
  await expect(stat(dirname(path))).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(process.platform === "win32").each(["SIGTERM", "SIGINT"] as const)(
  "removes the key directory when packaging receives %s while the builder is running",
  async (signal) => {
    const directory = await mkdtemp(join(tmpdir(), "spi-sign-signal-"));
    const marker = join(directory, "key-location");
    const work = `
      require("node:fs").writeFileSync(process.argv[1], process.env.APPLE_API_KEY);
      setInterval(() => {}, 1000);
    `;
    const parent = spawn(
      process.execPath,
      [
        "-e",
        `${prefix}
      await runMacReleaseBuilder(["-e", ${JSON.stringify(work)}, process.argv[1]], process.cwd(), signing);
    `,
        marker,
      ],
      { cwd: root, env: { ...env, TMPDIR: directory }, stdio: "ignore" },
    );
    const finished = once(parent, "exit");
    try {
      let keyPath = "";
      for (let attempt = 0; attempt < 100; attempt += 1) {
        keyPath = await readFile(marker, "utf8").catch(() => "");
        if (keyPath || parent.exitCode !== null) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(await readFile(keyPath, "utf8")).toBe(signing.APPLE_API_KEY);
      expect(parent.kill(signal)).toBe(true);
      expect(await finished).toEqual([1, null]);
      await expect(stat(dirname(keyPath))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) parent.kill();
      await finished;
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "darwin" || process.arch !== "arm64").each([
  { flag: "1", certificate: signing.CSC_LINK },
  { flag: "1", certificate: undefined, mustRefuse: true },
  { flag: "false", certificate: undefined },
])(
  "guards git and prep children with release flag $flag and CSC_LINK $certificate",
  ({ flag, certificate, mustRefuse }) => {
    const entry = new URL("./package.mjs", import.meta.url).href;
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `
      import cp from "node:child_process";
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      cp.execFileSync = (file, args, options) => {
        const keys = ${JSON.stringify(Object.keys(signing))};
        const inherited = options.env ?? process.env;
        console.log(JSON.stringify({
          file, args, autoDiscovery: inherited.CSC_IDENTITY_AUTO_DISCOVERY,
          ambient: keys.filter(key => key in process.env),
          passed: keys.filter(key => key in inherited),
        }));
        if (file === "git") return "abc1234";
        throw new Error("end of fixture build");
      };
      fs.mkdir = fs.rm = async () => {};
      fs.mkdtemp = async prefix => prefix + "fixture";
      syncBuiltinESMExports();
      const { packageDesktop } = await import(${JSON.stringify(entry)});
      await packageDesktop("darwin");
    `,
      ],
      {
        cwd: root,
        env: { ...env, ...signing, SPI_CODE_MAC_RELEASE: flag, CSC_LINK: certificate },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(result.status).toBe(1);
    if (mustRefuse) {
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("macOS release packaging requires CSC_LINK");
      return;
    }
    expect(result.stderr).toContain("end of fixture build");
    const [git, prep] = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(git).toMatchObject({ file: "git", ambient: [], passed: [] });
    expect(prep).toMatchObject({
      args: ["--filter", "@spi-code/desktop", "build"],
      // Unsigned children cannot discover an identity, regardless of builder mode.
      autoDiscovery: "false",
      ambient: [],
      passed: [],
    });
  },
);

it.skipIf(process.platform !== "darwin" || process.arch !== "arm64").each(
  Object.keys(signing).flatMap(
    (key) =>
      [
        [key, undefined],
        [key, " "],
      ] as const,
  ),
)("fails the release entry before build when %s is %j", (key, value) => {
  const result = spawnSync(process.execPath, ["scripts/package-mac.mjs"], {
    cwd: root,
    env: { ...env, ...signing, SPI_CODE_MAC_RELEASE: "1", [key]: value },
    encoding: "utf8",
    timeout: 10_000,
  });
  expect(result).toMatchObject({ status: 1, stdout: "" });
  expect(result.stderr).toContain(`macOS release packaging requires ${key}`);
  for (const value of Object.values(signing).flatMap((value) => value.split("\n"))) {
    expect(result.stderr).not.toContain(value);
  }
});
