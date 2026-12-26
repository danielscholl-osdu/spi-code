// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { SecurityCount, SecurityLaneId, SecurityList, SecurityUnread } from "@spi-code/contracts";
import { closedFix, groupOf, NO_FILE } from "../brief/service-security.js";
import type { CoreContext } from "../context.js";
import type {
  CodeAlertFact,
  DependencyAlertFact,
  Facts,
  PastPrFact,
  RepoAlerts,
  Severity,
} from "../facts.js";
import type { Model } from "../model/index.js";
import { alertLists, openAlerts, readNow } from "../model/read-freshness.js";
import { type DependencyPr, forkPaths, ownerOf, type Paths } from "../model/repos.js";
import type { SweepReads } from "../sweep/index.js";

export const LANES: readonly SecurityLaneId[] = Object.freeze(["spi", "upstream", "tests"]);
const LISTS: readonly SecurityList[] = Object.freeze(["dependabot", "code"]);

/** Whose move a path is, or a repository setting when the alert has no file. */
export type SecurityOwner = "spi" | "upstream" | "setting";

/** One open alert, classified once by its own path. */
export interface SecurityAlert {
  repository: string;
  list: SecurityList;
  lane: SecurityLaneId;
  /** The rule or package it belongs to in its lane. */
  key: string;
  /** Tooling or a repository setting, in the tests lane. */
  tooling: boolean;
  owner: SecurityOwner;
  severity?: Severity;
  high: boolean;
  /** The file or manifest; absent for a repository setting. */
  path?: string;
  number: number;
  url: string;
  createdAt: string;
  dependabot?: DependencyAlertFact;
  code?: CodeAlertFact;
  /** A Dependabot PR for this package and manifest, closed unmerged. */
  closedPr?: PastPrFact;
}

export interface SecurityRepository {
  /** Short name: the fork's id, or the program repository's name. */
  name: string;
  repo: string;
  program: boolean;
  url: string;
  /** Whether each list was read whole this sweep. */
  read: Readonly<Record<SecurityList, boolean>>;
  /** Whether each list's alerts are this sweep's, though more may be open. */
  part: Readonly<Record<SecurityList, boolean>>;
  /** Open Dependabot PRs. */
  openPrs: readonly DependencyPr[];
}

/** What every section is given: the alerts classified once and what was read. */
export interface SecurityInput {
  now: Date;
  alerts: readonly SecurityAlert[];
  repositories: readonly SecurityRepository[];
  unread: readonly SecurityUnread[];
  /** Whether any list was read this sweep: whole, or in part with alerts to show. */
  current: boolean;
  totals: Readonly<Record<SecurityLaneId, { total: SecurityCount; high: SecurityCount }>>;
}

export interface SecuritySource {
  model: Model;
  facts: Facts;
  reads: SweepReads;
  context: CoreContext;
  now: Date;
}

export const count = (n: number, atLeast: boolean): SecurityCount => ({ n, atLeast });

/** Whether a list of this kind was not read in some repository, so a count drawing on it is at least. */
export const unreadList = (input: Pick<SecurityInput, "repositories">, list: SecurityList) =>
  input.repositories.some((repository) => !repository.read[list]);

const heavy = (severity: Severity | undefined) => severity === "critical" || severity === "high";

const ownerAt = (path: string | undefined, paths: Paths): SecurityOwner =>
  !path ? "setting" : ownerOf(path, paths) === "upstream" ? "upstream" : "spi";

function codePath(alert: CodeAlertFact): string | undefined {
  return alert.path && alert.path.toLowerCase() !== NO_FILE ? alert.path : undefined;
}

function alertsOf(
  name: string,
  lists: RepoAlerts | undefined,
  paths: Paths,
  past: readonly PastPrFact[],
): SecurityAlert[] {
  const out: SecurityAlert[] = [];
  for (const a of lists?.dependabot ?? []) {
    const { group, tooling } = groupOf(a.manifest, paths, a.scope);
    const pr = closedFix(a, past);
    out.push({
      repository: name,
      list: "dependabot",
      lane: group,
      key: `${group}:dep:${a.package.toLowerCase()}`,
      tooling: !!tooling,
      owner: ownerAt(a.manifest, paths),
      severity: a.severity,
      high: heavy(a.severity),
      path: a.manifest,
      number: a.number,
      url: a.url,
      createdAt: a.createdAt,
      dependabot: a,
      ...(pr ? { closedPr: pr } : {}),
    });
  }
  for (const a of lists?.code ?? []) {
    const path = codePath(a);
    const { group, tooling } = groupOf(path, paths);
    out.push({
      repository: name,
      list: "code",
      lane: group,
      key: `${group}:code:${a.tool}:${a.rule}`,
      tooling: !!tooling,
      owner: ownerAt(path, paths),
      ...(a.severity ? { severity: a.severity } : {}),
      high: heavy(a.severity),
      ...(path ? { path } : {}),
      number: a.number,
      url: a.url,
      createdAt: a.createdAt,
      code: a,
    });
  }
  return out;
}

/** Every repository on the page with its alerts classified, and the lists not read whole this sweep. */
export function classify(source: SecuritySource): Omit<SecurityInput, "totals"> {
  const { model, facts, reads, context, now } = source;
  const rows = model.repositories.rows;
  const ordered = [...rows.filter((row) => row.group === "fork"), ...rows.filter((row) => row.group === "program")];
  const alerts: SecurityAlert[] = [];
  const repositories: SecurityRepository[] = [];
  const unread: SecurityUnread[] = [];
  let current = false;
  for (const row of ordered) {
    const fork = context.fleet.forks.find((f) => f.repo === row.repo);
    const paths: Paths = fork
      ? forkPaths(fork, facts.radar.data?.filters, facts.template.data?.synced)
      : { owned: [], program: true };
    const lists = alertLists(row.repo, facts, now, reads);
    const part = (list: SecurityList) => lists[list].read === "capped";
    alerts.push(...alertsOf(row.name, openAlerts(lists), paths, facts.github.data?.repos[row.repo]?.pastPrs ?? []));
    repositories.push({
      name: row.name,
      repo: row.repo,
      program: row.group === "program",
      url: row.url,
      read: { dependabot: lists.dependabot.read === "complete", code: lists.code.read === "complete" },
      part: { dependabot: part("dependabot"), code: part("code") },
      openPrs: row.dependabot,
    });
    current ||= LISTS.some((list) => lists[list].read === "complete" || (part(list) && !!lists[list].rows?.length));
    // A list read in part is named apart from one not read, so each entry says one thing of the lists it names.
    for (const missed of [LISTS.filter(part), LISTS.filter((list) => !readNow(lists[list].read))]) {
      const [first, second] = missed;
      if (!first) continue;
      const { at } = lists[first];
      const record = second
        ? reads.security?.find(({ source, object }) => source === row.repo && object === "security")
        : lists[first].record;
      unread.push({
        repository: row.name,
        ...(second ? {} : { list: first }),
        retained: missed.some((list) => !part(list) && !!lists[list].rows?.length),
        ...(at && (!second || lists[second].at === at) ? { at } : {}),
        ...(record ? { record } : {}),
      });
    }
  }
  return { now, alerts, repositories, unread, current };
}
