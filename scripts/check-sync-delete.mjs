// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SyntaxKind } from "typescript/unstable/ast";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import { API } from "typescript/unstable/sync";

// Electron 44 (Node 24) rmSync with recursive follows a Windows junction and empties its target,
// and the thread runtime's home links into the user's real %LOCALAPPDATA%\Packages. Async rm, and
// a plain unlink of the link, do not follow it.
//
// The rule reads each file's syntax tree. It finds rmSync and rmdirSync by name, by computed
// access with a string or a same-file string constant, through same-file aliases, destructuring,
// imports, bind, call and apply, and it counts a delete whose options it cannot read. It does not
// follow an alias made in another file, async fs.promises.rm (allowed by design), rimraf, or a
// shell delete.
export const roots = ["apps/desktop/src/", "packages/host/src/"];
const extensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const deletes = new Set(["rmSync", "rmdirSync"]);

/**
 * Each file allowed to keep synchronous recursive deletes, how many, and why none of them can
 * reach the Packages link.
 * @type {Record<string, { count: number, why: string }>}
 */
export const allowed = {
  "apps/desktop/src/smoke-launch.ts": {
    count: 1,
    why: "runs under Node 26 from scripts/package.mjs and is left out of the packaged app, and Node 26's rmSync removes a link, not its target; the app it smokes runs the stub model, which opens no confined thread, so its user-data folder never holds the link",
  },
  "packages/host/src/sandbox/probe.ts": {
    count: 1,
    why: "the Seatbelt probe refuses to run off macOS, where rmSync removes a link and not its target",
  },
  ...Object.fromEntries(
    [
      ["apps/desktop/src/lifecycle.test.ts", 5],
      ["apps/desktop/src/smoke-runtime-report.test.ts", 1],
      ["apps/desktop/src/start.test.ts", 1],
      ["apps/desktop/src/supervisor.test.ts", 3],
      ["packages/host/src/inspect/resolve.test.ts", 1],
      ["packages/host/src/main-store.test.ts", 1],
      ["packages/host/src/main.test.ts", 1],
      ["packages/host/src/process/routes.test.ts", 1],
      ["packages/host/src/sandbox/seatbelt.test.ts", 1],
      ["packages/host/src/setup/service.test.ts", 2],
      ["packages/host/src/store/leases.test.ts", 1],
      ["packages/host/src/store/migrations.test.ts", 1],
      ["packages/host/src/store/open.test.ts", 1],
      ["packages/host/src/store/snapshots.test.ts", 1],
      ["packages/host/src/store/store.test.ts", 1],
      ["packages/host/src/sweep/freshness.test.ts", 1],
      ["packages/host/src/sweep/release-freshness.test.ts", 1],
      ["packages/host/src/sweep/service-wal.test.ts", 1],
      ["packages/host/src/threads/traces.test.ts", 1],
      ["packages/host/src/watch/releases.test.ts", 1],
    ].map(([file, count]) => [
      file,
      {
        count,
        why: "a test removing the mkdtemp folder it made, which holds no link",
      },
    ]),
  ),
  "packages/host/src/sweep/service.test.ts": {
    count: 1,
    why: "a test removing the mkdtemp folder it made; it holds hard links to files in that folder, and a recursive delete removes a hard link as a name without following it",
  },
  ...Object.fromEntries(
    [
      ["packages/host/src/threads/adapter.test.ts", 2],
      ["packages/host/src/threads/permissions.test.ts", 1],
    ].map(([file, count]) => [
      file,
      {
        count,
        why: "a test removing the mkdtemp folder it made; its links point inside that folder",
      },
    ]),
  ),
};

/**
 * The syntax tree of each source, parsed by the TypeScript the repository ships.
 * @param {{ source: string, extension: string }[]} sources
 */
function parse(sources) {
  const directory = "/virtual/check-sync-delete";
  const paths = sources.map(({ extension }, index) => `${directory}/${index}${extension}`);
  const config = `${directory}/tsconfig.json`;
  const api = new API({
    fs: createVirtualFileSystem({
      [config]: JSON.stringify({
        compilerOptions: {
          noLib: true,
          noResolve: true,
          types: [],
          allowJs: true,
          jsx: "preserve",
          noEmit: true,
        },
        files: paths,
      }),
      ...Object.fromEntries(paths.map((path, index) => [path, sources[index]?.source ?? ""])),
    }),
  });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    try {
      const program = snapshot.getProject(config)?.program;
      return paths.map((path) => {
        const file = program?.getSourceFile(path);
        return file ? findDeletes(file) : undefined;
      });
    } finally {
      snapshot.dispose();
    }
  } finally {
    api.close();
  }
}

/** @typedef {import("typescript/unstable/ast").Node} Node */

const wrappers = new Set([
  SyntaxKind.ParenthesizedExpression,
  SyntaxKind.AsExpression,
  SyntaxKind.NonNullExpression,
  SyntaxKind.SatisfiesExpression,
  SyntaxKind.TypeAssertionExpression,
]);

/** @param {any} node */
function comma(node) {
  return (
    node.kind === SyntaxKind.BinaryExpression && node.operatorToken.kind === SyntaxKind.CommaToken
  );
}

/** @param {any} node */
function assignment(node) {
  return (
    node.kind === SyntaxKind.BinaryExpression && node.operatorToken.kind === SyntaxKind.EqualsToken
  );
}

/** @param {any} node */
function unwrap(node) {
  while (wrappers.has(node.kind) || comma(node)) node = comma(node) ? node.right : node.expression;
  return node;
}

/** @param {Node} root */
function nodes(root) {
  /** @type {any[]} */
  const all = [];
  const visit = (/** @type {Node} */ node) => {
    all.push(node);
    node.forEachChild(visit);
  };
  root.forEachChild(visit);
  return all;
}

/**
 * The line of each synchronous recursive delete in one parsed file.
 * @param {import("typescript/unstable/ast").SourceFile} file
 */
function findDeletes(file) {
  const all = nodes(file);
  /** @type {Map<string, string>} */
  const constants = new Map();
  for (const node of all) {
    const value = node.initializer && unwrap(node.initializer);
    if (
      node.kind === SyntaxKind.VariableDeclaration &&
      node.name.kind === SyntaxKind.Identifier &&
      (value?.kind === SyntaxKind.StringLiteral ||
        value?.kind === SyntaxKind.NoSubstitutionTemplateLiteral)
    )
      constants.set(node.name.text, value.text);
  }

  /** @param {any} node */
  const text = (node) => {
    const inner = unwrap(node);
    if (
      inner.kind === SyntaxKind.StringLiteral ||
      inner.kind === SyntaxKind.NoSubstitutionTemplateLiteral ||
      inner.kind === SyntaxKind.NumericLiteral
    )
      return inner.text;
    if (inner.kind === SyntaxKind.Identifier) return constants.get(inner.text);
  };
  /** The name a property or binding key spells, or undefined when it cannot be read. */
  const key = (/** @type {any} */ name) => {
    if (name.kind === SyntaxKind.Identifier || name.kind === SyntaxKind.PrivateIdentifier)
      return name.text;
    if (name.kind === SyntaxKind.ComputedPropertyName) return text(name.expression);
    return text(name);
  };
  const member = (/** @type {any} */ node) => {
    if (node.kind === SyntaxKind.PropertyAccessExpression) return node.name.text;
    if (node.kind === SyntaxKind.ElementAccessExpression) return text(node.argumentExpression);
  };

  const aliases = new Set(deletes);
  /**
   * Whether an expression is a delete function: a name, an alias, a member or a bound one.
   * @type {(node: any) => boolean}
   */
  const isDelete = (node) => {
    const inner = unwrap(node);
    if (inner.kind === SyntaxKind.Identifier) return aliases.has(inner.text);
    const name = member(inner);
    if (name !== undefined) return deletes.has(name);
    return (
      inner.kind === SyntaxKind.CallExpression &&
      member(inner.expression) === "bind" &&
      isDelete(inner.expression.expression)
    );
  };
  for (let grew = true; grew; ) {
    const before = aliases.size;
    for (const node of all) {
      if (node.kind === SyntaxKind.VariableDeclaration && node.initializer) {
        if (node.name.kind === SyntaxKind.Identifier && isDelete(node.initializer))
          aliases.add(node.name.text);
      } else if (assignment(node) && unwrap(node.left).kind === SyntaxKind.Identifier) {
        if (isDelete(node.right)) aliases.add(unwrap(node.left).text);
      } else if (
        node.kind === SyntaxKind.BindingElement &&
        node.name?.kind === SyntaxKind.Identifier &&
        node.parent.kind === SyntaxKind.ObjectBindingPattern
      ) {
        if (deletes.has(key(node.propertyName ?? node.name) ?? "")) aliases.add(node.name.text);
      } else if (node.kind === SyntaxKind.ImportSpecifier) {
        if (deletes.has(key(node.propertyName ?? node.name) ?? "")) aliases.add(node.name.text);
      }
    }
    grew = aliases.size > before;
  }

  /** Whether options may be recursive: anything it cannot read counts. */
  const recursiveOptions = (/** @type {any} */ options) => {
    const node = unwrap(options);
    if (node.kind === SyntaxKind.Identifier && node.text === "undefined") return false;
    if (node.kind !== SyntaxKind.ObjectLiteralExpression) return true;
    return node.properties.some((/** @type {any} */ property) => {
      if (property.kind === SyntaxKind.SpreadAssignment) return true;
      const name = key(property.name);
      if (name === undefined) return true;
      if (name !== "recursive") return false;
      if (property.kind !== SyntaxKind.PropertyAssignment) return true;
      return unwrap(property.initializer).kind !== SyntaxKind.FalseKeyword;
    });
  };
  /** Whether a call's arguments, from the path on, may ask for a recursive delete. */
  const recursiveArguments = (/** @type {any[]} */ args) => {
    const spread = args.findIndex((arg) => arg.kind === SyntaxKind.SpreadElement);
    if (spread !== -1 && spread <= 1) return true;
    return args[1] !== undefined && recursiveOptions(args[1]);
  };

  /** Whether a delete expression is used where the rule can read what it deletes with. */
  const recursiveUse = (/** @type {any} */ reference) => {
    let node = reference;
    for (;;) {
      const parent = node.parent;
      if (wrappers.has(parent.kind) || (comma(parent) && parent.right === node)) {
        node = parent;
        continue;
      }
      if (parent.kind === SyntaxKind.CallExpression && parent.expression === node)
        return recursiveArguments([...parent.arguments]);
      const via = member(parent);
      if (via !== undefined && parent.expression === node) {
        const call = parent.parent;
        if (call.kind !== SyntaxKind.CallExpression || call.expression !== parent) return true;
        if (via === "bind") {
          node = call;
          continue;
        }
        if (via === "call") return recursiveArguments([...call.arguments].slice(1));
        if (via === "apply") {
          const [, list] = call.arguments;
          if (list === undefined) return false;
          const array = unwrap(list);
          return (
            array.kind !== SyntaxKind.ArrayLiteralExpression ||
            recursiveArguments([...array.elements])
          );
        }
        return true;
      }
      if (parent.kind === SyntaxKind.VariableDeclaration && parent.initializer === node)
        return parent.name.kind !== SyntaxKind.Identifier;
      if (assignment(parent) && parent.right === node)
        return unwrap(parent.left).kind !== SyntaxKind.Identifier;
      if (assignment(parent) && parent.left === node) return false;
      return true;
    }
  };

  /** Whether an identifier names a value here rather than declaring or keying one. */
  const referenced = (/** @type {any} */ node) => {
    const parent = node.parent;
    switch (parent.kind) {
      case SyntaxKind.PropertyAccessExpression:
        return parent.expression === node;
      case SyntaxKind.VariableDeclaration:
      case SyntaxKind.BindingElement:
      case SyntaxKind.Parameter:
      case SyntaxKind.FunctionDeclaration:
      case SyntaxKind.FunctionExpression:
      case SyntaxKind.ClassDeclaration:
      case SyntaxKind.PropertyAssignment:
      case SyntaxKind.PropertyDeclaration:
      case SyntaxKind.PropertySignature:
      case SyntaxKind.MethodDeclaration:
      case SyntaxKind.MethodSignature:
      case SyntaxKind.GetAccessor:
      case SyntaxKind.SetAccessor:
      case SyntaxKind.EnumMember:
        return parent.initializer === node;
      case SyntaxKind.ImportSpecifier:
      case SyntaxKind.ImportClause:
      case SyntaxKind.NamespaceImport:
      case SyntaxKind.ExportSpecifier:
      case SyntaxKind.QualifiedName:
      case SyntaxKind.TypeQuery:
      case SyntaxKind.TypeReference:
      case SyntaxKind.LabeledStatement:
      case SyntaxKind.BreakStatement:
      case SyntaxKind.ContinueStatement:
        return false;
      default:
        return !(assignment(parent) && parent.left === node);
    }
  };

  /** @type {number[]} */
  const lines = [];
  for (const node of all) {
    const reference =
      node.kind === SyntaxKind.Identifier
        ? aliases.has(node.text) && referenced(node)
        : deletes.has(member(node) ?? "");
    if (reference && recursiveUse(node)) {
      lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    }
  }
  return lines;
}

/**
 * The line of each synchronous recursive delete in a source file.
 * @param {string} source
 * @param {string} [extension]
 */
export function syncRecursiveDeletes(source, extension = ".ts") {
  const [lines] = parse([{ source, extension }]);
  if (!lines) throw new Error("The source could not be parsed.");
  return lines;
}

/** @param {string} root */
export function checkSyncDeletes(root) {
  const listed = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...roots],
    { cwd: root, encoding: "utf8" },
  );
  /** @type {string[]} */
  const failures = [];
  /** @type {{ file: string, source: string, extension: string }[]} */
  const sources = [];
  for (const file of [...new Set(listed.split("\0").filter(Boolean))].sort()) {
    const extension = extname(file);
    if (!extensions.has(extension)) continue;
    try {
      sources.push({ file, source: readFileSync(resolve(root, file), "utf8"), extension });
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT")
        failures.push(`${file}: could not be read`);
    }
  }
  /** @type {Map<string, number>} */
  const counts = new Map();
  const found = parse(sources);
  sources.forEach(({ file }, index) => {
    const lines = found[index];
    if (!lines) {
      failures.push(`${file}: could not be parsed`);
      return;
    }
    if (lines.length === 0) return;
    counts.set(file, lines.length);
    const allowance = allowed[file];
    if (!allowance || allowance.count !== lines.length) {
      for (const line of lines) failures.push(`${file}:${line}`);
    }
  });
  for (const [file, { count }] of Object.entries(allowed)) {
    const found = counts.get(file) ?? 0;
    if (found !== count) failures.push(`${file}: allowed ${count}, found ${found}`);
  }
  return failures;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failures = checkSyncDeletes(process.cwd());
  if (failures.length > 0) {
    console.error(
      `Synchronous recursive delete (use async rm, or unlink a link first; see scripts/check-sync-delete.mjs):\n${failures.map((failure) => `  ${failure}`).join("\n")}`,
    );
    process.exitCode = 1;
  } else {
    console.log("sync recursive deletes: ok");
  }
}
