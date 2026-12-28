// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  DECLARATION_PATH,
  ISSUE_LABEL_PAGE,
  LANE_ENVIRONMENT,
  LANE_DEPLOYMENT_PAGE,
  LIFECYCLE_WORKFLOWS,
  type LifecycleKind,
  MARKER_PATH,
  PAST_PR_PAGE,
  plannedRepo,
  SYNC_TEMPLATE_WORKFLOW,
  TEMPLATE_REPO,
} from "../config.js";
import type { CoreContext } from "../context.js";
import type { GithubLists } from "../facts.js";
import type { ReadCompleteness, ReadRecord } from "../evidence/index.js";
import { failureOf, ForgeError, type Gh, type GqlError } from "../forge.js";
import { errorText, pool } from "../util.js";
import { checksEnded, parsePastPrs, parsePr, type RawPr, type RawRepo } from "./github-parse.js";

const PULL_FIELDS = `
  number title url createdAt updatedAt isDraft headRefName baseRefName headRefOid mergeStateStatus reviewDecision
  state baseRefOid headRepository { nameWithOwner } baseRepository { nameWithOwner }
  isMergeQueueEnabled mergeQueueEntry { id }
  author { __typename login } authorAssociation
  reviewRequests(first: 5) { totalCount nodes { requestedReviewer { ... on Actor { login } ... on Team { slug } ... on EnterpriseTeam { slug } } } }
  latestReviews(first: 5) { totalCount nodes { author { login } state } }
  headRef { target { ... on Commit { file(path: "${MARKER_PATH}") { object { ... on Blob { text } } } } } }
  labels(first: 15) { totalCount nodes { name } }
  commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup { contexts(first: 80) { totalCount nodes {
    __typename
    ... on CheckRun { databaseId name status conclusion startedAt completedAt detailsUrl checkSuite { workflowRun { databaseId workflow { name } } } }
    ... on StatusContext { context state targetUrl description }
  } } } } } }
`;
const PULLS = `pullRequests(states: OPEN, first: 40, orderBy: {field: CREATED_AT, direction: DESC}) { totalCount nodes {${PULL_FIELDS}} }`;

const ISSUES = `issues(states: OPEN, first: 50, orderBy: {field: CREATED_AT, direction: DESC}) { totalCount nodes {
  number title url createdAt updatedAt author { __typename login } authorAssociation
  labels(first: ${ISSUE_LABEL_PAGE}) { totalCount nodes { name } } comments { totalCount } body
} }`;

function pastPulls(readMarker: boolean): string {
  return `pastPrs: pullRequests(states: [MERGED, CLOSED], first: ${PAST_PR_PAGE}, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes {
  number title url createdAt updatedAt mergedAt closedAt headRefName baseRefName author { login }
  mergeCommit { oid${readMarker ? ` file(path: "${MARKER_PATH}") { object { ... on Blob { text } } }` : ""} }
} }`;
}

export const CLOSED_ISSUE_PAGE = 20;
const CLOSED_ISSUES = `closedIssues: issues(states: CLOSED, first: ${CLOSED_ISSUE_PAGE}, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes {
  number title url createdAt updatedAt closedAt author { __typename login }
  labels(first: 15) { totalCount nodes { name } }
} }`;

const HALT_LABELS = Object.freeze(["sync-failed", "conflict", "cascade-blocked", "cascade-failed"]);
const PAST_ISSUES = `pastIssues: issues(states: CLOSED, first: 30, labels: ${JSON.stringify(HALT_LABELS)}, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes {
  number url createdAt closedAt labels(first: 15) { totalCount nodes { name } }
} }`;

const LIFECYCLE_KINDS = Object.freeze(Object.keys(LIFECYCLE_WORKFLOWS) as LifecycleKind[]);
const WORKFLOW_FILES = LIFECYCLE_KINDS.map(
  (k) =>
    `wf_${k}: object(expression: "main:.github/workflows/${LIFECYCLE_WORKFLOWS[k]}") { ... on Blob { text } }`,
).join("\n  ");

const FRAGMENTS = `
fragment Base on Repository {
  nameWithOwner url autoMergeAllowed
  defaultBranchRef { target { ... on Commit { oid committedDate } } }
  latestRelease { tagName publishedAt url }
  ${PULLS}
  ${ISSUES}
}
fragment Template on Repository {
  ${pastPulls(false)}
  releases(first: 10, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { tagName publishedAt url isDraft } }
}
fragment Fork on Repository {
  syncTemplate: object(expression: "main:.github/workflows/${SYNC_TEMPLATE_WORKFLOW}") { ... on Blob { text } }
  marker: object(expression: "main:${MARKER_PATH}") { ... on Blob { text } }
  upstreamLog: ref(qualifiedName: "refs/heads/fork_upstream") { target { ... on Commit { history(first: 10) { nodes { oid message committedDate } } } } }
  deployments(environments: ["${LANE_ENVIRONMENT}"], first: ${LANE_DEPLOYMENT_PAGE}, orderBy: {field: CREATED_AT, direction: DESC}) {
    nodes { id databaseId createdAt commitOid ref { name } latestStatus { state createdAt logUrl } statuses(first: 4) { nodes { state createdAt } } }
    pageInfo { hasNextPage }
  }
  ${pastPulls(true)}
  ${PAST_ISSUES}
  ${CLOSED_ISSUES}
}
fragment Stack on Repository {
  declaration: object(expression: "main:${DECLARATION_PATH}") { ... on Blob { text } }
  releases(first: 40, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { tagName publishedAt url isDraft } }
  ${WORKFLOW_FILES}
}`;

function repoField(alias: string, repo: string, spread: string): string {
  const [owner = "", name = ""] = repo.split("/");
  return `${alias}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${spread} }`;
}

export async function readMergePull(gh: Gh, repo: string, number: number, now: Date) {
  const field = repoField("fork", repo, `
    nameWithOwner
    main: ref(qualifiedName: "refs/heads/main") { target { oid } }
    pullRequest(number: ${number}) { ${PULL_FIELDS} }
  `);
  const { data, errors } = await gh.graphql<{
    fork?: {
      nameWithOwner?: string;
      main?: { target?: { oid?: string } | null } | null;
      pullRequest?: Parameters<typeof parsePr>[1] | null;
    } | null;
  }>(`query { ${field} }`, 1, { resend: false });
  const fork = data.fork;
  if (errors.length || fork?.nameWithOwner?.toLowerCase() !== repo.toLowerCase() ||
    fork.pullRequest?.number !== number) return;
  const read: ReadRecord = {
    source: "github", object: `${repo}#${number}`, observedAt: now.toISOString(),
    completeness: { kind: "complete" },
  };
  return { pr: parsePr(repo, fork.pullRequest), prRead: read, forkHead: fork.main?.target?.oid };
}

export function rolloutForkQuery(repo: string): string {
  const field = repoField("fork", repo, `
    ...RolloutFork
  `);
  const fragment = `
fragment RolloutFork on Repository {
    nameWithOwner url
    main: ref(qualifiedName: "refs/heads/main") { target { ... on Commit { oid committedDate } } }
    marker: object(expression: "main:${MARKER_PATH}") { ... on Blob { text } }
    pullRequests(states: OPEN, first: 40, orderBy: {field: CREATED_AT, direction: DESC}) {
      totalCount nodes { ${PULL_FIELDS} }
    }
    ${pastPulls(true)}
}`;
  return `query { ${field} }\n${fragment}`;
}

/** When the oldest row of a full page was last updated: null for a short page, undefined when a row has no time. */
export function historySince(rows: readonly { updatedAt?: string }[], size: number) {
  if (rows.length < size) return null;
  if (rows.some(({ updatedAt }) => !updatedAt || !Number.isFinite(Date.parse(updatedAt)))) return undefined;
  return new Date(Math.min(...rows.map(({ updatedAt }) => Date.parse(updatedAt ?? "")))).toISOString();
}

/** One answer holds main's marker, the open list and the past list, or the fork is not read: each judges the others. */
export async function readRolloutFork(gh: Gh, repo: string, now: Date) {
  const { data, errors } = await gh.graphql<{
    fork?: {
      nameWithOwner?: string;
      url?: string;
      main?: { target?: { oid?: string; committedDate?: string } | null } | null;
      marker?: { text?: string } | null;
      pullRequests?: { totalCount?: number; nodes?: (RawPr | null)[] };
      pastPrs?: RawRepo["pastPrs"] | null;
    } | null;
  }>(rolloutForkQuery(repo), 1, { resend: false });
  const fork = data.fork;
  const failure = errors.find((error) => {
    const [alias, field, , index] = error.path ?? [];
    if (alias !== "fork" || !missingMarker(error)) return true;
    if (field === "marker") return fork?.marker !== null;
    if (typeof index !== "number") return true;
    return field === "pastPrs"
      ? fork?.pastPrs?.nodes?.[index]?.mergeCommit?.file !== null
      : fork?.pullRequests?.nodes?.[index]?.headRef?.target?.file !== null;
  });
  const past = parsePastPrs(fork?.pastPrs ?? undefined);
  if (
    failure ||
    fork?.nameWithOwner?.toLowerCase() !== repo.toLowerCase() ||
    !fork.url ||
    !fork.main?.target?.oid ||
    !fork.main.target.committedDate ||
    !Array.isArray(fork.pullRequests?.nodes) ||
    fork.marker === undefined ||
    !past
  ) {
    throw new ForgeError(
      failure?.message ?? "GitHub returned an incomplete rollout fork read",
      null,
      "cut",
    );
  }
  const rawPrs = fork.pullRequests.nodes.filter((pr): pr is RawPr => pr !== null);
  const prs = rawPrs.map((pr) => parsePr(repo, pr));
  const openPrs = fork.pullRequests.totalCount;
  if (openPrs === undefined || openPrs < rawPrs.length) {
    throw new ForgeError("GitHub returned an inconsistent rollout pull list", null, "cut");
  }
  const openRead = listRecord(fork, repo, "pullRequests", [], now.toISOString());
  const pastRead = listRecord(fork, repo, "pastPrs", [], now.toISOString());
  const unread = openRead.failure ?? pastRead.failure;
  if (unread) throw new ForgeError(unread, null, "cut");
  return {
    repo: {
      repo,
      url: fork.url,
      head: { sha: fork.main.target.oid, at: fork.main.target.committedDate },
      marker: fork.marker?.text?.trim() || undefined,
      pastPrs: past,
      prs,
      issues: [],
      deployments: [],
      openPrs,
      ...(openPrs > rawPrs.length ? { prsUnread: true as const } : {}),
    },
    checks: Object.fromEntries(rawPrs.map((pr) => [pr.number, checksEnded(pr)])),
    pullRequests: {
      read: openRead,
      data: { rows: prs, total: openPrs },
    },
    pastPrs: {
      read: pastRead,
      data: { rows: past, wholeSince: historySince(past, PAST_PR_PAGE) },
    },
    at: now.toISOString(),
  };
}

export function rolloutTemplateMainQuery(): string {
  const field = repoField(
    "template",
    TEMPLATE_REPO,
    "nameWithOwner main: ref(qualifiedName: \"refs/heads/main\") { target { ... on Commit { oid } } }",
  );
  return `query { ${field} }`;
}

export async function readRolloutTemplateMain(gh: Gh): Promise<string> {
  const { data, errors } = await gh.graphql<{
    template?: { nameWithOwner?: string; main?: { target?: { oid?: string } | null } | null } | null;
  }>(rolloutTemplateMainQuery(), 1, { resend: false });
  const sha = data.template?.main?.target?.oid;
  if (
    errors.length ||
    data.template?.nameWithOwner?.toLowerCase() !== TEMPLATE_REPO.toLowerCase() ||
    !sha
  ) {
    throw new ForgeError(
      errors[0]?.message ?? "GitHub returned an incomplete template main read",
      null,
      "cut",
    );
  }
  return sha;
}

/** Most GraphQL requests one GitHub read keeps in flight. Each fork is its own request, so a
 * slow fork stays well under GitHub's time limit and fails alone. */
export const GITHUB_READS_AT_ONCE = 4;

/** Most queries one sweep may spend splitting a cut or gateway-failed request: enough to isolate
 * two heavy repos in the shared template, stack and planned request. A half past the limit
 * records its own failure for its repos. */
export const SPLIT_QUERIES_PER_SWEEP = 12;

interface Field {
  alias: string;
  repo: string;
  text: string;
}

function query(fields: readonly Field[]): string {
  const body = fields.map((f) => f.text).join("\n  ");
  const used = FRAGMENTS.split(/\n(?=fragment )/)
    .filter((f) => {
      const name = /^\s*fragment (\w+)/.exec(f)?.[1];
      return name && body.includes(`...${name}`);
    })
    .join("\n");
  return `query {\n  ${body}\n}\n${used}`;
}

function batches(ctx: CoreContext): Field[][] {
  const field = (alias: string, repo: string, spread: string): Field => ({
    alias, repo, text: repoField(alias, repo, spread),
  });
  return [
    [
      field("r_template", TEMPLATE_REPO, "...Base ...Template"),
      field("r_stack", ctx.stackRepo, "...Base ...Stack"),
      ...ctx.fleet.planned.map((p, i) => field(`p_${i}`, plannedRepo(p), "nameWithOwner")),
    ],
    ...ctx.fleet.forks.map((f, i) => [field(`r_fork${i}`, f.repo, "...Base ...Fork")]),
  ];
}

export function buildQueries(ctx: CoreContext): string[] {
  return batches(ctx).map(query);
}

type Cut = Extract<ReadCompleteness, { kind: "cut" }>;

export const GITHUB_LIST_SOURCE = "github-list";
const LISTS = ["pullRequests", "issues", "pastPrs", "closedIssues"] as const satisfies (keyof GithubLists)[];
/** The program repositories' lists, read apart so one failing leaves the others' reads standing. */
const OPEN_LISTS = ["pullRequests", "issues"] as const satisfies (keyof GithubLists)[];
const listsOf = (alias: string): readonly (keyof GithubLists)[] =>
  alias.startsWith("r_fork") ? LISTS : alias === "r_template" ? [...OPEN_LISTS, "pastPrs"]
    : alias === "r_stack" ? OPEN_LISTS : [];
export const githubListKey = (repo: string, list: keyof GithubLists) => `${repo}@${list}`;
const complete = Object.freeze({ kind: "complete" } as const);

function listNodes(raw: unknown, field: string) {
  const list = objectOf(raw) ? raw[field] : undefined;
  return objectOf(list) && Array.isArray(list.nodes) ? list.nodes : undefined;
}

function listRecord(raw: unknown, repo: string, field: keyof GithubLists,
  errors: GqlError[], observedAt: string): ReadRecord {
  const nodes = listNodes(raw, field);
  const list = objectOf(raw) ? raw[field] : undefined;
  const total = objectOf(list) ? list.totalCount : undefined;
  const open = field === "pullRequests" || field === "issues";
  const failure = errors.filter((error) => !error.path || error.path.length < 2 || error.path[1] === field)
    .map((error) => error.message).join("; ") ||
    (!nodes || nodes.some((node) => node === null) ? `GraphQL did not return all ${field} nodes` : undefined) ||
    (open && (typeof total !== "number" || !Number.isSafeInteger(total) || total < (nodes?.length ?? 0))
      ? `GraphQL did not return a valid ${field} total` : undefined);
  const object = githubListKey(repo, field);
  const completeness = !failure && nodes && typeof total === "number" && total > nodes.length
    ? { kind: "cut", reason: field, read: nodes.length, total } as const : complete;
  return { source: GITHUB_LIST_SOURCE, object, observedAt, completeness, ...(failure ? { failure } : {}) };
}

function objectOf(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function cutsOf(raw: unknown): Cut[] {
  const cuts: Cut[] = [];
  function visit(value: unknown, path: string): void {
    if (Array.isArray(value)) {
      value.forEach((node, i) => {
        visit(node, `${path}[${i}]`);
      });
    } else if (objectOf(value)) {
      if (typeof value.totalCount === "number" && Array.isArray(value.nodes)) {
        const read = value.nodes.filter((node) => node !== null).length;
        if (value.totalCount > read)
          cuts.push({ kind: "cut", reason: path || "root", read, total: value.totalCount });
      }
      for (const [key, child] of Object.entries(value))
        visit(child, path ? `${path}.${key}` : key);
    }
  }
  visit(raw, "");
  return cuts;
}

function missingMarker(error: GqlError): boolean {
  if (error.type !== "NOT_FOUND" || !error.path) return false;
  const [, field, nodes, index, ref, target, file] = error.path;
  if (error.path.length === 2 && field === "marker") return true;
  if (
    error.path.length === 6 &&
    field === "pastPrs" &&
    nodes === "nodes" &&
    typeof index === "number" &&
    Number.isSafeInteger(index) &&
    index >= 0 &&
    ref === "mergeCommit" &&
    target === "file"
  )
    return true;
  return error.path.length === 7 &&
    field === "pullRequests" && nodes === "nodes" &&
    typeof index === "number" && Number.isSafeInteger(index) && index >= 0 &&
    ref === "headRef" && target === "target" && file === "file";
}

interface Read {
  fields: readonly Field[];
  data: Record<string, unknown>;
  errors: GqlError[];
  observedAt: string;
}

export async function readGithub<T>(
  gh: Pick<Gh, "graphql">,
  ctx: CoreContext,
  parse: (raw: Record<string, unknown>, ctx: CoreContext) => T,
): Promise<{ facts: T; records: ReadRecord[] }> {
  let splits = SPLIT_QUERIES_PER_SWEEP;
  // A request cut short or failed at the gateway is split in halves down to one repo, so one
  // repo too heavy to read fails alone. Halves go in turn, inside the caller's in-flight slot.
  async function read(fields: readonly Field[], split: boolean, whole?: string): Promise<Read[]> {
    try {
      const result = await gh.graphql<Record<string, unknown>>(query(fields), 1, { resend: !split });
      return [{ fields, ...result, observedAt: ctx.clock.now().toISOString() }];
    } catch (error) {
      const message = failureOf([{ failure: errorText(error) }, { failure: whole }]);
      const splittable = error instanceof ForgeError && (error.kind === "cut" || error.kind === "gateway");
      if (fields.length > 1 && splittable && splits >= 2) {
        splits -= 2;
        const half = Math.ceil(fields.length / 2);
        const first = await read(fields.slice(0, half), half > 1, message);
        const second = await read(fields.slice(half), fields.length - half > 1, message);
        return [...first, ...second];
      }
      return [{
        fields,
        data: {},
        errors: [{ message: message ?? "Unknown error" }],
        observedAt: ctx.clock.now().toISOString(),
      }];
    }
  }
  const reads = (await pool(batches(ctx), GITHUB_READS_AT_ONCE, (b) => read(b, false))).flat();
  const data: Record<string, unknown> = Object.assign({}, ...reads.map((read) => read.data));
  const records = reads.flatMap((result) => result.fields.flatMap(({ alias, repo }): ReadRecord[] => {
    const raw = result.data[alias];
    const errors = result.errors.filter(
      (error) => (!error.path?.length || error.path[0] === alias) &&
        !(objectOf(raw) && missingMarker(error)),
    );
    const closedErrors = errors.filter((error) => error.path?.[1] === "closedIssues");
    if (closedErrors.length && objectOf(raw)) {
      const { closedIssues: _closed, ...rest } = raw;
      data[alias] = rest;
    }
    const repoErrors = errors.filter((error) => error.path?.[1] !== "closedIssues");
    const absentPlanned = alias.startsWith("p_") && raw === null &&
      repoErrors.every((error) => error.type === "NOT_FOUND");
    const failure = absentPlanned ? undefined : repoErrors.length
      ? repoErrors.map((error) => error.message).join("; ")
      : raw == null ? `GraphQL did not return ${repo}`
        : ["pullRequests", "issues", "pastPrs", "pastIssues"].some(
          (field) => listNodes(raw, field)?.some((node) => node === null),
        ) ? "GraphQL returned a null repository list node" : undefined;
    const closedFailure = closedErrors.map((error) => error.message).join("; ");
    const observedAt = result.observedAt;
    return [{
      source: "github", object: repo, observedAt,
      completeness: cutsOf(data[alias])[0] ?? complete,
      ...(failure === undefined ? {} : { failure }),
    }, ...(closedFailure ? [{
      source: "github", object: `${repo}@closed-issues`, observedAt,
      completeness: complete, failure: closedFailure,
    }] : []), ...listsOf(alias).map((field) => listRecord(raw, repo, field, errors, observedAt))];
  }));
  return { facts: parse(data, ctx), records };
}
