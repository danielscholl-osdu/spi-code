// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import {
  changeOf,
  firstParentChanges,
  readTemplate,
  TEMPLATE_COMPARE_PAGES,
  templateStateSchema,
} from "../../src/collect/template.js";
import { fleetOf, TEMPLATE_REPO } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import type { Exec } from "../../src/exec/index.js";
import { RecordingExec, ReplayExec } from "../../src/exec/recording.js";
import { emptyFacts, type RepoFact } from "../../src/facts.js";
import { Gh } from "../../src/forge.js";
import { cacheSchema, emptyCache, pruneCache } from "../../src/sweep/cache.js";

const now = "2026-10-13T18:00:00.000Z";
const fork = { id: "custom", repo: "example/custom", upstream: "custom" };
const ctx = (time = now, forks = [fork]) =>
  createContext({
    fleet: fleetOf(forks),
    clock: { now: () => new Date(time) },
  });
const commit = (sha: string, parents: string[], message: string) => ({
  sha,
  parents,
  message,
  date: "2026-10-10T16:12:46Z",
  url: `https://github.com/Azure/osdu-spi/commit/${sha}`,
});
const repo = (name: string): RepoFact => ({
  repo: name,
  url: "",
  prs: [],
  issues: [],
  deployments: [],
});
function repos(head = "head", marker = "marker", tag?: string): Record<string, RepoFact> {
  return {
    [TEMPLATE_REPO]: {
      ...repo(TEMPLATE_REPO),
      head: { sha: head, at: now },
      ...(tag ? { release: { tag, at: now, url: "" } } : {}),
    },
    [fork.repo]: { ...repo(fork.repo), marker },
  };
}
const compare = (
  commits = [commit("head", ["marker"], "fix: main (#251)")],
  total = commits.length,
) => ({
  status: "ahead",
  ahead_by: total,
  behind_by: 0,
  total_commits: total,
  commits,
  base_commit: commit("marker", ["marker-parent"], "fix: base"),
});
function routed(route: (path: string, jq: string | undefined) => unknown) {
  const calls: string[] = [];
  const exec: Exec = {
    runJSON: async <T>(_cmd: string, args: string[]) => {
      const path = args[1] ?? "";
      calls.push(path);
      const value = route(path, args[3]);
      return value instanceof Error
        ? { ok: false, error: value.message, code: 1 }
        : { ok: true, data: value as T };
    },
    runText: async (_cmd, args) => {
      const path = args[2] ?? "";
      calls.push(path);
      const value = route(path, args[4]);
      return value instanceof Error
        ? { ok: false, error: value.message, code: 1 }
        : { ok: true, data: JSON.stringify(value) };
    },
  };
  return { exec, calls };
}
const baseRoute = (path: string) =>
  path.includes("/contents/")
    ? { dirs: [".github"], files: ["pom.xml"] }
    : path.includes("/git/trees/")
      ? {
          truncated: false,
          paths: [".github/CODEOWNERS", "NOTICE-OSDU-SPI", ".github/dependabot.yml"],
        }
      : path.includes("?per_page=100&page=")
        ? compare()
        : ["pom.xml"];

describe("template changes (rib collect.test.ts)", () => {
  test("a merge commit carries its PR title; a squash keeps its subject and number", () => {
    expect(
      changeOf(
        commit(
          "m1",
          ["a", "b"],
          "Merge pull request #251 from Azure/copilot/x\n\nPin Maven in java-build",
        ),
      ),
    ).toMatchObject({
      title: "Pin Maven in java-build",
      pr: 251,
      url: "https://github.com/Azure/osdu-spi/pull/251",
    });
    expect(changeOf(commit("s1", ["a"], "fix(build): pin maven (#251)"))).toMatchObject({
      title: "fix(build): pin maven (#251)",
      pr: 251,
    });
  });

  test("only main's first-parent chain counts as changes", () => {
    const commits = [
      commit("side1", ["marker"], "Initial plan"),
      commit("side2", ["side1"], "Apply remaining changes"),
      commit(
        "m1",
        ["marker", "side2"],
        "Merge pull request #251 from Azure/copilot/x\n\nPin Maven",
      ),
      commit(
        "m2",
        ["m1", "dep1"],
        "Merge pull request #252 from Azure/dependabot/y\n\nchore(deps): bump openjdk",
      ),
      commit("dep1", ["marker"], "chore(deps): bump openjdk"),
    ];
    expect(firstParentChanges("m2", commits).map((c) => c.pr)).toEqual([252, 251]);
  });
});

test("a missing CODEOWNERS plant is read from Actions variables and fork contents", async () => {
  const input = repos();
  const repoFact = input[fork.repo] as RepoFact;
  repoFact.head = { sha: "fork-head", at: now };
  const fake = routed((path) => {
    if (path.includes("/git/trees/head?")) {
      return {
        truncated: false,
        paths: [
          ".github/fork-resources/CODEOWNERS",
          ".github/.template-sync-commit",
          "NOTICE-OSDU-SPI",
          "pom.xml",
        ],
      };
    }
    if (path.includes("/git/trees/fork-head?")) {
      return {
        truncated: false,
        paths: ["NOTICE-OSDU-SPI", "provider/legal-azure/pom.xml", "pom.xml"],
      };
    }
    if (path.includes("/actions/variables")) {
      return { total_count: 1, variables: [{ name: "CODEOWNERS", value: "@azure/legal" }] };
    }
    if (path.includes("/contents/")) return { dirs: [".github"], files: ["pom.xml"] };
    if (path.includes("?per_page=100&page=")) return { ...compare([], 0), files: [] };
    return [];
  });
  const result = await readTemplate(ctx(), new Gh(fake.exec), input);
  expect(result.syncs?.[fork.repo]).toMatchObject({
    marker: "marker",
    pathRead: "complete",
    treeRead: "complete",
    codeowners: true,
    notice: false,
    dependabot: false,
    dropped: [],
  });
});

test("content reads parse gh's JSON output through the exec boundary", async () => {
  const input = repos();
  const repoFact = input[fork.repo] as RepoFact;
  repoFact.head = { sha: "fork-head", at: now };
  const template = ["updates:", '  - "/provider/*-azure"', '  - "/testing/*-test-azure"', ""].join(
    "\n",
  );
  const filter = ["fork_owned:", "  - provider/legal-azure", ""].join("\n");
  const current = ["updates:", '  - "/provider/legal-azure"', ""].join("\n");
  const exec = new RecordingExec(
    async (_cmd, args) => {
      const path = args[1] ?? "";
      const jq = args[3];
      let value: unknown;
      let text: string | undefined;
      if (path.includes("/compare/")) {
        value = { ...compare([], 0), files: [] };
      } else if (path.endsWith(`git/trees/head?recursive=1`)) {
        value = {
          truncated: false,
          paths: [".github/fork-resources/dependabot.yml", ".github/CODEOWNERS", "NOTICE-OSDU-SPI"],
        };
      } else if (path.endsWith(`git/trees/fork-head?recursive=1`)) {
        value = {
          truncated: false,
          paths: [
            ".github/CODEOWNERS",
            "NOTICE-OSDU-SPI",
            ".github/upstream-filter.yml",
            ".github/actions/upstream-filter/fork_resources.py",
            ".github/dependabot.yml",
            "provider/legal-azure/pom.xml",
          ],
        };
      } else if (path.includes(".github/sync-config.json")) {
        value = { dirs: [], files: [] };
      } else if (path.includes("upstream-filter.yml")) {
        text = filter;
      } else if (path.includes("fork-resources/dependabot.yml")) {
        text = template;
      } else if (path.includes("dependabot.yml")) {
        text = current;
      } else {
        throw new Error(`unexpected path ${path}`);
      }
      return {
        stdout:
          text === undefined
            ? JSON.stringify(value)
            : jq?.startsWith("{text:")
              ? JSON.stringify({ text })
              : text,
        stderr: "",
        exit: 0,
      };
    },
    () => {},
  );

  const result = await readTemplate(ctx(), new Gh(exec), input);

  expect(result.syncs?.[fork.repo]?.dependabot).toBe(false);
});

test("a cached compare without net paths is unread", async () => {
  const input = repos();
  const repoFact = input[fork.repo] as RepoFact;
  repoFact.head = { sha: "fork-head", at: now };
  const fake = routed((path) => baseRoute(path));
  const first = await readTemplate(ctx(), new Gh(fake.exec), input);
  const again = await readTemplate(
    ctx("2026-10-14T18:00:00.000Z"),
    new Gh(fake.exec),
    input,
    first.state,
    first,
  );

  expect(again.syncs?.[fork.repo]?.pathRead).toBe("unread");
});

test("a commit is named by the newest release it contains, even from a cached compare (rib)", async () => {
  const marker = "ea9a2e10000000000000000000000000000000000";
  const target = "bb49a030000000000000000000000000000000000";
  const input = repos("head", marker, "v1.3.0");
  input[fork.repo]?.prs.push({
    number: 1,
    title: "",
    url: "",
    author: "",
    draft: false,
    head: "sync",
    base: "main",
    headMarker: target,
    labels: [],
    checks: [],
    repo: fork.repo,
    createdAt: now,
    updatedAt: now,
    headSha: "pr-head",
  });
  let failPositions = false;
  const fake = routed((path) => {
    if (path.includes("/tags?")) return ["v1.2.0", "v1.3.0", "v1.1.0"];
    if (path.includes("/git/trees/")) return { truncated: false, paths: [] };
    if (path.includes("?per_page=100&page=")) return compare([], 0);
    if (path.includes("/contents/")) return { dirs: [], files: [] };
    if (path.includes("marker-parent...marker")) return [];
    if (failPositions && (path.endsWith(`...${marker}`) || path.endsWith(`...${target}`))) {
      return new Error("label offline");
    }
    const key = path.split("/compare/")[1];
    const values: Record<string, { status: string; ahead_by: number }> = {
      [`v1.3.0...${marker}`]: { status: "behind", ahead_by: 0 },
      [`v1.2.0...${marker}`]: { status: "identical", ahead_by: 0 },
      [`v1.3.0...${target}`]: { status: "behind", ahead_by: 0 },
      [`v1.2.0...${target}`]: { status: "ahead", ahead_by: 14 },
      "v1.3.0...head": { status: "identical", ahead_by: 0 },
    };
    return key && values[key] ? { ...values[key], behind_by: 0 } : new Error(`no fake for ${path}`);
  });
  const gh = new Gh(fake.exec);
  const first = await readTemplate(ctx(), gh, input);
  const second = await readTemplate(ctx("2026-10-14T18:00:00.000Z"), gh, input, first.state, first);
  expect(second.compares[marker]?.label).toBe("v1.2.0");
  expect(second.targets?.[target]).toBe("v1.2.0 +14");
  expect(second.mainAhead).toBe(0);
  expect(second.reads.every((r) => r.observedAt === now && !r.failure)).toBe(true);
  expect(fake.calls.filter((p) => p.includes("/tags"))).toHaveLength(1);
  expect(fake.calls.filter((p) => p.includes(`v1.2.0...${marker}`))).toHaveLength(1);
  failPositions = true;
  const failed = await readTemplate(ctx("2026-10-15T18:00:00.000Z"), gh, input, {}, second);
  const again = await readTemplate(
    ctx("2026-10-16T18:00:00.000Z"),
    gh,
    input,
    failed.state,
    failed,
  );
  expect(again.compares[marker]?.label).toBe("v1.2.0");
  expect(again.targets?.[target]).toBe("v1.2.0 +14");
  for (const sha of [marker, target]) {
    expect(again.reads.find((r) => r.object.endsWith(`v1.3.0...${sha}`))).toMatchObject({
      failure: expect.stringContaining("label offline"),
      retainedFrom: now,
      observedAt: "2026-10-16T18:00:00.000Z",
    });
  }
});

test("a failed label against a new release retains the same marker's original observation", async () => {
  const marker = "fork-marker";
  const fake = routed((path) => {
    if (path.includes("/tags?")) return ["v1.0.0"];
    if (path.includes("v2.0.0...")) return new Error("new release offline");
    if (path.includes("/compare/v1.0.0...")) {
      return { status: "identical", ahead_by: 0, behind_by: 0 };
    }
    return baseRoute(path);
  });
  const gh = new Gh(fake.exec);
  const first = await readTemplate(ctx(), gh, repos("head", marker, "v1.0.0"));
  first.reads.unshift(
    {
      source: TEMPLATE_REPO,
      object: `files:repos/${TEMPLATE_REPO}/compare/old...${marker}`,
      observedAt: "2026-10-01T18:00:00.000Z",
      completeness: { kind: "complete" },
    },
    {
      source: TEMPLATE_REPO,
      object: `repos/${TEMPLATE_REPO}/compare/v1.0.0...other-marker`,
      observedAt: "2026-10-02T18:00:00.000Z",
      completeness: { kind: "complete" },
    },
  );
  const input = repos("head", marker, "v2.0.0");
  let previous = first;
  for (const time of ["2026-10-14T18:00:00.000Z", "2026-10-15T18:00:00.000Z"]) {
    const result = await readTemplate(ctx(time), gh, input, previous.state, previous);
    expect(result.compares[marker]?.label).toBe("v1.0.0");
    expect(result.reads.find((r) => r.object.endsWith(`v2.0.0...${marker}`))).toMatchObject({
      failure: expect.stringContaining("new release offline"),
      observedAt: time,
      retainedFrom: now,
    });
    previous = result;
  }
});

test("an Exec recording replays the template facts, sync paths and file reads", async () => {
  let log = "";
  const recording = new RecordingExec(
    async (_cmd, args) => ({
      stdout: JSON.stringify(baseRoute(args[1] ?? "")),
      stderr: "",
      exit: 0,
    }),
    (line) => {
      log += line;
    },
  );
  const result = await readTemplate(ctx(), new Gh(recording), repos());
  const replay = new ReplayExec(log);
  expect(await readTemplate(ctx(), new Gh(replay), repos())).toEqual(result);
  replay.assertExhausted();
  expect(result.compares.marker?.changes.map((c) => c.pr)).toEqual([251]);
  expect(result.files).toEqual({ head: ["pom.xml"], marker: ["pom.xml"] });
  expect(result.synced).toEqual({ dirs: [".github"], files: ["pom.xml"] });
});

test("compares read every page and the commit walk at its page limit is explicitly cut", async () => {
  const fake = routed((path) => {
    if (!path.includes("?per_page=100&page=")) return baseRoute(path);
    const page = Number(new URL(`https://api.github.com/${path}`).searchParams.get("page"));
    return compare(
      page === 2
        ? [commit("head", ["middle"], "fix")]
        : [
            commit("middle", ["marker"], "fix"),
            ...Array.from({ length: 99 }, (_, i) => commit(`side-${i}`, [], "fix")),
          ],
      101,
    );
  });
  const full = await readTemplate(ctx(), new Gh(fake.exec), repos());
  expect(full.compares.marker?.changes.map((c) => c.sha)).toEqual(["head", "middle"]);
  expect(full.reads.find((r) => r.object.endsWith("marker...head"))?.completeness.kind).toBe(
    "complete",
  );

  const commits = Array.from({ length: 1050 }, (_, i) =>
    commit(`commit-${i + 1}`, [i === 0 ? "marker" : `commit-${i}`], `fix: ${i + 1}`),
  );
  const cut = routed((path) => {
    if (!path.includes("?per_page=100&page=")) return baseRoute(path);
    const page = Number(new URL(`https://api.github.com/${path}`).searchParams.get("page"));
    return compare(commits.slice((page - 1) * 100, page * 100), commits.length);
  });
  const partial = await readTemplate(ctx(), new Gh(cut.exec), repos("commit-1050"));
  expect(cut.calls.filter((p) => p.includes("?per_page=100&page="))).toHaveLength(
    TEMPLATE_COMPARE_PAGES,
  );
  expect(
    cut.calls
      .filter((p) => p.includes("?per_page=100&page="))
      .map((p) => Number(new URL(`https://api.github.com/${p}`).searchParams.get("page"))),
  ).toEqual([1, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
  expect(partial.compares.marker?.changes.map((c) => c.sha)).toEqual(
    commits
      .slice(200)
      .reverse()
      .map((c) => c.sha),
  );
  expect(
    partial.reads.find((r) => r.object.endsWith("marker...commit-1050"))?.completeness,
  ).toMatchObject({ kind: "cut", read: 950, total: 1050 });
  const recovered = await readTemplate(
    ctx(),
    new Gh(
      routed((path) =>
        path.includes("?per_page=100&page=")
          ? compare([commit("commit-1050", ["marker"], "fix (#251)")])
          : baseRoute(path),
      ).exec,
    ),
    repos("commit-1050"),
    partial.state,
    partial,
  );
  expect(recovered.compares.marker?.changes.map((c) => c.pr)).toEqual([251]);
  expect(
    recovered.reads.find((r) => r.object.endsWith("marker...commit-1050"))?.completeness.kind,
  ).toBe("complete");
});

test("repeated failed compares retain the previous changes and original observedAt", async () => {
  const good = await readTemplate(ctx(), new Gh(routed(baseRoute).exec), repos());
  const bad = new Gh(routed(() => new Error("offline")).exec);
  const failed = await readTemplate(
    ctx("2026-10-14T18:00:00.000Z"),
    bad,
    repos("next"),
    good.state,
    good,
  );
  const again = await readTemplate(
    ctx("2026-10-15T18:00:00.000Z"),
    bad,
    repos("next"),
    failed.state,
    failed,
  );
  expect(again.compares.marker).toEqual(good.compares.marker);
  expect(again.synced).toEqual(good.synced);
  expect(again.reads.find((r) => r.object.endsWith("marker...next"))).toMatchObject({
    failure: expect.stringContaining("offline"),
    retainedFrom: now,
    observedAt: "2026-10-15T18:00:00.000Z",
  });
});

test("fleet markers and targets are isolated, and missing template heads cause no reads", async () => {
  const fake = routed(baseRoute);
  const input = repos();
  const empty = await readTemplate(ctx(now, []), new Gh(fake.exec), input);
  expect(empty.compares).toEqual({});
  expect(fake.calls.some((p) => p.includes("marker..."))).toBe(false);
  const other = await readTemplate(ctx(), new Gh(fake.exec), input);
  expect(Object.keys(other.compares)).toEqual(["marker"]);
  const before = fake.calls.length;
  expect((await readTemplate(ctx(), new Gh(fake.exec), {})).reads).toEqual([]);
  expect(fake.calls).toHaveLength(before);
});

test("invalid saved state is discarded with failure evidence; capped files are incomplete", async () => {
  const fake = routed((path) =>
    path.includes("/compare/") && !path.includes("?per_page=")
      ? Array.from({ length: 300 }, (_, i) => `file-${i}`)
      : baseRoute(path),
  );
  const result = await readTemplate(ctx(), new Gh(fake.exec), repos(), {
    invalid: { value: "bad" },
  });
  expect(result.reads.find((r) => r.source === "persist")?.failure).toBeTruthy();
  expect(result.reads.find((r) => r.object.startsWith("files:"))?.completeness.kind).toBe("cut");
  const before = fake.calls.length;
  const cached = await readTemplate(
    ctx("2026-10-14T18:00:00.000Z"),
    new Gh(fake.exec),
    repos(),
    result.state,
    result,
  );
  expect(fake.calls).toHaveLength(before);
  expect(cached.reads.find((r) => r.object.startsWith("files:"))).toEqual(
    result.reads.find((r) => r.object.startsWith("files:")),
  );
});

test("discarded state retains prior files and their original observation across failures", async () => {
  const good = await readTemplate(ctx(), new Gh(routed(baseRoute).exec), repos());
  const fake = routed((path) =>
    path.includes("/compare/") && !path.includes("?per_page=")
      ? new Error("files offline")
      : baseRoute(path),
  );
  const failed = await readTemplate(
    ctx("2026-10-14T18:00:00.000Z"),
    new Gh(fake.exec),
    repos(),
    { invalid: null },
    good,
  );
  const again = await readTemplate(
    ctx("2026-10-15T18:00:00.000Z"),
    new Gh(fake.exec),
    repos(),
    failed.state,
    failed,
  );
  expect(again.files).toEqual(good.files);
  expect(again.reads.find((r) => r.object.startsWith("files:"))).toMatchObject({
    failure: expect.stringContaining("files offline"),
    retainedFrom: now,
  });
});

test.each(["source", "object", "reason", "failure"])(
  "saved records reject an empty %s",
  (field) => {
    const record = {
      source: TEMPLATE_REPO,
      object: "compare",
      observedAt: now,
      completeness: { kind: "cut", reason: "limit", read: 1, total: 2 },
      failure: "offline",
    };
    if (field === "reason") record.completeness.reason = "";
    else Object.assign(record, { [field]: "" });
    expect(templateStateSchema.safeParse({ entry: { value: [], record } }).success).toBe(false);
  },
);

test("an early empty page fails explicitly, with no retainedFrom on a cold read", async () => {
  const fake = routed((path) =>
    path.includes("?per_page=100&page=") ? compare([], 1) : baseRoute(path),
  );
  const result = await readTemplate(ctx(), new Gh(fake.exec), repos());
  expect(result.compares).toEqual({});
  expect(result.reads.find((r) => r.object.endsWith("marker...head"))).toMatchObject({
    failure: "Template compare ended before total_commits",
  });
  expect(result.reads.find((r) => r.failure)?.retainedFrom).toBeUndefined();
});

test("pruning keeps reused and refreshed entries and evicts the least recently used", async () => {
  const good = await readTemplate(ctx(), new Gh(routed(baseRoute).exec), repos());
  const used = Object.keys(good.state);
  expect(used).toHaveLength(5);
  const sync = used.find((k) => k.includes("/contents/")) ?? "";
  const failedSync = good.state[sync];
  if (!failedSync) throw new Error("no sync entry");
  const record = { ...failedSync.record, failure: "offline" };
  const stamp = (i: number) => `2026-10-13T19:${String(i).padStart(2, "0")}:00.000Z`;
  const stored = {
    ...good.state,
    [sync]: { ...failedSync, record },
    ...Object.fromEntries(
      Array.from({ length: 45 }, (_, i) => [`old-${i}`, { value: [], record, usedAt: stamp(i) }]),
    ),
    legacy: { value: [], record },
  };
  const fake = routed(baseRoute);
  const later = "2026-10-14T18:00:00.000Z";
  const result = await readTemplate(ctx(later), new Gh(fake.exec), repos(), stored, good);
  expect(fake.calls.filter((p) => !p.includes("/contents/"))).toEqual([]);
  expect(result.reads.find((r) => r.object === sync)).toMatchObject({ observedAt: later });
  const cache = emptyCache();
  cache.template = result.state;
  pruneCache(emptyFacts(), cache, ctx());
  const kept = Object.keys(cacheSchema.parse(JSON.parse(JSON.stringify(cache))).template);
  expect(kept).toHaveLength(40);
  for (const key of used) {
    expect(kept).toContain(key);
    expect(cache.template[key]?.usedAt).toBe(later);
  }
  expect(kept).not.toContain("legacy");
  expect(kept.filter((k) => k.startsWith("old-"))).toEqual(
    Array.from({ length: 35 }, (_, i) => `old-${i + 10}`),
  );
});

test("the newest read's entries stay even when they alone exceed the cap", () => {
  const record = {
    source: TEMPLATE_REPO,
    object: "x",
    observedAt: now,
    completeness: { kind: "complete" as const },
  };
  const cache = emptyCache();
  for (let i = 0; i < 45; i++) cache.template[`live-${i}`] = { value: [], record, usedAt: now };
  cache.template.stale = { value: [], record, usedAt: "2026-10-12T18:00:00.000Z" };
  pruneCache(emptyFacts(), cache, ctx());
  expect(Object.keys(cache.template)).toEqual(Array.from({ length: 45 }, (_, i) => `live-${i}`));
});

test("saved state rejects a malformed recency and loads an entry without one", () => {
  const record = {
    source: TEMPLATE_REPO,
    object: "x",
    observedAt: now,
    completeness: { kind: "complete" },
  };
  expect(templateStateSchema.safeParse({ e: { value: [], record, usedAt: "soon" } }).success).toBe(
    false,
  );
  expect(templateStateSchema.safeParse({ e: { value: [], record } }).success).toBe(true);
});

test("the releases and main past the newest one are read once as first-parent changes", async () => {
  const ranges: Record<string, ReturnType<typeof commit>[]> = {
    "v2.0.0...head": [
      commit("c", ["v2"], "feat: c (#311)"),
      commit("head", ["c"], "docs: d (#314)"),
    ],
    "v1.5.0...v2.0.0": [
      commit("a", ["v1"], "fix: a (#300)"),
      commit("side", ["v1"], "wip"),
      commit("v2", ["a", "side"], "Merge pull request #301 from release\n\nchore: release 2.0.0"),
    ],
    "v1.4.0...v1.5.0": [commit("v1", ["v0"], "chore: release 1.5.0 (#290)")],
  };
  let offline = false;
  const fake = routed((path) => {
    if (path.includes("/tags?")) return ["v1.5.0", "v2.0.0", "v1.4.0"];
    if (path.includes("/git/trees/")) return { truncated: false, paths: [] };
    if (path.includes("/contents/")) return { dirs: [], files: [] };
    const key = path.split("/compare/")[1]?.split("?")[0] ?? "";
    const range = ranges[key];
    if (range && path.includes("?per_page=100&page=")) {
      if (offline) return new Error("range offline");
      return { ...compare(range), base_commit: commit("base", [], "base") };
    }
    if (/^v\d+\.\d/.test(key) && path.includes("page=")) return new Error("range offline");
    if (path.includes("?per_page=100&page=")) return compare();
    if (key === "v2.0.0...head") return { status: "ahead", ahead_by: 2, behind_by: 0 };
    if (/^v\d+\.\d/.test(key)) return { status: "ahead", ahead_by: 1, behind_by: 0 };
    return ["pom.xml"];
  });
  const gh = new Gh(fake.exec);
  const input = repos("head", "marker", "v2.0.0");
  const first = await readTemplate(ctx(), gh, input);
  expect(first.sinceRelease?.map(({ sha, pr }) => [sha, pr])).toEqual([
    ["head", 314],
    ["c", 311],
  ]);
  expect(first.releases?.map(({ tag, changes }) => [tag, changes.map(({ sha }) => sha)])).toEqual([
    ["v2.0.0", ["v2", "a"]],
    ["v1.5.0", ["v1"]],
  ]);
  expect(first.releases?.[0]?.changes[0]).toMatchObject({ title: "chore: release 2.0.0", pr: 301 });
  for (const sha of ["head", "c", "v2", "a"]) expect(first.files?.[sha]).toEqual(["pom.xml"]);
  expect(first.files?.v1).toBeUndefined();
  expect(first.reads.filter(({ failure }) => failure)).toEqual([]);

  const ranged = () =>
    fake.calls.filter((path) =>
      Object.keys(ranges).some((key) => path.includes(key) && path.includes("page=")),
    );
  const before = ranged().length;
  offline = true;
  const second = await readTemplate(ctx("2026-10-14T18:00:00.000Z"), gh, input, first.state, first);
  expect(ranged()).toHaveLength(before);
  expect(second.releases).toEqual(first.releases);
  expect(second.sinceRelease).toEqual(first.sinceRelease);

  const moved = repos("next", "marker", "v2.0.0");
  const third = await readTemplate(
    ctx("2026-10-15T18:00:00.000Z"),
    gh,
    moved,
    second.state,
    second,
  );
  expect(third.sinceRelease).toBeUndefined();
  expect(third.releases).toEqual(first.releases);
});

test("a kept main position never stands in for the range past a moved head", async () => {
  const fake = routed((path) => {
    if (path.includes("/tags?")) return ["v2.0.0", "v1.5.0"];
    if (path.includes("/git/trees/")) return { truncated: false, paths: [] };
    if (path.includes("/contents/")) return { dirs: [], files: [] };
    const key = path.split("/compare/")[1]?.split("?")[0] ?? "";
    const paged = path.includes("?per_page=100&page=");
    if (key === "v2.0.0...v2") return { status: "identical", ahead_by: 0, behind_by: 0 };
    if (key === "v2.0.0...next" && !paged) return new Error("position offline");
    if (key === "v2.0.0...next")
      return {
        ...compare([commit("next", ["v2"], "feat: next (#320)")]),
        base_commit: commit("v2", [], "v2"),
      };
    if (key === "v1.5.0...v2.0.0")
      return {
        ...compare([commit("v2", ["v1"], "chore: release 2.0.0 (#301)")]),
        base_commit: commit("v1", [], "v1"),
      };
    if (paged) return compare();
    if (/^v\d+\.\d/.test(key)) return { status: "ahead", ahead_by: 1, behind_by: 0 };
    return ["pom.xml"];
  });
  const gh = new Gh(fake.exec);
  const first = await readTemplate(ctx(), gh, repos("v2", "marker", "v2.0.0"));
  expect([first.mainAhead, first.sinceRelease]).toEqual([0, []]);
  const second = await readTemplate(
    ctx("2026-10-14T18:00:00.000Z"),
    gh,
    repos("next", "marker", "v2.0.0"),
    first.state,
    first,
  );
  expect(second.mainAhead).toBe(0);
  expect(second.sinceRelease?.map(({ sha }) => sha)).toEqual(["next"]);
});
