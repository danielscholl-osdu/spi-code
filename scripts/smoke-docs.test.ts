// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { modelOutputRedactor } from "../packages/threads/src/redaction.js";
import { designReaders } from "./check-dependents.mjs";
import { docsOnlyParent, isDocs } from "./smoke-docs.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "spi-docs-diff-"));
  directories.push(cwd);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args],
      { cwd, encoding: "utf8" },
    );
  git("init", "--quiet", "--template=");
  const stage = (path: string, content = "seed\n") => {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    git("add", "--", path);
  };
  const commit = () => {
    git("commit", "--quiet", "--no-gpg-sign", "--allow-empty", "-m", "Fixture");
    return git("rev-parse", "HEAD").trim();
  };
  const parentOf = (sha: string) =>
    docsOnlyParent((file, args) => {
      expect(file).toBe("git");
      return git(...args);
    }, sha);
  const symlink = (path: string, target: string) => {
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd,
      input: target,
      encoding: "utf8",
    }).trim();
    git("update-index", "--add", "--cacheinfo", `120000,${blob},${path}`);
  };
  return { git, stage, commit, parentOf, symlink };
}

const PROBE_CASES = [
  ["README.md", true],
  ["CLAUDE.md", true],
  ["docs/install.md", true],
  ["docs/a b ü.md", true],
  ["design/spi-code-design.pdf", true],
  ["design/spi-code-today.html", true],
  ["design/mock/note.md", true],
  ["design/mock/card.png", true],
  ["design/mock/card.svg", true],
  ["design/mock/card.jpg", true],
  ["design/mock/card.webp", true],
  ["src/a.ts", false],
  ["docs/notes/x.mjs", false, "export {};\n"],
  ["docs/release-notes-limits.md", false],
  ["scripts/smoke-docs.mjs", false],
  [".github/workflows/packaged-smoke.yml", false],
  ["package.json", false],
  ["pnpm-lock.yaml", false, "lockfileVersion: '9.0'\n"],
  ["AGENTS.md", false],
  [".agents/rules.md", false],
  [".github/workflows/notes.md", false, "# Workflow notes\n"],
  ["apps/window/src/prompt.md", false, "# Prompt\n"],
  ["apps/window/src/components/place/members-1116.md", false],
  ["packages/host/src/copilot/README.md", false],
  ["scripts/factory-dashboard/README.md", false, "# Docs\n"],
  ["packages/core/README.md", false],
  ["Packages/Core/README.md", false],
  ["DOCS/release-notes-limits.md", false],
  ["apps/window/src/x.MD", false],
  ["README.MD", false, "# Readme\n"],
  ["Design/x.mjs", false, "export {};\n"],
  ["design/new-reader.json", false],
  ["design/tool.mjs", false, "export const answer = 1;\n"],
  ["design/run.sh", false, "#!/usr/bin/env bash\nexit 0\n"],
  ["design/x.test.ts", false, "export {};\n"],
  ["design/spi-code-service-home.html", false],
] as const;

const namedDocs = [
  ...new Set(
    [
      ...execFileSync(
        "git",
        ["grep", "-h", "-E", "`(docs|design)/", "--", "AGENTS.md", "docs/sdlc.md", ".agents"],
        { cwd: root, encoding: "utf8" },
      ).matchAll(/`((?:docs|design)\/[\w./-]+)`/gu),
    ]
      .map((match) => match[1] as string)
      .filter((path) => statSync(join(root, path), { throwIfNoEntry: false })?.isFile()),
  ),
];

function fastImportLine(text: string): string {
  return `data ${Buffer.byteLength(text, "utf8")}\n${text}`;
}

let sharedCwd: string;
const sharedCommits = new Map<string, { sha: string; parent: string }>();

beforeAll(() => {
  sharedCwd = mkdtempSync(join(tmpdir(), "spi-docs-shared-"));
  execFileSync("git", ["init", "--quiet", "--template="], { cwd: sharedCwd, encoding: "utf8" });
  const lines: string[] = [];
  let mark = 1;
  const addPair = (
    ref: string,
    parentFile: [string, string] | undefined,
    childOp: { kind: "write"; path: string; content: string } | { kind: "delete"; path: string },
  ) => {
    const parentMark = mark++;
    lines.push(
      `commit refs/heads/${ref}`,
      `mark :${parentMark}`,
      "committer Fixture <fixture@example.com> 1700000000 +0000",
      fastImportLine("Fixture"),
    );
    if (parentFile) {
      lines.push(`M 100644 inline ${parentFile[0]}`, fastImportLine(parentFile[1]));
    }
    const childMark = mark++;
    lines.push(
      `commit refs/heads/${ref}`,
      `mark :${childMark}`,
      "committer Fixture <fixture@example.com> 1700000001 +0000",
      fastImportLine("Fixture"),
      `from :${parentMark}`,
    );
    if (childOp.kind === "write") {
      lines.push(`M 100644 inline ${childOp.path}`, fastImportLine(childOp.content));
    } else {
      lines.push(`D ${childOp.path}`);
    }
  };
  for (const [index, entry] of PROBE_CASES.entries()) {
    const [path, , addedContent] = entry;
    addPair(`probe-${index}`, addedContent === undefined ? [path, "seed\n"] : undefined, {
      kind: "write",
      path,
      content: addedContent ?? "updated\n",
    });
  }
  for (const [index, path] of namedDocs.entries()) {
    addPair(`del-${index}`, [path, "seed\n"], { kind: "delete", path });
  }
  lines.push("done\n");
  execFileSync("git", ["fast-import", "--quiet", "--done"], {
    cwd: sharedCwd,
    input: lines.join("\n"),
    encoding: "utf8",
  });
  const refs = execFileSync(
    "git",
    ["for-each-ref", "--format=%(refname:short) %(objectname) %(parent)", "refs/heads"],
    { cwd: sharedCwd, encoding: "utf8" },
  );
  for (const line of refs.trim().split("\n")) {
    const [ref, sha, parent] = line.split(" ");
    if (ref && sha && parent) sharedCommits.set(ref, { sha, parent });
  }
});

afterAll(() => {
  rmSync(sharedCwd, { recursive: true, force: true });
});

function sharedParentOf(sha: string) {
  return docsOnlyParent((file, args) => {
    expect(file).toBe("git");
    return execFileSync("git", args, { cwd: sharedCwd, encoding: "utf8" });
  }, sha);
}

describe("docs-only path probes", () => {
  it.each(PROBE_CASES.map((entry, index) => [entry[0], entry[1], entry[2], index] as const))(
    "classifies a change to %s as docs-only = %s",
    (_path, eligible, _addedContent, index) => {
      const pair = sharedCommits.get(`probe-${index}`);
      expect(pair).toBeDefined();
      if (!pair) return;
      expect(sharedParentOf(pair.sha)).toBe(eligible ? pair.parent : undefined);
    },
  );

  it("requires full smoke for a copilot README change that fails the redaction check", () => {
    const path = "packages/host/src/copilot/README.md";
    const repo = fixture();
    const original = readFileSync(join(root, path), "utf8");
    expect(modelOutputRedactor.text(original)).toBe(original);
    repo.stage(path, original);
    repo.commit();
    const updated = `${original}\nGITHUB_TOKEN=${["gh", "p_", "FAKE".repeat(9)].join("")}\n`;
    expect(modelOutputRedactor.text(updated)).not.toBe(updated);
    repo.stage(path, updated);
    expect(repo.parentOf(repo.commit())).toBeUndefined();
  });

  it("classifies an addition with a spaced Unicode Markdown path", () => {
    const repo = fixture();
    const parent = repo.commit();
    repo.stage("docs/a b ü.md");
    expect(repo.parentOf(repo.commit())).toBe(parent);
  });

  it.each([
    ["a root commit", (repo: ReturnType<typeof fixture>) => repo.stage("README.md"), false],
    ["an empty commit", () => {}, true],
    [
      "a mixed code and README commit",
      (repo: ReturnType<typeof fixture>) => {
        repo.stage("README.md");
        repo.stage("src/a.ts");
      },
      true,
    ],
  ] as const)("requires full smoke for %s", (_label, change, hasParent) => {
    const repo = fixture();
    if (hasParent) repo.commit();
    change(repo);
    expect(repo.parentOf(repo.commit())).toBeUndefined();
  });

  it.each([
    ["src/a.ts", "notes.md"],
    ["README.md", "src/b.ts"],
    ["README.md", "notes.md"],
  ])("requires full smoke to rename %s to %s", (before, after) => {
    const repo = fixture();
    repo.stage(before);
    if (after.startsWith("src/")) repo.stage("src/keep.ts");
    repo.commit();
    repo.git("mv", before, after);
    expect(repo.parentOf(repo.commit())).toBeUndefined();
  });

  it.each([
    ["design/link", "../package.json"],
    ["design/link.html", "../package.json"],
    ["notes.md", "src/a.ts"],
  ])("requires full smoke to add a symlink %s", (path, target) => {
    const repo = fixture();
    repo.commit();
    repo.symlink(path, target);
    expect(repo.parentOf(repo.commit())).toBeUndefined();
  });

  it("requires full smoke to add a gitlink under design", () => {
    const repo = fixture();
    const parent = repo.commit();
    repo.git("update-index", "--add", "--cacheinfo", `160000,${parent},design/link.html`);
    expect(repo.parentOf(repo.commit())).toBeUndefined();
  });

  it("requires full smoke to change the mode of README.md", () => {
    const repo = fixture();
    repo.stage("README.md");
    repo.commit();
    repo.git("update-index", "--chmod=+x", "README.md");
    expect(repo.parentOf(repo.commit())).toBeUndefined();
  });

  it("requires full smoke when a merge introduces code from its second parent", () => {
    const repo = fixture();
    const parent = repo.commit();
    repo.git("switch", "-c", "side");
    repo.stage("src/a.ts");
    repo.commit();
    repo.git("switch", "--detach", parent);
    repo.stage("README.md");
    repo.commit();
    repo.git("merge", "--no-ff", "--no-edit", "--no-gpg-sign", "side");
    expect(repo.parentOf(repo.git("rev-parse", "HEAD").trim())).toBeUndefined();
  });
});

it.each(namedDocs.map((path, index) => [path, index] as const))(
  "requires full smoke to delete the process doc input %s",
  (_path, index) => {
    const pair = sharedCommits.get(`del-${index}`);
    expect(pair).toBeDefined();
    if (!pair) return;
    expect(sharedParentOf(pair.sha)).toBeUndefined();
  },
);

it("gates every docs or design input read by workspace code and scripts", () => {
  const sources = execFileSync(
    "git",
    [
      "grep",
      "-l",
      "-z",
      "-I",
      "-E",
      "(docs|design)(/|[\"'])",
      "--",
      "apps",
      "packages",
      "scripts",
      ".github",
      ":!*.md",
      ":!*.json",
      ":!*.jsonl",
      ":!scripts/smoke-docs.mjs",
      ":!scripts/smoke-docs.test.ts",
      ":!scripts/release-preflight.test.ts",
    ],
    { cwd: root, encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  const inputs = new Set(designReaders(root).keys());
  const addInput = (path: string) => {
    if (statSync(join(root, path), { throwIfNoEntry: false })?.isFile()) inputs.add(path);
  };
  for (const source of sources) {
    const contents = readFileSync(join(root, source), "utf8");
    for (const [, path] of contents.matchAll(/["'](?:\.\.\/)*((?:docs|design)\/[\w./ -]+)["']/gu)) {
      if (path) addInput(path);
    }
    for (const [call] of contents.matchAll(
      /\b(?:join|resolve)\([^)]*?["'](?:docs|design)["'](?:\s*,\s*["'][\w./ -]+["'])+/gu,
    )) {
      const parts = [...call.matchAll(/["']([\w./ -]+)["']/gu)].map((match) => match[1]);
      const start = parts.findIndex((part) => part === "docs" || part === "design");
      addInput(parts.slice(start).join("/"));
    }
  }
  const smokeViews = readFileSync(join(root, "apps/desktop/src/smoke-views.ts"), "utf8");
  const siblingInputs = [
    ...smokeViews.matchAll(/readFileSync\(join\(dirname\(designPath\), "([^"]+)"\)\)/gu),
  ];
  expect(siblingInputs.length).toBeGreaterThan(0);
  for (const [, name] of siblingInputs) inputs.add(`design/${name}`);
  expect([...inputs].filter(isDocs).sort()).toEqual([]);
});
