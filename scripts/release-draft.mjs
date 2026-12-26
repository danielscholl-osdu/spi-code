// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checksumName,
  checksumText,
  measure,
  readBuildAssets,
  signingName,
} from "./release-assets.mjs";
import { notesFromHistory } from "./release-notes.mjs";
import {
  availableVersion,
  command,
  id,
  list,
  releaseInput,
  releases,
} from "./release-preflight.mjs";

const recovery =
  "If a partial draft exists, the maintainer deletes it by hand and dispatches again.";

/** @param {import("./release-preflight.mjs").Command} run @param {string} sha */
function confirmMain(run, sha) {
  try {
    run("git", ["fetch", "--no-tags", "origin", "refs/heads/main"]);
    run("git", ["merge-base", "--is-ancestor", sha, "FETCH_HEAD"]);
  } catch (cause) {
    throw new Error("Could not prove the pinned commit is still on main.", { cause });
  }
}

/** @param {import("./release-preflight.mjs").Command} run @param {number} releaseId @param {import("./release-assets.mjs").Asset[]} assets */
function verifyAssets(run, releaseId, assets) {
  const uploaded = list(
    run,
    `releases/${releaseId}/assets`,
    "draft assets",
    { key: "name" },
    (row) => {
      id(row.id);
      assert(typeof row.name === "string" && row.state === "uploaded");
      assert(typeof row.size === "number" && Number.isSafeInteger(row.size) && row.size > 0);
      assert(typeof row.digest === "string" && /^sha256:[0-9a-f]{64}$/u.test(row.digest));
      return { name: row.name, size: row.size, digest: row.digest };
    },
  );
  assert(uploaded.length === assets.length, "Draft asset count differs from the build.");
  for (const { name, size, digest } of assets) {
    const asset = uploaded.find((entry) => entry.name === name);
    assert(asset, `Draft is missing asset ${name}.`);
    assert(asset.size === size, `Draft asset size differs for ${name}.`);
    assert(asset.digest === digest, `Draft asset SHA-256 differs for ${name}.`);
  }
}

/** @param {import("./release-preflight.mjs").ReleaseInput & {directory: string, repo: string}} input @param {import("./release-preflight.mjs").Command} [run] */
export async function draftRelease(input, run = command) {
  const { version, sha } = releaseInput(input);
  const { directory, repo } = input;
  assert(/^[\w.-]+\/[\w.-]+$/u.test(repo), "Missing release repository.");
  const tag = `v${version}`;
  const mac = join(directory, "mac");
  const win = join(directory, "win");
  const assets = (
    await Promise.all([readBuildAssets(mac, "mac", version), readBuildAssets(win, "win", version)])
  ).flat();
  const signed = await readFile(join(mac, signingName), "utf8").then(
    (text) => text === "signed\n",
    () => false,
  );
  await writeFile(join(directory, checksumName), checksumText(assets));
  assets.push(await measure(directory, checksumName));

  const current = releases(run);
  const draft = current.find((release) => release.draft);
  assert(!draft, `Draft ${JSON.stringify(draft?.tag)} already exists. ${recovery}`);
  const previous = availableVersion(run, version, current);
  confirmMain(run, sha);
  const notes = join(directory, "release-notes.md");
  try {
    const installUrl = `https://github.com/${repo}/blob/${sha}/docs/install.md`;
    await writeFile(notes, notesFromHistory(previous, sha, signed, installUrl, run));
  } catch (cause) {
    throw new Error("Could not write release notes from the pinned commit.", { cause });
  }

  try {
    const output = run(
      "gh",
      [
        "release",
        "create",
        tag,
        "--draft",
        "--target",
        sha,
        "--title",
        `SPI Code ${version}`,
        "--notes-file",
        notes,
        ...(signed ? [] : ["--prerelease"]),
        "--",
        ...assets.map(({ path }) => path),
      ],
      15 * 60_000,
    );
    const created = releases(run).find((release) => release.tag === tag);
    assert(
      created?.draft && created.target === sha && created.prerelease === !signed,
      "GitHub did not return the expected draft, target commit and release type.",
    );
    verifyAssets(run, created.id, assets);
    return output.trim();
  } catch (cause) {
    const reason =
      cause instanceof Error
        ? [cause.message.split("\n", 1)[0], "stderr" in cause && String(cause.stderr).trim()]
            .filter(Boolean)
            .join("\n")
        : "Draft or asset verification failed.";
    throw new Error(`${reason} ${recovery}`, { cause });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const directory = process.argv[2];
    const repo = process.env.GH_REPO;
    assert(directory && repo);
    const url = await draftRelease({
      directory,
      repo,
      version: process.env.RELEASE_VERSION,
      ref: process.env.GITHUB_REF,
      sha: process.env.RELEASE_SHA,
    });
    console.log(`Verified draft release assets: ${url}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Draft release failed.");
    process.exitCode = 1;
  }
}
