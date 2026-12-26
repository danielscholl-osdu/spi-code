// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { command } from "./github-api.mjs";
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

type UploadedAsset = {
  id: number;
  name: string;
  size: number;
  digest: string | null;
  state: string;
};

type ChangeAssets = (assets: UploadedAsset[]) => UploadedAsset[];

function machine(
  options: {
    onMain?: boolean;
    tagAncestor?: boolean;
    created?: Partial<typeof release>;
    assetRows?: ChangeAssets;
    failure?: "upload" | "size" | "digest" | "name" | "assets";
    tags?: string[];
  } = {},
) {
  const releases: (typeof release)[] = [];
  let uploaded: Awaited<ReturnType<typeof measure>>[] = [];
  const run = vi.fn((file: string, args: string[]) => {
    if (file === "git") {
      if (args[0] === "merge-base") {
        const isTag = args[2]?.startsWith("refs/tags/");
        if ((isTag ? options.tagAncestor : options.onMain) === false) {
          throw new Error("not an ancestor");
        }
      }
      return args[0] === "log" ? "feat: add installer\n" : "";
    }
    expect(file).toBe("gh");
    if (args[0] === "release" && args[1] === "create") {
      expect(args[2]).toBe("v0.1.0");
      expect(args).toContain("--draft");
      releases.push({ ...release, prerelease: args.includes("--prerelease"), ...options.created });
      if (options.failure === "upload") throw new Error("interrupted upload");
      return `${url}\n`;
    }
    const path = args[1]?.replace("repos/{owner}/{repo}/", "").split("?")[0];
    if (path === "releases") return response(releases);
    if (path === "tags") return response((options.tags ?? []).map((name) => ({ name })));
    if (path === `releases/${release.id}/assets`) {
      if (options.failure === "assets") throw new Error("assets unavailable");
      const rows = uploaded.map(({ name, size, digest }, i) => ({
        id: 829690796 + i,
        name: i === 0 && options.failure === "name" ? "other.dmg" : name,
        size: i === 0 && options.failure === "size" ? size + 1 : size,
        digest: i === 0 && options.failure === "digest" ? `sha256:${"0".repeat(64)}` : digest,
        state: "uploaded",
      }));
      return response(options.assetRows?.(rows) ?? rows);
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

  function draft(run: ReturnType<typeof machine>["run"], overrides: Partial<typeof input> = {}) {
    return draftRelease({ ...input, directory, ...overrides }, run);
  }

  it("targets the pinned commit after main advances, then verifies exactly the build assets", async () => {
    const gh = machine();
    gh.setAssets(buildAssets);
    expect(await draft(gh.run)).toBe(url);
    expect(gh.run).toHaveBeenCalledWith("git", ["fetch", "--no-tags", "origin", "refs/heads/main"]);
    expect(gh.run).toHaveBeenCalledWith("git", ["merge-base", "--is-ancestor", sha, "FETCH_HEAD"]);
    const args =
      gh.run.mock.calls.find(([file, params]) => file === "gh" && params[1] === "create")?.[1] ??
      [];
    expect(args.slice(0, args.indexOf("--"))).toEqual([
      "release",
      "create",
      "v0.1.0",
      "--draft",
      "--target",
      sha,
      "--title",
      "SPI Code 0.1.0",
      "--notes-file",
      join(directory, "release-notes.md"),
      "--prerelease",
    ]);
    expect(
      gh.run.mock.calls.filter(([file]) => file === "git").map(([, [command]]) => command),
    ).toEqual(["fetch", "merge-base", "log"]);
    expect(
      gh.run.mock.calls
        .filter(([file, [command]]) => file === "gh" && command !== "api")
        .map(([, [, action]]) => action),
    ).toEqual(["create"]);
    expect(args.slice(args.indexOf("--") + 1).map((path) => basename(path))).toEqual(
      buildAssets.map(({ name }) => name),
    );
  });

  it.each([
    "signed\n",
    "unrecognized\n",
    "signed",
    "signed\r\n",
    "signed\nsigned\n",
    " signed\n",
    "SIGNED\n",
    "",
  ])("uses only positive signing evidence (%j)", async (evidence) => {
    const gh = machine();
    gh.setAssets(buildAssets);
    await writeFile(join(directory, "mac", signingName), evidence);
    expect(await draft(gh.run)).toBe(url);
    expect(gh.releases[0]?.prerelease).toBe(evidence !== "signed\n");
  });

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

  it("refuses an unreadable draft with an empty tag before creating a release", async () => {
    const gh = machine();
    gh.releases.push({ ...release, tag_name: "" });
    await expect(draft(gh.run)).rejects.toThrow(/Could not read all releases/);
    expect(gh.releases).toHaveLength(1);
  });

  it.each([
    ["a non-ancestor tag", "v0.0.9", /Could not write release notes/],
    ["a non-comparable tag", "nightly", /Cannot compare the version of release "nightly"/],
  ] as const)(
    "refuses a previous release with %s before creating a draft",
    async (_label, tag_name, reason) => {
      const gh = machine({ tagAncestor: false });
      gh.releases.push({ ...release, tag_name, draft: false });
      await expect(draft(gh.run)).rejects.toThrow(reason);
      expect(gh.releases).toHaveLength(1);
    },
  );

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

  it("says why gh could not create the release", async () => {
    const gh = machine();
    const said = "HTTP 422: Validation Failed\ntarget_commitish is invalid";
    const attempt = draftRelease({ ...input, directory }, (file, args) => {
      if (args[1] !== "create") return gh.run(file, args);
      return command(process.execPath, [
        "-e",
        `console.error(${JSON.stringify(said)}); process.exit(1)`,
      ]);
    });
    await expect(attempt).rejects.toThrow(`\n${said} If a partial draft`);
  });

  it.each([
    ["a published release", { draft: false }],
    ["a different commit SHA", { target_commitish: "b".repeat(40) }],
    ["a branch name in place of the pinned commit", { target_commitish: "main" }],
    ["a missing pre-release flag", { prerelease: false }],
    ["a missing tag in the listing", { tag_name: "v9.9.9" }],
  ] as const)("fails with recovery when create returns %s", async (_label, created) => {
    const gh = machine({ created });
    gh.setAssets(buildAssets);
    const attempt = draft(gh.run);
    await expect(attempt).rejects.toThrow(/expected draft, target commit and release type/);
    await expect(attempt).rejects.toThrow(recovery);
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

  function changeFirst(change: (asset: UploadedAsset) => UploadedAsset): ChangeAssets {
    return (rows) => [...rows.slice(0, 1).map(change), ...rows.slice(1)];
  }

  const assetDifferences: [string, ChangeAssets, RegExp][] = [
    [
      "an extra asset",
      (rows) => [...rows, ...rows.slice(0, 1).map((row) => ({ ...row, id: 9, name: "extra.bin" }))],
      /asset count differs/,
    ],
    [
      "a starter asset",
      changeFirst((row) => ({ ...row, state: "starter" })),
      /Could not read all draft assets/,
    ],
    [
      "a null digest",
      changeFirst((row) => ({ ...row, digest: null })),
      /Could not read all draft assets/,
    ],
    [
      "a zero-size asset",
      changeFirst((row) => ({ ...row, size: 0 })),
      /Could not read all draft assets/,
    ],
    [
      "no SHA256SUMS",
      (rows) => rows.filter(({ name }) => name !== checksumName),
      /asset count differs/,
    ],
    [
      "swapped digests",
      (rows) => [
        ...rows.slice(0, 2).map((row, i) => ({ ...row, digest: rows[1 - i]?.digest ?? null })),
        ...rows.slice(2),
      ],
      /SHA-256 differs/,
    ],
    [
      "a duplicate name",
      (rows) => [...rows.slice(0, -1), ...rows.slice(0, 1).map((row) => ({ ...row, id: 9 }))],
      /Could not read all draft assets/,
    ],
    [
      "an uppercase digest",
      changeFirst((row) => ({ ...row, digest: row.digest?.toUpperCase() ?? null })),
      /Could not read all draft assets/,
    ],
  ];
  it.each(assetDifferences)(
    "fails with recovery when GitHub lists %s",
    async (_label, assetRows, reason) => {
      const gh = machine({ assetRows });
      gh.setAssets(buildAssets);
      const attempt = draft(gh.run);
      await expect(attempt).rejects.toThrow(reason);
      await expect(attempt).rejects.toThrow(recovery);
    },
  );

  it.each([
    ["the wrong version for the build", { version: "0.2.0" }, /SPI-Code-0\.2\.0/],
    ["another dispatch ref", { ref: "refs/heads/bead/x" }, /Dispatch the release workflow on main/],
    ["a flag as the repository", { repo: "--repo=evil/x" }, /Missing release repository/],
    ["a three-part repository path", { repo: "a/b/c" }, /Missing release repository/],
    ["a branch name as the SHA", { sha: "main" }, /did not pin a commit SHA/],
    ["a version with its tag prefix", { version: "v0.1.0" }, /Use a release version/],
  ] as const)("refuses %s before creating a draft", async (_label, overrides, reason) => {
    const gh = machine();
    await expect(draft(gh.run, overrides)).rejects.toThrow(reason);
    expect(gh.run).not.toHaveBeenCalled();
  });

  it("refuses a symlink to identical build bytes before creating a draft", async () => {
    const gh = machine();
    const path = join(directory, "mac", "latest-mac.yml");
    const target = join(directory, "real.yml");
    await rename(path, target);
    await symlink(target, path, "file");
    await expect(draft(gh.run)).rejects.toThrow(/Missing or empty release asset latest-mac\.yml/);
    expect(gh.run).not.toHaveBeenCalled();
  });

  it("refuses changed build bytes before creating a draft", async () => {
    const gh = machine();
    await writeFile(buildAssets[0]?.path ?? "", "changed");
    await expect(draft(gh.run)).rejects.toThrow(/build assets differ from SHA256SUMS/);
    expect(gh.releases).toHaveLength(0);
  });
});
