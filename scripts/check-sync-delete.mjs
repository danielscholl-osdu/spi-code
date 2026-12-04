// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Electron 44 (Node 24) rmSync with recursive follows a Windows junction and empties its target,
// and the thread runtime's home links into the user's real %LOCALAPPDATA%\Packages. Async rm, and
// a plain unlink of the link, do not follow it.
export const roots = ["apps/desktop/src/", "packages/host/src/"];
const extensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

/**
 * Each file allowed to keep synchronous recursive deletes, how many, and why none of them can
 * reach the Packages link.
 * @type {Record<string, { count: number, why: string }>}
 */
export const allowed = {
  "apps/desktop/src/smoke-launch.ts": {
    count: 1,
    why: "removes the smoke's own mkdtemp user-data folder after the app has exited; the smoke opens no confined thread, and the host unlinks the link at stop and clears a stale one at start",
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
      ["packages/host/src/sweep/service.test.ts", 1],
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
 * The source with comments and the text of strings and templates blanked, keeping offsets.
 * @param {string} source
 */
export function codeOnly(source) {
  const out = source.split("");
  /** @type {("code" | "template")[]} */
  const stack = ["code"];
  /** @type {number[]} */
  const braces = [0];
  let index = 0;
  const blank = (/** @type {number} */ from, /** @type {number} */ to) => {
    for (let at = from; at < to; at++) if (out[at] !== "\n") out[at] = " ";
  };
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (stack.at(-1) === "template") {
      if (char === "\\") {
        blank(index, index + 2);
        index += 2;
      } else if (char === "`") {
        stack.pop();
        braces.pop();
        index++;
      } else if (char === "$" && next === "{") {
        stack.push("code");
        braces.push(0);
        index += 2;
      } else {
        blank(index, index + 1);
        index++;
      }
      continue;
    }
    if (char === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      const stop = end === -1 ? source.length : end;
      blank(index, stop);
      index = stop;
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(index, stop);
      index = stop;
    } else if (char === '"' || char === "'") {
      let at = index + 1;
      while (at < source.length && source[at] !== char && source[at] !== "\n") {
        at += source[at] === "\\" ? 2 : 1;
      }
      blank(index + 1, at);
      index = at + 1;
    } else if (char === "`") {
      stack.push("template");
      braces.push(0);
      index++;
    } else if (char === "{") {
      braces.push((braces.pop() ?? 0) + 1);
      index++;
    } else if (char === "}") {
      if (braces.at(-1) === 0 && stack.length > 1) {
        stack.pop();
        braces.pop();
      } else {
        braces.push((braces.pop() ?? 0) - 1);
      }
      index++;
    } else {
      index++;
    }
  }
  return out.join("");
}

/**
 * The top-level comma-separated parts of the bracketed list that opens at `open`, with the
 * offset each starts at, or undefined when the list does not close.
 * @param {string} code
 * @param {number} open
 */
function parts(code, open) {
  /** @type {Record<string, string>} */
  const closing = { "(": ")", "[": "]", "{": "}" };
  /** @type {string[]} */
  const depth = [];
  /** @type {{ text: string, at: number }[]} */
  const found = [];
  let start = open + 1;
  const take = (/** @type {number} */ to) => {
    const raw = code.slice(start, to);
    const text = raw.trim();
    if (text) found.push({ text, at: start + raw.indexOf(text) });
  };
  for (let at = open; at < code.length; at++) {
    const char = /** @type {string} */ (code[at]);
    const close = closing[char];
    if (close) {
      depth.push(close);
    } else if (char === depth.at(-1)) {
      depth.pop();
      if (depth.length === 0) {
        take(at);
        return found;
      }
    } else if (char === "," && depth.length === 1) {
      take(at);
      start = at + 1;
    }
  }
  return undefined;
}

/**
 * Whether a delete's options are, or may be, recursive. Options that are not an object literal,
 * a spread and a computed key cannot be read, so they count.
 * @param {string} code
 * @param {string} source
 * @param {{ text: string, at: number } | undefined} options
 */
function recursive(code, source, options) {
  if (options === undefined) return false;
  if (!options.text.startsWith("{")) return true;
  const properties = parts(code, options.at);
  if (!properties) return true;
  return properties.some(({ text, at }) => {
    if (text.startsWith("...")) return true;
    const colon = text.indexOf(":");
    const key = source.slice(at, colon === -1 ? at + text.length : at + colon).trim();
    const name = key.replace(/^\[\s*(["'`])(.*)\1\s*\]$/s, "$2").replace(/^(["'])(.*)\1$/s, "$2");
    if (name.startsWith("[")) return true;
    if (name !== "recursive") return false;
    return colon === -1 || text.slice(colon + 1).trim() !== "false";
  });
}

/**
 * The line of each synchronous recursive delete in a source file.
 * @param {string} source
 */
export function syncRecursiveDeletes(source) {
  const code = codeOnly(source);
  const names = new Set(["rmSync", "rmdirSync"]);
  for (const match of code.matchAll(
    /\b(?:rmSync|rmdirSync)\s*(?:\bas\b|:)\s*([A-Za-z_$][\w$]*)/g,
  )) {
    names.add(/** @type {string} */ (match[1]));
  }
  const alternatives = [...names].map((name) => name.replaceAll("$", "\\$")).join("|");
  const pattern = new RegExp(`(?<![\\w$])(?:${alternatives})\\s*\\(`, "g");
  /** @type {number[]} */
  const lines = [];
  for (const match of code.matchAll(pattern)) {
    const index = /** @type {number} */ (match.index);
    if (/\bfunction\s*$/.test(code.slice(0, index))) continue;
    const args = parts(code, index + match[0].length - 1);
    if (args === undefined || recursive(code, source, args[1])) {
      lines.push(code.slice(0, index).split("\n").length);
    }
  }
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
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const file of [...new Set(listed.split("\0").filter(Boolean))].sort()) {
    if (!extensions.has(extname(file))) continue;
    let source;
    try {
      source = readFileSync(resolve(root, file), "utf8");
    } catch {
      continue;
    }
    const lines = syncRecursiveDeletes(source);
    if (lines.length === 0) continue;
    counts.set(file, lines.length);
    const allowance = allowed[file];
    if (!allowance || allowance.count !== lines.length) {
      for (const line of lines) failures.push(`${file}:${line}`);
    }
  }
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
