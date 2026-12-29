// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePr } from "../../src/collect/github-parse.js";
import { readTemplateProofs } from "../../src/collect/template.js";
import { SWEEP_MS } from "../../src/config.js";
import { RecordingExec } from "../../src/exec/index.js";
import { Gh } from "../../src/forge.js";
import { heldGates } from "../../src/model/template.js";
import { evaluateTemplateMerge, type TemplateMergeInput } from "../../src/model/template-merge.js";
import { templateProofKey } from "../../src/model/template-proof.js";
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
  const { proofs, reads: proofReads } = await readTemplateProofs(
    new Gh(exec),
    [{ repo, pr }],
    now,
    {},
  );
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
    proof: required(proofs[templateProofKey(repo, pr.number)]),
    proofReads,
    prRead,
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
