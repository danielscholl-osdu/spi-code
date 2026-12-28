// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePr } from "../../src/collect/github-parse.js";
import { readTemplateMergeProof } from "../../src/collect/template.js";
import { SWEEP_MS } from "../../src/config.js";
import { RecordingExec } from "../../src/exec/index.js";
import { Gh } from "../../src/forge.js";
import { heldGates } from "../../src/model/template.js";
import { evaluateTemplateMerge, type TemplateMergeInput } from "../../src/model/template-merge.js";
import { required } from "../live-template.js";

// Read-only captures from Azure/osdu-spi-crs-catalog #94 and #92 and
// Azure/osdu-spi-schema #130 on 2026-12-19. Keep the raw API field names.
const captures = JSON.parse(
  readFileSync(new URL("../fixtures/template-merge-1219.json", import.meta.url), "utf8"),
) as typeof import("../fixtures/template-merge-1219.json");
type Capture = Omit<(typeof captures)["crs-catalog-94"], "cliCla" | "trees"> & {
  trees: Record<string, unknown>;
};
type CapturedRun = Capture["latest"]["check_runs"][number];
const now = new Date("2026-12-19T15:30:00Z");
const at = now.toISOString();
const fileText = ["--jq", '{text: (.content | gsub("\\n"; "") | @base64d)}'];

async function collect(capture: Capture = captures["crs-catalog-94"], allAttempts?: unknown) {
  const repo = capture.pr.baseRepository.nameWithOwner;
  const pr = parsePr(repo, capture.pr);
  const baseSha = required(pr.baseSha);
  const prefix = `repos/${repo}`;
  const checkRuns = `${prefix}/commits/${pr.headSha}/check-runs`;
  const routes = {
    user: { login: "fixture-operator" },
    [`${prefix}/pulls/${pr.number}`]: capture.pull,
    [`${prefix}/pulls/${pr.number}/reviews?per_page=100&page=1`]: capture.reviews,
    [`${prefix}/compare/${baseSha}...${pr.headSha}`]: capture.compare,
    ...Object.fromEntries(
      Object.entries(capture.trees).map(([sha, tree]) => [
        `${prefix}/git/trees/${sha}?recursive=1`,
        tree,
      ]),
    ),
    [`${prefix}/rules/branches/main?per_page=100&page=1`]: capture.rules,
    [`${checkRuns}?filter=latest&per_page=100&page=1`]: capture.latest,
    [`${checkRuns}?filter=all&per_page=100&page=1`]: allAttempts,
    [`${prefix}/commits/${pr.headSha}/status?per_page=100&page=1`]: capture.statuses,
  };
  // As gh would send them: a route with no value is one GitHub does not serve.
  const served: Record<string, unknown> = JSON.parse(JSON.stringify(routes));
  const calls: unknown[] = [];
  const exec = new RecordingExec(
    async (command, args, options) => {
      calls.push([command, args, options]);
      const [verb, path = ""] = args;
      return command === "gh" && verb === "api" && path in served
        ? { stdout: JSON.stringify(served[path]), stderr: "", exit: 0 }
        : { stdout: "", stderr: "", exit: 1 };
    },
    () => {},
  );
  const { proof, reads: proofReads } = await readTemplateMergeProof(new Gh(exec), repo, pr, now);
  const validation = ".github/workflows/validate.yml";
  // A PR that changes validate.yml merges under its own copy; any other under main's.
  const ruledBy = capture.compare.files.some(({ filename }) => filename === validation)
    ? pr.headSha
    : baseSha;
  expect(calls).toEqual(
    [
      ["user"],
      [`${prefix}/pulls/${pr.number}`],
      [`${prefix}/compare/${baseSha}...${pr.headSha}`],
      [`${prefix}/git/trees/${baseSha}?recursive=1`],
      [`${prefix}/git/trees/${pr.headSha}?recursive=1`],
      [`${prefix}/rules/branches/main?per_page=100&page=1`],
      [`${prefix}/pulls/${pr.number}/reviews?per_page=100&page=1`],
      [`${checkRuns}?filter=latest&per_page=100&page=1`],
      [`${prefix}/commits/${pr.headSha}/status?per_page=100&page=1`],
      [`${prefix}/contents/.github/CODEOWNERS?ref=${baseSha}`, ...fileText],
      [`${prefix}/contents/${validation}?ref=${ruledBy}`, ...fileText],
    ].map((args) => ["gh", ["api", ...args], { timeoutMs: 45_000 }]),
  );
  const prRead = {
    source: repo,
    object: "pull",
    observedAt: at,
    completeness: { kind: "complete" as const },
  };
  const held: NonNullable<TemplateMergeInput["held"]> = {
    headSha: pr.headSha,
    baseSha,
    assessment: { gates: [], reasons: {} },
  };
  return {
    repo,
    pr,
    proof: required(proof),
    proofReads,
    prRead,
    binding: { headSha: pr.headSha, baseSha },
    forkHead: baseSha,
    held,
    rolloutHolds: [],
    syncVariables: {},
    syncVariablesRead: prRead,
    now: +now,
  };
}

function changeRun(
  capture: Capture,
  run: CapturedRun,
  change: {
    status: string;
    conclusion: string | null;
  },
) {
  Object.assign(run, change);
  const node = capture.pr.commits.nodes[0]?.commit.statusCheckRollup.contexts.nodes.find(
    ({ databaseId }) => databaseId === run.id,
  );
  Object.assign(required(node), {
    status: change.status.toUpperCase(),
    conclusion: change.conclusion?.toUpperCase() ?? null,
  });
}

describe("captured template merge checks", () => {
  it("only refuses a phase bind for a proved R32 cause", async () => {
    const captured = await collect();
    const start = +now + 5_000;
    type Input = typeof captured;
    const cases: [string, (input: Input) => void, string?][] = [
      [
        "changed head",
        (i) => {
          i.binding.headSha = "a".repeat(40);
        },
        "pull request head changed",
      ],
      [
        "changed base",
        (i) => {
          i.binding.baseSha = "a".repeat(40);
        },
      ],
      [
        "fork main moved",
        (i) => {
          i.forkHead = "a".repeat(40);
        },
      ],
      [
        "closed",
        (i) => {
          i.pr.state = "CLOSED";
        },
        "pull request closed without merging",
      ],
      [
        "REST closed without a confirming GraphQL state",
        (i) => {
          i.proof.pullState = "CLOSED";
        },
      ],
      [
        "merged",
        (i) => {
          i.pr.state = "MERGED";
        },
        "already merged on GitHub",
      ],
      [
        "draft",
        (i) => {
          i.pr.draft = true;
        },
        "draft pull request",
      ],
      [
        "changes requested",
        (i) => {
          i.pr.reviewDecision = "CHANGES_REQUESTED";
        },
        "changes requested",
      ],
      [
        "review required after an approval that counted before Start",
        (i) => {
          i.pr.reviewDecision = "REVIEW_REQUIRED";
          i.proof.reviews = i.proof.reviews?.map((r) => ({ ...r, submittedAt: at }));
        },
        "approval no longer holds",
      ],
      [
        "review required, the approval's time not read",
        (i) => {
          i.pr.reviewDecision = "REVIEW_REQUIRED";
        },
        "review required · earlier approval not read",
      ],
      [
        "never approved",
        (i) => {
          i.pr.reviewDecision = "REVIEW_REQUIRED";
          i.proof.reviews = [];
        },
        "not approved yet",
      ],
      [
        "only an approval at another head",
        (i) => {
          i.pr.reviewDecision = "REVIEW_REQUIRED";
          i.proof.reviews = i.proof.reviews?.map((r) => ({ ...r, headSha: "a".repeat(40) }));
        },
        "not approved yet",
      ],
      [
        "only a contributor's approval",
        (i) => {
          i.pr.reviewDecision = "REVIEW_REQUIRED";
          i.proof.reviews = i.proof.reviews?.map((r) => ({
            ...r,
            authorAssociation: "CONTRIBUTOR",
          }));
        },
        "not approved yet",
      ],
      [
        "a bare dismissal",
        (i) => {
          i.pr.reviewDecision = "REVIEW_REQUIRED";
          i.proof.reviews = i.proof.reviews?.map((r) => ({ ...r, state: "DISMISSED" }));
        },
        "not approved yet",
      ],
      [
        "an approval whose standing is not read",
        (i) => {
          i.pr.reviewDecision = "REVIEW_REQUIRED";
          i.proof.reviews = i.proof.reviews?.map(({ authorAssociation: _, ...r }) => ({
            ...r,
            submittedAt: at,
          }));
        },
        "review required · earlier approval not read",
      ],
      [
        "review required, review history not read",
        (i) => {
          i.pr.reviewDecision = "REVIEW_REQUIRED";
          i.proof.reviews = undefined;
        },
        "review required · earlier approval not read",
      ],
      [
        "approved on GitHub only since Start, after a bare dismissal",
        (i) => {
          const review = required(i.proof.reviews?.find(({ state }) => state === "APPROVED"));
          i.proof.reviews = [
            { ...review, state: "DISMISSED", submittedAt: at },
            { ...review, submittedAt: new Date(start + 60_000).toISOString() },
          ];
        },
        "not approved yet",
      ],
      [
        "no bound approval",
        (i) => {
          i.proof.reviews = [];
        },
        "not approved yet",
      ],
      [
        "approved on GitHub since Start by another member, after one that counted before it",
        (i) => {
          const review = required(i.proof.reviews?.find(({ state }) => state === "APPROVED"));
          i.proof.reviews = [
            { ...review, submittedAt: at },
            { ...review, state: "DISMISSED", submittedAt: at },
            {
              ...review,
              reviewer: 1,
              submittedAt: new Date(start + 60_000).toISOString(),
            },
          ];
        },
        "approval no longer holds",
      ],
      [
        "approval not read",
        (i) => {
          i.proof.reviews = undefined;
        },
      ],
      [
        "status red",
        (i) => {
          required(i.proof.checks).statuses.push({ state: "ERROR", context: "build" });
        },
        "checks failed",
      ],
      [
        "status pending",
        (i) => {
          required(i.proof.checks).statuses.push({ state: "PENDING", context: "build" });
        },
      ],
      [
        "conflicts",
        (i) => {
          i.pr.mergeState = "DIRTY";
        },
        "conflicts with main",
      ],
      [
        "blocked",
        (i) => {
          i.pr.mergeState = "BLOCKED";
        },
      ],
      [
        "behind",
        (i) => {
          i.pr.mergeState = "BEHIND";
        },
      ],
      [
        "unknown",
        (i) => {
          i.pr.mergeState = "UNKNOWN";
        },
      ],
      [
        "auto-merge",
        (i) => {
          i.proof.autoMerge = true;
        },
        "auto-merge is on",
      ],
      [
        "queued",
        (i) => {
          i.pr.queueEntry = "queue";
        },
        "pull request is in the merge queue",
      ],
      [
        "queue required",
        (i) => {
          required(i.proof.rules).mergeQueueRequired = true;
        },
        "base requires a merge queue",
      ],
      [
        "queue not read",
        (i) => {
          i.pr.queueEntry = undefined;
        },
      ],
      [
        "rules not read",
        (i) => {
          i.proof.rules = undefined;
        },
      ],
      [
        "changed rules",
        (i) => {
          required(i.proof.rules).lastPushApproval = false;
        },
      ],
      [
        "sync mode",
        (i) => {
          Object.assign(i.syncVariables, { syncMode: "mirror" });
        },
      ],
      [
        "delta not read",
        (i) => {
          i.proof.delta = undefined;
        },
      ],
      [
        "hold not classed",
        (i) => {
          i.held.assessment.gates.push("not read");
        },
      ],
    ];
    for (const [name, adjust, refusal] of cases) {
      const input = structuredClone(captured);
      adjust(input);
      const actual = evaluateTemplateMerge({ ...input, approvedBefore: start });
      expect(actual.eligible, name).toBe(false);
      expect(actual.phaseRefusals, name).toEqual(refusal ? [refusal] : []);
      expect(evaluateTemplateMerge(input), name).not.toHaveProperty("phaseRefusals");
    }
  });

  it("accepts #94 with two CodeQL apps and only the external, unrequired CLA queued", async () => {
    const capture = structuredClone(captures["crs-catalog-94"]);
    const { cliCla } = capture;
    Object.assign(
      required(
        capture.pr.commits.nodes[0]?.commit.statusCheckRollup.contexts.nodes.find(
          ({ name }) => name === cliCla.name,
        ),
      ),
      {
        conclusion: cliCla.conclusion,
        completedAt: cliCla.completedAt,
      },
    );
    const input = await collect(capture);
    expect(heldGates({ pr: input.pr, failures: [] })).toEqual(["mergeability not read"]);
    expect(evaluateTemplateMerge(input)).toMatchObject({
      eligible: true,
      evidence: {
        coreHeldGates: [],
        requiredChecks: [
          {
            context: "CodeQL",
            sources: ["github-actions", "github-advanced-security"],
            state: "green",
          },
          { context: "Validation Summary", state: "green" },
        ],
        unrequiredChecks: [
          { context: "license/cla", source: "microsoft-github-policy-service", status: "QUEUED" },
        ],
      },
    });
  });

  it("holds #130 for review while the code scanning neutral run is green", async () => {
    const result = evaluateTemplateMerge(await collect(captures["schema-130"]));
    expect(result.eligible).toBe(false);
    expect(result.heldReason).toBe("needs review. merge state BLOCKED");
    expect(result.evidence.requiredChecks).toContainEqual({
      context: "CodeQL",
      sources: ["github-actions", "github-advanced-security"],
      state: "green",
      detail: "code scanning neutral: 1 configuration not found",
    });
  });

  it("accepts #130 with the code scanning neutral run once the review gates pass", async () => {
    const capture = structuredClone(captures["schema-130"]);
    Object.assign(capture.pr, { mergeStateStatus: "UNSTABLE", reviewDecision: "APPROVED" });
    Object.assign(required(capture.reviews[0]), {
      state: "APPROVED",
      author_association: "OWNER",
      commit_id: capture.pr.headRefOid,
    });
    const result = evaluateTemplateMerge(await collect(capture));
    expect(result.heldReason).toBeUndefined();
    expect(result.eligible).toBe(true);
  });

  it("uses GitHub's latest attempt on #92 instead of an earlier failed attempt", async () => {
    const { all, ...capture } = captures["crs-catalog-92"];
    expect(
      all.check_runs.some(
        ({ name, conclusion }) => name === "Validation Summary" && conclusion === "failure",
      ),
    ).toBe(true);
    const result = evaluateTemplateMerge(await collect(capture, all));
    expect(result.evidence.requiredChecks).toContainEqual({
      context: "Validation Summary",
      sources: ["github-actions"],
      state: "green",
    });
  });

  it.each([
    [
      "secondary required app fails",
      "CodeQL",
      57789,
      "completed",
      "failure",
      "CodeQL: failing. fails CodeQL",
    ],
    ["secondary required app runs", "CodeQL", 57789, "in_progress", null, "CodeQL: pending"],
    [
      "optional external app fails",
      "license/cla",
      95686,
      "completed",
      "failure",
      "fails license/cla",
    ],
    [
      "same workflow still runs",
      "Analyze Code (actions)",
      15368,
      "in_progress",
      null,
      "checks running: Analyze Code (actions)",
    ],
  ] as const)("holds when %s", async (_label, name, appId, status, conclusion, reason) => {
    const capture = structuredClone(captures["crs-catalog-94"]);
    const run = required(
      capture.latest.check_runs.find((run) => run.name === name && run.app?.id === appId),
    );
    changeRun(capture, run, { status, conclusion });
    const result = evaluateTemplateMerge(await collect(capture));
    expect(result.eligible).toBe(false);
    expect(result.heldReason).toBe(reason);
    if (reason.startsWith("fails ") || reason.startsWith("checks running:")) {
      expect(result.evidence.coreHeldGates).toContain(reason);
    }
  });

  it.each([
    ["an external check failed", "license/cla", "completed", "failure", "fails license/cla"],
    [
      "an Actions job is running",
      "Analyze Code (actions)",
      "in_progress",
      null,
      "checks running: Analyze Code (actions)",
    ],
    ["an unknown external check status", "license/cla", "unknown_status", null, "checks not read"],
  ] as const)(
    "holds when only the exact-head read shows %s",
    async (_label, name, status, conclusion, reason) => {
      const capture = structuredClone(captures["crs-catalog-94"]);
      Object.assign(required(capture.latest.check_runs.find((run) => run.name === name)), {
        status,
        conclusion,
      });
      const result = evaluateTemplateMerge(await collect(capture));
      expect(result.eligible).toBe(false);
      expect(result.heldReason).toBe(reason);
    },
  );

  it.each(["pending", "failure"])(
    "holds UNSTABLE for an unrequired %s commit status",
    async (state) => {
      const capture = structuredClone(captures["crs-catalog-94"]);
      Object.assign(capture.statuses, { total_count: 1, statuses: [{ context: "ci/ext", state }] });
      const result = evaluateTemplateMerge(await collect(capture));
      expect(result.eligible).toBe(false);
      expect(result.heldReason).toBe(`commit status ci/ext: ${state}`);
    },
  );

  it("holds when the queued external app identity was not read", async () => {
    const capture = structuredClone(captures["crs-catalog-94"]);
    Object.assign(required(capture.latest.check_runs.find((run) => run.name === "license/cla")), {
      app: null,
    });
    const result = evaluateTemplateMerge(await collect(capture));
    expect(result.eligible).toBe(false);
    expect(result.heldReason).toBe("checks not read");
  });

  it("holds one app's same-name success and skipped runs", async () => {
    const capture = structuredClone(captures["crs-catalog-94"]);
    const skipped = required(
      capture.latest.check_runs.find(({ conclusion }) => conclusion === "skipped"),
    );
    skipped.name = "CodeQL";
    capture.latest.check_runs = capture.latest.check_runs.filter((run) => run.app?.id !== 57789);
    capture.latest.total_count--;
    const result = evaluateTemplateMerge(await collect(capture));
    expect(result.eligible).toBe(false);
    expect(result.heldReason).toBe("CodeQL: skipped");
  });

  it("names the app id when the slug is missing", async () => {
    const capture = structuredClone(captures["crs-catalog-94"]);
    const scan = required(capture.latest.check_runs.find((run) => run.app?.id === 57789));
    Reflect.deleteProperty(required(scan.app), "slug");
    const result = evaluateTemplateMerge(await collect(capture));
    expect(result.eligible).toBe(true);
    expect(result.evidence.requiredChecks).toContainEqual({
      context: "CodeQL",
      sources: ["github-actions", 57789],
      state: "green",
    });
  });

  it("holds UNSTABLE when the check runs page is truncated", async () => {
    const capture = structuredClone(captures["crs-catalog-94"]);
    capture.latest.total_count++;
    const result = evaluateTemplateMerge(await collect(capture));
    expect(result.eligible).toBe(false);
    expect(result.heldReason).toContain("checks not read");
  });

  it("holds UNSTABLE when the 80-context rollup is cut", async () => {
    const capture = structuredClone(captures["crs-catalog-94"]);
    const contexts = required(capture.pr.commits.nodes[0]).commit.statusCheckRollup.contexts;
    const rows = contexts.nodes.slice();
    while (contexts.nodes.length < 80) {
      const row = required(rows[contexts.nodes.length % rows.length]);
      contexts.nodes.push({ ...row, databaseId: row.databaseId + contexts.nodes.length });
    }
    contexts.totalCount = 81;
    const result = evaluateTemplateMerge(await collect(capture));
    expect(result.eligible).toBe(false);
    expect(result.heldReason).toContain("checks not read");
    expect(result.evidence.requiredChecks).toContainEqual({ context: "CodeQL", state: "not read" });
  });

  it.each([
    ["retained", { retainedFrom: at }],
    ["expired", { observedAt: new Date(+now - 2 * SWEEP_MS - 1).toISOString() }],
  ])("holds UNSTABLE when the exact-head check read is %s", async (_label, change) => {
    const input = await collect();
    const read = required(
      input.proofReads.find(({ object }) => object === input.proof.reads.checks[0]),
    );
    Object.assign(read, change);
    const result = evaluateTemplateMerge(input);
    expect(result.eligible).toBe(false);
    expect(result.heldReason).toContain("checks not read");
  });
});
