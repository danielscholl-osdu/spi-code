// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import {
  type Card,
  CardSchema,
  RolloutBoardSchema,
  TemplateProjectionSchema,
} from "@spi-code/contracts";
import {
  buildModel,
  createContext,
  emptyFacts,
  type Facts,
  type FleetFacts,
  factsSchema,
  fleetOf,
  type GithubFacts,
  parseRollout,
  placesOf,
  projectTemplateMerges,
  type ReadRecord,
  type RunFact,
  SWEEP_MS,
  type SweepReads,
  TEMPLATE_REPO,
  type TemplateFacts,
} from "@spi-code/core";
import { describe, expect, it } from "vitest";
import { projectRolloutBoards } from "./rollout-board.js";

const captured = JSON.parse(
  readFileSync(new URL("../../test/fixtures/rollout-board-1219.json", import.meta.url), "utf8"),
) as {
  sweptAt: string;
  services: { id: string; repo: string }[];
  lanes: number;
  github: GithubFacts;
  template: TemplateFacts;
  reads: SweepReads & Required<Pick<SweepReads, "github" | "template" | "fleet">>;
  vars: FleetFacts["vars"];
  cards: unknown;
};

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Rollout capture is incomplete");
  return value;
}

const target = "77e1a059ac7e9e433bc0d97409e54cfb040c0c65";
const first = "first-thread";
const second = "second-thread";
const catalog = "Azure/osdu-spi-crs-catalog";
const now = new Date(captured.sweptAt);
const old = new Date(now.getTime() - 3 * SWEEP_MS).toISOString();
const context = createContext({
  fleet: fleetOf(captured.services.map((fork) => ({ ...fork, upstream: "" }))),
  rollout: {
    lanes: captured.lanes,
    ordering: [{ service: "search", after: ["storage", "indexer"] }],
  },
  clock: { now: () => now },
});

function expectNotRead(row: { group: string; action?: string | undefined }) {
  expect(row.group).toBe("Not read");
  expect(row.action).toBeUndefined();
}

function fixture(projectionContext = context) {
  const seed = structuredClone(captured);
  const { github, template, reads } = seed;
  for (const repo of Object.values(github.repos)) {
    repo.prs = github.lists?.[repo.repo]?.pullRequests.data?.rows ?? [];
    repo.pastPrs ??= [];
  }
  reads.fleet = [
    ...reads.fleet,
    {
      source: TEMPLATE_REPO,
      object: ".github/fleet/rollout.json",
      observedAt: captured.sweptAt,
      completeness: { kind: "complete" },
    },
  ];
  const deltaReads = new Set(
    Object.values(template.proofs ?? {}).flatMap(({ reads }) => reads.delta),
  );
  reads.template = reads.template.map((read) =>
    deltaReads.has(read.object) ? { ...read, observedAt: captured.sweptAt } : read,
  );
  const facts: Facts = {
    ...emptyFacts(),
    github: { data: github },
    template: { data: template },
    fleet: {
      data: {
        vars: seed.vars,
        rollout: JSON.stringify({ schema: 1, ...projectionContext.rollout }),
      },
    },
  };
  const cards = CardSchema.array().parse(seed.cards);
  const liveRepos = new Set<string>();
  const findCard = () =>
    required(
      cards.find(
        ({ target, state }) =>
          target.repo.toLowerCase() === catalog.toLowerCase() && state === "applied",
      ),
    );
  const project = (
    threadId = first,
    forks = context.fleet.forks,
    templateThread = false,
    rollout?: string,
  ) => {
    for (const repo of Object.values(github.repos)) {
      const list = github.lists?.[repo.repo]?.pullRequests.data;
      repo.prs = list?.rows ?? [];
      if (list?.total !== undefined) repo.openPrs = list.total;
    }
    return projectRolloutBoards({
      cards,
      threadId,
      templateThread,
      rollout,
      forks,
      laneRoom: { available: 5, cap: 5 },
      sweep: { facts, context: projectionContext, reads },
      readAt: captured.sweptAt,
      liveRepos,
    });
  };
  const board = (threadId = first) => required(project(threadId)[0]);
  const row = (service = "crs-catalog") =>
    required(board().rows.find((item) => item.service === service));
  const mergeCheck = (repo = catalog, model?: Parameters<typeof projectTemplateMerges>[4]) =>
    required(
      projectTemplateMerges(facts, projectionContext, reads, +now, model).pullRequests.find(
        (item) => item.repo === repo,
      ),
    );
  const tabRow = (
    service = "crs-catalog",
    visualModel = buildModel(facts, now, { reads }, projectionContext),
  ) => {
    const visual = placesOf({
      readings: [],
      items: [],
      areas: [],
      source: { model: visualModel, facts, reads, context: projectionContext },
    }).find(({ place }) => place === "engineering")?.visual;
    if (visual?.kind !== "rollout") throw new Error("Template projection is incomplete");
    const projection = TemplateProjectionSchema.parse(visual.projection);
    return required(
      projection.todo?.rows.find(
        (row) => row.name === service || row.members?.some((member) => member.service === service),
      ),
    );
  };
  const pull = (repo = catalog) => required(github.lists?.[repo]?.pullRequests.data);
  const pullFor = (repo = catalog) =>
    required(pull(repo).rows.find(({ head }) => head.startsWith("template-sync/")));
  const proof = (repo = catalog) => required(template.proofs?.[`${repo}#${pullFor(repo).number}`]);
  return {
    board,
    cards,
    deltaReads,
    facts,
    findCard,
    github,
    liveRepos,
    mergeCheck,
    project,
    proof,
    pull,
    pullFor,
    reads,
    row,
    tabRow,
    template,
  };
}

const conversion = "Azure/osdu-spi-crs-conversion";
const older = "831a536cfae6cf9599a40386579ded2c6545689f";
const mergeSha = "706dcda".padEnd(40, "1");

function mergeCard(input: ReturnType<typeof fixture>, repo = catalog, commit = target): Card {
  const pr = input.pullFor(repo);
  return {
    id: `merge-${pr.number}`,
    tool: "merge_pr",
    threadId: first,
    tier: "change",
    state: "pending",
    target: { repo, label: `${repo}#${pr.number}` },
    bindings: [
      { name: "templateCommit", value: commit },
      { name: "templateTarget", value: commit },
      { name: "headSha", value: pr.headSha },
    ],
    args: { number: pr.number },
  };
}

type Fixture = ReturnType<typeof fixture>;

function recordMerge(f: Fixture, repo: string, sha: string, mergedAt = captured.sweptAt) {
  const pr = f.pullFor(repo);
  const list = f.pull(repo);
  list.rows = list.rows.filter(({ number }) => number !== pr.number);
  list.total = list.rows.length;
  const repository = required(f.github.repos[repo]);
  repository.marker = target;
  repository.prs = list.rows;
  repository.openPrs = list.total;
  const lists = required(f.github.lists?.[repo]);
  lists.pastPrs = {
    read: { ...lists.pullRequests.read, object: `repos/${repo}/pulls?state=closed` },
    data: {
      rows: [
        {
          ...pr,
          mergedAt,
          mergeSha: sha,
          ...(pr.headMarker ? { templateCommit: pr.headMarker } : {}),
        },
      ],
      total: 1,
    },
  };
}

function recordMain(f: Fixture, repo: string, sha: string, status: string, conclusion?: string) {
  const run: RunFact = {
    id: 123,
    name: "Build",
    path: ".github/workflows/build.yml",
    event: "push",
    status,
    ...(conclusion ? { conclusion } : {}),
    createdAt: captured.sweptAt,
    updatedAt: captured.sweptAt,
    branch: "main",
    sha,
    title: "Template merge",
    attempt: 1,
    url: `https://github.com/${repo}/actions/runs/123`,
  };
  f.facts.runs = {
    at: captured.sweptAt,
    data: { ...f.facts.runs.data, [repo]: { main: [run], template: [], cascade: [], sync: [] } },
  };
  f.reads.runs = [
    ...(f.reads.runs ?? []),
    {
      source: repo,
      object: "fork-runs",
      observedAt: captured.sweptAt,
      completeness: { kind: "complete" },
    },
  ];
  return run;
}

function moveTarget(f: Fixture) {
  const head = required(f.github.repos[TEMPLATE_REPO]?.head);
  const next = "e".repeat(40);
  const compare = required(f.template.compares[older]);
  const previous = required(compare.changes[0]);
  f.template.files ??= {};
  f.template.files[next] = [".github/template-workflows/build.yml"];
  head.sha = next;
  compare.head = next;
  compare.shas.push(next);
  compare.changes.unshift({ ...previous, sha: next, parent: target });
  const read = required(f.reads.template[0]);
  f.reads.template = [
    ...f.reads.template,
    { ...read, object: `repos/${TEMPLATE_REPO}/compare/${older}...${next}` },
    { ...read, object: `repos/${TEMPLATE_REPO}/contents/.github/sync-config.json?ref=${next}` },
    { ...read, object: `files:repos/${TEMPLATE_REPO}/compare/${target}...${next}` },
  ];
  return next;
}

describe("thread rollout boards", () => {
  it("draws the sweep rollout in a fresh Template thread with the same census and order", () => {
    const { cards, facts, project, reads } = fixture();
    cards.length = 0;
    const rollout = required(buildModel(facts, now, { reads }, context).rollout);
    const [board] = project(first, context.fleet.forks, true);
    expect(board?.target).toBe(rollout.target.sha);
    expect(board?.cardIds).toEqual([]);
    expect(board?.rows.map(({ service }) => service)).toEqual(
      rollout.forks.map(({ service }) => service),
    );
    expect(board?.rows.filter(({ group }) => group === "Ready to merge")).toHaveLength(2);
    expect(board?.rows.filter(({ group }) => group === "Needs your review on GitHub")).toHaveLength(
      15,
    );
    expect(board?.rows.filter(({ sync }) => sync?.synced)).toHaveLength(17);
    const validation = required(rollout.forks[0]).validation;
    expect(board?.rows[0]?.sync).toEqual({
      result: validation.text,
      url: validation.url,
      synced: true,
    });
    expect(board?.rows.find(({ service }) => service === "search")?.after).toEqual([
      "storage",
      "indexer",
    ]);
    expect(board?.rows.find(({ service }) => service === "search")?.reason).toBeUndefined();
    expect(project()).toEqual([]);
  });

  it("overlays two merge-only cards on the current rollout", () => {
    const f = fixture();
    const pending = mergeCard(f);
    const waiting = { ...mergeCard(f, conversion), state: "waiting" as const };
    f.cards.splice(0, f.cards.length, pending, waiting);
    const boards = f.project(first, context.fleet.forks, true);
    expect(boards).toHaveLength(1);
    expect(boards[0]?.cardIds).toEqual([pending.id, waiting.id]);
    expect(boards[0]?.rows).toHaveLength(17);
    expect(f.row()).toMatchObject({ card: pending, group: "Waiting for you" });
    expect(f.row("crs-conversion")).toMatchObject({ card: waiting, group: "Held" });
  });

  it("keeps an older card on its own board without lending it current PR evidence", () => {
    const f = fixture();
    const previous = mergeCard(f, catalog, older);
    f.cards.splice(0, f.cards.length, previous);
    const [active, historical, extra] = f.project(first, context.fleet.forks, true);
    expect(extra).toBeUndefined();
    expect(active).toMatchObject({ target, cardIds: [] });
    expect(historical).toMatchObject({ target: older, cardIds: [previous.id] });
    expect(active?.rows.find(({ repo }) => repo === catalog)?.card).toBeUndefined();
    expect(historical?.rows.find(({ repo }) => repo === catalog)).toMatchObject({ card: previous });
    expect(historical?.rows.every(({ action }) => action !== "merge")).toBe(true);
  });

  it("overlays applied merges until the sweep supplies the matching main verification", () => {
    const f = fixture();
    const applied = (repo: string, sha: string): Card => ({
      ...mergeCard(f, repo),
      state: "applied",
      outcome: { mergeSha: sha, mergedAt: captured.sweptAt },
    });
    f.cards.splice(
      0,
      f.cards.length,
      applied(catalog, mergeSha),
      applied(conversion, "eec0f26".padEnd(40, "2")),
    );
    expect(
      f.board().rows.filter(({ reason }) => reason?.startsWith("merge sent by this card")),
    ).toHaveLength(2);
    expect(f.row()).toMatchObject({
      group: "Not read",
      pr: { number: 94 },
      verify: { text: "not read" },
    });
    expect(f.row().merged).toBeUndefined();

    const before = f.board().onTarget;
    recordMerge(f, catalog, mergeSha);
    expect(f.board().onTarget).toBe(before);
    expect(f.row()).toMatchObject({
      group: "Not read",
      reason: "can't read CI",
      verify: { text: "can't read CI" },
      merged: mergeSha,
      receipt: "card",
    });
    f.facts.runs = { error: "read failed" };
    expect(f.row()).toMatchObject({
      group: "Not read",
      verify: { text: "can't read CI" },
      merged: mergeSha,
    });
    const run = recordMain(f, catalog, mergeSha, "in_progress");
    expect(f.row()).toMatchObject({
      group: "Merged, verifying",
      verify: { text: "CI running", url: run.url },
    });
    run.status = "completed";
    Object.assign(run, { conclusion: "success" });
    expect(f.row()).toMatchObject({
      group: "Done",
      merged: mergeSha,
      verify: { text: "CI passed", url: run.url },
    });
    f.cards.shift();
    expect(f.row()).toMatchObject({
      group: "Done",
      merged: mergeSha,
      verify: { text: "CI passed", url: run.url },
    });
  });

  it("draws all fleet rows as Not read when a Template thread has no saved model", () => {
    const boards = projectRolloutBoards({
      cards: [],
      templateThread: true,
      threadId: first,
      forks: context.fleet.forks,
      laneRoom: "not read",
      liveRepos: new Set(),
    });
    expect(boards).toHaveLength(1);
    expect(boards[0]?.target).toBe("not read");
    expect(boards[0]?.rows).toHaveLength(17);
    for (const row of boards[0]?.rows ?? []) expectNotRead(row);

    const f = fixture();
    f.cards.length = 0;
    delete f.facts.template.data;
    const [unread] = f.project(first, context.fleet.forks, true);
    expect(unread?.rows).toHaveLength(17);
    for (const row of unread?.rows ?? []) expectNotRead(row);
  });

  it("holds a card on its bound PR head after the sweep observes a move", () => {
    const f = fixture();
    const pending = mergeCard(f);
    f.cards.splice(0, f.cards.length, pending);
    const pr = f.pullFor();
    pr.headSha = "b".repeat(40);
    expect(f.row()).toMatchObject({ group: "Not read", card: pending });
    expect(f.row().action).toBeUndefined();
    expect(f.row().checks).toBeUndefined();
  });

  it("keeps the old card beside the active board when the template target moves", () => {
    const f = fixture();
    f.cards.splice(0, f.cards.length, mergeCard(f));
    const next = moveTarget(f);
    const boards = f.project(first, context.fleet.forks, true);
    expect(boards.map(({ target, cardIds }) => [target, cardIds])).toEqual([
      [next, []],
      [target, ["merge-94"]],
    ]);
    expect(boards.every(({ rows }) => rows.every(({ action }) => action !== "merge"))).toBe(true);
  });

  it.each([false, true])(
    "draws Done for a settled fleet even after the rollout leaves the model, stored cards: %s",
    (stored) => {
      const f = fixture();
      if (!stored) f.cards.length = 0;
      const mergedAt = new Date(now.getTime() - 3 * 86_400_000).toISOString();
      for (const { repo } of captured.services) recordMerge(f, repo, mergeSha, mergedAt);
      const model = buildModel(f.facts, now, { reads: f.reads }, context);
      expect(model.template.target?.sha).toBe(target);
      expect(model.rollout).toBeUndefined();
      const [board] = f.project(stored ? second : first, context.fleet.forks, !stored);
      expect(board?.rows.map(({ group }) => group)).toEqual(Array(17).fill("Done"));
      f.reads.github = f.reads.github.filter(({ object }) => object !== catalog);
      const [unread] = f.project(stored ? second : first, context.fleet.forks, !stored);
      expectNotRead(required(unread?.rows.find(({ repo }) => repo === catalog)));
    },
  );

  it.each(["receipt", "sync", "bare"] as const)(
    "keeps a proved main stop Held with %s card state",
    (kind) => {
      const f = fixture();
      const receipt: Card = { ...mergeCard(f), state: "applied", outcome: { mergeSha } };
      if (kind !== "sync")
        f.cards.splice(0, f.cards.length, ...(kind === "receipt" ? [receipt] : []));
      recordMerge(f, catalog, mergeSha);
      const run = recordMain(f, catalog, mergeSha, "completed", "failure");
      f.facts.rolloutStops = {
        [catalog]: { why: "real", where: "main", run: run.id, at: captured.sweptAt },
      };
      const model = buildModel(f.facts, now, { reads: f.reads }, context);
      const fork = required(model.rollout?.forks.find(({ repo }) => repo === catalog));
      expect(fork.stage).toBe("Stopped");
      const [board] = f.project(first, context.fleet.forks, true);
      expect(board?.rows.find(({ repo }) => repo === catalog)).toMatchObject({
        group: "Held",
        reason: fork.note ?? "stopped",
        action: undefined,
        verify: { text: "CI failed on main", url: run.url },
      });
    },
  );

  it.each(["none", "sync", "declined", "pending", "unknown"] as const)(
    "lets a proved PR stop's own fork merge with %s card state when the gate passes",
    (state) => {
      const f = fixture();
      const pr = f.pullFor();
      const card = mergeCard(f);
      if (state !== "sync")
        f.cards.splice(0, f.cards.length, ...(state === "none" ? [] : [{ ...card, state }]));
      f.facts.rolloutStops = {
        [catalog]: {
          why: "real",
          where: "PR",
          run: 123,
          at: captured.sweptAt,
          pr: pr.number,
          head: pr.headSha,
        },
      };
      const [board] = f.project(first, context.fleet.forks, true);
      const row = board?.rows.find(({ repo }) => repo === catalog);
      const ready = state === "none" || state === "sync";
      expect(f.mergeCheck().eligible).toBe(true);
      expect(row?.group).toBe(
        ready
          ? "Ready to merge"
          : state === "pending"
            ? "Waiting for you"
            : state === "unknown"
              ? "Not read"
              : "Held",
      );
      expect(row?.action).toBe(ready || state === "declined" ? "merge" : undefined);
    },
  );

  it("keeps the red run in Verify while its failed jobs leave the model stage Not read", () => {
    const f = fixture();
    const receipt: Card = { ...mergeCard(f), state: "applied", outcome: { mergeSha } };
    f.cards.splice(0, f.cards.length, receipt);
    recordMerge(f, catalog, mergeSha);
    const run = recordMain(f, catalog, mergeSha, "completed", "failure");
    const fork = buildModel(f.facts, now, { reads: f.reads }, context).rollout?.forks.find(
      ({ repo }) => repo === catalog,
    );
    expect(fork).toMatchObject({
      stage: "Not read",
      main: { text: "red" },
      settle: { state: "red" },
    });
    for (const cards of [[receipt], []]) {
      f.cards.splice(0, f.cards.length, ...cards);
      const [board] = f.project(first, context.fleet.forks, true);
      const row = required(board?.rows.find(({ repo }) => repo === catalog));
      expectNotRead(row);
      expect(row.verify).toEqual({ text: "CI failed on main", url: run.url });
    }
  });

  it("requires the model's stage read even with a complete action feed", () => {
    const f = fixture();
    const list = f.pull();
    list.rows = list.rows.filter(({ number }) => number !== f.pullFor().number);
    list.total = list.rows.length;
    required(f.github.repos[catalog]).prsUnread = true;
    expectNotRead(f.row());
    const fork = buildModel(f.facts, now, { reads: f.reads }, context).rollout?.forks.find(
      ({ repo }) => repo === catalog,
    );
    expect(fork).toMatchObject({ stage: "Not read", unread: false });
  });

  it("keeps Ready evidence off a card for a different PR even when the sweep reads the real PR", () => {
    const f = fixture();
    expect(f.row().group).toBe("Ready to merge");
    const card = { ...mergeCard(f), args: { number: 999 } };
    f.cards.splice(0, f.cards.length, card);
    expect(f.row()).toMatchObject({
      group: "Not read",
      card,
      reason: "card head no longer proved",
      action: undefined,
    });
    expect(f.row().checks).toBeUndefined();
  });

  it("holds an otherwise ready PR until the model's predecessors settle", () => {
    const f = fixture({
      ...context,
      rollout: {
        lanes: captured.lanes,
        ordering: [
          { service: "crs-catalog", after: ["storage", "indexer"] },
          { service: "crs-catalog", after: ["indexer"] },
          { service: "crs-catalog", after: [] },
        ],
      },
    });
    expect(f.row()).toMatchObject({
      group: "Held",
      after: ["storage", "indexer"],
    });
    expect(f.mergeCheck().bindingHolds).toContainEqual({
      reason: "merges after storage, indexer",
      unread: false,
    });
    expect(f.row().action).toBeUndefined();
    expect(f.row().reason).toBeUndefined();
    expect(f.tabRow().verb).toBeUndefined();
    expect(f.tabRow().status).toContain("merges after storage, indexer");
    expect(f.row("crs-conversion")).toMatchObject({ group: "Ready to merge", action: "merge" });
    for (const service of ["storage", "indexer"]) {
      const { repo } = required(captured.services.find(({ id }) => id === service));
      recordMerge(f, repo, mergeSha);
    }
    expect(f.row().after).toEqual(["storage", "indexer"]);
    expect(f.tabRow().status).toContain("merges after storage, indexer settle");
    const storage = required(captured.services.find(({ id }) => id === "storage")).repo;
    recordMain(f, storage, mergeSha, "completed", "success");
    expect(f.row().after).toEqual(["indexer"]);
    const indexer = required(captured.services.find(({ id }) => id === "indexer")).repo;
    recordMain(f, indexer, mergeSha, "completed", "success");
    expect(f.row()).toMatchObject({ group: "Ready to merge", action: "merge", after: undefined });
  });

  it.each([true, false])(
    "holds other merges while failed Validation is unread (run ID present: %s)",
    (hasRunId) => {
      const f = fixture();
      const pr = f.pullFor(conversion);
      const failed = required(pr.checks.find(({ name }) => name === "Check Code Quality"));
      failed.conclusion = "FAILURE";
      if (!hasRunId) delete failed.runId;
      expect(f.mergeCheck()).toMatchObject({
        eligible: false,
        bindingHolds: [{ reason: "crs-conversion: failed jobs not read", unread: true }],
      });
      expectNotRead(f.row());
      expect(f.tabRow().verb).toBeUndefined();
      expect(f.tabRow().status).toContain("crs-conversion: failed jobs not read");
      if (hasRunId) {
        f.facts.details = {
          at: captured.sweptAt,
          data: {
            [`${conversion}#${failed.id}`]: {
              id: failed.id,
              name: failed.name,
              status: "completed",
              conclusion: "failure",
              url: `https://github.com/${conversion}/actions/runs/1/job/${failed.id}`,
              steps: [],
              environment: [],
              attempt: 1,
            },
          },
        };
        expect(f.mergeCheck().bindingHolds).toContainEqual({
          reason: "merges paused: crs-conversion stopped on PR",
          unread: false,
        });
      }
    },
  );

  it.each([
    ["pending", "Waiting for you"],
    ["waiting", "Held"],
    ["executing", "Running"],
    ["unknown", "Not read"],
    ["applied", "Not read"],
  ] as const)("keeps a %s merge row in %s when another fork stops", (state, group) => {
    const f = fixture();
    const reason = "merges paused: legal stopped on main";
    const card = {
      ...mergeCard(f),
      state,
      ...(state === "applied" ? { outcome: { mergeSha } } : {}),
    };
    f.cards.splice(0, f.cards.length, card);
    f.facts.rolloutStops = {
      "Azure/osdu-spi-legal": { why: "real", where: "main", run: 123, at: captured.sweptAt },
    };
    expect(f.row()).toMatchObject({ card, group });
    expect(f.row().reason).toBe(
      state === "pending" || state === "waiting"
        ? reason
        : state === "unknown"
          ? "outcome not known"
          : state === "applied"
            ? "merge sent by this card · GitHub has not confirmed it yet"
            : undefined,
    );
    expect(f.row().action).toBeUndefined();
    expect(f.tabRow().verb).toBeUndefined();
    expect(f.tabRow().status).toContain(reason);
  });

  it("preserves verification and holds other ready rows on an applied merge before a sweep", () => {
    const f = fixture();
    const mergedAt = new Date(+now + 1000).toISOString();
    f.cards.splice(0, f.cards.length, {
      ...mergeCard(f),
      state: "applied",
      outcome: { mergeSha, mergedAt },
    });
    expect(f.row()).toMatchObject({ group: "Not read" });
    expect(f.row("crs-conversion")).toMatchObject({
      group: "Held",
      reason: "merges after crs-catalog settles",
    });
  });

  it("holds a merge while the preceding wave settles and clears on a green main run", () => {
    const f = fixture();
    const storage = "Azure/osdu-spi-storage";
    recordMerge(f, storage, mergeSha);
    const reason = "merges after storage settles";
    expect(f.mergeCheck().bindingHolds).toContainEqual({ reason, unread: true });
    expectNotRead(f.row());
    expect(f.tabRow().verb).toBeUndefined();
    expect(f.tabRow().status).toContain(reason);
    recordMain(f, storage, mergeSha, "in_progress");
    expect(f.mergeCheck()).toMatchObject({
      eligible: false,
      bindingHolds: [{ reason, unread: false }],
    });
    expect(f.row()).toMatchObject({ group: "Held", reason });
    expect(f.row().action).toBeUndefined();
    expect(f.tabRow().verb).toBeUndefined();
    expect(f.tabRow().status).toContain(reason);
    recordMain(f, storage, mergeSha, "completed", "success");
    expect(f.mergeCheck().eligible).toBe(true);
    expect(f.row()).toMatchObject({ group: "Ready to merge", action: "merge" });
  });

  it("holds the fleet on a proved main stop until a newer merge settles", () => {
    const f = fixture();
    const legal = "Azure/osdu-spi-legal";
    const failedAt = new Date(+now - 60_000).toISOString();
    const before = f.board().onTarget;
    recordMerge(f, legal, mergeSha, failedAt);
    const run = recordMain(f, legal, mergeSha, "completed", "failure");
    f.facts.rolloutStops = { [legal]: { why: "real", where: "main", run: run.id, at: failedAt } };
    const reason = "merges paused: legal stopped on main";
    expect(f.mergeCheck()).toMatchObject({
      eligible: false,
      bindingHolds: [{ reason, unread: false }],
    });
    expect(f.row()).toMatchObject({ group: "Held", reason });
    expect(f.row().action).toBeUndefined();
    expect(f.row("legal")).toMatchObject({ group: "Held", merged: mergeSha });
    expect(f.board().onTarget).toBe(required(before) + 1);

    const history = required(f.github.lists?.[legal]?.pastPrs.data);
    const fix = "c".repeat(40);
    history.rows.unshift({
      ...required(history.rows[0]),
      mergedAt: captured.sweptAt,
      mergeSha: fix,
    });
    history.total = history.rows.length;
    recordMain(f, legal, fix, "completed", "success");
    expect(f.mergeCheck().eligible).toBe(true);
    expect(f.row()).toMatchObject({ group: "Ready to merge", action: "merge" });
  });

  it.each([
    "missing model",
    "retained ordering",
    "different ordering",
    "retained template head",
  ] as const)("cannot merge with %s", (missing) => {
    const f = fixture();
    const visualModel = buildModel(f.facts, now, { reads: f.reads }, context);
    const model =
      missing === "retained template head"
        ? buildModel(f.facts, now, { reads: f.reads }, context)
        : undefined;
    const rolloutRead = required(
      f.reads.fleet.find(({ object }) => object === ".github/fleet/rollout.json"),
    );
    if (missing === "missing model") delete f.github.repos[TEMPLATE_REPO];
    if (missing === "retained ordering")
      f.reads.fleet = f.reads.fleet.map((read) =>
        read === rolloutRead ? { ...read, retainedFrom: old } : read,
      );
    if (missing === "different ordering")
      required(f.facts.fleet.data).rollout = JSON.stringify({ schema: 1, ordering: [] });
    if (missing === "retained template head")
      f.reads.github = f.reads.github.map((read) =>
        read.object === TEMPLATE_REPO ? { ...read, retainedFrom: old } : read,
      );
    const reason =
      missing === "missing model" || missing === "retained template head"
        ? "rollout not read"
        : "merge ordering not read";
    expect(f.mergeCheck(catalog, model)).toMatchObject({
      eligible: false,
      bindingHolds: [{ reason, unread: true }],
    });
    expectNotRead(f.row());
    if (missing === "missing model") {
      expect(() => f.tabRow("crs-catalog")).toThrow("Template projection is incomplete");
    } else {
      const tab = f.tabRow("crs-catalog", visualModel);
      expect(tab.verb).toBeUndefined();
      expect(tab.status).toContain(reason);
    }
  });

  it.each([
    JSON.stringify({ schema: 1, ordering: null }),
    JSON.stringify({ schema: 1, ordering: [...(context.rollout?.ordering ?? []), { service: 5 }] }),
    JSON.stringify({ schema: 2 }),
    "{not json",
  ])("holds for unread ordering even when the applied config comes from %s", (text) => {
    const { rollout: _original, ...rest } = context;
    const { rollout } = parseRollout(text);
    const f = fixture({ ...rest, ...(rollout ? { rollout } : {}) });
    required(f.facts.fleet.data).rollout = text;
    expect(f.mergeCheck()).toMatchObject({
      eligible: false,
      bindingHolds: [{ reason: "merge ordering not read", unread: true }],
    });
    expectNotRead(f.row());
    const tab = f.tabRow();
    expect(tab.verb).toBeUndefined();
    expect(tab.status).toContain("merge ordering not read");
  });

  it("uses the ordering source the sweep read when an unused local path is configured", () => {
    const f = fixture({ ...context, paths: { rolloutFile: "/unused/rollout.json" } });
    expect(f.mergeCheck().eligible).toBe(true);
  });

  it("accepts a freshly read absence of the GitHub rollout file", () => {
    const f = fixture({ ...context, rollout: { lanes: captured.lanes } });
    required(f.facts.fleet.data).rollout = null;
    expect(f.mergeCheck().bindingHolds).toEqual([]);
  });

  it("projects an outside rollout mid-campaign without any cards", () => {
    const f = fixture();
    f.cards.length = 0;
    const storage = "Azure/osdu-spi-storage";
    const list = f.pull(storage);
    const pr = f.pullFor(storage);
    list.rows = list.rows.filter(({ number }) => number !== pr.number);
    list.total = list.rows.length;
    recordMerge(f, catalog, mergeSha);
    recordMain(f, catalog, mergeSha, "in_progress");
    recordMerge(f, conversion, mergeSha);
    recordMain(f, conversion, mergeSha, "completed", "success");
    const [board] = f.project(first, context.fleet.forks, true);
    expect(board?.cardIds).toEqual([]);
    expect(board?.rows.find(({ repo }) => repo === storage)).toMatchObject({
      group: "Not started",
    });
    expect(board?.rows.find(({ repo }) => repo === catalog)).toMatchObject({
      group: "Merged, verifying",
      verify: { text: "CI running" },
    });
    expect(board?.rows.find(({ repo }) => repo === conversion)).toMatchObject({
      group: "Done",
      verify: { text: "CI passed" },
    });
  });

  it("keeps finished forks Done on the old board after the template target moves", () => {
    const f = fixture();
    const sha = "eec0f26".padEnd(40, "2");
    f.cards.push({ ...mergeCard(f, conversion), state: "applied", outcome: { mergeSha: sha } });
    recordMerge(f, catalog, mergeSha);
    recordMerge(f, conversion, sha);
    recordMain(f, catalog, mergeSha, "completed", "success");
    recordMain(f, conversion, sha, "completed", "success");
    expect(f.row()).toMatchObject({ group: "Done", card: { tool: "sync_template" } });
    expect(f.row("crs-conversion")).toMatchObject({ group: "Done", card: { tool: "merge_pr" } });
    const next = moveTarget(f);
    const [active, historical] = f.project(first, context.fleet.forks, true);
    expect(active?.target).toBe(next);
    expect(historical?.target).toBe(target);
    expect(historical?.rows.find(({ repo }) => repo === catalog)).toMatchObject({ group: "Done" });
    expect(historical?.rows.find(({ repo }) => repo === conversion)).toMatchObject({
      group: "Done",
      merged: sha,
      pr: { number: 85 },
    });
    const past = required(f.github.lists?.[conversion]?.pastPrs);
    past.read = { ...past.read, observedAt: old };
    const [, afterHistoryExpires] = f.project(first, context.fleet.forks, true);
    expect(afterHistoryExpires?.rows.find(({ repo }) => repo === conversion)).toMatchObject({
      group: "Not read",
      verify: { text: "not read" },
    });
  });

  it("draws Done on an old rollout's board only on a green main run for its merge", () => {
    const f = fixture();
    f.cards.length = 0;
    const storage = "Azure/osdu-spi-storage";
    const red = "a1".padEnd(40, "5");
    const green = "b2".padEnd(40, "6");
    recordMerge(f, catalog, red);
    const failed = recordMain(f, catalog, red, "completed", "failure");
    recordMerge(f, conversion, mergeSha);
    recordMerge(f, storage, green);
    recordMain(f, storage, green, "completed", "success");
    moveTarget(f);
    const [board] = f.project(first, context.fleet.forks, true, target);
    const at = (repo: string) => required(board?.rows.find((row) => row.repo === repo));
    expect(board?.target).toBe(target);
    expect(at(catalog)).toMatchObject({
      group: "Held",
      reason: "stopped",
      verify: { text: "CI failed on main", url: failed.url },
    });
    expect(at(conversion)).toMatchObject({ group: "Not read", reason: "can't read CI" });
    expect(at(storage)).toMatchObject({ group: "Done", verify: { text: "CI passed" } });
    expect(board?.rows.filter(({ group }) => group === "Done").map(({ repo }) => repo)).toEqual([
      storage,
    ]);
    expect(board?.onTarget).toBe(2);
  });

  it("ties an old board to the template commit carried by its merge", () => {
    const f = fixture();
    const sync = f.findCard();
    f.cards.splice(0, f.cards.length, sync);
    required(sync.bindings.find(({ name }) => name === "templateMain")).value = target;
    const next = moveTarget(f);
    const mergeA = "a1".padEnd(40, "5");
    const mergeB = "b2".padEnd(40, "6");
    const pastAt = "2026-01-01T00:00:00Z";
    recordMerge(f, catalog, mergeA, pastAt);
    const past = required(f.github.lists?.[catalog]?.pastPrs.data);
    const firstMerge = required(past.rows[0]);
    delete firstMerge.mergeSha;
    past.rows.unshift({
      ...firstMerge,
      number: 4242,
      mergedAt: captured.sweptAt,
      mergeSha: mergeB,
      templateCommit: next,
    });
    past.total = past.rows.length;
    recordMain(f, catalog, mergeB, "completed", "success");
    const [boardA] = f.project(first, context.fleet.forks, true, target);
    expect(boardA?.rows.find(({ repo }) => repo === catalog)).toMatchObject({
      group: "Not read",
      reason: "can't read CI",
    });

    required(f.github.repos[catalog]).marker = next;
    const [boardB] = f.project(first, context.fleet.forks, true, next);
    expect(boardB?.rows.find(({ repo }) => repo === catalog)).toMatchObject({ group: "Done" });
  });

  it("draws Not read when the merge's template commit was not read", () => {
    const f = fixture();
    f.cards.length = 0;
    recordMerge(f, catalog, mergeSha);
    recordMain(f, catalog, mergeSha, "completed", "success");
    const past = required(f.github.lists?.[catalog]?.pastPrs.data);
    delete required(past.rows[0]).templateCommit;
    moveTarget(f);
    const [board] = f.project(first, context.fleet.forks, true, target);
    expect(board?.rows.find(({ repo }) => repo === catalog)).toMatchObject({
      group: "Not read",
      reason: "can't read CI",
    });
  });

  it("draws Not read when the rollout's merge has no merge commit, never an earlier run", () => {
    const f = fixture();
    f.cards.length = 0;
    const earlier = "c3".padEnd(40, "7");
    recordMerge(f, catalog, earlier, "2026-01-01T00:00:00Z");
    recordMain(f, catalog, earlier, "completed", "success");
    const past = required(f.github.lists?.[catalog]?.pastPrs.data);
    const prior = required(past.rows[0]);
    prior.templateCommit = older;
    const { mergeSha: _, templateCommit: __, ...withoutProof } = prior;
    past.rows = [{ ...withoutProof, number: 4242, mergedAt: captured.sweptAt }, prior];
    past.total = past.rows.length;
    moveTarget(f);
    const [board] = f.project(first, context.fleet.forks, true, target);
    const row = required(board?.rows.find(({ repo }) => repo === catalog));
    expect(row).toMatchObject({ group: "Not read", reason: "can't read CI" });
    expect(row.verify?.text).not.toBe("green");
  });

  it("keeps a confirmed merge on an old board after the fork moves to a newer target", () => {
    const f = fixture();
    const sha = "eec0f26".padEnd(40, "2");
    f.cards.push({ ...mergeCard(f, conversion), state: "applied", outcome: { mergeSha: sha } });
    recordMerge(f, conversion, sha);
    recordMain(f, conversion, sha, "completed", "success");
    const next = moveTarget(f);
    required(f.github.repos[conversion]).marker = next;
    const board = required(
      f
        .project(first, context.fleet.forks, true, target)
        .find(({ target: item }) => item === target),
    );
    expect(required(board.rows.find(({ repo }) => repo === conversion))).toMatchObject({
      group: "Done",
      merged: sha,
      verify: { text: "CI passed" },
    });
  });

  it("confirms a current merge receipt when an older saved sweep lacks its template commit", () => {
    const f = fixture();
    const applied = {
      ...mergeCard(f),
      state: "applied" as const,
      outcome: { mergeSha, mergedAt: captured.sweptAt },
    };
    f.cards.splice(0, f.cards.length, applied);
    recordMerge(f, catalog, mergeSha);
    recordMain(f, catalog, mergeSha, "completed", "success");
    delete required(required(f.github.lists?.[catalog]?.pastPrs.data).rows[0]).templateCommit;
    expect(f.row()).toMatchObject({
      group: "Done",
      merged: mergeSha,
      verify: { text: "CI passed" },
    });
  });

  it("confirms a current merge receipt when its PR carried a newer template main", () => {
    const f = fixture();
    const newer = "a".repeat(40);
    const sync = f.findCard();
    required(sync.bindings.find(({ name }) => name === "templateMain")).value = newer;
    f.pullFor().headMarker = newer;
    const applied = {
      ...mergeCard(f),
      threadId: sync.threadId,
      state: "applied" as const,
      outcome: { mergeSha, mergedAt: captured.sweptAt },
    };
    f.cards.splice(0, f.cards.length, sync, applied);
    recordMerge(f, catalog, mergeSha);
    recordMain(f, catalog, mergeSha, "completed", "success");
    delete required(required(f.github.lists?.[catalog]?.pastPrs.data).rows[0]).templateCommit;
    expect(
      required(
        f
          .project(sync.threadId, context.fleet.forks, true)[0]
          ?.rows.find(({ repo }) => repo === catalog),
      ),
    ).toMatchObject({
      group: "Done",
      merged: mergeSha,
      verify: { text: "CI passed" },
    });
  });

  it("restores an old sweep without a merge template commit and draws Not read", () => {
    const f = fixture();
    f.cards.length = 0;
    recordMerge(f, catalog, mergeSha);
    recordMain(f, catalog, mergeSha, "completed", "success");
    const past = required(f.github.lists?.[catalog]?.pastPrs.data);
    delete required(past.rows[0]).templateCommit;
    const lists = required(f.github.lists?.[catalog]);
    const restored = factsSchema.parse({
      ...emptyFacts(),
      github: {
        data: {
          lists: {
            [catalog]: {
              ...lists,
              issues: { read: lists.pullRequests.read },
              closedIssues: { read: lists.pullRequests.read },
            },
          },
          repos: {},
          planned: {},
        },
      },
    });
    lists.pastPrs = required(restored.github.data?.lists?.[catalog]?.pastPrs);
    moveTarget(f);
    const [board] = f.project(first, context.fleet.forks, true, target);
    expect(board?.rows.find(({ repo }) => repo === catalog)).toMatchObject({
      group: "Not read",
      reason: "can't read CI",
    });
  });

  it("draws a rollout thread's own commit after the target moves, never the current board", () => {
    const f = fixture();
    f.cards.length = 0;
    recordMerge(f, catalog, mergeSha);
    recordMain(f, catalog, mergeSha, "completed", "success");
    const next = moveTarget(f);
    const boards = f.project(first, context.fleet.forks, true, target);
    expect(boards.map((board) => board.target)).toEqual([target]);
    expect(boards[0]?.rows.find(({ repo }) => repo === catalog)).toMatchObject({ group: "Done" });
    expect(f.project(first, context.fleet.forks, true).map((board) => board.target)).toEqual([
      next,
    ]);
  });

  const unreadVariants: [string, (read: ReadRecord) => ReadRecord][] = [
    ["stale", (read) => ({ ...read, observedAt: old })],
    ["retained", (read) => ({ ...read, retainedFrom: old })],
    ["failed", (read) => ({ ...read, failure: "timeout" })],
    ["inferred", (read) => ({ ...read, inferred: true })],
    [
      "cut",
      (read) => ({ ...read, completeness: { kind: "cut", reason: "limit", read: 1, total: 2 } }),
    ],
  ];
  const proofParts = [
    "pull",
    "rules",
    "reviews",
    "first check",
    "second check",
    "first delta",
    "second delta",
  ] as const;
  it.each(
    proofParts.flatMap((part) =>
      unreadVariants
        .filter(([variant]) => !(variant === "stale" && part.endsWith("delta")))
        .map(([variant, change]) => [part, variant, change] as const),
    ),
  )("won't offer Merge on %s evidence that is %s", (part, _, change) => {
    const { proof, reads, row } = fixture();
    const keys = proof().reads;
    const key = {
      pull: keys.pull,
      rules: keys.rules,
      reviews: keys.reviews,
      "first check": keys.checks[0],
      "second check": keys.checks[1],
      "first delta": keys.delta[0],
      "second delta": keys.delta[1],
    }[part];
    reads.template = reads.template.map((read) => (read.object === key ? change(read) : read));
    expect(row().action).not.toBe("merge");
    expect(row().group).not.toBe("Ready to merge");
  });

  it.each(unreadVariants)(
    "requires the PR list, repo and sync variables when each is %s",
    (variant, change) => {
      const pulls = fixture();
      const listing = required(pulls.github.lists?.[catalog]).pullRequests;
      listing.read = change(listing.read);
      expectNotRead(pulls.row());
      const repo = fixture();
      repo.reads.github = repo.reads.github.map((read) =>
        read.object === catalog ? change(read) : read,
      );
      expectNotRead(repo.row());
      const vars = fixture();
      vars.reads.fleet = vars.reads.fleet.map((read) =>
        read.source === catalog
          ? variant === "stale"
            ? { ...read, observedAt: "2026-12-18T00:00:00Z" }
            : change(read)
          : read,
      );
      expectNotRead(vars.row());
    },
  );
  it("projects the 22 stored cards across both threads once, in fleet order", () => {
    const { board, project } = fixture();
    const a = board();
    const b = board(second);
    expect(project("unrelated-thread")).toEqual([]);
    expect(a.target).toBe(target);
    expect(a.cardIds).toHaveLength(5);
    expect(b.cardIds).toHaveLength(17);
    expect(a.rows).toEqual(b.rows);
    expect(a.rows.map(({ service }) => service)).toEqual(captured.services.map(({ id }) => id));
    expect(a.rows.find(({ service }) => service === "crs-catalog")?.sync).toMatchObject({
      result: "success",
      url: "https://github.com/Azure/osdu-spi-crs-catalog/actions/runs/50446130535",
    });
    expect(() =>
      RolloutBoardSchema.parse({ target: a.target, rows: a.rows, laneRoom: a.laneRoom }),
    ).not.toThrow();
  });

  it("reads 2 ready and 15 needing review when delta evidence is fresh and CodeQL neutral passes", () => {
    const { board } = fixture();
    const rows = board().rows;
    expect(
      rows
        .filter(({ group, action }) => group === "Ready to merge" && action === "merge")
        .map(({ service, pr }) => [service, pr?.number]),
    ).toEqual([
      ["crs-catalog", 94],
      ["crs-conversion", 85],
    ]);
    expect(
      rows.filter(
        ({ group, action }) => group === "Needs your review on GitHub" && action === "review",
      ),
    ).toHaveLength(15);
    expect(rows.find(({ service }) => service === "schema")?.checks).toEqual({
      green: 2,
      total: 2,
    });
  });

  it("words each row as Next move does and keeps Review only while review is required", () => {
    const f = fixture();
    expect(f.row()).toMatchObject({
      group: "Ready to merge",
      status: "approved · checks passed",
      lead: "approved",
      version: target.slice(0, 7),
    });
    expect(f.row("schema")).toMatchObject({
      group: "Needs your review on GitHub",
      status: "review required · checks passed",
    });
    const pending = (repo?: string) => {
      const check = required(f.proof(repo).checks?.runs[0]);
      check.status = "IN_PROGRESS";
      delete check.conclusion;
    };
    pending("Azure/osdu-spi-schema");
    expect(f.row("schema")).toMatchObject({
      group: "Needs your review on GitHub",
      action: "review",
      status: "review required · checks running",
    });
    pending();
    expect(f.row()).toMatchObject({
      group: "Running",
      status: "approved · checks running",
      lead: "approved",
    });
    expect(f.row().action).toBeUndefined();
  });

  it("reads the rollout as Rolling out, counts forks on the target and links the change", () => {
    const f = fixture();
    f.cards.length = 0;
    const board = () => required(f.project(first, context.fleet.forks, true)[0]);
    const before = required(board().onTarget);
    expect(board()).toMatchObject({
      state: "Rolling out",
      compare: `https://github.com/${TEMPLATE_REPO}/commit/${target}`,
    });
    recordMerge(f, catalog, mergeSha);
    recordMain(f, catalog, mergeSha, "in_progress");
    expect(board().rows.find(({ repo }) => repo === catalog)).toMatchObject({
      group: "Merged, verifying",
      receipt: "outside",
      status: "merged 706dcda · CI running",
    });
    expect(board().onTarget).toBe(before + 1);
    f.facts.github = { error: "read failed" };
    expect(board().state).toBe("Not read");
  });

  it("keeps a stop on a recovery row after its replacement PR leaves Stopped", () => {
    const f = fixture();
    f.cards.length = 0;
    const pr = f.pullFor();
    f.facts.rolloutStops = {
      [catalog]: {
        why: "real",
        where: "PR",
        run: 123,
        at: captured.sweptAt,
        pr: pr.number,
        head: "f".repeat(40),
        recovering: true,
      },
    };
    const [board] = f.project(first, context.fleet.forks, true);
    expect(board?.rows.find(({ repo }) => repo === catalog)).toMatchObject({
      group: "Ready to merge",
      stop: "CI failed on its PR · recovering",
      tone: "stopped",
    });
  });

  it("holds a fork whose required check failed while another is still pending", () => {
    const f = fixture();
    const runs = required(f.proof("Azure/osdu-spi-schema").checks?.runs);
    const codeql = required(runs.find(({ context }) => context === "CodeQL"));
    codeql.status = "COMPLETED";
    codeql.conclusion = "FAILURE";
    const other = required(runs.find(({ context }) => context !== "CodeQL"));
    other.status = "IN_PROGRESS";
    delete other.conclusion;
    const row = f.row("schema");
    expect(row).toMatchObject({
      group: "Held",
      reason: expect.stringContaining("CodeQL: failing"),
    });
    expect(row.action).toBeUndefined();
  });

  it("reads a scheduled Sync Template failure on a fork with no PR", () => {
    const f = fixture();
    f.cards.length = 0;
    const board = () => required(f.project(first, context.fleet.forks, true)[0]);
    const repo = "Azure/osdu-spi-register";
    const sync = f.pullFor(repo);
    const list = f.pull(repo);
    list.rows = list.rows.filter(({ number }) => number !== sync.number);
    list.total = list.rows.length;
    const idle = required(board().rows.find((row) => row.repo === repo));
    expect(idle).toMatchObject({ group: "Not started", status: "no PR" });
    const run: RunFact = {
      id: 456,
      name: "Sync Template",
      path: ".github/workflows/sync-template.yml",
      event: "schedule",
      status: "completed",
      conclusion: "failure",
      createdAt: captured.sweptAt,
      updatedAt: captured.sweptAt,
      branch: "main",
      sha: "a".repeat(40),
      title: "Sync Template",
      attempt: 1,
      url: `https://github.com/${idle.repo}/actions/runs/456`,
    };
    const prior = f.facts.runs.data?.[idle.repo];
    f.facts.runs = {
      at: captured.sweptAt,
      data: {
        ...f.facts.runs.data,
        [idle.repo]: { main: [], cascade: [], sync: [], ...prior, template: [run] },
      },
    };
    expect(board().rows.find(({ repo }) => repo === idle.repo)).toMatchObject({
      group: "Held",
      status: "sync failed",
      tone: "failed",
      sync: { result: "failure", url: run.url },
    });
    const synced = (approvedAt: number): Card => ({
      id: "sync-register",
      tool: "sync_template",
      threadId: first,
      tier: "change",
      state: "applied",
      target: { repo, label: repo },
      bindings: [
        { name: "templateCommit", value: target },
        { name: "templateTarget", value: target },
      ],
      args: {},
      approvedAt,
      outcome: { runUrl: `https://github.com/${repo}/actions/runs/400`, workflowResult: "success" },
    });
    f.cards.push(synced(Date.parse(captured.sweptAt) - 60_000));
    expect(board().rows.find((row) => row.repo === repo)).toMatchObject({ status: "sync failed" });
    f.cards.splice(-1, 1, synced(Date.parse(captured.sweptAt) + 60_000));
    expect(board().rows.find((row) => row.repo === repo)?.status).not.toBe("sync failed");
  });

  it("names a merge made outside the app as outside even when a card raised it", () => {
    const f = fixture();
    f.cards.splice(0, f.cards.length, {
      ...mergeCard(f),
      state: "applied",
      outcome: {
        mergeSha,
        mergedAt: captured.sweptAt,
        merge: { source: "outside", mergedBy: { id: 7, login: "someone" } },
      },
    });
    recordMerge(f, catalog, mergeSha);
    expect(f.row()).toMatchObject({ merged: mergeSha, receipt: "outside" });
  });

  it("carries a stop on its fork's recovery row beside the Merge", () => {
    const f = fixture();
    const pr = f.pullFor();
    f.cards.length = 0;
    f.facts.rolloutStops = {
      [catalog]: {
        why: "real",
        where: "PR",
        run: 123,
        at: captured.sweptAt,
        pr: pr.number,
        head: pr.headSha,
      },
    };
    const [board] = f.project(first, context.fleet.forks, true);
    expect(board?.rows.find(({ repo }) => repo === catalog)).toMatchObject({
      group: "Ready to merge",
      action: "merge",
      tone: "stopped",
      stop: expect.any(String),
    });
  });

  it("holds a fork on a genuinely failed required check", () => {
    const { proof, row } = fixture();
    const schema = proof("Azure/osdu-spi-schema");
    const check = required(schema.checks?.runs.find(({ context }) => context === "CodeQL"));
    check.status = "COMPLETED";
    check.conclusion = "FAILURE";
    expect(row("schema")).toMatchObject({
      group: "Held",
      reason: expect.stringContaining("CodeQL: failing"),
      checks: { green: 1, total: 2 },
    });
  });

  it("reports each cut delta as not read even when another hold is known", () => {
    const { board, deltaReads, reads } = fixture();
    reads.template = reads.template.map((read) =>
      deltaReads.has(read.object)
        ? { ...read, completeness: { kind: "cut", reason: "test limit", read: 1, total: 2 } }
        : read,
    );
    expect(board().rows.map(({ group, reason }) => [group, reason])).toEqual(
      Array.from({ length: 17 }, () => ["Not read", "template delta not read"]),
    );
  });

  it("keeps a persisted card visible when the saved fleet no longer lists its fork", () => {
    const { findCard, project } = fixture();
    const card = findCard();
    const fleet = context.fleet.forks.filter(({ repo }) => repo !== catalog);
    const row = project(card.threadId, fleet)[0]?.rows.find(
      ({ repo }) => repo.toLowerCase() === catalog.toLowerCase(),
    );
    expect(row).toMatchObject({ group: "Not read", card: { id: card.id } });
    expect(row?.action).toBeUndefined();
  });

  it("places a cut review ahead of REVIEW_REQUIRED and a cut check ahead of an n-of-m count", () => {
    const { proof, reads, row } = fixture();
    const partition = "Azure/osdu-spi-partition";
    const cut = { kind: "cut", reason: "test limit", read: 1, total: 2 } as const;
    const cutRead = (key: string) => {
      reads.template = reads.template.map((read) =>
        read.object === key ? { ...read, completeness: cut } : read,
      );
    };
    cutRead(proof(partition).reads.reviews);
    expect(row("partition")).toMatchObject({
      group: "Not read",
      reason: "bound approval not read",
    });
    cutRead(required(proof().reads.checks[0]));
    expect(row()).toMatchObject({ group: "Not read", checks: "not read" });
  });

  it("gives a newer live card precedence and keeps its owning thread", () => {
    const { row, findCard, cards, board } = fixture();
    const sync = findCard();
    const merge = {
      id: "new-merge",
      threadId: first,
      tool: "merge_pr",
      tier: "change" as const,
      target: sync.target,
      bindings: [{ name: "templateCommit", value: target }],
      args: { number: 94 },
    };
    cards.push({ ...merge, state: "pending" });
    expect(row()).toMatchObject({
      group: "Waiting for you",
      card: { id: merge.id, threadId: first },
    });
    expect(board(second).rows).toEqual(board().rows);
    for (const [state, group] of [
      ["approved", "Running"],
      ["waiting", "Held"],
      ["executing", "Running"],
      ["unknown", "Not read"],
    ] as const) {
      cards.pop();
      cards.push({ ...merge, state });
      expect(row()).toMatchObject({ group, card: { state } });
      expect(row().action).toBeUndefined();
    }
  });

  it("suppresses Merge while a fork already has a live card", () => {
    const { liveRepos, row } = fixture();
    liveRepos.add(catalog.toLowerCase());
    expect(row().group).toBe("Ready to merge");
    expect(row().action).toBeUndefined();
  });

  it("holds a terminal re-raise with its reason and releases the row when a newer card arrives", () => {
    const { row, findCard, cards } = fixture();
    const sync = findCard();
    cards.push({ ...sync, id: "retry", state: "binding failed", outcome: { reason: "lane full" } });
    expect(row()).toMatchObject({ group: "Held", reason: "lane full", action: "sync" });
    cards.push({ ...sync, id: "accepted" });
    expect(row().group).toBe("Ready to merge");
  });

  it.each(["declined", "not applied", "binding failed", "invalidated"] as const)(
    "offers the next move after a %s merge card",
    (state) => {
      const { findCard, cards, row, pullFor } = fixture();
      cards.push({
        ...findCard(),
        id: "merge-retry",
        tool: "merge_pr",
        state,
        bindings: [{ name: "templateCommit", value: target }],
        args: { number: 94 },
        outcome: { reason: "Stopped" },
      });
      expect(row()).toMatchObject({ group: "Held", reason: "Stopped", action: "merge" });
      pullFor().draft = true;
      expect(row()).toMatchObject({ group: "Held", reason: "Stopped", action: "sync" });
    },
  );

  it("distinguishes a sent sync with no PR from a fork that has not started", () => {
    const { row, findCard, cards, pull, pullFor } = fixture();
    const listing = pull();
    const pr = pullFor();
    listing.rows = listing.rows.filter((item) => item !== pr);
    listing.total = listing.rows.length;
    const sync = findCard();
    delete sync.outcome?.workflowResult;
    expect(row()).toMatchObject({
      group: "Running",
      reason: "PR not read yet",
      sync: { result: "not read yet" },
    });
    required(sync.outcome).workflowResult = "success";
    expect(row()).toMatchObject({ group: "Running", reason: "PR not read yet" });
    required(sync.outcome).workflowResult = "failure";
    expect(row()).toMatchObject({ group: "Held", reason: "failure", action: "sync" });
    cards.splice(cards.indexOf(sync), 1);
    expect(row().group).toBe("Not started");
  });

  it("requires a fresh repository read even when no PR remains to evaluate", () => {
    const f = fixture();
    recordMerge(f, catalog, mergeSha);
    recordMain(f, catalog, mergeSha, "in_progress");
    expect(f.row()).toMatchObject({ group: "Merged, verifying", review: undefined });
    f.reads.github = f.reads.github.map((read) =>
      read.object === catalog ? { ...read, observedAt: old } : read,
    );
    expectNotRead(f.row());
  });

  it("reports Not read when two template PRs cover the same target", () => {
    const { pull, pullFor, row } = fixture();
    const list = pull();
    list.rows.push({ ...pullFor(), number: 9999, head: "template-sync/twin" });
    list.total = list.rows.length;
    expectNotRead(row());
    expect(row().pr).toBeUndefined();
  });

  it("holds a PR carrying an older template marker and cannot claim one with no marker", () => {
    const { pullFor, row } = fixture();
    pullFor().headMarker = "831a536cfae6cf9599a40386579ded2c6545689f";
    expect(row()).toMatchObject({ group: "Held", reason: "PR carries 831a536, not the target" });
    delete pullFor().headMarker;
    expectNotRead(row());
  });

  it("draws the same board in a thread that contributed only a pending merge", () => {
    const { cards, findCard, board } = fixture();
    cards.push({
      ...findCard(),
      id: "only-merge",
      threadId: "merge-thread",
      tool: "merge_pr",
      state: "pending",
      bindings: [{ name: "templateCommit", value: target }],
      args: { number: 94 },
    });
    expect(board("merge-thread").cardIds).toEqual(["only-merge"]);
    expect(board("merge-thread").rows).toEqual(board().rows);
  });

  it("draws unread rows without a saved sweep", () => {
    const { cards } = fixture();
    const [board] = projectRolloutBoards({
      cards,
      threadId: first,
      forks: context.fleet.forks,
      laneRoom: "not read",
      liveRepos: new Set(),
    });
    expect(required(board).rows).toHaveLength(17);
    for (const row of required(board).rows) expectNotRead(row);
  });

  it.each([
    [
      "automation author",
      "template automation author not proved",
      (pr) => {
        delete pr.authorApp;
      },
    ],
    [
      "PR state",
      "open pull request not proved",
      (pr) => {
        delete pr.state;
      },
    ],
    [
      "merge state",
      "merge state UNKNOWN",
      (pr) => {
        pr.mergeState = "UNKNOWN";
      },
    ],
  ] satisfies [string, string, (pr: ReturnType<ReturnType<typeof fixture>["pullFor"]>) => void][])(
    "uses structured unread flags for %s",
    (_, reason, unread) => {
      const { pullFor, row } = fixture();
      unread(pullFor());
      expect(row().group).toBe("Not read");
      expect(row().reason).toContain(reason);
      expect(row().action).toBeUndefined();
    },
  );

  it("moves a fork on target to verification even with a pending card", () => {
    const f = fixture();
    const { row, findCard, github } = f;
    recordMerge(f, catalog, mergeSha);
    recordMain(f, catalog, mergeSha, "in_progress");
    findCard().state = "pending";
    expect(row().group).toBe("Merged, verifying");
    const list = required(github.lists?.[catalog]).pullRequests;
    list.read = {
      ...list.read,
      completeness: { kind: "cut", reason: "pullRequests", read: 1, total: 2 },
    };
    expect(row().group).toBe("Not read");
  });

  it("does not claim an unproved marker covers the target", () => {
    const { findCard, facts, pullFor, row } = fixture();
    const newer = "a".repeat(40);
    pullFor().headMarker = newer;
    expect(row().group).toBe("Not read");
    const sync = findCard();
    required(sync.bindings.find(({ name }) => name === "templateMain")).value = newer;
    expect(row().carried).toBe(newer);
    expect(facts.github.data?.repos[TEMPLATE_REPO]?.head?.sha).toBe(target);
  });
});
