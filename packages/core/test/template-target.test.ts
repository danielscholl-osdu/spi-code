// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { todayCounts } from "@spi-code/contracts";
import { describe, expect, test } from "vitest";
import { buildBriefing } from "../src/brief/index.js";
import { todayLines } from "../src/brief/lines.js";
import { rolloutVisual } from "../src/brief/place-visuals.js";
import { rolloutMove } from "../src/brief/rollout.js";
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
      sha: `${service}-head`.padEnd(40, "0"),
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

async function collectedLiveModel(input: Facts) {
  const facts = structuredClone(input);
  const github = required(facts.github.data);
  const exec = liveCollectorExec(facts);
  const result = await readTemplate(liveContext, new Gh(exec), github.repos);
  const { state: _state, reads, ...data } = result;
  facts.template = { ...facts.template, data };
  delete facts.template.error;
  const evidence = { github: githubEvidence(facts), template: reads };
  return {
    facts,
    reads: evidence,
    model: buildModel(facts, LIVE_NOW, { reads: evidence }, liveContext),
  };
}

function liveCollectorExec(facts: Facts): Exec {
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
    if (path.includes("/tags?")) return tags;
    if (path.includes(".github/sync-config.json")) return source.synced ?? { dirs: [], files: [] };
    if (path.includes("/git/trees/")) {
      return {
        truncated: false,
        paths: [".github/CODEOWNERS", "NOTICE-OSDU-SPI"],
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
    runJSON: async <T>(_cmd: string, args: string[]) => ({
      ok: true,
      data: route(args[1] ?? "") as T,
    }),
    runText: async (_cmd, args) => {
      const path = args[2] ?? "";
      return { ok: true, data: JSON.stringify(route(path)) };
    },
  };
}
