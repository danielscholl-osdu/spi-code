// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { GITHUB_LIST_SOURCE, githubListKey } from "../src/collect/github-read.js";
import { STACK_REPO, TEMPLATE_REPO } from "../src/config.js";
import type { ReadRecord } from "../src/evidence/index.js";
import {
  emptyFacts,
  type Facts,
  type GithubList,
  type GithubLists,
  type TemplateChange,
} from "../src/facts";
import fixture from "./fixtures/rib-59d6895/facts.json";

export const FIXTURE_NOW = new Date("2026-10-12T21:58:30Z");

export function fixtureFacts(): Facts {
  return withProgramReads({
    ...emptyFacts(),
    ...(structuredClone(fixture) as unknown as Partial<Facts>),
  });
}

const listRead = (repo: string, list: keyof GithubLists, observedAt: string): ReadRecord => ({
  source: GITHUB_LIST_SOURCE,
  object: githubListKey(repo, list),
  observedAt,
  completeness: { kind: "complete" },
});

/** The reads a sweep writes for the program repositories' lists, which the recordings predate. */
export function withProgramReads(facts: Facts, at = facts.github.at): Facts {
  const data = facts.github.data;
  if (!data || !at) return facts;
  data.programReads = Object.fromEntries(
    [TEMPLATE_REPO, STACK_REPO].map((repo) => [
      repo,
      {
        pullRequests: listRead(repo, "pullRequests", at),
        issues: listRead(repo, "issues", at),
      },
    ]),
  );
  return facts;
}

/** Every list as a sweep that read it whole writes it, from the rows the facts hold now. */
export function withWholeLists(facts: Facts, at = facts.github.at): Facts {
  const data = withProgramReads(facts, at).github.data;
  if (!data || !at) return facts;
  data.lists = Object.fromEntries(
    Object.values(data.repos)
      .filter(({ repo }) => !data.programReads?.[repo])
      .map((fact) => {
        const list = <T>(
          key: keyof GithubLists,
          rows?: T[],
          total = rows?.length,
        ): GithubList<T> => ({
          read: listRead(fact.repo, key, at),
          ...(rows ? { data: { rows, ...(total === undefined ? {} : { total }) } } : {}),
        });
        return [
          fact.repo,
          {
            pullRequests: list("pullRequests", fact.prs, fact.openPrs),
            issues: list("issues", fact.issues, fact.openIssues),
            pastPrs: list("pastPrs", fact.pastPrs),
            closedIssues: list("closedIssues", fact.closedIssues),
          },
        ];
      }),
  );
  return withAlertSources(facts, at);
}

/** Each scanner's list as a sweep writes it, from the combined rows the facts hold now: absent is hidden, whole unless said. */
export function withAlertSources(
  facts: Facts,
  at = "",
  read: (repo: string) => Partial<ReadRecord> = () => ({}),
): Facts {
  facts.securitySources = Object.fromEntries(
    Object.entries(facts.security.data ?? {}).map(([repo, { dependabot, code }]) => {
      const source = <T>(object: string, rows: T[] | undefined) => ({
        read: {
          source: repo,
          object,
          observedAt: facts.security.at ?? at,
          completeness: { kind: "complete" as const },
          ...read(repo),
        },
        ...(rows ? { rows } : { hidden: true as const }),
      });
      return [
        repo,
        {
          dependabot: source("dependabot alerts", dependabot),
          code: source("code scanning alerts", code),
        },
      ];
    }),
  );
  return facts;
}

export function proveTemplateFacts(facts: Facts): {
  github: ReadRecord[];
  template: ReadRecord[];
  runs: ReadRecord[];
} {
  const template = facts.template.data;
  if (!template) throw new Error("fixture has template facts");
  template.proofs = {};
  const github: ReadRecord[] = [];
  const templateReads: ReadRecord[] = [];
  const read = (source: string, object: string) => ({
    source,
    object,
    observedAt: FIXTURE_NOW.toISOString(),
    completeness: { kind: "complete" as const },
  });
  templateReads.push(read("template", "template"));
  for (const repo of Object.values(facts.github.data?.repos ?? {})) {
    github.push(read("github", repo.repo));
    const prs = repo.prs.filter(
      (pr) => pr.head.startsWith("template-sync/") || pr.labels.includes("template-sync"),
    );
    for (const pr of prs) {
      const pull = `proof:${repo.repo}#${pr.number}:pull`;
      const delta = `proof:${repo.repo}#${pr.number}:delta`;
      const rules = `proof:${repo.repo}#${pr.number}:rules`;
      const reviews = `proof:${repo.repo}#${pr.number}:reviews`;
      const checks = `proof:${repo.repo}#${pr.number}:checks`;
      const statuses = `proof:${repo.repo}#${pr.number}:statuses`;
      const baseSha = template.syncs?.[repo.repo]?.forkHead ?? repo.head?.sha;
      if (!baseSha) throw new Error(`fixture has ${repo.repo} main`);
      template.proofs[`${repo.repo}#${pr.number}`] = {
        repo: repo.repo,
        number: pr.number,
        headSha: pr.headSha,
        baseSha,
        mergeBaseSha: baseSha,
        autoMerge: false,
        delta: [
          {
            path: ".github/template-workflows/sync.yml",
            status: "modified",
            before: "sync-before",
            after: "sync-after",
          },
        ],
        rules: {
          codeOwnerReview: true,
          dismissStaleReviews: true,
          lastPushApproval: true,
          strict: true,
          requiredChecks: [{ context: "Validation" }],
        },
        reviews:
          pr.reviewDecision === "APPROVED" ? [{ headSha: pr.headSha, state: "APPROVED" }] : [],
        checks: {
          runs: [
            {
              context: "Validation",
              status: "COMPLETED",
              conclusion: "SUCCESS",
            },
          ],
          statuses: [],
        },
        reads: {
          pull,
          delta: [delta],
          rules,
          reviews,
          checks: [checks, statuses],
          owner: [],
        },
      };
      templateReads.push(
        ...[pull, delta, rules, reviews, checks, statuses].map((object) =>
          read(TEMPLATE_REPO, object),
        ),
      );
    }
  }
  const runs = Object.keys(facts.github.data?.repos ?? {}).map((repo) => read(repo, "fork-runs"));
  return { github, template: templateReads, runs };
}

export const NEW_HEAD = "c0de000000000000000000000000000000000130";

function change(n: number, title: string): TemplateChange {
  const sha = `c0de${String(n).padStart(36, "0")}`;
  return {
    sha,
    parent: undefined,
    title,
    pr: 250 + n,
    url: `https://github.com/Azure/osdu-spi/pull/${250 + n}`,
    at: `2026-10-12T1${n}:00:00Z`,
  };
}

export function releasedFacts(): Facts {
  const f = fixtureFacts();
  const repos = f.github.data?.repos;
  const repo = repos?.["Azure/osdu-spi"];
  const t = f.template.data;
  if (!repos || !repo || !t) throw new Error("template facts");
  const fresh = [
    change(4, "chore(release): release 1.3.0"),
    change(3, "feat(java): resolve the Java release from the root pom (#255)"),
    change(2, "build(deps): bump actions/setup-java from 4 to 5 (#254)"),
    change(1, "fix(maven): pin the Maven version (#247)"),
  ];
  fresh[0] = {
    ...required(fresh[0]),
    sha: NEW_HEAD,
    parent: fresh[1]?.sha,
  };
  repo.head = { sha: NEW_HEAD, at: "2026-10-12T20:55:00Z" };
  repo.release = {
    tag: "v1.3.0",
    at: "2026-10-12T21:00:00Z",
    url: "https://github.com/Azure/osdu-spi/releases/tag/v1.3.0",
  };
  repo.releases = [
    { tag: "v1.3.0", at: "2026-10-12T21:00:00Z", url: repo.release.url },
    { tag: "v1.2.0", at: "2026-10-05T22:43:47Z", url: "" },
  ];
  repo.pastPrs = [
    {
      number: 248,
      title: "chore: release 1.3.0",
      url: "",
      head: "release-please--branches--main",
      base: "main",
      createdAt: "2026-10-06T00:00:00Z",
      mergedAt: "2026-10-12T20:55:00Z",
    },
    {
      number: 255,
      title: "feat(java): resolve the Java release",
      url: "",
      head: "feat/java",
      base: "main",
      createdAt: "2026-10-12T00:00:00Z",
      mergedAt: "2026-10-12T13:00:00Z",
    },
    {
      number: 254,
      title: "build(deps): bump setup-java",
      url: "",
      head: "dependabot/github_actions/setup-java-5",
      base: "main",
      createdAt: "2026-10-11T00:00:00Z",
      mergedAt: "2026-10-12T12:00:00Z",
      author: "dependabot",
    },
    {
      number: 240,
      title: "older",
      url: "",
      head: "feat/old",
      base: "main",
      createdAt: "2026-10-01T00:00:00Z",
      mergedAt: "2026-10-02T00:00:00Z",
    },
  ];
  repo.prs = [];
  t.latestTag = "v1.3.0";
  t.mainAhead = 0;
  t.files = { ...t.files, [NEW_HEAD]: ["build/Dockerfile"] };
  for (const c of Object.values(t.compares)) {
    c.head = NEW_HEAD;
    c.aheadBy += fresh.length;
    c.shas = [...fresh.map((x) => x.sha), ...c.shas];
    c.changes = [...fresh, ...c.changes];
  }
  for (const fork of Object.values(repos)) {
    if (fork.repo.startsWith("Azure/osdu-spi-") && fork.repo !== "Azure/osdu-spi-stack")
      fork.syncCrons = ["0 8 * * *"];
  }
  return f;
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing released template fixture value");
  return value;
}

export function laneFacts(down = false): Facts {
  const f = fixtureFacts();
  const lc = f.lifecycle.data;
  if (!lc) throw new Error("fixture has lifecycle runs");
  const cut = Date.parse("2026-10-11T22:00:00Z");
  const refresh = lc.refresh.filter((r) => Date.parse(r.createdAt) < cut);
  const last = refresh[0];
  if (!last) throw new Error("fixture has a refresh before the cut");
  const failed = {
    ...last,
    id: 99000001,
    createdAt: "2026-10-12T21:30:00Z",
    updatedAt: "2026-10-12T21:40:00Z",
    conclusion: "failure",
    jobs: undefined,
  };
  f.lifecycle.data = {
    ...lc,
    refresh: down ? [failed, ...refresh] : refresh,
    upgrade: lc.upgrade.filter((r) => Date.parse(r.createdAt) < cut),
  };
  return f;
}
