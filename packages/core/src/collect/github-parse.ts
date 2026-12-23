// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  LANE_DEPLOYMENT_PAGE,
  LANE_ENVIRONMENT,
  LIFECYCLE_WORKFLOWS,
  type LifecycleKind,
} from "../config.js";
import type { CoreContext } from "../context.js";
import type {
  CheckFact,
  Declaration,
  DeploymentFact,
  DeploymentRead,
  GithubFacts,
  IssueFact,
  PastIssueFact,
  PastPrFact,
  PrFact,
  ReleaseFact,
  RepoFact,
} from "../facts.js";
import { noiseRule } from "../model/noise.js";
import { currentValidation } from "../model/rollout-stop.js";

const LIFECYCLE_KINDS = Object.keys(LIFECYCLE_WORKFLOWS) as LifecycleKind[];

export interface RawCheck {
  __typename: string;
  databaseId?: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  detailsUrl?: string | null;
  state?: string | null;
  context?: string | null;
  targetUrl?: string | null;
  description?: string | null;
  checkSuite?: { workflowRun?: { databaseId?: number; workflow?: { name?: string } } | null };
}

export interface RawPr {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  state?: string | null;
  baseRefOid?: string | null;
  headRepository?: { nameWithOwner?: string } | null;
  baseRepository?: { nameWithOwner?: string } | null;
  isMergeQueueEnabled?: boolean | null;
  mergeQueueEntry?: { id?: string } | null;
  mergeStateStatus?: string;
  reviewDecision?: string | null;
  author?: { __typename?: string; login?: string } | null;
  authorAssociation?: string;
  reviewRequests?: { totalCount?: number; nodes?: ({ requestedReviewer?: { login?: string; slug?: string } | null } | null)[] } | null;
  latestReviews?: { totalCount?: number; nodes?: ({ author?: { login?: string } | null; state: string } | null)[] } | null;
  headRef?: { target?: { file?: { object?: { text?: string } | null } | null } } | null;
  labels?: { totalCount?: number; nodes?: ({ name: string } | null)[] };
  commits?: {
    nodes?: { commit?: { oid?: string; committedDate?: string | null; statusCheckRollup?: { contexts?: { totalCount?: number; nodes?: (RawCheck | null)[] } | null } | null } }[];
  };
}

export function checksEnded(
  p: RawPr,
): boolean {
  const commit = p.commits?.nodes?.[0]?.commit;
  if (!commit) return false;
  if (commit.oid !== p.headRefOid) return false;
  if (commit.statusCheckRollup === null || commit.statusCheckRollup === undefined) return false;
  const contexts = commit.statusCheckRollup?.contexts;
  if (
    contexts === undefined ||
    contexts === null ||
    contexts.nodes === undefined ||
    contexts.totalCount !== contexts.nodes.length ||
    contexts.nodes.some((node) => node === null)
  )
    return false;
  const fact = parsePr("", p);
  const validation = currentValidation(fact);
  if (!validation || validation.checks.some((check) => check.status !== "COMPLETED"))
    return false;
  const checks = new Map(fact.checks.map((check) => [check.id, check]));
  return contexts.nodes.every((node) => {
    if (!node) return false;
    if (node.__typename === "CheckRun") {
      const check = node.databaseId === undefined ? undefined : checks.get(node.databaseId);
      return check !== undefined &&
        (noiseRule(fact, check) !== undefined || check.status === "COMPLETED");
    }
    if (node.__typename === "StatusContext")
      return node.state !== "EXPECTED" && node.state !== "PENDING";
    return false;
  });
}

interface RawIssue {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  author?: { __typename?: string; login?: string } | null;
  authorAssociation?: string;
  labels?: { totalCount?: number; nodes?: ({ name: string } | null)[] };
  comments?: { totalCount?: number };
  body?: string | null;
  closedAt?: string | null;
}

interface RawRepo {
  nameWithOwner: string;
  url: string;
  autoMergeAllowed?: boolean;
  defaultBranchRef?: { target?: { oid?: string; committedDate?: string } } | null;
  latestRelease?: { tagName: string; publishedAt: string; url: string } | null;
  pullRequests?: { totalCount?: number; nodes?: (RawPr | null)[] };
  issues?: { totalCount?: number; nodes?: (RawIssue | null)[] };
  closedIssues?: { nodes?: (RawIssue | null)[] } | null;
  marker?: { text?: string } | null;
  upstreamLog?: {
    target?: { history?: { nodes?: { oid: string; message: string; committedDate: string }[] } };
  } | null;
  deployments?: {
    pageInfo?: { hasNextPage?: boolean };
    nodes?: ({
      id?: string;
      databaseId?: number | null;
      createdAt: string;
      commitOid?: string;
      ref?: { name?: string } | null;
      latestStatus?: { state?: string; createdAt?: string; logUrl?: string | null } | null;
      statuses?: { nodes?: ({ state?: string; createdAt?: string } | null)[] | null } | null;
    } | null)[];
  };
  declaration?: { text?: string } | null;
  syncTemplate?: { text?: string } | null;
  pastPrs?: {
    nodes?: ({
      number: number;
      title: string;
      url: string;
      createdAt: string;
      updatedAt?: string | null;
      mergedAt?: string | null;
      closedAt?: string | null;
      headRefName: string;
      baseRefName: string;
      author?: { login?: string } | null;
      mergeCommit?: {
        oid?: string;
        file?: { object?: { text?: string } | null } | null;
      } | null;
    } | null)[];
  };
  pastIssues?: {
    nodes?: ({
      number: number;
      url: string;
      createdAt: string;
      closedAt?: string | null;
      labels?: { nodes?: ({ name: string } | null)[] };
    } | null)[];
  };
  releases?: {
    nodes?: { tagName: string; publishedAt?: string | null; url: string; isDraft?: boolean }[];
  };
  [workflow: `wf_${string}`]: { text?: string } | null | undefined;
}

const STATUS_ENDED: Readonly<Record<string, string>> = Object.freeze({
  SUCCESS: "SUCCESS",
  FAILURE: "FAILURE",
  ERROR: "FAILURE",
});

/** A commit status as a check, when one of the repository's own Actions runs posted it. */
function parseStatus(repo: string, { context, state, targetUrl, description }: RawCheck): CheckFact | undefined {
  const [, owner, run] = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)/.exec(targetUrl ?? "") ?? [];
  if (!context || !state || !run || owner?.toLowerCase() !== repo.toLowerCase()) return undefined;
  const conclusion = STATUS_ENDED[state];
  return {
    id: Number(run),
    name: context,
    posted: true,
    runId: Number(run),
    status: conclusion ? "COMPLETED" : "IN_PROGRESS",
    ...(conclusion ? { conclusion } : {}),
    url: targetUrl ?? undefined,
    ...(description ? { description } : {}),
  };
}

function parseChecks(repo: string, nodes: (RawCheck | null)[] | undefined): CheckFact[] {
  const out: CheckFact[] = [];
  for (const n of nodes ?? []) {
    const status = n?.__typename === "StatusContext" ? parseStatus(repo, n) : undefined;
    if (status) out.push(status);
    if (n?.__typename !== "CheckRun" || n.databaseId === undefined || !n.name) continue;
    const run = n.checkSuite?.workflowRun ?? undefined;
    out.push({
      id: n.databaseId,
      name: n.name,
      workflow: run?.workflow?.name ?? undefined,
      runId: run?.databaseId ?? undefined,
      status: n.status ?? "UNKNOWN",
      conclusion: n.conclusion ?? undefined,
      startedAt: n.startedAt ?? undefined,
      completedAt: n.completedAt ?? undefined,
      url: n.detailsUrl ?? undefined,
    });
  }
  return out;
}

function parseReviewers(p: RawPr): PrFact["reviewers"] {
  const requests = p.reviewRequests?.nodes;
  const reviews = p.latestReviews?.nodes;
  if (!requests && !reviews) return undefined;
  const requested = (requests ?? []).flatMap((node) => {
    const user = node?.requestedReviewer;
    return user?.login ? [user.login] : user?.slug ? [user.slug] : [];
  });
  const latest = (reviews ?? []).flatMap((node) =>
    node?.author?.login ? [{ login: node.author.login, state: node.state }] : [],
  );
  return {
    requested,
    latest,
    cut: p.reviewRequests?.totalCount !== requested.length ||
      p.latestReviews?.totalCount !== latest.length,
  };
}

/** Whether GitHub holds more of a list than the page read. */
const cut = (list: { totalCount?: number; nodes?: unknown[] } | null | undefined) =>
  typeof list?.totalCount === "number" && list.totalCount > (list.nodes ?? []).filter(Boolean).length;

export function parsePr(repo: string, p: RawPr): PrFact {
  const last = p.commits?.nodes?.[0]?.commit;
  const headAt = last?.oid === p.headRefOid ? last.committedDate ?? undefined : undefined;
  return {
    repo,
    number: p.number,
    title: p.title,
    url: p.url,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    draft: p.isDraft === true,
    ...(typeof p.isDraft === "boolean" ? {} : { draftUnread: true as const }),
    head: p.headRefName ?? "",
    base: p.baseRefName ?? "",
    headSha: p.headRefOid ?? "",
    ...(p.state ? { state: p.state } : {}),
    ...(p.baseRefOid ? { baseSha: p.baseRefOid } : {}),
    ...(p.headRepository?.nameWithOwner ? { headRepo: p.headRepository.nameWithOwner } : {}),
    ...(p.baseRepository?.nameWithOwner ? { baseRepo: p.baseRepository.nameWithOwner } : {}),
    ...(typeof p.isMergeQueueEnabled === "boolean" ? { queueRequired: p.isMergeQueueEnabled } : {}),
    ...(p.mergeQueueEntry === null || p.mergeQueueEntry?.id
      ? { queueEntry: p.mergeQueueEntry?.id ?? null }
      : {}),
    ...(headAt ? { headAt } : {}),
    headMarker: p.headRef?.target?.file?.object?.text?.trim() || undefined,
    mergeState: p.mergeStateStatus ?? undefined,
    reviewDecision: p.reviewDecision ?? undefined,
    author: p.author?.login ?? undefined,
    ...(p.author?.__typename ? { authorApp: p.author.__typename === "Bot" } : {}),
    association: p.authorAssociation ?? undefined,
    labels: (p.labels?.nodes ?? []).flatMap((label) => label ? [label.name] : []),
    ...(cut(p.labels) ? { labelsCut: true as const } : {}),
    checks: parseChecks(p.baseRepository?.nameWithOwner ?? repo, last?.statusCheckRollup?.contexts?.nodes),
    ...(cut(last?.statusCheckRollup?.contexts) ? { checksCut: true as const } : {}),
    reviewers: parseReviewers(p),
  };
}

// The sync engine writes the halt as "### Halt" followed by "<CODE>: <detail>".
export function parseHalt(body: string | null | undefined): string | undefined {
  if (!body) return undefined;
  const lines = body.split(/\r?\n/);
  const at = lines.findIndex((l) => /^#{2,4}\s*Halt\s*$/i.test(l.trim()));
  if (at < 0) return undefined;
  return lines
    .slice(at + 1)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
}

function parseIssue(repo: string, i: RawIssue): IssueFact {
  const labels = (i.labels?.nodes ?? []).flatMap((label) => label ? [label.name] : []);
  const total = i.labels?.totalCount;
  const labelsCut = !Array.isArray(i.labels?.nodes) || labels.length !== i.labels.nodes.length ||
    typeof total !== "number" || total > labels.length;
  return {
    repo,
    number: i.number,
    title: i.title,
    url: i.url,
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
    author: i.author?.login ?? undefined,
    association: i.authorAssociation ?? undefined,
    ...(i.author?.__typename === "Bot" ? { bot: true } : {}),
    labels,
    ...(labelsCut ? { labelsCut: true as const } : {}),
    comments: i.comments?.totalCount ?? 0,
    halt: labels.includes("sync-failed") ? parseHalt(i.body) : undefined,
  };
}

export function parseDeclaration(text: string | undefined): Declaration | undefined {
  if (!text) return undefined;
  const field = (name: string) =>
    new RegExp(`^${name}:\\s*["']?([^"'\\s#]+)`, "m").exec(text)?.[1] ?? undefined;
  const forks = [...text.matchAll(/^\s*-\s*service:\s*["']?([\w-]+)/gm)].map((m) => m[1] as string);
  return {
    stackVersion: field("stackVersion"),
    location: field("location"),
    profile: field("profile"),
    forks,
  };
}

export function parseUpstreamSha(
  nodes: { oid: string; message: string; committedDate: string }[] | undefined,
): { sha: string; at: string } | undefined {
  for (const n of nodes ?? []) {
    const m = /^Upstream-Sha:\s*([0-9a-f]{7,40})\s*$/m.exec(n.message);
    if (m) return { sha: m[1] as string, at: n.committedDate };
  }
  return undefined;
}

function deploymentRead(raw: RawRepo["deployments"]): DeploymentRead {
  if (!Array.isArray(raw?.nodes) || raw.nodes.some((node) => !node)) return "unread";
  if (raw.pageInfo?.hasNextPage ?? raw.nodes.length >= LANE_DEPLOYMENT_PAGE) return "capped";
  return "complete";
}

const ENDED: ReadonlySet<string> = new Set(["SUCCESS", "FAILURE", "ERROR"]);

function parseDeployments(repo: string, raw: RawRepo["deployments"]): DeploymentFact[] {
  const runs = `https://github.com/${repo}/actions/runs/`;
  return (raw?.nodes ?? []).flatMap((d) => {
    if (!d) return [];
    const log = d.latestStatus?.logUrl;
    const match = log?.toLowerCase().startsWith(runs.toLowerCase())
      ? /^(\d+)(?:\/job\/(\d+))?\/?(?:[?#].*)?$/.exec(log.slice(runs.length))
      : undefined;
    const run = match?.[1];
    const job = Number(match?.[2]);
    const ended = d.latestStatus?.state === "INACTIVE"
      ? d.statuses?.nodes?.find((status) => status && ENDED.has(status.state ?? "") && status.createdAt)
      : undefined;
    return [{
      ...(d.id ? { id: d.id } : {}),
      ...(run ? { runUrl: runs + run } : {}),
      ...(Number.isSafeInteger(job) && job > 0 ? { jobId: job } : {}),
      ...(d.databaseId && Number.isSafeInteger(d.databaseId) && d.databaseId > 0
        ? { deploymentUrl: `https://github.com/${repo}/deployments/${LANE_ENVIRONMENT}` }
        : {}),
      createdAt: d.createdAt,
      ref: d.ref?.name ?? undefined,
      sha: d.commitOid ?? undefined,
      state: d.latestStatus?.state ?? undefined,
      statusAt: d.latestStatus?.createdAt ?? undefined,
      ...(ended?.state && ended.createdAt ? { endState: ended.state, endedAt: ended.createdAt } : {}),
    }];
  });
}

export function parseCrons(text: string | undefined): string[] {
  if (!text) return [];
  return [...text.matchAll(/^\s*-?\s*cron:\s*["']([^"']+)["']/gm)].map((m) =>
    (m[1] as string).trim(),
  );
}

function parsePastPrs(raw: RawRepo["pastPrs"]): PastPrFact[] | undefined {
  if (!raw) return undefined;
  return (raw.nodes ?? []).filter((p) => p !== null).map((p) => ({
    number: p.number,
    title: p.title,
    url: p.url,
    head: p.headRefName,
    base: p.baseRefName,
    createdAt: p.createdAt,
    ...(p.updatedAt ? { updatedAt: p.updatedAt } : {}),
    mergedAt: p.mergedAt ?? undefined,
    closedAt: p.closedAt ?? undefined,
    ...(p.author?.login ? { author: p.author.login } : {}),
    ...(p.mergeCommit?.oid ? { mergeSha: p.mergeCommit.oid } : {}),
    ...(p.mergeCommit?.file?.object?.text?.trim()
      ? { templateCommit: p.mergeCommit.file.object.text.trim() }
      : {}),
  }));
}

function parsePastIssues(raw: RawRepo["pastIssues"]): PastIssueFact[] | undefined {
  if (!raw) return undefined;
  return (raw.nodes ?? []).filter((i) => i !== null).map((i) => ({
    number: i.number,
    url: i.url,
    createdAt: i.createdAt,
    closedAt: i.closedAt ?? undefined,
    labels: (i.labels?.nodes ?? []).flatMap((label) => label ? [label.name] : []),
  }));
}

function parseReleases(raw: RawRepo["releases"]): ReleaseFact[] | undefined {
  if (!raw) return undefined;
  return (raw.nodes ?? []).flatMap((r) =>
    r.isDraft || !r.publishedAt ? [] : [{ tag: r.tagName, at: r.publishedAt, url: r.url }],
  );
}

function parseSchedules(raw: RawRepo): RepoFact["schedules"] {
  const out: NonNullable<RepoFact["schedules"]> = {};
  let any = false;
  for (const kind of LIFECYCLE_KINDS) {
    const file = raw[`wf_${kind}`];
    if (file === undefined) continue;
    any = true;
    out[kind] = parseCrons(file?.text);
  }
  return any ? out : undefined;
}

export function parseRepo(raw: RawRepo): RepoFact {
  const repo = raw.nameWithOwner;
  const target = raw.defaultBranchRef?.target;
  return {
    repo,
    url: raw.url,
    autoMergeAllowed: raw.autoMergeAllowed,
    head:
      target?.oid && target.committedDate
        ? { sha: target.oid, at: target.committedDate }
        : undefined,
    release: raw.latestRelease
      ? {
          tag: raw.latestRelease.tagName,
          at: raw.latestRelease.publishedAt,
          url: raw.latestRelease.url,
        }
      : undefined,
    marker: raw.marker?.text?.trim() || undefined,
    upstreamSha: parseUpstreamSha(raw.upstreamLog?.target?.history?.nodes),
    declaration: parseDeclaration(raw.declaration?.text ?? undefined),
    prs: (raw.pullRequests?.nodes ?? []).flatMap((p) => p ? [parsePr(repo, p)] : []),
    ...(!Array.isArray(raw.pullRequests?.nodes) ? { prsUnread: true } : {}),
    issues: (raw.issues?.nodes ?? []).flatMap((i) => i ? [parseIssue(repo, i)] : []),
    ...(!Array.isArray(raw.issues?.nodes) ? { issuesUnread: true } : {}),
    closedIssues: raw.closedIssues?.nodes?.flatMap((issue) => issue ? [{
      ...parseIssue(repo, issue), closedAt: issue.closedAt ?? undefined,
    }] : []),
    ...(raw.pullRequests?.totalCount !== undefined ? { openPrs: raw.pullRequests.totalCount } : {}),
    ...(raw.issues?.totalCount !== undefined ? { openIssues: raw.issues.totalCount } : {}),
    deployments: parseDeployments(repo, raw.deployments),
    deploymentRead: deploymentRead(raw.deployments),
    pastPrs: parsePastPrs(raw.pastPrs),
    pastIssues: parsePastIssues(raw.pastIssues),
    releases: parseReleases(raw.releases),
    schedules: parseSchedules(raw),
    ...(raw.syncTemplate !== undefined ? { syncCrons: parseCrons(raw.syncTemplate?.text) } : {}),
  };
}

export function parseGithub(data: Record<string, unknown>, context: CoreContext): GithubFacts {
  const repos: Record<string, RepoFact> = {};
  const planned: Record<string, boolean> = {};
  for (const [alias, value] of Object.entries(data)) {
    if (alias.startsWith("r_") && value) {
      const fact = parseRepo(value as RawRepo);
      repos[fact.repo] = fact;
    }
  }
  context.fleet.planned.forEach((p, i) => {
    planned[p.id] = !!data[`p_${i}`];
  });
  const rate = data.rateLimit as
    | { cost?: number; remaining?: number; resetAt?: string }
    | undefined;
  return {
    repos,
    planned,
    rate:
      rate?.remaining !== undefined && rate.resetAt
        ? {
            remaining: rate.remaining,
            resetAt: rate.resetAt,
            ...(rate.cost !== undefined ? { cost: rate.cost } : {}),
          }
        : undefined,
  };
}

