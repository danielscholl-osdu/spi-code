// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import config from "../vitest.config.js";
import {
  designReaders,
  diskReaders,
  extraTestFiles,
  restProjects,
  watchFixtureReaders,
  wholeProjects,
  workspaceDependencies,
} from "./check-dependents.mjs";
import { configuredProjects } from "./vitest-projects.mjs";

const dependencies = workspaceDependencies(fileURLToPath(new URL("..", import.meta.url)));

it("reads which workspace packages depend on which", () => {
  expect(dependencies.get("packages/host")).toEqual(
    expect.arrayContaining(["packages/contracts", "packages/core", "packages/tools"]),
  );
  expect(dependencies.get("packages/contracts")).toEqual([]);
});

it("runs whole every package that depends, directly or not, on a changed one", () => {
  expect(wholeProjects(["packages/core/test/releases.test.ts"], dependencies)).toEqual([
    "apps/desktop",
    "packages/host",
  ]);
  expect(wholeProjects(["packages/contracts/src/watch/today.test.ts"], dependencies)).toEqual([
    "apps/desktop",
    "apps/window",
    "packages/core",
    "packages/host",
    "packages/tools",
  ]);
});

it("runs a dependent whole even when it has changes of its own", () => {
  expect(
    wholeProjects(
      ["packages/core/README.md", "packages/host/src/watch/project.test.ts"],
      dependencies,
    ),
  ).toEqual(["apps/desktop", "packages/host"]);
});

it("runs nothing whole for a change no other package depends on", () => {
  expect(wholeProjects(["apps/window/src/views/today/Band.tsx"], dependencies)).toEqual([]);
  expect(wholeProjects(["scripts/rib-oracle.ts", "docs/sdlc.md"], dependencies)).toEqual([]);
});

it("runs the script tests whole when a script that is not TypeScript changes", () => {
  expect(wholeProjects(["scripts/check"], dependencies)).toEqual(["scripts"]);
  expect(wholeProjects(["scripts/package.mjs"], dependencies)).toEqual(["scripts"]);
});

it("runs every package and the script tests whole when a fixture changes", () => {
  expect(wholeProjects(["fixtures/rib-59d6895/oracle/lines.json"], dependencies)).toEqual(
    [...dependencies.keys(), "scripts"].sort(),
  );
});

it("runs every package and the script tests whole when generator scripts, lockfile or base config change", () => {
  for (const path of [
    "packages/host/test/tsconfig.json",
    "pnpm-lock.yaml",
    "scripts/watch-.mjs",
    "scripts/watch-extra.mjs",
    "scripts/watch-generated.mjs",
    "scripts/watch-inputs.mjs",
    "scripts/watch-snapshot.mjs",
    "tsconfig.base.json",
  ]) {
    expect(wholeProjects([path], dependencies), path).toEqual(
      [...dependencies.keys(), "scripts"].sort(),
    );
  }
});

it("narrows workspace generator inputs to dependents, the window and watch-fixture readers", () => {
  for (const path of [
    "packages/core/src/brief/places.ts",
    "packages/core/package.json",
    "packages/core/test/fixtures/rib-59d6895/facts.json",
  ]) {
    const whole = wholeProjects([path], dependencies);
    expect(whole, path).toEqual(["apps/desktop", "apps/window", "packages/host"]);
    const extra = extraTestFiles([path], whole);
    expect(extra, path).toEqual(
      expect.arrayContaining([
        "packages/contracts/src/watch/snapshot.test.ts",
        "packages/contracts/src/watch/today.test.ts",
        "packages/core/test/readings.test.ts",
        "packages/core/test/today-lines.test.ts",
        "scripts/land-generated.test.ts",
        "scripts/watch-generated.test.ts",
      ]),
    );
    expect(extra, path).not.toContain("scripts/release-preflight.test.ts");
    expect(extra, path).not.toContain("scripts/smoke-docs.test.ts");
    if (path !== "packages/core/package.json") {
      expect(extra, path).not.toContain("scripts/check-quick.test.ts");
    }
    expect(
      extra.filter((file) => file.startsWith("apps/window/")),
      path,
    ).toEqual([]);
  }
  for (const path of [
    "packages/host/src/watch/project.ts",
    "packages/host/test/watch/snapshot-fixture.ts",
  ]) {
    const whole = wholeProjects([path], dependencies);
    expect(whole, path).toEqual(["apps/desktop", "apps/window"]);
    const extra = extraTestFiles([path], whole);
    expect(extra, path).toEqual(
      expect.arrayContaining([
        "packages/contracts/src/watch/today.test.ts",
        "packages/core/test/readings.test.ts",
        "packages/host/src/watch/snapshot-1106.test.ts",
        "scripts/land-generated.test.ts",
        "scripts/watch-generated.test.ts",
      ]),
    );
    expect(extra, path).not.toContain("packages/host/src/scopes/git.test.ts");
    expect(extra, path).not.toContain("scripts/check-quick.test.ts");
  }
});

it("selects disk-reading tests for changed CSS, source, doc and workflow files", () => {
  const css = ["apps/window/src/views/today/today.css"];
  expect(wholeProjects(css, dependencies)).toEqual([]);
  expect(extraTestFiles(css, [])).toEqual(
    expect.arrayContaining([
      "apps/window/src/app/layout.test.tsx",
      "apps/window/src/app/time-sources.test.ts",
      "apps/window/src/views/today/upstream-boundary.test.tsx",
      "packages/contracts/src/import-boundary.test.ts",
      "scripts/workspace-imports.test.ts",
    ]),
  );
  expect(extraTestFiles(css, [])).not.toContain("scripts/package-mac.test.ts");

  expect(extraTestFiles(["apps/window/src/theme/tokens.css"], [])).toEqual(
    expect.arrayContaining([
      "apps/window/src/components/resize/PaneSeparator.test.tsx",
      "apps/window/src/theme/palette.test.ts",
      "apps/window/src/views/today/upstream-boundary.test.tsx",
    ]),
  );
  expect(extraTestFiles(["apps/window/src/style.css"], [])).toContain(
    "apps/desktop/src/window-chrome.test.ts",
  );
  expect(extraTestFiles(["docs/sdlc.md"], [])).toEqual(
    expect.arrayContaining(["scripts/process-docs.test.ts", "scripts/smoke-docs.test.ts"]),
  );
  expect(extraTestFiles([".github/workflows/packaged-smoke.yml"], [])).toEqual(
    expect.arrayContaining(["scripts/workflows.test.ts", "scripts/check-quick.test.ts"]),
  );
  expect(extraTestFiles(["packages/core/src/notes.ts"], ["apps/desktop", "packages/host"])).toEqual(
    expect.arrayContaining([
      "packages/contracts/src/import-boundary.test.ts",
      "packages/core/src/dependencies.test.ts",
      "packages/core/test/context-boundary.test.ts",
      "scripts/workspace-imports.test.ts",
    ]),
  );
  expect(extraTestFiles(["packages/threads/src/new-unimported.ts"], [])).toEqual(
    expect.arrayContaining([
      "packages/contracts/src/import-boundary.test.ts",
      "packages/threads/src/import-boundary.test.ts",
      "scripts/workspace-imports.test.ts",
    ]),
  );
  expect(watchFixtureReaders(fileURLToPath(new URL("..", import.meta.url))).length).toBeGreaterThan(
    50,
  );
  expect(diskReaders(fileURLToPath(new URL("..", import.meta.url))).size).toBeGreaterThan(15);
});

it("selects the test that pins the core tarball for every change that goes into it", () => {
  const select = (path: string, whole: string[] = []) =>
    extraTestFiles([path], whole, () => false, new Map(), []);
  const pack = ["packages/core/test/pack.test.ts"];
  expect(select("packages/core/src/forge.ts")).toEqual(pack);
  expect(select("packages/core/README.md")).toEqual(pack);
  expect(select("packages/core/scripts/pack.mjs")).toEqual(pack);
  expect(select("packages/core/src/forge.test.ts")).toEqual([]);
  expect(select("packages/core/test/repos.test.ts")).toEqual([]);
  expect(select("packages/core/src/forge.ts", ["packages/core"])).toEqual([]);
});

it("keeps direct disk readers matchable when their target file is deleted", () => {
  const root = mkdtempSync(join(tmpdir(), "disk-readers-deleted-"));
  try {
    mkdirSync(join(root, "docs"), { recursive: true });
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "docs/release-notes-limits.md"), "limits\n");
    writeFileSync(
      join(root, "scripts/release-notes.test.ts"),
      'import { readFileSync } from "node:fs";\nreadFileSync("../docs/release-notes-limits.md", "utf8");\n',
    );
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=f@example.test", "commit", "-q", "-m", "base"],
      { cwd: root },
    );
    // Uncommitted working-tree deletion:
    rmSync(join(root, "docs/release-notes-limits.md"));
    expect(
      extraTestFiles(
        ["docs/release-notes-limits.md"],
        [],
        () => false,
        diskReaders(root, ["docs/release-notes-limits.md"]),
        [],
      ),
    ).toEqual(["scripts/release-notes.test.ts"]);
    // Committed deletion (gone from git ls-files too):
    execFileSync("git", ["rm", "-q", "docs/release-notes-limits.md"], { cwd: root });
    execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=f@example.test", "commit", "-q", "-m", "rm"],
      { cwd: root },
    );
    expect(
      extraTestFiles(
        ["docs/release-notes-limits.md"],
        [],
        () => false,
        diskReaders(root, ["docs/release-notes-limits.md"]),
        [],
      ),
    ).toEqual(["scripts/release-notes.test.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("runs only the dependents of a package file the watch fixture generator neither loads nor reads", () => {
  for (const path of ["packages/tools/src/git/installer.ts", "packages/tools/package.json"])
    expect(wholeProjects([path], dependencies), path).toEqual(["apps/desktop", "packages/host"]);
  for (const path of [
    "packages/host/src/copilot/runtime.ts",
    "packages/host/src/setup/signin.ts",
    "packages/host/src/watch/README.md",
    "packages/host/src/watch/project.test.ts",
  ])
    expect(wholeProjects([path], dependencies), path).toEqual(["apps/desktop"]);
});

it("runs whole the projects whose tests read a changed design page, and no other", () => {
  expect(wholeProjects(["design/spi-code-visual-design.html"], dependencies)).toEqual([
    "apps/window",
  ]);
  expect(wholeProjects(["design/spi-code-prd.md"], dependencies)).toEqual(["packages/host"]);
});

it("runs nothing whole for a design page no test reads", () => {
  expect(wholeProjects(["design/spi-code-window-layout.html"], dependencies)).toEqual([]);
});

it("leaves to the import-following run every project that does not run whole", () => {
  const whole = wholeProjects(["packages/core/README.md"], dependencies);
  const rest = restProjects(whole, dependencies);

  expect(rest).toEqual([
    "apps/window",
    "packages/contracts",
    "packages/core",
    "packages/threads",
    "packages/tools",
    "scripts",
  ]);
  expect(rest.filter((project) => whole.includes(project))).toEqual([]);
  expect(
    restProjects(wholeProjects(["fixtures/watch/snapshot-calm.json"], dependencies), dependencies),
  ).toEqual([]);
});

it("knows every project vitest is configured with, so none is left out of both runs", () => {
  const configured = configuredProjects(config.test?.projects).map((project) => project.name);

  expect([...dependencies.keys(), "scripts"].sort()).toEqual([...configured].sort());
});

it("skips a test the working tree deleted but the index still lists", () => {
  const root = mkdtempSync(join(tmpdir(), "design-readers-"));
  try {
    mkdirSync(join(root, "apps/window"), { recursive: true });
    writeFileSync(join(root, "apps/window/gone.test.ts"), 'read("design/page.html");\n');
    writeFileSync(join(root, "apps/window/kept.test.ts"), 'read("design/other.html");\n');
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    rmSync(join(root, "apps/window/gone.test.ts"));
    expect(designReaders(root)).toEqual(new Map([["design/other.html", ["apps/window"]]]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
