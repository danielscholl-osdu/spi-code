// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readTemplate } from "../src/collect/template.js";
import { fleetOf, TEMPLATE_REPO } from "../src/config.js";
import { createContext } from "../src/context.js";
import type { ReadRecord } from "../src/evidence/index.js";
import type { Exec } from "../src/exec/index.js";
import type { Facts, PrFact, RepoFact } from "../src/facts.js";
import { Gh } from "../src/forge.js";
import { buildModel } from "../src/model/index.js";
import type { Rollout } from "../src/rollout.js";
import { settled } from "./flow-states.js";
import { fixtureFacts, withProgramReads } from "./harness.js";

export const LIVE_NOW = new Date("2026-12-10T17:05:00.000Z");
export const FLEET = [
  "partition",
  "entitlements",
  "legal",
  "schema",
  "file",
  "storage",
  "indexer",
  "search",
  "workflow",
  "indexer-queue",
  "unit",
  "crs-catalog",
  "crs-conversion",
  "dataset",
  "secret",
  "register",
  "notification",
];
export const CURRENT = new Set(["dataset", "register", "notification"]);
export const PR = new Map([
  ["partition", 267],
  ["entitlements", 184],
  ["legal", 110],
  ["schema", 125],
  ["file", 136],
  ["storage", 110],
  ["indexer", 116],
  ["search", 125],
  ["workflow", 99],
  ["indexer-queue", 114],
  ["unit", 98],
  ["crs-catalog", 88],
  ["crs-conversion", 78],
  ["dataset", 52],
  ["secret", 35],
  ["register", 61],
  ["notification", 27],
]);

export const liveServices = FLEET.map((id) => ({
  id,
  repo: `Azure/osdu-spi-${id}`,
  upstream: `osdu/platform/system/${id}`,
}));
export const liveContext = createContext({
  fleet: fleetOf(liveServices),
  clock: { now: () => LIVE_NOW },
});

export function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Live template fixture is incomplete");
  return value;
}

export function forkMainSha(service: string): string {
  return required(PR.get(service)).toString(16).padStart(40, "a");
}

export function forkMergeSha(service: string): string {
  return (required(PR.get(service)) * 7919).toString(16).padStart(40, "b");
}

export function livePr(base: PrFact, repo: string, service: string, target: string): PrFact {
  const number = required(PR.get(service));
  return {
    ...structuredClone(base),
    repo,
    number,
    title: "chore: sync template",
    url: `https://github.com/${repo}/pull/${number}`,
    head: "template-sync/live",
    headMarker: target,
    reviewDecision: "REVIEW_REQUIRED",
    mergeState: "CLEAN",
    labels: ["template-sync"],
    checks: [
      {
        id: number,
        name: "Validation",
        workflow: "Validation",
        runId: 10_000 + number,
        status: "COMPLETED",
        conclusion: "SUCCESS",
        url: `https://github.com/${repo}/actions/runs/${10_000 + number}`,
      },
    ],
    draft: false,
    headSha: `pr-${service}`.padEnd(40, "0"),
  };
}

export function capturedLiveFacts(): Facts {
  const facts = settled(fixtureFacts());
  const github = required(facts.github.data);
  const template = required(facts.template.data);
  const templateRepo = required(github.repos[TEMPLATE_REPO]);
  const baseRepo = required(
    github.repos["Azure/osdu-spi-legal"] ??
      Object.values(github.repos).find((repo) => repo.repo.startsWith("Azure/osdu-spi-")),
  );
  const basePr = required(baseRepo.prs.find((pr) => pr.head.startsWith("template-sync/")));
  const runsData = required(facts.runs.data);
  const oldHead = required(templateRepo.head);
  const head = {
    sha: "8".repeat(40),
    at: "2026-12-10T16:20:00.000Z",
  };
  const baseMarker = required(baseRepo.marker);
  const docs = {
    sha: head.sha,
    parent: oldHead.sha,
    title: "docs(adr): improve ADR readability",
    pr: 314,
    url: `https://github.com/${TEMPLATE_REPO}/pull/314`,
    at: head.at,
  };

  templateRepo.head = head;
  templateRepo.release = {
    tag: "v2.0.0",
    at: "2026-12-08T18:00:00.000Z",
    url: `https://github.com/${TEMPLATE_REPO}/releases/tag/v2.0.0`,
  };
  template.latestTag = "v2.0.0";
  template.mainAhead = 8;
  template.files = {
    ...template.files,
    [head.sha]: ["docs/adr.md"],
  };
  for (const compare of Object.values(template.compares)) {
    compare.head = head.sha;
    compare.aheadBy += 1;
    compare.shas = [head.sha, ...compare.shas];
    compare.changes = [
      docs,
      ...compare.changes.map((change) =>
        change.sha === oldHead.sha ? { ...change, at: "2026-12-09T18:00:00.000Z" } : change,
      ),
    ];
  }
  template.compares[head.sha] = {
    marker: head.sha,
    head: head.sha,
    label: "v2.0.0 +8",
    aheadBy: 0,
    shas: [],
    changes: [],
  };
  template.targets = { ...template.targets, [oldHead.sha]: "v2.0.0 +7" };

  template.syncs = {};
  for (const service of FLEET) {
    const repoName = `Azure/osdu-spi-${service}`;
    const repo: RepoFact = structuredClone(baseRepo);
    const marker = CURRENT.has(service) ? oldHead.sha : baseMarker;
    repo.repo = repoName;
    repo.url = `https://github.com/${repoName}`;
    repo.marker = marker;
    repo.syncCrons = ["0 8 * * *"];
    repo.head = {
      sha: forkMainSha(service),
      at: "2026-12-10T12:00:00.000Z",
    };
    repo.prs = CURRENT.has(service) ? [] : [livePr(basePr, repoName, service, oldHead.sha)];
    repo.openPrs = repo.prs.length;
    delete repo.prsUnread;
    github.repos[repoName] = repo;
    runsData[repoName] = {
      ...structuredClone(required(runsData[baseRepo.repo])),
    };
    if (CURRENT.has(service)) {
      repo.pastPrs = [
        {
          number: required(PR.get(service)),
          title: "chore: sync template",
          url: `https://github.com/${repoName}/pull/${required(PR.get(service))}`,
          head: "template-sync/live",
          base: "main",
          createdAt: "2026-12-09T18:30:00.000Z",
          mergedAt: "2026-12-09T19:00:00.000Z",
          mergeSha: forkMergeSha(service),
          author: "osdu-spi-automation",
        },
        ...(repo.pastPrs ?? []),
      ];
      const main = required(runsData[repoName]?.main[0]);
      main.sha = forkMergeSha(service);
      main.status = "completed";
      main.conclusion = "success";
      main.createdAt = "2026-12-09T19:01:00.000Z";
      main.updatedAt = "2026-12-09T19:10:00.000Z";
    }
    template.syncs[repoName] = {
      head: head.sha,
      forkHead: required(repo.head).sha,
      markerRead: true,
      marker,
      observedAt: LIVE_NOW.toISOString(),
      paths: [],
      pathRead: "complete",
      treeRead: "complete",
      codeowners: false,
      notice: false,
      dependabot: false,
      dropped: [],
    };
  }
  const secretMarker = "secret-from-plus-six".padEnd(40, "0");
  const secretCompare = structuredClone(required(template.compares[baseMarker]));
  const targetChange = required(secretCompare.changes.find(({ sha }) => sha === oldHead.sha));
  targetChange.parent = secretMarker;
  secretCompare.marker = secretMarker;
  secretCompare.label = "v2.0.0 +6";
  secretCompare.aheadBy = 2;
  secretCompare.shas = [head.sha, oldHead.sha];
  secretCompare.changes = [required(secretCompare.changes[0]), targetChange];
  template.compares[secretMarker] = secretCompare;
  const secretRepo = required(github.repos["Azure/osdu-spi-secret"]);
  secretRepo.marker = secretMarker;
  const secretSync = required(template.syncs[secretRepo.repo]);
  secretSync.marker = secretMarker;

  const release: PrFact = {
    ...structuredClone(basePr),
    repo: TEMPLATE_REPO,
    number: 309,
    title: "chore: release 2.1.0",
    url: `https://github.com/${TEMPLATE_REPO}/pull/309`,
    head: "release-please--branches--main",
    headSha: "release-309".padEnd(40, "0"),
    reviewDecision: "REVIEW_REQUIRED",
    mergeState: "CLEAN",
    labels: ["autorelease: pending"],
    checks: [
      {
        id: 309,
        name: "Validation",
        workflow: "Validation",
        runId: 10_309,
        status: "COMPLETED",
        conclusion: "SUCCESS",
        url: `https://github.com/${TEMPLATE_REPO}/actions/runs/10309`,
      },
    ],
    draft: false,
  };
  templateRepo.prs = [release];
  templateRepo.openPrs = 1;
  return withProgramReads(facts, LIVE_NOW.toISOString());
}

export function liveModel(facts = capturedLiveFacts()) {
  return buildModel(facts, LIVE_NOW, {}, liveContext);
}

export function templateBase(facts: Facts) {
  const current = required(facts.github.data?.repos[TEMPLATE_REPO]?.head);
  return Object.values(required(facts.template.data).compares)
    .flatMap(({ changes }) => changes)
    .find(({ sha }) => sha !== current.sha);
}

export function githubEvidence(facts: Facts) {
  return Object.keys(required(facts.github.data).repos).map((repo) => ({
    source: "github",
    object: repo,
    observedAt: LIVE_NOW.toISOString(),
    completeness: { kind: "complete" as const },
  }));
}

/** The record a sweep writes for each fork's run lists, unless `own` already holds that fork's. */
export function runsEvidence(own: readonly ReadRecord[] = [], at = LIVE_NOW): ReadRecord[] {
  const held = new Set(own.map(({ source, object }) => `${source}:${object}`));
  return [
    ...liveServices
      .filter(({ repo }) => !held.has(`${repo}:fork-runs`))
      .map(({ repo }) => ({
        source: repo,
        object: "fork-runs",
        observedAt: at.toISOString(),
        completeness: { kind: "complete" as const },
      })),
    ...own,
  ];
}

export function templateEvidence(facts: Facts) {
  const head = required(facts.github.data?.repos[TEMPLATE_REPO]?.head).sha;
  return [
    {
      source: "template",
      object: "template",
      observedAt: LIVE_NOW.toISOString(),
      completeness: { kind: "complete" as const },
    },
    ...Object.values(required(facts.template.data).compares).map((compare) => ({
      source: TEMPLATE_REPO,
      object: `repos/${TEMPLATE_REPO}/compare/${compare.marker}...${head}`,
      observedAt: LIVE_NOW.toISOString(),
      completeness: { kind: "complete" as const },
    })),
    {
      source: TEMPLATE_REPO,
      object: `repos/${TEMPLATE_REPO}/contents/.github/sync-config.json?ref=${head}`,
      observedAt: LIVE_NOW.toISOString(),
      completeness: { kind: "complete" as const },
    },
    ...Object.entries(required(facts.template.data).files ?? {}).flatMap(([sha, _files]) => {
      const parent = Object.values(required(facts.template.data).compares)
        .flatMap(({ changes }) => changes)
        .find((change) => change.sha === sha)?.parent;
      return parent
        ? [
            {
              source: TEMPLATE_REPO,
              object: `files:repos/${TEMPLATE_REPO}/compare/${parent}...${sha}`,
              observedAt: LIVE_NOW.toISOString(),
              completeness: { kind: "complete" as const },
            },
          ]
        : [];
    }),
  ];
}

export function mergeReleasePr(facts: Facts) {
  const template = required(facts.template.data);
  const repo = required(facts.github.data?.repos[TEMPLATE_REPO]);
  const previous = required(repo.head);
  const release = {
    sha: "9".repeat(40),
    parent: previous.sha,
    title: "chore: release 2.1.0",
    pr: 309,
    url: `https://github.com/${TEMPLATE_REPO}/pull/309`,
    at: "2026-12-10T17:00:00.000Z",
  };
  repo.head = { sha: release.sha, at: release.at };
  repo.release = {
    tag: "v2.1.0",
    at: release.at,
    url: `https://github.com/${TEMPLATE_REPO}/releases/tag/v2.1.0`,
  };
  repo.prs = repo.prs.filter((pr) => pr.number !== 309);
  repo.openPrs = repo.prs.length;
  template.latestTag = "v2.1.0";
  template.mainAhead = 0;
  template.files = {
    ...template.files,
    [release.sha]: ["CHANGELOG.md"],
  };
  for (const compare of Object.values(template.compares)) {
    compare.head = release.sha;
    compare.aheadBy += 1;
    compare.shas = [release.sha, ...compare.shas];
    compare.changes = [release, ...compare.changes];
  }
  for (const evidence of Object.values(template.syncs ?? {})) {
    evidence.head = release.sha;
    evidence.observedAt = LIVE_NOW.toISOString();
  }
}

// A forward fix lands on osdu-spi main: it changes a synced build path, so it reaches every fork.
export function landFix(facts: Facts, at: string, sha = "e".repeat(40)) {
  const template = required(facts.template.data);
  const repo = required(facts.github.data?.repos[TEMPLATE_REPO]);
  const previous = required(repo.head);
  const fix = {
    sha,
    parent: previous.sha,
    title: "fix(acceptance): restore the suite path",
    pr: 320,
    url: `https://github.com/${TEMPLATE_REPO}/pull/320`,
    at,
  };
  repo.head = { sha, at };
  template.mainAhead = (template.mainAhead ?? 0) + 1;
  template.files = { ...template.files, [sha]: ["build/acceptance.Dockerfile"] };
  for (const compare of Object.values(template.compares)) {
    compare.head = sha;
    compare.aheadBy += 1;
    compare.shas = [sha, ...compare.shas];
    compare.changes = [fix, ...compare.changes];
  }
  for (const evidence of Object.values(template.syncs ?? {})) evidence.head = sha;
  return fix;
}

export type ProofRoute = (path: string) => unknown;
export type TemplateRead = Awaited<ReturnType<typeof readTemplate>>;

export interface CollectedOptions {
  // When the sweep and the model read; the collector's clock and the model's `now` both follow it.
  at?: Date;
  runs?: ReadRecord[];
  details?: ReadRecord[];
  // The GitHub repository reads, in place of one whole read of every repository.
  github?: ReadRecord[];
  pressed?: Record<string, string>;
  rollout?: Rollout;
  // The files every fork's template PR changes, in place of the one workflow file.
  prFiles?: string[];
  // Changes the facts before the collector reads them.
  setup?: (facts: Facts) => void;
}

export async function collectedLiveModel(
  input: Facts,
  proofRoute?: ProofRoute,
  previous?: TemplateRead,
  options: CollectedOptions = {},
) {
  const at = options.at ?? LIVE_NOW;
  const context = createContext({
    fleet: fleetOf(liveServices),
    clock: { now: () => at },
    ...(options.rollout ? { rollout: options.rollout } : {}),
  });
  const facts = structuredClone(input);
  options.setup?.(facts);
  const github = required(facts.github.data);
  const exec = liveCollectorExec(facts, proofRoute, options.prFiles);
  const result = await readTemplate(context, new Gh(exec), github.repos, previous?.state, previous);
  const { state: _state, reads, ...data } = result;
  facts.template = { ...facts.template, data };
  delete facts.template.error;
  const evidence = {
    github: options.github ?? githubEvidence(facts),
    template: reads,
    runs: runsEvidence(options.runs, at),
    ...(options.details ? { details: options.details } : {}),
  };
  return {
    facts,
    reads: evidence,
    model: buildModel(
      facts,
      at,
      { reads: evidence, ...(options.pressed ? { pressed: options.pressed } : {}) },
      context,
    ),
    templateRead: result,
  };
}

export function liveCollectorExec(
  facts: Facts,
  proofRoute?: ProofRoute,
  prFiles: readonly string[] = [".github/template-workflows/sync.yml"],
): Exec {
  const source = required(facts.template.data);
  const github = required(facts.github.data);
  const head = required(github.repos[TEMPLATE_REPO]?.head).sha;
  const latest = required(github.repos[TEMPLATE_REPO]?.release).tag;
  const tags = latest === "v2.1.0" ? ["v2.1.0", "v2.0.0"] : ["v2.0.0"];
  const changes = new Map(
    Object.values(source.compares)
      .flatMap(({ changes }) => changes)
      .map((change) => [change.sha, change]),
  );
  const labels = new Map<string, string>([
    ...Object.entries(source.targets ?? {}),
    ...Object.values(source.compares).map((compare) => [compare.marker, compare.label] as const),
    [head, source.mainAhead === 0 ? latest : `${latest} +${source.mainAhead ?? 0}`],
  ]);
  const raw = (sha: string) => {
    const found = changes.get(sha);
    return {
      sha,
      parents: found?.parent ? [found.parent] : [`${sha}-parent`],
      message: found?.pr
        ? `Merge pull request #${found.pr} from Azure/sync\n\n${found.title}`
        : (found?.title ?? sha),
      date:
        found?.at ??
        (sha === head
          ? required(github.repos[TEMPLATE_REPO]?.head).at
          : "2026-12-09T00:00:00.000Z"),
      url: found?.url ?? `https://github.com/${TEMPLATE_REPO}/commit/${sha}`,
    };
  };
  const between = (base: string) => {
    const direct = source.compares[base];
    if (direct?.head === head) return direct.changes;
    const out = [];
    let cursor = head;
    while (cursor !== base) {
      const change = changes.get(cursor);
      if (!change?.parent) return [];
      out.push(change);
      cursor = change.parent;
    }
    return out;
  };
  const position = (tag: string, sha: string) => {
    const label = labels.get(sha);
    const match = label?.match(/^(v\d+\.\d+\.\d+)(?: \+(\d+))?$/);
    if (!match || match[1] !== tag) {
      return { status: "behind", ahead_by: 0, behind_by: 1 };
    }
    const aheadBy = Number(match[2] ?? 0);
    return {
      status: aheadBy === 0 ? "identical" : "ahead",
      ahead_by: aheadBy,
      behind_by: 0,
    };
  };
  const route = (path: string) => {
    const proof = proofRoute?.(path);
    if (proof !== undefined) return proof;
    if (path === "user") return { login: "template-reviewer" };
    if (path.includes("/tags?")) return tags;
    if (path.includes(".github/sync-config.json")) return source.synced ?? { dirs: [], files: [] };
    const forkPath = /^repos\/(Azure\/osdu-spi-[^/]+)\//.exec(path)?.[1];
    const forkRepo = forkPath ? github.repos[forkPath] : undefined;
    if (path.includes("/rules/branches/")) {
      return [
        {
          type: "pull_request",
          parameters: {
            require_code_owner_review: true,
            dismiss_stale_reviews_on_push: true,
            require_last_push_approval: true,
          },
        },
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: true,
            required_status_checks: [
              { context: "Validation Summary", integration_id: 101 },
              { context: "CodeQL", integration_id: 202 },
            ],
          },
        },
      ];
    }
    if (path.includes("/pulls/") && path.includes("/reviews?")) return [];
    if (path.includes("/pulls/")) {
      const number = Number(/\/pulls\/(\d+)$/.exec(path)?.[1]);
      const pr = forkRepo?.prs.find((candidate) => candidate.number === number);
      if (!pr || !forkRepo) throw new Error(`unknown proof PR ${path}`);
      return {
        head: { sha: pr.headSha },
        base: { sha: required(forkRepo.head).sha },
        auto_merge: null,
      };
    }
    if (path.includes("/check-runs?")) {
      return {
        total_count: 2,
        check_runs: [
          {
            name: "Validation Summary",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            app: { id: 101 },
          },
          {
            name: "CodeQL",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            app: { id: 202 },
          },
        ],
      };
    }
    if (path.includes("/status?")) return { total_count: 0, statuses: [] };
    if (path.includes("/contents/.github/CODEOWNERS")) {
      return { text: "* @template-reviewer\n" };
    }
    if (path.includes("/git/trees/") && forkRepo) {
      const sha = path.split("/git/trees/")[1]?.split("?")[0];
      const pr = forkRepo.prs.find((candidate) => candidate.head.startsWith("template-sync/"));
      if (sha === forkRepo.head?.sha) {
        return {
          truncated: false,
          paths: [".github/CODEOWNERS", "NOTICE-OSDU-SPI"],
          tree: prFiles.map((path) => ({ path, type: "blob", sha: "sync-before" })),
        };
      }
      const isHead = pr?.headSha === sha;
      return {
        truncated: false,
        tree: prFiles.map((path) => ({
          path,
          type: "blob",
          sha: isHead ? "sync-after" : "sync-before",
        })),
      };
    }
    if (path.includes("/git/trees/")) {
      return {
        truncated: false,
        paths: [".github/CODEOWNERS", "NOTICE-OSDU-SPI"],
      };
    }
    if (path.includes("/compare/") && forkRepo) {
      const [base = ""] = (path.split("/compare/")[1] ?? "").split("...");
      return {
        merge_base_commit: { sha: base },
        files: prFiles.map((filename) => ({ filename, status: "modified" })),
      };
    }
    if (!path.includes("/compare/")) throw new Error(`unexpected template collector path ${path}`);
    const key = required(path.split("/compare/")[1]?.split("?")[0]);
    const [base, target] = key.split("...");
    if (!base || !target) throw new Error(`invalid compare path ${path}`);
    if (!path.includes("?per_page=100")) {
      if (tags.includes(base)) return position(base, target);
      return source.files?.[target] ?? [];
    }
    const commits = between(base);
    return {
      ...(base === head
        ? { status: "identical", ahead_by: 0, behind_by: 0 }
        : { status: "ahead", ahead_by: commits.length, behind_by: 0 }),
      total_commits: commits.length,
      commits: commits.map(({ sha }) => raw(sha)),
      base_commit: raw(base),
      files: source.compares[base]?.netPaths ?? [],
    };
  };
  return {
    runJSON: async <T>(_cmd: string, args: string[]) => {
      const value = route(args[1] ?? "");
      return value instanceof Error
        ? { ok: false, error: value.message, code: 1 }
        : { ok: true, data: value as T };
    },
    runText: async (_cmd, args) => {
      const path = args[2] ?? "";
      const value = route(path);
      return value instanceof Error
        ? { ok: false, error: value.message, code: 1 }
        : { ok: true, data: JSON.stringify(value) };
    },
  };
}
