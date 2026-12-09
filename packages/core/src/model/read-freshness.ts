// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Facts } from "../facts.js";
import type { SweepReads } from "../sweep/index.js";

export function inFlightReadFresh(
  area: "runs" | "github",
  repo: string | undefined,
  facts: Pick<Facts, "runs" | "github">,
  reads?: SweepReads,
): boolean {
  if (!repo || facts[area].error !== undefined) return false;
  return !reads?.[area]?.some((read) =>
    read.failure !== undefined && (area === "runs"
      ? read.source === repo && read.object === "fork-runs"
      : read.object === repo),
  );
}

/** How a program repository's open list was read: whole, cut short, not read, or kept from an earlier read. */
export type ListRead =
  | { kind: "complete" }
  | { kind: "capped" }
  | { kind: "unread" }
  | { kind: "retained"; at: string };

export function programListRead(
  repo: string,
  list: "pulls" | "issues",
  facts: Pick<Facts, "github">,
  reads?: SweepReads,
): ListRead {
  const github = facts.github.data?.repos[repo];
  if (!github) return { kind: "unread" };
  const record = facts.github.data?.programReads?.[repo]?.[list === "pulls" ? "pullRequests" : "issues"] ??
    reads?.github?.find(({ source, object }) => source === "github" && object === repo);
  if (facts.github.error !== undefined || record?.failure !== undefined) {
    const at = record?.failure === undefined ? record?.observedAt ?? facts.github.at : record.retainedFrom;
    return at ? { kind: "retained", at } : { kind: "unread" };
  }
  const [unread, total, rows] = list === "pulls"
    ? [github.prsUnread, github.openPrs, github.prs.length]
    : [github.issuesUnread, github.openIssues, github.issues.length];
  if (unread) return { kind: "unread" };
  return total === undefined || total === rows ? { kind: "complete" } : { kind: "capped" };
}
