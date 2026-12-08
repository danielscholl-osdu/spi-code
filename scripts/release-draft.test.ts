// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assetNames, checksumName, checksumText, measure, signingName } from "./release-assets.mjs";
import { draftRelease } from "./release-draft.mjs";

const version = "0.1.0";
const sha = "f124a59f308d880848640e37ab042c0563725311";
const url = "https://github.com/danielscholl-osdu/spi-code/releases/tag/v0.1.0";
const input = { version, sha, ref: "refs/heads/main", repo: "danielscholl-osdu/spi-code" };
const recovery = /maintainer deletes it by hand and dispatches again/i;

// Field shape projected from cli/cli release 468519089 and asset 829690796.
const release = {
  id: 468519089,
  tag_name: "v0.1.0",
  name: "SPI Code 0.1.0",
  draft: true,
  prerelease: true,
  target_commitish: sha,
};
const response = (body: unknown) => `HTTP/2.0 200 OK\n\r\n${JSON.stringify(body)}`;

function machine(
  options: {
    onMain?: boolean;
    failure?: "upload" | "size" | "digest" | "name" | "assets";
    tags?: string[];
  } = {},
) {
  const releases: (typeof release)[] = [];
  let uploaded: Awaited<ReturnType<typeof measure>>[] = [];
  const run = vi.fn((file: string, args: string[]) => {
    if (file === "git") {
      if (args[0] === "merge-base" && options.onMain === false) throw new Error("not an ancestor");
      return args[0] === "log" ? "feat: add installer\n" : "";
    }
    expect(file).toBe("gh");
    if (args[0] === "release" && args[1] === "create") {
      expect(args[2]).toBe("v0.1.0");
      expect(args).toContain("--draft");
      releases.push({ ...release, prerelease: args.includes("--prerelease") });
      if (options.failure === "upload") throw new Error("interrupted upload");
      return `${url}\n`;
    }
    const path = args[1]?.replace("repos/{owner}/{repo}/", "").split("?")[0];
    if (path === "releases") return response(releases);
    if (path === "tags") return response((options.tags ?? []).map((name) => ({ name })));
    if (path === `releases/${release.id}/assets`) {
      if (options.failure === "assets") throw new Error("assets unavailable");
      return response(
        uploaded.map(({ name, size, digest }, i) => ({
          id: 829690796 + i,
          name: i === 0 && options.failure === "name" ? "other.dmg" : name,
          size: i === 0 && options.failure === "size" ? size + 1 : size,
          digest: i === 0 && options.failure === "digest" ? `sha256:${"0".repeat(64)}` : digest,
          state: "uploaded",
        })),
      );
    }
    throw new Error("unexpected request");
  });
  return {
    run,
    releases,
    setAssets: (assets: typeof uploaded) => {
      uploaded = assets;
    },
  };
}

describe("draft release", () => {
  let directory: string;
  let buildAssets: Awaited<ReturnType<typeof measure>>[];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "spi-release-test-"));
    buildAssets = [];
    for (const platform of ["mac", "win"] as const) {
      const path = join(directory, platform);
      await mkdir(path);
      const names = assetNames(platform, version);
      await Promise.all(names.map((name) => writeFile(join(path, name), `fixture for ${name}`)));
      const assets = await Promise.all(names.map((name) => measure(path, name)));
      await writeFile(join(path, checksumName), checksumText(assets));
      buildAssets.push(...assets);
    }
    const digestPath = join(directory, checksumName);
    await writeFile(digestPath, checksumText(buildAssets));
    buildAssets.push(await measure(directory, checksumName));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  function draft(run: ReturnType<typeof machine>["run"]) {
    return draftRelease({ ...input, directory }, run);
  }

  it("targets the pinned commit after main advances, then verifies exactly the build assets", async () => {
    const gh = machine();
    gh.setAssets(buildAssets);
    expect(await draft(gh.run)).toBe(url);
    expect(gh.run).toHaveBeenCalledWith("git", ["fetch", "--no-tags", "origin", "refs/heads/main"]);
    expect(gh.run).toHaveBeenCalledWith("git", ["merge-base", "--is-ancestor", sha, "FETCH_HEAD"]);
    const args = gh.run.mock.calls.find(
      ([file, params]) => file === "gh" && params[1] === "create",
    )?.[1];
    expect(args?.[args.indexOf("--target") + 1]).toBe(sha);
    expect(args).toContain("--prerelease");
    expect(args?.slice(args.indexOf("--") + 1).map((path) => basename(path))).toEqual(
      buildAssets.map(({ name }) => name),
    );
  });

  it.each(["signed\n", "unrecognized\n"])(
    "uses only positive signing evidence (%j)",
    async (evidence) => {
      const gh = machine();
      gh.setAssets(buildAssets);
      await writeFile(join(directory, "mac", signingName), evidence);
      expect(await draft(gh.run)).toBe(url);
      expect(gh.releases[0]?.prerelease).toBe(evidence !== "signed\n");
    },
  );

  it("refuses a pinned commit that is no longer on main", async () => {
    const gh = machine({ onMain: false });
    await expect(draft(gh.run)).rejects.toThrow(/still on main/);
    expect(gh.releases).toHaveLength(0);
  });

  it.each(["v0.0.1", "v0.1.0", "v0.2.0"])("refuses existing draft %s by name", async (tag_name) => {
    const gh = machine();
    gh.setAssets(buildAssets);
    gh.releases.push({ ...release, tag_name });
    await expect(draft(gh.run)).rejects.toThrow(`Draft "${tag_name}" already exists`);
    expect(gh.releases).toHaveLength(1);
  });

  it.each(["v0.1.0", "v0.2.0"])("refuses existing stand-alone tag %s", async (tag) => {
    const gh = machine({ tags: [tag] });
    await expect(draft(gh.run)).rejects.toThrow(`Tag ${tag} already exists`);
    expect(gh.releases).toHaveLength(0);
  });

  it("rechecks the published version after the builds", async () => {
    const gh = machine();
    gh.releases.push({ ...release, tag_name: "v0.2.0", draft: false });
    await expect(draft(gh.run)).rejects.toThrow(/newer than release v0.2.0/);
  });

  it("makes a second serialized dispatch refuse the first draft", async () => {
    const gh = machine();
    gh.setAssets(buildAssets);
    expect(await draft(gh.run)).toBe(url);
    await expect(draft(gh.run)).rejects.toThrow('Draft "v0.1.0" already exists');
    expect(gh.releases).toHaveLength(1);
  });

  it.each(["releases", "tags"])("refuses an unreadable or unparseable %s listing", async (path) => {
    for (const failure of ["unreadable", "unparseable"]) {
      const gh = machine();
      gh.setAssets(buildAssets);
      const fake = vi.fn((file: string, args: string[]) => {
        if (file === "gh" && args[1]?.includes(`/${path}?`)) {
          if (failure === "unreadable") throw new Error("read error");
          return "HTTP/2.0 200 OK\n\r\n{";
        }
        return gh.run(file, args);
      });
      await expect(draft(fake)).rejects.toThrow(`Could not read all ${path}`);
      expect(gh.releases).toHaveLength(0);
    }
  });

  it("fails an interrupted upload with recovery and refuses the retry", async () => {
    const gh = machine({ failure: "upload" });
    gh.setAssets(buildAssets.slice(0, 3));
    await expect(draft(gh.run)).rejects.toThrow(recovery);
    await expect(draft(gh.run)).rejects.toThrow('Draft "v0.1.0" already exists');
    expect(gh.releases).toHaveLength(1);
  });

  it.each([
    ["size", /size differs/],
    ["digest", /SHA-256 differs/],
    ["name", /missing asset/],
    ["assets", /Could not read all draft assets/],
  ] as const)("fails an asset %s mismatch with recovery", async (failure, reason) => {
    const gh = machine({ failure });
    gh.setAssets(buildAssets);
    const attempt = draft(gh.run);
    await expect(attempt).rejects.toThrow(reason);
    await expect(attempt).rejects.toThrow(recovery);
  });

  it("refuses changed build bytes before creating a draft", async () => {
    const gh = machine();
    await writeFile(buildAssets[0]?.path ?? "", "changed");
    await expect(draft(gh.run)).rejects.toThrow(/build assets differ from SHA256SUMS/);
    expect(gh.releases).toHaveLength(0);
  });
});
