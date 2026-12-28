// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { deferredRead, readFailed } from "@spi-code/contracts";
import { GITHUB_LIST_SOURCE, githubListKey } from "../collect/github-read.js";
import type { ReadRecord } from "../evidence/index.js";
import type { DiffFact, GithubList, RepoFact, UpstreamFact } from "../facts.js";
import { branchObject, upstreamBranch } from "./branch.js";

/** "partial" is a fresh read that was cut, or a good one whose area was then put off: what it holds stands, and there may be more. */
export type SourceRead = "read" | "partial" | "not read";

const unread = ({ failure, retainedFrom, inferred }: ReadRecord) =>
  failure !== undefined || retainedFrom !== undefined || inferred === true;

/** An area put off keeps its older records beside one failed record that names only the area. */
const putOff = ({ source, object, failure }: ReadRecord) => source === object && failure !== undefined;
export const missed = (records: readonly ReadRecord[] | undefined): boolean => records?.some(putOff) ?? false;

/** Whether reads were put off and none truly failed: a real failure wins wherever the two meet. */
export const readsPutOff = (records: readonly ReadRecord[]): boolean =>
  records.some(({ failure }) => failure !== undefined) && !records.some(readFailed);
export const deferred = (records: readonly ReadRecord[] | undefined): boolean =>
  records?.some(deferredRead) ?? false;

/** The records of an area's last reads, for a fact that being put off since cannot change. */
export const lastReads = (records: readonly ReadRecord[] | undefined): readonly ReadRecord[] | undefined =>
  records?.filter((record) => !putOff(record));

const unlessMissed = (records: readonly ReadRecord[] | undefined, read: SourceRead): SourceRead =>
  read === "read" && missed(records) ? "partial" : read;

/**
 * What a source's own records prove about the fact held from it. Each object needs a record, the
 * worst of them decides, and age does not: an area not due keeps its records.
 */
export function sourceRead(
  records: readonly ReadRecord[] | undefined,
  source: string,
  objects: readonly string[],
  held: boolean,
): SourceRead {
  const own = objects.map((object) =>
    (records ?? []).filter((record) => record.source === source && record.object === object),
  );
  if (!held || own.some((found) => found.length === 0 || found.some(unread))) return "not read";
  return unlessMissed(records, own.flat().some(({ completeness }) => completeness.kind === "cut") ? "partial" : "read");
}

/** The queue rests on the branch, and on the compare when the branch moved past what was synced or evaluated. */
export function queueRead(
  records: readonly ReadRecord[] | undefined,
  source: string,
  fact: UpstreamFact | undefined,
): SourceRead {
  const branch = upstreamBranch(records, source, fact?.branch);
  if (!branch) return "not read";
  const head = fact?.head?.sha ?? "";
  const at = [fact?.synced, fact?.evaluated].some(
    (sha) => sha && (head.startsWith(sha) || sha.startsWith(head)),
  );
  const compare = `repository/compare?from=${fact?.synced}&to=${head}`;
  const read = sourceRead(lastReads(records), source, at ? [branchObject(branch)] : [branchObject(branch), compare], head !== "");
  return unlessMissed(records, read === "read" && fact?.lag === undefined ? "not read" : read);
}

/** A diff's own record decides, even when the fact holds paths from it. */
export function diffRead(
  records: readonly ReadRecord[] | undefined,
  source: string,
  object: string,
  fact: Pick<DiffFact, "paths" | "cut"> | undefined,
): SourceRead {
  const read = sourceRead(records, source, [object], !!fact?.paths);
  return read === "read" && fact?.cut ? "partial" : read;
}

const OPEN = Object.freeze({
  pullRequests: (repo: RepoFact) => ({ unread: repo.prsUnread, held: repo.prs.length, total: repo.openPrs }),
  issues: (repo: RepoFact) => ({ unread: repo.issuesUnread, held: repo.issues.length, total: repo.openIssues }),
});

/** A fork's open pull requests or issues: the list's own record and rows when the sweep kept them, else its repository's. */
export function openRead(
  records: readonly ReadRecord[] | undefined,
  list: keyof typeof OPEN,
  repo: string,
  fact: RepoFact | undefined,
  own?: GithubList<unknown>,
): SourceRead {
  const key = githubListKey(repo, list);
  const found = (records ?? []).filter((record) =>
    record.source === GITHUB_LIST_SOURCE ? record.object === key : record.source === "github" && record.object === repo,
  );
  const listed = found.filter(({ source }) => source === GITHUB_LIST_SOURCE);
  const deciding = listed.length ? listed : found;
  const open = listed.length && own?.data
    ? { unread: false, held: own.data.rows.length, total: own.data.total }
    : fact && OPEN[list](fact);
  if (!open || open.unread || open.total === undefined || !deciding.length || deciding.some(unread)) return "not read";
  const cut = deciding.some(
    ({ completeness }) => completeness.kind === "cut" && completeness.reason.startsWith(list),
  );
  return unlessMissed(records, cut || open.held < open.total ? "partial" : "read");
}

export const runsRead = (records: readonly ReadRecord[] | undefined, repo: string, held: boolean): SourceRead =>
  sourceRead(records, repo, ["fork-runs"], held);
