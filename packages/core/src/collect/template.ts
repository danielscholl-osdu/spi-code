// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { saysThrottled } from "@spi-code/contracts";
import { z } from "zod";
import { githubUrl, TEMPLATE_REPO } from "../config.js";
import type { CoreContext } from "../context.js";
import type { ReadCompleteness, ReadRecord } from "../evidence/index.js";
import type {
  PrFact,
  RepoFact,
  TemplateChange,
  TemplateDeltaFile,
  TemplateFacts,
  TemplateProofFact,
} from "../facts.js";
import { ForgeError, type Gh } from "../forge.js";
import {
  mergeDeltaSchema,
  type Reader,
  readBorrowEvidence,
  readReleaseEvidence,
  releaseMarkerSchema,
  rulesValueSchema,
} from "./borrow.js";
import { GITHUB_READS_AT_ONCE } from "./github-read.js";
import { dependabotChanged } from "../model/next-sync.js";
import { semverCmp } from "../model/stack.js";
import { consequenceOf } from "../model/template.js";
import { isTemplateProofCandidate, templateProofKey, templateProofObject } from "../model/template-proof.js";
import { usedAtSchema } from "./recency.js";
import { errorText, pool, short } from "../util.js";

const commitSchema = z.object({
  sha: z.string(), parents: z.array(z.string()), message: z.string(),
  date: z.string(), url: z.string(),
});
type RawCommit = z.infer<typeof commitSchema>;
const positionSchema = z.object({
  status: z.string(), ahead_by: z.int().nonnegative(), behind_by: z.int().nonnegative(),
});
const compareSchema = positionSchema.extend({
  total_commits: z.int().nonnegative(), commits: z.array(commitSchema),
  base_commit: commitSchema,
  files: z.array(z.string()).optional(),
});
const pathsSchema = z.object({ dirs: z.array(z.string()), files: z.array(z.string()) });
const treeSchema = z.object({ truncated: z.boolean(), paths: z.array(z.string()) });
const proofPullSchema = z.object({
  headSha: z.string().min(1),
  baseSha: z.string().min(1),
  pullState: z.string().optional(),
  pullRefs: z.object({
    head: z.string(),
    base: z.string(),
    headRepo: z.string(),
    baseRepo: z.string(),
  }).optional(),
  autoMerge: z.boolean().optional(),
});
const proofCompareSchema = z.object({
  mergeBaseSha: z.string(),
  files: z.array(
    z.object({
      filename: z.string(),
      previous_filename: z.string().optional(),
      status: z.string(),
    }),
  ),
});
const proofBlobTreeSchema = z.object({
  truncated: z.boolean(),
  blobs: z.array(z.object({ path: z.string(), sha: z.string() })),
});
const proofRulesSchema = z.object({
  codeOwnerReview: z.boolean(),
  dismissStaleReviews: z.boolean(),
  lastPushApproval: z.boolean(),
  mergeQueueRequired: z.boolean().optional(),
  strict: z.boolean(),
  requiredChecks: z.array(
    z.object({ context: z.string(), integrationId: z.number().optional() }),
  ),
});
const proofReviewsSchema = z.array(z.object({
  headSha: z.string(),
  state: z.string(),
  reviewer: z.int().positive().optional(),
  submittedAt: z.string().optional(),
  authorAssociation: z.string().optional(),
}));
const proofRunSchema = z.object({
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  app: z.object({ id: z.int().positive(), slug: z.string().nullish() }).nullish(),
  output: z.object({ title: z.string().nullish() }).nullish(),
  head_sha: z.string().min(1).optional(),
});
const proofRunsSchema = z.array(proofRunSchema);
const proofStatusesSchema = z.array(z.object({ context: z.string(), state: z.string() }));
const variablesSchema = z.object({
  total: z.int().nonnegative(),
  values: z.record(z.string(), z.string()),
});
const completenessSchema = z.union([
  z.object({ kind: z.literal("complete") }),
  z.object({ kind: z.literal("cut"), reason: z.string().min(1), read: z.int().nonnegative(), total: z.int().nonnegative() }),
]).refine((value) => value.kind === "complete" || value.read <= value.total, "Read count exceeds total");
const recordSchema = z.object({
  source: z.string().min(1), object: z.string().min(1), observedAt: z.iso.datetime({ offset: true }),
  completeness: completenessSchema, failure: z.string().min(1).optional(),
  retainedFrom: z.iso.datetime({ offset: true }).optional(),
});
export type TemplateState = Record<string, { value: unknown; record: ReadRecord; usedAt?: string }>;
export const templateStateSchema: z.ZodType<TemplateState> = z.record(z.string(), z.object({
  value: z.union([
    compareSchema,
    positionSchema,
    pathsSchema,
    treeSchema,
    proofPullSchema,
    proofCompareSchema,
    proofBlobTreeSchema,
    proofRulesSchema,
    proofReviewsSchema,
    proofRunsSchema,
    proofStatusesSchema,
    variablesSchema,
    rulesValueSchema,
    mergeDeltaSchema,
    releaseMarkerSchema,
    z.string(),
    z.boolean(),
    z.array(z.string()),
  ]),
  record: recordSchema,
  usedAt: usedAtSchema,
}));
export interface TemplateRead extends TemplateFacts {
  state: TemplateState;
  reads: ReadRecord[];
}

const SYNC_CONFIG_JQ =
  '.content | gsub("\\n"; "") | @base64d | fromjson | .sync_rules | {dirs: [.directories[]?.path], files: ([.files[]?.path] + [.workflows.template_workflows[]?.path])}';
const COMPARE_JQ =
  "{status, ahead_by, behind_by, total_commits, files: [.files[]?.filename], base_commit: .base_commit | {sha, parents: [.parents[].sha], message: .commit.message, date: .commit.committer.date, url: .html_url}, commits: [.commits[] | {sha, parents: [.parents[].sha], message: .commit.message, date: .commit.committer.date, url: .html_url}]}";
const POSITION_JQ = "{status, ahead_by, behind_by}";
const TREE_JQ = "{truncated: (.truncated // false), paths: [.tree[]? | .path]}";
const contentSchema = z.object({ text: z.string() });
const CONTENT_JQ = '{text: (.content | gsub("\\n"; "") | @base64d)}';
const LABEL_TAGS = 5;
// The releases the timeline can draw: the newest, and two before it for a fleet that lags.
const TIMELINE_RELEASES = 3;
export const TEMPLATE_COMPARE_PAGES = 10;

function proofDelta(
  files: z.infer<typeof proofCompareSchema>["files"],
  base: z.infer<typeof proofBlobTreeSchema>,
  head: z.infer<typeof proofBlobTreeSchema>,
): TemplateDeltaFile[] | undefined {
  const before = new Map(base.blobs.map(({ path, sha }) => [path, sha]));
  const after = new Map(head.blobs.map(({ path, sha }) => [path, sha]));
  const delta: TemplateDeltaFile[] = [];
  for (const file of files) {
    const path = file.filename;
    const previousPath = file.previous_filename;
    const oldPath = previousPath ?? path;
    const entry: TemplateDeltaFile = {
      path,
      status: file.status,
      ...(previousPath ? { previousPath } : {}),
    };
    if (file.status !== "added") {
      const sha = before.get(oldPath);
      if (!sha) return undefined;
      entry.before = sha;
    }
    if (file.status !== "removed") {
      const sha = after.get(path);
      if (!sha) return undefined;
      entry.after = sha;
    }
    delta.push(entry);
  }
  return delta.sort((a, b) => a.path.localeCompare(b.path));
}

function codeownersFor(text: string, paths: readonly string[]): string[][] | undefined {
  const rules = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .flatMap((line) => {
      const [pattern, ...owners] = line.split(/\s+/);
      return pattern && owners.length > 0 ? [{ pattern, owners }] : [];
    });
  const matches = (pattern: string, path: string) => {
    const anywhere = !pattern.includes("/");
    let source = pattern.startsWith("/") ? pattern.slice(1) : pattern;
    if (source.endsWith("/")) source += "**";
    const escaped = source
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replaceAll("**", "__DOUBLESTAR__")
      .replaceAll("*", "[^/]*")
      .replaceAll("?", "[^/]")
      .replaceAll("__DOUBLESTAR__", ".*");
    const prefix = anywhere ? "(?:^|.*/)" : "^";
    return new RegExp(`${prefix}${escaped}$`).test(path);
  };
  if (rules.length === 0) return undefined;
  return paths.map((path) => {
    let owners: string[] = [];
    for (const rule of rules) if (matches(rule.pattern, path)) owners = rule.owners;
    return owners;
  });
}

export function changeOf(c: RawCommit): TemplateChange {
  const lines = c.message.split(/\r?\n/);
  const parent = c.parents[0];
  const merge = /^Merge pull request #(\d+) from \S+/.exec(lines[0] ?? "");
  if (merge) {
    const title = lines.slice(1).find((l) => l.trim().length > 0)?.trim() ?? lines[0] ?? "";
    const pr = Number(merge[1]);
    return { sha: c.sha, parent, title, pr, url: githubUrl(TEMPLATE_REPO, `/pull/${pr}`), at: c.date };
  }
  const subject = (lines[0] ?? "").trim();
  const squash = /\(#(\d+)\)$/.exec(subject);
  return {
    sha: c.sha, parent, title: subject, pr: squash ? Number(squash[1]) : undefined,
    url: squash ? githubUrl(TEMPLATE_REPO, `/pull/${squash[1]}`) : c.url, at: c.date,
  };
}

export function firstParentChanges(head: string, commits: readonly RawCommit[]): TemplateChange[] {
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  const out: TemplateChange[] = [];
  let cur = bySha.get(head);
  while (cur) {
    out.push(changeOf(cur));
    cur = cur.parents[0] ? bySha.get(cur.parents[0]) : undefined;
  }
  return out;
}

const comparePath = (base: string, head: string) => `repos/${TEMPLATE_REPO}/compare/${base}...${head}`;
type Loaded<T> = { value: T; completeness?: ReadCompleteness };

function templateReader(now: Date, stored: unknown) {
  const observedAt = now.toISOString();
  const parsed = templateStateSchema.safeParse(stored);
  const state: TemplateState = parsed.success ? { ...parsed.data } : {};
  const reads: ReadRecord[] = [];
  let throttle: string | undefined;
  const invalid = (object: string, failure: string) => reads.push({
    source: "persist", object, observedAt, completeness: { kind: "complete" }, failure,
  });
  if (!parsed.success) invalid("template", parsed.error.message);

  async function read<T>(
    object: string, schema: z.ZodType<T>, load: () => Promise<Loaded<T>>,
    retained?: ReadRecord, cacheKey = object, reuseCut = false, fresh = false,
  ): Promise<T | undefined> {
    let cached = state[cacheKey];
    if (cached && !fresh) {
      const checked = schema.safeParse(cached.value);
      if (!checked.success) {
        invalid(cacheKey, checked.error.message);
        delete state[cacheKey];
        cached = undefined;
      } else if (cached.record.failure === undefined && (cached.record.completeness.kind === "complete" || reuseCut)) {
        state[cacheKey] = { ...cached, usedAt: observedAt };
        reads.push(cached.record);
        return checked.data;
      }
    }
    try {
      if (throttle) throw new Error(throttle);
      const loaded = await load();
      const value = schema.parse(loaded.value);
      const record: ReadRecord = {
        source: TEMPLATE_REPO, object, observedAt,
        completeness: loaded.completeness ?? { kind: "complete" },
      };
      state[cacheKey] = { value, record, usedAt: observedAt };
      reads.push(record);
      return value;
    } catch (error) {
      let failure = errorText(error) || "Unknown error";
      if (error instanceof ForgeError && (error.kind === "throttle" || /\bHTTP 429\b/.test(failure))) {
        failure = saysThrottled(failure) ? failure : `GitHub throttled the read (${failure})`;
      }
      if (saysThrottled(failure)) throttle ??= failure;
      const last = cached?.record ?? retained;
      const retainedFrom = last?.retainedFrom ?? (last?.failure === undefined ? last?.observedAt : undefined);
      const record: ReadRecord = {
        source: TEMPLATE_REPO, object, observedAt,
        completeness: last?.completeness ?? { kind: "complete" },
        failure,
        ...(retainedFrom ? { retainedFrom } : {}),
      };
      reads.push(record);
      if (cached) {
        state[cacheKey] = { value: cached.value, record, usedAt: observedAt };
        return schema.parse(cached.value);
      }
      return undefined;
    }
  }

  return { state, reads, read, observedAt };
}

export async function readTemplate(
  ctx: CoreContext,
  gh: Gh,
  repos: Record<string, RepoFact>,
  stored: unknown = {},
  previous?: TemplateRead,
): Promise<TemplateRead> {
  const { state, reads, read, observedAt } = templateReader(ctx.clock.now(), stored);
  const template = repos[TEMPLATE_REPO];
  const head = template?.head?.sha;
  const latestTag = template?.release?.tag;
  const facts: TemplateRead = { latestTag, compares: {}, state, reads };
  if (!head) return facts;

  let tags: string[] = [];
  // Main proved on the newest tag by this sweep's own read; a kept count says nothing about a moved head.
  let onTag = false;
  if (latestTag) {
    const path = `repos/${TEMPLATE_REPO}/tags?per_page=100`;
    tags = await read(path, z.array(z.string()), async () => {
      const names = (await gh.pages<string[]>(path, "[.[].name]")).flat();
      const list = names.filter((t) => /^v?\d+\.\d+\.\d+$/.test(t)).sort((a, b) => semverCmp(b, a));
      if (!list.includes(latestTag)) list.unshift(latestTag);
      return { value: list };
    }, undefined, `${path}@${latestTag}`) ?? [latestTag];
    const pathAhead = comparePath(latestTag, head);
    const priorAhead = previous?.mainAhead === undefined || previous.latestTag !== latestTag ? undefined
      : previous.reads.find((r) => r.object.startsWith(comparePath(latestTag, "")));
    const cmp = await read(pathAhead, positionSchema, async () => ({
      value: await gh.rest(pathAhead, POSITION_JQ),
    }), priorAhead, `position:${pathAhead}`);
    onTag = cmp?.status === "identical";
    if (cmp) facts.mainAhead = cmp.status === "identical" ? 0 : cmp.ahead_by;
    else if (priorAhead) facts.mainAhead = previous?.mainAhead;
  }

  async function label(marker: string, priorLabel?: string): Promise<string> {
    for (const tag of tags.slice(0, LABEL_TAGS)) {
      const path = comparePath(tag, marker);
      const cmp = await read(path, positionSchema, async () => ({ value: await gh.rest(path, POSITION_JQ) }),
        priorLabel === undefined ? undefined : previous?.reads.find((r) => r.object === path)
          ?? previous?.reads.find((r) =>
            r.object.startsWith(`repos/${TEMPLATE_REPO}/compare/`) && r.object.endsWith(`...${marker}`)),
        `position:${path}`);
      if (!cmp) return priorLabel ?? short(marker);
      if (cmp.status === "identical") return tag;
      if (cmp.status === "ahead") return `${tag} +${cmp.ahead_by}`;
    }
    return short(marker);
  }

  async function walk(path: string) {
    const result = compareSchema.parse(await gh.rest(`${path}?per_page=100&page=1`, COMPARE_JQ));
    const newest: RawCommit[] = [];
    let pages = 1;
    if (result.commits.length === 0 && result.total_commits > 0) {
      throw new Error("Template compare ended before total_commits");
    }
    // Compare pages are oldest-first. Spend the remaining calls on the head's
    // end of the history so even a cut walk includes the newest changes.
    for (let page = Math.ceil(result.total_commits / 100); page > 1 && pages < TEMPLATE_COMPARE_PAGES; page--) {
      const batch = compareSchema.parse(await gh.rest(`${path}?per_page=100&page=${page}`, COMPARE_JQ));
      if (batch.commits.length === 0) throw new Error("Template compare ended before total_commits");
      newest.unshift(...batch.commits);
      pages++;
    }
    const commits = [...result.commits, ...newest];
    if (commits.length >= result.total_commits) return { value: { ...result, commits } };
    return {
      value: { ...result, commits },
      completeness: { kind: "cut" as const, reason: "Template commit page limit", read: commits.length, total: result.total_commits },
    };
  }

  // A range of first-parent changes, newest first. One between two tags never changes, so its read is kept.
  async function range(base: string, to: string, tip?: string): Promise<TemplateChange[] | undefined> {
    const path = comparePath(base, to);
    const cmp = await read(path, compareSchema, () => walk(path), previous?.reads.find((r) => r.object === path), `range:${path}`);
    if (!cmp || cmp.commits.length < cmp.total_commits) return undefined;
    const last = tip ?? cmp.commits.at(-1)?.sha;
    return last ? firstParentChanges(last, cmp.commits) : [];
  }
  if (latestTag) {
    const since = onTag ? [] : await range(latestTag, head, head);
    if (since) facts.sinceRelease = since;
    else if (previous?.sinceRelease?.[0]?.sha === head) facts.sinceRelease = previous.sinceRelease;
    const history: NonNullable<TemplateRead["releases"]> = [];
    for (const [at, tag] of tags.slice(0, TIMELINE_RELEASES).entries()) {
      const before = tags[at + 1];
      const changes = before ? await range(before, tag) : undefined;
      const kept = changes ?? previous?.releases?.find((release) => release.tag === tag)?.changes;
      if (!kept) break;
      history.push({ tag, changes: kept });
    }
    if (history.length > 0) facts.releases = history;
  }

  const releases = await readReleaseEvidence(gh, repos, ctx.fleet.forks, read);
  const markers = [...new Set([
    ...ctx.fleet.forks.map((f) => repos[f.repo]?.marker),
    ...Object.values(releases).map(({ marker }) => marker),
  ].filter((m): m is string => !!m))];
  const markerChanges: Record<string, TemplateChange> = {};
  for (const marker of markers) {
    const path = comparePath(marker, head);
    const prior = previous?.compares[marker];
    const priorRead = prior && previous.reads.find((r) => r.object.startsWith(comparePath(marker, "")));
    const cmp = await read(path, compareSchema, () => walk(path), priorRead);
    if (cmp) {
      facts.compares[marker] = {
        marker, head, label: await label(marker, prior?.label),
        aheadBy: cmp.status === "identical" ? 0 : cmp.ahead_by,
        shas: cmp.commits.map((c) => c.sha),
        changes: firstParentChanges(head, cmp.commits),
        ...(cmp.files ? { netPaths: cmp.files } : {}),
      };
      if (cmp.base_commit) markerChanges[marker] = changeOf(cmp.base_commit);
    } else if (prior) {
      facts.compares[marker] = prior;
    }
    if (previous?.markers?.[marker]) markerChanges[marker] ??= previous.markers[marker];
  }
  if (Object.keys(markerChanges).length > 0) facts.markers = markerChanges;

  facts.files = {};
  // The timeline asks what each change past the release before the newest reaches.
  const changes = [
    ...Object.values(facts.compares).flatMap((c) => c.changes),
    ...Object.values(markerChanges),
    ...(facts.sinceRelease ?? []),
    ...(facts.releases?.[0]?.changes ?? []),
  ];
  for (const c of new Map(changes.map((c) => [c.sha, c])).values()) {
    if (!c.parent) continue;
    const path = comparePath(c.parent, c.sha);
    const object = `files:${path}`;
    const priorFiles = previous?.files?.[c.sha];
    const files = await read(object, z.array(z.string()), async () => {
      const value = z.array(z.string()).parse(await gh.rest(path, "[.files[]?.filename]"));
      // GitHub only returns files on the first compare page, capped at 300.
      return { value, ...(value.length >= 300 ? {
        completeness: { kind: "cut" as const, reason: "GitHub compare file limit (total unknown)", read: value.length, total: value.length },
      } : {}) };
    }, priorFiles === undefined ? undefined : previous?.reads.find((r) => r.object === object), object, true);
    const retainedFiles = files ?? priorFiles;
    if (retainedFiles !== undefined) facts.files[c.sha] = retainedFiles;
  }

  const syncPath = `repos/${TEMPLATE_REPO}/contents/.github/sync-config.json?ref=${head}`;
  const priorSync = previous?.synced && previous.reads.find((r) => r.object.includes("/contents/.github/sync-config.json"));
  const synced = await read(syncPath, pathsSchema, async () => ({
    value: await gh.rest(syncPath, SYNC_CONFIG_JQ),
  }), priorSync);
  if (synced ?? previous?.synced) facts.synced = synced ?? previous?.synced;

  const quality = (record: ReadRecord | undefined, cut = false) => {
    if (!record) return "unread" as const;
    if (record.failure) return record.retainedFrom ? "retained" as const : "unread" as const;
    if (record.completeness.kind === "cut" || cut) return "cut" as const;
    return "complete" as const;
  };
  const templateTreePath = `repos/${TEMPLATE_REPO}/git/trees/${head}?recursive=1`;
  const priorTemplateTree = previous?.templatePaths;
  const priorTemplateTreeRead = previous?.reads.find((record) => record.object === templateTreePath);
  const templateTree = await read(templateTreePath, treeSchema, async () => ({
    value: await gh.rest(templateTreePath, TREE_JQ),
  }), priorTemplateTreeRead);
  if (templateTree) facts.templatePaths = templateTree.paths;
  else if (priorTemplateTree) facts.templatePaths = priorTemplateTree;

  facts.syncs = {};
  for (const fork of ctx.fleet.forks) {
    const repo = repos[fork.repo];
    if (!repo?.head) continue;
    const marker = repo.marker;
    const compare = marker ? facts.compares[marker] : undefined;
    const comparePathForFork = marker ? comparePath(marker, head) : undefined;
    const compareRead = comparePathForFork
      ? reads.find((record) => record.object === comparePathForFork)
      : undefined;
    const forkTreePath = `repos/${fork.repo}/git/trees/${repo.head.sha}?recursive=1`;
    const priorEvidence = previous?.syncs?.[fork.repo];
    const priorTreeRead = previous?.reads.find((record) => record.object === forkTreePath);
    const forkTree = await read(forkTreePath, treeSchema, async () => ({
      value: await gh.rest(forkTreePath, TREE_JQ),
    }), priorTreeRead);
    const tracked = forkTree?.paths ?? priorEvidence?.tracked;
    const treeRecord = reads.find((record) => record.object === forkTreePath);
    const treeRead = quality(treeRecord, forkTree?.truncated);
    const pathRead = compare?.netPaths === undefined
      ? "unread"
      : quality(compareRead, compare.netPaths.length >= 300);
    const templateComplete = quality(
      reads.find((record) => record.object === templateTreePath),
      templateTree?.truncated,
    ) === "complete";
    const dropped =
      treeRead === "complete" && templateComplete && facts.synced
        ? facts.synced.files.filter(
            (path) => !facts.templatePaths?.includes(path) && tracked?.includes(path),
          )
        : undefined;
    const present = (path: string) => tracked?.includes(path);
    const codeownersMissing = present(".github/CODEOWNERS") === false;
    const noticeMissing = present("NOTICE-OSDU-SPI") === false;
    let codeowners = codeownersMissing ? undefined : false;
    let notice = noticeMissing ? undefined : false;
    if (treeRead === "complete" && tracked && (codeownersMissing || noticeMissing)) {
      const variablesObject = `repos/${fork.repo}/actions/variables?per_page=100&page=1`;
      const variables = await read(
        variablesObject,
        variablesSchema,
        async () => {
          const raw = await gh.rest<{
            total_count: number;
            variables: { name: string; value: string }[];
          }>(variablesObject);
          const value = {
            total: raw.total_count,
            values: Object.fromEntries(raw.variables.map(({ name, value }) => [name, value])),
          };
          return {
            value,
            ...(value.total > Object.keys(value.values).length
              ? {
                  completeness: {
                    kind: "cut" as const,
                    reason: "Actions variables page",
                    read: Object.keys(value.values).length,
                    total: value.total,
                  },
                }
              : {}),
          };
        },
        previous?.reads.find((record) => record.object === variablesObject),
        variablesObject,
        false,
        true,
      );
      const variablesComplete =
        quality(reads.find((record) => record.object === variablesObject)) === "complete";
      if (variables && variablesComplete && templateComplete) {
        const owners = variables.values.CODEOWNERS;
        const upstream = variables.values.UPSTREAM_REPO_URL;
        const codeownersResource = facts.templatePaths?.includes(
          ".github/fork-resources/CODEOWNERS",
        );
        if (codeownersMissing) {
          if (!codeownersResource || !owners?.startsWith("@")) {
            codeowners = false;
          } else {
            const azure = new Set(
              tracked.flatMap((path) => {
                const match = /^provider\/([a-z0-9][a-z0-9-]*)-azure\//.exec(path);
                return match?.[1] ? [match[1]] : [];
              }),
            );
            const filterPresent = tracked.includes(".github/upstream-filter.yml");
            const rendererPresent = tracked.includes(
              ".github/actions/upstream-filter/fork_resources.py",
            );
            const plantedService =
              !filterPresent &&
              upstream &&
              /^https?:\/\/[A-Za-z0-9.-]+\/.+/.test(upstream);
            if (azure.size === 1 && (!filterPresent || !rendererPresent)) codeowners = true;
            else if (azure.size === 0 && plantedService) codeowners = true;
          }
        }
        if (noticeMissing) {
          const noticeResource = facts.templatePaths?.includes(
            ".github/fork-resources/NOTICE-OSDU-SPI",
          );
          const renderer = tracked.includes(
            ".github/actions/upstream-filter/fork_resources.py",
          );
          const java = tracked.some((path) => path.endsWith(".java"));
          notice =
            noticeResource && upstream && renderer && java ? undefined : false;
        }
      }
    }
    let dependabot: boolean | undefined;
    if (tracked && (
      !tracked.includes(".github/upstream-filter.yml") ||
      !tracked.includes(".github/actions/upstream-filter/fork_resources.py")
    )) {
      dependabot = false;
    } else if (tracked && templateComplete) {
      const resource = ".github/fork-resources/dependabot.yml";
      if (!facts.templatePaths?.includes(resource)) {
        dependabot = false;
      } else {
        const filterObject = `repos/${fork.repo}/contents/.github/upstream-filter.yml?ref=${repo.head.sha}`;
        const dependabotObject = `repos/${fork.repo}/contents/.github/dependabot.yml?ref=${repo.head.sha}`;
        const templateObject = `${templateTreePath}:${resource}`;
        const filter = await read(filterObject, z.string(), async () => ({
          value: contentSchema.parse(await gh.rest(filterObject, CONTENT_JQ)).text,
        }), previous?.reads.find((record) => record.object === filterObject));
        const resourceRead = await read(templateObject, z.string(), async () => ({
          value: contentSchema.parse(await gh.rest(
            `repos/${TEMPLATE_REPO}/contents/${resource}?ref=${head}`,
            CONTENT_JQ,
          )).text,
        }), previous?.reads.find((record) => record.object === templateObject));
        const current = tracked.includes(".github/dependabot.yml")
          ? await read(dependabotObject, z.string(), async () => ({
              value: contentSchema.parse(await gh.rest(dependabotObject, CONTENT_JQ)).text,
            }), previous?.reads.find((record) => record.object === dependabotObject))
          : undefined;
        const contentReads = [
          reads.find((record) => record.object === filterObject),
          reads.find((record) => record.object === templateObject),
          ...(tracked.includes(".github/dependabot.yml")
            ? [reads.find((record) => record.object === dependabotObject)]
            : []),
        ];
        if (
          filter !== undefined &&
          resourceRead !== undefined &&
          contentReads.every((record) => quality(record) === "complete")
        ) {
          dependabot = dependabotChanged(resourceRead, filter, tracked, current);
        }
      }
    }
    const evidenceRecord = compareRead ?? treeRecord;
    facts.syncs[fork.repo] = {
      head,
      forkHead: repo.head.sha,
      markerRead: true,
      ...(repo.marker ? { marker: repo.marker } : { marker: null }),
      observedAt: evidenceRecord?.observedAt ?? observedAt,
      ...(compare?.netPaths ? { paths: compare.netPaths } : {}),
      pathRead,
      ...(tracked ? { tracked } : {}),
      treeRead,
      ...(codeowners !== undefined ? { codeowners } : {}),
      ...(notice !== undefined ? { notice } : {}),
      ...(dependabot !== undefined ? { dependabot } : {}),
      ...(dropped ? { dropped } : {}),
    };
  }

  const labelShas = new Set(ctx.fleet.forks.flatMap((f) =>
    (repos[f.repo]?.prs ?? []).map((p) => p.headMarker).filter((m): m is string => !!m && m !== repos[f.repo]?.marker)));
  const syncedPaths = facts.synced;
  if (syncedPaths) {
    const reaching = changes.find((change) =>
      facts.files?.[change.sha]?.some((path) =>
        consequenceOf(path, syncedPaths) !== null));
    if (reaching) labelShas.add(reaching.sha);
  }
  const targets: Record<string, string> = {};
  for (const sha of labelShas) targets[sha] = await label(sha, previous?.targets?.[sha]);
  if (labelShas.size > 0) facts.targets = targets;

  const proofPrs = ctx.fleet.forks.flatMap(({ repo }) =>
    (repos[repo]?.prs ?? [])
      .filter(isTemplateProofCandidate)
      .map((pr) => ({ repo, pr })),
  );
  if (proofPrs.length > 0) facts.proofs = await readProofs(gh, read, proofPrs);
  const borrow = await readBorrowEvidence(ctx, gh, repos, facts, releases, read);
  if (Object.keys(borrow).length > 0) facts.borrow = borrow;
  facts.reads = [...new Map(reads.map((r) => [`${r.source}:${r.object}`, r])).values()];
  return facts;
}

async function readProofs(gh: Gh, read: Reader, proofPrs: readonly { repo: string; pr: PrFact }[]) {
  const viewerObject = templateProofObject(TEMPLATE_REPO, "viewer", "viewer");
  const viewer = await read(viewerObject, z.string(), async () => ({
    value: z.object({ login: z.string() }).parse(await gh.rest("user")).login,
  }), undefined, viewerObject, false, true);

  const proofs = await pool(proofPrs, GITHUB_READS_AT_ONCE, async ({ repo, pr }) => {
    const pullObject = templateProofObject(repo, pr.number, "pull");
    const pull = await read(pullObject, proofPullSchema, async () => {
      const ref = z.object({
        sha: z.string(),
        ref: z.string().nullish(),
        repo: z.object({ full_name: z.string() }).nullish(),
      });
      const raw = z.object({
        head: ref,
        base: ref,
        state: z.string().optional(),
        auto_merge: z.record(z.string(), z.unknown()).nullable().optional(),
      }).parse(await gh.rest(`repos/${repo}/pulls/${pr.number}`));
      return {
        value: {
          headSha: raw.head.sha,
          baseSha: raw.base.sha,
          ...(raw.state ? { pullState: raw.state.toUpperCase() } : {}),
          ...(raw.head.ref && raw.base.ref && raw.head.repo?.full_name && raw.base.repo?.full_name
            ? { pullRefs: {
                head: raw.head.ref,
                base: raw.base.ref,
                headRepo: raw.head.repo.full_name,
                baseRepo: raw.base.repo.full_name,
              } }
            : {}),
          ...(raw.auto_merge !== undefined ? { autoMerge: raw.auto_merge !== null } : {}),
        },
      };
    }, undefined, pullObject, false, true);
    if (!pull) return undefined;

    const deltaObject = templateProofObject(
      repo,
      pr.number,
      "delta",
      pull.baseSha,
      pull.headSha,
    );
    const compared = await read(deltaObject, proofCompareSchema, async () => {
      const raw = z.object({
        merge_base_commit: z.object({ sha: z.string() }),
        files: proofCompareSchema.shape.files,
      }).parse(await gh.rest(`repos/${repo}/compare/${pull.baseSha}...${pull.headSha}`));
      const value = { mergeBaseSha: raw.merge_base_commit.sha, files: raw.files };
      return {
        value,
        ...(value.files.length >= 300
          ? {
              completeness: {
                kind: "cut" as const,
                reason: "GitHub compare file limit",
                read: value.files.length,
                total: value.files.length,
              },
            }
          : {}),
      };
    });
    const baseObject = compared
      ? templateProofObject(repo, pr.number, "tree", compared.mergeBaseSha)
      : undefined;
    const headObject = templateProofObject(repo, pr.number, "tree", pull.headSha);
    const tree = async (object: string, sha: string) => read(
      object,
      proofBlobTreeSchema,
      async () => {
        const raw = z.object({
          truncated: z.boolean(),
          tree: z.array(z.object({
            path: z.string(),
            sha: z.string(),
            type: z.string(),
          })),
        }).parse(await gh.rest(`repos/${repo}/git/trees/${sha}?recursive=1`));
        const value = {
          truncated: raw.truncated,
          blobs: raw.tree
            .filter(({ type }) => type === "blob")
            .map(({ path, sha: blob }) => ({ path, sha: blob })),
        };
        return {
          value,
          ...(raw.truncated
            ? {
                completeness: {
                  kind: "cut" as const,
                  reason: "Git tree truncated",
                  read: value.blobs.length,
                  total: value.blobs.length,
                },
              }
            : {}),
        };
      },
    );
    const baseTree = baseObject && compared && await tree(baseObject, compared.mergeBaseSha);
    const headTree = compared && await tree(headObject, pull.headSha);
    const delta = compared && baseTree && headTree
      ? proofDelta(compared.files, baseTree, headTree)
      : undefined;

    const rulesObject = templateProofObject(repo, pr.number, "rules", pr.base);
    const rules = await read(rulesObject, proofRulesSchema, async () => {
      const raw = z.array(
        z.object({
          type: z.string(),
          parameters: z.record(z.string(), z.unknown()).optional(),
        }),
      ).parse(await gh.rest(
        `repos/${repo}/rules/branches/${encodeURIComponent(pr.base)}?per_page=100&page=1`,
      ));
      const pullRules = raw.filter(({ type }) => type === "pull_request");
      const checkRules = raw.filter(({ type }) => type === "required_status_checks");
      const bool = (parameters: Record<string, unknown> | undefined, name: string) =>
        parameters?.[name] === true;
      const requiredChecks = checkRules.flatMap(({ parameters }) => {
        const checks = z
          .array(
            z.object({
              context: z.string().min(1),
              integration_id: z.int().positive().nullable().optional(),
            }),
          )
          .parse(parameters?.required_status_checks);
        return checks.map(({ context, integration_id }) => ({
          context,
          ...(integration_id === null || integration_id === undefined
            ? {}
            : { integrationId: integration_id }),
        }));
      });
      return {
        value: {
          codeOwnerReview: pullRules.some(({ parameters }) =>
            bool(parameters, "require_code_owner_review")),
          dismissStaleReviews: pullRules.some(({ parameters }) =>
            bool(parameters, "dismiss_stale_reviews_on_push")),
          lastPushApproval: pullRules.some(({ parameters }) =>
            bool(parameters, "require_last_push_approval")),
          mergeQueueRequired: raw.some(({ type }) => type === "merge_queue"),
          strict: checkRules.length > 0 && checkRules.every(({ parameters }) =>
            bool(parameters, "strict_required_status_checks_policy")),
          requiredChecks: [
            ...new Map(
              requiredChecks.map(
                (check) =>
                  [`${check.context}\0${check.integrationId ?? ""}`, check] as const,
              ),
            ).values(),
          ],
        },
        ...(raw.length >= 100
          ? {
              completeness: {
                kind: "cut" as const,
                reason: "GitHub branch rules page limit",
                read: raw.length,
                total: raw.length,
              },
            }
          : {}),
      };
    }, undefined, rulesObject, false, true);

    const reviewsObject = templateProofObject(repo, pr.number, "reviews", pull.headSha);
    const reviews = await read(reviewsObject, proofReviewsSchema, async () => {
      const raw = z.array(
        z.object({
          commit_id: z.string(),
          state: z.string(),
          user: z.object({ id: z.int().positive() }).nullish(),
          author_association: z.string().nullish(),
          submitted_at: z.string().nullish(),
        }),
      ).parse(await gh.rest(`repos/${repo}/pulls/${pr.number}/reviews?per_page=100&page=1`));
      return {
        value: raw.map(({ commit_id, state, user, author_association, submitted_at }) => ({
          headSha: commit_id,
          state,
          ...(user ? { reviewer: user.id } : {}),
          ...(author_association ? { authorAssociation: author_association } : {}),
          ...(submitted_at ? { submittedAt: submitted_at } : {}),
        })),
        ...(raw.length >= 100
          ? {
              completeness: {
                kind: "cut" as const,
                reason: "GitHub review page limit",
                read: raw.length,
                total: raw.length,
              },
            }
          : {}),
      };
    }, undefined, reviewsObject, false, true);

    const checksObject = templateProofObject(repo, pr.number, "checks", pull.headSha);
    const statusesObject = templateProofObject(repo, pr.number, "statuses", pull.headSha);
    const runs = await read(checksObject, proofRunsSchema, async () => {
      const raw = z.object({
        total_count: z.int().nonnegative(),
        check_runs: proofRunsSchema,
      }).parse(await gh.rest(
        `repos/${repo}/commits/${pull.headSha}/check-runs?filter=latest&per_page=100&page=1`,
      ));
      if (raw.check_runs.some((run) => run.head_sha !== undefined && run.head_sha !== pull.headSha)) {
        throw new Error("GitHub returned check runs for a different head");
      }
      if (raw.total_count < raw.check_runs.length) {
        throw new Error("GitHub returned an inconsistent check run count");
      }
      return {
        value: raw.check_runs,
        ...(raw.total_count > raw.check_runs.length
          ? {
              completeness: {
                kind: "cut" as const,
                reason: "GitHub check-run page limit",
                read: raw.check_runs.length,
                total: raw.total_count,
              },
            }
          : {}),
      };
    }, undefined, checksObject, false, true);
    const statuses = await read(statusesObject, proofStatusesSchema, async () => {
      const raw = z.object({
        statuses: z.array(z.object({ context: z.string(), state: z.string() })),
        total_count: z.int().nonnegative(),
        sha: z.string().min(1).optional(),
      }).parse(await gh.rest(
        `repos/${repo}/commits/${pull.headSha}/status?per_page=100&page=1`,
      ));
      if (raw.sha !== undefined && raw.sha !== pull.headSha) {
        throw new Error("GitHub returned commit statuses for a different head");
      }
      if (raw.total_count < raw.statuses.length) {
        throw new Error("GitHub returned an inconsistent commit status count");
      }
      return {
        value: raw.statuses,
        ...(raw.total_count > raw.statuses.length || raw.statuses.length >= 100
          ? {
              completeness: {
                kind: "cut" as const,
                reason: "GitHub commit status page limit",
                read: raw.statuses.length,
                total: Math.max(raw.total_count, raw.statuses.length),
              },
            }
          : {}),
      };
    }, undefined, statusesObject, false, true);
    const checks = runs && statuses
      ? {
          runs: runs.map((run) => ({
            context: run.name,
            status: run.status.toUpperCase(),
            ...(run.conclusion ? { conclusion: run.conclusion.toUpperCase() } : {}),
            ...(run.app?.id !== undefined ? { appId: run.app.id } : {}),
            ...(run.app?.slug ? { appSlug: run.app.slug } : {}),
            ...(run.output?.title ? { title: run.output.title } : {}),
          })),
          statuses: statuses.map((status) => ({
            ...status,
            state: status.state.toUpperCase(),
          })),
        }
      : undefined;

    const codeownersObject = templateProofObject(repo, pr.number, "codeowners", pull.baseSha);
    const codeowners = compared && await read(codeownersObject, z.string(), async () => ({
      value: contentSchema.parse(
        await gh.rest(`repos/${repo}/contents/.github/CODEOWNERS?ref=${pull.baseSha}`, CONTENT_JQ),
      ).text,
    }));
    const owned = delta && codeowners ? codeownersFor(codeowners, delta.map(({ path }) => path)) : undefined;
    const memberships = new Map<string, boolean | undefined>();
    const membershipObjects: string[] = [];
    const teams = new Set(
      (owned ?? []).flatMap((owners) =>
        owners.flatMap((owner) => {
          const match = /^@([^/]+)\/([^/\s]+)$/.exec(owner);
          return match ? [`${match[1]}/${match[2]}`] : [];
        }),
      ),
    );
    for (const team of viewer ? teams : []) {
      const [org = "", slug = ""] = team.split("/");
      const object = templateProofObject(repo, pr.number, "membership", team, viewer ?? "");
      membershipObjects.push(object);
      const member = await read(object, z.boolean(), async () => {
        try {
          const raw = z.object({ state: z.string() }).parse(
            await gh.rest(`orgs/${org}/teams/${slug}/memberships/${viewer ?? ""}`),
          );
          return { value: raw.state === "active" };
        } catch (error) {
          if (
            error instanceof ForgeError &&
            (error.code === 404 || /HTTP 404|not found/i.test(error.message))
          ) return { value: false };
          throw error;
        }
      }, undefined, object, false, true);
      memberships.set(team, member);
    }
    const operatorCodeOwner =
      viewer && owned && owned.length > 0 && owned.every((owners) =>
        owners.some((owner) =>
          owner.toLowerCase() === `@${viewer.toLowerCase()}` ||
          [...memberships].some(
            ([team, member]) => member && owner.toLowerCase() === `@${team.toLowerCase()}`,
          ),
        ),
      ) ? true
        : viewer && owned
          ? false
          : undefined;

    const proof: TemplateProofFact = {
      repo,
      number: pr.number,
      headSha: pull.headSha,
      baseSha: pull.baseSha,
      ...(compared ? { mergeBaseSha: compared.mergeBaseSha } : {}),
      ...(pull.pullState ? { pullState: pull.pullState } : {}),
      ...(pull.pullRefs ? { pullRefs: pull.pullRefs } : {}),
      ...(pull.autoMerge === undefined ? {} : { autoMerge: pull.autoMerge }),
      ...(delta ? { delta } : {}),
      ...(rules ? { rules } : {}),
      ...(reviews ? { reviews } : {}),
      ...(checks ? { checks } : {}),
      ...(operatorCodeOwner !== undefined ? { operatorCodeOwner } : {}),
      reads: {
        pull: pullObject,
        delta: baseObject ? [deltaObject, baseObject, headObject] : [deltaObject],
        rules: rulesObject,
        reviews: reviewsObject,
        checks: [checksObject, statusesObject],
        owner: [viewerObject, codeownersObject, ...membershipObjects],
      },
    };
    return proof;
  });
  return Object.fromEntries(proofs.flatMap((proof) =>
    proof ? [[templateProofKey(proof.repo, proof.number), proof]] : [],
  ));
}

/** The pull requests' proofs read again, over the reads the sweep keeps. */
export async function readTemplateProofs(
  gh: Gh, prs: readonly { repo: string; pr: PrFact }[], now: Date, stored: unknown,
) {
  const { state, reads, read } = templateReader(now, stored);
  const proofs = await readProofs(gh, read, prs);
  return { proofs, state, reads };
}
