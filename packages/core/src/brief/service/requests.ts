// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { CLOSED_ISSUE_PAGE } from "../../collect/github-read.js";
import { PAST_PR_PAGE, SWEEP_MS } from "../../config.js";
import type { Facts, IssueFact, PastPrFact, PrFact } from "../../facts.js";
import { classifyPr, type PrClass } from "../../model/attribution.js";
import type { LineModel } from "../../model/lines.js";
import { oldRead } from "../../model/read-freshness.js";
import type { SweepReads } from "../../sweep/index.js";
import { plainText } from "../../readings/index.js";
import { deferred } from "../../upstream/source-read.js";
import { isSyncTracker, syncPair } from "../repo-today.js";
import { readOf } from "../read-of.js";
import { listRead, listReads } from "../service-work.js";
import type { ServiceRow } from "@spi-code/contracts";

type RequestPart = "release" | "dependabot" | "sync" | "cascade" | "template" | "other" | "issue";
type Look = { one: string; many: string; icon: ServiceRow["icon"] };
/** A request's second column, in the order Backlog lists them. */
export const LOOKS: Readonly<Record<RequestPart, Look>> = Object.freeze({
  release: { one: "Release PR", many: "Release PRs", icon: "tag" },
  dependabot: { one: "Dependabot PR", many: "Dependabot PRs", icon: "bot" },
  sync: { one: "Sync PR", many: "Sync PRs", icon: "syncPr" },
  cascade: { one: "Integration PR", many: "Integration PRs", icon: "merge" },
  template: { one: "Template PR", many: "Template PRs", icon: "layers" },
  other: { one: "Other PR", many: "Other PRs", icon: "pr" },
  issue: { one: "Issue", many: "Issues", icon: "messageCircle" },
});
export const PART_ORDER = Object.freeze(Object.keys(LOOKS)) as readonly RequestPart[];
const PART_OF: Partial<Record<PrClass, RequestPart>> = Object.freeze({
  release: "release", dependabot: "dependabot", sync: "sync", cascade: "cascade", template: "template",
});
const partOf = (pr: Parameters<typeof classifyPr>[0]): RequestPart => PART_OF[classifyPr(pr)] ?? "other";

/** An open request and how the window's old tabs address it. */
export type Open = { route: string; url: string; number: number; title: string; part: RequestPart } &
  ({ pr: PrFact; issue?: undefined } | { issue: IssueFact; pr?: undefined });
/** A request that is no longer open: how it ended and when, so far as each was read. */
export type Done = Pick<Open, "route" | "url" | "number" | "title" | "part"> & {
  end?: "merged" | "closed"; at?: string; fact: PastPrFact | IssueFact;
};
type OpenList = {
  rows: Open[];
  /** Its last read was good; that read held every row; and GitHub was not put off since. */
  read: boolean; listed: boolean; whole: boolean;
  at: string | undefined;
};
export type DoneList = {
  rows: Done[];
  read: boolean;
  at: string | undefined;
  /** How far back its last read goes: null when the page exhausted the list, undefined when no bound is proved. */
  bound: string | null | undefined;
  /** The same while nothing newer may be missing: undefined once GitHub was put off. */
  since: string | null | undefined;
};
export type Requests = {
  /** `fresh` when its rows are what GitHub says now: not put off since, and not old. */
  pulls: OpenList & { fresh: boolean }; issues: OpenList; past: DoneList; closed: DoneList;
  /** An older open copy of it lost to a merge or to a newer close. */
  finished(url: string | undefined): boolean;
  /** The repository record's open copies, by URL. */
  record: ReadonlyMap<string, Open>;
  /** Each tracking issue whose sync PR is proved, by URL. */
  companions: ReadonlyMap<string, string>;
  /** An issue a sync PR this sweep cannot rule out may carry. */
  unpaired(issue: Open): boolean;
};

const time = (at: string | undefined) => Date.parse(at ?? "");
const dated = (at: string | undefined) => (Number.isFinite(time(at)) ? at : undefined);
const pullRow = (pr: PrFact): Open => ({
  route: `pulls:${pr.number}`, url: pr.url, number: pr.number, title: plainText(pr.title), part: partOf(pr), pr,
});
const issueRow = (issue: IssueFact): Open => ({
  route: `issues:${issue.number}`, url: issue.url, number: issue.number, title: plainText(issue.title), part: "issue", issue,
});

function bound(rows: readonly { updatedAt?: string }[], size: number, listed?: string | null): DoneList["since"] {
  if (listed !== undefined) return listed;
  if (rows.length < size) return null;
  const times = rows.map(({ updatedAt }) => time(updatedAt));
  return times.every(Number.isFinite) ? new Date(Math.min(...times)).toISOString() : undefined;
}

/** Whether what finished is the newer copy: a merge always, a close when it was observed after the open one. */
function ended(done: Pick<PastPrFact, "mergedAt" | "closedAt">, doneAt: string | undefined, open: { updatedAt: string }, openAt: string | undefined): boolean {
  if (done.mergedAt) return true;
  const [closed, opened] = [time(doneAt), time(openAt)];
  if (Number.isFinite(closed) && Number.isFinite(opened) && closed !== opened) return closed > opened;
  return time(done.closedAt) >= time(open.updatedAt);
}

/** One fork's requests, each in the newest state any of its lists proves. */
export function forkRequests(
  { facts, reads, now }: { facts: Facts; reads: SweepReads; now: Date }, line: LineModel,
): Requests {
  const { repo } = line.fork;
  const github = facts.github.data?.repos[repo];
  const { lists, openPulls, pulls, issues } = listReads(facts, reads, repo);
  const record = readOf(facts.github, reads.github, ({ source, object }) => source === repo || object === repo, !!github);
  const past = lists ? lists.pastPrs.data?.rows : github && line.past;
  const closedFailed = reads.github?.some(({ object, failure }) => object === `${repo}@closed-issues` && failure !== undefined);
  const closed = lists ? lists.closedIssues.data?.rows : closedFailed ? undefined : github?.closedIssues;
  const pastState = lists ? listRead(facts.github, lists.pastPrs) : { ...pulls, read: pulls.read && past !== undefined };
  const closedState = lists ? listRead(facts.github, lists.closedIssues) : { ...issues, read: issues.read && closed !== undefined };
  const copies = {
    pulls: (lists ? openPulls : github?.prsUnread ? undefined : line.prs.map(({ pr }) => pr)) ?? [],
    issues: (lists ? lists.issues.data?.rows : github?.issuesUnread ? undefined : github?.issues) ?? [],
  };
  const total = {
    pulls: (lists ? lists.pullRequests.data?.total : github?.openPrs) ?? (lists ? undefined : copies.pulls.length),
    issues: (lists ? lists.issues.data?.total : github?.openIssues) ?? (lists ? undefined : copies.issues.length),
  };
  const merges = new Map<string, PastPrFact>();
  for (const pr of past ?? []) if (!merges.get(pr.url)?.mergedAt) merges.set(pr.url, pr);
  const closes = new Map((closed ?? []).map((issue) => [issue.url, issue]));
  const mergedOver = (pr: PrFact, at: string | undefined) => {
    const done = merges.get(pr.url);
    return !!done && ended(done, pastState.at, pr, at);
  };
  const closedOver = (issue: IssueFact, at: string | undefined) => {
    const done = closes.get(issue.url);
    return !!done && ended(done, closedState.at, issue, at);
  };
  const open = {
    pulls: copies.pulls.filter((pr) => !mergedOver(pr, pulls.at)),
    issues: copies.issues.filter((issue) => !closedOver(issue, issues.at)),
  };
  const still = new Set([...open.pulls, ...open.issues].map(({ url }) => url));
  const finished = new Set([
    ...copies.pulls, ...copies.issues,
    ...line.prs.map(({ pr }) => pr).filter((pr) => mergedOver(pr, record.at)),
    ...(github?.issues ?? []).filter((issue) => closedOver(issue, record.at)),
  ].map(({ url }) => url).filter((url) => !still.has(url)));
  const off = deferred(reads.github);
  const held = (kind: "pulls" | "issues", read: boolean) => {
    const listed = read && total[kind] === copies[kind].length;
    return { read, listed, whole: listed && !off };
  };
  const historyBack = bound(past ?? [], PAST_PR_PAGE, lists?.pastPrs.data?.wholeSince);
  const closedBack = bound(closed ?? [], CLOSED_ISSUE_PAGE, lists?.closedIssues.data?.wholeSince);
  const finishedPulls = [...merges.values()].filter(({ url }) => !still.has(url));
  const lastPulls = held("pulls", pulls.read);
  const lastIssues = held("issues", issues.read);
  /** Every sync PR the tracker could have been opened for was read. */
  const proved = (issue: IssueFact) => lastPulls.listed && lastIssues.listed && pastState.read &&
    (historyBack === null || (historyBack !== undefined && time(historyBack) < time(issue.createdAt)));
  const pair = syncPair(open.pulls, open.issues, finishedPulls);
  const companions = new Map(pair && proved(pair.issue) ? [[pair.issue.url, pair.pr.url]] : []);
  const pulled = {
    rows: open.pulls.map(pullRow), ...lastPulls, at: pulls.at,
    fresh: pulls.read && !off && !!pulls.at && !oldRead({ observedAt: pulls.at }, SWEEP_MS, facts, now),
  };
  return {
    pulls: pulled,
    issues: { rows: open.issues.map(issueRow), ...lastIssues, at: issues.at },
    past: {
      read: pastState.read, at: pastState.at, bound: historyBack, since: off ? undefined : historyBack,
      rows: finishedPulls.map((pr): Done => {
        const at = dated(pr.mergedAt ?? pr.closedAt);
        return {
          route: `pulls:${pr.number}`, url: pr.url, number: pr.number, title: plainText(pr.title), part: partOf(pr), fact: pr,
          ...(pr.mergedAt ? { end: "merged" as const } : pr.closedAt ? { end: "closed" as const } : {}), ...(at ? { at } : {}),
        };
      }),
    },
    closed: {
      read: closedState.read, at: closedState.at, bound: closedBack, since: off ? undefined : closedBack,
      rows: [...closes.values()].filter(({ url }) => !still.has(url)).map((issue): Done => {
        const at = dated(issue.closedAt);
        return { ...issueRow(issue), end: "closed", ...(at ? { at } : {}), fact: issue };
      }),
    },
    record: new Map([...line.prs.map(({ pr }) => pullRow(pr)), ...(github?.issues ?? []).map(issueRow)].map((row) => [row.url, row])),
    finished: (url) => !!url && finished.has(url),
    companions,
    unpaired: ({ issue }) => !!issue && isSyncTracker(issue) && !proved(issue),
  };
}
