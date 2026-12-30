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
import { macSigningKeys, runMacReleaseBuilder } from "./mac-release-signing.mjs";
import { assertMxcEvidence } from "./packaged-mxc.mjs";
import { generateNotices } from "./third-party-notices.mjs";
import {
  winReleaseOptions,
  winSignerEnvironment,
  winSigningSettingKeys,
  winSigningSettings,
} from "./win-release-signing.mjs";
import { windowsPowerShellEnvironment, windowsPowerShellPath } from "./windows-powershell.mjs";

const runtimePackages = ["contracts", "core", "tools", "threads", "host"];
const iconAssets = {
  darwin: "spi-code.icns",
  win32: "spi-code.ico",
};
const updatePublisher = {
  provider: "github",
  owner: "danielscholl-osdu",
  repo: "spi-code",
};

/** @param {string[]} entries */
export function assertWorkspaceAsarEntries(entries) {
  const nested = entries.filter(
    (entry) => entry.replaceAll("\\", "/").split("/node_modules/@spi-code/").length > 2,
  );
  assert.equal(
    nested.length,
    0,
    `Packaged asar contains nested @spi-code packages:\n${nested.join("\n")}`,
  );
}

/** @param {string[]} entries @param {string} root */
export async function assertPackagedGuides(entries, root) {
  const packaged = new Set(entries.map((entry) => entry.replaceAll("\\", "/")));
  const guides = (await readdir(join(root, "packages/host/guides"))).filter((name) =>
    name.endsWith(".md"),
  );
  assert(guides.length > 0, "No guides to package");
  const missing = guides.filter((name) => !packaged.has(`/packages/host/guides/${name}`));
  assert.deepEqual(missing, [], "Packaged asar is missing guides");
}

/** @param {NodeJS.ProcessEnv} inherited */
export function packageTimeScale(inherited) {
  const raw = inherited.SPI_CODE_PACKAGE_TIME_SCALE;
  if (raw === undefined) return 1;
  const value = Number(raw.trim());
  assert(
    raw.trim() !== "" && Number.isFinite(value) && value >= 1 && value <= 10,
    "SPI_CODE_PACKAGE_TIME_SCALE must be a number from 1 to 10",
  );
  return value;
}

/** @param {number} timeoutMs @param {NodeJS.ProcessEnv} [env] */
export function packageTimeout(timeoutMs, env = process.env) {
  return Math.ceil(timeoutMs * packageTimeScale(env));
}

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

/** @param {NodeJS.ProcessEnv} inherited @param {boolean} [macRelease] */
export function packagingEnvironment(inherited, macRelease = false) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...inherited };
  const release = [inherited.SPI_CODE_MAC_RELEASE, inherited.SPI_CODE_WIN_RELEASE].includes("1");
  for (const key of Object.keys(env)) {
    if (
      /^(?:CSC_|WIN_CSC_|APPLE_|AZURE_|ACTIONS_ID_TOKEN_REQUEST_|SPI_CODE_(?:SIGNER_|WIN_(?:PUBLISHER|SIGNING_)))/iu.test(
        key,
      )
    )
      delete env[key];
    if (macRelease && /^(?:DEBUG|NODE_DEBUG(?:_NATIVE)?|NODE_OPTIONS)$/iu.test(key))
      delete env[key];
    // What a smoke job saves time with: a release is always type-checked and fully compressed.
    if (release && /^(?:ELECTRON_BUILDER_COMPRESSION_LEVEL|SPI_UNCHECKED_BUILD)$/iu.test(key))
      delete env[key];
  }
  for (const key of [
    "ELECTRON_RUN_AS_NODE",
    "SPI_CODE_MAC_RELEASE",
    "SPI_CODE_WIN_RELEASE",
    "SPI_CODE_STUB_MODEL",
    "CUSTOM_DMGBUILD_PATH",
    "SPI_CODE_DMGBUILD_DETACH_LOG",
  ])
    delete env[key];
  env.CSC_IDENTITY_AUTO_DISCOVERY = macRelease ? "true" : "false";
  if (macRelease) {
    for (const key of macSigningKeys) {
      const value = inherited[key];
      assert(value?.trim(), `macOS release packaging requires ${key}`);
      env[key] = value;
    }
  }
  return env;
}

/**
 * @param {NodeJS.ProcessEnv} inherited
 * @param {string} fallback
 */
export function packagedVersion(inherited, fallback) {
  const version = inherited.SPI_CODE_VERSION;
  if (version === undefined) return fallback;
  assert(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(version) && version !== "0.0.0",
    "SPI_CODE_VERSION must be a release version greater than 0.0.0 (X.Y.Z)",
  );
  return version;
}

/** @param {string} root */
export function packageCommit(root) {
  try {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /^[0-9a-f]{7,64}$/u.test(commit) ? commit.slice(0, 7) : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * @typedef {{name: string, dependencies?: Record<string, string>}} DependencyManifest
 */

/**
 * @param {DependencyManifest} desktop
 * @param {readonly DependencyManifest[]} runtime
 */
export function packagedDependencies(desktop, runtime) {
  /** @type {Record<string, string>} */
  const dependencies = {};
  for (const manifest of [desktop, ...runtime]) {
    for (const [dependency, version] of Object.entries(manifest.dependencies ?? {})) {
      if (version.startsWith("workspace:")) continue;
      assert(
        !dependencies[dependency] || dependencies[dependency] === version,
        `Conflicting pin: ${dependency}`,
      );
      dependencies[dependency] = version;
    }
  }
  for (const manifest of runtime) {
    dependencies[manifest.name] = `file:packages/${manifest.name.slice("@spi-code/".length)}`;
  }
  return dependencies;
}

/**
 * @param {{build: Record<string, unknown>}} desktop
 * @param {boolean} windows
 * @param {string} artifacts
 * @param {boolean} [macRelease]
 * @param {import("./win-release-signing.mjs").WinSigningSettings} [winSigning]
 */
export function electronBuilderConfig(desktop, windows, artifacts, macRelease = false, winSigning) {
  const build = desktop.build;
  const macEntitlements = fileURLToPath(new URL("./entitlements.mac.plist", import.meta.url));
  return {
    ...build,
    artifactName: `SPI-Code-\${version}-\${arch}.\${ext}`,
    publish: [updatePublisher],
    ...(windows
      ? {
          win: {
            .../** @type {Record<string, unknown>} */ (build.win),
            target: [
              { target: "nsis", arch: ["x64"] },
              { target: "zip", arch: ["x64"] },
            ],
            ...(winSigning && winReleaseOptions(winSigning)),
          },
        }
      : {
          mac: {
            .../** @type {Record<string, unknown>} */ (build.mac),
            ...(macRelease
              ? {
                  identity: undefined,
                  type: "distribution",
                  forceCodeSigning: true,
                  hardenedRuntime: true,
                  notarize: true,
                  entitlements: macEntitlements,
                  entitlementsInherit: macEntitlements,
                  signIgnore: [
                    String.raw`/Contents/Resources/app\.asar\.unpacked/node_modules/@microsoft/copilot-sdk-darwin-arm64/prebuilds/darwin-arm64/`,
                  ],
                }
              : { identity: "-", notarize: false }),
          },
          ...(macRelease && {
            dmg: { .../** @type {Record<string, unknown>} */ (build.dmg), sign: true },
            artifactBuildCompleted: fileURLToPath(new URL("./notarize-dmg.mjs", import.meta.url)),
          }),
        }),
    directories: { output: artifacts },
  };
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
    timeout: packageTimeout(120_000, env),
  });
}

/** @param {unknown} value */
function record(value) {
  assert(value && typeof value === "object" && !Array.isArray(value), "Expected a report object");
  return /** @type {Record<string, unknown>} */ (value);
}

/** @param {string} value */
function yamlScalar(value) {
  const text = value.trim();
  if (text.startsWith('"')) return /** @type {string} */ (JSON.parse(text));
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  return text;
}

/** @param {string} content */
function parseUpdateMetadata(content) {
  const result = {
    version: "",
    path: "",
    sha512: "",
    /** @type {{url: string, sha512: string, size: number}[]} */
    files: [],
  };
  /** @type {{url: string, sha512: string, size: number} | undefined} */
  let file;
  let inFiles = false;
  for (const line of content.split(/\r?\n/u)) {
    let match = /^version:\s*(.+)$/u.exec(line);
    if (match?.[1]) result.version = yamlScalar(match[1]);
    match = /^path:\s*(.+)$/u.exec(line);
    if (match?.[1]) result.path = yamlScalar(match[1]);
    match = /^sha512:\s*(.+)$/u.exec(line);
    if (match?.[1]) result.sha512 = yamlScalar(match[1]);
    if (/^files:\s*$/u.test(line)) {
      inFiles = true;
      file = undefined;
      continue;
    }
    if (!inFiles) continue;
    if (/^\S/u.test(line)) {
      inFiles = false;
      file = undefined;
      continue;
    }
    match = /^\s+-\s+url:\s*(.+)$/u.exec(line);
    if (match?.[1]) {
      file = { url: yamlScalar(match[1]), sha512: "", size: -1 };
      result.files.push(file);
      continue;
    }
    if (!file) continue;
    match = /^\s+sha512:\s*(.+)$/u.exec(line);
    if (match?.[1]) file.sha512 = yamlScalar(match[1]);
    match = /^\s+size:\s*(\d+)\s*$/u.exec(line);
    if (match?.[1]) file.size = Number(match[1]);
  }
  return result;
}

/**
 * @param {string} artifacts
 * @param {NodeJS.Platform} platform
 * @param {string} version
 */
export async function assertUpdateMetadata(artifacts, platform, version) {
  assert(platform === "darwin" || platform === "win32", "Unsupported update metadata platform");
  const metadataPath = join(artifacts, platform === "darwin" ? "latest-mac.yml" : "latest.yml");
  let content;
  try {
    content = await readFile(metadataPath, "utf8");
  } catch (error) {
    throw new Error(`Missing update metadata: ${basename(metadataPath)}`, { cause: error });
  }
  assert(content.trim(), `${basename(metadataPath)} is empty`);
  const metadata = parseUpdateMetadata(content);
  assert.equal(metadata.version, version, "Update metadata version differs from the package");
  assert(metadata.files.length > 0, "Update metadata lists no files");
  const expectedExtension = platform === "darwin" ? ".zip" : ".exe";
  const required = metadata.files.find(({ url }) => url.endsWith(expectedExtension));
  assert(required, `Update metadata does not list the ${expectedExtension} artifact`);
  assert(metadata.path, "Update metadata has no primary path");
  const paths = new Set(metadata.files.map(({ url }) => url));
  assert(paths.has(metadata.path), "Update metadata path is not among its files");
  assert.equal(metadata.path, required.url, "Update metadata points at the wrong primary artifact");
  for (const file of metadata.files) {
    assert(file.url && basename(file.url) === file.url, "Artifact path leaves the artifact folder");
    assert(file.sha512, `Missing sha512 for ${file.url}`);
    assert(Number.isSafeInteger(file.size) && file.size >= 0, `Invalid size for ${file.url}`);
    let contents;
    try {
      contents = await readFile(join(artifacts, file.url));
    } catch (error) {
      throw new Error(`Update metadata names a missing artifact: ${file.url}`, { cause: error });
    }
    assert.equal(
      file.sha512,
      createHash("sha512").update(contents).digest("base64"),
      `sha512 differs for ${file.url}`,
    );
    assert.equal(file.size, contents.length, `size differs for ${file.url}`);
  }
  assert(
    metadata.sha512 === required.sha512,
    "Update metadata primary sha512 differs from its artifact",
  );
  return metadata;
}

/** @param {string} resources @param {string} [publisherName] */
export async function assertPackagedUpdateConfig(resources, publisherName) {
  const updatePath = join(resources, "app-update.yml");
  const content = await readFile(updatePath, "utf8");
  assert(/^provider:\s*github\s*$/mu.test(content), "Packaged updater provider is not GitHub");
  assert(/^owner:\s*danielscholl-osdu\s*$/mu.test(content), "Packaged updater has the wrong owner");
  assert(/^repo:\s*spi-code\s*$/mu.test(content), "Packaged updater has the wrong repository");
  if (publisherName === undefined) return;
  const list = /^publisherName:[ \t]*\r?\n((?:[ \t]+-[^\r\n]*(?:\r?\n|$))+)/mu.exec(content)?.[1];
  const names = (list ?? "")
    .split(/\r?\n/u)
    .map((line) => line.replace(/^[ \t]+-[ \t]*/u, "").trim())
    .filter(Boolean)
    .map((name) => name.replace(/^(['"])(.*)\1$/u, "$2"));
  assert.deepEqual(names, [publisherName], "Packaged updater does not check the update publisher");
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
  await cp(join(root, "pnpm-workspace.yaml"), join(stage, "pnpm-workspace.yaml"));
}

/** @param {string} stage */
export async function pruneWorkspaceForPackage(stage) {
  await Promise.all(
    runtimePackages.map((name) =>
      rm(join(stage, "packages", name, "node_modules", "@spi-code"), {
        recursive: true,
        force: true,
      }),
    ),
  );
  await rm(join(stage, "pnpm-workspace.yaml"), { force: true });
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
  // The release build is signed; this only reads the resources.
  const executable = NtExecutable.from(await readFile(icon), { ignoreCert: true });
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
    "packages/host/guides",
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
      timeout: packageTimeout(600_000, env),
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
  packageTimeScale(process.env);
  const macRelease = !windows && process.env.SPI_CODE_MAC_RELEASE === "1";
  const winRelease = windows && process.env.SPI_CODE_WIN_RELEASE === "1";
  const winSigning = winRelease ? winSigningSettings(process.env) : undefined;
  const builderEnv = packagingEnvironment(process.env, macRelease);
  for (const key of macSigningKeys) delete process.env[key];
  if (winSigning) Object.assign(builderEnv, winSignerEnvironment(winSigning, process.env));
  for (const key of Object.values(winSigningSettingKeys)) delete process.env[key];
  for (const key of ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"])
    if (winRelease) delete process.env[key];
  const env = macRelease || winRelease ? packagingEnvironment(process.env) : builderEnv;
  const root = fileURLToPath(new URL("..", import.meta.url));
  const desktop = /** @type {Manifest} */ (
    await (async () =>
      JSON.parse(await readFile(join(root, "apps/desktop/package.json"), "utf8")))()
  );
  const version = packagedVersion(process.env, desktop.version);
  const commit = packageCommit(root);
  const output = join(root, windows ? "build/package-win" : "build/package-mac");
  await mkdir(output, { recursive: true });
  const stage = await mkdtemp(join(output, "stage-"));
  const extracted = await mkdtemp(join(output, "zip-smoke-"));
  const artifacts = join(output, "artifacts");
  const detachLog = join(output, "dmgbuild-detach.log");
  if (!windows) {
    builderEnv.CUSTOM_DMGBUILD_PATH = join(root, "scripts", "dmgbuild-launcher.mjs");
    builderEnv.SPI_CODE_DMGBUILD_DETACH_LOG = detachLog;
    await rm(detachLog, { force: true });
  }
  /** @param {string[]} args @param {string} [cwd] */
  const run = (args, cwd = root) =>
    pnpm(args, { cwd, env, stdio: "inherit", timeout: packageTimeout(600_000, env) });
  /** @param {string} path @returns {Promise<unknown>} */
  const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
  /** @param {string} path @param {unknown} value */
  const json = (path, value) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
  let failed = false;
  try {
    // Set in a CI job of a commit that another job type-checks.
    if (env.SPI_UNCHECKED_BUILD === "1") {
      run(["exec", "tsc", "-b", "--noCheck"]);
      run(["--filter", "@spi-code/window", "exec", "vite", "build"]);
    } else run(["--filter", "@spi-code/desktop", "build"]);
    // The smoke shows the morning and acknowledged snapshots, which are generated, not committed.
    execFileSync(process.execPath, [join(root, "scripts/watch-generated.mjs")], {
      cwd: root,
      env,
      stdio: "inherit",
      timeout: packageTimeout(120_000, env),
    });
    await stageWorkspace(root, stage);
    process.stdout.write(installProductionDependencies(stage, env));
    await pruneWorkspaceForPackage(stage);
    await stageMxcBinaries(stage, platform);
    await stageIconAssets(root, stage, platform);
    /** @type {Manifest[]} */
    const runtimeManifests = [];
    for (const name of runtimePackages) {
      const manifest = /** @type {Manifest} */ (
        await readJson(join(root, "packages", name, "package.json"))
      );
      runtimeManifests.push(manifest);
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
    const dependencies = packagedDependencies(desktop, runtimeManifests);
    const manifest = {
      name: "spi-code",
      version,
      description: desktop.description,
      author: desktop.author,
      license: desktop.license,
      type: "module",
      main: "apps/desktop/dist/index.js",
      dependencies,
      spiCode: { commit },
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
      ...electronBuilderConfig(desktop, windows, artifacts, macRelease, winSigning),
      electronVersion: desktop.devDependencies.electron,
    });
    const builderArgs = [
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
    ];
    if (macRelease) {
      console.log("Building the Developer ID signed and notarized macOS packages.");
      const cli = fileURLToPath(import.meta.resolve("electron-builder/out/cli/cli.js"));
      await runMacReleaseBuilder([cli, ...builderArgs.slice(2)], root, builderEnv);
      for (const key of macSigningKeys) delete builderEnv[key];
    } else if (winRelease) {
      console.log("Building the Trusted Signing signed Windows packages.");
      pnpm(builderArgs, {
        cwd: root,
        env: builderEnv,
        stdio: "inherit",
        timeout: packageTimeout(1_200_000, env),
      });
    } else {
      run(builderArgs);
    }
    if (!windows) {
      console.log(`DMG detach path:\n${(await readFile(detachLog, "utf8")).trim()}`);
      await rm(detachLog, { force: true });
      const dmg = (await readdir(artifacts)).find((name) => name.endsWith(".dmg"));
      assert(dmg);
      execFileSync("/usr/bin/hdiutil", ["verify", join(artifacts, dmg)], {
        env,
        stdio: "inherit",
        timeout: packageTimeout(120_000, env),
      });
    }
    for (const extension of [windows ? ".exe" : ".dmg", ".zip"]) {
      const files = (await readdir(artifacts)).filter((name) => name.endsWith(extension));
      assert.equal(files.length, 1, `Expected one ${extension} artifact`);
      assert(files[0]);
      assert((await stat(join(artifacts, files[0]))).size > 0);
      assert(!/\s/u.test(files[0]), `Artifact name contains a space: ${files[0]}`);
    }
    await assertUpdateMetadata(artifacts, platform, version);
    const zip = (await readdir(artifacts)).find((name) => name.endsWith(".zip"));
    assert(zip);
    if (windows) {
      expandWindowsArchive(env, join(artifacts, zip), extracted);
    } else {
      execFileSync("ditto", ["-x", "-k", join(artifacts, zip), extracted], {
        env,
        stdio: "inherit",
        timeout: packageTimeout(120_000, env),
      });
    }
    const bundle = windows ? extracted : join(extracted, "SPI Code.app/Contents");
    const resources = join(bundle, windows ? "resources" : "Resources");
    const asarEntries = pnpm(["exec", "asar", "list", join(resources, "app.asar")], {
      cwd: root,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const packagedEntries = String(asarEntries).trim().split(/\r?\n/u);
    assertWorkspaceAsarEntries(packagedEntries);
    await assertPackagedGuides(packagedEntries, root);
    await assertPackagedUpdateConfig(resources, winSigning?.publisherName);
    const installer = windows
      ? join(artifacts, (await readdir(artifacts)).find((name) => name.endsWith(".exe")) ?? "")
      : "";
    await assertPackagedMxc(resources, platform);
    const icon = await assertPackagedIcons(root, platform, bundle, installer);
    const { windowsConfinementEnabled } = await import(
      "../packages/host/dist/scopes/windows-confinement.js"
    );
    if (windows && windowsConfinementEnabled()) {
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
          timeout: packageTimeout(180_000, env),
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
        "--smoke-views-root",
        root,
      ],
      { ...env, SPI_CODE_RUNTIME_REPORT: runtimeReportPath },
    );
    const report = await readJson(reportPath);
    /** @type {(value: unknown) => asserts value is import("../apps/desktop/dist/smoke-report.js").SmokeReport} */
    const assertSmokeReport = (await import("../apps/desktop/dist/smoke-report.js"))
      .assertSmokeReport;
    assertSmokeReport(report);
    const build = record(report);
    assert.equal(build.version, version, "Packaged smoke read the wrong version");
    assert.equal(build.commit, commit, "Packaged smoke read the wrong commit");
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
