// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import { runsObservedAt, sinceOf } from "../src/brief/since.js";
import type { ReadRecord } from "../src/evidence/index.js";
import type { ForkRuns, PastPrFact, PrFact, RunFact } from "../src/facts.js";
import { buildModel } from "../src/model/index.js";
import type { LineModel } from "../src/model/lines.js";
import type { RolloutModel } from "../src/model/rollout.js";
import { fixtureContext } from "./briefing-setup.js";
import { FIXTURE_NOW, fixtureFacts } from "./harness.js";

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing since fixture value");
  return value;
}

const from = "2026-10-11T21:58:30.000Z";
const run = (over: Partial<RunFact> = {}): RunFact => ({
  id: 1,
  name: "Sync Upstream",
  path: ".github/workflows/sync.yml",
  event: "schedule",
  status: "completed",
  conclusion: "success",
  createdAt: "2026-10-12T18:00:00Z",
  updatedAt: "2026-10-12T18:27:00Z",
  sha: "abc",
  title: "Sync",
  url: "https://example.com/run/1",
  attempt: 1,
  ...over,
});
function setup() {
  const facts = fixtureFacts();
  const model = buildModel(facts, FIXTURE_NOW, {}, fixtureContext);
  model.sweptAt = FIXTURE_NOW.toISOString();
  model.rollout = undefined;
  const data: Record<string, ForkRuns> = {};
  facts.runs = { at: model.sweptAt, data };
  for (const line of model.lines) {
    line.syncPr = undefined;
    line.templatePr = undefined;
    line.past = [];
    data[line.fork.repo] = {
      sync: [run()],
      template: [run()],
      cascade: [],
      main: [],
      history: { sync: { from, complete: false }, template: { from, complete: false } },
    };
  }
  const line = required(model.lines[0]);
  const history = required(data[line.fork.repo]);
  const read = (baseline?: string, now = FIXTURE_NOW) =>
    required(sinceOf(model, facts, now, 300_000, baseline));
  return { facts, model, line, history, read };
}

describe("since pips", () => {
  it("a failed Sync Upstream on one fork draws broken with its text", () => {
    const { history, read, line } = setup();
    history.sync = [run({ conclusion: "failure" })];
    const row = required(read().rows[0]);
    expect(row.slots[0]).toEqual({
      service: line.fork.id,
      state: "broken",
      text: `Sync Upstream failed on ${line.fork.id}.`,
    });
    expect(row.countText).toBe("4/5 ran ok");
  });
  it("a run requiring action draws waiting with its sentence", () => {
    const { history, read, line } = setup();
    history.sync = [run({ conclusion: "action_required" })];
    expect(read().rows[0]?.slots[0]).toEqual({
      service: line.fork.id,
      state: "waiting",
      text: `Sync Upstream on ${line.fork.id} is waiting for approval.`,
    });
  });
  const syncPr = (line: LineModel, over: Partial<PrFact> = {}): PrFact => ({
    repo: line.fork.repo,
    number: 42,
    title: "Sync",
    url: "https://example.com/pr/42",
    head: "sync/upstream-20261010-000000",
    base: "fork_upstream",
    headSha: "abc",
    draft: false,
    labels: [],
    checks: [],
    createdAt: "2026-10-10T00:00:00Z",
    updatedAt: "2026-10-12T20:00:00Z",
    ...over,
  });
  it.each(["createdAt", "headAt"] as const)(
    "a sync PR whose %s falls in the run window proves occupied",
    (field) => {
      const { line, read } = setup();
      line.syncPr = {
        prClass: "sync",
        failures: [],
        pr: syncPr(line, { [field]: "2026-10-12T18:10:00Z" }),
      };
      expect(read().rows[0]?.slots[0]).toMatchObject({
        state: "occupied",
        text: expect.stringContaining("PR #42"),
      });
    },
  );
  it("an existing sync PR changed in the run only by a comment or label stays unknown", () => {
    const { line, read } = setup();
    line.syncPr = {
      prClass: "sync",
      failures: [],
      pr: syncPr(line, { updatedAt: "2026-10-12T18:10:00Z", headAt: "2026-10-10T00:05:00Z" }),
    };
    expect(read().rows[0]?.slots[0]).toMatchObject({
      state: "unknown",
      text: expect.stringContaining("ran, effect unknown"),
    });
  });
  it("a successful run with no provable effect draws unknown, not empty", () => {
    const { read } = setup();
    expect(read().rows[0]?.slots[0]).toMatchObject({
      state: "unknown",
      text: expect.stringContaining("ran, effect unknown"),
    });
  });
  it("template merged on 7 of 13 draws done on 7 and 7/13 merged from the rollout", () => {
    const { model, facts, line, history, read } = setup();
    model.lines = Array.from({ length: 13 }, (_, i) => ({
      ...line,
      fork: { ...line.fork, id: `fork${i}`, repo: `test/fork${i}` },
    }));
    facts.runs.data = Object.fromEntries(model.lines.map((l) => [l.fork.repo, history]));
    model.rollout = {
      target: { sha: "d3ddff5", label: "d3ddff5", url: "https://example.com/template" },
      merged: 7,
      total: 13,
      forks: model.lines.map((l, i) => ({
        service: l.fork.id,
        onTarget: i < 7,
        carries: i >= 7,
        pr: i >= 7 ? { number: 50 + i } : undefined,
      })),
    } as unknown as RolloutModel;
    const row = required(read().rows[1]);
    expect(row.countText).toBe("7/13 merged");
    expect(row.slots.map((s) => s.state)).toEqual([
      ...Array(7).fill("done"),
      ...Array(6).fill("occupied"),
    ]);
    expect(row.slots.map((s) => s.service)).toEqual(model.lines.map((l) => l.fork.id));
    expect(row.slots[0]?.text).toContain("d3ddff5");
  });
  it("uses completion rather than creation, excludes active and out-of-window runs, and accepts a seen baseline", () => {
    const { history, read } = setup();
    history.sync = [
      run({ id: 2, status: "in_progress" }),
      run({ id: 3, createdAt: "2026-10-11T18:00:00Z" }),
    ];
    expect(read("2026-10-12T18:10:00Z")).toMatchObject({
      basis: "seen",
      from: "2026-10-12T18:10:00.000Z",
    });
    expect(read().rows[0]?.countText).toBe("5/5 ran ok");
    history.sync = [run({ updatedAt: from }), run({ updatedAt: "2026-10-13T00:00:00Z" })];
    expect(read().rows[0]?.countText).toBe("4/5 ran ok");
    history.sync = [run({ status: "in_progress" })];
    expect(read().rows[0]?.slots[0]?.state).toBe("running");
  });
  it("falls back to 24 hours for a seen time it cannot parse or one not before the runs observation", () => {
    const { read } = setup();
    const fallback = { basis: "fallback", from };
    expect(read("not a time")).toMatchObject(fallback);
    expect(read("2026-10-12T21:58:31Z")).toMatchObject(fallback);
    expect(read(FIXTURE_NOW.toISOString())).toMatchObject(fallback);
    expect(read("2026-10-12T21:58:29Z")).toMatchObject({
      basis: "seen",
      from: "2026-10-12T21:58:29.000Z",
    });
  });
  it("reports history-short from the latest coverage boundary across forks and workflows", () => {
    const { history, read } = setup();
    required(history.history).template.from = "2026-10-12T02:10:00Z";
    expect(read()).toMatchObject({ basis: "history-short", from: "2026-10-12T02:10:00.000Z" });
  });
  it("keeps an older seen window seen when incomplete stored history starts later", () => {
    const { history, read } = setup();
    const seen = "2026-10-09T12:00:00Z";
    required(history.history).sync.from = "2026-10-10T12:00:00Z";
    expect(read(seen)).toMatchObject({ basis: "seen", from: "2026-10-09T12:00:00.000Z" });
  });
  it("does not reach past 24 hours when an old stored history has no seen time", () => {
    const { history, read } = setup();
    const oldRun = "2026-10-09T02:16:00Z";
    required(history.history).sync.from = oldRun;
    history.sync = [run({ createdAt: oldRun, updatedAt: oldRun })];
    expect(read()).toMatchObject({ basis: "fallback", from });
    expect(read().rows[0]?.countText).toBe("4/5 ran ok");
    expect(read().rows[0]?.slots[0]?.state).toBe("no-run");
  });
  it("complete recent histories keep the fallback window and another fork's older failure", () => {
    const { history, facts, model, line, read } = setup();
    const failedAt = new Date(FIXTURE_NOW.getTime() - 22 * 3_600_000).toISOString();
    history.sync = [run({ conclusion: "failure", createdAt: failedAt, updatedAt: failedAt })];
    line.repoRead = true;
    line.upstream = { ...line.upstream, lag: 0 } as typeof line.upstream;
    const recent = required(required(facts.runs.data)[required(model.lines[1]).fork.repo]);
    recent.history = {
      sync: { from: required(recent.sync[0]).createdAt, complete: true },
      template: { from: required(recent.template[0]).createdAt, complete: true },
    };
    const since = read();
    expect(since).toMatchObject({ basis: "fallback", from });
    expect(since.rows[0]?.slots[0]).toEqual({
      service: line.fork.id,
      state: "broken",
      text: `Sync Upstream failed on ${line.fork.id}.`,
    });
  });
  it("an unread runs area is As of; stale wins when history is short too", () => {
    const { facts, history, read } = setup();
    facts.runs.at = "2026-10-12T20:00:00Z";
    required(history.history).sync.from = "2026-10-12T02:10:00Z";
    expect(read()).toMatchObject({
      basis: "stale",
      asOf: facts.runs.at,
      from: "2026-10-12T02:10:00.000Z",
    });
  });
  it("a snapshot older than twice the interval keeps the last successful runs read as asOf", () => {
    const { read, facts } = setup();
    expect(read(undefined, new Date(FIXTURE_NOW.getTime() + 600_001))).toMatchObject({
      basis: "stale",
      asOf: facts.runs.at,
      from,
    });
    expect(read()).toMatchObject({ basis: "fallback", from });
    expect(read()).not.toHaveProperty("asOf");
  });
  it("uses retained fork-run observations rather than newer failed attempts or job reads", () => {
    const { facts, model } = setup();
    const observed = "2026-10-12T20:00:00Z";
    const since = sinceOf(model, facts, FIXTURE_NOW, 300_000, undefined, {
      runs: [
        {
          source: "test/fork",
          object: "fork-runs",
          observedAt: facts.runs.at ?? "",
          retainedFrom: observed,
          failure: "offline",
          completeness: { kind: "complete" },
        },
        {
          source: "test/fork",
          object: "old-job",
          observedAt: "2026-10-01T00:00:00Z",
          completeness: { kind: "complete" },
        },
      ],
    });
    expect(since).toMatchObject({ basis: "stale", asOf: observed, from });
  });
  it("takes the oldest of several fork-run reads as the runs observation", () => {
    const { facts, model } = setup();
    const older = "2026-10-12T19:00:00Z";
    const newer = "2026-10-12T21:00:00Z";
    const forkRuns = (source: string, observedAt: string): ReadRecord => ({
      source,
      object: "fork-runs",
      observedAt,
      completeness: { kind: "complete" },
    });
    for (const runs of [
      [forkRuns("test/a", newer), forkRuns("test/b", older)],
      [forkRuns("test/b", older), forkRuns("test/a", newer)],
    ]) {
      expect(runsObservedAt(facts, { runs })).toBe(older);
      expect(sinceOf(model, facts, FIXTURE_NOW, 300_000, undefined, { runs })).toMatchObject({
        basis: "stale",
        asOf: older,
      });
    }
  });
  it("keeps missing coverage not read and names a proven missing run", () => {
    const { history, read, facts, line } = setup();
    line.repoRead = true;
    line.upstream = { ...line.upstream, lag: 0 } as typeof line.upstream;
    history.sync = [];
    expect(read().rows[0]?.slots[0]?.state).toBe("no-run");
    history.history = undefined;
    expect(read().rows[0]?.slots[0]?.state).toBe("not-read");
    facts.runs = {};
    expect(sinceOf(setup().model, facts, FIXTURE_NOW, 300_000)).toBeUndefined();
  });
  it("names a missing run as due when the next scheduled sync opens that fork", () => {
    const { history, line, model, read } = setup();
    history.sync = [];
    model.upstream.schedule = {
      upstream: "2026-10-13T18:00:00Z",
      opens: [line.fork.id],
      updates: [],
      halts: [],
    };
    expect(read().rows[0]?.slots[0]).toMatchObject({ state: "due" });
  });
  it.each(["completed", "missing"] as const)(
    "a %s Template run is due only for a proved scheduled opener with a readable marker",
    (kind) => {
      const { history, line, model, read } = setup();
      const open: RolloutModel = {
        target: {
          sha: "target",
          at: "2026-10-12T00:00:00Z",
          label: "target",
          url: "https://example.com/target",
        },
        schedule: {
          template: "2026-10-13T08:00:00.000Z",
          templateOpens: 1,
          templateOpeners: [line.fork.id],
          upstreamForks: 0,
          upstreamMaybe: 0,
          upstreamHalts: [],
        },
        forks: [
          {
            service: line.fork.id,
            onTarget: false,
            carries: false,
            unread: false,
          },
        ],
      } as unknown as RolloutModel;
      model.rollout = open;
      if (kind === "missing") {
        history.template = [];
        required(history.history).template.complete = true;
      }
      expect(read().rows[1]?.slots[0]).toMatchObject({ state: "due" });
      const fork = required(open.forks[0]);
      fork.unread = true;
      expect(read().rows[1]?.slots[0]?.state).not.toBe("due");
      fork.unread = false;
      open.schedule.templateOpeners = [];
      expect(read().rows[1]?.slots[0]?.state).not.toBe("due");
    },
  );
  describe("a successful sync run that found nothing", () => {
    const after = "2026-10-12T21:50:00Z";
    const record = (source: string, object: string, observedAt = after): ReadRecord => ({
      source,
      object,
      observedAt,
      completeness: { kind: "complete" },
    });
    function calm() {
      const base = setup();
      const { line, facts, model } = base;
      line.repoRead = true;
      line.upstream = { ...line.upstream, lag: 0 } as typeof line.upstream;
      const repo = required(facts.github.data?.repos[line.fork.repo]);
      repo.prs = [];
      repo.openPrs = 0;
      const reads = {
        github: [record("github", line.fork.repo)],
        upstream: [record(line.fork.upstream, "repository/branches/master")],
      };
      const slot = () =>
        required(sinceOf(model, facts, FIXTURE_NOW, 300_000, undefined, reads)).rows[0]?.slots[0];
      return { ...base, repo, reads, slot };
    }
    it("draws empty when reads after the run show no sync PR and lag 0", () => {
      const { line, slot } = calm();
      expect(slot()).toEqual({
        service: line.fork.id,
        state: "empty",
        text: `Sync Upstream on ${line.fork.id} ran and found nothing new upstream.`,
      });
    });
    it("stays unknown when a read predates the run's end, failed, or is missing", () => {
      const { line, reads, slot } = calm();
      reads.upstream = [
        record(line.fork.upstream, "repository/branches/master", "2026-10-12T18:20:00Z"),
      ];
      expect(slot()?.state).toBe("unknown");
      reads.upstream = [
        { ...record(line.fork.upstream, "repository/branches/master"), failure: "offline" },
      ];
      expect(slot()?.state).toBe("unknown");
      reads.upstream = [record(line.fork.upstream, "repository/branches/master")];
      reads.github = [];
      expect(slot()?.state).toBe("unknown");
      reads.github = [
        {
          ...record("github", line.fork.repo),
          failure: "offline",
          retainedFrom: "2026-10-12T18:20:00Z",
        },
      ];
      expect(slot()?.state).toBe("unknown");
      reads.github = [
        { ...record("github", line.fork.repo), failure: "offline", retainedFrom: after },
      ];
      expect(slot()?.state).toBe("empty");
    });
    it("stays unknown with lag, an open sync PR, a cut PR list or a sync PR touched since the run began", () => {
      const { line, repo, slot } = calm();
      line.upstream = { ...line.upstream, lag: 3 } as typeof line.upstream;
      expect(slot()?.state).toBe("unknown");
      line.upstream = { ...line.upstream, lag: 0 } as typeof line.upstream;
      repo.prs = [syncPr(line)];
      repo.openPrs = 1;
      expect(slot()?.state).toBe("unknown");
      repo.prs = [];
      repo.openPrs = 41;
      expect(slot()?.state).toBe("unknown");
      repo.openPrs = 0;
      line.past = [
        {
          number: 7,
          title: "Sync",
          url: "u",
          head: "sync/upstream-1",
          base: "fork_upstream",
          createdAt: "2026-10-10T00:00:00Z",
          mergedAt: "2026-10-12T18:30:00Z",
        },
      ];
      expect(slot()?.state).toBe("unknown");
      line.past = undefined;
      expect(slot()?.state).toBe("unknown");
    });
    const page = (updatedAt: (index: number) => string | undefined): PastPrFact[] =>
      Array.from({ length: 100 }, (_, index) => ({
        number: 1000 - index,
        title: "Bump",
        url: "u",
        head: `feature-${index}`,
        base: "main",
        createdAt: "2026-09-01T00:00:00Z",
        closedAt: "2026-09-02T00:00:00Z",
        ...(updatedAt(index) ? { updatedAt: updatedAt(index) } : {}),
      }));
    it("stays unknown when a full page of past PRs does not reach back to the run's start", () => {
      const { line, slot } = calm();
      line.past = page(() => "2026-10-12T19:00:00Z");
      expect(slot()?.state).toBe("unknown");
      line.past = page(() => "2026-10-12T18:00:00Z");
      expect(slot()?.state).toBe("unknown");
      line.past = page(() => undefined);
      expect(slot()?.state).toBe("unknown");
      line.past = page((index) => (index === 99 ? undefined : "2026-10-01T00:00:00Z"));
      expect(slot()?.state).toBe("unknown");
    });
    it("draws empty when a full page of past PRs reaches back past the run's start", () => {
      const { line, slot } = calm();
      line.past = page((index) => (index < 99 ? "2026-10-12T19:00:00Z" : "2026-10-12T17:59:59Z"));
      expect(slot()?.state).toBe("empty");
      line.past = page(() => "2026-10-12T19:00:00Z").slice(0, 99);
      expect(slot()?.state).toBe("empty");
    });
  });
});
