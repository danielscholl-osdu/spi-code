// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { allowed, checkSyncDeletes, syncRecursiveDeletes } from "./check-sync-delete.mjs";

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("synchronous recursive deletes", () => {
  it.each([
    ["rmSync with recursive", "rmSync(dir, { recursive: true, force: true });"],
    ["rmdirSync with recursive", "rmdirSync(dir, { recursive: true });"],
    ["a namespace call", "fs.rmSync(dir, { force: true, recursive: true });"],
    ["an alias", 'import { rmSync as remove } from "node:fs";\nremove(dir, { recursive: true });'],
    ["a destructured alias", "const { rmSync: remove } = fs;\nremove(dir, { recursive: true });"],
    ["a shorthand", "rmSync(dir, { recursive });"],
    ["a quoted key", 'rmSync(dir, { "recursive": true });'],
    ["options it cannot read", "rmSync(dir, options);"],
    ["a spread", "rmSync(dir, { ...options });"],
    ["a computed key", "rmSync(dir, { [key]: true });"],
    [
      "a call over lines",
      "rmSync(\n  join(root, `a$" + "{b}`),\n  {\n    recursive: true,\n  },\n);",
    ],
    ["a comment inside the options", "rmSync(home, { recursive /* c */: true });"],
    ["a comment before the key", "rmSync(home, { /* c */ recursive: true });"],
    ["computed access", 'fs["rmSync"](home, { recursive: true });'],
    ["computed access with a template", "fs[`rmdirSync`](home, { recursive: true });"],
    [
      "computed access through a constant",
      'const name = "rmSync";\nfs[name](home, { recursive: true });',
    ],
    ["a same-file alias", "const remove = fs.rmSync;\nremove(home, { recursive: true });"],
    ["an alias of an alias", "const a = fs.rmSync;\nconst b = a;\nb(home, { recursive: true });"],
    [
      "an alias assigned later",
      "let remove;\nremove = fs.rmdirSync;\nremove(home, { recursive: true });",
    ],
    [
      "an alias used before it is declared",
      "go(home, { recursive: true });\nconst go = fs.rmSync;",
    ],
    [
      "a destructured binding",
      'const { rmSync } = require("node:fs");\nrmSync(home, { recursive: true });',
    ],
    [
      "a computed destructured key",
      'const { ["rmSync"]: remove } = fs;\nremove(home, { recursive: true });',
    ],
    ["a bound alias", "const remove = fs.rmSync.bind(fs);\nremove(home, { recursive: true });"],
    ["call", "fs.rmSync.call(fs, home, { recursive: true });"],
    ["apply", "fs.rmSync.apply(fs, args);"],
    ["a comma callee", "(0, fs.rmSync)(home, { recursive: true });"],
    ["a non-null callee", "fs.rmSync!(home, { recursive: true });"],
    ["spread arguments", "rmSync(...args);"],
    ["spread options", "rmSync(home, ...rest);"],
    ["a reference passed on", "homes.forEach(fs.rmSync);"],
    ["a recursive value it cannot read", "rmSync(home, { recursive: deep });"],
    ["a getter", "rmSync(home, { get recursive() { return true; } });"],
  ])("finds %s", (_name, source) => {
    expect(syncRecursiveDeletes(`// header\n${source}\n`)).toHaveLength(1);
  });

  it.each([
    ["a file delete", "rmSync(file);"],
    ["a forced file delete", "rmSync(file, { force: true });"],
    ["recursive off", "rmSync(dir, { recursive: false });"],
    ["async rm", "await rm(dir, { recursive: true, force: true });"],
    ["promises rm", "await fs.promises.rm(dir, { recursive: true });"],
    ["a line comment", "// rmSync(dir, { recursive: true });"],
    ["a block comment", "/* rmSync(dir, { recursive: true }); */"],
    ["a string", 'const text = "rmSync(dir, { recursive: true })";'],
    ["a template's text", "const text = `rmSync(dir, { recursive: true }) $" + "{name}`;"],
    ["a longer name", "myrmSync(dir, { recursive: true });"],
    ["an unlink", "unlinkSync(link);"],
    ["recursive off behind a comment", "rmSync(dir, { recursive /* true */: false });"],
    ["a commented-out key", "rmSync(file, { force: true /* , recursive: true */ });"],
    ["an async alias", "const remove = fs.rm;\nawait remove(dir, { recursive: true });"],
    ["a name in a string", 'vi.spyOn(fs, "rmSync");'],
    ["computed access to another name", 'fs["rm"](dir, { recursive: true });'],
    ["the declaration itself", "function rmSync(path: string) {}"],
    ["a comma callee without options", "(0, fs.rmSync)(file);"],
  ])("passes %s", (_name, source) => {
    expect(syncRecursiveDeletes(`${source}\n`)).toEqual([]);
  });

  it("reports the line of each delete", () => {
    expect(
      syncRecursiveDeletes(
        "const a = 1;\nrmSync(a, { recursive: true });\nrmSync(a);\nrmdirSync(a, { recursive: true });\n",
      ),
    ).toEqual([2, 4]);
  });

  it("passes this repository, and names why for each allowed file", () => {
    expect(checkSyncDeletes(repository)).toEqual([]);
    for (const { count, why } of Object.values(allowed)) {
      expect(count).toBeGreaterThan(0);
      expect(why.length).toBeGreaterThan(20);
    }
  });

  it("fails on a planted delete, an extra one in an allowed file, and a stale allowance", async () => {
    const root = await mkdtemp(join(tmpdir(), "spi-code-sync-delete-"));
    directories.push(root);
    execFileSync("git", ["init", "--quiet", root]);
    const plant = async (file: string, source: string) => {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), source);
    };
    const recursiveDelete =
      'import { rmSync } from "node:fs";\nrmSync(home, { recursive: true });\n';
    await plant("packages/host/src/copilot/planted.ts", recursiveDelete);
    await plant("apps/desktop/src/planted.mjs", recursiveDelete);
    await plant("apps/desktop/src/smoke-launch.ts", recursiveDelete + recursiveDelete);
    await plant("scripts/outside.ts", recursiveDelete);
    await plant("packages/core/src/outside.ts", recursiveDelete);
    const failures = checkSyncDeletes(root);
    expect(failures).toEqual(
      expect.arrayContaining([
        "apps/desktop/src/planted.mjs:2",
        "packages/host/src/copilot/planted.ts:2",
        "apps/desktop/src/smoke-launch.ts:2",
        "apps/desktop/src/smoke-launch.ts:4",
        "apps/desktop/src/smoke-launch.ts: allowed 1, found 2",
        "packages/host/src/sandbox/probe.ts: allowed 1, found 0",
      ]),
    );
    expect(failures.filter((failure) => failure.includes("outside"))).toEqual([]);
  });

  it("exits non-zero and names a planted delete from the command line", async () => {
    const root = await mkdtemp(join(tmpdir(), "spi-code-sync-delete-cli-"));
    directories.push(root);
    execFileSync("git", ["init", "--quiet", root]);
    await mkdir(join(root, "packages/host/src"), { recursive: true });
    await writeFile(join(root, "packages/host/src/planted.ts"), "rmSync(home, options);\n");
    const script = join(repository, "scripts/check-sync-delete.mjs");
    expect(() => execFileSync(process.execPath, [script], { cwd: root, stdio: "pipe" })).toThrow(
      /packages\/host\/src\/planted\.ts:1/,
    );
  });
});
