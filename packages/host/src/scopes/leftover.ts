// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";

export interface TreeEntry {
  readonly mode: string;
  readonly id: string;
}

/** The output of `ls-tree -r -z`, by path. */
export function parseTree(raw: string): Map<string, TreeEntry> {
  const tree = new Map<string, TreeEntry>();
  for (const line of raw.split("\0").filter(Boolean)) {
    const [, mode, id, path] = /^(\d{6}) \w+ ([0-9a-f]+)\t([\s\S]+)$/u.exec(line) ?? [];
    if (!mode || !id || !path) throw new Error("The base's files could not be read.");
    tree.set(path, { mode, id });
  }
  return tree;
}

const link = "120000";
const submodule = "160000";

function blobId(bytes: Buffer, like: string): string {
  return createHash(like.length === 40 ? "sha1" : "sha256")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}

/**
 * The first path in a worktree that its base does not account for, ignored files included.
 * An unfinished checkout may lack files and may have cut one short; a finished one may not.
 */
export async function changedPath(
  root: string,
  tree: ReadonlyMap<string, TreeEntry>,
  finished: boolean,
  checkedOut: (path: string) => Promise<Buffer>,
): Promise<string | undefined> {
  const seen = new Set<string>();

  const unchanged = async (at: string, path: string, entry: Dirent, held: TreeEntry) => {
    if (entry.isSymbolicLink())
      return held.mode === link && blobId(Buffer.from(await readlink(at)), held.id) === held.id;
    if (!entry.isFile()) return false;
    if (process.platform !== "win32") {
      const executable = ((await lstat(at)).mode & 0o100) !== 0;
      if (held.mode === link || executable !== (held.mode === "100755")) return false;
    }
    const bytes = await readFile(at);
    if (blobId(bytes, held.id) === held.id) return true;
    const written = await checkedOut(path);
    return finished ? bytes.equals(written) : written.subarray(0, bytes.length).equals(bytes);
  };

  const visit = async (directory: string, prefix: string): Promise<string | undefined> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = `${prefix}${entry.name}`;
      if (path === ".git") continue;
      const at = join(directory, entry.name);
      if (entry.isDirectory()) {
        const changed = await visit(at, `${path}/`);
        if (changed) return changed;
        continue;
      }
      const held = tree.get(path);
      if (!held || !(await unchanged(at, path, entry, held))) return path;
      seen.add(path);
    }
  };

  const changed = await visit(root, "");
  if (changed || !finished) return changed;
  for (const [path, { mode }] of tree) if (mode !== submodule && !seen.has(path)) return path;
}
