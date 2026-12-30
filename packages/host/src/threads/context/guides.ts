// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Guide {
  /** The file's name without .md, in lower case. */
  readonly id: string;
  readonly title: string;
  /** One line for the instructions: the situation the guide is for. */
  readonly when: string;
  /** What the steps were checked against, and when. */
  readonly checked?: string;
  readonly steps: string;
  readonly from: "SPI Code" | "the operator";
}

export interface SkippedGuide {
  readonly file: string;
  readonly reason: string;
}

export interface Guides {
  readonly guides: readonly Guide[];
  readonly skipped: readonly SkippedGuide[];
}

/** The operator's folder, inside SPI Code's data folder. */
export const GUIDES_FOLDER = "guides";

/** A guide is answered whole, so a file has to fit a tool result. */
export const GUIDE_BYTES = 10_000;
const TITLE_CHARS = 120;
const WHEN_CHARS = 240;

const SHIPPED_FOLDER = fileURLToPath(new URL("../../../guides/", import.meta.url));

class GuideProblem extends Error {}

const unquoted = (value: string) => /^(["'])(.*)\1$/u.exec(value)?.[2] ?? value;

function parseGuide(id: string, bytes: Uint8Array, from: Guide["from"]): Guide {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new GuideProblem("it is not UTF-8 text");
  }
  const [first, ...rest] = text.split(/\r?\n/u);
  const end = rest.findIndex((line) => line.trim() === "---");
  if (first?.trim() !== "---" || end < 0)
    throw new GuideProblem("its title and when lines are not between two --- lines at the top");
  const fields = new Map<string, string>();
  for (const line of rest.slice(0, end)) {
    const [, name, value] = /^(\w+)\s*:(.*)$/u.exec(line) ?? [];
    if (name && value !== undefined)
      fields.set(name.toLowerCase(), unquoted(value.trim()).replace(/\s+/gu, " ").trim());
  }
  const line = (name: string, limit: number) => {
    const value = fields.get(name);
    if (!value) throw new GuideProblem(`it has no ${name} line`);
    if (value.length > limit)
      throw new GuideProblem(`its ${name} line is over ${limit} characters`);
    return value;
  };
  const title = line("title", TITLE_CHARS);
  const when = line("when", WHEN_CHARS)
    .replace(/^when\s+/iu, "")
    .replace(/\.$/u, "");
  const steps = rest
    .slice(end + 1)
    .join("\n")
    .trim();
  if (!steps) throw new GuideProblem("it has no text under its title and when lines");
  const checked = fields.get("checked");
  return { id, title, when, ...(checked ? { checked } : {}), steps, from };
}

const guideFiles = (folder: string) =>
  readdirSync(folder)
    .filter((name) => /\.md$/iu.test(name) && !name.startsWith("."))
    .sort();

let shipped: readonly Guide[] | undefined;

/** The guides in the app. A bad one is a build fault, so it throws. */
function shippedGuides(): readonly Guide[] {
  shipped ??= guideFiles(SHIPPED_FOLDER).map((name) =>
    parseGuide(name.slice(0, -3), readFileSync(join(SHIPPED_FOLDER, name)), "SPI Code"),
  );
  return shipped;
}

function readOperatorFile(path: string): Uint8Array {
  // Checked before the open: Windows has no O_NOFOLLOW, and opening a pipe would wait for a writer.
  const entry = lstatSync(path);
  if (entry.isSymbolicLink()) throw new GuideProblem("it is a link, and links are not followed");
  if (!entry.isFile()) throw new GuideProblem("it is not a file");
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (fstatSync(file).size > GUIDE_BYTES)
      throw new GuideProblem(`it is over ${GUIDE_BYTES} bytes`);
    return readFileSync(file);
  } finally {
    closeSync(file);
  }
}

const problem = (error: unknown) =>
  error instanceof GuideProblem ? error.message : "it could not be read";

function operatorGuides(dataFolder: string): Guides {
  const folder = join(dataFolder, GUIDES_FOLDER);
  const none = (reason: string): Guides => ({
    guides: [],
    skipped: [{ file: GUIDES_FOLDER, reason }],
  });
  let names: string[];
  try {
    const entry = lstatSync(folder, { throwIfNoEntry: false });
    if (!entry) return { guides: [], skipped: [] };
    if (entry.isSymbolicLink()) return none("the folder is a link, and links are not followed");
    if (!entry.isDirectory()) return none("it is not a folder");
    names = guideFiles(folder);
  } catch {
    return none("the folder could not be read");
  }
  const guides = new Map<string, Guide>();
  const skipped: SkippedGuide[] = [];
  for (const file of names) {
    try {
      const id = file.slice(0, -3).toLowerCase();
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(id))
        throw new GuideProblem("its name can hold only letters, digits and hyphens");
      if (guides.has(id)) throw new GuideProblem("another file has the same name");
      guides.set(id, parseGuide(id, readOperatorFile(join(folder, file)), "the operator"));
    } catch (error) {
      skipped.push({ file, reason: problem(error) });
    }
  }
  return { guides: [...guides.values()], skipped };
}

/**
 * Every guide a turn can read: the app's own, with the operator's files from the data folder
 * replacing the ones that share an id. Without a data folder, only the app's own.
 */
export function readGuides(dataFolder?: string): Guides {
  const own = dataFolder ? operatorGuides(dataFolder) : { guides: [], skipped: [] };
  const byId = new Map([...shippedGuides(), ...own.guides].map((guide) => [guide.id, guide]));
  return {
    guides: [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
    skipped: own.skipped,
  };
}
