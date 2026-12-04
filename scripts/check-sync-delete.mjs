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
// The rule reads each file's syntax tree and allows one form of rmSync and rmdirSync: a direct call,
// fs.rmSync(...) or rmSync(...) imported by that name, with no spread among its arguments and, when
// it has options, an object literal of plain keys whose recursive key, if any, is false. Every other
// reference fails: bind, call, apply, an alias, a renamed import, destructuring, the function passed
// as a value, an optional or wrapped callee, a computed access that names it, and a computed access
// with a key it cannot read on an fs module object. A file with a syntax error fails. It does not
// see a name built at runtime, an fs module object reached through an alias or another object, an
// alias made in another file, async fs.promises.rm (allowed by design), rimraf, or a shell delete.
export const roots = ["apps/desktop/src/", "packages/host/src/"];
const extensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const deletes = new Set(["rmSync", "rmdirSync"]);
const fsModules = new Set(["fs", "node:fs", "original-fs"]);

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
 * Each source's deletes, or the syntax errors that stop the rule reading it.
 * @param {{ source: string, extension: string }[]} sources
 * @returns {({ lines: number[], errors?: undefined } | { errors: string[] })[]}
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
      /** @type {Map<string, { pos: number, text: string }[]>} */
      const diagnostics = new Map();
      for (const diagnostic of program?.getSyntacticDiagnostics() ?? []) {
        const path = diagnostic.fileName ?? "";
        diagnostics.set(path, [...(diagnostics.get(path) ?? []), diagnostic]);
      }
      return paths.map((path) => {
        const file = program?.getSourceFile(path);
        if (!file) return { errors: ["it is not in the program"] };
        const found = diagnostics.get(path);
        if (found) {
          return {
            errors: found.map(
              ({ pos, text }) =>
                `line ${file.getLineAndCharacterOfPosition(pos).line + 1}: ${text}`,
            ),
          };
        }
        return { lines: findDeletes(file) };
      });
    } finally {
      snapshot.dispose();
    }
  } finally {
    api.close();
  }
}

/** @typedef {import("typescript/unstable/ast").Node} Node */

/** Type-only wrappers, which leave the value inside as written. */
const typeWrappers = new Set([
  SyntaxKind.ParenthesizedExpression,
  SyntaxKind.AsExpression,
  SyntaxKind.SatisfiesExpression,
  SyntaxKind.TypeAssertionExpression,
]);

/** @param {any} node */
function unwrap(node) {
  while (typeWrappers.has(node.kind)) node = node.expression;
  return node;
}

/** @param {any} node */
function assignment(node) {
  return (
    node.kind === SyntaxKind.BinaryExpression && node.operatorToken.kind === SyntaxKind.EqualsToken
  );
}

/** The text of a string or number literal, or undefined for anything else. */
function literal(/** @type {any} */ node) {
  const inner = unwrap(node);
  if (
    inner.kind === SyntaxKind.StringLiteral ||
    inner.kind === SyntaxKind.NoSubstitutionTemplateLiteral ||
    inner.kind === SyntaxKind.NumericLiteral
  )
    return inner.text;
}

/** The name a property or binding key spells, or undefined when it is not written out. */
function key(/** @type {any} */ name) {
  if (name.kind === SyntaxKind.Identifier || name.kind === SyntaxKind.PrivateIdentifier)
    return name.text;
  if (name.kind === SyntaxKind.ComputedPropertyName) return literal(name.expression);
  return literal(name);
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

/** Whether an expression loads the fs module: require("fs"), or import("node:fs") awaited. */
function loadsFs(/** @type {any} */ node) {
  let inner = unwrap(node);
  if (inner.kind === SyntaxKind.AwaitExpression) inner = unwrap(inner.expression);
  if (inner.kind !== SyntaxKind.CallExpression || inner.arguments.length === 0) return false;
  const callee = inner.expression;
  const loader =
    callee.kind === SyntaxKind.ImportKeyword ||
    (callee.kind === SyntaxKind.Identifier && callee.text === "require");
  return loader && fsModules.has(literal(inner.arguments[0]) ?? "");
}

/**
 * The names a file binds to the fs module itself: a default or namespace import, an import of
 * default, an import-equals require, or a variable set to require("fs").
 * @param {any[]} all
 */
function fsNames(all) {
  /** @type {Set<string>} */
  const names = new Set();
  for (const node of all) {
    if (node.kind === SyntaxKind.ImportDeclaration) {
      if (!fsModules.has(literal(node.moduleSpecifier) ?? "")) continue;
      const clause = node.importClause;
      if (clause?.name) names.add(clause.name.text);
      const bindings = clause?.namedBindings;
      if (bindings?.kind === SyntaxKind.NamespaceImport) names.add(bindings.name.text);
      if (bindings?.kind === SyntaxKind.NamedImports) {
        for (const specifier of bindings.elements) {
          if (key(specifier.propertyName ?? specifier.name) === "default")
            names.add(specifier.name.text);
        }
      }
    } else if (
      node.kind === SyntaxKind.ImportEqualsDeclaration &&
      node.moduleReference.kind === SyntaxKind.ExternalModuleReference &&
      fsModules.has(literal(node.moduleReference.expression) ?? "")
    ) {
      names.add(node.name.text);
    } else if (
      node.kind === SyntaxKind.VariableDeclaration &&
      node.name.kind === SyntaxKind.Identifier &&
      node.initializer &&
      loadsFs(node.initializer)
    ) {
      names.add(node.name.text);
    }
  }
  return names;
}

/** Whether a direct call's arguments are all read and ask for no recursive delete. */
function safeArguments(/** @type {any[]} */ args) {
  if (args.some((arg) => arg.kind === SyntaxKind.SpreadElement)) return false;
  if (args.length < 2) return true;
  const options = unwrap(args[1]);
  if (options.kind !== SyntaxKind.ObjectLiteralExpression) return false;
  return options.properties.every((/** @type {any} */ property) => {
    if (property.kind !== SyntaxKind.PropertyAssignment) return false;
    const name = key(property.name);
    if (name === undefined) return false;
    return name !== "recursive" || unwrap(property.initializer).kind === SyntaxKind.FalseKeyword;
  });
}

/** Whether a reference to a delete is the callee of a direct call with safe arguments. */
function safeCall(/** @type {any} */ reference) {
  const call = reference.parent;
  return (
    call.kind === SyntaxKind.CallExpression &&
    call.expression === reference &&
    !call.questionDotToken &&
    !reference.questionDotToken &&
    safeArguments([...call.arguments])
  );
}

/** Whether an identifier names a value here rather than declaring or keying one. */
function referenced(/** @type {any} */ node) {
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
    case SyntaxKind.ClassExpression:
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
    case SyntaxKind.ImportEqualsDeclaration:
    case SyntaxKind.ExportSpecifier:
    case SyntaxKind.QualifiedName:
    case SyntaxKind.TypeQuery:
    case SyntaxKind.TypeReference:
    case SyntaxKind.LabeledStatement:
    case SyntaxKind.BreakStatement:
    case SyntaxKind.ContinueStatement:
      return false;
    default:
      return true;
  }
}

/**
 * The assignment or loop that destructures an object literal, or undefined when the literal is a
 * value.
 * @param {any} pattern
 */
function destructuredBy(pattern) {
  let node = pattern;
  for (;;) {
    const parent = node.parent;
    if (assignment(parent) && parent.left === node) return parent;
    if (
      (parent.kind === SyntaxKind.ForOfStatement || parent.kind === SyntaxKind.ForInStatement) &&
      parent.initializer === node
    )
      return parent;
    if (parent.kind === SyntaxKind.PropertyAssignment && parent.initializer === node) {
      node = parent.parent;
    } else if (
      parent.kind === SyntaxKind.ParenthesizedExpression ||
      parent.kind === SyntaxKind.ArrayLiteralExpression ||
      parent.kind === SyntaxKind.SpreadElement ||
      parent.kind === SyntaxKind.SpreadAssignment
    ) {
      node = parent;
    } else {
      return undefined;
    }
  }
}

/**
 * The line of each rmSync or rmdirSync reference in one parsed file that is not the safe form.
 * @param {import("typescript/unstable/ast").SourceFile} file
 */
function findDeletes(file) {
  const all = nodes(file);
  const fs = fsNames(all);
  /** Whether an expression is the fs module, by a name bound to it or by loading it. */
  const fsObject = (/** @type {any} */ node) => {
    let inner = unwrap(node);
    if (inner.kind === SyntaxKind.NonNullExpression) inner = unwrap(inner.expression);
    if (inner.kind === SyntaxKind.Identifier) return fs.has(inner.text);
    return loadsFs(inner);
  };
  /** Whether a key names a delete, or cannot be read while it takes from the fs module. */
  const deleteKey = (/** @type {string | undefined} */ name, /** @type {any} */ source) =>
    name === undefined ? source !== undefined && fsObject(source) : deletes.has(name);

  /** @type {number[]} */
  const lines = [];
  const flag = (/** @type {any} */ node) =>
    lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
  for (const node of all) {
    switch (node.kind) {
      case SyntaxKind.Identifier:
        if (deletes.has(node.text) && referenced(node) && !safeCall(node)) flag(node);
        break;
      case SyntaxKind.PropertyAccessExpression:
        if (deletes.has(node.name.text) && !safeCall(node)) flag(node);
        break;
      case SyntaxKind.ElementAccessExpression:
        if (deleteKey(literal(node.argumentExpression), node.expression)) flag(node);
        break;
      case SyntaxKind.ImportSpecifier: {
        const imported = key(node.propertyName ?? node.name);
        if (deletes.has(imported ?? "") && node.name.text !== imported) flag(node);
        break;
      }
      case SyntaxKind.ExportSpecifier:
        if (deletes.has(key(node.propertyName ?? node.name) ?? "")) flag(node);
        break;
      case SyntaxKind.ImportEqualsDeclaration:
        if (
          node.moduleReference.kind === SyntaxKind.QualifiedName &&
          deletes.has(node.moduleReference.right.text)
        )
          flag(node);
        break;
      case SyntaxKind.BindingElement: {
        if (node.parent.kind !== SyntaxKind.ObjectBindingPattern) break;
        const declaration = node.parent.parent;
        const source =
          declaration.kind === SyntaxKind.VariableDeclaration ? declaration.initializer : undefined;
        if (deleteKey(key(node.propertyName ?? node.name), source)) flag(node);
        break;
      }
      case SyntaxKind.PropertyAssignment: {
        const by = destructuredBy(node.parent);
        if (!by) break;
        const source = assignment(by) && unwrap(by.left) === node.parent ? by.right : undefined;
        if (deleteKey(key(node.name), source)) flag(node);
        break;
      }
    }
  }
  return lines;
}

/**
 * The line of each rmSync or rmdirSync reference in a source that is not the safe form. It throws
 * when the source has a syntax error.
 * @param {string} source
 * @param {string} [extension]
 */
export function syncRecursiveDeletes(source, extension = ".ts") {
  const [result] = parse([{ source, extension }]);
  if (!result || result.errors) {
    throw new Error(`The source has a syntax error: ${result?.errors?.join("; ") ?? "no result"}`);
  }
  return result.lines;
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
    const result = found[index];
    if (!result || result.errors) {
      failures.push(`${file}: syntax error, ${result?.errors?.join("; ") ?? "not parsed"}`);
      return;
    }
    const { lines } = result;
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
      `Synchronous delete that is not a direct call with plain, non-recursive options (use async rm, or unlink a link first; see scripts/check-sync-delete.mjs):\n${failures.map((failure) => `  ${failure}`).join("\n")}`,
    );
    process.exitCode = 1;
  } else {
    console.log("sync recursive deletes: ok");
  }
}
