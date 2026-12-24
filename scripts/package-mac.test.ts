// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { Data, Resource } from "resedit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenerScanBudget } from "../apps/desktop/src/smoke-listeners.js";
import { smokeTimeouts } from "../apps/desktop/src/smoke-report.js";
import { detachDevice } from "./dmgbuild-launcher.mjs";
import { withMacSigningKey } from "./mac-release-signing.mjs";
import {
  assertPackagedIcons,
  assertPackagedUpdateConfig,
  assertUpdateMetadata,
  assertWindowsIconResources,
  assertWorkspaceAsarEntries,
  electronBuilderConfig,
  icnsFrameSizes,
  icoFrameSizes,
  packageCommit,
  packagedDependencies,
  packagedVersion,
  packageTimeout,
  packageTimeScale,
  pruneWorkspaceForPackage,
  removeStaging,
  stageIconAssets,
  stageMxcBinaries,
  stageRuntimeFiles,
} from "./package.mjs";
import {
  assertRuntimeEvidence,
  installProductionDependencies,
  packagingEnvironment,
  stageWorkspace,
} from "./package-mac.mjs";
import { assertMxcEvidence } from "./packaged-mxc.mjs";
import {
  parseProbeLanUrl,
  parseProbePid,
  probeLanVerdict,
  psLiteral,
  recordProbeRow,
  runProbeSection,
  waitFor,
} from "./windows-sandbox-probe.mjs";

describe("release packaging", () => {
  const fixtures: string[] = [];

  afterEach(async () => {
    await Promise.all(fixtures.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  it.each(["0.1.0", "12.3.45"])("accepts release version %s", (version) => {
    expect(packagedVersion({ SPI_CODE_VERSION: version }, "0.0.0")).toBe(version);
  });

  it.each(["v0.1.0", "0.1", "0.1.0-rc.1", "0.0.0", "", " 0.1.0", "01.2.3"])(
    "rejects release version %j",
    (version) => {
      expect(() => packagedVersion({ SPI_CODE_VERSION: version }, "0.0.0")).toThrow(
        "SPI_CODE_VERSION",
      );
    },
  );

  it("keeps the desktop version when SPI_CODE_VERSION is unset", () => {
    expect(packagedVersion({}, "0.0.0")).toBe("0.0.0");
  });

  it("keeps packaging timeouts unchanged when SPI_CODE_PACKAGE_TIME_SCALE is unset", () => {
    expect(packageTimeScale({})).toBe(1);
    expect(packageTimeout(120_000, {})).toBe(120_000);
    expect(packageTimeout(600_000, {})).toBe(600_000);
    expect(smokeTimeouts({})).toEqual({ total: 480_000, hostMessage: 10_000 });
  });

  it("scales every packaging timeout with a valid factor", () => {
    const env = { SPI_CODE_PACKAGE_TIME_SCALE: "2.5" };
    expect(packageTimeScale(env)).toBe(2.5);
    expect(packageTimeout(120_000, env)).toBe(300_000);
    expect(packageTimeout(180_000, env)).toBe(450_000);
    expect(packageTimeout(600_000, env)).toBe(1_500_000);
    expect(smokeTimeouts(env)).toEqual({ total: 1_200_000, hostMessage: 25_000 });
  });

  it.each(["", "nope", "0.5", "11"])("refuses invalid package time scale %j", (value) => {
    const env = { SPI_CODE_PACKAGE_TIME_SCALE: value };
    expect(() => packageTimeScale(env)).toThrow("SPI_CODE_PACKAGE_TIME_SCALE");
    expect(() => smokeTimeouts(env)).toThrow("SPI_CODE_PACKAGE_TIME_SCALE");
  });

  it("reads seven commit characters from git and reports unknown outside a checkout", async () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    expect(packageCommit(root)).toMatch(/^[0-9a-f]{7}$/u);
    const outside = await mkdtemp(join(tmpdir(), "spi-package-commit-"));
    fixtures.push(outside);
    expect(packageCommit(outside)).toBe("unknown");
  });

  it("includes desktop dependencies and refuses a conflicting runtime pin", () => {
    const desktop = {
      name: "@spi-code/desktop",
      dependencies: {
        "@spi-code/host": "workspace:*",
        "electron-updater": "6.7.1",
      },
    };
    const runtime = [
      {
        name: "@spi-code/host",
        dependencies: { "electron-updater": "6.7.1", shared: "2.0.0" },
      },
    ];
    expect(packagedDependencies(desktop, runtime)).toEqual({
      "electron-updater": "6.7.1",
      shared: "2.0.0",
      "@spi-code/host": "file:packages/host",
    });
    expect(() =>
      packagedDependencies(desktop, [
        {
          name: "@spi-code/host",
          dependencies: { "electron-updater": "6.7.0" },
        },
      ]),
    ).toThrow("Conflicting pin: electron-updater");
  });

  it("configures names, update files and ad-hoc mac signing without touching the app name", () => {
    const desktop = {
      build: {
        productName: "SPI Code",
        mac: { identity: null, notarize: false },
        win: { target: "nsis" },
      },
    };
    expect(electronBuilderConfig(desktop, false, "/mac")).toMatchObject({
      productName: "SPI Code",
      artifactName: `SPI-Code-\${version}-\${arch}.\${ext}`,
      publish: [{ provider: "github", owner: "danielscholl-osdu", repo: "spi-code" }],
      mac: { identity: "-", notarize: false },
      directories: { output: "/mac" },
    });
    expect(electronBuilderConfig(desktop, true, "/win")).toMatchObject({
      artifactName: `SPI-Code-\${version}-\${arch}.\${ext}`,
      win: {
        target: [
          { target: "nsis", arch: ["x64"] },
          { target: "zip", arch: ["x64"] },
        ],
      },
    });
  });

  it("requires Developer ID signing and notarization for both release containers", async () => {
    const desktop = JSON.parse(
      await readFile(new URL("../apps/desktop/package.json", import.meta.url), "utf8"),
    );
    const config = JSON.parse(JSON.stringify(electronBuilderConfig(desktop, false, "/mac", true)));
    const { validateConfiguration } = await import("app-builder-lib/out/util/config/config.js");
    const { DebugLogger } = await import("builder-util");
    await validateConfiguration(config, new DebugLogger(false));
    expect(config.mac).not.toHaveProperty("identity");
    expect(config).toMatchObject({
      mac: {
        type: "distribution",
        forceCodeSigning: true,
        hardenedRuntime: true,
        notarize: true,
        entitlements: expect.stringMatching(/entitlements\.mac\.plist$/u),
        entitlementsInherit: expect.stringMatching(/entitlements\.mac\.plist$/u),
      },
      dmg: { filesystem: "APFS", sign: true },
      artifactBuildCompleted: fileURLToPath(new URL("./notarize-dmg.mjs", import.meta.url)),
    });
  });

  const sdk = "node_modules/@microsoft/copilot-sdk-darwin-arm64";
  const unpacked = "Contents/Resources/app.asar.unpacked";
  const prebuilds = `${sdk}/prebuilds/darwin-arm64`;
  const oneAuth = "libMicrosoftAuthClientCore.dylib";
  const native = ["copilot-runtime", "copilot-launcher", "runtime.node", oneAuth];
  const outside = [
    `${sdk}/prebuilds/darwin-arm64-other/copilot-runtime`,
    `${sdk}/plugins/computer-use/computer-use-mcp`,
    `${sdk}/plugins/computer-use/Copilot Computer Use.app/Contents/MacOS/Copilot Computer Use`,
    `${sdk}/ripgrep/bin/darwin-arm64/rg`,
    `${sdk}/tgrep/bin/darwin-arm64/tgrep`,
    "node_modules/@microsoft/mxc-sdk/bin/arm64/mxc-exec-mac",
    "node_modules/@microsoft/mxc-sdk/bin/arm64/libmxc_ffi.dylib",
  ];

  it("excludes only the unpacked Copilot arm64 prebuild directory from release signing", () => {
    const config = electronBuilderConfig({ build: {} }, false, "/mac", true);
    const ignored =
      "mac" in config && "signIgnore" in config.mac
        ? config.mac.signIgnore.map((pattern) => new RegExp(pattern))
        : [];
    const matches = (path: string) => ignored.some((regex) => regex.test(path));
    const app = "/SPI Code.app";
    for (const file of [...native, "future/worker.node"]) {
      expect(matches(`${app}/${unpacked}/${prebuilds}/${file}`), file).toBe(true);
      expect(matches(`${app}/Contents/Frameworks/${prebuilds}/${file}`), file).toBe(false);
    }
    for (const file of outside) {
      expect(matches(`${app}/${unpacked}/${file}`), file).toBe(false);
    }
  });

  describe.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
    "packaged Copilot signatures",
    () => {
      async function copilotLayout() {
        const directory = await mkdtemp(join(tmpdir(), "spi-copilot-signing-"));
        fixtures.push(directory);
        const source = fileURLToPath(new URL(`../${prebuilds}/`, import.meta.url));
        const layout = join(directory, "SPI Code.app", unpacked, prebuilds);
        await cp(source, layout, { recursive: true });
        const home = join(directory, "home");
        await mkdir(home);
        const env = { PATH: "/usr/bin:/bin", HOME: home, COPILOT_HOME: home };
        const runtime = join(layout, "copilot-runtime");
        const run = () =>
          spawnSync(runtime, ["--headless", "--no-auto-update", "--stdio", "--no-auto-login"], {
            env,
            input: "",
            encoding: "utf8",
            timeout: 15_000,
          });
        const sign = (file: string, entitlements: string[] = []) =>
          execFileSync(
            "/usr/bin/codesign",
            ["--force", "--sign", "-", "--options", "runtime", ...entitlements, join(layout, file)],
            { env, stdio: "pipe" },
          );
        return { source, layout, env, run, sign };
      }

      it("starts with the original, OneAuth-only and all-ad-hoc signatures", async () => {
        const { layout, env, run, sign } = await copilotLayout();
        for (const file of native) {
          const path = join(layout, file);
          execFileSync("/usr/bin/codesign", ["--verify", "--strict", path], { env, stdio: "pipe" });
          const result = spawnSync("/usr/bin/codesign", ["--display", "--verbose=4", path], {
            env,
            encoding: "utf8",
          });
          expect(result.stderr).toMatch(/^TeamIdentifier=VEKTX9H2N7$/mu);
        }
        expect(run(), "original vendor signature").toMatchObject({ status: 0, stderr: "" });
        sign(oneAuth);
        expect(run(), "only OneAuth re-signed").toMatchObject({ status: 0, stderr: "" });
        sign("runtime.node");
        sign("copilot-launcher");
        const ciEntitlements = fileURLToPath(
          import.meta.resolve("app-builder-lib/templates/entitlements.mac.plist"),
        );
        sign("copilot-runtime", ["--entitlements", ciEntitlements]);
        expect(run(), "ad-hoc signing with CI entitlements").toMatchObject({
          status: 0,
          stderr: "",
        });
      }, 60_000);

      it.for(["GitHub-signed", "ad-hoc"] as const)(
        "rejects re-signed runtime.node with %s OneAuth",
        { timeout: 60_000 },
        async (oneAuthSignature, { skip }) => {
          const { source, layout, run, sign } = await copilotLayout();
          const addon = join(layout, "runtime.node");
          await cp(join(source, oneAuth), addon);
          const canaryLoaded = /runtime\.node is missing export .*: dlsym failed/u;
          const libraryRejected = { status: 1, stderr: /runtime\.node: dlopen failed/u };
          expect(
            run(),
            "GitHub-signed canary loads and is missing the runtime export",
          ).toMatchObject({ status: 1, stderr: canaryLoaded });
          sign("runtime.node");
          const canary = run();
          if (canary.status === 1 && canaryLoaded.test(canary.stderr)) {
            const reason =
              "The Copilot launcher loaded the ad-hoc canary without library validation";
            console.info(`Skipped. ${reason}`);
            skip(reason);
          }
          expect(canary, "ad-hoc canary is rejected by the loader").toMatchObject(libraryRejected);

          await cp(join(source, "runtime.node"), addon);
          sign("runtime.node");
          if (oneAuthSignature === "ad-hoc") sign(oneAuth);
          expect(run()).toMatchObject(libraryRejected);
        },
      );
    },
  );

  it.each([false, true])(
    "removes the temporary notarization key after failure=%s",
    async (fails) => {
      const fixtureKey = "fixture-p8";
      const buildError = new Error("fixture build failure");
      let keyPath: string | undefined;
      const build = withMacSigningKey({ APPLE_API_KEY: fixtureKey }, async (env) => {
        keyPath = env.APPLE_API_KEY;
        expect(keyPath).toBeDefined();
        if (!keyPath) throw new Error("Missing key path");
        expect(await readFile(keyPath, "utf8")).toBe(fixtureKey);
        if (process.platform !== "win32") {
          expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
          expect((await stat(join(keyPath, ".."))).mode & 0o777).toBe(0o700);
        }
        if (fails) throw buildError;
      });
      if (fails) await expect(build).rejects.toBe(buildError);
      else await build;
      expect(keyPath).toBeDefined();
      if (keyPath) await expect(stat(keyPath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  async function updateFixture(platform: "darwin" | "win32") {
    const artifacts = await mkdtemp(join(tmpdir(), `spi-package-update-${platform}-`));
    fixtures.push(artifacts);
    const extension = platform === "darwin" ? ".zip" : ".exe";
    const artifact = `SPI-Code-0.1.0-${platform === "darwin" ? "arm64" : "x64"}${extension}`;
    const contents = Buffer.from(`artifact-${platform}`);
    const sha512 = createHash("sha512").update(contents).digest("base64");
    await writeFile(join(artifacts, artifact), contents);
    const metadata = `version: 0.1.0
files:
  - url: ${artifact}
    sha512: ${sha512}
    size: ${contents.length}
path: ${artifact}
sha512: ${sha512}
releaseDate: '2026-12-04T00:00:00.000Z'
`;
    const metadataPath = join(artifacts, platform === "darwin" ? "latest-mac.yml" : "latest.yml");
    await writeFile(metadataPath, metadata);
    return { artifacts, artifact, contents, metadata, metadataPath };
  }

  it.each(["darwin", "win32"] as const)("validates %s update metadata", async (platform) => {
    const { artifacts, artifact } = await updateFixture(platform);
    await expect(assertUpdateMetadata(artifacts, platform, "0.1.0")).resolves.toMatchObject({
      version: "0.1.0",
      path: artifact,
    });
  });

  it.each(["darwin", "win32"] as const)("refuses missing %s update metadata", async (platform) => {
    const { artifacts, metadataPath } = await updateFixture(platform);
    await rm(metadataPath);
    await expect(assertUpdateMetadata(artifacts, platform, "0.1.0")).rejects.toThrow(
      "Missing update metadata",
    );
  });

  it.each(["darwin", "win32"] as const)("refuses empty %s update metadata", async (platform) => {
    const { artifacts, metadataPath } = await updateFixture(platform);
    await writeFile(metadataPath, " \n");
    await expect(assertUpdateMetadata(artifacts, platform, "0.1.0")).rejects.toThrow("is empty");
  });

  it.each([
    ["wrong version", (metadata: string) => metadata.replace("version: 0.1.0", "version: 0.2.0")],
    [
      "missing required artifact",
      (metadata: string) =>
        metadata
          .replace("url: SPI-Code-0.1.0-arm64.zip", "url: SPI-Code-0.1.0-arm64.dmg")
          .replace("path: SPI-Code-0.1.0-arm64.zip", "path: SPI-Code-0.1.0-arm64.dmg"),
    ],
    [
      "missing artifact path",
      (metadata: string) =>
        metadata.replace("  - url: SPI-Code-0.1.0-arm64.zip", "  - url: absent.zip"),
    ],
    ["wrong sha512", (metadata: string) => metadata.replace(/sha512: .+/u, "sha512: wrong")],
    ["wrong size", (metadata: string) => metadata.replace(/size: \d+/u, "size: 999")],
  ])("refuses update metadata with %s", async (_case, change) => {
    const fixture = await updateFixture("darwin");
    await writeFile(fixture.metadataPath, change(fixture.metadata));
    if (_case === "missing required artifact") {
      const alternative = join(fixture.artifacts, "SPI-Code-0.1.0-arm64.dmg");
      await writeFile(alternative, fixture.contents);
    }
    await expect(assertUpdateMetadata(fixture.artifacts, "darwin", "0.1.0")).rejects.toThrow();
  });

  it("refuses a Windows metadata file that leaves out the installer", async () => {
    const fixture = await updateFixture("win32");
    const metadata = fixture.metadata
      .replace("SPI-Code-0.1.0-x64.exe", "SPI-Code-0.1.0-x64.zip")
      .replace(/path: SPI-Code-0\.1\.0-x64\.exe/u, "path: SPI-Code-0.1.0-x64.zip");
    await writeFile(join(fixture.artifacts, "SPI-Code-0.1.0-x64.zip"), fixture.contents);
    await writeFile(fixture.metadataPath, metadata);
    await expect(assertUpdateMetadata(fixture.artifacts, "win32", "0.1.0")).rejects.toThrow(
      "does not list the .exe artifact",
    );
  });

  it("reads the GitHub update provider from packaged resources", async () => {
    const resources = await mkdtemp(join(tmpdir(), "spi-package-updater-"));
    fixtures.push(resources);
    await writeFile(
      join(resources, "app-update.yml"),
      "provider: github\nowner: danielscholl-osdu\nrepo: spi-code\n",
    );
    await expect(assertPackagedUpdateConfig(resources)).resolves.toBeUndefined();
  });

  it("keeps the package job unversioned unless an optional input is supplied", () => {
    const workflow = readFileSync(
      join(fileURLToPath(new URL("..", import.meta.url)), ".github/workflows/packaged-smoke.yml"),
      "utf8",
    );
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toMatch(/inputs:\s*\n\s+version:\s*\n[\s\S]+?required: false/u);
    expect(workflow).toMatch(/^ +if: env\.SPI_SMOKE_SOURCE == '' && !inputs\.version$/mu);
    expect(workflow).toMatch(/^ +if: env\.SPI_SMOKE_SOURCE == '' && inputs\.version$/mu);
    expect(workflow).toMatch(/SPI_CODE_VERSION: \$\{\{ inputs\.version \}\}/u);
    expect(workflow).toContain("*.yml");
  });
});

it.skipIf(process.platform !== "win32").each(["'", "‘", "’", "‚", "‛"])(
  "round-trips PowerShell quote %s in the probe's path literal",
  (quote) => {
    const value = `managed app ${quote}quote${quote}\\probe.cs`;
    const command = `[Console]::Write([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes(${psLiteral(value)})))`;
    const systemRoot = process.env.SystemRoot ?? String.raw`C:\Windows`;
    const result = spawnSync(
      win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    expect(Buffer.from(result.stdout, "base64").toString("utf16le")).toBe(value);
  },
);

describe("staging cleanup", () => {
  const locked = (code: string) => Object.assign(new Error(`${code}: locked`), { code });
  const noWait = async () => {};

  it("waits out a briefly locked folder and removes every path", async () => {
    const calls: string[] = [];
    const waits: number[] = [];
    let held = 2;
    await removeStaging(["stage", "zip-smoke"], false, {
      remove: async (path) => {
        calls.push(path);
        if (path === "zip-smoke" && held-- > 0) throw locked("EPERM");
      },
      wait: async (ms) => {
        waits.push(ms);
      },
    });
    expect(calls).toEqual(["stage", "zip-smoke", "zip-smoke", "zip-smoke"]);
    expect(waits).toEqual([200, 400]);
  });

  it("throws a cleanup error after a run that passed", async () => {
    const remove = vi.fn(async () => {
      throw locked("EBUSY");
    });
    await expect(
      removeStaging(["stage"], false, { remove, wait: noWait, attempts: 3 }),
    ).rejects.toThrow("EBUSY: locked");
    expect(remove).toHaveBeenCalledTimes(3);
  });

  it("does not retry an error a lock does not explain", async () => {
    const remove = vi.fn(async () => {
      throw locked("EACCES");
    });
    await expect(removeStaging(["stage"], false, { remove, wait: noWait })).rejects.toThrow(
      "EACCES",
    );
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("never replaces a failed run's error with a cleanup error", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const remove = vi.fn(async (_path: string) => {
      throw locked("EPERM");
    });
    const packaging = async () => {
      let failed = false;
      try {
        throw new Error("smoke failed");
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        await removeStaging(["stage", "zip-smoke"], failed, { remove, wait: noWait, attempts: 2 });
      }
    };
    try {
      await expect(packaging()).rejects.toThrow("smoke failed");
      expect(remove.mock.calls.map(([path]) => path)).toEqual([
        "stage",
        "stage",
        "zip-smoke",
        "zip-smoke",
      ]);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("removes a real staging folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "spi-package-clean-"));
    await mkdir(join(root, "nested"), { recursive: true });
    await writeFile(join(root, "nested", "file.txt"), "x");
    await removeStaging([root], false);
    await expect(readdir(root)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("DMG detach", () => {
  it("accepts a successful eject", async () => {
    const run = vi.fn(() => ({ status: 0, stdout: "", stderr: "" }));
    const wait = vi.fn(async () => {});

    await expect(
      detachDevice("/dev/disk9", { run, wait, backoffMs: [2, 4] }),
    ).resolves.toBeUndefined();
    expect(run.mock.calls).toEqual([
      ["/bin/sync", []],
      ["/usr/sbin/diskutil", ["eject", "/dev/disk9"]],
    ]);
    expect(wait).not.toHaveBeenCalled();
  });

  it("forces a detach after eject is refused", async () => {
    const run = vi
      .fn()
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "" })
      .mockReturnValueOnce({ status: 1, stdout: "", stderr: "Resource busy" })
      .mockReturnValueOnce({ status: 1, stdout: "", stderr: "Resource busy" })
      .mockReturnValueOnce({ status: 0, stdout: "forced", stderr: "" });
    const wait = vi.fn(async () => {});

    await expect(
      detachDevice("/dev/disk9", { run, wait, backoffMs: [2] }),
    ).resolves.toBeUndefined();
    expect(run.mock.calls).toEqual([
      ["/bin/sync", []],
      ["/usr/sbin/diskutil", ["eject", "/dev/disk9"]],
      ["/usr/sbin/diskutil", ["eject", "/dev/disk9"]],
      ["/usr/bin/hdiutil", ["detach", "-force", "/dev/disk9"]],
    ]);
    expect(wait).toHaveBeenCalledWith(2);
  });

  it("raises when force detach fails", async () => {
    const run = vi
      .fn()
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "" })
      .mockReturnValue({ status: 1, stdout: "", stderr: "Resource busy" });

    await expect(
      detachDevice("/dev/disk9", { run, wait: async () => {}, backoffMs: [] }),
    ).rejects.toThrow("Unable to detach /dev/disk9");
  });
});

describe("production staging", () => {
  const fixtures: string[] = [];
  afterEach(async () => {
    await Promise.all(fixtures.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "spi-package-lock-"));
    fixtures.push(root);
    const directories = [".", "apps/example", "modules/plugin"];
    for (const directory of [...directories, "modules/ignored"]) {
      await mkdir(join(root, directory), { recursive: true });
      await writeFile(
        join(root, directory, "package.json"),
        JSON.stringify({ name: directory.replaceAll("/", "-"), version: "1.0.0" }),
      );
    }
    const workspace =
      "packages:\n  - apps/*\n  - modules/*\n  - '!modules/ignored'\nnodeLinker: hoisted\n";
    await writeFile(join(root, "pnpm-workspace.yaml"), workspace);
    const lockfile = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:
${directories.map((directory) => `\n  ${directory}: {}\n`).join("")}`;
    await writeFile(join(root, "pnpm-lock.yaml"), lockfile);
    const stage = join(root, "stage");
    await stageWorkspace(root, stage);
    return { stage, lockfile, workspace };
  }

  it.each(["darwin", "win32"] as const)("stages the checked-in %s icon", async (platform) => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const stage = await mkdtemp(join(tmpdir(), "spi-package-icon-"));
    fixtures.push(stage);
    const name = platform === "darwin" ? "spi-code.icns" : "spi-code.ico";

    await stageIconAssets(root, stage, platform);

    expect(await readFile(join(stage, "build", name))).toEqual(
      await readFile(join(root, "assets", "icons", name)),
    );
  });

  it("pins the optical masters and production frame set", async () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const expected = [
      [
        "spi-code-icon-c-128.svg",
        "ad2a63d30491024f05846ffbdb64fb4ba267064bdd0c6e353920fdaff1a147e6",
      ],
      [
        "spi-code-icon-c-32.svg",
        "cda73339d8750f0ce2529175f9ed86e948401e8958bd39a1ee57925ad6592dff",
      ],
      [
        "spi-code-icon-c-16.svg",
        "7d0856243c91bdcd61305e45b7c994dbb43e23c23685246b8d0c5c9d677ea804",
      ],
    ] as const;
    for (const [name, hash] of expected) {
      const data = await readFile(join(root, "assets", "icons", name));
      expect(createHash("sha256").update(data).digest("hex")).toBe(hash);
    }
    expect(icnsFrameSizes(await readFile(join(root, "assets", "icons", "spi-code.icns")))).toEqual([
      16, 32, 64, 128, 256, 512, 1024,
    ]);
    expect(icoFrameSizes(await readFile(join(root, "assets", "icons", "spi-code.ico")))).toEqual([
      16, 32, 256,
    ]);
    const manifest = JSON.parse(
      await readFile(join(root, "apps", "desktop", "package.json"), "utf8"),
    );
    expect(manifest.build.mac.icon).toBe("build/spi-code.icns");
    expect(manifest.build.win.icon).toBe("build/spi-code.ico");
    expect(manifest.build.nsis).toEqual({
      installerIcon: "build/spi-code.ico",
      uninstallerIcon: "build/spi-code.ico",
    });
  });

  it("verifies reversed NSIS icon IDs in group order and rejects wrong resources", async () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const expected = await readFile(join(root, "assets", "icons", "spi-code.ico"));
    const file = Data.IconFile.from(expected);
    const entries: Parameters<typeof Resource.IconGroupEntry.replaceIconsForResource>[0] = [];
    Resource.IconGroupEntry.replaceIconsForResource(
      entries,
      103,
      1033,
      file.icons.map(({ data }) => data),
    );
    const [group] = Resource.IconGroupEntry.fromEntries(entries);
    expect(group).toBeDefined();
    if (!group) throw new Error("Missing synthesized icon group");
    for (const icon of group.icons) icon.iconID = group.icons.length - icon.iconID + 1;
    const images = entries
      .filter((entry) => entry.type === 3)
      .map((entry) => ({ ...entry, id: group.icons.length - Number(entry.id) + 1 }))
      .sort((left, right) => Number(left.id) - Number(right.id));
    const reversed = [group.generateEntry(), ...images];

    await expect(
      assertWindowsIconResources(reversed, expected, 103, "test.exe"),
    ).resolves.toBeUndefined();

    const changed = reversed.map((entry) => ({ ...entry }));
    const changedImage = changed.find((entry) => entry.type === 3);
    expect(changedImage).toBeDefined();
    if (!changedImage) throw new Error("Missing synthesized icon image");
    const changedBytes = new Uint8Array(changedImage.bin.slice(0));
    changedBytes[changedBytes.length - 1] =
      (changedBytes[changedBytes.length - 1] ?? 0) === 0 ? 1 : 0;
    changedImage.bin = changedBytes.buffer;
    await expect(assertWindowsIconResources(changed, expected, 103, "test.exe")).rejects.toThrow(
      "differ from test.exe's expected ICO",
    );

    await expect(
      assertWindowsIconResources(
        reversed.filter((entry) => entry.type !== 3),
        expected,
        103,
        "test.exe",
      ),
    ).rejects.toThrow("differ from test.exe's expected ICO");
    await expect(assertWindowsIconResources(reversed, expected, 1, "SPI Code.exe")).rejects.toThrow(
      "differ from SPI Code.exe's expected ICO",
    );
  });

  it.runIf(process.platform === "darwin")(
    "rejects a bundled ICNS that differs from the checked-in asset",
    async () => {
      const root = fileURLToPath(new URL("..", import.meta.url));
      const bundle = await mkdtemp(join(tmpdir(), "spi-package-bundle-"));
      fixtures.push(bundle);
      const contents = join(bundle, "Contents");
      const resources = join(contents, "Resources");
      await mkdir(resources, { recursive: true });
      await writeFile(
        join(contents, "Info.plist"),
        '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIconFile</key><string>icon.icns</string></dict></plist>',
      );
      const source = await readFile(join(root, "assets", "icons", "spi-code.icns"));
      await writeFile(join(resources, "icon.icns"), source);

      await expect(assertPackagedIcons(root, "darwin", contents)).resolves.toMatchObject({
        sizes: [16, 32, 64, 128, 256, 512, 1024],
      });

      await writeFile(join(resources, "icon.icns"), Buffer.from(source).subarray(1));
      await expect(assertPackagedIcons(root, "darwin", contents)).rejects.toThrow(
        "does not contain the checked-in ICNS",
      );
    },
  );

  it("stages no compiled tests, fixture builders or smoke launcher while retaining in-bundle smoke modules", async () => {
    const root = await mkdtemp(join(tmpdir(), "spi-package-runtime-"));
    fixtures.push(root);
    const stage = join(root, "stage");
    const keep = [
      "apps/desktop/src/preload.cjs",
      "apps/window/build/index.html",
      "scripts/packaged-host.mjs",
      "scripts/packaged-mxc.mjs",
      ...["report", "messages", "listeners", "snapshot", "supervision"].map(
        (name) => `apps/desktop/dist/smoke-${name}.js`,
      ),
    ];
    const omit: string[] = [];
    for (const directory of [
      "apps/desktop/dist",
      ...["contracts", "core", "tools", "threads", "host"].map((name) => `packages/${name}/dist`),
    ]) {
      for (const extension of ["js", "js.map", "d.ts", "d.ts.map"]) {
        keep.push(`${directory}/index.${extension}`);
        omit.push(
          `${directory}/index.test.${extension}`,
          `${directory}/nested/smoke.test.${extension}`,
          `${directory}/smoke-launch.${extension}`,
          `${directory}/nested/smoke-launch.${extension}`,
        );
      }
    }
    for (const name of ["snapshot-fixture", "detail-feed"])
      for (const extension of ["js", "js.map", "d.ts", "d.ts.map"])
        omit.push(`packages/host/dist/watch/${name}.${extension}`);
    for (const path of [...keep, ...omit]) {
      const parts = path.split("/");
      await mkdir(join(root, ...parts.slice(0, -1)), { recursive: true });
      await writeFile(join(root, path), path);
    }

    await stageRuntimeFiles(root, stage);

    const staged = await readdir(stage, { recursive: true });
    expect(
      staged.filter((path) =>
        /\.test\.|smoke-launch\.|snapshot-fixture\.|detail-feed\./.test(path),
      ),
    ).toEqual([]);
    for (const path of keep) expect(await readFile(join(stage, path), "utf8")).toBe(path);
  });

  it("installs copied pnpm files without rewriting them", async () => {
    const { stage, lockfile, workspace } = await fixture();
    for (const directory of ["apps/example", "modules/plugin"]) {
      expect(
        JSON.parse(await readFile(join(stage, directory, "package.json"), "utf8")),
      ).toHaveProperty("version", "1.0.0");
    }
    await expect(readFile(join(stage, "modules/ignored/package.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    installProductionDependencies(stage, { ...process.env, CI: "false" });
    expect(await readFile(join(stage, "pnpm-lock.yaml"), "utf8")).toBe(lockfile);
    expect(await readFile(join(stage, "pnpm-workspace.yaml"), "utf8")).toBe(workspace);
  });

  it("removes runtime workspace links and metadata while retaining the root links", async () => {
    const stage = await mkdtemp(join(tmpdir(), "spi-package-workspace-links-"));
    fixtures.push(stage);
    const rootScope = join(stage, "node_modules/@spi-code");
    await mkdir(rootScope, { recursive: true });
    await writeFile(join(rootScope, "root"), "root");
    await writeFile(join(stage, "pnpm-workspace.yaml"), "packages: []\n");
    for (const name of ["contracts", "core", "tools", "threads", "host"]) {
      const nested = join(stage, "packages", name, "node_modules/@spi-code/core");
      await mkdir(nested, { recursive: true });
      await writeFile(join(nested, "package.json"), "{}");
    }

    await pruneWorkspaceForPackage(stage);

    expect(await readFile(join(rootScope, "root"), "utf8")).toBe("root");
    await expect(readFile(join(stage, "pnpm-workspace.yaml"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    for (const name of ["contracts", "core", "tools", "threads", "host"]) {
      await expect(
        readFile(join(stage, "packages", name, "node_modules/@spi-code/core/package.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("rejects nested @spi-code packages in an asar listing", () => {
    const roots = ["contracts", "core", "tools", "threads", "host"].map(
      (name) => `/node_modules/@spi-code/${name}`,
    );
    expect(() => assertWorkspaceAsarEntries(roots)).not.toThrow();
    expect(() =>
      assertWorkspaceAsarEntries([
        ...roots,
        "/node_modules/@spi-code/host/node_modules/@spi-code/contracts/package.json",
      ]),
    ).toThrow("Packaged asar contains nested @spi-code packages");
  });

  it.each([
    ["darwin", "arm64", ["libmxc_ffi.dylib", "mxc-exec-mac"]],
    [
      "win32",
      "x64",
      [
        "mxc-diagnostic-console.exe",
        "mxc-wslc-gateway.tar",
        "mxc_ffi.dll",
        "wslcsdk.dll",
        "wxc-exec.exe",
        "wxc-test-proxy.exe",
        "wxc-windows-sandbox-daemon.exe",
        "wxc-windows-sandbox-guest.exe",
        "wxc-wslc-daemon.exe",
      ],
    ],
  ] as const)("stages only the MXC binaries for %s %s", async (platform, arch, expected) => {
    const stage = await mkdtemp(join(tmpdir(), "spi-package-mxc-"));
    fixtures.push(stage);
    const bin = join(stage, "node_modules/@microsoft/mxc-sdk/bin");
    const target = join(bin, arch);
    const otherArch = join(bin, arch === "x64" ? "arm64" : "x64");
    await mkdir(target, { recursive: true });
    await mkdir(otherArch);
    await writeFile(join(otherArch, "wxc-exec.exe"), "other architecture");
    for (const file of [...expected, "libmxc_ffi.so", "lxc-exec"])
      await writeFile(join(target, file), file);
    await writeFile(
      join(target, platform === "darwin" ? "mxc_ffi.dll" : "libmxc_ffi.dylib"),
      "other platform",
    );

    await stageMxcBinaries(stage, platform);

    expect(await readdir(bin)).toEqual([arch]);
    expect((await readdir(target)).sort()).toEqual([...expected].sort());
    if (platform === "win32")
      expect(await readFile(join(stage, "mxc-sdk", "bin", arch, "wxc-exec.exe"), "utf8")).toBe(
        "wxc-exec.exe",
      );
  });

  it("fails the staging install when its lockfile does not match a manifest", async () => {
    const { stage, lockfile } = await fixture();
    await writeFile(
      join(stage, "pnpm-lock.yaml"),
      lockfile.replace(
        "modules/plugin: {}",
        "modules/plugin:\n    dependencies:\n      zod:\n        specifier: 4.6.7\n        version: 4.6.7",
      ),
    );
    try {
      installProductionDependencies(stage, { ...process.env, CI: "false" });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      expect(error.message).toContain("ERR_PNPM_OUTDATED_LOCKFILE");
      return;
    }
    expect.fail("A mismatched staging lockfile must fail the install");
  });
});

describe("packaged smoke gate", () => {
  it("rejects a packaging entry point for the wrong OS before building", () => {
    const script = process.platform === "win32" ? "package-mac.mjs" : "package-win.mjs";
    const result = spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], {
      encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Packaging requires macOS arm64 or Windows x64 on the target OS",
    );
  });

  it("waits for a PID value instead of accepting an empty file", async () => {
    const values = ["", "4242"];
    await expect(waitFor(async () => parseProbePid(values.shift() ?? ""), 500)).resolves.toBe(4242);
  });

  it("records a thrown probe section as not run", async () => {
    const rows: { check: string; observation: string; how: string; error?: unknown }[] = [];
    await runProbeSection(rows, ["PID wait"], "owner probe failed", async () =>
      waitFor(async () => undefined, 10),
    );
    expect(rows).toEqual([
      {
        check: "PID wait",
        observation: "not run",
        how: "owner probe failed",
        error: "Timed out waiting for probe state",
      },
    ]);
  });

  it.each([
    ["http://10.0.0.1/", "10.0.0.1"],
    ["http://172.16.0.1:8765/", "172.16.0.1"],
    ["http://192.168.255.254/", "192.168.255.254"],
    ["http://listener.local:8765/", "listener.local"],
  ])("accepts the sandbox LAN target %s", (value, hostname) => {
    expect(parseProbeLanUrl(value)?.hostname).toBe(hostname);
  });

  it.each([undefined, "", "   "])("skips an empty sandbox LAN target %j", (value) => {
    expect(parseProbeLanUrl(value)).toBeUndefined();
  });

  it.each([
    "http://8.8.8.8/",
    "http://172.15.255.255/",
    "http://172.32.0.1/",
    "http://example.com/",
    "https://192.168.1.20/",
    "http://[fd00::1]/",
    "http://127.0.0.1/",
    "http://2130706433/",
    "http://192.168.001.020/",
    "http://user@192.168.1.20/",
    "not-a-url",
  ])("refuses the unsafe sandbox LAN target %s", (value) => {
    expect(() => parseProbeLanUrl(value)).toThrow("SPI_CODE_PROBE_LAN_URL");
  });

  it("classifies the LAN result before checking its unconfined control", () => {
    const target = parseProbeLanUrl("http://192.168.1.20:8765/");
    expect(probeLanVerdict(target, 17, 0)).toBe("blocked");
    expect(probeLanVerdict(target, 17, 17)).toBe("not proven");
    expect(probeLanVerdict(undefined, undefined, undefined)).toBe("skipped");
    expect(probeLanVerdict(target, 0, 0)).toBe("failed");
    expect(probeLanVerdict(target, 0, 17)).toBe("failed");
    expect(probeLanVerdict(target, 3, 0)).toBe("not proven");
    expect(probeLanVerdict(target, undefined, 0)).toBe("not proven");
  });

  it("prints a sandbox probe row when it is recorded", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const rows: { check: string; observation: string; how: string }[] = [];
    try {
      recordProbeRow(rows, { check: "fixture", observation: "passed", how: "test" });
      expect(rows).toHaveLength(1);
      expect(log).toHaveBeenCalledWith(
        'Windows sandbox probe row: {"check":"fixture","observation":"passed","how":"test"}',
      );
    } finally {
      log.mockRestore();
    }
  });

  const resources = "/artifacts/SPI Code.app/Contents/Resources";
  const confined = { ok: true, data: "spi-code-packaged-mxc\n", afterExit: "not-known" };
  const refusal = {
    ok: false,
    refused: "unsupported-platform",
    code: null,
    error: "Confined Git is not available on this platform yet.",
  };
  const windowsMxc = (root: string) => {
    const executor = win32.join(root, "mxc-sdk", "bin", "x64", "wxc-exec.exe");
    const ffi = win32.join(
      root,
      "app.asar.unpacked/node_modules/@microsoft/mxc-sdk/bin/x64/mxc_ffi.dll",
    );
    return {
      switch: "SPI_CODE_WINDOWS_CONFINEMENT",
      binaries: { executor, ffi, resolvedExecutor: executor, resolvedFfi: ffi },
      off: refusal,
      on: { ...refusal, refused: "mxc-unavailable", error: "PSEC is not enabled" },
    };
  };
  const evidence = {
    hostPid: 42,
    nodeVersion: "24.0.0",
    mxc: { confined },
    runtimePath: `${resources}/app.asar.unpacked/node_modules/@microsoft/copilot-sdk-darwin-arm64/prebuilds/darwin-arm64/copilot-runtime`,
    transport: "stdio",
    handshakeMs: 104.5,
    ping: { message: "pong: spi-code-packaged-smoke", timestamp: "2026-11-05T00:00:00Z" },
    status: { protocolVersion: 1, version: "1.0.103" },
    listenerCheck: {
      mainPid: 41,
      hostPid: 42,
      runtimePids: [43],
      rendererPids: [44, 45],
      scannedPids: [41, 42, 43, 44, 45, 46],
      scanDurationMs: 412.5,
      processQueryAttempts: 1,
      listeners: [],
    },
  };
  const withListenerCheck = (listenerCheck: Record<string, unknown>) => ({
    ...evidence,
    listenerCheck: { ...evidence.listenerCheck, ...listenerCheck },
  });
  it("requires MXC's PSEC refusal in Windows CI and accepts verified output on a supported host", () => {
    const resources = "C:\\artifacts\\SPI Code\\resources";
    const mxc = windowsMxc(resources);
    const available = {
      ...mxc,
      on: { ok: true, data: "spi-code-packaged-mxc\r\n", afterExit: "not-known" },
    };
    expect(() => assertMxcEvidence(mxc, resources, "win32", "x64", true)).not.toThrow();
    expect(() => assertMxcEvidence(available, resources, "win32", "x64", true)).toThrow();
    expect(() => assertMxcEvidence(available, resources, "win32", "x64", false)).not.toThrow();
    for (const on of [
      { ...available.on, data: "C:\\Windows\\System32\\where.exe\r\n" },
      { ...available.on, data: "spi-code-packaged-mxc\r\nextra\r\n" },
      {
        ok: false,
        error: "INFO: Could not find files for the given pattern(s).",
        code: 1,
        afterExit: "not-known",
      },
      { ...mxc.on, error: "MXC failed for another reason" },
      { ...mxc.on, refused: "confinement-not-proven", afterExit: "not-known" },
      { ...mxc.on, refused: undefined, uncertain: "outcome-not-known", afterExit: "not-known" },
    ]) {
      expect(() => assertMxcEvidence({ ...mxc, on }, resources, "win32", "x64", false)).toThrow();
    }
    const wrongReason = { ...mxc.on, error: "MXC failed for another reason" };
    expect(() =>
      assertMxcEvidence({ ...mxc, on: wrongReason }, resources, "win32", "x64", true),
    ).toThrow(/Missing MXC PSEC reason: "MXC failed for another reason"/u);
  });
  it.each(["darwin", "win32"] as const)(
    "pins the packaged scan bound to listenerScanBudget on %s",
    (platform) => {
      const arch = platform === "win32" ? "x64" : "arm64";
      const root = platform === "win32" ? "C:\\artifacts\\resources" : resources;
      const target = `${platform}-${arch}`;
      const path = platform === "win32" ? win32.join : posix.join;
      const runtimePath = path(
        root,
        `app.asar.unpacked/node_modules/@microsoft/copilot-sdk-${target}/prebuilds/${target}/copilot-runtime${platform === "win32" ? ".exe" : ""}`,
      );
      const check = (scanDurationMs: number) =>
        assertRuntimeEvidence(
          { mainPid: 41, hostPid: 42 },
          {
            ...evidence,
            mxc: platform === "win32" ? windowsMxc(root) : { confined },
            runtimePath,
            listenerCheck: { ...evidence.listenerCheck, scanDurationMs },
          },
          root,
          platform,
          arch,
        );
      expect(() => check(listenerScanBudget(platform) - 1)).not.toThrow();
      expect(() => check(listenerScanBudget(platform))).toThrow("Listener scan duration");
    },
  );
  it("accepts a protocol response from the shipped binary in the observed host", () => {
    expect(() =>
      assertRuntimeEvidence({ mainPid: 41, hostPid: 42 }, evidence, resources, "darwin", "arm64"),
    ).not.toThrow();
  });
  it("accepts only the Windows x64 unpacked executable for Windows evidence", () => {
    const windowsResources = "C:\\artifacts\\SPI Code\\resources";
    const runtimePath = win32.join(
      windowsResources,
      "app.asar.unpacked/node_modules/@microsoft/copilot-sdk-win32-x64/prebuilds/win32-x64/copilot-runtime.exe",
    );
    const check = (path: string, overrides: Record<string, unknown> = {}) =>
      assertRuntimeEvidence(
        { mainPid: 41, hostPid: 42 },
        { ...evidence, mxc: windowsMxc(windowsResources), runtimePath: path, ...overrides },
        windowsResources,
        "win32",
        "x64",
      );
    expect(() => check(runtimePath)).not.toThrow();
    expect(() =>
      check(runtimePath, {
        listenerCheck: {
          ...evidence.listenerCheck,
          scanDurationMs: 12000,
          processQueryAttempts: 2,
        },
      }),
    ).not.toThrow();
    for (const invalid of [
      { scanDurationMs: 30000 },
      { processQueryAttempts: 0 },
      { processQueryAttempts: 4 },
    ])
      expect(() =>
        check(runtimePath, { listenerCheck: { ...evidence.listenerCheck, ...invalid } }),
      ).toThrow();
    for (const path of [
      runtimePath.replace("app.asar.unpacked", "app.asar"),
      runtimePath.replaceAll("win32-x64", "darwin-arm64"),
      runtimePath.replace(".exe", ""),
      runtimePath.replace("C:\\artifacts", "C:\\external"),
    ])
      expect(() => check(path)).toThrow();
    const mxc = windowsMxc(windowsResources);
    for (const invalid of [
      undefined,
      { confined },
      { ...mxc, off: { ...refusal, error: "" } },
      { ...mxc, on: { ...mxc.on, error: "No result" } },
      { ...mxc, on: { ok: false, uncertain: "outcome-not-known", error: "No result", code: null } },
      { ...mxc, binaries: { ...mxc.binaries, resolvedFfi: "C:\\external\\mxc_ffi.dll" } },
      { ...mxc, binaries: { ...mxc.binaries, resolvedExecutor: null } },
    ])
      expect(() => check(runtimePath, { mxc: invalid })).toThrow();
  });
  it.each([
    undefined,
    refusal,
    { ...confined, data: "" },
    { ok: true, data: confined.data },
    { ok: false, uncertain: "outcome-not-known", code: null, afterExit: "not-known" },
  ])("requires a proven confined command with its stdout on macOS: %o", (confinement) => {
    expect(() =>
      assertRuntimeEvidence(
        { mainPid: 41, hostPid: 42 },
        { ...evidence, mxc: { confined: confinement } },
        resources,
        "darwin",
        "arm64",
      ),
    ).toThrow();
  });
  it.each([
    { ...evidence, hostPid: 43 },
    { ...evidence, nodeVersion: undefined },
    { ...evidence, runtimePath: evidence.runtimePath.replace("app.asar.unpacked", "app.asar") },
    { ...evidence, runtimePath: "/usr/local/bin/copilot-runtime" },
    { ...evidence, transport: "tcp" },
    { ...evidence, ping: undefined },
    { ...evidence, status: { protocolVersion: 0, version: "1.0.103" } },
    { ...evidence, ping: { message: "pong: spi-code-packaged-smoke", timestamp: "invalid" } },
    { ...evidence, status: { protocolVersion: 1 } },
    { ...evidence, listenerCheck: undefined },
    { ...evidence, listenerCheck: { ...evidence.listenerCheck, mainPid: 40 } },
    { ...evidence, listenerCheck: { ...evidence.listenerCheck, runtimePids: [] } },
    { ...evidence, listenerCheck: { ...evidence.listenerCheck, rendererPids: [] } },
    { ...evidence, listenerCheck: { ...evidence.listenerCheck, runtimePids: [42] } },
    {
      ...evidence,
      listenerCheck: { ...evidence.listenerCheck, listeners: ["TCP *:9222 (LISTEN)"] },
    },
  ])("rejects missing or mismatched runtime proof %#", (invalid) => {
    expect(() =>
      assertRuntimeEvidence({ mainPid: 41, hostPid: 42 }, invalid, resources, "darwin", "arm64"),
    ).toThrow();
  });
  it.each([
    { scannedPids: undefined },
    { scannedPids: [42, 43, 44, 45] },
    { scannedPids: [41, 43, 44, 45] },
    { scannedPids: [41, 42, 44, 45] },
    { scannedPids: [41, 42, 43, 44] },
    { scannedPids: [41, 42, 43, 44, 45, "46"] },
    { scanDurationMs: undefined },
    { scanDurationMs: "412" },
    { scanDurationMs: Number.NaN },
    { scanDurationMs: Number.POSITIVE_INFINITY },
    { scanDurationMs: -1 },
    { scanDurationMs: 8000 },
    { processQueryAttempts: undefined },
    { processQueryAttempts: 0 },
    { processQueryAttempts: 2 },
    { processQueryAttempts: "1" },
    { processQueryAttempts: 1.5 },
  ])("rejects missing scan coverage or timing: %o", (listenerCheck) => {
    const invalid = withListenerCheck(listenerCheck);
    expect(() =>
      assertRuntimeEvidence({ mainPid: 41, hostPid: 42 }, invalid, resources, "darwin", "arm64"),
    ).toThrow();
  });
  const signing = {
    CSC_LINK: "fixture-certificate",
    CSC_KEY_PASSWORD: "fixture-password",
    APPLE_API_KEY: "fixture-key",
    APPLE_API_KEY_ID: "fixture-id",
    APPLE_API_ISSUER: "fixture-issuer",
  };
  const overrides = {
    APPLE_ID: "fixture-apple-id",
    APPLE_APP_SPECIFIC_PASSWORD: "fixture-apple-password",
    APPLE_TEAM_ID: "fixture-team",
    APPLE_KEYCHAIN_PROFILE: "fixture-profile",
    CSC_NAME: "fixture-identity",
    CSC_KEYCHAIN: "fixture-keychain",
    CSC_INSTALLER_LINK: "fixture-installer-certificate",
    WIN_CSC_LINK: "fixture-windows-certificate",
    WIN_CSC_KEY_PASSWORD: "fixture-windows-password",
    CSC_IDENTITY_AUTO_DISCOVERY: "true",
  };

  it("removes Node boot and signing overrides without enabling environment stub mode", () => {
    expect(
      packagingEnvironment({
        ...signing,
        ...overrides,
        PATH: "/bin",
        ELECTRON_RUN_AS_NODE: "1",
        SPI_CODE_MAC_RELEASE: "1",
        SPI_CODE_STUB_MODEL: "1",
        CUSTOM_DMGBUILD_PATH: "/tmp/custom-dmgbuild",
        SPI_CODE_DMGBUILD_DETACH_LOG: "/tmp/custom-dmgbuild.log",
      }),
    ).toEqual({ PATH: "/bin", CSC_IDENTITY_AUTO_DISCOVERY: "false" });
  });

  it.each(["SPI_CODE_MAC_RELEASE", "SPI_CODE_WIN_RELEASE"])(
    "drops a smoke job's shortcuts when %s asks for a release",
    (release) => {
      const shortcuts = { ELECTRON_BUILDER_COMPRESSION_LEVEL: "1", SPI_UNCHECKED_BUILD: "1" };
      expect(packagingEnvironment({ ...shortcuts, [release]: "0" })).toMatchObject(shortcuts);
      expect(packagingEnvironment({ ...shortcuts, [release]: "1" })).toEqual({
        CSC_IDENTITY_AUTO_DISCOVERY: "false",
      });
    },
  );

  it("allows only the five signing values in macOS release mode", () => {
    expect(
      packagingEnvironment(
        {
          ...signing,
          ...overrides,
          DEBUG: "electron-builder",
          NODE_DEBUG: "child_process",
          NODE_DEBUG_NATIVE: "*",
          NODE_OPTIONS: "--report-uncaught-exception",
          csc_link: "fixture-lowercase",
        },
        true,
      ),
    ).toEqual({
      ...signing,
      CSC_IDENTITY_AUTO_DISCOVERY: "true",
    });
  });

  it("strips mixed-case signing names and requires the canonical names in release mode", () => {
    const inherited = {
      csc_link: "fixture-certificate",
      Csc_Key_Password: "fixture-password",
      apple_api_key: "fixture-key",
      Win_Csc_Link: "fixture-windows",
      PATH: "/bin",
    };
    expect(packagingEnvironment(inherited)).toEqual({
      PATH: "/bin",
      CSC_IDENTITY_AUTO_DISCOVERY: "false",
    });
    expect(() => packagingEnvironment(inherited, true)).toThrow("CSC_LINK");
  });

  it.each(Object.keys(signing))("refuses macOS release mode when %s is missing or blank", (key) => {
    const inherited: NodeJS.ProcessEnv = { ...signing, ...overrides };
    delete inherited[key];
    expect(() => packagingEnvironment(inherited, true)).toThrow(key);
    inherited[key] = " ";
    expect(() => packagingEnvironment(inherited, true)).toThrow(key);
  });
});
