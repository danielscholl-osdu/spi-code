// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, posix, relative, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { assertMxcEvidence } from "./packaged-mxc.mjs";
import { generateNotices } from "./third-party-notices.mjs";
import { windowsPowerShellEnvironment, windowsPowerShellPath } from "./windows-powershell.mjs";

const runtimePackages = ["contracts", "core", "tools", "threads", "host"];
const iconAssets = {
  darwin: "spi-code.icns",
  win32: "spi-code.ico",
};

/** @param {NodeJS.Platform} platform */
function iconAsset(platform) {
  assert(platform === "darwin" || platform === "win32", "Unsupported icon platform");
  return platform === "darwin" ? iconAssets.darwin : iconAssets.win32;
}

const mxcBin = "node_modules/@microsoft/mxc-sdk/bin";
const mxcTargets = {
  darwin: { arch: "arm64", files: ["libmxc_ffi.dylib", "mxc-exec-mac"] },
  win32: {
    arch: "x64",
    files: [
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
  },
};

/** @param {NodeJS.ProcessEnv} inherited */
export function packagingEnvironment(inherited) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...inherited, CSC_IDENTITY_AUTO_DISCOVERY: "false" };
  for (const key of [
    "ELECTRON_RUN_AS_NODE",
    "CSC_LINK",
    "CSC_KEY_PASSWORD",
    "WIN_CSC_LINK",
    "WIN_CSC_KEY_PASSWORD",
    "APPLE_API_KEY",
    "APPLE_API_KEY_ID",
    "APPLE_API_ISSUER",
    "SPI_CODE_STUB_MODEL",
    "CUSTOM_DMGBUILD_PATH",
    "SPI_CODE_DMGBUILD_DETACH_LOG",
  ])
    delete env[key];
  return env;
}

/**
 * @param {{mainPid: number, hostPid: number}} report
 * @param {unknown} evidence
 * @param {string} resources
 * @param {NodeJS.Platform} [platform]
 * @param {string} [arch]
 */
export function assertRuntimeEvidence(
  report,
  evidence,
  resources,
  platform = process.platform,
  arch = process.arch,
) {
  const runtime = record(evidence);
  assert.equal(runtime.hostPid, report.hostPid, "Handshake must run in the packaged host");
  const listenerCheck = record(runtime.listenerCheck);
  assert.equal(listenerCheck.mainPid, report.mainPid);
  assert.equal(listenerCheck.hostPid, report.hostPid);
  const checkedPids = new Set([report.mainPid, report.hostPid]);
  for (const key of ["runtimePids", "rendererPids"]) {
    const pids = listenerCheck[key];
    assert(Array.isArray(pids) && pids.length > 0, `Missing ${key} listener evidence`);
    for (const pid of pids) {
      assert(Number.isSafeInteger(pid) && pid > 0 && !checkedPids.has(pid), `Invalid ${key}`);
      checkedPids.add(pid);
    }
  }
  const scannedPids = listenerCheck.scannedPids;
  assert(
    Array.isArray(scannedPids) && scannedPids.every((pid) => Number.isSafeInteger(pid) && pid > 0),
    "Missing scannedPids listener evidence",
  );
  for (const pid of checkedPids)
    assert(scannedPids.includes(pid), `Listener scan did not sample pid ${pid}`);
  const { scanDurationMs } = listenerCheck;
  const scanBudgetMs = platform === "win32" ? 30000 : 8000;
  assert(
    typeof scanDurationMs === "number" && scanDurationMs >= 0 && scanDurationMs < scanBudgetMs,
    `Listener scan duration is missing or outside its ${scanBudgetMs} ms budget`,
  );
  const { processQueryAttempts } = listenerCheck;
  assert(
    typeof processQueryAttempts === "number" &&
      Number.isSafeInteger(processQueryAttempts) &&
      processQueryAttempts >= 1 &&
      processQueryAttempts <= (platform === "win32" ? 3 : 1),
    "Missing or invalid process query attempt count",
  );
  assert.deepEqual(listenerCheck.listeners, [], "Packaged process tree has TCP listeners");
  assert.equal(runtime.transport, "stdio");
  assert(
    typeof runtime.handshakeMs === "number" &&
      Number.isFinite(runtime.handshakeMs) &&
      runtime.handshakeMs >= 0,
    "Missing runtime handshake duration",
  );
  assert(
    (platform === "darwin" && arch === "arm64") || (platform === "win32" && arch === "x64"),
    "Unsupported packaged runtime platform",
  );
  assert(
    typeof runtime.nodeVersion === "string" && /^\d+\.\d+\.\d+$/.test(runtime.nodeVersion),
    "Missing Node version from the packaged host",
  );
  assertMxcEvidence(runtime.mxc, resources, platform, arch);
  const target = `${platform}-${arch}`;
  const expected = (platform === "win32" ? win32.join : posix.join)(
    resources,
    "app.asar.unpacked",
    "node_modules",
    `@microsoft/copilot-sdk-${target}`,
    "prebuilds",
    target,
    platform === "win32" ? "copilot-runtime.exe" : "copilot-runtime",
  );
  assert.equal(runtime.runtimePath, expected, "Runtime must be the shipped unpacked binary");
  const ping = record(runtime.ping);
  const status = record(runtime.status);
  assert.equal(ping.message, "pong: spi-code-packaged-smoke");
  assert(typeof ping.timestamp === "string" && !Number.isNaN(Date.parse(ping.timestamp)));
  assert(
    typeof status.protocolVersion === "number" &&
      Number.isSafeInteger(status.protocolVersion) &&
      status.protocolVersion > 0,
  );
  assert(typeof status.version === "string" && status.version.length > 0);
}

/**
 * On Windows, pnpm is the one that started packaging: a JavaScript CLI run by node, or a native
 * pnpm.exe run directly.
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @param {string} [node]
 * @returns {{file: string, args: string[]}}
 */
export function pnpmCommand(
  args,
  env = process.env,
  platform = process.platform,
  node = process.execPath,
) {
  if (platform !== "win32") return { file: "pnpm", args };
  const cli = env.npm_execpath;
  assert(cli, "Run packaging and its tests through pnpm so npm_execpath is available");
  return /\.exe$/iu.test(cli) ? { file: cli, args } : { file: node, args: [cli, ...args] };
}

/** @param {string[]} args @param {import("node:child_process").ExecFileSyncOptions} options */
function pnpm(args, options) {
  const command = pnpmCommand(args);
  return execFileSync(command.file, command.args, options);
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} zip
 * @param {string} destination
 * @returns {{file: string, args: string[], env: NodeJS.ProcessEnv}}
 */
export function expandArchiveCommand(env, zip, destination) {
  return {
    file: windowsPowerShellPath(env),
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $env:SPI_CODE_ZIP -DestinationPath $env:SPI_CODE_EXTRACTED",
    ],
    env: {
      ...windowsPowerShellEnvironment(env),
      SPI_CODE_ZIP: zip,
      SPI_CODE_EXTRACTED: destination,
    },
  };
}

/** @param {NodeJS.ProcessEnv} env @param {string} zip @param {string} destination */
export function expandWindowsArchive(env, zip, destination) {
  const command = expandArchiveCommand(env, zip, destination);
  execFileSync(command.file, command.args, {
    env: command.env,
    stdio: "inherit",
    timeout: 120000,
  });
}

/** @param {unknown} value */
function record(value) {
  assert(value && typeof value === "object" && !Array.isArray(value), "Expected a report object");
  return /** @type {Record<string, unknown>} */ (value);
}

/** @param {string} stage @param {keyof typeof mxcTargets} platform */
export async function stageMxcBinaries(stage, platform) {
  const { arch, files } = mxcTargets[platform];
  const bin = join(stage, mxcBin);
  const native = join(bin, arch);
  for (const file of files) {
    assert((await stat(join(native, file))).isFile(), `Missing MXC binary: ${arch}/${file}`);
  }
  for (const name of await readdir(bin)) {
    if (name !== arch) await rm(join(bin, name), { recursive: true });
  }
  for (const name of await readdir(native)) {
    if (!files.includes(name)) await rm(join(native, name), { recursive: true });
  }
  if (platform === "win32") {
    const executor = join(stage, "mxc-sdk", "bin", arch, "wxc-exec.exe");
    await mkdir(dirname(executor), { recursive: true });
    await cp(join(native, "wxc-exec.exe"), executor);
  }
}

/** @param {string} resources @param {keyof typeof mxcTargets} platform */
async function assertPackagedMxc(resources, platform) {
  const { arch, files } = mxcTargets[platform];
  const bin = join(resources, "app.asar.unpacked", mxcBin);
  assert.deepEqual(
    await readdir(bin),
    [arch],
    "Packaged MXC must have only the target architecture",
  );
  const native = join(bin, arch);
  assert.deepEqual(
    (await readdir(native)).sort(),
    [...files].sort(),
    "Wrong packaged MXC binaries",
  );
  if (platform === "darwin") await access(join(native, "mxc-exec-mac"), constants.X_OK);
  else {
    const executor = join(resources, "mxc-sdk", "bin", arch, "wxc-exec.exe");
    assert((await stat(executor)).isFile(), "Missing MXC executor outside asar");
  }
}

/** @param {string} root @param {string} stage */
export async function stageWorkspace(root, stage) {
  root = await realpath(root);
  const projects = /** @type {{path: string}[]} */ (
    JSON.parse(
      String(
        pnpm(["list", "--recursive", "--depth", "-1", "--json"], {
          cwd: root,
          encoding: "utf8",
        }),
      ),
    )
  );
  for (const directory of new Set([
    ".",
    ...projects.map((project) => relative(root, project.path)),
  ])) {
    await mkdir(join(stage, directory), { recursive: true });
    await cp(join(root, directory, "package.json"), join(stage, directory, "package.json"));
  }
  await cp(join(root, "pnpm-lock.yaml"), join(stage, "pnpm-lock.yaml"));
  await writeFile(
    join(stage, "pnpm-workspace.yaml"),
    `${await readFile(join(root, "pnpm-workspace.yaml"), "utf8")}\nnodeLinker: hoisted\n`,
  );
}

/** @param {string} root @param {string} stage @param {NodeJS.Platform} platform */
export async function stageIconAssets(root, stage, platform) {
  const build = join(stage, "build");
  await mkdir(build, { recursive: true });
  const asset = iconAsset(platform);
  await cp(join(root, "assets", "icons", asset), join(build, asset));
}

/** @param {Buffer} data */
export function icnsFrameSizes(data) {
  assert.equal(data.toString("ascii", 0, 4), "icns", "Invalid ICNS header");
  const total = data.readUInt32BE(4);
  assert.equal(total, data.length, "Incomplete ICNS file");
  const sizes = [];
  for (let offset = 8; offset < data.length; ) {
    assert(offset + 8 <= data.length, "Truncated ICNS entry");
    const type = data.toString("ascii", offset, offset + 4);
    const length = data.readUInt32BE(offset + 4);
    assert(length >= 8 && offset + length <= data.length, "Invalid ICNS entry length");
    const payload = data.subarray(offset + 8, offset + length);
    if (type === "ic04" || type === "ic05") sizes.push(type === "ic04" ? 16 : 32);
    else if (
      payload.length >= 24 &&
      payload.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    )
      sizes.push(payload.readUInt32BE(16));
    offset += length;
  }
  return [...new Set(sizes)].sort((a, b) => a - b);
}

/** @param {Buffer} data */
export function icoFrameSizes(data) {
  assert(data.length >= 6 && data.readUInt16LE(2) === 1, "Invalid ICO header");
  const count = data.readUInt16LE(4);
  assert(count > 0 && 6 + count * 16 <= data.length, "Truncated ICO directory");
  return Array.from({ length: count }, (_, index) => {
    const width = data[6 + index * 16] ?? 0;
    return width === 0 ? 256 : width;
  }).sort((a, b) => a - b);
}

/** @param {Buffer} data */
function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * @param {readonly import("pe-library").Type.ResourceEntry[]} entries
 * @param {Buffer} expected
 * @param {string | number} expectedGroupId
 * @param {string} label
 */
export async function assertWindowsIconResources(entries, expected, expectedGroupId, label) {
  const { Data, Resource } = await import("resedit");
  const expectedFile = Data.IconFile.from(expected);
  const expectedImages = expectedFile.icons.map(({ data }) =>
    Buffer.from(data.isIcon() ? data.generate() : data.bin),
  );
  const matches = Resource.IconGroupEntry.fromEntries(entries)
    .filter((group) => group.id === expectedGroupId)
    .some((group) => {
      const actual = group.icons.map(({ iconID }) => {
        const entry = entries.find(
          (candidate) =>
            candidate.type === 3 && candidate.id === iconID && candidate.lang === group.lang,
        );
        return entry ? Buffer.from(entry.bin) : null;
      });
      return (
        actual.length === expectedImages.length &&
        actual.every((image, index) => image?.equals(expectedImages[index] ?? Buffer.alloc(0)))
      );
    });
  assert(matches, `Executable icon resources differ from ${label}'s expected ICO`);
}

/** @param {string} icon @param {Buffer} expected @param {number} expectedGroupId */
async function assertEmbeddedWindowsIcon(icon, expected, expectedGroupId) {
  const { NtExecutable, NtExecutableResource } = await import("resedit");
  const executable = NtExecutable.from(await readFile(icon));
  const resources = NtExecutableResource.from(executable);
  await assertWindowsIconResources(resources.entries, expected, expectedGroupId, basename(icon));
}

/**
 * @param {string} root
 * @param {NodeJS.Platform} platform
 * @param {string} bundle
 * @param {string} installer
 */
export async function assertPackagedIcons(root, platform, bundle, installer = "") {
  const source = join(root, "assets", "icons", iconAsset(platform));
  const expected = await readFile(source);
  if (platform === "darwin") {
    const plist = join(bundle, "Info.plist");
    const name = execFileSync("plutil", ["-extract", "CFBundleIconFile", "raw", "-o", "-", plist], {
      encoding: "utf8",
    }).trim();
    assert.equal(name, "icon.icns", "The app bundle must name its custom ICNS");
    const embeddedPath = join(bundle, "Resources", name);
    const embedded = await readFile(embeddedPath);
    assert(embedded.equals(expected), "The app bundle does not contain the checked-in ICNS");
    const sizes = icnsFrameSizes(embedded);
    assert.deepEqual(sizes, [16, 32, 64, 128, 256, 512, 1024], "Invalid ICNS frames");
    return { source: sha256(expected), embedded: sha256(embedded), sizes };
  }

  assert(platform === "win32", "Unsupported icon platform");
  assert(installer, "Missing NSIS installer");
  const executable = join(bundle, "SPI Code.exe");
  assert.deepEqual(icoFrameSizes(expected), [16, 32, 256], "Invalid ICO frames");
  await assertEmbeddedWindowsIcon(executable, expected, 1);
  await assertEmbeddedWindowsIcon(installer, expected, 103);
  return {
    source: sha256(expected),
    executable: sha256(await readFile(executable)),
    installer: sha256(await readFile(installer)),
    sizes: [16, 32, 256],
  };
}

/** The fixture builders build to packages/host/build; an older build can still hold them in dist. */
const hostFixtureBuilder =
  /[\\/]packages[\\/]host[\\/]dist[\\/]watch[\\/](snapshot-fixture|detail-feed)\./;

/** @param {string} root @param {string} stage */
export async function stageRuntimeFiles(root, stage) {
  for (const path of [
    ...runtimePackages.map((name) => `packages/${name}/dist`),
    "apps/desktop/dist",
    "apps/desktop/src/preload.cjs",
    "apps/window/build",
    "scripts/packaged-host.mjs",
    "scripts/packaged-mxc.mjs",
  ]) {
    await mkdir(dirname(join(stage, path)), { recursive: true });
    await cp(join(root, path), join(stage, path), {
      recursive: true,
      filter: (source) =>
        !/\.test\.|^smoke-launch\./.test(basename(source)) && !hostFixtureBuilder.test(source),
    });
  }
}

/** @param {string} stage @param {NodeJS.ProcessEnv} env */
export function installProductionDependencies(stage, env) {
  try {
    return pnpm(["install", "--prod", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: stage,
      env,
      stdio: "pipe",
      timeout: 600000,
    });
  } catch (error) {
    const output = /** @type {{stdout?: unknown, stderr?: unknown}} */ (error);
    const text = `${String(output.stdout ?? "")}${String(output.stderr ?? "")}`.trim();
    throw new Error(`Locked production install failed in ${stage}:\n${text}`, { cause: error });
  }
}

/**
 * @typedef {{name: string, version: string, description: string, author: string,
 * license: string, dependencies: Record<string, string>,
 * devDependencies: Record<string, string>, build: Record<string, unknown>}} Manifest
 */

const lockedCodes = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);

/**
 * Removes the staging folders, waiting out a file Windows still holds after the smoke's processes
 * exit. A failed packaging run keeps its own error: a folder left behind then only warns.
 * @param {string[]} paths
 * @param {boolean} failed
 * @param {{ remove?: (path: string) => Promise<void>, wait?: (ms: number) => Promise<void>, attempts?: number }} [options]
 */
export async function removeStaging(paths, failed, options = {}) {
  const {
    remove = (path) => rm(path, { recursive: true, force: true }),
    wait = (ms) => new Promise((done) => setTimeout(done, ms)),
    attempts = 10,
  } = options;
  /** @type {unknown[]} */
  const errors = [];
  for (const path of paths) {
    for (let attempt = 1; ; attempt++) {
      try {
        await remove(path);
        break;
      } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        if (attempt < attempts && code && lockedCodes.has(code)) {
          await wait(200 * attempt);
          continue;
        }
        errors.push(error);
        break;
      }
    }
  }
  if (!errors.length) return;
  if (!failed) throw errors[0];
  for (const error of errors) console.warn(`Staging left behind after the failure: ${error}`);
}

/** @param {NodeJS.Platform} [platform] */
export async function packageDesktop(platform = process.platform) {
  assert(
    platform === process.platform &&
      ((platform === "darwin" && process.arch === "arm64") ||
        (platform === "win32" && process.arch === "x64")),
    "Packaging requires macOS arm64 or Windows x64 on the target OS",
  );
  const windows = platform === "win32";
  const root = fileURLToPath(new URL("..", import.meta.url));
  const output = join(root, windows ? "build/package-win" : "build/package-mac");
  await mkdir(output, { recursive: true });
  const stage = await mkdtemp(join(output, "stage-"));
  const extracted = await mkdtemp(join(output, "zip-smoke-"));
  const artifacts = join(output, "artifacts");
  const env = packagingEnvironment(process.env);
  const detachLog = join(output, "dmgbuild-detach.log");
  if (!windows) {
    env.CUSTOM_DMGBUILD_PATH = join(root, "scripts", "dmgbuild-launcher.mjs");
    env.SPI_CODE_DMGBUILD_DETACH_LOG = detachLog;
    await rm(detachLog, { force: true });
  }
  /** @param {string[]} args @param {string} [cwd] */
  const run = (args, cwd = root) => pnpm(args, { cwd, env, stdio: "inherit", timeout: 600000 });
  /** @param {string} path @returns {Promise<unknown>} */
  const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
  /** @param {string} path @param {unknown} value */
  const json = (path, value) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
  let failed = false;
  try {
    run(["--filter", "@spi-code/desktop", "build"]);
    // The smoke shows the morning and acknowledged snapshots, which are generated, not committed.
    execFileSync(process.execPath, [join(root, "scripts/watch-generated.mjs")], {
      cwd: root,
      env,
      stdio: "inherit",
      timeout: 120000,
    });
    await stageWorkspace(root, stage);
    process.stdout.write(installProductionDependencies(stage, env));
    await stageMxcBinaries(stage, platform);
    await stageIconAssets(root, stage, platform);
    const desktop = /** @type {Manifest} */ (
      await readJson(join(root, "apps/desktop/package.json"))
    );
    /** @type {Record<string, string>} */
    const dependencies = {};
    for (const name of runtimePackages) {
      const manifest = /** @type {Manifest} */ (
        await readJson(join(root, "packages", name, "package.json"))
      );
      for (const [dependency, version] of Object.entries(manifest.dependencies ?? {})) {
        if (version.startsWith("workspace:")) continue;
        assert(
          !dependencies[dependency] || dependencies[dependency] === version,
          `Conflicting pin: ${dependency}`,
        );
        dependencies[dependency] = version;
      }
      dependencies[manifest.name] = `file:packages/${name}`;
      const destination = join(stage, "packages", name);
      await json(join(destination, "package.json"), {
        ...manifest,
        dependencies: Object.fromEntries(
          Object.entries(manifest.dependencies ?? {}).map(([dependency, version]) => [
            dependency,
            version.startsWith("workspace:")
              ? `file:../${dependency.slice("@spi-code/".length)}`
              : version,
          ]),
        ),
      });
      const installed = join(stage, "node_modules", manifest.name);
      await mkdir(dirname(installed), { recursive: true });
      await rm(installed, { recursive: true, force: true });
      await symlink(
        windows ? join(stage, "packages", name) : `../../packages/${name}`,
        installed,
        windows ? "junction" : "dir",
      );
    }
    const manifest = {
      name: "spi-code",
      version: desktop.version,
      description: desktop.description,
      author: desktop.author,
      license: desktop.license,
      type: "module",
      main: "apps/desktop/dist/index.js",
      dependencies,
    };
    await json(join(stage, "package.json"), manifest);
    assert(desktop.devDependencies.electron, "Electron must have a pinned version");
    await writeFile(
      join(stage, "THIRD_PARTY_NOTICES.md"),
      await generateNotices([stage, join(root, "apps/window")], desktop.devDependencies.electron),
    );
    await stageRuntimeFiles(root, stage);
    await rm(artifacts, { recursive: true, force: true });
    await json(join(stage, "electron-builder.json"), {
      ...desktop.build,
      ...(windows
        ? {
            win: {
              .../** @type {Record<string, unknown>} */ (desktop.build.win),
              target: [
                { target: "nsis", arch: ["x64"] },
                { target: "zip", arch: ["x64"] },
              ],
            },
          }
        : {}),
      electronVersion: desktop.devDependencies.electron,
      directories: { output: artifacts },
    });
    run([
      "exec",
      "electron-builder",
      "--projectDir",
      stage,
      "--config",
      join(stage, "electron-builder.json"),
      windows ? "--win" : "--mac",
      windows ? "--x64" : "--arm64",
      "--publish",
      "never",
    ]);
    if (!windows) {
      console.log(`DMG detach path:\n${(await readFile(detachLog, "utf8")).trim()}`);
      await rm(detachLog, { force: true });
      const dmg = (await readdir(artifacts)).find((name) => name.endsWith(".dmg"));
      assert(dmg);
      execFileSync("/usr/bin/hdiutil", ["verify", join(artifacts, dmg)], {
        env,
        stdio: "inherit",
        timeout: 120_000,
      });
    }
    for (const extension of [windows ? ".exe" : ".dmg", ".zip"]) {
      const files = (await readdir(artifacts)).filter((name) => name.endsWith(extension));
      assert.equal(files.length, 1, `Expected one ${extension} artifact`);
      assert(files[0]);
      assert((await stat(join(artifacts, files[0]))).size > 0);
    }
    const zip = (await readdir(artifacts)).find((name) => name.endsWith(".zip"));
    assert(zip);
    if (windows) {
      expandWindowsArchive(env, join(artifacts, zip), extracted);
    } else {
      execFileSync("ditto", ["-x", "-k", join(artifacts, zip), extracted], {
        stdio: "inherit",
        timeout: 120000,
      });
    }
    const bundle = windows ? extracted : join(extracted, "SPI Code.app/Contents");
    const resources = join(bundle, windows ? "resources" : "Resources");
    const installer = windows
      ? join(artifacts, (await readdir(artifacts)).find((name) => name.endsWith(".exe")) ?? "")
      : "";
    await assertPackagedMxc(resources, platform);
    const icon = await assertPackagedIcons(root, platform, bundle, installer);
    const { windowsConfinementEnabled } = await import(
      "../packages/host/dist/scopes/windows-confinement.js"
    );
    if (windows && windowsConfinementEnabled(env)) {
      execFileSync(
        process.execPath,
        [
          join(root, "scripts/windows-sandbox-probe.mjs"),
          resources,
          join(output, "windows-sandbox.json"),
        ],
        {
          cwd: root,
          env,
          stdio: "inherit",
          timeout: 180_000,
        },
      );
    }
    const reportPath = join(output, "smoke.json");
    const runtimeReportPath = join(output, "runtime.json");
    for (const path of [reportPath, runtimeReportPath]) await rm(path, { force: true });
    const { launchSmoke } = await import("../apps/desktop/dist/smoke-launch.js");
    launchSmoke(
      join(bundle, windows ? "SPI Code.exe" : "MacOS/SPI Code"),
      [
        "--smoke-report",
        reportPath,
        "--smoke-views-fixture",
        join(root, "fixtures/watch/snapshot-1106.json"),
        ...["calm", "busy", "bad"].flatMap((morning) => [
          `--smoke-views-${morning}-fixture`,
          join(root, `fixtures/watch/generated/snapshot-${morning}.json`),
        ]),
        "--smoke-views-design",
        join(root, "design/spi-code-window-layout.html"),
      ],
      { ...env, SPI_CODE_RUNTIME_REPORT: runtimeReportPath },
    );
    const report = await readJson(reportPath);
    /** @type {(value: unknown) => asserts value is import("../apps/desktop/dist/smoke-report.js").SmokeReport} */
    const assertSmokeReport = (await import("../apps/desktop/dist/smoke-report.js"))
      .assertSmokeReport;
    assertSmokeReport(report);
    const runtime = await readJson(runtimeReportPath);
    assertRuntimeEvidence(report, runtime, resources);
    const combined = { ...report, runtime, icon };
    await json(reportPath, combined);
    const written = await readJson(reportPath);
    assertSmokeReport(written);
    assertRuntimeEvidence(written, record(written).runtime, resources);
    console.log(`ZIP-extracted packaged smoke passed (${zip}): ${reportPath}`);
    console.log(JSON.stringify(combined, null, 2));
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await removeStaging([stage, extracted], failed);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await packageDesktop();
}
