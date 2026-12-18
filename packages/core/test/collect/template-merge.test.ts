// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import { parseGithub } from "../../src/collect/github-parse.js";
import { GITHUB_LIST_SOURCE, githubListKey, readGithub } from "../../src/collect/github-read.js";
import { readTemplate } from "../../src/collect/template.js";
import { fleetOf } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import { RecordingExec, ReplayExec } from "../../src/exec/index.js";
import type { GithubLists, RepoFact } from "../../src/facts.js";
import { factsSchema } from "../../src/facts-schema.js";
import { Gh, GraphqlBudget } from "../../src/forge.js";
import { evaluateTemplateMerge, projectTemplateMerges } from "../../src/model/template-merge.js";
import { templateProofKey } from "../../src/model/template-proof.js";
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

const review = (commit_id: string, state = "APPROVED") => ({
  id: 83,
  user: { id: 71, login: "reviewer" },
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
      const nodes =
        name === repo
          ? [
              { ...primary, ...options.pr },
              ...(options.two
                ? [
                    {
                      ...rawPr(fork, sibling),
                      isDraft: true,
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
          defaultBranchRef: { target: { oid: fork.head?.sha, committedDate: fork.head?.at } },
          marker: { text: fork.marker },
          pullRequests: {
            totalCount: nodes.length + (name === repo && options.cut ? 1 : 0),
            nodes,
          },
          issues: { totalCount: 0, nodes: [] },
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
          pastPrs: listFor(name, "pastPrs"),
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
      if (pull && /\/pulls\/\d+$/.test(path))
        return rawOutput(
          JSON.stringify({
            state: "open",
            head: {
              sha: local && pull.number === legal.number ? legal.headSha : pull.headSha,
              ref: local && pull.number === legal.number ? legal.head : pull.head,
              repo: { full_name: name },
            },
            base: { sha: fork?.head?.sha, ref: "main", repo: { full_name: name } },
            auto_merge: null,
            ...(local && pull.number === legal.number ? options.pull : {}),
          }),
        );
      if (local && path.includes("/compare/") && options.compareText !== undefined)
        return rawOutput(options.compareText);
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
      vars: {
        [repo]: options.noVariables ? null : options.mirror ? { syncMode: "mirror" } : {},
        [peer]: {},
      },
    },
  };
  const reads = {
    github: result.records,
    template,
    fleet: [repo, peer].map((source) => ({
      source,
      object: "actions/variables",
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
    ["reviews null", { reviews: null }, "bound approval not read"],
    [
      "reviews cut",
      { reviews: Array.from({ length: 100 }, () => review(legal.headSha)) },
      "bound approval not read",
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
      "Validation Summary: conflicting sources",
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
    ["delta unread", { compareText: "unavailable" }, "template delta not read"],
    ["mirror", { mirror: true }, "mirror fork"],
    ["variables unread", { noVariables: true }, "sync mode not read"],
  ] as [string, Case, string][])("holds %s", async (_name, input, reason) => {
    const row = required((await collected(input)).target);
    expect(row.eligible).toBe(false);
    expect(row.heldReason).toContain(reason);
  });

  it.each([
    "BEHIND",
    "BLOCKED",
    "DIRTY",
    "DRAFT",
    "HAS_HOOKS",
    "UNKNOWN",
    "UNSTABLE",
    "FUTURE_VALUE",
  ])("holds merge state %s", async (mergeStateStatus) => {
    const row = required((await collected({ pr: { mergeStateStatus } })).target);
    expect(row.eligible).toBe(false);
    expect(row.heldReason).toContain(`merge state ${mergeStateStatus}`);
  });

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
    ["matching pinned app with another app red", { pinned: 101, checks: conflict }],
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
    };
    expect(evaluateTemplateMerge(input).heldReason).toBe("Validation Summary: conflicting sources");
    expect(
      evaluateTemplateMerge({ ...input, binding: { headSha: older, baseSha: base } }).heldReason,
    ).toContain("head or base moved");
  });
});
