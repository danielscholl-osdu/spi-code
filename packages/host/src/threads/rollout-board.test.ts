// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { CardSchema, RolloutBoardSchema } from "@spi-code/contracts";
import {
  createContext,
  emptyFacts,
  type Facts,
  type FleetFacts,
  fleetOf,
  type GithubFacts,
  type ReadRecord,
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
  reads: Required<Pick<SweepReads, "github" | "template" | "fleet">>;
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
  rollout: { lanes: captured.lanes },
  clock: { now: () => now },
});

function expectNotRead(row: { group: string; action?: string | undefined }) {
  expect(row.group).toBe("Not read");
  expect(row.action).toBeUndefined();
}

function fixture() {
  const seed = structuredClone(captured);
  const { github, template, reads } = seed;
  for (const repo of Object.values(github.repos))
    repo.prs = github.lists?.[repo.repo]?.pullRequests.data?.rows ?? [];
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
    fleet: { data: { vars: seed.vars } },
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
  const project = (threadId = first, forks = context.fleet.forks) =>
    projectRolloutBoards({
      cards,
      threadId,
      forks,
      laneRoom: { available: 5, cap: 5 },
      sweep: { facts, context, reads },
      readAt: captured.sweptAt,
      liveRepos,
    });
  const board = (threadId = first) => required(project(threadId)[0]);
  const row = (service = "crs-catalog") =>
    required(board().rows.find((item) => item.service === service));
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
    project,
    proof,
    pull,
    pullFor,
    reads,
    row,
  };
}

describe("thread rollout boards", () => {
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
    for (const state of ["approved", "waiting", "executing", "unknown"] as const) {
      cards.pop();
      cards.push({ ...merge, state });
      expect(row()).toMatchObject({ group: "Running", card: { state } });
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
    const { github, pull, pullFor, reads, row } = fixture();
    required(github.repos[catalog]).marker = target;
    const pr = pullFor();
    const list = pull();
    list.rows = list.rows.filter((item) => item !== pr);
    list.total = list.rows.length;
    expect(row()).toMatchObject({ group: "Done", review: undefined });
    reads.github = reads.github.map((read) =>
      read.object === catalog ? { ...read, observedAt: old } : read,
    );
    expectNotRead(row());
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

  it("puts a fork on target in Done before a pending card", () => {
    const { row, findCard, github, pull, pullFor } = fixture();
    const pr = pullFor();
    const listing = pull();
    listing.rows = listing.rows.filter((item) => item !== pr);
    listing.total = listing.rows.length;
    findCard().state = "pending";
    required(github.repos[catalog]).marker = target;
    expect(row().group).toBe("Done");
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
