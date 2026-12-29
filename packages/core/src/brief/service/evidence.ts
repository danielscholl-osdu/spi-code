// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { isDeepStrictEqual } from "node:util";
import type { AreaName, Facts } from "../../facts.js";
import type { ReadRecord } from "../../evidence/index.js";
import type { Model } from "../../model/index.js";
import type { LineModel } from "../../model/lines.js";
import { alertLists, readNow } from "../../model/read-freshness.js";
import type { ItemKind, QueueItem } from "../../model/queue.js";
import { templateReads } from "../../readings/engineering.js";
import type { SweepReads } from "../../sweep/index.js";
import type { UpstreamGap } from "@spi-code/contracts";
import { deferred, diffRead, lastReads, missed, runsRead } from "../../upstream/source-read.js";
import type { TodayMember } from "../lines.js";
import { listReads, pastRead } from "../service-work.js";
import { readOf } from "../read-of.js";
import { forkRequests } from "./requests.js";

/** What a held row was kept from; "record" is the repository's, older than its own fresh lists. */
export type HeldSource = "pulls" | "issues" | "record" | "runs" | "dependabot" | "code" | "radar" | "template";

type Sources = Readonly<Record<"pulls" | "runs" | "upstream", boolean>>;
type EvidenceInput = { model: Model; facts: Facts; reads: SweepReads; now: Date };

const STANDS_ON: Partial<Record<ItemKind, readonly HeldSource[]>> = Object.freeze({
  main: ["runs"], "sync-run": ["runs"], cascade: ["runs"], "template-run": ["runs"],
  "cascade-missed": ["pulls", "runs"], "lane-deploy": ["pulls"],
  halt: ["issues"], conflict: ["issues"], labels: ["issues"],
  radar: ["radar"], rollout: ["template"],
});

export const failedRead = (reads: SweepReads, area: AreaName, source: string) =>
  reads[area]?.some((read) =>
    (read.source === source || read.object === source) && read.failure !== undefined,
  ) ?? false;

/** What one fork's page may claim: each claim's own reads, down to the list a row is drawn from. */
export function forkEvidence({ model, facts, reads, now }: EvidenceInput, line: LineModel, sources: Sources) {
  const { id, repo } = line.fork;
  const github = facts.github.data?.repos[repo];
  const alerts = alertLists(repo, facts, now, reads);
  const { lists, pulls, issues } = listReads(facts, reads, repo);
  const failed = (area: AreaName) => failedRead(reads, area, repo);
  const off = deferred(reads.github);
  const past = !lists || pastRead(facts, lists);
  const open = lists?.pullRequests.data;
  const openRead = !!open && pulls.read && open.total === open.rows.length;
  const history = openRead && !past;
  const issuesOnly = openRead && past && !issues.read;
  // A repository record kept for its issues alone still holds the pull requests the lists read.
  const pullsStand = sources.pulls || (issuesOnly && isDeepStrictEqual(open.rows, github?.prs) &&
    isDeepStrictEqual(lists?.pastPrs.data?.rows, github?.pastPrs));
  const issuesWhole = (github?.openIssues ?? 0) <= (github?.issues.length ?? 0);
  const listed = lists?.issues.data;
  const recorded = reads.runs?.some(({ source, object }) => source === repo && object === "fork-runs");
  const runs = !sources.runs ? "not read" : recorded ? runsRead(reads.runs, repo, true) : "read";
  const fork = Object.freeze({
    upstream: sources.upstream, "pull requests": sources.pulls, runs: sources.runs,
    "upstream radar": !!facts.radar.data?.services[id] && !facts.radar.error && !failed("radar"),
    template: !!facts.template.data && !facts.template.error,
    environment: !!facts.lifecycle.data && !facts.lifecycle.error,
    approvals: !!facts.approvals.data && !facts.approvals.error && !failed("approvals"),
    checks: !!facts.details.data && !facts.details.error,
    security: alerts.dependabot.read === "complete" && alerts.code.read === "complete",
    issues: issuesWhole,
  });
  const compared = templateReads("template", reads.template, [{ repo }]);
  const covered = model.template.rows.find((row) => row.repo === repo)?.behind !== undefined;
  const page = {
    ...fork,
    "pull requests": (pullsStand || history || issuesOnly) && !off,
    runs: runs === "read",
    "upstream radar": fork["upstream radar"] && !missed(reads.radar),
    "merged pull requests": sources.pulls || !history,
    template: fork.template && !compared.failed && !compared.cut && covered,
    issues: (listed ? listed.total === listed.rows.length : issuesWhole) && issues.read && !off,
  };
  const record = history ? "merged pull requests" : issuesOnly ? "issues" : "pull requests";
  const at = (area: "github" | "runs" | "upstream" | "template", ...names: string[]) =>
    readOf(facts[area], reads[area], (read: ReadRecord) => names.includes(read.source) || names.includes(read.object), true).at;
  const held: Readonly<Record<HeldSource, { read: boolean; word: string; at: string | undefined }>> = {
    pulls: { read: pulls.read, word: "pull requests", at: pulls.at },
    issues: { read: issues.read, word: "issues", at: issues.at },
    record: { read: false, word: record, at: at("github", repo) },
    runs: { read: runs !== "not read", word: "runs", at: at("runs", repo) },
    dependabot: { read: readNow(alerts.dependabot.read), word: "Dependabot alerts", at: alerts.dependabot.at },
    code: { read: readNow(alerts.code.read), word: "code scanning alerts", at: alerts.code.at },
    radar: {
      read: sources.upstream && !facts.radar.error, word: sources.upstream ? "upstream radar" : "upstream",
      at: sources.upstream ? facts.radar.at : at("upstream", line.fork.upstream),
    },
    template: { read: page.template, word: "template", at: at("template", repo, "template") },
  };
  const requests = forkRequests({ facts, reads, now }, line);
  const gone = (url: string) =>
    (!!open && pulls.read && !open.rows.some((pr) => pr.url === url)) ||
    (past && !!lists?.pastPrs.data?.rows.some((pr) => pr.url === url && pr.mergedAt));
  /** Whether the diff of the commit a prediction names was read whole. */
  const predicted = (item: QueueItem) => {
    const url = item.cause.find(({ label }) => label === "commit")?.url;
    const commit = url ? facts.radar.data?.services[id]?.queued.find((queued) => queued.url === url) : undefined;
    if (!commit?.paths || commit.cut) return false;
    return !reads.radar || diffRead(lastReads(reads.radar), line.fork.upstream, `repository/commits/${commit.sha}/diff`, commit) === "read";
  };
  /** The sources a row was kept from: none when this sweep read every one it stands on. */
  const heldFrom = (itemId: string, member: TodayMember | undefined): readonly HeldSource[] => {
    const item = model.queue.items.find((item) => item.id === itemId);
    const kind = item?.kind ?? (member ? undefined : "rollout");
    const url = member?.subject ?? member?.primary?.url ?? "";
    const own = kind === "security" ? [itemId.startsWith("security:code:") ? "code" : "dependabot"] as const : kind && STANDS_ON[kind];
    const object = new RegExp(`^https://github\\.com/${repo}/(pull|issues)/\\d+$`, "i").exec(url)?.[1];
    const stands = own ?? (object === "pull" ? ["pulls"] as const : object ? ["issues"] as const : []);
    const claim = item?.kind === "radar" ? item : kind === "gate1"
      ? model.queue.items.find((own) => own.kind === "radar" && own.cls === "TOOLCHAIN" && member?.ids.includes(own.id)) : undefined;
    const unread = [...new Set([
      ...stands.filter((source) => !held[source].read), ...(claim && !predicted(claim) ? ["radar" as const] : []),
    ])];
    return !unread.length && object === "pull" && gone(url) ? ["record"] : unread;
  };
  return {
    gaps: Object.entries(page).flatMap(([text, ok]): UpstreamGap[] => (ok ? [] : [{ id: `${id}:${text}`, text }])),
    /** What Today's Forks tab reads of the fork: its own sources, whatever its lists say apart. */
    forksRead: Object.values(fork).every(Boolean),
    /** The open pull requests on the page are the ones the sweep read. */
    pulls: pullsStand,
    /** GitHub was put off, so there may be more than the lists hold. */
    off,
    /** The open list was read, whatever was not beside it. */
    openList: pulls.read,
    /** Its runs were read, whole or cut: the rows held are this sweep's. */
    runs: runs !== "not read",
    record,
    template: page.template,
    approvals: page.approvals,
    issues: issues.read,
    /** Its alert lists, each by its own read. */
    alerts,
    held,
    heldFrom,
    requests,
  };
}

export type ForkEvidence = ReturnType<typeof forkEvidence>;
