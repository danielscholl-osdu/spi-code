// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PastPrFact, PrFact } from "@spi-code/core";
import { expect, it, vi } from "vitest";
import {
  check,
  driveMerge,
  fixtureFork,
  ghUsage,
  mergeSimulation,
  need,
  noGhAuth,
  pullUrl,
  review,
  useMergeFixture,
  validSweep,
} from "../../test/merge-pr-fixture.js";
import { phaseControl } from "./phase-controls.js";
import type { PhaseEvidence } from "./phase-evidence.js";

useMergeFixture();

const events = ({ engine, input }: ReturnType<typeof mergeSimulation>) =>
  engine.eventsSince(input.threadId, 0);
const notesOf = (sim: ReturnType<typeof mergeSimulation>) =>
  events(sim).flatMap((event) => (event.type === "thread.note" ? [event.text] : []));
const stopsOf = (sim: ReturnType<typeof mergeSimulation>) =>
  events(sim).filter((event) => event.type === "thread.note" && event.kind === "stop");

it("releases the scheduled Merge gate on captured missing-marker answers and finishes the rollout", async () => {
  const sim = mergeSimulation(await validSweep(), 9, true);
  try {
    for (const { repo, fixture } of sim.rows) {
      Object.assign(fixture.routes, {
        [`repos/${repo}/actions/workflows/validate.yml/runs?status=success&branch=main&event=push&per_page=10`]:
          {
            json: { total: 0, runs: [] },
          },
      });
    }
    sim.tick(16 * 60_000);
    await expect(sim.readScope()).resolves.toEqual({ failed: false });
    await sim.drive();
    expect(sim.log).toEqual([]);

    sim.tick(10 * 60_000);
    await expect(sim.readScope(true)).resolves.toEqual({ failed: true });
    await sim.drive();
    expect(sim.log).toEqual([]);
    expect(sim.plan.gate).toMatchObject({ code: "scheduled-sync", forks: ["first"] });

    await expect(sim.readScope()).resolves.toEqual({ failed: false });
    await sim.drive();
    expect(sim.log).toEqual(["first"]);

    for (let minute = 0; minute < 20; minute++) {
      sim.tick();
      await sim.readScope();
      await sim.drive();
    }
    expect([...sim.log].sort()).toEqual(sim.rows.map(({ service }) => service).sort());
    const { threadId, phaseId } = sim.input;
    expect(sim.phases.readStored({ threadId, phaseId }).phase.state).toBe("done");
  } finally {
    await sim.close();
  }
});

it.each([72, 173, 274])(
  "keeps a five-wide Merge batch through equivalent read commits: seed %i",
  async (seed) => {
    const sim = mergeSimulation(await validSweep(), seed, false, false, true);
    try {
      sim.read();
      await sim.drive();
      expect(sim.log).toEqual(["first"]);
      sim.tick(5 * 60_000);
      let word = seed;
      let readCommits = 0;
      sim.onSend(() => {
        word = (Math.imul(word, 1664525) + 1013904223) >>> 0;
        if (readCommits === 0 || word % 3 !== 0) {
          sim.repeatRead();
          readCommits++;
        }
      });
      await sim.drive();
      expect(sim.log.slice(1)).toHaveLength(5);
      sim.restart();
      sim.tick(5 * 60_000);
      await sim.drive();
      expect(sim.log).toHaveLength(8);
      expect(new Set(sim.log).size).toBe(8);
      expect(readCommits).toBeGreaterThan(0);
    } finally {
      await sim.close();
    }
  },
);

it.each([
  { change: "scoped", sends: 5 },
  { change: "sweep", sends: 5 },
  { change: "own merge", sends: 5, ownMerge: true },
  { change: "sibling PR behind", sends: 5, ownMerge: true, behind: true },
  { change: "push run at merge SHA", sends: 5, ownMerge: true, push: true },
  {
    change: "sibling PR behind and push run at merge SHA",
    sends: 5,
    ownMerge: true,
    behind: true,
    push: true,
  },
  { change: "sibling PR head moved", sends: 2, ownMerge: true, behind: true, push: true },
  { change: "push run at another SHA", sends: 2, ownMerge: true, behind: true, push: true },
  {
    change: "another fork's sibling PR behind",
    sends: 2,
    ownMerge: true,
    behind: true,
    push: true,
  },
  { change: "sibling PR lost approval", sends: 2, ownMerge: true, behind: true, push: true },
  { change: "another fork merged by hand", sends: 2, ownMerge: true },
  { change: "own merge on another commit", sends: 2, ownMerge: true },
  { change: "changed sent fork", sends: 1 },
  { change: "environment", sends: 1 },
])(
  "checks read equivalence during the next Merge binding: $change",
  async ({ change, sends, ownMerge, behind, push }) => {
    const sim = mergeSimulation(await validSweep(), 72, true, false, true);
    try {
      sim.tick(29 * 60_000);
      sim.read();
      await sim.drive();
      expect(sim.log).toEqual(["first"]);
      sim.tick(5 * 60_000);
      let fired = false;
      let changedAgain = false;
      const pullRequests = (evidence: NonNullable<PhaseEvidence>, repo: string, prs: PrFact[]) => {
        const github = need(evidence.source.facts.github.data);
        const row = need(github.repos[repo]);
        row.prs = prs;
        row.openPrs = prs.length;
        need(github.lists?.[repo]).pullRequests.data = { rows: prs, total: prs.length };
      };
      const pastPullRequests = (
        evidence: NonNullable<PhaseEvidence>,
        repo: string,
        rows: PastPrFact[],
      ) => {
        const github = need(evidence.source.facts.github.data);
        need(github.repos[repo]).pastPrs = rows;
        const lists = need(github.lists?.[repo]);
        lists.pastPrs = {
          ...lists.pastPrs,
          data: { rows, wholeSince: rows[0]?.updatedAt ?? null },
        };
      };
      const mergePast = (evidence: NonNullable<PhaseEvidence>, row: (typeof sim.rows)[number]) => {
        const at = new Date(sim.t).toISOString();
        pastPullRequests(evidence, row.repo, [
          {
            number: row.number,
            title: row.pr.title,
            url: row.pr.url,
            head: row.pr.head,
            base: "main",
            createdAt: row.pr.createdAt,
            updatedAt: at,
            mergedAt: at,
            mergeSha: row.mergeSha,
            templateCommit: sim.draft.commit.sha,
          },
          ...(need(evidence.source.facts.github.data?.repos[row.repo]).pastPrs ?? []).map(
            (past) => ({ ...past, updatedAt: at }),
          ),
        ]);
      };
      const mainRun = (
        evidence: NonNullable<PhaseEvidence>,
        row: (typeof sim.rows)[number],
        sha: string,
      ) => {
        const runs = need(evidence.source.facts.runs.data?.[row.repo]).main;
        const at = new Date(sim.t).toISOString();
        runs.unshift({
          id: 990 + runs.length,
          name: "Validation",
          path: ".github/workflows/validate.yml",
          event: "push",
          status: "in_progress",
          createdAt: at,
          updatedAt: at,
          sha,
          title: `Merge pull request #${row.number}`,
          url: `${row.pr.url}/checks`,
          attempt: 1,
        });
      };
      const alterSibling = (
        evidence: NonNullable<PhaseEvidence>,
        repo: string,
        change: Partial<PrFact>,
      ) => {
        const prs = need(evidence.source.facts.github.data?.repos[repo]).prs;
        pullRequests(
          evidence,
          repo,
          prs.map((pr) => (pr.number === 900 ? { ...pr, ...change } : pr)),
        );
      };
      const showMerge = (evidence: NonNullable<PhaseEvidence>, row: (typeof sim.rows)[number]) => {
        const { repo, mergeSha, number } = row;
        const github = need(evidence.source.facts.github.data?.repos[repo]);
        github.head = { sha: mergeSha, at: new Date(sim.t).toISOString() };
        github.marker = sim.draft.commit.sha;
        mergePast(evidence, row);
        pullRequests(
          evidence,
          repo,
          github.prs.filter((pr) => pr.number !== number),
        );
        if (behind) alterSibling(evidence, repo, { mergeState: "BEHIND" });
        if (push) mainRun(evidence, row, mergeSha);
        const facts = need(evidence.model?.forks.find((fork) => fork.repo === repo)?.phaseEvidence);
        delete facts.pr;
        facts.mainMarker = sim.draft.commit.sha;
        facts.latestMerge = {
          sha: mergeSha,
          number,
          at: new Date(row.mergedAt).toISOString(),
          url: row.pr.url,
        };
        facts.latestSettlement = { state: "pending", why: "awaiting" };
      };
      const arm = () =>
        sim.interrupt(sim.calls + 1, (kind) => {
          const last = sim.rows.find(({ service }) => service === sim.log.at(-1));
          if (
            !fired &&
            kind === "read" &&
            last &&
            sim.log.length >= 2 &&
            sim.phases.attempt(sim.phase.id, last.service)?.state === "applied"
          ) {
            fired = true;
            if (change === "sweep") sim.fullSweep();
            else {
              const refreshed = sim.repeatRead();
              if (ownMerge) showMerge(refreshed, last);
              else if (change === "changed sent fork")
                need(refreshed.source.facts.github.data?.repos[last.repo]).prsUnread = true;
              else if (change === "environment") refreshed.environment = "held";
            }
          } else if (
            fired &&
            sends === 2 &&
            !changedAgain &&
            kind === "read" &&
            sim.log.length >= 3 &&
            last &&
            sim.phases.attempt(sim.phase.id, last.service)?.state === "applied"
          ) {
            changedAgain = true;
            const refreshed = sim.repeatRead();
            showMerge(refreshed, last);
            if (change === "sibling PR head moved")
              alterSibling(refreshed, last.repo, { headSha: "8".repeat(40) });
            else if (change === "push run at another SHA") mainRun(refreshed, last, "a".repeat(40));
            else if (change === "own merge on another commit") {
              const github = need(refreshed.source.facts.github.data?.repos[last.repo]);
              github.head = { ...need(github.head), sha: "7".repeat(40) };
              github.marker = "6".repeat(40);
            } else if (change === "another fork merged by hand")
              mergePast(
                refreshed,
                need(sim.rows.find(({ service }) => !sim.log.includes(service))),
              );
            else if (change === "another fork's sibling PR behind") {
              const unsent = need(sim.rows.find(({ service }) => !sim.log.includes(service)));
              alterSibling(refreshed, unsent.repo, { mergeState: "BEHIND" });
            } else if (change === "sibling PR lost approval")
              alterSibling(refreshed, last.repo, { reviewDecision: "REVIEW_REQUIRED" });
          }
          arm();
        });
      arm();
      const committed = sim.read();
      if (ownMerge) {
        committed.source.facts.runs.data ??= {};
        const runs = committed.source.facts.runs.data;
        for (const { repo, pr } of sim.rows) {
          runs[repo] = { sync: [], template: [], cascade: [], main: [] };
          pastPullRequests(committed, repo, [
            {
              number: 2,
              title: pr.title,
              url: `https://github.com/${repo}/pull/2`,
              head: pr.head,
              base: "main",
              createdAt: "2026-11-01T08:00:00.000Z",
              updatedAt: "2026-11-01T09:00:20.000Z",
              mergedAt: "2026-11-01T09:00:00.000Z",
              mergeSha: "5".repeat(40),
            },
          ]);
          const { headMarker: _headMarker, ...sibling } = pr;
          pullRequests(committed, repo, [
            pr,
            {
              ...sibling,
              number: 900,
              title: "chore: refresh notices",
              head: "chore/notice-refresh/main",
              headSha: "9".repeat(40),
              url: `https://github.com/${repo}/pull/900`,
              draft: change !== "sibling PR lost approval",
              mergeState: "BLOCKED",
              reviewDecision:
                change === "sibling PR lost approval" ? "APPROVED" : "REVIEW_REQUIRED",
              labels: [],
            },
          ]);
        }
      }
      if (change === "scoped") {
        const model = need(committed.model);
        model.lanes.cap = 7;
        need(model.phaseEvidence).laneLoad.cap = 7;
      }
      if (change === "environment") {
        for (const fork of need(committed.model).forks)
          fork.borrow = {
            pr: false,
            merge: false,
            run: false,
            proved: { pr: true, merge: true, run: true },
          };
        for (const row of sim.rows) {
          const reviews = `${pullUrl(row.repo, row.number)}/reviews?per_page=100&page=1`;
          const routes = fixtureFork(row.repo, row.base, row.pr, "docs/adr.md").routes;
          routes[reviews] = need(row.fixture.routes[reviews]);
          Object.assign(row.fixture.routes, routes);
        }
      }
      await sim.drive(undefined, () => (change === "sweep" && fired ? undefined : committed));
      expect(fired).toBe(true);
      expect(sim.log.slice(1)).toHaveLength(sends);
      if (sends === 2) expect(changedAgain).toBe(true);
    } finally {
      await sim.close();
    }
  },
);

it.each([11, 333, 9001, 4242, 77777, 123, 5150, 8080])(
  "keeps the seat 2 forge oracle through seeded reads: %i",
  async (seed) => {
    const sim = mergeSimulation(await validSweep(), seed, false, false, true);
    try {
      let word = seed;
      let reads = 0;
      const arm = () =>
        sim.interrupt(sim.calls + 1, () => {
          word = (Math.imul(word, 1664525) + 1013904223) >>> 0;
          if ((word >>> 16) % 12 === 0) {
            sim.repeatRead();
            reads++;
          }
          arm();
        });
      arm();
      sim.read();
      for (let i = 0; i < 60; i++) {
        await sim.drive();
        expect(sim.plan.stops).toEqual([]);
        sim.tick();
        if (i === 17) {
          sim.restart();
          arm();
        }
      }
      expect(new Set(sim.log).size).toBe(sim.log.length);
      expect(sim.log).toHaveLength(8);
      expect(reads).toBeGreaterThan(0);
    } finally {
      await sim.close();
    }
  },
  60_000,
);

it("does not stop on search's December 14 scheduled run timing", async () => {
  const sim = mergeSimulation(await validSweep(), 72, true);
  try {
    sim.scheduledHistory(
      21 * 60_000 + 31_000,
      [
        [21, "08:17:34", "08:17:57"],
        [20, "08:13:13", "08:13:37"],
        [19, "08:12:07", "08:12:30"],
        [18, "08:13:50", "08:14:12"],
        [17, "08:14:55", "08:15:07"],
        [16, "08:17:07", "08:17:20"],
        [15, "08:19:12", "08:19:24"],
        [14, "08:21:11", "08:21:31"],
        [13, "08:17:37", "08:17:57"],
        [12, "08:17:32", "08:17:50"],
      ].map(([date, start, end]) => ({
        created_at: `2026-12-${date}T${start}Z`,
        updated_at: `2026-12-${date}T${end}Z`,
      })),
    );
    await driveMerge(sim, 50);
    expect(sim.log).toHaveLength(5);
    expect(stopsOf(sim)).toEqual([]);
  } finally {
    await sim.close();
  }
});

it.each(["no scoped row", "stale sweep", "unread fork"] as const)(
  "does not start a scheduled clock from a %s hours after the slot",
  async (mode) => {
    const sim = mergeSimulation(await validSweep(), 72, true, false, true);
    try {
      for (let i = 0; i < 12; i++) {
        sim.tick(20 * 60_000);
        sim.phases.markSeen();
      }
      sim.delayScheduled(mode === "unread fork" ? "not read" : "running");
      if (mode === "no scoped row") {
        const evidence = sim.read();
        evidence.schedule = { crons: evidence.schedule.crons };
        delete evidence.source.facts.rolloutRead;
      } else {
        sim.read();
        if (mode === "stale sweep") sim.fullSweep();
      }
      await sim.drive();
      expect(sim.plan.gate).toMatchObject({ code: "scheduled-sync" });
      if (mode !== "no scoped row") expect(sim.plan.gate).toMatchObject({ forks: ["last"] });
      expect(sim.plan.stops).toEqual([]);
      expect(sim.log).toEqual([]);
      expect(stopsOf(sim)).toEqual([]);
    } finally {
      await sim.close();
    }
  },
);

it("does not schedule a wait for a done or closed phase", async () => {
  const sim = mergeSimulation(await validSweep(), 72, true);
  try {
    await driveMerge(sim, 55);
    expect(sim.log).toHaveLength(5);
    sim.delayScheduled("running");
    const evidence = sim.read();
    const phase = need(sim.phases.read(sim.phase.id));
    for (const state of ["active", "ended"] as const) {
      const view = sim.runner.view(evidence, { ...phase, state });
      expect(view.plan.gate?.code).toBe("inactive");
      expect(view.waits.filter(({ id }) => id.includes(":sync:scheduled:"))).toEqual([]);
    }
  } finally {
    await sim.close();
  }
});

it.each([
  "changed fact",
  "campaign",
  "scope",
  "scope read time",
  "scope current",
  "list read time",
  "pause",
  "newer commit",
  "stop",
  "quiet time",
] as const)("stops a Merge batch before the next write on a %s", async (change) => {
  const sim = mergeSimulation(await validSweep(), 72, change === "quiet time", false, true);
  try {
    if (change === "quiet time") sim.tick(25 * 60_000);
    sim.read();
    await sim.drive();
    sim.tick(5 * 60_000);
    if (change === "quiet time") {
      const near = sim.slot + (24 * 60 - 30) * 60_000 - 1_000;
      while (sim.t < near) {
        sim.tick(Math.min(20 * 60_000, near - sim.t));
        sim.phases.markSeen();
      }
    }
    if (change === "scope current") {
      const snapshot = sim.read();
      need(snapshot.source.facts.rolloutRead?.forks[need(sim.rows.at(-1)).repo]).scheduledRun =
        "running";
    }
    sim.onSend(() => {
      if (change === "pause")
        sim.phases.operate("pause", { ...sim.input, confirmation: "" }, "You");
      else if (change === "newer commit") sim.moveMain(true);
      else if (change === "quiet time") sim.repeatRead(2_000);
      else if (change === "stop") {
        const { service, repo, run } = need(sim.rows.at(-1));
        sim.phases.updateStops(sim.phase.id, [
          {
            service,
            repo,
            id: `${repo}:main:${run}`,
            code: "main-failed",
            run,
            at: new Date(sim.t).toISOString(),
          },
        ]);
      } else {
        const next = sim.repeatRead();
        const { repo } = need(sim.rows.at(-1));
        const scope = need(next.source.facts.rolloutRead);
        if (change === "campaign")
          next.source.facts.rolloutCampaign = { from: next.now.toISOString() };
        else if (change === "scope") need(scope.forks[repo]).checksEnded = false;
        else if (change === "scope read time") need(scope.forks[repo]).readAt = null;
        else if (change === "scope current") delete next.schedule.currentReadAt;
        else if (change === "list read time") {
          const list = need(next.source.facts.github.data?.lists?.[repo]).pullRequests;
          list.read = { ...list.read, observedAt: new Date(+next.now - 2000).toISOString() };
        } else need(need(next.source.facts.github.data).repos[repo]).prsUnread = true;
      }
    });
    await sim.drive();
    expect(sim.log).toHaveLength(2);
  } finally {
    await sim.close();
  }
});

it.each([
  [476, "never started"],
  [577, "running"],
] as const)(
  "stops a Merge for an unended scheduled run across restart: seed %i (%s)",
  async (seed, state) => {
    const sim = mergeSimulation(await validSweep(), seed, true);
    try {
      sim.delayScheduled(state);
      await driveMerge(sim, 74);
      expect(sim.log).toEqual([]);
      expect(sim.plan.stops).toEqual([]);
      sim.restart();
      await driveMerge(sim, 2);
      expect(sim.plan.stops).toMatchObject([
        {
          code: "step-limit",
          step: "sync",
          service: "last",
          at: new Date(sim.slot + 60 * 60_000).toISOString(),
        },
      ]);
      await driveMerge(sim, 12);
      expect(sim.plan.stops).toHaveLength(1);
      expect(sim.log).toEqual([]);
      if (state === "running") {
        sim.delayScheduled(undefined);
        await driveMerge(sim, 45);
        expect(sim.plan.stops).toEqual([]);
        expect(sim.log).toHaveLength(5);
        expect(new Set(sim.log).size).toBe(5);
      }
    } finally {
      await sim.close();
    }
  },
);

it("keeps one unanswered main failure, then raises a different failure on the same fork", async () => {
  const sim = mergeSimulation(await validSweep(), 72);
  try {
    const first = need(sim.rows[0]);
    first.red = true;
    await driveMerge(sim, 6);
    const failure = need(sim.plan.stops[0]);
    expect(failure).toMatchObject({ code: "main-failed", run: first.run });
    first.runAttempt++;
    sim.restart();
    await driveMerge(sim, 125);
    expect(sim.plan.stops.map(({ id }) => id)).toEqual([failure.id]);
    const notes = () => stopsOf(sim);
    expect(notes()).toHaveLength(1);
    first.red = false;
    first.greenAt = sim.t + 65 * 60_000;
    await driveMerge(sim, 62);
    expect(sim.plan.stops.map(({ id }) => id)).toEqual([failure.id]);
    first.greenAt = sim.t;
    await sim.drive();
    sim.read();
    await sim.drive();
    expect(sim.plan.stops).toEqual([]);
    first.red = true;
    first.runAttempt++;
    sim.read();
    await sim.drive();
    expect(sim.plan.stops).toContainEqual(
      expect.objectContaining({ code: "main-failed", run: first.run, id: `${failure.id}#3` }),
    );
    expect(notes()).toHaveLength(2);
    expect(sim.log.filter((service) => service === first.service)).toHaveLength(1);
  } finally {
    await sim.close();
  }
});

it("raises a later failed attempt of the same main run after Hold", async () => {
  const sim = mergeSimulation(await validSweep(), 72);
  try {
    const first = need(sim.rows[0]);
    first.red = true;
    await driveMerge(sim, 6);
    const failure = need(sim.plan.stops[0]);
    sim.phases.operate(
      "hold",
      { ...sim.input, confirmation: "", stopId: failure.id },
      "You",
      sim.plan.stops,
    );
    first.runAttempt++;
    first.greenAt = sim.t;
    await driveMerge(sim, 2);
    expect(sim.plan.stops).toContainEqual(
      expect.objectContaining({ code: "main-failed", run: first.run, id: `${failure.id}#2` }),
    );
    expect(stopsOf(sim)).toHaveLength(2);
    const stored = need(sim.phases.read(sim.phase.id)?.stops);
    const stopId = `${failure.id}#2`;
    expect(stored.map(({ id }) => id)).toContain(stopId);
    sim.phases.operate("hold", { ...sim.input, confirmation: "", stopId }, "You", stored);
    expect(sim.phases.read(sim.phase.id)?.held?.map((held) => held.stopId)).toContain(stopId);
  } finally {
    await sim.close();
  }
});

it.each([
  [null, "", "stopped before sending"],
  [4, noGhAuth, "not signed in"],
  [1, `unknown flag: --match-head-commit\n${ghUsage}`, "unknown flag: --match-head-commit"],
  [
    1,
    `flag needs an argument: --match-head-commit\n${ghUsage}`,
    "flag needs an argument: --match-head-commit",
  ],
  [1, "accepts at most 1 arg(s), received 2\n", "accepts at most 1 arg(s), received 2"],
] as const)("names a proved local Merge refusal from exit %i: %s", async (exit, stderr, reason) => {
  const sim = mergeSimulation(await validSweep(), 72);
  try {
    const first = need(sim.rows[0]);
    Object.assign(first, { failedSend: "refused", refusalDiagnostic: stderr, refusalExit: exit });
    await driveMerge(sim, 8);
    expect(sim.phases.read(sim.phase.id)?.ledger[first.service]?.state).toBe("pending");
    const stop = need(sim.plan.stops[0]);
    expect(sim.plan.stops).toEqual([
      expect.objectContaining({
        code: "local-refusal",
        service: first.service,
        reason: expect.stringContaining(reason),
      }),
    ]);
    expect(sim.log).toEqual([first.service]);
    sim.restart();
    await driveMerge(sim, 2);
    expect(sim.log).toEqual([first.service]);
    sim.phases.operate(
      "keep-waiting",
      { ...sim.input, confirmation: "", stopId: stop.id },
      "You",
      sim.plan.stops,
    );
    first.failedSend = undefined;
    await driveMerge(sim, 8);
    expect(first.mergedAt).toBeGreaterThan(0);
    expect(sim.log.filter((service) => service === first.service)).toHaveLength(2);
  } finally {
    await sim.close();
  }
});

it("stops a Merge batch once on a proved local refusal and offers only Keep waiting and End", async () => {
  const sim = mergeSimulation(await validSweep(), 72, false, false, true);
  try {
    sim.read();
    await sim.drive();
    sim.tick(5 * 60_000);
    const refused = need(sim.rows.find(({ service }) => service === "file"));
    Object.assign(refused, { failedSend: "refused", refusalDiagnostic: noGhAuth, refusalExit: 4 });
    await driveMerge(sim, 8);
    expect(sim.log.at(-1)).toBe(refused.service);
    const evidence = sim.read();
    const phase = need(sim.phases.read(sim.phase.id));
    const view = sim.runner.view(evidence, phase);
    const stop = need(view.plan.stops[0]);
    const control = phaseControl(
      sim.phases,
      phase,
      sim.phase,
      evidence,
      view,
      () => undefined,
      () => false,
      (text) => text,
    );
    expect(control?.card).toMatchObject({
      ways: ["keep-waiting", "end"],
      stop: { code: "local-refusal" },
    });
    const input = { ...sim.input, confirmation: "" as const, stopId: stop.id };
    const notes = () => stopsOf(sim);
    const before = sim.log.length;
    expect(notes()).toHaveLength(1);
    sim.phases.operate("keep-waiting", input, "You", view.plan.stops);
    expect(sim.log).toHaveLength(before);
    await driveMerge(sim, 3);
    expect(sim.plan.stops.map(({ id }) => id)).toEqual([stop.id]);
    expect(notes()).toHaveLength(1);
    expect(sim.log.slice(before)).toEqual([refused.service]);
    sim.phases.operate("end", input, "You", sim.plan.stops);
    await driveMerge(sim, 8);
    expect(sim.log).toHaveLength(before + 1);
  } finally {
    await sim.close();
  }
});

it.each(["BLOCKED", "BEHIND", "UNKNOWN", "pending check", "pending status", "missing check"])(
  "keeps the first merge queued without recording a bind wait: %s",
  async (hold) => {
    const sim = mergeSimulation(await validSweep(), 9);
    try {
      const { phase, phases, rows, engine, input } = sim;
      const first = need(rows[0]);
      const { pull, routes } = first.fixture;
      const checks = `repos/${first.repo}/commits/${first.headSha}/check-runs?filter=latest&per_page=100&page=1`;
      const statuses = `repos/${first.repo}/commits/${first.headSha}/status?per_page=100&page=1`;
      const old = { ...routes };
      if (hold === "pending check" || hold === "missing check")
        Object.assign(routes, {
          [checks]: {
            json:
              hold === "pending check"
                ? {
                    total_count: 1,
                    check_runs: [
                      { ...check(first.headSha, 101), status: "in_progress", conclusion: null },
                    ],
                  }
                : { total_count: 0, check_runs: [] },
          },
        });
      else if (hold === "pending status")
        Object.assign(routes, {
          [statuses]: {
            json: { total_count: 1, statuses: [{ context: "build", state: "pending" }] },
          },
        });
      else Object.assign(pull, { mergeStateStatus: hold });

      sim.read();
      const notes = () =>
        engine
          .eventsSince(input.threadId, 0)
          .filter(
            (event) => event.type === "thread.note" && !event.text.includes("approved on GitHub"),
          );
      const before = notes();
      await sim.drive();
      expect(sim.log).toEqual([]);
      expect(phases.queued(phase.id)).toEqual(sim.draft.targets);
      expect(phases.attempt(phase.id, first.service)).toMatchObject({
        state: "pending",
        intent: null,
        outcome: null,
      });
      expect(sim.runner.charges(sim.read())).toEqual([]);
      expect(notes()).toEqual(before);

      Object.assign(routes, old);
      Object.assign(pull, { mergeStateStatus: "CLEAN" });
      sim.tick();
      await driveMerge(sim, 50);
      expect(sim.log).toHaveLength(5);
      expect(sim.log[0]).toBe(first.service);
    } finally {
      await sim.close();
    }
  },
);

it.each(["again", "after changes requested", "after dismissal"])(
  "preserves only a still-standing pre-Start approval when approved %s",
  async (history) => {
    const sim = mergeSimulation(await validSweep(), 9);
    try {
      const last = need(sim.rows.at(-1));
      const signed = review(last.headSha);
      const at = (offset: number) => new Date(sim.t + offset).toISOString();
      Object.assign(last.fixture.routes, {
        [`${pullUrl(last.repo, last.number)}/reviews?per_page=100&page=1`]: {
          json: [
            { ...signed, submitted_at: at(-60_000) },
            ...(history === "again"
              ? []
              : [
                  {
                    ...signed,
                    state: history === "after dismissal" ? "DISMISSED" : "CHANGES_REQUESTED",
                    submitted_at: at(1_000),
                  },
                ]),
            { ...signed, submitted_at: at(5_000) },
          ],
        },
      });
      await driveMerge(sim, 50);
      expect(sim.log.includes(last.service)).toBe(history === "again");
      expect(sim.phases.attempt(sim.phase.id, last.service)?.state).toBe(
        history === "again" ? "applied" : "failed",
      );
    } finally {
      await sim.close();
    }
  },
);

it("rechecks the merge switch after the bind and before committing an intent", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    let enabled = true;
    sim.read();
    sim.interrupt(1, () => {
      enabled = false;
    });
    await sim.drive(() => enabled);
    expect(sim.calls).toBeGreaterThan(1);
    expect(sim.log).toEqual([]);
    expect(sim.phases.queued(sim.phase.id)).toEqual(sim.draft.targets);
    expect(sim.runner.charges(sim.read())).toEqual([]);
  } finally {
    await sim.close();
  }
});

it("ends the current batch if a later merge cannot be confirmed", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    const [first, second] = sim.rows;
    need(first).mergedAt = sim.t - 5 * 60_000;
    need(second).failedSend = "closed";
    sim.read();
    await sim.drive();
    expect(sim.log).toEqual([need(second).service]);
    expect(sim.phases.attempt(sim.phase.id, need(second).service)?.state).toBe("failed");
    sim.tick();
    await driveMerge(sim, 30);
    expect(sim.log.filter((service) => service === need(second).service)).toHaveLength(1);
    expect(sim.log).toContain(need(sim.rows.at(-1)).service);
  } finally {
    await sim.close();
  }
});

it("leaves a refused merge out with GitHub's own reason", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    const first = need(sim.rows[0]);
    first.failedSend = "refused";
    sim.read();
    await sim.drive();
    expect(sim.phases.attempt(sim.phase.id, first.service)?.state).toBe("failed");
    const notes = notesOf(sim);
    expect(notes).toContain(
      `${first.service} left out: GitHub refused the merge: GraphQL: HTTP 422: Base branch was modified (mergePullRequest).`,
    );
  } finally {
    await sim.close();
  }
});

it("redacts a refusal before it clips it, so no part of a credential reaches the journal", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    const first = need(sim.rows[0]);
    first.failedSend = "refused";
    const marker = `ghp_${"q".repeat(36)}`;
    const lead = "GraphQL: HTTP 422: ";
    first.refusalDiagnostic = `\u001b[31m${lead}${marker} ${"x".repeat(261 - lead.length - marker.length - 1)}${marker} (mergePullRequest)\u001b[0m\n`;
    sim.read();
    await sim.drive();
    const line = sim.engine
      .eventsSince(sim.input.threadId, 0)
      .flatMap((event) =>
        event.type === "thread.note" && event.text.includes("GitHub refused") ? [event.text] : [],
      )[0];
    expect(line).toContain("GitHub refused the merge: GraphQL: HTTP 422: [redacted]");
    expect(line?.length).toBeLessThan(400);
    expect(line?.includes("\u001b")).toBe(false);
    expect(line?.includes(marker)).toBe(false);
    expect(line?.includes(marker.slice(0, 39))).toBe(false);
  } finally {
    await sim.close();
  }
});

it.each([1, 4])(
  "says a merge read late was merged and counts it, row %i",
  async (which) => {
    const sim = mergeSimulation(await validSweep(), 9);
    try {
      const row = need(sim.rows[which]);
      row.failedSend = "open";
      for (
        let i = 0;
        i < 40 && sim.phases.attempt(sim.phase.id, row.service)?.state !== "failed";
        i++
      ) {
        sim.read();
        await sim.drive();
        sim.tick();
      }
      expect(sim.phases.attempt(sim.phase.id, row.service)?.state).toBe("failed");
      Object.assign(row, {
        failedSend: undefined,
        mergedAt: sim.t,
        visibleAt: sim.t,
        greenAt: sim.t + 2 * 60_000,
      });
      await driveMerge(sim, 60);
      await driveMerge(sim, 2);
      const notes = notesOf(sim);
      expect(notes).toContain(`${row.service} #${row.number} was merged on GitHub.`);
      expect(
        notes.some((line) => line.includes(row.service) && line.endsWith("passed CI on main.")),
      ).toBe(true);
      expect(notes.at(-1)).toBe(
        `Rollout done. All 5 forks are merged and green on ${sim.draft.commit.sha.slice(0, 7)}.`,
      );
    } finally {
      await sim.close();
    }
  },
  60_000,
);

it("frees a proved failed merge without ever queuing that pull request again", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    const first = need(sim.rows[0]);
    first.failedSend = "open";
    sim.read();
    await sim.drive();
    expect(sim.phases.attempt(sim.phase.id, first.service)?.state).toBe("unknown");
    expect(sim.runner.charges(sim.read())).toContain(first.repo.toLowerCase());
    sim.tick(120_000);
    await driveMerge(sim, 5);
    expect(sim.phases.attempt(sim.phase.id, first.service)?.state).toBe("failed");
    expect(sim.phases.queued(sim.phase.id)).not.toContainEqual(sim.draft.targets[0]);
    expect(sim.runner.charges(sim.read())).toEqual([]);
    expect(sim.log).toEqual([first.service]);
  } finally {
    await sim.close();
  }
});

it("records an outside merge without claiming its author or sending the PR", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    const last = need(sim.rows.at(-1));
    last.mergedAt = sim.t - 60_000;
    await driveMerge(sim, 50);
    expect(sim.log).not.toContain(last.service);
    const notes = notesOf(sim);
    expect(notes).toContain(`${last.service} #${last.number} was merged on GitHub.`);
    expect(notes.some((note) => note.startsWith(`${last.service} left out:`))).toBe(false);
  } finally {
    await sim.close();
  }
});

it("raises one stop for a merge by hand whose main run is red", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    const last = need(sim.rows.at(-1));
    last.mergedAt = sim.t - 60_000;
    last.red = true;
    await driveMerge(sim, 5);
    expect(sim.log).toEqual([]);
    expect(sim.plan).toMatchObject({
      word: "stopped",
      stops: [{ code: "main-failed", service: last.service }],
    });
    expect(stopsOf(sim)).toHaveLength(1);
  } finally {
    await sim.close();
  }
});

it("writes Start before a binding refusal and names the first fork that could not merge", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    const first = need(sim.rows[0]);
    const checks = `repos/${first.repo}/commits/${first.headSha}/check-runs?filter=latest&per_page=100&page=1`;
    Object.assign(first.fixture.routes, {
      [checks]: { json: { total_count: 1, check_runs: [check(first.headSha, 101, "failure")] } },
    });
    await driveMerge(sim, 4);
    expect(sim.log).toEqual([]);
    expect(sim.plan.word).toBe("reviews");
    const notes = notesOf(sim);
    const refusal = notes.indexOf("first left out: checks failed.");
    expect(refusal).toBeGreaterThan(0);
    expect(notes[0]).toMatch(/^Start merging approved by you:/);
    expect(notes).toContain("first was left out. Nothing after it was merged.");
    expect(notes.some((note) => note.includes("must go first"))).toBe(false);
  } finally {
    await sim.close();
  }
});

it("notes the scheduled hold, covered batches and rollout completion once", async () => {
  const sim = mergeSimulation(await validSweep(), 9, true);
  try {
    await driveMerge(sim, 50);
    await driveMerge(sim, 2);
    const notes = notesOf(sim);
    expect(notes.filter((line) => line.startsWith("The scheduled sync runs at"))).toHaveLength(1);
    expect(notes.filter((line) => line.startsWith("The scheduled sync ran at"))).toHaveLength(1);
    expect(notes.filter((line) => line.startsWith("Merged first #21, alone"))).toHaveLength(1);
    expect(notes.filter((line) => line.startsWith("Merged the next"))).not.toHaveLength(0);
    expect(notes.filter((line) => line.startsWith("Rollout done."))).toEqual([
      `Rollout done. All 5 forks are merged and green on ${sim.draft.commit.sha.slice(0, 7)}.`,
    ]);
  } finally {
    await sim.close();
  }
});

it("names an excluded head and returns a partial Merge to Reviews with the count", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    need(sim.rows.at(-1)).changedHead = true;
    await driveMerge(sim, 50);
    await driveMerge(sim, 2);
    expect(sim.log).toHaveLength(4);
    expect(sim.plan.word).toBe("reviews");
    const notes = notesOf(sim);
    expect(notes.filter((line) => line.startsWith("last left out:"))).toEqual([
      "last left out: pull request head changed to b0b0b0b.",
    ]);
    expect(notes.filter((line) => line.startsWith("Merge phase ended."))).toHaveLength(1);
    expect(notes).toContain(
      "Merge phase ended. 4 pull requests are merged and green. 0 left to review. 1 approved pull request is still open.",
    );
  } finally {
    await sim.close();
  }
});

it("names the held fork and what waits for it when nothing more can merge", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    need(sim.rows.find((row) => row.service === "legal")).red = true;
    await driveMerge(sim, 50);
    const { threadId, phaseId } = sim.input;
    const stops = sim.phases.read(phaseId)?.stops ?? [];
    const stop = need(stops.find((one) => one.service === "legal"));
    sim.phases.operate(
      "hold",
      { threadId, phaseId, confirmation: "", stopId: stop.id },
      "You",
      stops,
    );
    await driveMerge(sim, 50);
    await driveMerge(sim, 2);
    const notes = notesOf(sim);
    expect(notes.filter((line) => line.startsWith("Nothing more can be merged"))).toEqual([
      `Nothing more can be merged. 3 of 5 green on ${sim.draft.commit.sha.slice(0, 7)}. legal is held and storage waits for it.`,
    ]);
    const sent = [...sim.log];
    sim.restart();
    sim.moveMain(true, true);
    sim.tick();
    await sim.drive();
    expect(sim.phases.read(phaseId)?.state).toBe("finished");
    expect(sim.plan.finishable).toBe(false);
    expect(sim.log).toEqual(sent);
  } finally {
    await sim.close();
  }
});

it("never calls a fork green whose merge ran no CI on main", async () => {
  const done = mergeSimulation(await validSweep(), 9);
  try {
    for (const row of done.rows) row.filtered = true;
    await driveMerge(done, 50);
    await driveMerge(done, 2);
    expect(notesOf(done).filter((line) => line.startsWith("Rollout done."))).toEqual([
      `Rollout done. All 5 forks have ${done.draft.commit.sha.slice(0, 7)}. CI on main did not run for this change on 5.`,
    ]);
  } finally {
    await done.close();
  }
  const partial = mergeSimulation(await validSweep(), 9);
  try {
    for (const row of partial.rows) row.filtered = true;
    need(partial.rows.at(-1)).changedHead = true;
    await driveMerge(partial, 50);
    await driveMerge(partial, 2);
    expect(notesOf(partial).filter((line) => line.startsWith("Merge phase ended."))).toEqual([
      "Merge phase ended. 4 pull requests are merged. CI on main did not run for this change on 4. 0 left to review. 1 approved pull request is still open.",
    ]);
  } finally {
    await partial.close();
  }
  const held = mergeSimulation(await validSweep(), 9);
  try {
    for (const row of held.rows) row.filtered = true;
    need(held.rows.find((row) => row.service === "legal")).red = true;
    await driveMerge(held, 50);
    const { threadId, phaseId } = held.input;
    const stops = held.phases.read(phaseId)?.stops ?? [];
    const stop = need(stops.find((one) => one.service === "legal"));
    held.phases.operate(
      "hold",
      { threadId, phaseId, confirmation: "", stopId: stop.id },
      "You",
      stops,
    );
    await driveMerge(held, 50);
    await driveMerge(held, 2);
    expect(notesOf(held).filter((line) => line.startsWith("Nothing more can be merged"))).toEqual([
      `Nothing more can be merged. 3 of 5 done on ${held.draft.commit.sha.slice(0, 7)}. CI on main did not run for this change on 3. legal is held and storage waits for it.`,
    ]);
  } finally {
    await held.close();
  }
}, 60_000);

it("names a red main and stops before the next batch", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    need(sim.rows[0]).red = true;
    await driveMerge(sim, 50);
    await driveMerge(sim, 2);
    expect(sim.log).toEqual(["first"]);
    expect(sim.plan.word).toBe("stopped");
    const notes = notesOf(sim);
    expect(notes.filter((line) => line.includes("failed CI on main after its merge"))).toEqual([
      "first failed CI on main after its merge. Paused: nothing more is sent. 4 approved pull requests wait.",
    ]);
  } finally {
    await sim.close();
  }
});

it.each(["before send", "before receipt"])(
  "never retries a committed merge across a crash %s",
  async (point) => {
    const sim = mergeSimulation(await validSweep(), 9);
    try {
      if (point === "before send") {
        const record = sim.phases.recordIntent.bind(sim.phases);
        vi.spyOn(sim.phases, "recordIntent").mockImplementationOnce((...args) => {
          record(...args);
          throw new Error("host stopped after the intent");
        });
      } else {
        vi.spyOn(sim.phases, "recordResult").mockImplementationOnce(() => {
          throw new Error("host stopped before the receipt");
        });
      }
      sim.read();
      await expect(sim.drive()).rejects.toThrow("host stopped");
      expect(sim.phases.attempt(sim.phase.id, "first")?.state).toBe("sending");
      sim.restart();
      expect(sim.phases.attempt(sim.phase.id, "first")?.state).toBe("unknown");
      await driveMerge(sim);
      if (point === "before send") {
        expect(sim.log).toEqual([]);
        expect(sim.phases.attempt(sim.phase.id, "first")?.state).toBe("unknown");
        expect(sim.plan.gate).toMatchObject({ code: "stopped", stops: [{ code: "send-unknown" }] });
      } else {
        expect(sim.log).toHaveLength(5);
        expect(sim.phases.attempt(sim.phase.id, "first")?.state).toBe("applied");
      }
    } finally {
      await sim.close();
    }
  },
);

it("keeps Merge awake and minute reads on, drains quit, and pauses after 30 minutes away", async () => {
  const captured = await validSweep();
  const sim = mergeSimulation(captured, 9);
  try {
    sim.read();
    expect(sim.runner.needsRead(sim.read())).toBe(true);
    await sim.drive();
    expect(sim.activeStates).toEqual([true]);
    sim.tick(31 * 60_000);
    await sim.drive();
    expect(sim.log).toEqual(["first"]);
    expect(sim.plan.word).toBe("paused");
    expect(sim.activeStates).toEqual([true, false]);
    const quitting = mergeSimulation(captured, 9);
    try {
      let quit: Promise<void> | undefined;
      let drained = false;
      quitting.interrupt(need(sim.sendsAt[0]), (command) => {
        expect(command).toBe("send");
        quit = quitting.runner.pauseForQuit().then(() => {
          drained = true;
        });
        expect(drained).toBe(false);
        expect(quitting.phases.attempt(quitting.phase.id, "first")?.state).toBe("sending");
      });
      await driveMerge(quitting, 1);
      await quit;
      expect(drained).toBe(true);
      expect(quitting.log).toEqual(["first"]);
      expect(quitting.phases.attempt(quitting.phase.id, "first")?.intent?.receipt).toMatchObject({
        exitCode: 0,
      });
    } finally {
      await quitting.close();
    }
  } finally {
    await sim.close();
  }
});

it.each(["unchanged", "rewritten", "newer target"] as const)(
  "returns Merge safely when closed across the scheduled sync: %s",
  async (change) => {
    const sim = mergeSimulation(await validSweep(), 9, true);
    try {
      sim.read();
      await sim.drive();
      expect(sim.log).toEqual([]);
      sim.tick(21 * 60_000, false);
      sim.restart();
      await sim.drive();
      expect(sim.log).toEqual([]);
      if (change === "rewritten") {
        need(sim.rows.find(({ service }) => service === "last")).changedHead = true;
        need(sim.rows.find(({ service }) => service === "legal")).approvalGone = true;
      } else if (change === "newer target") sim.moveMain(true, true);
      sim.read();
      await sim.drive();
      expect(sim.log).toEqual([]);
      expect(sim.phases.read(sim.phase.id)?.state).toBe("paused");
      if (change === "newer target") {
        expect(sim.plan.gate?.code).toBe("newer-commit");
        sim.phases.operate("end", { ...sim.input, confirmation: "" }, "You");
        sim.tick();
        await sim.drive();
        expect(sim.log).toEqual([]);
        return;
      }
      sim.phases.operate("resume", { ...sim.input, confirmation: "" }, "You");
      await sim.drive();
      expect(sim.log).toEqual([]);
      sim.tick(5 * 60_000);
      await sim.drive();
      expect(sim.log).toEqual(["first"]);
      if (change === "rewritten") {
        expect(sim.phases.read(sim.phase.id)?.ledger.last?.state).toBe("left-out");
        expect(sim.phases.read(sim.phase.id)?.ledger.legal?.state).toBe("failed");
      }
      await sim.drive();
      expect(sim.log).toEqual(["first"]);
    } finally {
      await sim.close();
    }
  },
);
