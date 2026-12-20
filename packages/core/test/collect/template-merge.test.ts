// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import { parseGithub } from "../../src/collect/github-parse.js";
import { GITHUB_LIST_SOURCE, githubListKey, readGithub } from "../../src/collect/github-read.js";
import { readTemplate } from "../../src/collect/template.js";
import { fleetOf, SWEEP_MS, TEMPLATE_REPO } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import { RecordingExec, ReplayExec } from "../../src/exec/index.js";
import { emptyFacts, type GithubLists, type RepoFact } from "../../src/facts.js";
import { factsSchema } from "../../src/facts-schema.js";
import { Gh, GraphqlBudget } from "../../src/forge.js";
import { buildModel } from "../../src/model/index.js";
import { evaluateTemplateMerge, projectTemplateMerges } from "../../src/model/template-merge.js";
import { templateProofKey, templateProofObject } from "../../src/model/template-proof.js";
import { readRecordSchema } from "../../src/sweep/record.js";
import capturedMergeSweep from "../fixtures/template-merge-sweep-1219.json";
import {
  capturedLiveFacts,
  LIVE_NOW,
  liveCollectorExec,
  liveServices,
  required,
} from "../live-template.js";

const at = LIVE_NOW.toISOString();
const service = "legal";
const repo = "Azure/osdu-spi-legal";
const peer = "Azure/osdu-spi-schema";
const context = createContext({
  fleet: fleetOf(liveServices.filter((fork) => fork.repo === repo || fork.repo === peer)),
  clock: { now: () => LIVE_NOW },
});
const seed = capturedLiveFacts();
const captured = required(seed.github.data).repos;
const base = required(captured[repo]?.head).sha;
const legal = required(captured[repo]?.prs[0]);
const checkName = "Validation Summary";
const older = "f".repeat(40);
const rawOutput = (stdout: string) => ({ stdout, stderr: "", exit: 0 });

function rawPr(fork: RepoFact, pull = required(fork.prs[0])) {
  return {
    number: pull.number,
    title: pull.title,
    url: pull.url,
    state: "OPEN",
    createdAt: pull.createdAt,
    updatedAt: pull.updatedAt,
    isDraft: pull.draft,
    author: { __typename: "Bot", login: required(pull.author) },
    authorAssociation: "NONE",
    headRefName: pull.head,
    baseRefName: pull.base,
    headRefOid: pull.headSha,
    baseRefOid: required(fork.head).sha,
    baseRepository: { nameWithOwner: fork.repo },
    headRepository: { nameWithOwner: fork.repo },
    headRef: { target: { file: { object: { text: pull.headMarker } } } },
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    isMergeQueueEnabled: false,
    mergeQueueEntry: null,
    labels: { totalCount: 1, nodes: [{ name: "template-sync" }] },
    commits: {
      nodes: [
        {
          commit: {
            oid: pull.headSha,
            statusCheckRollup: {
              contexts: {
                totalCount: pull.checks.length,
                nodes: pull.checks.map((check) => ({
                  __typename: "CheckRun",
                  databaseId: check.id,
                  name: check.name,
                  status: check.status,
                  conclusion: check.conclusion,
                  checkSuite: { workflowRun: { workflow: { name: check.workflow } } },
                })),
              },
            },
          },
        },
      ],
    },
  };
}

const review = (
  commit_id: string,
  state = "APPROVED",
  author_association = "OWNER",
  reviewer = 71,
) => ({
  id: 83,
  user: { id: reviewer, login: "reviewer" },
  author_association,
  commit_id,
  state,
  submitted_at: at,
});
const check = (head_sha: string, app: number | null, conclusion: string | null = "success") => ({
  name: checkName,
  head_sha,
  app: app === null ? null : { id: app },
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
});
const rules = (integration_id?: number) => [
  {
    type: "pull_request",
    ruleset_id: 1,
    ruleset_source_type: "Repository",
    parameters: {
      require_code_owner_review: true,
      dismiss_stale_reviews_on_push: true,
      require_last_push_approval: true,
    },
  },
  {
    type: "required_status_checks",
    ruleset_id: 1,
    ruleset_source_type: "Repository",
    parameters: {
      strict_required_status_checks_policy: true,
      required_status_checks: [{ context: checkName, integration_id }],
    },
  },
];

interface Case {
  pr?: Record<string, unknown>;
  pull?: Record<string, unknown>;
  rules?: unknown;
  reviews?: unknown;
  checks?: unknown;
  statuses?: unknown;
  cut?: boolean;
  graphqlText?: string;
  restText?: string;
  two?: boolean;
  siblingDraft?: boolean;
  issuesCut?: boolean;
  queueError?: boolean;
  forkHead?: string;
  mergeBase?: string;
  rollupRed?: boolean;
  peerPullUnread?: boolean;
  withoutPeer?: boolean;
  mirror?: boolean;
  noVariables?: boolean;
  compareText?: string;
  pinned?: number;
}

async function collected(options: Case) {
  const facts = structuredClone(seed);
  const sibling = { ...legal, number: legal.number + 1, headSha: "e".repeat(40) };
  const current = required(captured[repo]);
  const graph = Object.fromEntries(
    context.fleet.forks.map(({ repo: name }, i) => {
      const fork = required(captured[name]);
      const primary = rawPr(fork);
      if (name === repo && options.rollupRed) {
        const rollup = required(primary.commits.nodes[0]).commit.statusCheckRollup.contexts;
        rollup.totalCount = 1;
        rollup.nodes = [
          {
            __typename: "CheckRun",
            databaseId: 202,
            name: checkName,
            status: "COMPLETED",
            conclusion: "FAILURE",
            checkSuite: { workflowRun: { workflow: { name: "Validation" } } },
          },
        ];
      }
      const nodes =
        name === repo
          ? [
              { ...primary, ...options.pr },
              ...(options.two
                ? [
                    {
                      ...rawPr(fork, sibling),
                      isDraft: options.siblingDraft ?? true,
                      url: `https://github.com/${repo}/pull/${sibling.number}`,
                    },
                  ]
                : []),
            ]
          : options.withoutPeer
            ? []
            : [primary];
      return [
        `r_fork${i}`,
        {
          nameWithOwner: name,
          url: fork.url,
          defaultBranchRef: {
            target: {
              oid: (name === repo && options.forkHead) || fork.head?.sha,
              committedDate: fork.head?.at,
            },
          },
          marker: { text: fork.marker },
          pullRequests: {
            totalCount: nodes.length + (name === repo && options.cut ? 1 : 0),
            nodes,
          },
          issues:
            name === repo && options.issuesCut
              ? {
                  totalCount: 60,
                  nodes: Array.from({ length: 50 }, (_, index) => ({
                    number: index + 1,
                    title: "Open issue",
                    url: `${fork.url}/issues/${index + 1}`,
                    createdAt: at,
                    updatedAt: at,
                    labels: { totalCount: 0, nodes: [] },
                  })),
                }
              : { totalCount: 0, nodes: [] },
          pastPrs: { nodes: [] },
          closedIssues: { nodes: [] },
        },
      ];
    }),
  );
  const budget = () => new GraphqlBudget(context.clock, async () => {});
  const graphql = new RecordingExec(
    async (_cmd, args) => {
      const query = args[3] ?? "";
      const alias = /\b(r_fork\d+): repository\(/.exec(query)?.[1];
      const data = alias
        ? { [alias]: graph[alias] }
        : {
            r_template: {
              nameWithOwner: "Azure/osdu-spi",
              url: "https://github.com/Azure/osdu-spi",
            },
            r_stack: {
              nameWithOwner: context.stackRepo,
              url: `https://github.com/${context.stackRepo}`,
            },
          };
      if (alias && graph[alias]?.nameWithOwner === repo && options.graphqlText !== undefined) {
        return rawOutput(options.graphqlText);
      }
      return rawOutput(
        JSON.stringify({
          ...(alias && graph[alias]?.nameWithOwner === repo && options.queueError
            ? {
                errors: [
                  {
                    type: "FORBIDDEN",
                    message: "Merge queue entry unavailable",
                    path: [alias, "pullRequests", "nodes", 0, "mergeQueueEntry"],
                  },
                ],
              }
            : {}),
          data: { ...data, spicodeBudget: { cost: 1, remaining: 4990, resetAt: at } },
        }),
      );
    },
    () => {},
  );
  const result = await readGithub(new Gh(graphql, undefined, budget()), context, parseGithub);
  const listFor = (name: string, kind: keyof GithubLists) => {
    const read = required(
      result.records.find(
        (item) => item.source === GITHUB_LIST_SOURCE && item.object === githubListKey(name, kind),
      ),
    );
    return { read };
  };
  const github = result.facts;
  // Keep the template history from the recorded fleet while replacing the fork PRs
  // with the raw GraphQL response's open lists, as the sweep does.
  github.repos["Azure/osdu-spi"] = required(seed.github.data?.repos["Azure/osdu-spi"]);
  github.lists = Object.fromEntries(
    context.fleet.forks.map(({ repo: name }) => {
      const list = listFor(name, "pullRequests");
      const fork = github.repos[name];
      return [
        name,
        {
          pullRequests: {
            ...list,
            ...(fork ? { data: { rows: fork.prs, total: fork.openPrs } } : {}),
          },
          issues: listFor(name, "issues"),
          pastPrs: { ...listFor(name, "pastPrs"), data: { rows: fork?.pastPrs ?? [] } },
          closedIssues: listFor(name, "closedIssues"),
        },
      ];
    }),
  );
  facts.github = { at, data: github };

  const route = liveCollectorExec(facts);
  let recording = "";
  const transport = new RecordingExec(
    async (_cmd, args) => {
      const path = args[1] ?? "";
      const name = /^repos\/([^/]+\/[^/]+)\//.exec(path)?.[1];
      const fork = name ? github.repos[name] : undefined;
      const local = name === repo;
      const number = Number(/\/pulls\/(\d+)/.exec(path)?.[1]);
      const pull = fork?.prs.find((pr) => pr.number === number);
      const sha = /\/commits\/([^/]+)/.exec(path)?.[1];
      const testHead = sha === legal.headSha && local;
      if (name === peer && options.peerPullUnread && /\/pulls\/\d+$/.test(path))
        return rawOutput("unavailable");
      if (pull && /\/pulls\/\d+$/.test(path))
        return rawOutput(
          JSON.stringify({
            state: "open",
            head: {
              sha: local && pull.number === legal.number ? legal.headSha : pull.headSha,
              ref: local && pull.number === legal.number ? legal.head : pull.head,
              repo: { full_name: name },
            },
            base: { sha: local ? base : fork?.head?.sha, ref: "main", repo: { full_name: name } },
            auto_merge: null,
            ...(local && pull.number === legal.number ? options.pull : {}),
          }),
        );
      if (local && path.includes("/compare/") && options.compareText !== undefined)
        return rawOutput(options.compareText);
      if (local && path.includes("/compare/") && options.mergeBase !== undefined)
        return rawOutput(
          JSON.stringify({
            merge_base_commit: { sha: options.mergeBase },
            files: [{ filename: ".github/template-workflows/sync.yml", status: "modified" }],
          }),
        );
      if (local && options.mergeBase && path.includes(`/git/trees/${options.mergeBase}`))
        return rawOutput(
          JSON.stringify({
            truncated: false,
            tree: [
              { path: ".github/template-workflows/sync.yml", type: "blob", sha: "sync-before" },
            ],
          }),
        );
      if (path.includes("/rules/branches/"))
        return rawOutput(
          local && options.restText !== undefined
            ? options.restText
            : JSON.stringify(
                local && options.rules !== undefined ? options.rules : rules(options.pinned),
              ),
        );
      if (pull && path.includes("/reviews?"))
        return rawOutput(
          JSON.stringify(
            local && pull.number === legal.number && options.reviews !== undefined
              ? options.reviews
              : [review(pull.headSha)],
          ),
        );
      if (sha && path.includes("/check-runs?"))
        return rawOutput(
          JSON.stringify(
            testHead && options.checks !== undefined
              ? options.checks
              : {
                  total_count: 1,
                  check_runs: [check(sha, 101)],
                },
          ),
        );
      if (sha && path.includes("/status?"))
        return rawOutput(
          JSON.stringify(
            testHead && options.statuses !== undefined
              ? options.statuses
              : {
                  sha,
                  total_count: 0,
                  statuses: [],
                },
          ),
        );
      if (local && options.two && path.includes(`/git/trees/${sibling.headSha}`)) {
        return rawOutput(
          JSON.stringify({
            truncated: false,
            tree: [
              { path: ".github/template-workflows/sync.yml", type: "blob", sha: "sync-after" },
            ],
          }),
        );
      }
      if (args[1] === "--paginate") {
        const out = await route.runText("gh", args);
        return out.ok ? rawOutput(out.data) : { stdout: "", stderr: out.error, exit: 1 };
      }
      const out = await route.runJSON("gh", args);
      return out.ok
        ? rawOutput(JSON.stringify(out.data))
        : { stdout: "", stderr: out.error, exit: 1 };
    },
    (line) => {
      recording += line;
    },
  );
  await readTemplate(context, new Gh(transport), github.repos);
  const replay = new ReplayExec(recording);
  const {
    reads: template,
    state: _state,
    ...data
  } = await readTemplate(context, new Gh(replay), github.repos);
  replay.assertExhausted();
  facts.template = { at, data };
  facts.fleet = {
    at,
    data: {
      rollout: null,
      vars: {
        [repo]: options.noVariables ? null : options.mirror ? { syncMode: "mirror" } : {},
        [peer]: {},
      },
    },
  };
  const reads = {
    github: result.records,
    template,
    fleet: [repo, peer, TEMPLATE_REPO].map((source) => ({
      source,
      object: source === TEMPLATE_REPO ? ".github/fleet/rollout.json" : "actions/variables",
      observedAt: at,
      completeness: { kind: "complete" as const },
    })),
  };
  const persisted = factsSchema.parse(JSON.parse(JSON.stringify(facts)));
  const projected = projectTemplateMerges(persisted, context, reads);
  return {
    ...projected,
    target: projected.pullRequests.find(
      (row) => row.repo === current.repo && row.number === legal.number,
    ),
    facts: persisted,
    reads,
  };
}

const runs = (...check_runs: ReturnType<typeof check>[]) => ({
  total_count: check_runs.length,
  check_runs,
});
const green = check(legal.headSha, 101);
const red = check(legal.headSha, 202, "failure");
const conflict = runs(green, red);
const [pullRule, checkRule] = rules();
const boundReviewFlagOff = (flag: string) => [
  { ...pullRule, parameters: { ...pullRule?.parameters, [flag]: false } },
  checkRule,
];

function savedMergeSweep() {
  const { reads: savedReads, ...saved } = structuredClone(capturedMergeSweep);
  const facts = factsSchema.parse({ ...emptyFacts(), ...saved });
  const reads = {
    github: savedReads.github.map((record) => readRecordSchema.parse(record)),
    fleet: savedReads.fleet.map((record) => readRecordSchema.parse(record)),
    template: savedReads.template.map((record) => readRecordSchema.parse(record)),
  };
  const now = Date.parse(saved.sweep.at);
  required(facts.fleet.data).rollout = null;
  reads.fleet.push({
    source: TEMPLATE_REPO,
    object: ".github/fleet/rollout.json",
    observedAt: saved.sweep.at,
    completeness: { kind: "complete" },
  });
  reads.github.push({
    source: "github",
    object: TEMPLATE_REPO,
    observedAt: saved.sweep.at,
    completeness: { kind: "complete" },
  });
  const ctx = createContext({
    fleet: fleetOf(
      liveServices.filter(({ id }) => id === "crs-catalog" || id === "crs-conversion"),
    ),
    clock: { now: () => new Date(now) },
  });
  const catalog = "Azure/osdu-spi-crs-catalog";
  const number = 94;
  const list = required(facts.github.data?.lists?.[catalog]).pullRequests;
  const pr = required(list.data?.rows.find((row) => row.number === number));
  const proof = required(facts.template.data?.proofs?.[templateProofKey(catalog, number)]);
  const rolloutFacts = capturedLiveFacts();
  for (const repo of Object.values(required(rolloutFacts.github.data).repos)) repo.pastPrs ??= [];
  const model = buildModel(rolloutFacts, LIVE_NOW, {}, ctx);
  const row = (sweepAt = now) =>
    required(
      projectTemplateMerges(facts, ctx, reads, sweepAt, model).pullRequests.find(
        (candidate) => candidate.repo === catalog && candidate.number === number,
      ),
    );
  return { list, now, pr, proof, reads, row };
}

describe("cached delta evidence from the 15:11 saved sweep", () => {
  it("uses the complete compare and trees read at 14:15, 05:01 and 14:15", () => {
    const { proof, reads, row } = savedMergeSweep();
    expect(
      proof.reads.delta.map(
        (name) => reads.template.find(({ object }) => object === name)?.observedAt,
      ),
    ).toEqual(["2026-12-19T14:15:23.589Z", "2026-12-19T05:01:19.138Z", "2026-12-19T14:15:23.589Z"]);
    expect(row()).toMatchObject({ eligible: true, evidence: { coreHeldGates: [] } });
  });

  it.each([
    ["failed compare", 0, { failure: "GitHub unavailable" }],
    ["retained base tree", 1, { retainedFrom: "2026-12-19T05:01:19.138Z" }],
    ["inferred head tree", 2, { inferred: true }],
    [
      "cut compare",
      0,
      {
        completeness: { kind: "cut", reason: "GitHub compare file limit", read: 300, total: 300 },
      },
    ],
    [
      "truncated tree",
      2,
      {
        completeness: { kind: "cut", reason: "Git tree truncated", read: 100, total: 100 },
      },
    ],
  ] as const)("holds when the latest record shows %s", (_label, index, change) => {
    const { now, proof, reads, row } = savedMergeSweep();
    expect(row().eligible).toBe(true);
    const original = required(
      reads.template.find(({ object }) => object === proof.reads.delta[index]),
    );
    reads.template.unshift({ ...original, observedAt: new Date(now).toISOString(), ...change });
    expect(row()).toMatchObject({
      eligible: false,
      heldReason: expect.stringContaining("template delta not read"),
    });
  });

  it("uses a newer complete record over an older inferred failure", () => {
    const { proof, reads, row } = savedMergeSweep();
    const original = required(reads.template.find(({ object }) => object === proof.reads.delta[0]));
    reads.template.push({
      ...original,
      observedAt: "2026-12-19T13:00:00.000Z",
      inferred: true,
      failure: "unavailable",
    });
    expect(row().eligible).toBe(true);
  });

  it.each(["missing", "extra", "duplicate", "wrong SHA"] as const)(
    "holds with %s delta evidence even when the listed records are fresh",
    (change) => {
      const { now, proof, reads, row } = savedMergeSweep();
      const compare = required(proof.reads.delta[0]);
      const baseTree = required(proof.reads.delta[1]);
      const headTree = required(proof.reads.delta[2]);
      const wrongTree = templateProofObject(proof.repo, proof.number, "tree", older);
      const names = {
        missing: [compare, baseTree],
        extra: [compare, baseTree, headTree, wrongTree],
        duplicate: [compare, baseTree, baseTree],
        "wrong SHA": [compare, baseTree, wrongTree],
      };
      const headRead = required(reads.template.find(({ object }) => object === headTree));
      reads.template.push({ ...headRead, object: wrongTree });
      for (const record of reads.template) {
        if (proof.reads.delta.includes(record.object) || record.object === wrongTree) {
          Object.assign(record, { observedAt: new Date(now).toISOString() });
        }
      }
      proof.reads.delta = names[change];
      expect(row()).toMatchObject({
        eligible: false,
        heldReason: expect.stringContaining("template delta not read"),
      });
    },
  );

  it.each(["headSha", "baseSha"] as const)(
    "does not count a cached delta after %s moves",
    (sha) => {
      const { now, pr, proof, reads, row } = savedMergeSweep();
      for (const record of reads.template) {
        if (proof.reads.delta.includes(record.object))
          Object.assign(record, { observedAt: new Date(now).toISOString() });
      }
      pr[sha] = older;
      expect(row()).toMatchObject({
        eligible: false,
        heldReason: expect.stringContaining("head or base moved"),
      });
      expect(row().heldReason).toContain("template delta not read");
    },
  );

  it("holds on a read merge base different from the bound base", async () => {
    const { facts, reads } = await collected({ mergeBase: older });
    const proof = required(facts.template.data?.proofs?.[templateProofKey(repo, legal.number)]);
    for (const record of reads.template) {
      if (proof.reads.delta.includes(record.object)) {
        Object.assign(record, { observedAt: new Date(+LIVE_NOW - 2 * SWEEP_MS - 1).toISOString() });
      }
    }
    const row = required(
      projectTemplateMerges(facts, context, reads).pullRequests.find((r) => r.repo === repo),
    );
    expect(row.eligible).toBe(false);
    expect(row.heldReason).toContain("merge base is not at the bound base");
    expect(row.heldReason).not.toContain("template delta not read");
  });

  it.each(["carried over", "missing"] as const)(
    "holds when the pull binding read is %s",
    (state) => {
      const { list, proof, reads, row } = savedMergeSweep();
      const pullRead = required(reads.template.find(({ object }) => object === proof.reads.pull));
      const later = Date.parse(pullRead.observedAt) + 2 * SWEEP_MS + 1;
      if (state === "missing") {
        reads.template = reads.template.filter(({ object }) => object !== proof.reads.pull);
      }
      // GitHub refreshed while the template area was skipped, throttled or deferred.
      const observedAt = new Date(later).toISOString();
      Object.assign(list.read, { observedAt });
      for (const read of reads.github) Object.assign(read, { observedAt });
      expect(row(later)).toMatchObject({
        read: "read",
        eligible: false,
        heldReason: expect.stringContaining("head and base binding not read"),
      });
      expect(row(later).heldReason).not.toContain("template delta not read");
    },
  );
});

describe("template merge evidence from the sweep's raw forge reads", () => {
  it.each([
    ["author missing", { pr: { author: undefined } }, "template automation author not proved"],
    ["author null", { pr: { author: null } }, "template automation author not proved"],
    [
      "same author name without a bot",
      { pr: { author: { login: legal.author, __typename: "User" } } },
      "template automation author not proved",
    ],
    ["branch missing", { pr: { headRefName: undefined } }, "template-sync branch not proved"],
    [
      "matching label on another branch",
      { pr: { headRefName: "typo" } },
      "template-sync branch not proved",
    ],
    [
      "outside head",
      { pr: { headRepository: { nameWithOwner: "other/repository" } } },
      "head is in another repository",
    ],
    ["deleted head repository", { pr: { headRepository: null } }, "head repository not read"],
    ["base branch", { pr: { baseRefName: "staging" } }, "base is not the fork's main"],
    ["head moved", { pr: { headRefOid: older } }, "head or base moved"],
    [
      "base moved",
      { pull: { base: { sha: older, ref: "main", repo: { full_name: repo } } } },
      "head or base moved",
    ],
    [
      "base retargeted at the same SHA",
      { pull: { base: { sha: base, ref: "staging", repo: { full_name: repo } } } },
      "head or base moved",
    ],
    ["closed since list read", { pull: { state: "closed" } }, "open pull request not proved"],
    ["draft", { pr: { isDraft: true } }, "draft pull request"],
    ["draft null", { pr: { isDraft: null } }, "draft state not read"],
    ["needs review", { pr: { reviewDecision: "REVIEW_REQUIRED" } }, "needs review"],
    ["changes requested", { pr: { reviewDecision: "CHANGES_REQUESTED" } }, "changes requested"],
    ["review decision null", { pr: { reviewDecision: null } }, "review decision not read"],
    ["older approvals", { reviews: [review(older)] }, "no approval at the bound head"],
    [
      "approval superseded by same reviewer",
      { reviews: [review(legal.headSha), review(older)] },
      "no approval at the bound head",
    ],
    [
      "older owner approval with only an outsider at the head",
      { reviews: [review(older), review(legal.headSha, "APPROVED", "CONTRIBUTOR", 99)] },
      "no approval at the bound head",
    ],
    [
      "approval followed by changes requested by another standing reviewer",
      {
        reviews: [review(legal.headSha), review(legal.headSha, "CHANGES_REQUESTED", "MEMBER", 72)],
      },
      "changes requested",
    ],
    [
      "approval followed by changes requested by the same reviewer",
      { reviews: [review(legal.headSha), review(legal.headSha, "CHANGES_REQUESTED")] },
      "changes requested",
    ],
    [
      "approval by an anonymous reviewer",
      { reviews: [{ ...review(legal.headSha), user: null }] },
      "bound approval not read",
    ],
    [
      "approval with unknown standing",
      { reviews: [{ ...review(legal.headSha), author_association: undefined }] },
      "bound approval not read",
    ],
    ["reviews null", { reviews: null }, "bound approval not read"],
    [
      "reviews cut",
      { reviews: Array.from({ length: 100 }, () => review(legal.headSha)) },
      "bound approval not read",
    ],
    ["no required checks", { rules: [] }, "no required checks proved"],
    [
      "no pull request rule",
      { rules: [checkRule] },
      "branch rules do not require the bound review",
    ],
    ...[
      "require_last_push_approval",
      "require_code_owner_review",
      "dismiss_stale_reviews_on_push",
    ].map((flag) => [
      `${flag} off`,
      { rules: boundReviewFlagOff(flag) },
      "branch rules do not require the bound review",
    ]),
    [
      "a second non-strict check rule",
      {
        rules: [
          ...rules(),
          {
            type: "required_status_checks",
            parameters: {
              strict_required_status_checks_policy: false,
              required_status_checks: [{ context: "x" }],
            },
          },
        ],
      },
      "required checks are not strict",
    ],
    [
      "an unpinned action and same-name legacy status",
      {
        checks: runs(green),
        statuses: {
          sha: legal.headSha,
          total_count: 1,
          statuses: [{ context: checkName, state: "failure" }],
        },
      },
      "Validation Summary: conflicting sources",
    ],
    [
      "a context required both pinned and unpinned",
      { rules: [...rules(101), checkRule], checks: conflict },
      "Validation Summary: failing",
    ],
    [
      "check skipped",
      { checks: runs(check(legal.headSha, 101, "skipped")) },
      "Validation Summary: skipped",
    ],
    [
      "a required check with neutral and skipped runs",
      { checks: runs(check(legal.headSha, 101, "neutral"), check(legal.headSha, 202, "skipped")) },
      "Validation Summary: skipped",
    ],
    ["check failing", { checks: runs(red) }, "Validation Summary: failing"],
    [
      "check pending",
      { checks: runs(check(legal.headSha, 101, null)) },
      "Validation Summary: pending",
    ],
    ["check missing", { checks: runs() }, "Validation Summary: missing"],
    [
      "green from a different app",
      { pinned: 101, checks: runs(check(legal.headSha, 202)) },
      "Validation Summary: wrong source",
    ],
    [
      "check attached to a different SHA",
      { checks: runs(check(older, 101)) },
      "Validation Summary: not read",
    ],
    [
      "an unpinned red and green from different apps",
      { checks: conflict },
      "Validation Summary: failing",
    ],
    [
      "unknown check app",
      { checks: runs(check(legal.headSha, null)) },
      "Validation Summary: source not proved",
    ],
    [
      "check runs cut",
      { checks: { ...runs(green), total_count: 2 } },
      "Validation Summary: not read",
    ],
    [
      "commit status page missing count",
      { statuses: { statuses: [] } },
      "Validation Summary: not read",
    ],
    ["rules JSON cut", { restText: '[{"type":' }, "branch rules not read"],
    ["rules HTML error", { restText: "<html>Unavailable</html>" }, "branch rules not read"],
    [
      "rules truncated",
      { rules: Array.from({ length: 50 }, () => rules()).flat() },
      "branch rules not read",
    ],
    [
      "one malformed ruleset next to a valid one",
      { rules: [...rules(), { type: "required_status_checks" }] },
      "branch rules not read",
    ],
    ["auto-merge on", { pull: { auto_merge: { merge_method: "merge" } } }, "auto-merge is on"],
    ["malformed boolean auto-merge", { pull: { auto_merge: false } }, "auto-merge not read"],
    ["auto-merge absent", { pull: { auto_merge: undefined } }, "auto-merge not read"],
    ["queue enabled", { pr: { isMergeQueueEnabled: true } }, "base requires a merge queue"],
    ["queue rule", { rules: [...rules(), { type: "merge_queue" }] }, "base requires a merge queue"],
    [
      "queue requirement null",
      { pr: { isMergeQueueEnabled: null } },
      "merge queue requirement not read",
    ],
    [
      "queue has entry",
      { pr: { mergeQueueEntry: { id: "MQE_123" } } },
      "pull request is in the merge queue",
    ],
    ["queue entry missing", { pr: { mergeQueueEntry: undefined } }, "merge queue entry not read"],
    ["queue entry malformed", { pr: { mergeQueueEntry: {} } }, "merge queue entry not read"],
    ["merge state null", { pr: { mergeStateStatus: null } }, "merge state not read"],
    ["pull request list cut", { cut: true }, "pull request not read"],
    ["fork issues list cut", { issuesCut: true }, "issues list cut (50 of 60)"],
    ["queue field returned with a GraphQL error", { queueError: true }, "pull request not read"],
    ["fork main moved", { forkHead: older }, "head or base moved"],
    [
      "merge base differs from bound base",
      { mergeBase: older },
      "merge base is not at the bound base",
    ],
    ["delta unread", { compareText: "unavailable" }, "template delta not read"],
    ["mirror", { mirror: true }, "mirror fork"],
    ["variables unread", { noVariables: true }, "sync mode not read"],
  ] as [string, Case, string][])("holds %s", async (_name, input, reason) => {
    const row = required((await collected(input)).target);
    expect(row.eligible).toBe(false);
    expect(row.heldReason).toContain(reason);
  });

  it.each(["BEHIND", "BLOCKED", "DIRTY", "DRAFT", "HAS_HOOKS", "UNKNOWN", "FUTURE_VALUE"])(
    "holds merge state %s",
    async (mergeStateStatus) => {
      const row = required((await collected({ pr: { mergeStateStatus } })).target);
      expect(row.eligible).toBe(false);
      expect(row.heldReason).toContain(`merge state ${mergeStateStatus}`);
    },
  );

  it.each(["<html>Unavailable</html>", '{"data":'])(
    "marks the fork unread when the GraphQL response is %s",
    async (graphqlText) => {
      const report = await collected({ graphqlText });
      expect(report.target).toBeUndefined();
      expect(report.forksNotRead).toEqual([repo]);
      expect(report.pullRequests.map((row) => row.repo)).toEqual([peer]);
    },
  );

  it.each([
    ["one source, unpinned", {}],
    ["one neutral source, unpinned", { checks: runs(check(legal.headSha, 101, "neutral")) }],
    [
      "one neutral source, pinned",
      { pinned: 101, checks: runs(check(legal.headSha, 101, "neutral"), red) },
    ],
    [
      "matching pinned app with another app red in rollup",
      { pinned: 101, checks: conflict, rollupRed: true },
    ],
    ...["OWNER", "MEMBER", "COLLABORATOR"].map((standing) => [
      `${standing} approval with outsider dissent`,
      {
        reviews: [
          review(legal.headSha, "APPROVED", standing),
          review(legal.headSha, "CHANGES_REQUESTED", "NONE", 99),
        ],
      },
    ]),
    [
      "standing approval after changes requested by same reviewer",
      {
        reviews: [review(legal.headSha, "CHANGES_REQUESTED"), review(legal.headSha)],
      },
    ],
  ] as [string, Case][])("accepts %s", async (_name, input) => {
    const row = required((await collected(input)).target);
    expect(row).toMatchObject({
      eligible: true,
      evidence: {
        approvalAtHead: true,
        requiresLastPushApproval: true,
        headSha: legal.headSha,
        baseSha: base,
        coreHeldGates: [],
        autoMerge: false,
        queueRequired: false,
        queueEntry: null,
        requiredChecks: [{ context: checkName, state: "green" }],
      },
    });
  });

  it("keeps the app slugs in the saved sweep's check proof", async () => {
    const actions = { id: 15368, slug: "github-actions" };
    const codeScanning = { id: 57789, slug: "github-advanced-security" };
    const row = required(
      (
        await collected({
          checks: runs({ ...green, app: actions }, { ...green, app: codeScanning }),
        })
      ).target,
    );
    expect(row.eligible).toBe(true);
    expect(row.evidence.requiredChecks).toMatchObject([
      {
        context: checkName,
        sources: ["github-actions", "github-advanced-security"],
        state: "green",
      },
    ]);
  });

  it("marks a fork unread when the queue field has a partial GraphQL error", async () => {
    const report = await collected({ queueError: true });
    expect(report.forksNotRead).toContain(repo);
    expect(report.target).toMatchObject({ read: "not read", eligible: false });
  });

  it("marks the shared delta unread when a peer's pull binding could not be read", async () => {
    const report = await collected({ peerPullUnread: true });
    expect(report.target).toMatchObject({
      eligible: false,
      heldReason: "the group's delta is not read",
      evidence: { coreHeldGates: ["not read"] },
    });
  });

  it("reports failed delta and review reads once", async () => {
    const delta = required((await collected({ compareText: "unavailable" })).target);
    expect(delta.heldReason).toBe("template delta not read");
    const review = required((await collected({ pr: { reviewDecision: null } })).target);
    expect(review.heldReason).toBe("review decision not read");
    const merge = required((await collected({ pr: { mergeStateStatus: null } })).target);
    expect(merge.heldReason).not.toContain("mergeability not read");
  });

  it("reads legacy facts with missing merge fields without claiming the merge base moved", async () => {
    const { facts, reads } = await collected({});
    const pull = required(facts.github.data?.lists?.[repo]?.pullRequests.data?.rows[0]);
    for (const field of [
      "draftUnread",
      "state",
      "baseSha",
      "headRepo",
      "baseRepo",
      "queueRequired",
      "queueEntry",
    ] as const) {
      delete pull[field];
    }
    const proof = required(facts.template.data?.proofs?.[templateProofKey(repo, pull.number)]);
    delete proof.pullState;
    delete proof.pullRefs;
    if (proof.rules) delete proof.rules.mergeQueueRequired;
    for (const review of proof.reviews ?? []) delete review.reviewer;
    const legacy = factsSchema.parse(JSON.parse(JSON.stringify(facts)));
    const row = required(
      projectTemplateMerges(legacy, context, reads).pullRequests.find((row) => row.repo === repo),
    );
    expect(row.eligible).toBe(false);
    expect(row.evidence).toMatchObject({
      baseSha: "not read",
      headRepo: "not read",
      baseRepo: "not read",
      queueRequired: "not read",
      queueEntry: "not read",
      approvalAtHead: "not read",
    });
    expect(row.heldReason).toContain("merge base not read");
    expect(row.heldReason).not.toContain("merge base is not at the bound base");
  });

  it.each([59, 61])("checks sync variables observed %s minutes ago", async (age) => {
    const { facts, reads } = await collected({});
    required(reads.fleet[0]).observedAt = new Date(+LIVE_NOW - age * 60_000).toISOString();
    const row = required(
      projectTemplateMerges(facts, context, reads).pullRequests.find((row) => row.repo === repo),
    );
    expect(row.eligible).toBe(age === 59);
    expect(row.evidence.syncMode).toBe(age === 59 ? "unset" : "not read");
  });

  it.each([
    ["expired", { observedAt: new Date(+LIVE_NOW - 11 * 60_000).toISOString() }],
    ["retained", { retainedFrom: at }],
    ["inferred", { inferred: true }],
  ] as const)("holds an %s list or bound proof", async (_name, change) => {
    const { facts, reads } = await collected({});
    const list = required(facts.github.data?.lists?.[repo]).pullRequests;
    const proof = required(facts.template.data?.proofs?.[templateProofKey(repo, legal.number)]);
    const target = () =>
      required(
        projectTemplateMerges(facts, context, reads).pullRequests.find((row) => row.repo === repo),
      );
    const ruleRead = required(reads.template.find(({ object }) => object === proof.reads.rules));
    Object.assign(ruleRead, change);
    expect(target()).toMatchObject({
      eligible: false,
      heldReason: expect.stringContaining("branch rules not read"),
    });
    Object.assign(list.read, change);
    expect(target()).toMatchObject({
      read: "not read",
      eligible: false,
      heldReason: "pull request not read",
    });
  });

  it("keeps two non-draft PRs in a fork eligible with a peer fork", async () => {
    const report = await collected({ two: true, siblingDraft: false });
    expect(report.pullRequests.filter((row) => row.repo === repo)).toMatchObject([
      { number: legal.number, eligible: true, evidence: { headSha: legal.headSha, draft: false } },
      {
        number: legal.number + 1,
        eligible: true,
        evidence: { headSha: "e".repeat(40), draft: false },
      },
    ]);
  });

  it("projects two PRs on one fork with separate bindings and held reasons", async () => {
    const projected = await collected({ two: true });
    expect(projected.pullRequests.filter((row) => row.repo === repo)).toMatchObject([
      {
        service,
        number: legal.number,
        eligible: true,
        evidence: { headSha: legal.headSha, draft: false },
      },
      {
        service,
        number: legal.number + 1,
        eligible: false,
        evidence: { headSha: "e".repeat(40), draft: true },
        heldReason: expect.stringContaining("draft pull request"),
      },
    ]);
  });

  it("requires a peer fork even when one fork has multiple PRs with the same delta", async () => {
    const report = await collected({ two: true, withoutPeer: true });
    expect(report.pullRequests).toHaveLength(2);
    for (const row of report.pullRequests) {
      expect(row.eligible).toBe(false);
      expect(row.heldReason).toContain("a singleton cannot prove a shared delta");
    }
  });

  it("uses the same evaluator for approval-time evidence and fails a moved binding", async () => {
    const { facts, reads } = await collected({ checks: conflict });
    const pr = required(facts.github.data?.repos[repo]?.prs[0]);
    const proof = required(facts.template.data?.proofs?.[templateProofKey(repo, pr.number)]);
    const input = {
      repo,
      pr,
      proof,
      proofReads: reads.template,
      now: +LIVE_NOW,
      forkHead: base,
      prRead: required(facts.github.data?.lists?.[repo]).pullRequests.read,
      syncVariables: {},
      syncVariablesRead: reads.fleet[0],
      held: { headSha: pr.headSha, baseSha: base, assessment: { gates: [], reasons: {} } },
      rolloutHolds: [],
    };
    expect(evaluateTemplateMerge(input).heldReason).toBe("Validation Summary: failing");
    expect(
      evaluateTemplateMerge({ ...input, binding: { headSha: older, baseSha: base } }).heldReason,
    ).toContain("head or base moved");
  });
});
