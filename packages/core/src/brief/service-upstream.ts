// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceUpstreamSecurity } from "@spi-code/contracts";
import type { Facts, MrFact } from "../facts.js";
import type { Model } from "../model/index.js";
import type { LineModel } from "../model/lines.js";
import { forkPaths } from "../model/repos.js";
import { syncSplit } from "../model/upstream.js";
import type { SweepReads } from "../sweep/index.js";
import { readOf } from "./read-of.js";
import { alertRows } from "./service-security.js";

export { alertRows, closedFix } from "./service-security.js";

export const IDLE_MS = 30 * 24 * 60 * 60 * 1000;
export const MR_LIST = "merge_requests?state=opened&target_branch=master";
const PORT_READS =
  /^(merge_requests\?state=opened&target_branch=master|merged MRs|port PRs|pulls\/\d+\/commits|merge_requests\/\d+\/(diffs|changes)\b.*|\.github\/upstream-filter\.yml)$/;

/** Open upstream MRs: non-drafts that moved within 30 days, newest first; the rest counted once. */
export function openUpstream(mrs: readonly MrFact[], now: Date) {
  const drafts = mrs.filter((mr) => mr.draft).length;
  const fresh = (mr: MrFact) => now.getTime() - Date.parse(mr.updatedAt) <= IDLE_MS;
  const shown = mrs
    .filter((mr) => !mr.draft && fresh(mr))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.iid - a.iid)
    .map((mr) => ({
      iid: mr.iid,
      title: mr.title,
      url: mr.url,
      ...(mr.author ? { author: mr.author } : {}),
      updatedAt: mr.updatedAt,
    }));
  return { total: mrs.length, shown, drafts, idle: mrs.length - drafts - shown.length };
}

/** What the next sync brings; null when an open sync PR's holdings are unknown, so the split is unread. */
function nextSyncOf(line: LineModel, model: Model) {
  const fork = model.upstream.forks.find((entry) => entry.service === line.fork.id);
  const behind = line.upstream?.lag;
  if (!fork || behind === undefined) return undefined;
  if (fork.syncPr && fork.syncPr.holds === undefined) return null;
  const split = syncSplit(fork);
  const commits = line.upstream?.commits ?? [];
  return {
    behind,
    ...(line.upstream?.head ? { head: line.upstream.head.sha } : {}),
    ...(split.held > 0 && fork.syncPr
      ? { held: { count: split.held, pr: { number: fork.syncPr.number, url: fork.syncPr.url } } }
      : {}),
    next: commits.slice(split.held).map(({ sha, title, url }) => ({ sha, title, url })),
  };
}

export function serviceUpstream(input: {
  model: Model;
  facts: Facts;
  reads: SweepReads;
  now: Date;
}): Map<string, ServiceUpstreamSecurity> {
  const { model, facts, reads, now } = input;
  return new Map(
    model.lines.map((line) => {
      const { id, repo, upstream } = line.fork;
      const radar = facts.radar.data?.services[id];
      const ports = model.radar.services[id]?.ports;
      const portRead = readOf(
        facts.radar,
        reads.radar,
        (r) => (r.source === upstream || r.source === repo) && PORT_READS.test(r.object),
        !!ports,
      );
      const listRead = readOf(facts.radar, reads.radar, (r) => r.source === upstream && r.object === MR_LIST, !!radar);
      const queue = nextSyncOf(line, model);
      const syncRead = readOf(facts.upstream, reads.upstream, (r) => r.source === upstream, queue !== undefined);
      const alerts = facts.security.data?.[repo];
      const securityRead = (list: unknown) =>
        readOf(facts.security, reads.security, (r) => r.source === repo && r.object === "security", list !== undefined);
      const dependabot = securityRead(alerts?.dependabot);
      const code = securityRead(alerts?.code);
      const paths = forkPaths(line.fork, facts.radar.data?.filters, facts.template.data?.synced);
      const past = facts.github.data?.repos[repo]?.pastPrs ?? [];
      const rows = alerts ? alertRows(alerts, paths, past) : [];
      const mrs = ports?.owed
        .map(({ iid, title, url, mergedAt, trees }) => ({ iid, title, url, mergedAt, trees }))
        .sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
      return [
        id,
        {
          upstream: {
            count: portRead.read && mrs ? mrs.length : null,
            toPort: { ...portRead, ...(mrs ? { mrs } : {}) },
            nextSync: queue ? { ...syncRead, queue } : { ...syncRead, read: false },
            open: { ...listRead, ...(radar ? { list: openUpstream(radar.mrs, now) } : {}) },
          },
          security: {
            count:
              dependabot.read && code.read
                ? rows.filter((row) => row.group !== "tests").reduce((n, row) => n + row.alerts.length, 0)
                : null,
            dependabot,
            code,
            rows,
          },
        },
      ] as const;
    }),
  );
}
