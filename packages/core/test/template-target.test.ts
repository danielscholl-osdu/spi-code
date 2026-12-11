// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { todayCounts } from "@spi-code/contracts";
import { describe, expect, test } from "vitest";
import { buildBriefing } from "../src/brief/index.js";
import { todayLines } from "../src/brief/lines.js";
import { rolloutVisual } from "../src/brief/place-visuals.js";
import { rolloutMove, rolloutProjection } from "../src/brief/rollout.js";
import { readTemplate } from "../src/collect/template.js";
import { fleetOf, TEMPLATE_REPO } from "../src/config.js";
import { createContext } from "../src/context.js";
import type { Exec } from "../src/exec/index.js";
import type { Facts, PrFact, RepoFact } from "../src/facts.js";
import { Gh } from "../src/forge.js";
import { buildModel } from "../src/model/index.js";
import { effectiveTemplateTarget, templatePosition } from "../src/model/template.js";
import { settled } from "./flow-states.js";
import { fixtureFacts } from "./harness.js";
import { servicePages } from "./service-page.js";

const LIVE_NOW = new Date("2026-12-10T17:05:00.000Z");
const FLEET = [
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
const CURRENT = new Set(["dataset", "register", "notification"]);
const PR = new Map([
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

const liveServices = FLEET.map((id) => ({
  id,
  repo: `Azure/osdu-spi-${id}`,
  upstream: `osdu/platform/system/${id}`,
}));
const liveContext = createContext({
  fleet: fleetOf(liveServices),
  clock: { now: () => LIVE_NOW },
});

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Live template fixture is incomplete");
  return value;
}

function forkMainSha(service: string): string {
  return required(PR.get(service)).toString(16).padStart(40, "a");
}

function livePr(base: PrFact, repo: string, service: string, target: string): PrFact {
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

function capturedLiveFacts(): Facts {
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
      const merge = required(repo.pastPrs?.[0]);
      merge.mergedAt = "2026-12-09T19:00:00.000Z";
      const main = required(runsData[repoName]?.main[0]);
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
  return facts;
}

function liveModel(facts = capturedLiveFacts()) {
  return buildModel(facts, LIVE_NOW, {}, liveContext);
}

describe("effective template target", () => {
  test("the 2026-12-10 live capture resolves main +7 while main is +8", async () => {
    const { facts, reads, model } = await collectedLiveModel(capturedLiveFacts());
    const rollout = required(model.rollout);
    const review = rollout.forks.filter(({ stage }) => stage === "Review");
    const current = rollout.forks.filter(({ stage }) => stage === "Current");

    expect(rollout.target).toMatchObject({ label: "v2.0.0 +7" });
    expect(rollout.target.at).not.toBe(required(facts.github.data?.repos[TEMPLATE_REPO]?.head).at);
    expect(rollout.target.at).toBe(required(templateBase(facts)).at);
    expect(model.template.headLabel).toBe("v2.0.0 +8");
    expect(review).toHaveLength(14);
    expect(rollout.reviewNext).toHaveLength(14);
    expect(
      rollout.reviewNext.filter(({ position }) => position?.label === "v2.0.0 +6"),
    ).toHaveLength(1);
    expect(
      rollout.reviewNext.filter(({ position }) => position?.label !== "v2.0.0 +6"),
    ).toHaveLength(13);
    for (const [repoName, proof] of Object.entries(required(facts.template.data).proofs ?? {})) {
      const repo = required(facts.github.data?.repos[proof.repo]);
      expect(proof.baseSha, repoName).toBe(required(repo.head).sha);
      expect(proof.baseSha, repoName).not.toBe(repo.marker);
    }
    expect(
      rolloutProjection(rollout).rows.find(({ service }) => service === "secret")?.tag,
    ).toEqual({
      text: "from +6",
      reason: "Moves from v2.0.0 +6: reviewed on its own",
      off: false,
    });
    expect(rolloutProjection(rollout).target).toEqual({
      sha: rollout.target.sha,
      label: "v2.0.0 +7",
      at: rollout.target.at,
    });
    const withoutRollout = structuredClone(model);
    withoutRollout.rollout = undefined;
    expect(
      rolloutVisual({ model: withoutRollout, facts, context: liveContext })?.projection.target,
    ).toEqual({
      sha: rollout.target.sha,
      label: "v2.0.0 +7",
      at: rollout.target.at,
    });
    expect(current).toHaveLength(3);
    expect(model.template.verified).toBe(3);
    expect(current.every(({ note }) => note === "template only ahead")).toBe(true);
    expect(rollout.schedule.templateOpens).toBe(0);
    expect(rolloutMove(rollout).status).toEqual({ n: 14, word: "to do" });
    expect(rolloutVisual({ model, facts, context: liveContext })?.projection.batch.count).toBe(0);

    const briefing = buildBriefing(model, { state: "clear", problems: [] }, LIVE_NOW, liveContext);
    expect(model.queue.items.map(({ id }) => id)).toContain("template-pr:309");
    const owned = [...briefing.focus, ...briefing.rest].filter(({ id }) => id === "rollout");
    const lines = todayLines(model, owned, LIVE_NOW, liveContext, { facts });
    expect(todayCounts({ lines }).waiting).toBe(14);
    expect(lines.find((line) => line.id.includes("rollout"))?.status).toEqual([
      { n: 14, word: "to do" },
    ]);

    const afterMerge = structuredClone(facts);
    mergeReleasePr(afterMerge);
    const collectedAfterMerge = await collectedLiveModel(afterMerge);
    const merged = collectedAfterMerge.model.rollout;
    expect(merged).toMatchObject({
      target: {
        sha: rollout.target.sha,
        at: rollout.target.at,
        label: rollout.target.label,
      },
      merged: rollout.merged,
      schedule: { templateOpens: 0 },
    });
    expect(merged?.forks.filter(({ stage }) => stage === "Review")).toHaveLength(14);
    expect(merged?.forks.filter(({ stage }) => stage === "Current")).toHaveLength(3);
    expect(reads.template.length).toBeGreaterThan(0);
    expect(collectedAfterMerge.reads.template.length).toBeGreaterThan(0);
  });

  test("the collector proves a target when every fork marker is that target", async () => {
    const facts = capturedLiveFacts();
    const target = required(templateBase(facts));
    for (const service of FLEET) {
      const repo = required(facts.github.data?.repos[`Azure/osdu-spi-${service}`]);
      repo.marker = target.sha;
      repo.prs = [];
      repo.openPrs = 0;
    }
    const { model, reads } = await collectedLiveModel(facts);
    expect(model.template.target).toMatchObject({
      sha: target.sha,
      at: target.at,
      label: "v2.0.0 +7",
    });
    expect(model.template.rows).toHaveLength(17);
    expect(model.template.rows.every(({ behind }) => behind === 0)).toBe(true);
    expect(model.template.unmeasured).toBe(0);
    expect(
      reads.template.some(
        (record) =>
          record.object.startsWith(`files:repos/${TEMPLATE_REPO}/compare/`) &&
          record.object.endsWith(`...${target.sha}`),
      ),
    ).toBe(true);
  });

  test("the collector keeps the reaching target label after a release moves every PR head", async () => {
    const facts = capturedLiveFacts();
    const target = required(templateBase(facts));
    const baseRepo = required(facts.github.data?.repos["Azure/osdu-spi-legal"]);
    const base = required(baseRepo.marker);
    const basePr = required(baseRepo.prs.find((pr) => pr.head.startsWith("template-sync/")));
    for (const service of FLEET) {
      const repo = required(facts.github.data?.repos[`Azure/osdu-spi-${service}`]);
      repo.marker = base;
      repo.prs = [livePr(basePr, repo.repo, service, target.sha)];
      repo.openPrs = 1;
    }
    mergeReleasePr(facts);
    const head = required(required(facts.github.data?.repos[TEMPLATE_REPO]).head).sha;
    for (const service of FLEET) {
      const repo = required(facts.github.data?.repos[`Azure/osdu-spi-${service}`]);
      for (const pr of repo.prs) pr.headMarker = head;
    }

    const collected = await collectedLiveModel(facts);
    expect(collected.facts.template.data?.targets?.[target.sha]).toBe("v2.0.0 +7");
    expect(collected.model.template.target).toMatchObject({
      sha: target.sha,
      label: "v2.0.0 +7",
    });
  });

  test("the oldest fork marker is Current when every later commit is template-only", async () => {
    const facts = capturedLiveFacts();
    const marker = required(required(facts.github.data?.repos[TEMPLATE_REPO]).head).sha;
    for (const service of FLEET) {
      const repo = required(facts.github.data?.repos[`Azure/osdu-spi-${service}`]);
      repo.marker = marker;
      repo.prs = [];
      repo.openPrs = 0;
    }
    mergeReleasePr(facts);

    const { model } = await collectedLiveModel(facts);
    expect(model.template.target).toMatchObject({
      sha: marker,
      label: "v2.0.0 +8",
    });
    expect(model.template.rows.every(({ behind }) => behind === 0)).toBe(true);
    expect(model.rollout?.forks).toHaveLength(FLEET.length);
    expect(model.rollout?.forks.every(({ stage }) => stage === "Current")).toBe(true);
  });

  test.each([
    [
      "head history is missing",
      (facts: Facts) => {
        for (const compare of Object.values(required(facts.template.data).compares)) {
          compare.changes = compare.changes.slice(0, 1);
        }
      },
    ],
    [
      "the reaching commit's files are missing",
      (facts: Facts) => {
        const old = required(templateBase(facts));
        delete required(facts.template.data).files?.[old.sha];
      },
    ],
  ] as const)("the target is not read when %s", (_name, edit) => {
    const facts = capturedLiveFacts();
    edit(facts);
    expect(
      effectiveTemplateTarget(facts.github.data?.repos[TEMPLATE_REPO], facts.template.data).target,
    ).toBeUndefined();
  });

  test.each([
    ["retained", { failure: "offline", retainedFrom: LIVE_NOW.toISOString() }],
    [
      "capped",
      {
        completeness: {
          kind: "cut" as const,
          read: 1,
          total: 2,
          reason: "capped",
        },
      },
    ],
  ] as const)("a %s history read leaves the target open", (_name, update) => {
    const facts = capturedLiveFacts();
    const records = templateEvidence(facts).map((record) =>
      record.object.includes("/compare/") ? { ...record, ...update } : record,
    );
    expect(
      effectiveTemplateTarget(
        facts.github.data?.repos[TEMPLATE_REPO],
        facts.template.data,
        githubEvidence(facts),
        records,
      ).target,
    ).toBeUndefined();
  });

  test.each(["retained", "capped"] as const)(
    "a %s newer file read leaves the target open",
    (state) => {
      const facts = capturedLiveFacts();
      const head = required(facts.github.data?.repos[TEMPLATE_REPO]?.head).sha;
      const target = required(templateBase(facts));
      const records = templateEvidence(facts).map((record) =>
        record.object.endsWith(`${target.sha}...${head}`)
          ? state === "retained"
            ? {
                ...record,
                failure: "offline",
                retainedFrom: LIVE_NOW.toISOString(),
              }
            : {
                ...record,
                completeness: {
                  kind: "cut" as const,
                  read: 1,
                  total: 2,
                  reason: "capped",
                },
              }
          : record,
      );
      expect(
        effectiveTemplateTarget(
          facts.github.data?.repos[TEMPLATE_REPO],
          facts.template.data,
          githubEvidence(facts),
          records,
        ).target,
      ).toBeUndefined();
    },
  );

  test("a retained template head leaves the target not read", () => {
    const facts = capturedLiveFacts();
    const records = githubEvidence(facts).map((record) =>
      record.object === TEMPLATE_REPO
        ? {
            ...record,
            failure: "offline",
            retainedFrom: LIVE_NOW.toISOString(),
          }
        : record,
    );
    expect(
      effectiveTemplateTarget(
        facts.github.data?.repos[TEMPLATE_REPO],
        facts.template.data,
        records,
        templateEvidence(facts),
      ).target,
    ).toBeUndefined();

    const model = buildModel(facts, LIVE_NOW, { reads: { github: records } }, liveContext);
    const visual = rolloutVisual({ model, facts, context: liveContext });
    expect(visual?.projection.forks.every(({ stage }) => stage === "unread")).toBe(true);
    const projected = servicePages(facts, { github: records }, LIVE_NOW, liveContext);
    expect(projected.fleet.doors.find(({ id }) => id === "template")?.coverage).toMatchObject({
      read: false,
      complete: false,
    });
    const page = projected.views.get("dataset");
    expect(page?.cells.find(({ id }) => id === "template")).toMatchObject({
      value: "?",
      unread: true,
    });
  });

  test("equality and proved first-parent descent carry; labels and divergence do not", () => {
    const facts = capturedLiveFacts();
    const model = liveModel(facts);
    const target = required(model.template.target);
    const evidence = {
      target,
      history: model.template.history,
      ahead: model.template.ahead,
    };
    expect(templatePosition(evidence, target.sha)).toBe(0);
    expect(templatePosition(evidence, required(model.template.head).sha)).toBe(0);
    expect(templatePosition(evidence, "diverged")).toBeUndefined();

    const repo = required(facts.github.data?.repos["Azure/osdu-spi-partition"]);
    repo.marker = "diverged";
    required(facts.template.data).compares.diverged = {
      marker: "diverged",
      head: required(model.template.head).sha,
      label: "v9.9.9 +999",
      aheadBy: 0,
      shas: [],
      changes: [],
    };
    const pr = required(repo.prs[0]);
    pr.headMarker = "diverged-pr";
    required(facts.template.data).targets = {
      ...facts.template.data?.targets,
      "diverged-pr": "v9.9.9 +999",
    };
    const unread = required(liveModel(facts).rollout).forks.find(
      ({ service }) => service === "partition",
    );
    expect(unread).toMatchObject({
      stage: "Not read",
      carries: false,
      onTarget: false,
      unread: true,
    });
  });

  test.each(["unknown", "stale", "in-flight"] as const)(
    "a %s next-sync prediction cannot make a fork Current",
    (state) => {
      const facts = capturedLiveFacts();
      const repo = required(facts.github.data?.repos["Azure/osdu-spi-dataset"]);
      const evidence = required(facts.template.data?.syncs?.[repo.repo]);
      if (state === "unknown") delete facts.template.data?.syncs?.[repo.repo];
      else if (state === "stale") evidence.head = "old-template-head";
      else {
        const runs = required(facts.runs.data?.[repo.repo]);
        const run = structuredClone(required(runs.template[0]));
        runs.template.unshift({ ...run, id: run.id + 1, status: "in_progress" });
      }
      const fork = required(liveModel(facts).rollout).forks.find(
        ({ service }) => service === "dataset",
      );
      expect(fork?.stage).not.toBe("Current");
      expect(fork?.onTarget).toBe(false);
    },
  );

  test("a proved plant at zero behind opens and dispatches at the scheduled slot", () => {
    const facts = capturedLiveFacts();
    const repo = required(facts.github.data?.repos["Azure/osdu-spi-dataset"]);
    const evidence = required(facts.template.data?.syncs?.[repo.repo]);
    evidence.codeowners = true;
    const rollout = required(liveModel(facts).rollout);
    const fork = required(rollout.forks.find(({ service }) => service === "dataset"));
    expect(rollout.schedule.templateOpens).toBe(1);
    expect(rollout.schedule.templateOpeners).toEqual(["dataset"]);
    expect(fork).toMatchObject({
      stage: "Deliver",
      onTarget: false,
      unread: false,
    });
    expect(rollout.dispatchNext.map(({ service }) => service)).toContain("dataset");
  });

  test("a retained marker supplies neither Current nor a dispatch or due target", () => {
    const facts = capturedLiveFacts();
    const reads = githubEvidence(facts).map((record) =>
      record.object === "Azure/osdu-spi-dataset"
        ? {
            ...record,
            failure: "offline",
            retainedFrom: LIVE_NOW.toISOString(),
          }
        : record,
    );
    const model = buildModel(facts, LIVE_NOW, { reads: { github: reads } }, liveContext);
    const rollout = required(model.rollout);
    const fork = required(rollout.forks.find(({ service }) => service === "dataset"));
    expect(fork).toMatchObject({
      stage: "Not read",
      onTarget: false,
      unread: true,
    });
    expect(rollout.dispatchNext.map(({ service }) => service)).not.toContain("dataset");
    expect(rollout.schedule.templateOpeners).not.toContain("dataset");
  });

  test("absent PR coverage keeps an at-target marker out of Current", () => {
    const facts = capturedLiveFacts();
    const repo = required(facts.github.data?.repos["Azure/osdu-spi-dataset"]);
    repo.openPrs = 1;
    const fork = required(liveModel(facts).rollout).forks.find(
      ({ service }) => service === "dataset",
    );
    expect(fork).toMatchObject({
      stage: "Not read",
      onTarget: false,
      unread: true,
    });
  });
});

function proofRepo(path: string, service: string): boolean {
  return path.startsWith(`repos/Azure/osdu-spi-${service}/`);
}

function legalFrom(model: Awaited<ReturnType<typeof collectedLiveModel>>["model"]) {
  return required(required(model.rollout).forks.find(({ service }) => service === "legal"));
}

function pendingChecks(path: string, service: string) {
  if (!proofRepo(path, service) || !path.includes("/check-runs?")) return undefined;
  return {
    total_count: 2,
    check_runs: [
      {
        name: "Validation Summary",
        status: "IN_PROGRESS",
        conclusion: null,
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

describe("template review proof", () => {
  test("the passing row is conjunctive for review and merge", async () => {
    const review = await collectedLiveModel(capturedLiveFacts());
    expect(legalFrom(review.model).gates).toEqual(["needs review"]);
    expect(review.model.rollout?.reviewNext.map(({ service }) => service)).toContain("legal");

    const approvedFacts = capturedLiveFacts();
    const approved = required(
      required(required(approvedFacts.github.data).repos["Azure/osdu-spi-legal"]).prs.find(
        ({ number }) => number === 110,
      ),
    );
    approved.reviewDecision = "APPROVED";
    const merged = await collectedLiveModel(approvedFacts, (path) => {
      if (!proofRepo(path, "legal") || !path.includes("/reviews?")) return undefined;
      return [{ commit_id: approved.headSha, state: "APPROVED" }];
    });
    expect(merged.model.rollout?.mergeNext.map(({ service }) => service)).toContain("legal");

    const blocked = await collectedLiveModel(approvedFacts, (path) => {
      if (proofRepo(path, "legal") && path.includes("/pulls/") && !path.includes("/reviews"))
        return {
          head: { sha: approved.headSha },
          base: {
            sha: required(
              required(required(approvedFacts.github.data).repos["Azure/osdu-spi-legal"]).head,
            ).sha,
          },
          auto_merge: {},
        };
      if (proofRepo(path, "legal") && path.includes("/reviews?"))
        return [{ commit_id: approved.headSha, state: "APPROVED" }];
      return undefined;
    });
    expect(legalFrom(blocked.model).gates).toContain("auto-merge on");
    expect(blocked.model.rollout?.mergeNext.map(({ service }) => service)).not.toContain("legal");
  });

  test("crs-catalog's dependabot re-render is an own diff and off the review list", async () => {
    const facts = capturedLiveFacts();
    const repo = required(facts.github.data?.repos["Azure/osdu-spi-crs-catalog"]);
    const pr = required(repo.prs.find(({ head }) => head.startsWith("template-sync/")));
    const collected = await collectedLiveModel(facts, (path) => {
      if (
        proofRepo(path, "crs-catalog") &&
        path.includes(`/compare/${required(repo.head).sha}...${pr.headSha}`)
      ) {
        return {
          merge_base_commit: { sha: required(repo.head).sha },
          files: [
            {
              filename: ".github/template-workflows/sync.yml",
              status: "modified",
            },
            { filename: ".github/dependabot.yml", status: "added" },
          ],
        };
      }
      if (proofRepo(path, "crs-catalog") && path.includes(`/git/trees/${pr.headSha}?`)) {
        return {
          truncated: false,
          tree: [
            {
              path: ".github/template-workflows/sync.yml",
              type: "blob",
              sha: "sync-after",
            },
            {
              path: ".github/dependabot.yml",
              type: "blob",
              sha: "dependabot-after",
            },
          ],
        };
      }
      return undefined;
    });
    const crs = required(
      collected.model.rollout?.forks.find(({ service }) => service === "crs-catalog"),
    );
    expect(crs.gates).toEqual(expect.arrayContaining(["needs review", "own diff"]));
    expect(crs.gateReasons?.["own diff"]).toBe("also re-renders .github/dependabot.yml");
    expect(collected.model.rollout?.reviewNext.map(({ service }) => service)).not.toContain(
      "crs-catalog",
    );
    expect(
      rolloutProjection(required(collected.model.rollout)).rows.find(
        ({ service }) => service === "crs-catalog",
      )?.tag,
    ).toMatchObject({
      text: "own diff",
      reason: "also re-renders .github/dependabot.yml",
      off: true,
    });
  });

  test.each(["unread", "capped"] as const)(
    "an %s PR delta leaves its group not read, never mismatched",
    async (state) => {
      const facts = capturedLiveFacts();
      const marker = required(required(facts.github.data).repos["Azure/osdu-spi-legal"]?.head).sha;
      const collected = await collectedLiveModel(facts, (path) => {
        if (!proofRepo(path, "legal") || !path.includes("/compare/")) return undefined;
        return state === "unread"
          ? new Error("files offline")
          : {
              merge_base_commit: {
                sha: marker,
              },
              files: Array.from({ length: 300 }, (_, i) => ({
                filename: `file-${i}`,
                status: "modified",
              })),
            };
      });
      const legal = legalFrom(collected.model);
      expect(legal.gates).toContain("not read");
      expect(legal.gates).not.toContain("own diff");
      expect(collected.model.rollout?.reviewNext).not.toContainEqual(legal);
    },
  );

  test.each([
    ["not read", () => new Error("rules offline"), "rules not read"],
    [
      "not strict",
      () => [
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
            strict_required_status_checks_policy: false,
            required_status_checks: [
              { context: "Validation Summary", integration_id: 101 },
              { context: "CodeQL", integration_id: 202 },
            ],
          },
        },
      ],
      "not strict",
    ],
    [
      "unsafe",
      () => [
        {
          type: "pull_request",
          parameters: {
            require_code_owner_review: false,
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
      ],
      "rules not safe",
    ],
  ] as const)("rules %s keeps the PR off review", async (_name, answer, gate) => {
    const collected = await collectedLiveModel(capturedLiveFacts(), (path) =>
      proofRepo(path, "legal") && path.includes("/rules/branches/") ? answer() : undefined,
    );
    expect(legalFrom(collected.model).gates).toContain(gate);
  });

  test("retained rules are not current proof", async () => {
    const facts = capturedLiveFacts();
    const good = await collectedLiveModel(facts);
    const failed = await collectedLiveModel(
      facts,
      (path) =>
        proofRepo(path, "legal") && path.includes("/rules/branches/")
          ? new Error("rules offline again")
          : undefined,
      good.templateRead,
    );
    expect(legalFrom(failed.model).gates).toContain("rules not read");
    expect(
      failed.reads.template.find(
        (record) =>
          record.object.includes("osdu-spi-legal") && record.object.endsWith(":rules:main"),
      ),
    ).toMatchObject({
      failure: expect.stringContaining("rules offline again"),
      retainedFrom: LIVE_NOW.toISOString(),
    });
  });

  test.each([
    ["auto-merge on", { auto_merge: { enabled_at: LIVE_NOW.toISOString() } }, "auto-merge on"],
    ["auto-merge unread", {}, "not read"],
  ] as const)("%s stays off the review list", async (_name, update, gate) => {
    const facts = capturedLiveFacts();
    const repo = required(facts.github.data?.repos["Azure/osdu-spi-legal"]);
    const pr = required(repo.prs.find(({ head }) => head.startsWith("template-sync/")));
    const collected = await collectedLiveModel(facts, (path) => {
      if (!proofRepo(path, "legal") || !path.endsWith(`/pulls/${pr.number}`)) return undefined;
      return { head: { sha: pr.headSha }, base: { sha: required(repo.head).sha }, ...update };
    });
    expect(legalFrom(collected.model).gates).toContain(gate);
    expect(collected.model.rollout?.reviewNext.map(({ service }) => service)).not.toContain(
      "legal",
    );
  });

  test.each([
    ["wrong author", { author: "human" }, "not the sync branch"],
    ["wrong branch", { head: "feature/not-template-sync" }, "not the sync branch"],
  ] as const)("%s stays off review", async (_name, update, gate) => {
    const facts = capturedLiveFacts();
    const pr = required(
      required(required(facts.github.data).repos["Azure/osdu-spi-legal"]).prs.find(({ head }) =>
        head.startsWith("template-sync/"),
      ),
    );
    Object.assign(pr, update);
    const collected = await collectedLiveModel(facts);
    expect(legalFrom(collected.model).gates).toContain(gate);
  });

  test("unread author or branch is not treated as automation", async () => {
    const collected = await collectedLiveModel(capturedLiveFacts());
    const records = collected.reads.github.map((record) =>
      record.object === "Azure/osdu-spi-legal"
        ? { ...record, failure: "repo offline", retainedFrom: LIVE_NOW.toISOString() }
        : record,
    );
    const model = buildModel(
      collected.facts,
      LIVE_NOW,
      { reads: { ...collected.reads, github: records } },
      liveContext,
    );
    expect(legalFrom(model).gates).toContain("not read");
  });

  test.each(["unread", "capped", "pending", "wrong source"] as const)(
    "required checks that are %s stay off review",
    async (state) => {
      const collected = await collectedLiveModel(capturedLiveFacts(), (path) => {
        if (!proofRepo(path, "legal") || !path.includes("/check-runs?")) return undefined;
        if (state === "unread") return new Error("checks offline");
        const runs =
          state === "pending"
            ? [
                {
                  name: "Validation Summary",
                  status: "IN_PROGRESS",
                  conclusion: null,
                  app: { id: 101 },
                },
                {
                  name: "CodeQL",
                  status: "COMPLETED",
                  conclusion: "SUCCESS",
                  app: { id: 202 },
                },
              ]
            : [
                {
                  name: "Validation Summary",
                  status: "completed",
                  conclusion: "success",
                  app: { id: state === "wrong source" ? 999 : 101 },
                },
                {
                  name: "CodeQL",
                  status: "completed",
                  conclusion: "success",
                  app: { id: 202 },
                },
              ];
        return { total_count: state === "capped" ? 101 : runs.length, check_runs: runs };
      });
      expect(legalFrom(collected.model).gates).toContain(
        state === "unread" || state === "capped" ? "checks not read" : "checks not green",
      );
    },
  );

  test("a push clears approval, keeps the proof stale while checks run, then returns to review", async () => {
    const facts = capturedLiveFacts();
    const repo = required(facts.github.data?.repos["Azure/osdu-spi-legal"]);
    const pr = required(repo.prs.find(({ head }) => head.startsWith("template-sync/")));
    const oldHead = pr.headSha;
    pr.reviewDecision = "APPROVED";
    const approved = await collectedLiveModel(facts, (path) =>
      proofRepo(path, "legal") && path.includes("/reviews?")
        ? [{ commit_id: oldHead, state: "APPROVED" }]
        : undefined,
    );
    expect(approved.model.rollout?.mergeNext.map(({ service }) => service)).toContain("legal");

    const pushed = capturedLiveFacts();
    const pushedRepo = required(pushed.github.data?.repos["Azure/osdu-spi-legal"]);
    const pushedPr = required(pushedRepo.prs.find(({ head }) => head.startsWith("template-sync/")));
    pushedPr.headSha = "new-head".padEnd(40, "0");
    pushedPr.reviewDecision = "REVIEW_REQUIRED";
    const pending = await collectedLiveModel(
      pushed,
      (path) =>
        pendingChecks(path, "legal") ??
        (proofRepo(path, "legal") && path.includes("/reviews?")
          ? [{ commit_id: oldHead, state: "APPROVED" }]
          : undefined),
      approved.templateRead,
    );
    expect(legalFrom(pending.model).gates).toEqual(
      expect.arrayContaining(["needs review", "checks not green"]),
    );
    expect(pending.model.rollout?.reviewNext.map(({ service }) => service)).not.toContain("legal");

    const restored = await collectedLiveModel(
      pushed,
      (path) =>
        proofRepo(path, "legal") && path.includes("/reviews?")
          ? [{ commit_id: oldHead, state: "APPROVED" }]
          : undefined,
      pending.templateRead,
    );
    expect(legalFrom(restored.model).gates).toEqual(["needs review"]);
    expect(restored.model.rollout?.reviewNext.map(({ service }) => service)).toContain("legal");
  });

  test.each(["head", "base", "merge base"] as const)(
    "a moved %s is stale until the next read",
    async (part) => {
      const facts = capturedLiveFacts();
      const repo = required(facts.github.data?.repos["Azure/osdu-spi-legal"]);
      const pr = required(repo.prs.find(({ head }) => head.startsWith("template-sync/")));
      const collected = await collectedLiveModel(facts, (path) => {
        if (!proofRepo(path, "legal")) return undefined;
        if (path.endsWith(`/pulls/${pr.number}`)) {
          return {
            head: { sha: part === "head" ? "old-head".padEnd(40, "0") : pr.headSha },
            base: {
              sha: part === "base" ? "old-base".padEnd(40, "0") : required(repo.head).sha,
            },
            auto_merge: null,
          };
        }
        if (
          part === "merge base" &&
          path.includes(`/compare/${required(repo.head).sha}...${pr.headSha}`)
        ) {
          return {
            merge_base_commit: { sha: "old-merge-base".padEnd(40, "0") },
            files: [
              {
                filename: ".github/template-workflows/sync.yml",
                status: "modified",
              },
            ],
          };
        }
        return undefined;
      });
      expect(legalFrom(collected.model).gates).toContain("stale");
    },
  );

  test("an operator without a proved code-owner membership keeps the list and links for a code owner", async () => {
    const collected = await collectedLiveModel(capturedLiveFacts(), (path) =>
      proofRepo(path, "legal") && path.includes("/contents/.github/CODEOWNERS")
        ? { text: "* @someone-else\n" }
        : undefined,
    );
    expect(collected.model.rollout?.reviewNext).toHaveLength(14);
    expect(rolloutMove(required(collected.model.rollout)).headline).toContain(
      "A code owner approves",
    );
    expect(rolloutMove(required(collected.model.rollout)).forks).toContain("legal");
    expect(legalFrom(collected.model).pr?.url).toBe(
      "https://github.com/Azure/osdu-spi-legal/pull/110",
    );
    expect(rolloutProjection(required(collected.model.rollout)).move.links).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: "secret #35 files" })]),
    );
  });

  test("a missing proofs record keeps carrying PRs unread and off review", async () => {
    const collected = await collectedLiveModel(capturedLiveFacts());
    delete required(collected.facts.template.data).proofs;
    const model = buildModel(collected.facts, LIVE_NOW, { reads: collected.reads }, liveContext);
    expect(legalFrom(model).gates).toContain("not read");
    expect(model.rollout?.reviewNext.map(({ service }) => service)).not.toContain("legal");
  });

  test("an equal review-position count admits neither singleton", async () => {
    const facts = capturedLiveFacts();
    const approved = new Map<string, string>();
    const services = FLEET.filter((service) => !CURRENT.has(service) && service !== "secret").slice(
      0,
      12,
    );
    for (const service of services) {
      const repo = required(facts.github.data?.repos[`Azure/osdu-spi-${service}`]);
      const pr = required(repo.prs.find(({ head }) => head.startsWith("template-sync/")));
      pr.reviewDecision = "APPROVED";
      approved.set(repo.repo, pr.headSha);
    }
    const collected = await collectedLiveModel(facts, (path) => {
      if (!path.includes("/reviews?")) return undefined;
      const repo = /^repos\/(Azure\/osdu-spi-[^/]+)\//.exec(path)?.[1];
      const head = repo ? approved.get(repo) : undefined;
      return head ? [{ commit_id: head, state: "APPROVED" }] : undefined;
    });
    const rollout = required(collected.model.rollout);
    expect(rollout.reviewPosition).toBeUndefined();
    expect(rollout.reviewNext.map(({ service }) => service)).not.toEqual(
      expect.arrayContaining(["secret", "crs-conversion"]),
    );
    expect(
      rolloutProjection(rollout).rows.find(({ service }) => service === "secret")?.tag,
    ).toMatchObject({ text: "not read" });
  });

  test("approved forks do not keep the review position ahead of another marker", async () => {
    const facts = capturedLiveFacts();
    const approved = new Map<string, string>();
    for (const service of FLEET.filter(
      (service) => !CURRENT.has(service) && service !== "secret",
    )) {
      const repo = required(facts.github.data?.repos[`Azure/osdu-spi-${service}`]);
      const pr = required(repo.prs.find(({ head }) => head.startsWith("template-sync/")));
      pr.reviewDecision = "APPROVED";
      approved.set(repo.repo, pr.headSha);
    }
    const collected = await collectedLiveModel(facts, (path) => {
      if (!path.includes("/reviews?")) return undefined;
      const repo = /^repos\/(Azure\/osdu-spi-[^/]+)\//.exec(path)?.[1];
      const head = repo ? approved.get(repo) : undefined;
      return head ? [{ commit_id: head, state: "APPROVED" }] : undefined;
    });
    const rollout = required(collected.model.rollout);
    expect(rollout.reviewPosition?.marker).toBe(
      required(facts.github.data?.repos["Azure/osdu-spi-secret"]).marker,
    );
    expect(rollout.forks.find(({ service }) => service === "secret")?.gates).toContain("not read");
    expect(rollout.reviewNext.map(({ service }) => service)).not.toContain("secret");
  });

  test("an amber gate outranks a from-marker tag, which outranks a quiet unread tag", async () => {
    const facts = capturedLiveFacts();
    const secret = required(
      required(required(facts.github.data).repos["Azure/osdu-spi-secret"]).prs.find(({ head }) =>
        head.startsWith("template-sync/"),
      ),
    );
    secret.draft = true;
    const draft = rolloutProjection(required((await collectedLiveModel(facts)).model.rollout));
    expect(draft.rows.find(({ service }) => service === "secret")?.tag?.text).toBe("draft");

    secret.draft = false;
    const unread = rolloutProjection(
      required(
        (
          await collectedLiveModel(facts, (path) =>
            proofRepo(path, "secret") && path.includes("/compare/")
              ? new Error("delta offline")
              : undefined,
          )
        ).model.rollout,
      ),
    );
    expect(unread.rows.find(({ service }) => service === "secret")?.tag?.text).toBe("from +6");
  });
});

function templateBase(facts: Facts) {
  const current = required(facts.github.data?.repos[TEMPLATE_REPO]?.head);
  return Object.values(required(facts.template.data).compares)
    .flatMap(({ changes }) => changes)
    .find(({ sha }) => sha !== current.sha);
}

function githubEvidence(facts: Facts) {
  return Object.keys(required(facts.github.data).repos).map((repo) => ({
    source: "github",
    object: repo,
    observedAt: LIVE_NOW.toISOString(),
    completeness: { kind: "complete" as const },
  }));
}

function templateEvidence(facts: Facts) {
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

function mergeReleasePr(facts: Facts) {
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

type ProofRoute = (path: string) => unknown;
type TemplateRead = Awaited<ReturnType<typeof readTemplate>>;

async function collectedLiveModel(input: Facts, proofRoute?: ProofRoute, previous?: TemplateRead) {
  const facts = structuredClone(input);
  const github = required(facts.github.data);
  const exec = liveCollectorExec(facts, proofRoute);
  const result = await readTemplate(
    liveContext,
    new Gh(exec),
    github.repos,
    previous?.state,
    previous,
  );
  const { state: _state, reads, ...data } = result;
  facts.template = { ...facts.template, data };
  delete facts.template.error;
  const evidence = { github: githubEvidence(facts), template: reads };
  return {
    facts,
    reads: evidence,
    model: buildModel(facts, LIVE_NOW, { reads: evidence }, liveContext),
    templateRead: result,
  };
}

function liveCollectorExec(facts: Facts, proofRoute?: ProofRoute): Exec {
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
          tree: [
            {
              path: ".github/template-workflows/sync.yml",
              type: "blob",
              sha: "sync-before",
            },
          ],
        };
      }
      const isHead = pr?.headSha === sha;
      return {
        truncated: false,
        tree: [
          {
            path: ".github/template-workflows/sync.yml",
            type: "blob",
            sha: isHead ? "sync-after" : "sync-before",
          },
        ],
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
        files: [
          {
            filename: ".github/template-workflows/sync.yml",
            status: "modified",
          },
        ],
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
