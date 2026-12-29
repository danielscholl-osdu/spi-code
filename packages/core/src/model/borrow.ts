// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { parse } from "yaml";
import type { ReadRecord } from "../evidence/index.js";
import type {
  RepoFact,
  TemplateDeltaFile,
  TemplateFacts,
  ValidationRules,
} from "../facts.js";
import {
  carriesTemplateTarget,
  consequenceOf,
  type EffectiveTemplateTarget,
  templatePosition,
  type TemplateRow,
} from "./template.js";
import { templateReadCurrent } from "./template-proof.js";

const SAFE_REGEX = /^[\w\\./|()^$-]+$/;
const FILTER_GLOB = /^[\w./*-]+$/;
const WORKFLOW_PATHS: readonly string[] = Object.freeze([
  ".github/workflows/validate.yml",
  ".github/template-workflows/validate.yml",
]);

export interface ChangedFile {
  path: string;
  removed?: boolean;
}

function globRegex(glob: string): RegExp | undefined {
  if (!FILTER_GLOB.test(glob)) return undefined;
  const body = glob
    .replace(/[.]/g, "\\.")
    .replace(/\*\*/g, "\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\0/g, ".*");
  return new RegExp(`^${body}$`);
}

function objectOf(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? (value as string[])
    : undefined;
}

/** What Check Paths and the push `paths-ignore` of one validate.yml decide; unknown shapes read as no rules. */
export function parseValidation(text: string): ValidationRules | undefined {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch {
    return undefined;
  }
  if (!objectOf(doc)) return undefined;
  const on = doc.on ?? doc.true;
  const push = objectOf(on) ? on.push : undefined;
  if (!objectOf(push) || push.paths !== undefined) return undefined;
  const ignore = push["paths-ignore"] === undefined ? [] : strings(push["paths-ignore"]);
  if (!ignore || ignore.some((glob) => !globRegex(glob))) return undefined;
  const jobs = objectOf(doc.jobs) ? doc.jobs : undefined;
  const steps = objectOf(jobs?.["check-paths"]) ? (jobs["check-paths"] as { steps?: unknown }).steps : undefined;
  const step = Array.isArray(steps)
    ? steps.find((candidate) => objectOf(candidate) && candidate.id === "filter")
    : undefined;
  const script = objectOf(step) && typeof step.run === "string" ? step.run : undefined;
  if (!script) return undefined;
  const regex = /grep -qE '([^']+)'/.exec(script)?.[1];
  const never = /case "\$file" in ((?:[.\w-]+\/\*\|?)+)\) CONFIG_ONLY=false; break ;; esac/.exec(script)?.[1];
  const legal = /\*\/\*\) ;; ([A-Z-]+(?:\|[A-Z-]+)*)\) git cat-file/.exec(script)?.[1];
  const pushRuns =
    /if \[ "\$EVENT" = "push" \]; then SHOULD_RUN=true; else SHOULD_RUN=false; fi/.test(script);
  if (!regex || !SAFE_REGEX.test(regex) || !never || !legal || !pushRuns) return undefined;
  return {
    pushIgnore: ignore,
    configRegex: regex,
    never: never.split("|").map((glob) => glob.replace(/\*$/, "")),
    legal: legal.split("|"),
    pushBorrowsConfigOnly: !/BORROW=false/.test(script),
  };
}

function configOnly(rules: ValidationRules, files: readonly ChangedFile[]): boolean {
  if (files.length === 0) return false;
  const config = new RegExp(rules.configRegex);
  return files.every(({ path, removed }) => {
    if (rules.never.some((prefix) => path.startsWith(prefix))) return false;
    if (!path.includes("/") && rules.legal.includes(path) && !removed) return true;
    return config.test(path);
  });
}

/** Whether a push of these files starts a main run: false only when every path is ignored. */
export function pushStartsRun(rules: ValidationRules, files: readonly ChangedFile[]): boolean {
  if (files.length === 0) return true;
  const ignored = rules.pushIgnore.flatMap((glob) => globRegex(glob) ?? []);
  return !files.every(({ path }) => ignored.some((re) => re.test(path)));
}

export function prBorrows(rules: ValidationRules, files: readonly ChangedFile[]): boolean {
  return !configOnly(rules, files);
}

export function mergeBorrows(rules: ValidationRules, files: readonly ChangedFile[]): boolean {
  return pushStartsRun(rules, files) && (!configOnly(rules, files) || rules.pushBorrowsConfigOnly);
}

/** The files a delta changes, each rename counted as its removal and its addition. */
export function changedFiles(delta: readonly TemplateDeltaFile[]): ChangedFile[] {
  return delta.flatMap(({ path, status, previousPath }) => [
    { path, removed: status === "removed" },
    ...(previousPath ? [{ path: previousPath, removed: true }] : []),
  ]);
}

export function touchesValidation(files: readonly ChangedFile[]): boolean {
  return files.some(({ path }) => WORKFLOW_PATHS.includes(path));
}

/** Each of the three facts for one fork; a fact not read counts as borrowing. */
export interface ForkBorrow {
  /** The PR's Validation takes a lane on the shared environment. */
  pr: boolean;
  /** The merge's main run takes one. */
  merge: boolean;
  /** The merge starts a main run at all; false is a proved path-filtered push. */
  run: boolean;
  /** Which facts were read, so a false is proved rather than defaulted. */
  proved: { pr: boolean; merge: boolean; run: boolean };
  /** What the newest template merge's own push did, kept apart from the estimate above for what is ahead. */
  push?: {
    sha: string;
    merge: boolean;
    run: boolean;
    proved: { merge: boolean; run: boolean };
    /** The top folders of the merge's changed paths, a file at the root by its name, when they were read. */
    folders?: string[];
  };
}

interface Evidence {
  rules?: ValidationRules;
  files?: readonly ChangedFile[];
}

function fact(
  evidence: Evidence | undefined,
  decide: (rules: ValidationRules, files: readonly ChangedFile[]) => boolean,
): { value: boolean; proved: boolean } {
  return evidence?.rules && evidence.files
    ? { value: decide(evidence.rules, evidence.files), proved: true }
    : { value: true, proved: false };
}

/**
 * The three facts, each on its own evidence: a path can be config-only for the PR and still start a
 * borrowing main run. `push` is the evidence of the merge at `sha`, which settlement alone reads.
 */
export function forkBorrow(
  pr: Evidence | undefined,
  merge: Evidence | undefined,
  sha?: string,
  push: Evidence | undefined = merge,
): ForkBorrow {
  const p = fact(pr, prBorrows);
  const m = fact(merge, mergeBorrows);
  const r = fact(merge, pushStartsRun);
  const pushMerge = fact(push, mergeBorrows);
  const pushRun = fact(push, pushStartsRun);
  return {
    pr: p.value,
    merge: m.value,
    run: r.value,
    proved: { pr: p.proved, merge: m.proved, run: r.proved },
    ...(sha
      ? {
          push: {
            sha,
            merge: pushMerge.value,
            run: pushRun.value,
            proved: { merge: pushMerge.proved, run: pushRun.proved },
            ...(push?.files?.length ? { folders: topFolders(push.files) } : {}),
          },
        }
      : {}),
  };
}

function topFolders(files: readonly ChangedFile[]): string[] {
  const tops = files.map(({ path }) => {
    const slash = path.indexOf("/");
    return slash < 0 ? path : path.slice(0, slash + 1);
  });
  return [...new Set(tops)].sort();
}

const inSynced = (path: string, synced: NonNullable<TemplateFacts["synced"]>) =>
  consequenceOf(path, synced) !== null;

export function predicted(
  row: TemplateRow,
  facts: TemplateFacts,
  head: string | undefined,
  forkHead: string | undefined,
  reads: readonly ReadRecord[] | undefined,
): ChangedFile[] | undefined {
  const sync = facts.syncs?.[row.repo];
  const synced = facts.synced;
  if (!sync || !synced || sync.head !== head || sync.forkHead !== forkHead) return undefined;
  const complete =
    sync.pathRead === "complete" &&
    sync.treeRead === "complete" &&
    sync.paths !== undefined &&
    sync.codeowners !== undefined &&
    sync.notice !== undefined &&
    sync.dependabot !== undefined &&
    sync.dropped !== undefined;
  if (!complete || !reads) return undefined;
  return [
    ...(sync.paths ?? []).filter((path) => inSynced(path, synced)).map((path) => ({ path })),
    ...(sync.codeowners ? [{ path: ".github/CODEOWNERS" }] : []),
    ...(sync.notice ? [{ path: "NOTICE-OSDU-SPI" }] : []),
    ...(sync.dependabot ? [{ path: ".github/dependabot.yml" }] : []),
    ...(sync.dropped ?? []).map((path) => ({ path, removed: true })),
  ];
}

/** One fork's borrow facts from what the collector read, each fact falling back to borrowing when unread. */
export function borrowOf(input: {
  row: TemplateRow;
  repo: RepoFact | undefined;
  facts: TemplateFacts | undefined;
  templateHead: string | undefined;
  /** The campaign's merge, which the estimate below reads; undefined when the campaign has none. */
  mergeSha: string | undefined;
  /** The newest template merge of any campaign, whose push proof settlement reads. */
  pushSha: string | undefined;
  reads: readonly ReadRecord[] | undefined;
}): ForkBorrow {
  const { row, repo, facts, reads } = input;
  const evidence = facts?.borrow?.[row.repo];
  if (!facts || !evidence || !repo?.head || evidence.forkHead !== repo.head.sha) return forkBorrow(undefined, undefined);
  const current = (object: string | undefined) => !!object && templateReadCurrent(reads, object);
  const main = current(evidence.main?.read) ? evidence.main?.rules : undefined;

  let ahead: Evidence | undefined;
  const pr = row.pr;
  if (pr) {
    const proof = facts.proofs?.[`${row.repo}#${pr.number}`];
    const complete = proof?.delta && proof.headSha === pr.headSha && proof.reads.delta.every(current);
    const files = complete && proof.delta ? changedFiles(proof.delta) : undefined;
    if (files) {
      const own = evidence.pr?.headSha === pr.headSha && current(evidence.pr.read) ? evidence.pr.rules : undefined;
      ahead = { files, rules: touchesValidation(files) ? own : main };
    }
  } else {
    const files = predicted(row, facts, input.templateHead, repo.head.sha, reads);
    if (files) ahead = { files, rules: main };
  }

  const merged = evidence.merge;
  const settled =
    merged && merged.sha === input.pushSha && current(merged.reads.rules) && current(merged.reads.delta)
      ? { files: merged.files, rules: merged.rules }
      : undefined;
  // An open PR's merge is estimated from the PR, never from the merge that came before it.
  const afterMerge = input.mergeSha !== undefined && !pr;
  return forkBorrow(ahead, afterMerge ? settled : ahead, settled ? merged?.sha : undefined, settled);
}

export type ReleaseState = "at" | "behind" | "absent" | "unread";

/** Whether a fork's latest release tag carries the target: a proved absence counts zero, anything unread counts zero and adds `+`. */
export function releaseOf(input: {
  repo: RepoFact | undefined;
  facts: TemplateFacts | undefined;
  target: EffectiveTemplateTarget;
  githubRead: boolean;
  reads: readonly ReadRecord[] | undefined;
}): ReleaseState {
  const { repo } = input;
  if (!repo || !input.githubRead) return "unread";
  if (!repo.release) return "absent";
  const evidence = input.facts?.borrow?.[repo.repo]?.release;
  if (!evidence || evidence.tag !== repo.release.tag || !templateReadCurrent(input.reads, evidence.read)) {
    return "unread";
  }
  if (evidence.marker === null) return "absent";
  if (carriesTemplateTarget(input.target, evidence.marker)) return "at";
  const position = templatePosition(input.target, evidence.marker);
  return position !== undefined && position > 0 ? "behind" : "unread";
}
