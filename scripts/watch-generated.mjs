// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

// pnpm build && node scripts/watch-generated.mjs
// Writes the watch fixtures that are not committed into fixtures/watch/generated, with a digest of
// the sources they come from. Tests read them only while that digest matches the checkout.
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { INPUTS, notInput } from "./watch-inputs.mjs";

// Not new URL("../", import.meta.url): the DOM test environments replace URL.
const repository = join(dirname(fileURLToPath(import.meta.url)), "..");

export const GENERATED = "fixtures/watch/generated";
export const GENERATOR = "pnpm build && node scripts/watch-generated.mjs";
const STAMP = "inputs.sha256";
const pathsOnlyHooks = `export async function load(url, context, next) {
  const loaded = await next(url, context);
  if (!url.endsWith("/packages/host/build/watch/outputs.js")) return loaded;
  const source = new TextDecoder().decode(loaded.source);
  return {
    ...loaded,
    source: source + "\\nfor (const output of watchOutputs) output.value = () => null;\\n",
  };
}`;

/** @param {string} root @param {string} path @returns {string[]} */
function inputFiles(root, path) {
  const absolute = join(root, path);
  if (!existsSync(absolute)) return [];
  if (!statSync(absolute).isDirectory()) return [path];
  return readdirSync(absolute, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !notInput(entry.name))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
}

/** @param {string} [root] @returns {string} a digest of every input's path and content */
export function inputsDigest(root = repository) {
  const hash = createHash("sha256");
  for (const file of INPUTS.flatMap((path) => inputFiles(root, path)).sort()) {
    const content = readFileSync(join(root, file));
    hash.update(`${file}\0${content.length}\0`).update(content);
  }
  return hash.digest("hex");
}

/**
 * Replaces fixtures/watch/generated with what the generator writes there now. On failure the
 * folder is left absent, so readers fail naming the generator instead of reading older files.
 * @param {string} [root]
 */
export async function writeGenerated(root = repository) {
  const target = join(root, GENERATED);
  rmSync(target, { recursive: true, force: true });
  const digest = inputsDigest(root);
  const out = mkdtempSync(join(tmpdir(), "spi-watch-generated-"));
  try {
    const { generate } = await import("./watch-snapshot.mjs");
    await generate(out, root);
    cpSync(join(out, GENERATED), target, { recursive: true });
    writeFileSync(join(target, STAMP), `${digest}\n`);
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/**
 * Writes fixtures/watch/generated unless it already holds what the current sources make.
 * @param {string} [root]
 */
export async function refreshGenerated(root = repository) {
  current.delete(join(root, GENERATED));
  try {
    verifyGenerated(root);
  } catch {
    await writeGenerated(root);
  }
}

/** @param {string} [root] */
export async function writeGeneratedPaths(root = repository) {
  const modules = createRequire(import.meta.url)("node:module");
  const register = modules.register;
  /** @param {Parameters<typeof register>} args */
  const withPaths = (...args) => {
    const result = register(...args);
    register(`data:text/javascript,${encodeURIComponent(pathsOnlyHooks)}`);
    return result;
  };
  modules.register = withPaths;
  syncBuiltinESMExports();
  try {
    const { generate } = await import("./watch-snapshot.mjs");
    await generate(root);
  } finally {
    modules.register = register;
    syncBuiltinESMExports();
  }
}

/** @type {Set<string>} */
const current = new Set();

/**
 * @param {string} [root]
 * @returns {string} the generated folder, once its digest matches the checkout's sources
 */
export function verifyGenerated(root = repository) {
  const directory = join(root, GENERATED);
  if (current.has(directory)) return directory;
  let recorded;
  try {
    recorded = readFileSync(join(directory, STAMP), "utf8").trim();
  } catch {
    throw new Error(`${GENERATED} is missing or its generation failed: run ${GENERATOR}`);
  }
  if (recorded !== inputsDigest(root))
    throw new Error(`${GENERATED} was generated from other sources: run ${GENERATOR}`);
  current.add(directory);
  return directory;
}

/** @param {string} name @param {string} [root] @returns {string} the current generated file's path */
export function generatedFixture(name, root = repository) {
  const path = join(verifyGenerated(root), name);
  if (!existsSync(path)) throw new Error(`${GENERATED}/${name} is not written by ${GENERATOR}`);
  return path;
}

/** @param {string} name @returns {string} the current generated file's text */
export const readGenerated = (name) => readFileSync(generatedFixture(name), "utf8");

/**
 * Reads a fixture by path, from the working directory, checking first that a generated one is
 * current.
 * @param {string} path
 * @returns {string}
 */
export function readFixture(path) {
  const generated = join(repository, GENERATED, sep);
  const absolute = resolve(path);
  return readFileSync(
    absolute.startsWith(generated) ? generatedFixture(absolute.slice(generated.length)) : absolute,
    "utf8",
  );
}

/**
 * Every JSON fixture in fixtures/watch, committed or generated, by file name.
 * @param {string} [root]
 * @returns {{name: string, path: string}[]}
 */
export function watchFixtures(root = repository) {
  const committed = join(root, "fixtures/watch");
  return [committed, verifyGenerated(root)]
    .flatMap((directory) =>
      readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map(({ name }) => ({ name, path: join(directory, name) })),
    )
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === "--paths-only") await writeGeneratedPaths(process.argv[3]);
    else await refreshGenerated();
  } catch (error) {
    console.error(`watch-generated: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
