// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  PrFact,
  RepoFact,
  RunFact,
  SyncedPaths,
  TemplateFacts,
  TemplateSyncEvidence,
} from "../facts.js";
import { parseFilter } from "./filter.js";
import type { TemplateRow } from "./template.js";
import { nextScheduleSlot, toCrons } from "./schedule.js";

export type NextSyncState = "stage" | "nothing" | "rewrite" | "in-flight" | "unknown" | "stale";

export interface ForkNextSync {
  service: string;
  state: NextSyncState;
  opener: boolean;
  reason: string;
  approvalDismissed?: boolean;
}

export interface NextSyncProof {
  at?: string;
  proved: number;
  coverage: {
    state: "complete" | "partial" | "unknown";
    reason: string;
    forks: string[];
  };
  deadline?: string;
}

export interface NextSyncProjection {
  at?: string;
  hot: boolean;
  opens: number;
  opening: string[];
  reason: string;
  forks: ForkNextSync[];
  proof?: NextSyncProof;
}

export interface NextSyncInput {
  head?: { sha: string; at: string };
  headRead?: boolean;
  facts?: TemplateFacts;
  repos: Record<string, RepoFact>;
  repoReads?: Record<string, boolean>;
  runReads?: Record<string, boolean>;
  repoReadAt?: Record<string, string>;
  rows: readonly TemplateRow[];
  runs?: Record<string, { template: RunFact[] }>;
  fleet: readonly { id: string; repo: string }[];
  now: Date;
}

function under(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

function syncable(paths: readonly string[], synced: SyncedPaths | undefined): boolean {
  return paths.some(
    (path) =>
      path === ".github/sync-config.json" ||
      synced?.files.includes(path) ||
      synced?.dirs.some((dir) => under(path, dir)) ||
      under(path, ".github/fork-resources"),
  );
}

function desiredDependabot(
  template: string,
  owned: readonly string[],
  tracked: ReadonlySet<string>,
): string | undefined {
  const directories: string[] = [];
  for (const path of owned) {
    if (tracked.has(`${path}/pom.xml`)) {
      directories.push(`/${path}`);
      continue;
    }
    const prefix = `${path}/`;
    for (const file of [...tracked].filter((entry) => entry.startsWith(prefix)).sort()) {
      if (file.split("/").length !== prefix.split("/").length + 1 || !file.endsWith("/pom.xml"))
        continue;
      directories.push(`/${file.slice(0, -"/pom.xml".length)}`);
    }
  }
  if (directories.length === 0) return "";
  const lines = template.split("\n");
  for (let i = 0; i < lines.length - 1; i++) {
    const first = /^(\s*)-\s+"\/provider\/\*-azure"\s*$/.exec(lines[i] ?? "");
    const second = /^(\s*)-\s+"\/testing\/\*-test-azure"\s*$/.exec(lines[i + 1] ?? "");
    if (!first || !second) continue;
    return [
      ...lines.slice(0, i),
      ...directories.map((directory) => `${first[1]}- "${directory}"`),
      ...lines.slice(i + 2),
    ].join("\n");
  }
  return undefined;
}

export function dependabotChanged(
  template: string,
  filter: string,
  tracked: readonly string[],
  current: string | undefined,
): boolean | undefined {
  const { fork_owned: owned } = parseFilter(filter);
  if (!owned) return false;
  const safe = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
  if (owned.some((path) => !safe.test(path))) return false;
  const desired = desiredDependabot(template, owned, new Set(tracked));
  if (desired === undefined) return undefined;
  if (desired.length === 0) return current !== undefined;
  return desired !== current;
}

function stale(
  evidence: TemplateSyncEvidence,
  templateHead: string,
  repo: RepoFact,
  runs: readonly RunFact[] | undefined,
  repoReadAt: string | undefined,
): boolean {
  if (evidence.head !== templateHead || evidence.forkHead !== repo.head?.sha) return true;
  if ((evidence.marker ?? null) !== (repo.marker ?? null)) return true;
  const completed = runs
    ?.filter((run) => run.status === "completed")
    .map((run) => Date.parse(run.updatedAt))
    .filter(Number.isFinite)
    .sort((a, b) => b - a)[0];
  return completed !== undefined && completed > Date.parse(repoReadAt ?? evidence.observedAt);
}

function selectedTemplatePr(repo: RepoFact): { pr?: PrFact; unknown: boolean } {
  if (repo.prsUnread || (repo.openPrs !== undefined && repo.openPrs > repo.prs.length)) {
    return { unknown: true };
  }
  if (repo.prs.some((pr) => pr.labelsCut)) return { unknown: true };
  return {
    pr: repo.prs.find((pr) => pr.base === "main" && pr.labels.includes("template-sync")),
    unknown: false,
  };
}

function stageReason(evidence: TemplateSyncEvidence, synced: SyncedPaths | undefined) {
  const reasons: string[] = [];
  if (evidence.codeowners) reasons.push("CODEOWNERS plant");
  if (evidence.notice) reasons.push("NOTICE plant");
  if (evidence.dependabot) reasons.push("Dependabot re-render");
  if (evidence.dropped?.length) reasons.push("dropped file");
  if (syncable(evidence.paths ?? [], synced)) reasons.push("synced change");
  return reasons;
}

function prediction(
  service: string,
  row: TemplateRow,
  repo: RepoFact,
  input: NextSyncInput,
): ForkNextSync {
  if (row.syncing) return { service, state: "in-flight", opener: false, reason: "sync in flight" };
  if (input.headRead === false || input.repoReads?.[repo.repo] === false)
    return { service, state: "unknown", opener: false, reason: "not read" };
  const evidence = input.facts?.syncs?.[repo.repo];
  if (!evidence) return { service, state: "unknown", opener: false, reason: "not read" };
  if (
    !input.head ||
    stale(
      evidence,
      input.head.sha,
      repo,
      input.runs?.[repo.repo]?.template,
      input.repoReadAt?.[repo.repo],
    )
  )
    return { service, state: "stale", opener: false, reason: "stale" };
  const { pr, unknown: prsUnknown } = selectedTemplatePr(repo);
  if (prsUnknown) return { service, state: "unknown", opener: false, reason: "open PRs not read" };
  const complete =
    evidence.markerRead &&
    evidence.pathRead === "complete" &&
    evidence.paths !== undefined &&
    evidence.treeRead === "complete" &&
    evidence.codeowners !== undefined &&
    evidence.notice !== undefined &&
    evidence.dependabot !== undefined &&
    evidence.dropped !== undefined;
  if (!complete) return { service, state: "unknown", opener: false, reason: "not read" };
  const reasons = stageReason(evidence, input.facts?.synced);
  if (reasons.length === 0)
    return { service, state: "nothing", opener: false, reason: "nothing to stage" };
  if (!pr)
    return {
      service,
      state: "stage",
      opener: true,
      reason: reasons.join(", "),
    };
  const approvalDismissed =
    pr.reviewDecision === "APPROVED" &&
    evidence.approvalDismissalRead === true &&
    evidence.dismissesApproval === true;
  return {
    service,
    state: "rewrite",
    opener: false,
    reason: [
      "new head",
      ...(approvalDismissed ? ["approval dismissed"] : []),
      "Validation re-runs",
      ...reasons,
    ].join("; "),
    ...(approvalDismissed ? { approvalDismissed: true } : {}),
  };
}

export function predictNextSync(input: NextSyncInput): NextSyncProjection {
  const schedules = input.fleet.map(({ id, repo }) => ({
    service: id,
    crons: input.repoReads?.[repo] === false ? undefined : input.repos[repo]?.syncCrons,
  }));
  const schedule = nextScheduleSlot(schedules, input.now);
  const forks = input.fleet.flatMap(({ id, repo }) => {
    const row = input.rows.find((candidate) => candidate.service === id);
    const repoFact = input.repos[repo];
    if (!row) return [];
    return repoFact
      ? [prediction(id, row, repoFact, input)]
      : [{ service: id, state: "unknown" as const, opener: false, reason: "not read" }];
  });
  const inSlot = new Set(schedule.services);
  const openers = forks.filter((fork) => inSlot.has(fork.service) && fork.opener);
  const rewrite = forks.filter((fork) => fork.state === "rewrite");
  const openPrs = input.fleet.filter(({ repo }) => {
    if (input.repoReads?.[repo] === false) return false;
    const fact = input.repos[repo];
    if (!fact) return false;
    const selected = selectedTemplatePr(fact);
    return !selected.unknown && selected.pr;
  });
  const stale = forks.some((fork) => fork.state === "stale");
  const unread = forks.some((fork) => fork.state === "unknown");
  const inFlight = forks.some((fork) => fork.state === "in-flight");
  const scheduleUnknown = schedules.flatMap(({ service, crons }) => {
    if (crons === undefined) return [service];
    return crons.length > 0 && toCrons(crons).length !== crons.length ? [service] : [];
  });
  const proof = schedule.at
    ? (() => {
        const runsNotRead = new Set(
          input.fleet.flatMap(({ id, repo }) =>
            input.runReads?.[repo] === false ? [id] : [],
          ),
        );
        const unsettled = forks.filter(
          (fork) =>
            inSlot.has(fork.service) &&
            (fork.state === "unknown" || fork.state === "stale" || fork.state === "in-flight"),
        );
        const missing = schedules
          .filter(
            ({ service }) =>
              inSlot.has(service) && !forks.some((fork) => fork.service === service),
          )
          .map(({ service }) => service);
        const coverageForks = [
          ...new Set([...scheduleUnknown, ...unsettled.map(({ service }) => service), ...missing]),
        ];
        const coverageReason =
          coverageForks.length === 0
            ? "all opener evidence read"
            : [
                ...(scheduleUnknown.length ? ["schedule not all read"] : []),
                ...unsettled.map(
                  ({ service, state, reason }) =>
                    `${service}: ${
                      state === "in-flight" && runsNotRead.has(service) ? "run not read" : reason
                    }`,
                ),
                ...missing.map((service) => `${service}: not read`),
              ].join("; ");
        const proved = scheduleUnknown.length ? 0 : openers.length;
        const coverage =
          coverageForks.length === 0
            ? ("complete" as const)
            : proved > 0
              ? ("partial" as const)
              : ("unknown" as const);
        const deadline =
          rewrite.some(({ service }) => inSlot.has(service))
            ? "An open template PR will get a new head and Validation will re-run"
            : openPrs.length
              ? "An open template PR keeps the clock hot"
              : proved > 0
                ? `The sync opens ${proved} template ${proved === 1 ? "PR" : "PRs"}`
                : undefined;
        return {
          at: schedule.at,
          proved,
          coverage: { state: coverage, reason: coverageReason, forks: coverageForks },
          ...(deadline ? { deadline } : {}),
        };
      })()
    : undefined;
  const hot =
    openers.length > 0 ||
    rewrite.length > 0 ||
    openPrs.length > 0 ||
    stale ||
    unread;
  const reason = stale
    ? "Prediction stale; not counted"
    : schedule.reason === "not-read"
      ? "Sync schedule not read"
      : schedule.reason === "manual-only"
        ? "Sync Template is manual-only"
        : unread
          ? "Some forks were not read; they are not counted"
          : rewrite.length
            ? "An open template PR will get a new head and Validation will re-run"
              : openPrs.length
                ? "An open template PR keeps the clock hot"
                : openers.length
                  ? `${openers.length} proved ${openers.length === 1 ? "opener" : "openers"}`
                  : inFlight
                    ? "Sync Template is in flight"
                    : "Next sync stages nothing";
  return {
    ...(schedule.at ? { at: schedule.at } : {}),
    hot,
    opens: openers.length,
    opening: openers.map(({ service }) => service),
    reason,
    forks,
    ...(proof ? { proof } : {}),
  };
}
