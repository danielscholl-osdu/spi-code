// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import { promisify } from "node:util";

export interface Comment {
  author?: string | null;
  created_at?: string | null;
  text?: string | null;
}

/** One bead as `bd export` writes it. bd leaves out a field that holds nothing. */
export interface Issue {
  id: string;
  title?: string | null;
  description?: string | null;
  acceptance_criteria?: string | null;
  design?: string | null;
  notes?: string | null;
  status?: string | null;
  priority?: number | null;
  issue_type?: string | null;
  assignee?: string | null;
  labels?: string[] | null;
  metadata?: Record<string, unknown> | string | null;
  created_at?: string | null;
  updated_at?: string | null;
  started_at?: string | null;
  closed_at?: string | null;
  close_reason?: string | null;
  dependencies?: { depends_on_id?: string | null; type?: string | null }[] | null;
  comments?: Comment[] | null;
}

export interface Tracker {
  readAt: string;
  issues: Issue[];
  ready: string[];
}

export type Run = (file: string, args: string[], cwd: string) => Promise<string>;

const exec = promisify(execFile);
const run: Run = async (file, args, cwd) => {
  const { stdout } = await exec(file, args, { cwd, maxBuffer: 1 << 30, windowsHide: true });
  return stdout;
};

function parse(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} did not return JSON`);
  }
}

const optional = (test: (value: unknown) => boolean) => (value: unknown) =>
  value == null || test(value);
const isText = optional((value) => typeof value === "string");
const isTime = optional((value) => typeof value === "string" && !Number.isNaN(Date.parse(value)));
const isObject = (value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const listOf = (shape: Record<string, (value: unknown) => boolean>) =>
  optional(
    (value) =>
      Array.isArray(value) &&
      value.every(
        (item) => isObject(item) && Object.entries(shape).every(([key, test]) => test(item[key])),
      ),
  );
const FIELDS: { [Key in Exclude<keyof Issue, "id">]-?: (value: unknown) => boolean } = {
  title: isText,
  description: isText,
  acceptance_criteria: isText,
  design: isText,
  notes: isText,
  status: isText,
  priority: optional(Number.isInteger),
  issue_type: isText,
  assignee: isText,
  labels: optional(
    (value) => Array.isArray(value) && value.every((label) => typeof label === "string"),
  ),
  metadata: optional((value) => typeof value === "string" || isObject(value)),
  created_at: isTime,
  updated_at: isTime,
  started_at: isTime,
  closed_at: isTime,
  close_reason: isText,
  dependencies: listOf({ depends_on_id: isText, type: isText }),
  comments: listOf({ author: isText, created_at: isTime, text: isText }),
};

export function parseExport(text: string): Issue[] {
  const issues: Issue[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const row = parse(line, "bd export") as Record<string, unknown> | null;
    if (typeof row?.id !== "string") throw new Error("bd export returned a row with no id");
    if ((row._type ?? "issue") !== "issue") continue;
    const wrong = Object.entries(FIELDS).find(([key, test]) => !test(row[key]));
    if (wrong) throw new Error(`bd export returned ${row.id} with a ${wrong[0]} it cannot read`);
    issues.push(row as unknown as Issue);
  }
  if (!issues.length) throw new Error("bd export returned no beads");
  return issues;
}

export function parseReady(text: string): string[] {
  const rows = parse(text, "bd ready");
  if (!Array.isArray(rows)) throw new Error("bd ready did not return a list");
  return rows.map((row: { id?: unknown } | null) => {
    if (typeof row?.id !== "string") throw new Error("bd ready returned a row with no id");
    return row.id;
  });
}

const BD = ["--readonly", "--sandbox"];

/** Git lists the main checkout first, and only it holds the beads database. */
export async function readTracker(from: string, runner: Run = run): Promise<Tracker> {
  const call = async (file: string, args: string[], cwd: string) => {
    try {
      return await runner(file, args, cwd);
    } catch (error) {
      const { code, stderr } = error as { code?: unknown; stderr?: unknown };
      const why = String(stderr ?? "").trim() || `exit ${code ?? "unknown"}`;
      throw new Error(`${file} ${args.filter((arg) => !BD.includes(arg)).join(" ")}: ${why}`);
    }
  };
  const trees = await call("git", ["worktree", "list", "--porcelain", "-z"], from);
  const main = /^worktree ([^\0]+)\0/.exec(trees)?.[1];
  if (!main) throw new Error("git listed no worktrees");
  const readAt = new Date().toISOString();
  const [exported, ready] = await Promise.all([
    call("bd", [...BD, "export"], main),
    call("bd", [...BD, "ready", "--json", "--limit", "0"], main),
  ]);
  return { readAt, issues: parseExport(exported), ready: parseReady(ready) };
}
