// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceHome } from "@spi-code/contracts";
import type { ServiceIssue, ServicePull, ServiceWork } from "@spi-code/contracts";
import { ISSUE_LABEL_PAGE } from "../config.js";
import type { Facts, GithubList, GithubLists, IssueFact, PrFact } from "../facts.js";
import type { Model } from "../model/index.js";
import { noiseRule } from "../model/noise.js";
import { needsHuman, SYNC_LABEL } from "../model/work.js";
import { plainText } from "../readings/index.js";
import type { SweepReads } from "../sweep/index.js";
import { gateOf } from "./pr-gate.js";
import { syncCompanions } from "./repo-today.js";
import { readOf } from "./read-of.js";
import { checksOf } from "./service-work-checks.js";

const time = (at?: string) => at && Number.isFinite(Date.parse(at)) ? at : undefined;
export const branchWord = (base: string) => base === "fork_upstream" ? "the upstream branch"
  : base === "fork_integration" ? "the integration branch" : base;

function identity(row: Pick<PrFact, "number" | "url" | "title" | "author" | "createdAt">) {
  const createdAt = time(row.createdAt);
  return { number: row.number, url: row.url, title: plainText(row.title),
    ...(row.author ? { author: row.author } : {}), ...(createdAt ? { createdAt } : {}) };
}

function issueRow(issue: IssueFact & { closedAt?: string }, state: ServiceIssue["state"]): ServiceIssue {
  const closedAt = time(issue.closedAt);
  return { ...identity(issue), labels: issue.labels, state, ...(closedAt ? { closedAt } : {}),
    ...(issue.halt ? { halt: plainText(issue.halt) } : {}) };
}

/**
 * Open issues by label: human-required first, then upstream-sync. One with neither on a possibly cut
 * label list is unclassified.
 */
export function issueSplit(issues: readonly Pick<IssueFact, "labels" | "labelsCut">[]) {
  const split = { human: 0, sync: 0, other: 0, unclassified: 0 };
  for (const issue of issues) {
    if (needsHuman(issue)) split.human++;
    else if (issue.labelsCut || issue.labels.length >= ISSUE_LABEL_PAGE) split.unclassified++;
    else if (issue.labels.includes(SYNC_LABEL)) split.sync++;
    else split.other++;
  }
  return split;
}

export function listRead(area: Facts["github"], list: GithubList<unknown>) {
  return readOf({ ...area, at: list.read.observedAt }, [list.read], () => true, !!list.data);
}

/** Whether a fork's merged and closed pull requests were read this sweep. */
export const pastRead = (facts: Facts, lists: GithubLists) => listRead(facts.github, lists.pastPrs).read;

/** What each of a fork's open lists was read as, and when; its lists when they are kept apart. */
export function listReads(facts: Facts, reads: SweepReads, repo: string) {
  const github = facts.github.data?.repos[repo];
  const lists = facts.github.data?.lists?.[repo];
  const read = readOf(facts.github, reads.github,
    (record) => record.source === repo || record.object === repo, !!github);
  return {
    lists,
    // The held rows still carry the checks the model's rows leave out.
    openPulls: lists?.pullRequests.data?.rows.map((pr) =>
      ({ ...pr, checks: pr.checks.filter((check) => !noiseRule(pr, check)) })),
    pulls: lists ? listRead(facts.github, lists.pullRequests) : read,
    issues: lists ? listRead(facts.github, lists.issues) : read,
  };
}

export function serviceWork(
  model: Model,
  facts: Facts,
  reads: SweepReads,
  homes: ReadonlyMap<string, ServiceHome>,
): Map<string, ServiceWork> {
  const tracking = syncCompanions(model);
  return new Map(model.lines.map((line) => {
    const { id, repo } = line.fork;
    const github = facts.github.data?.repos[repo];
    const { lists, openPulls, pulls: pullsRead, issues: issuesRead } = listReads(facts, reads, repo);
    const home = homes.get(id);
    const past = lists ? lists.pastPrs.data?.rows : github ? line.past : undefined;
    const pastState = lists && listRead(facts.github, lists.pastPrs);
    const pastRead = pastState?.read ?? past !== undefined;
    const pastCoversHeld = pastState?.at && pullsRead.at && Date.parse(pastState.at) >= Date.parse(pullsRead.at);
    const merged = new Set(lists && !pullsRead.read && (pastRead || pastCoversHeld)
      ? past?.filter((pr) => pr.mergedAt).map((pr) => pr.number) : []);
    const open = (lists ? openPulls : github && !github.prsUnread
      ? line.prs.map(({ pr }) => pr) : undefined)?.filter((pr) => !merged.has(pr.number));
    const issues = lists ? lists.issues.data?.rows : github && !github.issuesUnread ? github.issues : undefined;
    const closedFailed = (reads.github ?? []).some((record) =>
      record.object === `${repo}@closed-issues` && record.failure !== undefined);
    const closed = lists ? lists.closedIssues.data?.rows : closedFailed ? undefined : github?.closedIssues;
    const closedRead = lists ? listRead(facts.github, lists.closedIssues).read : closed !== undefined;
    const pulls: ServicePull[] = [
      ...(open ?? []).map((pr): ServicePull => {
        const station = home?.stations.find(({ pr: pull }) => pr.url === pull?.url);
        const waiting = home?.overview.find((row) => row.section === "waiting" && row.links[0]?.url === pr.url);
        const reviews = pr.reviewers;
        const reviewers = reviews ? [
          ...new Set([...reviews.requested, ...reviews.latest.map(({ login }) => login)]),
        ] : undefined;
        const gate = gateOf(pr, station?.id === "integration") ?? waiting?.headline;
        const carries = station?.line;
        return { ...identity(pr), state: "open", head: pr.head, base: branchWord(pr.base),
          draft: pr.draft, labels: pr.labels, checks: checksOf(pr.checks),
          ...(gate ? { gate } : {}), ...(waiting ? { waiting: true } : {}),
          ...(carries ? { carries } : {}), ...(reviewers ? { reviewers } : {}),
          ...(reviews?.cut ? { reviewersCut: true } : {}) };
      }),
      ...(past ?? []).filter((pr) => !open?.some((current) => pr.number === current.number))
        .map((pr): ServicePull => {
          const finishedAt = time(pr.mergedAt ?? pr.closedAt);
          return { ...identity(pr), state: pr.mergedAt ? "merged" : "closed", head: pr.head,
            base: branchWord(pr.base), ...(finishedAt ? { finishedAt } : {}) };
        }),
    ];
    const byUrl = new Map(pulls.map((pr) => [pr.url, pr]));
    const issueRows = (issues ?? []).map((issue) => {
      const row = issueRow(issue, "open");
      const pr = byUrl.get(tracking.get(row.url) ?? "");
      if (pr) {
        pr.companion = { number: row.number, url: row.url };
        row.tracks = { number: pr.number, url: pr.url };
      }
      return row;
    });
    const issueTotal = lists ? lists.issues.data?.total : github?.openIssues;
    const issuesPartial = !!issues && (issueTotal ?? issues.length) > issues.length;
    const prsTotal = (lists ? lists.pullRequests.data?.total : github?.openPrs) ?? open?.length ?? 0;
    const prsPartial = !!open && prsTotal > open.length;
    return [id, {
      pulls: {
        count: open && (pullsRead.read || (!lists && !prsPartial)) ? prsTotal : null,
        partial: prsPartial,
        pastRead,
        ...pullsRead,
        rows: pulls,
      },
      issues: {
        count: issues && !issuesPartial && (!lists || issuesRead.read) ? issueRows.filter(({ tracks }) => !tracks).length : null,
        partial: issuesPartial,
        closedRead,
        ...issuesRead,
        rows: [...issueRows, ...(closed ?? []).filter((issue) => !issues?.some(({ number }) => number === issue.number))
          .map((issue) => issueRow(issue, "closed"))
          .sort((a, b) => (Date.parse(b.closedAt ?? "") || 0) - (Date.parse(a.closedAt ?? "") || 0))],
        ...(issues ? { split: issueSplit(issues) } : {}),
      },
    }];
  }));
}
