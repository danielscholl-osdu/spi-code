// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { bindingSchema } from "../src/act/verbs.js";
import { buildBriefing } from "../src/brief/index.js";
import { rolloutVisual } from "../src/brief/place-visuals.js";
import { builtInFleet, fleetOf, TEMPLATE_REPO } from "../src/config.js";
import { createContext } from "../src/context.js";
import type { ReadRecord } from "../src/evidence/index.js";
import { emptyFacts, type Facts } from "../src/facts.js";
import { factsSchema } from "../src/facts-schema.js";
import { rolloutActionItems } from "../src/inspect/actions.js";
import { buildModel } from "../src/model/index.js";
import { verifiedForks } from "../src/model/verified.js";
import { type EngineeringItem, engineeringReading } from "../src/readings/engineering.js";
import { internalNames, NOT_READ, readingText, wordCount } from "../src/readings/index.js";
import sweep from "./fixtures/upstream-1106.json";
import sweepReads from "./fixtures/upstream-1106-reads.json";

const context = createContext({
  fleet: fleetOf(
    builtInFleet(fileURLToPath(new URL("./fixtures/upstream-services.json", import.meta.url))),
  ),
});
const now = new Date(sweep.sweep.at);
const facts = (): Facts => factsSchema.parse({ ...emptyFacts(), ...structuredClone(sweep) });

function fixture(edit?: (facts: Facts) => void) {
  const f = facts();
  edit?.(f);
  const model = buildModel(f, now, {}, context);
  const briefing = buildBriefing(model, { state: "clear", problems: [] }, now, context);
  const items = [...briefing.focus, ...briefing.rest];
  return { model, items, reads: {} };
}

function withoutTemplatePrs(f: Facts) {
  for (const repo of Object.values(f.github.data?.repos ?? {})) {
    repo.prs = repo.prs.filter((pr) => !pr.head.startsWith("template-sync/"));
    repo.openPrs = repo.prs.length;
  }
}

// Moves a recorded fork onto the template head through a merged template PR, with one main run
// after the merge.
function adopt(f: Facts, name: string, status: "in_progress" | "completed", conclusion?: string) {
  const repo = f.github.data?.repos[name];
  const template = f.template.data;
  const target = f.github.data?.repos[TEMPLATE_REPO]?.head;
  const runs = f.runs.data?.[name];
  const previous = repo?.marker && template?.compares[repo.marker];
  const run = runs?.main[0];
  if (!repo || !template || !target || !runs || !previous || !run)
    throw new Error("Missing merge fixture");
  template.compares[target.sha] = {
    ...previous,
    marker: target.sha,
    aheadBy: 0,
    shas: [],
    changes: [],
  };
  repo.marker = target.sha;
  repo.prs = repo.prs.filter((pr) => !pr.head.startsWith("template-sync/"));
  repo.openPrs = repo.prs.length;
  repo.pastPrs = [
    {
      number: 999,
      title: "Template sync",
      url: `${repo.repo}/pull/999`,
      head: "template-sync/main",
      base: "main",
      createdAt: "2026-11-06T12:00:00Z",
      mergedAt: "2026-11-06T12:01:00Z",
      mergeSha: run.sha,
    },
  ];
  runs.main = [{ ...run, status, conclusion, createdAt: "2026-11-06T12:02:00Z" }];
  return runs;
}

describe("Template reading", () => {
  function currentReads(f: Facts): NonNullable<Parameters<typeof rolloutVisual>[0]["reads"]> {
    const repos = Object.keys(f.github.data?.repos ?? {});
    const compares = Object.values(f.template.data?.compares ?? {});
    return {
      github: repos.map((repo) => ({
        source: "github",
        object: repo,
        observedAt: now.toISOString(),
        completeness: { kind: "complete" },
      })),
      template: compares.map((compare) => ({
        source: TEMPLATE_REPO,
        object: `repos/${TEMPLATE_REPO}/compare/${compare.marker}...${compare.head}`,
        observedAt: now.toISOString(),
        completeness: { kind: "complete" },
      })),
      runs: Object.keys(f.runs.data ?? {}).map((repo) => ({
        source: repo,
        object: "fork-runs",
        observedAt: now.toISOString(),
        completeness: { kind: "complete" },
      })),
    };
  }

  it("projects fork positions, stages and the paced Sync all forks batch", () => {
    const f = facts();
    withoutTemplatePrs(f);
    const rows = buildModel(f, now, {}, context).template.rows;
    const head = f.github.data?.repos[TEMPLATE_REPO]?.head?.sha;
    const samples = rows.slice(0, 5);
    if (!head || samples.length !== 5) throw new Error("Missing rollout fixture");
    const distances = [0, 2, 5, 2, 3];
    for (const [index, row] of samples.entries()) {
      const compare = row.marker && f.template.data?.compares[row.marker];
      if (!compare) throw new Error(`Missing ${row.service} compare`);
      const marker = `marker-${index}`;
      const repo = f.github.data?.repos[row.repo];
      if (!repo || !f.template.data) throw new Error(`Missing ${row.service} repo`);
      repo.marker = marker;
      f.template.data.compares[marker] = {
        ...compare,
        marker,
        head,
        aheadBy: distances[index] ?? 0,
      };
    }
    const repo = f.github.data?.repos[samples[4]?.repo ?? ""];
    if (repo) repo.marker = undefined;
    const built = buildModel(f, now, {}, context);
    const model = {
      ...built,
      lanes: { ...built.lanes, cap: 1, inflight: [] },
    };
    const visual = rolloutVisual({ model, facts: f, reads: currentReads(f), context });
    const projection = visual?.projection;
    if (!projection) throw new Error("Missing Template projection");

    expect(projection.forks.slice(0, 4).map(({ behind }) => behind)).toEqual([0, 2, 5, 2]);
    expect(projection.forks[4]).toMatchObject({ stage: "unread", nextBatch: false });
    expect(projection.forks[4]?.adopted).toBeUndefined();
    expect(
      projection.groups.filter((group) => group.behind === 2).map((group) => group.adopted),
    ).toHaveLength(2);
    expect(projection.batch).toMatchObject({
      state: "ready",
      verb: "sync-template",
      count: 1,
      targets: [samples[1]?.service],
      excludedUnread: 1,
      unreadTargets: 0,
    });
    expect(projection.batch.label).toBe(`Sync all forks · ${samples[1]?.service} · 10 wait`);
    expect(
      projection.forks.filter(({ nextBatch }) => nextBatch).map(({ service }) => service),
    ).toEqual([samples[1]?.service]);
    expect(projection.forks.find(({ service }) => service === samples[2]?.service)?.stage).toBe(
      "waiting",
    );
    const disabled = rolloutVisual({
      model: { ...model, sweptAt: undefined },
      facts: f,
      reads: currentReads(f),
      context,
    })?.projection.batch;
    expect(disabled).toMatchObject({
      state: "held",
      label: projection.batch.label,
      count: 1,
      targets: [samples[1]?.service],
      reason: "no sweep has read GitHub yet",
    });
  });

  it("keeps the action's unread targets in the enabled batch", () => {
    const f = facts();
    withoutTemplatePrs(f);
    const model = buildModel(f, now, {}, context);
    const [action] = rolloutActionItems(model, context);
    const binding = bindingSchema.parse(action?.binding);
    expect(action?.label).toBe("Sync all forks · 13");
    expect(action?.disabled).toBeUndefined();
    expect(binding.targets).toHaveLength(13);

    const retained = currentReads(f);
    retained.template = retained.template?.map((read) => ({
      ...read,
      failure: "offline",
      retainedFrom: read.observedAt,
    }));
    const projection = rolloutVisual({
      model,
      facts: f,
      reads: retained,
      context,
    })?.projection;
    expect(projection?.batch).toMatchObject({
      state: "ready",
      verb: "sync-template",
      label: "Sync all forks · 13",
      count: 13,
      targets: model.template.rows.map(({ service }) => service),
      unreadTargets: 13,
      excludedUnread: 0,
    });
    expect(projection?.forks).toHaveLength(13);
    expect(projection?.forks.every(({ stage }) => stage === "unread")).toBe(true);
    expect(projection?.forks.every(({ nextBatch }) => nextBatch)).toBe(true);
  });

  it("keeps a retained or failed position unread and only calls older targets proved by a marker", () => {
    const f = facts();
    const before = buildModel(f, now, {}, context);
    const row = before.template.rows.find((candidate) => candidate.pr);
    if (!row?.marker || !row.pr) throw new Error("Missing PR fixture");
    const retained = currentReads(f);
    retained.github = retained.github?.map((read) =>
      read.object === row.repo
        ? { ...read, failure: "offline", retainedFrom: read.observedAt }
        : read,
    );
    const unread = rolloutVisual({
      model: before,
      facts: f,
      reads: retained,
    })?.projection?.forks.find((candidate) => candidate.service === row.service);
    expect(unread).toMatchObject({
      stage: "unread",
      adopted: row.marker,
      detail: "template position not read",
    });
    expect(unread?.behind).toBeUndefined();
    const retainedGroup = rolloutVisual({
      model: before,
      facts: f,
      reads: retained,
    })?.projection.groups.find(({ adopted }) => adopted === row.marker);
    expect(retainedGroup?.services).toContain(row.service);

    const capped = currentReads(f);
    capped.template = capped.template?.map((read) =>
      read.object.endsWith(`...${f.github.data?.repos[TEMPLATE_REPO]?.head?.sha}`) &&
      read.object.includes(row.marker as string)
        ? {
            ...read,
            completeness: {
              kind: "cut",
              read: 1,
              total: 3,
              reason: "Template commit page limit",
            },
          }
        : read,
    );
    expect(
      rolloutVisual({ model: before, facts: f, reads: capped })?.projection.forks.find(
        (candidate) => candidate.service === row.service,
      )?.behind,
    ).toBe(row.behind);
    capped.github = capped.github?.map((read) =>
      read.object === row.repo
        ? { ...read, completeness: { kind: "cut", read: 1, total: 2, reason: "repository list" } }
        : read,
    );
    expect(
      rolloutVisual({ model: before, facts: f, reads: capped })?.projection.forks.find(
        (candidate) => candidate.service === row.service,
      )?.stage,
    ).toBe("unread");
    expect(
      rolloutVisual({ model: before, facts: f, reads: capped })?.projection.forks.find(
        (candidate) => candidate.service === row.service,
      ),
    ).toMatchObject({ adopted: row.marker, detail: "template position not read" });
    expect(
      rolloutVisual({ model: before, facts: f, reads: capped })?.projection.groups.find(
        ({ adopted }) => adopted === row.marker,
      )?.services,
    ).toContain(row.service);

    const compareHead = f.github.data?.repos[TEMPLATE_REPO]?.head?.sha;
    const pr = f.github.data?.repos[row.repo]?.prs.find(
      (candidate) => candidate.number === row.pr?.number,
    );
    if (!compareHead || !pr) throw new Error("Missing PR target fixture");
    pr.headMarker = undefined;
    const targetUnread = buildModel(f, now, {}, context);
    expect(
      rolloutVisual({
        model: targetUnread,
        facts: f,
        reads: currentReads(f),
      })?.projection?.forks.find((candidate) => candidate.service === row.service)?.prTarget,
    ).toBe("unread");
    pr.headMarker = row.marker;
    const older = buildModel(f, now, {}, context);
    expect(
      rolloutVisual({ model: older, facts: f, reads: currentReads(f) })?.projection?.forks.find(
        (candidate) => candidate.service === row.service,
      )?.prTarget,
    ).toBe("older");
  });

  it("names every explicit rollout stage without upgrading retained verification", () => {
    const checkingFacts = facts();
    const checkingModel = buildModel(checkingFacts, now, {}, context);
    const checking = rolloutVisual({
      model: checkingModel,
      facts: checkingFacts,
      reads: currentReads(checkingFacts),
    })?.projection.forks.find((fork) => fork.stage === "pr-open" || fork.stage === "checking");
    expect(checking?.stage).toMatch(/^(pr-open|checking)$/);

    const dispatchingFacts = facts();
    const repo = context.fleet.forks[0]?.repo;
    const runs = repo ? dispatchingFacts.runs.data?.[repo] : undefined;
    const run = runs?.template[0];
    if (!runs || !run) throw new Error("Missing dispatch fixture");
    runs.template.unshift({
      ...run,
      id: run.id + 1,
      status: "in_progress",
      conclusion: undefined,
    });
    const dispatchingModel = buildModel(dispatchingFacts, now, {}, context);
    expect(
      rolloutVisual({
        model: dispatchingModel,
        facts: dispatchingFacts,
        reads: currentReads(dispatchingFacts),
      })?.projection.forks[0]?.stage,
    ).toBe("dispatching");

    const stage = (status: "in_progress" | "completed", conclusion?: "failure" | "success") => {
      const f = facts();
      adopt(f, "Azure/osdu-spi-partition", status, conclusion);
      const model = buildModel(f, now, {}, context);
      return rolloutVisual({ model, facts: f, reads: currentReads(f) })?.projection.forks.find(
        (fork) => fork.service === "partition",
      )?.stage;
    };
    expect(stage("in_progress")).toBe("merged-verifying");
    expect(stage("completed", "failure")).toBe("failed");
    expect(stage("completed", "success")).toBe("verified");

    const verifiedFacts = facts();
    adopt(verifiedFacts, "Azure/osdu-spi-partition", "completed", "success");
    const verifiedModel = buildModel(verifiedFacts, now, {}, context);
    const unreadRuns = currentReads(verifiedFacts);
    unreadRuns.runs = unreadRuns.runs?.map((read) =>
      read.source === "Azure/osdu-spi-partition"
        ? { ...read, failure: "offline", retainedFrom: read.observedAt }
        : read,
    );
    expect(
      rolloutVisual({
        model: verifiedModel,
        facts: verifiedFacts,
        reads: unreadRuns,
      })?.projection.forks.find(({ service }) => service === "partition")?.stage,
    ).not.toBe("verified");

    const unreadHead = currentReads(verifiedFacts);
    unreadHead.github = unreadHead.github?.map((read) =>
      read.object === TEMPLATE_REPO
        ? {
            ...read,
            completeness: { kind: "cut", read: 1, total: 2, reason: "head page limit" },
          }
        : read,
    );
    expect(
      rolloutVisual({
        model: verifiedModel,
        facts: verifiedFacts,
        reads: unreadHead,
      })?.projection.forks.find(({ service }) => service === "partition"),
    ).toMatchObject({
      stage: "unread",
      adopted: verifiedModel.template.rows.find(({ service }) => service === "partition")?.marker,
    });
  });

  it("does not infer a target from only template-only or unread file evidence", () => {
    const currentFacts = facts();
    withoutTemplatePrs(currentFacts);
    const head = currentFacts.github.data?.repos[TEMPLATE_REPO]?.head?.sha;
    if (!head || !currentFacts.template.data?.files)
      throw new Error("Missing template file fixture");
    currentFacts.template.data.files[head] = ["docs/template-only.md"];
    const currentModel = buildModel(currentFacts, now, {}, context);
    expect(currentModel.rollout).toBeUndefined();
    const current = rolloutVisual({
      model: currentModel,
      facts: currentFacts,
      reads: currentReads(currentFacts),
      context,
    })?.projection;
    expect(current?.forks.every(({ stage }) => stage === "unread")).toBe(true);
    expect(current).toMatchObject({
      status: { state: "not-read" },
      head: { tag: "v1.4.0", ahead: 80 },
    });
    expect(current?.batch).toMatchObject({ count: 0 });

    const unknownFacts = facts();
    withoutTemplatePrs(unknownFacts);
    if (!unknownFacts.template.data?.files || !head)
      throw new Error("Missing template file fixture");
    delete unknownFacts.template.data.files[head];
    const unknownModel = buildModel(unknownFacts, now, {}, context);
    const unknown = rolloutVisual({
      model: unknownModel,
      facts: unknownFacts,
      reads: currentReads(unknownFacts),
      context,
    })?.projection;
    expect(unknown?.forks.every(({ stage }) => stage === "unread")).toBe(true);
    expect(unknown?.forks.every(({ detail }) => detail === "template position not read")).toBe(
      true,
    );
    expect(unknown?.status).toEqual({ state: "not-read" });
    expect(unknown?.batch).toMatchObject({ unreadTargets: 0, excludedUnread: 13 });
  });

  it("does not claim to dispatch while fork runs are retained", () => {
    const f = facts();
    withoutTemplatePrs(f);
    const model = buildModel(f, now, {}, context);
    const repo = context.fleet.forks[0]?.repo;
    const service = context.fleet.forks[0]?.id;
    if (!repo || !service) throw new Error("Missing fork fixture");
    const reads = currentReads(f);
    reads.runs = reads.runs?.map((read) =>
      read.source === repo ? { ...read, failure: "offline", retainedFrom: read.observedAt } : read,
    );
    const projection = rolloutVisual({ model, facts: f, reads, context })?.projection;
    expect(projection?.forks.find((fork) => fork.service === service)).toMatchObject({
      stage: "unread",
      detail: "runs not read",
      nextBatch: true,
    });
    expect(projection?.batch).toMatchObject({ state: "ready", count: 13, unreadTargets: 1 });
  });

  it("projects osdu-spi runs only from a current in-scope read", () => {
    const f = facts();
    const model = buildModel(f, now, {}, context);
    const read = {
      source: "runs",
      object: `repos/${TEMPLATE_REPO}/actions/runs?per_page=60`,
      observedAt: now.toISOString(),
      completeness: { kind: "complete" as const },
    };
    const run = {
      id: 90,
      workflowId: 9,
      name: "Packaged",
      path: ".github/workflows/package.yml",
      branch: "main",
      event: "push",
      revision: "a".repeat(40),
      title: "feat: package",
      attempt: 1,
      status: "completed",
      conclusion: "success",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      url: `https://github.com/${TEMPLATE_REPO}/actions/runs/90`,
    };
    const reads = currentReads(f);
    f.serviceRuns = {
      [TEMPLATE_REPO]: {
        read,
        jobs: [],
        workflowReads: [],
        history: { cut: false, runs: [run], failures: [], workflows: [] },
      },
    };
    const templateRuns = f.serviceRuns[TEMPLATE_REPO];
    if (!templateRuns) throw new Error("Missing template runs");
    expect(rolloutVisual({ model, facts: f, reads })?.runs).toMatchObject({
      state: "read",
      read,
      rows: [{ id: 90, workflow: "Packaged", result: "success" }],
    });
    templateRuns.history = { cut: false, runs: [], failures: [], workflows: [] };
    expect(rolloutVisual({ model, facts: f, reads })?.runs?.state).toBe("empty");
    templateRuns.read = {
      ...read,
      completeness: {
        kind: "cut",
        read: 0,
        total: 4,
        reason: "Recent workflow runs history limited",
      },
    };
    expect(rolloutVisual({ model, facts: f, reads })?.runs?.state).toBe("partial");
    templateRuns.read = { ...read, failure: "offline", retainedFrom: read.observedAt };
    expect(rolloutVisual({ model, facts: f, reads })?.runs).toMatchObject({
      state: "not-read",
      rows: [],
    });
    delete f.serviceRuns[TEMPLATE_REPO];
    expect(rolloutVisual({ model, facts: f, reads })?.runs?.state).toBe("not-read");
  });

  it("counts verified forks on the recorded target, never open or merged PRs", () => {
    const input = fixture();
    const reading = engineeringReading(input);
    expect(reading.tiles[0]).toEqual({
      label: "Template",
      value: "0 of 13",
      counts: "forks on 7d269b5",
    });
    expect(`${reading.tiles[0].value} ${reading.tiles[0].counts}`).toBe("0 of 13 forks on 7d269b5");
    expect(reading.verifiedTemplate).toEqual({
      verified: 0,
      total: 13,
      unread: 0,
      target: input.model.rollout?.target.sha ?? input.model.template.head?.sha,
    });
    expect(reading.tiles[1]).toEqual({
      label: "Template PRs",
      value: "13",
      counts: "open across the forks",
    });
    expect(reading.tiles[2]).toMatchObject({ label: "Rollout", value: "In progress" });
    expect(reading.folded).toBeNull();
    expect(reading.items.map(({ id }) => id)).toContain("template-pr:263");
    expect(wordCount(reading.headline)).toBeLessThanOrEqual(12);
    expect(readingText(reading).flatMap(internalNames)).toEqual([]);
    const fewerPrs = fixture((f) => {
      const repo = f.github.data?.repos["Azure/osdu-spi-partition"];
      if (!repo) throw new Error("Missing partition");
      repo.prs = repo.prs.filter((pr) => !pr.head.startsWith("template-sync/"));
    });
    expect(engineeringReading(fewerPrs).tiles[0]).toEqual(reading.tiles[0]);
    expect(engineeringReading(fewerPrs).verifiedTemplate).toEqual(reading.verifiedTemplate);
    expect(engineeringReading(fewerPrs).tiles[1].value).toBe("12");
  });

  it("gives the rollout's progress only from its model, counting review by GitHub's decision", () => {
    const f = facts();
    const decide = (repo: string, reviewDecision: string, draft = false) => {
      const pr = f.github.data?.repos[repo]?.prs.find(({ head }) =>
        head.startsWith("template-sync/"),
      );
      if (!pr) throw new Error(`Missing ${repo}'s template PR`);
      Object.assign(pr, { reviewDecision, draft });
    };
    decide("Azure/osdu-spi-partition", "REVIEW_REQUIRED");
    decide("Azure/osdu-spi-legal", "APPROVED", true);
    const model = buildModel(f, now, {}, context);
    const projection = rolloutVisual({
      model,
      facts: f,
      reads: currentReads(f),
      context,
    })?.projection;
    expect(projection?.stages?.filter(({ stage }) => stage === "Review")).toHaveLength(13);
    expect(projection?.progress).toMatchObject({
      total: 13,
      merged: model.rollout?.merged,
      review: 1,
    });
    expect(projection?.progress?.done).toBe(false);

    delete model.rollout;
    const unproved = rolloutVisual({
      model,
      facts: f,
      reads: currentReads(f),
      context,
    })?.projection;
    expect(unproved?.target?.sha).toBe(model.template.target?.sha);
    expect(unproved).not.toHaveProperty("progress");
  });

  it("does not verify a merged fork until its main run succeeds on the target", () => {
    const merged = (
      status: "in_progress" | "completed",
      conclusion?: string,
      later = false,
      beforeMerge = false,
    ) =>
      fixture((f) => {
        const runs = adopt(f, "Azure/osdu-spi-partition", status, conclusion);
        const run = runs.main[0];
        if (!run) throw new Error("Missing main run");
        if (later)
          runs.main.unshift({
            ...run,
            id: run.id + 1,
            status: "completed",
            conclusion: "success",
            createdAt: "2026-11-06T13:30:00Z",
          });
        if (beforeMerge) runs.main = runs.main.map((run) => ({ ...run, sha: "f".repeat(40) }));
      });
    const pending = merged("in_progress");
    expect(pending.model.rollout?.merged).toBe(1);
    expect(engineeringReading(pending).tiles[0].value).toBe("0 of 13");
    expect(engineeringReading(pending).verifiedTemplate?.verified).toBe(0);
    expect(engineeringReading(merged("completed", "failure")).tiles[0].value).toBe("0 of 13");
    expect(engineeringReading(merged("completed", "failure")).verifiedTemplate?.verified).toBe(0);
    expect(engineeringReading(merged("completed", "success")).tiles[0].value).toBe("1 of 13");
    expect(engineeringReading(merged("completed", "success")).verifiedTemplate).toMatchObject({
      verified: 1,
      total: 13,
      unread: 0,
    });
    const later = merged("completed", "success", true);
    expect(
      later.model.rollout?.forks.find((fork) => fork.service === "partition")?.mainRun,
    ).toMatchObject({ status: "completed", conclusion: "success" });
    expect(engineeringReading(later).tiles[0].value).toBe("1 of 13");
    expect(engineeringReading(later).verifiedTemplate?.verified).toBe(1);
    const stale = merged("completed", "success", true, true);
    expect(engineeringReading(stale).tiles[0].value).toBe("0 of 13");
    expect(engineeringReading(stale).verifiedTemplate?.verified).toBe(0);
  });

  it("counts a fork on the target revision only once it is verified, on the brief and the place", () => {
    const input = fixture((f) => {
      adopt(f, "Azure/osdu-spi-partition", "completed", "success");
      adopt(f, "Azure/osdu-spi-legal", "completed", "failure");
    });
    const { template } = input.model;
    expect(template.rows.filter((row) => row.behind === 0).map((row) => row.service)).toEqual([
      "partition",
      "legal",
    ]);
    expect(template.verified).toBe(1);
    const fact = buildBriefing(input.model, { state: "clear", problems: [] }, now, context)
      .repositories.template;
    expect(fact).toMatchObject({ label: "Template · main 7d269b5", figure: "1 of 13" });
    expect(fact?.sub).toMatch(/^on main · /);
    const reading = engineeringReading(input);
    expect(reading.tiles[0]).toMatchObject({ value: "1 of 13", counts: "forks on 7d269b5" });
    expect(reading.verifiedTemplate).toMatchObject({ verified: 1, total: 13, unread: 0 });
  });

  it("does not turn unread template positions or PR lists into zero", () => {
    const model = buildModel(emptyFacts(), now, {}, context);
    const reading = engineeringReading({ model, items: [], reads: {} });
    expect(reading.headline).toBe("Template not read yet.");
    expect(reading.tiles.map((tile) => tile.value)).toEqual([NOT_READ, NOT_READ, NOT_READ]);
    expect(readingText(reading).join(" ")).not.toMatch(/\b0\b/);
    expect(reading).not.toHaveProperty("verifiedTemplate");
    const partial = fixture((f) => {
      const repo = f.github.data?.repos["Azure/osdu-spi-partition"];
      if (!repo) throw new Error("Missing partition");
      repo.marker = undefined;
    });
    expect(engineeringReading(partial).tiles[0].counts).toBe("forks on 7d269b5 · 1 not read yet");
    expect(engineeringReading(partial).verifiedTemplate).toMatchObject({
      verified: 0,
      total: 13,
      unread: 1,
    });
    const unread = fixture((f) => {
      if (!f.github.data) throw new Error("Missing repositories");
      for (const fork of context.fleet.forks) {
        const repo = f.github.data.repos[fork.repo];
        if (repo) repo.marker = undefined;
      }
    });
    expect(engineeringReading(unread).tiles[0].value).toBe(NOT_READ);
    expect(engineeringReading(unread)).not.toHaveProperty("verifiedTemplate");
    const absentTarget = fixture();
    delete absentTarget.model.rollout;
    delete absentTarget.model.template.head;
    expect(engineeringReading(absentTarget)).not.toHaveProperty("verifiedTemplate");
  });

  it("keeps checking adoption after the active rollout has left the model", () => {
    const input = fixture();
    const { model } = input;
    const line = model.lines[0];
    if (!line?.mainRun) throw new Error("Missing main run");
    const mainRun = line.mainRun;
    const mergedAt = "2026-11-06T12:01:00Z";
    const merged = {
      number: 999,
      title: "Template sync",
      url: "https://example.test/999",
      head: "template-sync/main",
      base: "main",
      createdAt: "2026-11-06T12:00:00Z",
      mergedAt,
      mergeSha: mainRun.sha,
    };
    const read = (sha: string, past = [merged]) =>
      verifiedForks([
        {
          ...line,
          template: { ...line.template, behind: 0 },
          past,
          mainRun: { ...mainRun, status: "completed", conclusion: "success", sha },
        },
        ...model.lines.slice(1),
      ]);
    expect(read(mainRun.sha)).toBe(1);
    expect(read("f".repeat(40))).toBe(0);
    expect(read(mainRun.sha, [])).toBe(0);
  });

  it("uses only failed or cut contributing reads for the qualifier", () => {
    const input = fixture();
    const record: ReadRecord = {
      source: TEMPLATE_REPO,
      object: "compare",
      observedAt: now.toISOString(),
      completeness: { kind: "complete" },
    };
    expect(engineeringReading({ ...input, reads: { template: [record] } })).not.toHaveProperty(
      "qualifier",
    );
    expect(
      engineeringReading({
        ...input,
        reads: {
          template: [
            { ...record, completeness: { kind: "cut", read: 1, total: 2, reason: "limit" } },
          ],
        },
      }).qualifier,
    ).toBe(
      "GitHub template reads were incomplete, so adoption or template changes could be missing.",
    );
    expect(
      engineeringReading({ ...input, reads: { template: [{ ...record, failure: "unavailable" }] } })
        .qualifier,
    ).toBe("GitHub template reads failed, so adoption or template changes could be missing.");
    expect(
      engineeringReading({
        ...input,
        reads: {
          runs: [
            {
              ...record,
              source: "Azure/osdu-spi-partition",
              object: "actions/runs",
              failure: "unavailable",
            },
          ],
        },
      }).qualifier,
    ).toBe("GitHub Actions reads failed, so adoption or template changes could be missing.");
    expect(
      engineeringReading({
        ...input,
        reads: { github: [{ ...record, source: "Azure/osdu-spi-stack", failure: "unavailable" }] },
      }),
    ).not.toHaveProperty("qualifier");
  });

  it("does not qualify the recorded sweep on the radar's failed toolchain reads", () => {
    expect(sweepReads.radar.filter((read) => "failure" in read)).toHaveLength(3);
    expect(
      engineeringReading({
        ...fixture(),
        reads: { ...sweepReads, template: [] },
      }),
    ).not.toHaveProperty("qualifier");
  });

  it("shows a fleet rollout once, alongside the template repository's own items", () => {
    const input = fixture((f) => {
      const repo = f.github.data?.repos[TEMPLATE_REPO];
      const pr = repo?.prs[0];
      if (!repo || !pr) throw new Error("Missing template PR");
      repo.prs.push({
        ...pr,
        number: 999,
        head: "fix/template",
        title: "fix: repair template \u{1f527}",
        labels: [],
        checks: [
          { id: 1, name: "Repair", workflow: "CI", status: "COMPLETED", conclusion: "FAILURE" },
        ],
      });
    });
    const rollout = input.items.find((item) => item.id === "rollout");
    if (!rollout) throw new Error("Missing rollout");
    const reading = engineeringReading({
      ...input,
      items: [...input.items, { ...rollout, id: "template-set" }],
    });
    expect(reading.items.filter((item) => item.id === "rollout")).toHaveLength(1);
    expect(reading.items.map((item) => item.id)).toContain("template-pr:999");
    expect(readingText(reading).join(" ")).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(reading.items.map((item) => item.id)).not.toContain("template-set");
    expect(reading.items.some((item) => context.fleet.forks.some((f) => f.id === item.scope))).toBe(
      false,
    );
  });

  it("groups projected due times, ownership and attention, capping and folding the rest", () => {
    const input = fixture();
    const base = input.items.find((item) => item.id === "rollout");
    if (!base) throw new Error("Missing rollout");
    const item = (n: number, extra: Partial<EngineeringItem>): EngineeringItem => ({
      ...base,
      id: `template-pr:${n}`,
      ids: [`template-pr:${n}`],
      scope: "osdu-spi",
      title: `Repair template ${n}`,
      ...extra,
    });
    const items = [
      item(1, { attention: "ambient" }),
      item(2, { attention: "surface" }),
      item(3, { owned: true }),
      item(4, { due: { at: "2026-11-07T00:00:00Z", before: "next sync" } }),
      item(5, { attention: "interrupt" }),
      item(6, { due: { at: "2026-11-06T23:00:00Z", before: "next sync" } }),
      item(7, { attention: "ambient" }),
    ];
    const reading = engineeringReading({ ...input, items });
    expect(reading.items.map((item) => item.id)).toEqual([
      "template-pr:6",
      "template-pr:4",
      "template-pr:3",
      "template-pr:5",
      "template-pr:2",
    ]);
    expect(reading.items.map((item) => item.group)).toEqual([
      expect.stringMatching(/^Before /),
      expect.stringMatching(/^Before /),
      "Owned",
      "Needs a decision",
      "New",
    ]);
    expect(reading.folded).toMatch(/2 more items/);
    expect(reading.folded).toContain("repair template 1");
    expect(reading.folded).toContain("repair template 7");
  });
});
