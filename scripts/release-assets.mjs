// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseInput } from "./release-preflight.mjs";

export const checksumName = "SHA256SUMS";
export const signingName = "mac-signing.txt";

/** @typedef {"mac" | "win"} Platform */
/** @typedef {{path: string, name: string, size: number, digest: string}} Asset */

/** @param {Platform} platform @param {string} version */
export function assetNames(platform, version) {
  const base = `SPI-Code-${version}-${platform === "mac" ? "arm64" : "x64"}`;
  return platform === "mac"
    ? [
        `${base}.dmg`,
        `${base}.dmg.blockmap`,
        `${base}.zip`,
        `${base}.zip.blockmap`,
        "latest-mac.yml",
      ]
    : [`${base}.exe`, `${base}.exe.blockmap`, "latest.yml"];
}

/** @param {string} directory @param {string} name @returns {Promise<Asset>} */
export async function measure(directory, name) {
  const path = join(directory, name);
  const info = await lstat(path);
  assert(info.isFile() && info.size > 0, `Missing or empty release asset ${name}.`);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { path, name, size: info.size, digest: `sha256:${hash.digest("hex")}` };
}

/** @param {Asset[]} assets */
export function checksumText(assets) {
  return assets
    .map(({ name, digest }) => `${digest.slice("sha256:".length)}  ${name}\n`)
    .sort()
    .join("");
}

/** @param {string} program @param {string[]} args */
function inspect(program, args) {
  return spawnSync(program, args, {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    timeout: 120_000,
  });
}

/** @param {string} zip */
async function verifiedSigning(zip) {
  const directory = await mkdtemp(join(tmpdir(), "spi-release-signing-"));
  try {
    const app = join(directory, "SPI Code.app");
    if (inspect("/usr/bin/ditto", ["-x", "-k", zip, directory]).status !== 0) return false;
    if (inspect("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]).status !== 0) {
      return false;
    }
    const identity = inspect("/usr/bin/codesign", ["--display", "--verbose=2", app]);
    if (
      identity.status !== 0 ||
      !/^Authority=Developer ID Application: .+$/mu.test(identity.stderr)
    ) {
      return false;
    }
    const gatekeeper = inspect("/usr/sbin/spctl", [
      "--assess",
      "--type",
      "execute",
      "--verbose=2",
      app,
    ]);
    return gatekeeper.status === 0 && /^source=Notarized Developer ID$/mu.test(gatekeeper.stderr);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** @param {Platform} platform @param {string} version */
async function stageAssets(platform, version) {
  const root = `build/package-${platform}`;
  const directory = join(root, "release");
  await mkdir(directory, { recursive: true });
  const names = assetNames(platform, version);
  await Promise.all(
    names.map((name) => copyFile(join(root, "artifacts", name), join(directory, name))),
  );
  const assets = await Promise.all(names.map((name) => measure(directory, name)));
  await writeFile(join(directory, checksumName), checksumText(assets));
  if (platform === "mac") {
    const zip = assets.find(({ name }) => name.endsWith(".zip"));
    assert(zip);
    const signed = await verifiedSigning(zip.path).catch(() => false);
    await writeFile(join(directory, signingName), `${signed ? "signed" : "unsigned"}\n`);
    console.log(
      signed
        ? "Verified Developer ID signing and notarization."
        : "macOS build is treated as unsigned.",
    );
  } else {
    const zip = `SPI-Code-${version}-x64.zip`;
    await copyFile(join(root, "artifacts", zip), join(directory, zip));
  }
}

/** @param {string} directory @param {Platform} platform @param {string} version */
export async function readBuildAssets(directory, platform, version) {
  const assets = await Promise.all(
    assetNames(platform, version).map((name) => measure(directory, name)),
  );
  const manifest = await readFile(join(directory, checksumName), "utf8");
  assert(manifest === checksumText(assets), `The ${platform} build assets differ from SHA256SUMS.`);
  return assets;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version } = releaseInput({
    version: process.env.RELEASE_VERSION,
    ref: process.env.GITHUB_REF,
    sha: process.env.RELEASE_SHA,
  });
  const { RELEASE_PLATFORM: platform } = process.env;
  assert(platform === "mac" || platform === "win", "Unknown release platform.");
  await stageAssets(platform, version);
}
