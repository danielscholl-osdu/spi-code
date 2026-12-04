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
const imports = 'import { rmSync, rmdirSync } from "node:fs";\n';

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
    ["a renamed import", 'import { rmSync as remove } from "node:fs";\nremove(dir);'],
    ["a destructured alias", "const { rmSync: remove } = fs;\nremove(dir);"],
    ["a shorthand", "rmSync(dir, { recursive });"],
    ["a shorthand that is not recursive", "rmSync(file, { force });"],
    ["a quoted key", 'rmSync(dir, { "recursive": true });'],
    ["options it cannot read", "rmSync(dir, options);"],
    ["options in a variable with no recursive key", "const o = { force: true };\nrmSync(file, o);"],
    ["undefined options", "rmSync(file, undefined);"],
    ["a spread", "rmSync(dir, { ...options });"],
    ["a computed key", "rmSync(dir, { [key]: true });"],
    [
      "a call over lines",
      "rmSync(\n  join(root, `a$" + "{b}`),\n  {\n    recursive: true,\n  },\n);",
    ],
    ["a comment inside the options", "rmSync(home, { recursive /* c */: true });"],
    ["a comment before the key", "rmSync(home, { /* c */ recursive: true });"],
    ["computed access", 'fs["rmSync"](file);'],
    ["computed access with a template", "fs[`rmdirSync`](file);"],
    [
      "computed access behind a shadowed constant",
      'import * as fs from "node:fs";\nfunction a() { const name = "rm"; }\nfunction b(name: string) { fs[name](home, { recursive: true }); }',
    ],
    ["computed access on a default import", 'import fs from "fs";\nfs[name](file);'],
    ["computed access on require", 'require("node:fs")[name](file);'],
    [
      "computed access on an fs variable",
      'const fs = require("original-fs");\nfs["rm" + "Sync"](file);',
    ],
    [
      "computed access on an awaited import",
      'const fs = await import("node:fs");\nfs[name](file);',
    ],
    ["a same-file alias", "const remove = fs.rmSync;\nremove(home);"],
    ["an alias used before it is declared", "go(home);\nconst go = fs.rmSync;"],
    ["an alias assigned later", "let remove;\nremove = fs.rmdirSync;\nremove(home);"],
    ["a destructured binding", 'const { rmSync } = require("node:fs");\nrmSync(file);'],
    ["a computed destructured key", 'const { ["rmSync"]: remove } = fs;\nremove(home);'],
    [
      "a destructured key it cannot read",
      'const { [name]: remove } = require("fs");\nremove(home);',
    ],
    ["a destructured assignment", "let remove;\n({ rmSync: remove } = fs);\nremove(home);"],
    ["a nested destructured assignment", "let remove;\n[{ rmdirSync: remove }] = [fs];"],
    [
      "a destructured assignment with a key it cannot read",
      'import * as fs from "node:fs";\nlet remove;\n({ [name]: remove } = fs);',
    ],
    ["a bound alias", "const remove = fs.rmSync.bind(fs);\nremove(home);"],
    [
      "bind with bound arguments",
      "const go = fs.rmSync.bind(fs, home, { recursive: true });\ngo();",
    ],
    ["call", "fs.rmSync.call(fs, file);"],
    ["call with a spread", "fs.rmSync.call(...args);"],
    ["apply", "fs.rmSync.apply(fs, [file]);"],
    ["apply with a spread", "fs.rmSync.apply(...[fs, [home, { recursive: true }]]);"],
    ["a comma callee", "(0, fs.rmSync)(file);"],
    ["a parenthesized callee", "(rmSync)(file);"],
    ["a non-null callee", "fs.rmSync!(file);"],
    ["an optional call", "fs.rmSync?.(file);"],
    ["an optional member", "fs?.rmSync(file);"],
    ["spread arguments", "rmSync(...args);"],
    ["spread options", "rmSync(home, ...rest);"],
    ["a reference passed on", "homes.forEach(fs.rmSync);"],
    ["a reference in an object", "const ops = { rmSync };"],
    ["a re-export", 'export { rmSync } from "node:fs";'],
    ["an import-equals alias", "import remove = fs.rmSync;"],
    ["a recursive value it cannot read", "rmSync(home, { recursive: deep });"],
    ["a getter", "rmSync(home, { get recursive() { return true; } });"],
    ["Reflect.get", 'Reflect.get(fs, "rmSync")(home, { recursive: true });'],
    [
      "a descriptor lookup",
      'Object.getOwnPropertyDescriptor(fs, "rmdirSync").value(home, { recursive: true });',
    ],
    ["a name in a string passed on", 'vi.spyOn(fs, "rmSync");'],
    ["a name in a string it keeps", 'const names = ["rmSync"];'],
    ["a name in a template", "const name = `rmdirSync`;"],
    ["a name in a literal type", 'type Remove = Pick<typeof fs, "rmSync">;'],
    ["a key in an object it builds", "const mock = { rmSync: vi.fn() };"],
    ["a quoted key in an object it builds", 'const mock = { "rmdirSync": vi.fn() };'],
    ["a computed key in an object it builds", 'const mock = { ["rmSync"]: vi.fn() };'],
    ["a class member", "class Fake { rmSync() {} }"],
    ["a type query", "type Remove = typeof rmSync;"],
    ["a type query on fs", "type Remove = typeof fs.rmSync;"],
    ["a property read", "const arity = fs.rmSync.length;"],
    ["a property assigned", "fs.rmSync = () => {};"],
    ["a local function", "function rmSync(path: string) {}"],
    ["a local constant", "const rmdirSync = (path: string) => {};"],
    ["a parameter", "const go = (rmSync: Remove) => {};"],
    ["an import from another module", 'import { rmSync } from "./fake";'],
    [
      "an import of another name under the name",
      'import { rm as rmSync2, rmSync as rm } from "fs";',
    ],
    ["a default import named for it", 'import rmSync from "node:fs";'],
    ["a namespace import named for it", 'import * as rmdirSync from "node:fs";'],
    ["a __proto__ key", "rmSync(home, { __proto__: deep });"],
    ["a quoted __proto__ key", 'rmSync(home, { "__proto__": deep });'],
    ["a computed __proto__ key", 'rmSync(home, { ["__proto__"]: deep });'],
    ["a __proto__ key and no recursive key", "fs.rmSync(file, { __proto__: null, force: true });"],
    ["spread options in the object", "rmSync(home, { recursive: false, ...deep });"],
  ])("finds %s", (_name, source) => {
    expect(syncRecursiveDeletes(`${imports}${source}\n`)).toHaveLength(1);
  });

  it.each([
    ["a bare call with no import", "rmSync(file);\n", ".ts"],
    ["a bare call to a local function", "function rmSync(path) {}\nrmSync(file);\n", ".js"],
    [
      "a bare call through with",
      'const fs = require("node:fs");\nwith (fs) { rmSync(file); }\n',
      ".cjs",
    ],
    [
      "a recursive bare call through with",
      'const fs = require("fs");\nwith (fs) { rmdirSync(home, { recursive: true }); }\n',
      ".js",
    ],
    [
      "a bare call with only the other import",
      'import { rmSync } from "fs";\nrmdirSync(dir);\n',
      ".ts",
    ],
    [
      "computed access through a constant",
      'import * as fs from "node:fs";\nconst name = "rmSync";\nfs[name](home, { recursive: true });\n',
      ".ts",
    ],
    ["a shorthand destructured assignment", "let rmSync;\n({ rmSync } = fs);\n", ".ts"],
  ])("finds %s", (_name, source, extension) => {
    expect(syncRecursiveDeletes(source, extension).length).toBeGreaterThan(0);
  });

  it("finds each occurrence of the names in a label", () => {
    expect(syncRecursiveDeletes("rmSync: for (;;) break rmSync;\n")).toEqual([1, 1]);
  });

  it.each([
    ["a file delete", "rmSync(file);"],
    ["a forced file delete", "rmSync(file, { force: true });"],
    ["recursive off", "rmSync(dir, { recursive: false });"],
    [
      "a named import",
      'import { rmSync, rmdirSync } from "node:fs";\nrmSync(file);\nrmdirSync(dir);',
    ],
    [
      "a namespace import",
      'import * as fs from "node:fs";\nfs.rmSync(file, { force: true, maxRetries: 3, recursive: false });',
    ],
    ["a require", 'const fs = require("fs");\nfs.rmdirSync(dir, { "maxRetries": 2 });'],
    ["options with a type", "rmSync(file, { force: true } satisfies RmOptions);"],
    ["a computed literal key", 'rmSync(file, { ["recursive"]: false });'],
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
    [
      "computed access to another name",
      'import * as fs from "node:fs";\nfs["readFileSync"](file);',
    ],
    ["computed access on another object", "table[name](file);"],
    ["a key in an object it builds", "const mock = { remove: vi.fn(), [name]: 1 };"],
    ["a call on another object", "fake.rmSync(file, { force: true });"],
    [
      "an import that keeps its name",
      'import { rmSync as rmSync } from "original-fs";\nrmSync(file);',
    ],
    ["a bare call through with and the import", "with (fs) { rmSync(file); }"],
    ["a string that holds more than the name", 'throw new Error("rmSync failed");'],
  ])("passes %s", (_name, source) => {
    expect(syncRecursiveDeletes(`${imports}${source}\n`)).toEqual([]);
  });

  it("refuses a file with a syntax error and names the line", () => {
    expect(() => syncRecursiveDeletes("rmSync(home, { recursive: true );\n")).toThrow(
      /syntax error: line 1: /,
    );
    expect(() =>
      syncRecursiveDeletes("const x = 1;\nfs.rmSync(home, { recursive: true }\n"),
    ).toThrow(/syntax error: line 3: /);
    expect(() => syncRecursiveDeletes("let a: number = 1;\n", ".js")).toThrow(/syntax error/);
  });

  it("reports the line of each delete", () => {
    expect(
      syncRecursiveDeletes(
        `${imports}const a = 1;\nrmSync(a, { recursive: true });\nrmSync(a);\nrmdirSync(a, { recursive: true });\n`,
      ),
    ).toEqual([3, 5]);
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
    await plant("packages/host/src/broken.ts", "rmSync(home, { recursive: true );\n");
    const failures = checkSyncDeletes(root);
    expect(failures).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^packages\/host\/src\/broken\.ts: syntax error, line 1: /),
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
    await writeFile(join(root, "packages/host/src/broken.mjs"), "rmSync(home, {\n");
    const script = join(repository, "scripts/check-sync-delete.mjs");
    expect(() => execFileSync(process.execPath, [script], { cwd: root, stdio: "pipe" })).toThrow(
      /packages\/host\/src\/broken\.mjs: syntax error, line \d+: [\s\S]*packages\/host\/src\/planted\.ts:1/,
    );
  });
});
