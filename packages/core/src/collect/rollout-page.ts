// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { isDeepStrictEqual } from "node:util";
import { MARKER_PATH, SYNC_TEMPLATE_WORKFLOW, TEMPLATE_REPO } from "../config.js";
import type { Facts, PrFact, RolloutPageFork, RolloutPull } from "../facts.js";
import type { ReadRecord } from "../evidence/index.js";
import { ForgeError, Gh, type GraphqlBudget } from "../forge.js";
import { type BlobTree, differsFromTemplate } from "../model/rollout-page/exact.js";
import {
  carriesTemplateTarget, consequenceOf, effectiveTemplateTarget, type EffectiveTemplateTarget,
} from "../model/template.js";
import { isTemplateProofCandidate, templateProofKey } from "../model/template-proof.js";
import type { CollectorCache } from "../sweep/cache.js";
import { due } from "../sweep/cadence.js";
import type { SweepInput } from "../sweep/sweeper.js";
import { errorText, pool } from "../util.js";
import {
  GITHUB_READS_AT_ONCE, readRolloutFork, readRolloutTemplateMain,
} from "./github-read.js";
import { keepRolloutFork } from "./rollout-scope.js";
import { readPhaseRunDurations, readRunsSince } from "./runs.js";
import { readTemplateProofs } from "./template.js";

const USUAL_EVERY_MS = 24 * 60 * 60_000;
const PULLS = 20;
const TREE_JQ =
  '{truncated: (.truncated // false), blobs: [.tree[] | select(.type != "tree") | [.path, .mode + " " + .sha]]}';

interface RawPull {
  number: number;
  url: string;
  state: string;
  updatedAt: string;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  closedAt?: string | null;
  mergedAt?: string | null;
  mergedBy?: { login: string } | null;
  mergeCommit?: { oid: string } | null;
  changedFiles: number;
  additions: number;
  deletions: number;
  mergeStateStatus: string;
  autoMergeRequest?: { enabledAt: string } | null;
  isDraft: boolean;
  reviewDecision?: string | null;
  reviewThreads: { totalCount: number; nodes: { isResolved: boolean }[] };
  reviews: {
    nodes: {
      state: string; submittedAt?: string | null;
      author?: { login: string } | null; commit?: { oid: string } | null;
    }[];
  };
  commits: {
    nodes: { commit: { oid: string; committedDate: string; file?: { object?: { text?: string } | null } | null } }[];
  };
}

interface RawFork {
  nameWithOwner?: string;
  main?: { target?: {
    oid?: string;
    marked?: { nodes: { oid: string; committedDate: string; url: string; author?: { user?: { login: string } | null } | null }[] };
  } | null } | null;
  pulls?: { nodes: RawPull[] };
}

const pullsQuery = (repo: string) => {
  const [owner, name] = repo.split("/");
  return `query { fork: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ...RolloutPage } }
  fragment RolloutPage on Repository {
    nameWithOwner
    main: ref(qualifiedName: "refs/heads/main") { target { ... on Commit {
      oid marked: history(first: 1, path: "${MARKER_PATH}") { nodes { oid committedDate url author { user { login } } } }
    } } }
    pulls: pullRequests(first: ${PULLS}, labels: ["template-sync"], orderBy: {field: UPDATED_AT, direction: DESC}) { nodes {
      number url state updatedAt baseRefName headRefName headRefOid closedAt mergedAt mergedBy { login }
      mergeCommit { oid } changedFiles additions deletions mergeStateStatus isDraft reviewDecision autoMergeRequest { enabledAt }
      reviewThreads(first: 100) { totalCount nodes { isResolved } }
      reviews(last: 50) { nodes { state submittedAt author { login } commit { oid } } }
      commits(last: 1) { nodes { commit { oid committedDate file(path: "${MARKER_PATH}") { object { ... on Blob { text } } } } } }
    } }
  }`;
};

const cut = (message: string) => new ForgeError(message, null, "cut");

async function readPulls(gh: Gh, repo: string, since: number, now: Date, before: RolloutPageFork | undefined) {
  const { data, errors } = await gh.graphql<{ fork?: RawFork | null }>(pullsQuery(repo), 1);
  const failure = errors.find((error) => error.type !== "NOT_FOUND" || error.path?.at(-1) !== "file");
  const fork = data.fork;
  const main = fork?.main?.target;
  if (failure || fork?.nameWithOwner?.toLowerCase() !== repo.toLowerCase() || !main?.oid || !fork.pulls)
    throw cut(failure?.message ?? "GitHub returned an incomplete rollout read");
  const rows = fork.pulls.nodes.filter((pull) => pull.state === "OPEN" || Date.parse(pull.updatedAt) >= since);
  if (rows.length >= PULLS) throw cut("GitHub holds more template pull requests than one read");
  const pulls = rows.map((raw): RolloutPull => {
    const commit = raw.commits.nodes[0]?.commit;
    if (commit?.oid !== raw.headRefOid) throw cut(`${repo}#${raw.number}: its head moved during the read`);
    const marker = commit.file?.object?.text?.trim();
    const unresolved = raw.reviewThreads.nodes.filter((thread) => !thread.isResolved).length;
    const last = before?.pulls.find((pull) => pull.number === raw.number && pull.headSha === raw.headRefOid);
    return {
      number: raw.number, url: raw.url, state: raw.state, base: raw.baseRefName, branch: raw.headRefName,
      headSha: raw.headRefOid, headAt: commit.committedDate,
      ...(marker ? { marker } : {}),
      ...(raw.closedAt ? { closedAt: raw.closedAt } : {}),
      ...(raw.mergedAt ? { mergedAt: raw.mergedAt } : {}),
      ...(raw.mergedBy ? { mergedBy: raw.mergedBy.login } : {}),
      ...(raw.mergeCommit ? { mergeSha: raw.mergeCommit.oid } : {}),
      files: raw.changedFiles, added: raw.additions, removed: raw.deletions,
      mergeState: raw.mergeStateStatus,
      ...(raw.state === "OPEN" && raw.mergeStateStatus === "UNKNOWN"
        ? { unknownSince: last?.unknownSince ?? now.toISOString() } : {}),
      draft: raw.isDraft,
      ...(raw.reviewDecision ? { decision: raw.reviewDecision } : {}),
      autoMerge: !!raw.autoMergeRequest,
      // Threads past the page are not proved resolved.
      openThreads: unresolved + Math.max(0, raw.reviewThreads.totalCount - raw.reviewThreads.nodes.length),
      reviews: raw.reviews.nodes.flatMap((review) => review.submittedAt && review.commit ? [{
        headSha: review.commit.oid, state: review.state, at: review.submittedAt,
        ...(review.author ? { by: review.author.login } : {}),
      }] : []),
      ...(last?.exact ? { exact: last.exact } : {}),
    };
  });
  const marked = main.marked?.nodes[0];
  return {
    pulls, main: main.oid,
    ...(marked ? { marked: {
      sha: marked.oid, at: marked.committedDate, url: marked.url,
      ...(marked.author?.user ? { by: marked.author.user.login } : {}),
    } } : {}),
  };
}

async function readTree(gh: Gh, repo: string, sha: string): Promise<BlobTree> {
  const tree = await gh.rest<{ truncated: boolean; blobs: [string, string][] }>(
    `repos/${repo}/git/trees/${sha}?recursive=1`, TREE_JQ);
  if (tree.truncated) throw cut(`${repo}: its file list was cut short`);
  return Object.fromEntries(tree.blobs);
}

/** A fork whose main, its runs and its pull requests are as its last read found them after its merge passed has nothing new to read. */
function settledRow(row: RolloutPageFork, facts: Facts, repo: string, target: EffectiveTemplateTarget) {
  const fact = facts.github.data?.repos[repo];
  const merged = row.pulls.find((pull) => pull.mergedAt && carriesTemplateTarget(target, pull.marker));
  const ended = [...row.sync, ...row.validation].every((run) => run.status === "completed");
  const same = facts.runs.data?.[repo]?.main.every((run) => {
    const known = row.validation.find(({ id }) => id === run.id);
    return known ? run.attempt <= known.attempt : Date.parse(run.createdAt) <= Date.parse(row.readAt);
  });
  return !!merged && ended && !!same && !!fact && !fact.prsUnread && row.main === fact.head?.sha &&
    carriesTemplateTarget(target, fact.marker) && !fact.prs.some(isTemplateProofCandidate) &&
    !row.pulls.some((pull) => pull.state === "OPEN") &&
    row.validation.some((run) => run.sha === merged.mergeSha && run.branch === "main" && run.conclusion === "success");
}

const median = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** Promise.all that lets every read finish before it throws, so none runs on after its caller. */
async function allRead<const T extends readonly unknown[]>(reads: T) {
  await Promise.allSettled(reads);
  return Promise.all(reads);
}

/**
 * What the rollout page needs beside the sweep, for every fork, or for `repos` alone, whose pull requests, runs
 * and proofs are then read again too. A fork whose read fails keeps its last row and that row's time.
 * Returns a record for each thing it asked GitHub, or undefined when it asked nothing.
 */
export async function readRolloutPage(
  input: SweepInput<CollectorCache>,
  { repos, budget }: { repos?: readonly string[]; budget?: GraphqlBudget } = {},
): Promise<ReadRecord[] | undefined> {
  const { ctx, facts, reads, cache, clock } = input;
  const gh = new Gh(input.exec, undefined, budget);
  const effective = effectiveTemplateTarget(
    facts.github.data?.repos[TEMPLATE_REPO], facts.template.data, reads.github, reads.template);
  const { target } = effective;
  const synced = facts.template.data?.synced;
  if (!target || !synced) return;
  const records: ReadRecord[] = [];
  const record = (source: string, object: string, error?: unknown): ReadRecord => ({
    source, object, observedAt: clock.now().toISOString(), completeness: { kind: "complete" },
    ...(error === undefined ? {} : { failure: errorText(error) }),
  });
  const kept = facts.rolloutPage?.target === target.sha ? facts.rolloutPage : undefined;
  const failing: Record<string, string> = { ...kept?.failing };
  const forks = { ...kept?.forks };
  const usual = { ...facts.rolloutPage?.usual };
  let tree = kept?.tree;
  let templateMain = facts.github.data?.repos[TEMPLATE_REPO]?.head?.sha;
  if (repos) templateMain = await readRolloutTemplateMain(gh);
  if (!tree) {
    try {
      tree = Object.fromEntries(Object.entries(await readTree(gh, TEMPLATE_REPO, target.sha))
        .filter(([path]) => consequenceOf(path, synced) !== null));
      records.push(record(TEMPLATE_REPO, "rollout-tree"));
    } catch (error) {
      // Without it no pull request is proved, and the next read asks again.
      records.push(record(TEMPLATE_REPO, "rollout-tree", error));
    }
  }
  const moved: { repo: string; pr: PrFact }[] = [];
  await pool(ctx.fleet.forks.filter(({ repo }) => !repos || repos.includes(repo)), GITHUB_READS_AT_ONCE, async ({ repo }) => {
    const now = clock.now();
    const before = forks[repo];
    if (!repos && before && settledRow(before, facts, repo, effective)) {
      forks[repo] = { ...before, readAt: now.toISOString() };
      return;
    }
    try {
      const [pulls, sync, validation, pullRead] = await allRead([
        readPulls(gh, repo, Date.parse(target.at), now, before),
        readRunsSince(gh, repo, SYNC_TEMPLATE_WORKFLOW, target.at),
        readRunsSince(gh, repo, "validate.yml", target.at),
        repos ? readRolloutFork(gh, repo, now) : undefined,
      ]);
      if (sync.cut || validation.cut) throw cut("GitHub holds more runs than one read");
      if (pullRead) {
        const old = new Map(facts.github.data?.repos[repo]?.prs.map((pr) => [pr.number, pr]));
        keepRolloutFork(facts, repo, pullRead);
        moved.push(...pullRead.repo.prs.filter((pr) =>
          isTemplateProofCandidate(pr) && !isDeepStrictEqual(pr, old.get(pr.number))).map((pr) => ({ repo, pr })));
      }
      const evidence = facts.template.data?.syncs?.[repo];
      for (const pull of pulls.pulls) {
        if (pull.state !== "OPEN" || !carriesTemplateTarget(effective, pull.marker) || !tree ||
          pull.exact?.base === pulls.main || evidence?.pathRead !== "complete" || evidence.forkHead !== pulls.main) continue;
        delete pull.exact;
        const [base, head] = await allRead([readTree(gh, repo, pulls.main), readTree(gh, repo, pull.headSha)]);
        const differs = differsFromTemplate({ base, head, template: tree, synced, sync: evidence });
        if (differs) pull.exact = { base: pulls.main, differs };
      }
      forks[repo] = {
        readAt: now.toISOString(), ...pulls, sync: sync.runs, validation: validation.runs,
      };
      delete failing[repo];
      records.push(record(repo, "rollout-page"));
    } catch (error) {
      failing[repo] ??= now.toISOString();
      records.push(record(repo, "rollout-page", error));
    }
    if (!repos && due(usual[repo]?.at, USUAL_EVERY_MS, now, false)) {
      try {
        const [syncs, checks, mains] = await allRead([
          readPhaseRunDurations(gh, repo, "sync"),
          readPhaseRunDurations(gh, repo, "checks"),
          readPhaseRunDurations(gh, repo, "main"),
        ]);
        const of = (values: readonly number[] | undefined) => values?.length ? median(values) : undefined;
        const [a, b, c] = [of(syncs), of(checks), of(mains)];
        usual[repo] = {
          at: now.toISOString(),
          ...(a ? { sync: a } : {}), ...(b ? { checks: b } : {}), ...(c ? { main: c } : {}),
        };
        records.push(record(repo, "rollout-durations"));
      } catch (error) {
        // The last times stand, and the next sweep asks again.
        records.push(record(repo, "rollout-durations", error));
      }
    }
  });
  if (moved.length && facts.template.data) {
    const result = await readTemplateProofs(gh, moved, clock.now(), cache.template);
    cache.template = result.state;
    records.push(...result.reads);
    const fresh = new Set(result.reads.map(({ source, object }) => `${source}:${object}`));
    reads.template = [
      ...(reads.template ?? []).filter(({ source, object }) => !fresh.has(`${source}:${object}`)), ...result.reads,
    ];
    const proofs = { ...facts.template.data.proofs };
    for (const { repo, pr } of moved) delete proofs[templateProofKey(repo, pr.number)];
    facts.template = { ...facts.template, data: { ...facts.template.data, proofs: { ...proofs, ...result.proofs } } };
  }
  const roster = new Set(ctx.fleet.forks.map(({ repo }) => repo));
  const live = <T>(rows: Record<string, T>) =>
    Object.fromEntries(Object.entries(rows).filter(([repo]) => roster.has(repo)));
  facts.rolloutPage = {
    target: target.sha,
    ...(templateMain ? { templateMain } : {}),
    ...(tree ? { tree } : {}),
    forks: live(forks),
    ...(Object.keys(failing).length ? { failing: live(failing) } : {}),
    usual: live(usual),
  };
  return records.length ? records : undefined;
}
