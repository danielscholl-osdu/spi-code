// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { isDeepStrictEqual } from "node:util";
import { describe, expect, test } from "vitest";
import type { PrFact, RunFact } from "../src/facts.js";
import { forkBorrow } from "../src/model/borrow.js";
import { buildModel } from "../src/model/index.js";
import {
  type DeliveryTarget,
  type MergeTarget,
  type PhasePlanInput,
  type PhaseStop,
  planRolloutPhase,
  type StartedRolloutPhase,
} from "../src/model/phase-plan.js";
import type { RolloutFork, RolloutModel } from "../src/model/rollout.js";
import { type Settlement, settleMerge } from "../src/model/settled.js";
import { fixtureContext } from "./briefing-setup.js";
import { ready, settled } from "./flow-states.js";
import { FIXTURE_NOW, fixtureFacts, proveTemplateFacts } from "./harness.js";

const now = new Date("2026-12-20T14:00:00Z");
const at = (min: number) => new Date(now.getTime() + min * 60_000).toISOString();
const commit = { sha: "target", at: at(-3_000), label: "v2" };
const newer = { sha: "newer", at: at(-60), label: "v3", url: "https://github.com/template/newer" };
const cell = { text: "", tone: "idle" } as const;
const repo = (s: string) => `org/${s}`;
const prUrl = (s: string, n: number) => `https://github.com/${repo(s)}/pull/${n}`;
const target = (service: string): DeliveryTarget => ({ service, repo: repo(service) });
function pr(s: string, overrides: Partial<PrFact> = {}): PrFact {
  return {
    repo: repo(s),
    number: 31,
    title: "Sync Template",
    url: prUrl(s, 31),
    createdAt: at(-60),
    updatedAt: at(-30),
    draft: false,
    head: "template-sync/rollout",
    base: "main",
    headSha: `head-${s}`,
    headMarker: commit.sha,
    reviewDecision: "APPROVED",
    mergeState: "CLEAN",
    labels: ["template-sync"],
    checks: [
      {
        id: 8,
        name: "Build",
        runId: 7,
        workflow: "Validation",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        completedAt: at(-30),
      },
    ],
    ...overrides,
  };
}
const whole = { sync: { complete: true }, template: { complete: true } };
const mergeTarget = (s: string): MergeTarget => ({
  ...target(s),
  number: 31,
  headSha: `head-${s}`,
});
type ForkEvidence = NonNullable<RolloutFork["phaseEvidence"]>;

function fork(
  s: string,
  evidence: Partial<ForkEvidence> = {},
  borrow = forkBorrow(undefined, undefined),
): RolloutFork {
  return {
    ...target(s),
    carries: false,
    onTarget: false,
    validation: cell,
    review: cell,
    merge: cell,
    main: cell,
    stage: "Deliver",
    ready: false,
    borrow,
    release: "absent",
    gates: [],
    heldBy: [],
    mergeHolds: [],
    released: false,
    unread: false,
    phaseEvidence: {
      mainMarker: "older",
      prsRead: true,
      sync: "idle",
      past: [],
      autoMerge: false,
      ...evidence,
    },
  };
}

function run(s: string, overrides: Partial<RunFact> = {}): RunFact {
  return {
    id: 42,
    name: "Validation",
    path: "validate.yml",
    event: "push",
    status: "completed",
    conclusion: "failure",
    createdAt: at(-38),
    updatedAt: at(-25),
    sha: `merge-${s}`,
    title: "",
    url: `https://github.com/${repo(s)}/actions/runs/42`,
    attempt: 1,
    ...overrides,
  };
}

function merged(
  s: string,
  settle: Settlement = { state: "settled", how: "green", at: at(-25) },
  mainMarker = commit.sha,
): RolloutFork {
  const merge = { at: at(-40), number: 31, url: prUrl(s, 31), sha: `merge-${s}` };
  return {
    ...fork(s, {
      mainMarker,
      latestMerge: merge,
      latestSettlement: settle,
      nextSync: "nothing",
      past: [
        {
          ...merge,
          mergedAt: merge.at,
          title: "Sync Template",
          head: "template-sync/rollout",
          base: "main",
          createdAt: at(-60),
          templateCommit: commit.sha,
        },
      ],
    }),
    settle,
  };
}

const headGreen: Settlement = { state: "settled", how: "green", at: at(-5) };
/** On the commit with no template merge that brought it there, main's head judged so. */
const placed = (s: string, headSettlement?: Settlement, evidence: Partial<ForkEvidence> = {}) =>
  fork(s, {
    mainMarker: commit.sha,
    nextSync: "nothing",
    ...(headSettlement ? { headSettlement } : {}),
    ...evidence,
  });

/** A merge that carried an older template commit, made after the rollout's commit landed. */
function mergedOlder(s: string): RolloutFork {
  const value = merged(s, undefined, "older");
  const [row] = value.phaseEvidence?.past ?? [];
  if (row) row.templateCommit = "older";
  return value;
}

function activeSyncMerge(s: string): RolloutFork {
  const value = merged(s);
  if (!value.phaseEvidence) throw new Error(`Missing phase evidence for ${s}`);
  value.phaseEvidence = { ...value.phaseEvidence, sync: "active" };
  return value;
}

function model(forks: RolloutFork[], cap: number | null = 2): RolloutModel {
  return {
    phase: "ready",
    next: "start",
    target: { ...commit, url: "https://github.com/template/target" },
    changes: [],
    reaching: 1,
    consequences: [],
    borrows: true,
    ordering: [],
    forks,
    phaseEvidence: {
      history: ["newer", "equivalent", commit.sha, "older"],
      ahead: {},
      laneLoad: { cap, inflight: [] },
    },
    lanes: { cap, busy: 0, room: cap ?? forks.length, needed: 0, waves: null },
    total: forks.length,
    merged: 0,
    mainGreen: 0,
    stops: [],
    stopRecords: {},
    mergeNext: [],
    mergeWaits: [],
    dispatchNext: [],
    dispatchWaits: [],
    envReruns: [],
    reviewNext: [],
    reviews: [],
    released: 0,
    rerunsUsed: [],
    schedule: {
      upstreamForks: 0,
      upstreamMaybe: 0,
      upstreamHalts: [],
      templateOpens: 0,
      templateOpeners: [],
    },
  };
}

function input(
  forks: RolloutFork[],
  kind: "deliver" | "merge" = "deliver",
  services = forks.map((f) => f.service),
  cap: number | null = 2,
): PhasePlanInput & { model: RolloutModel } {
  const common = {
    commit,
    state: "active",
    ledger: Object.fromEntries(services.map((s) => [s, { state: "pending" }])),
  } satisfies Pick<StartedRolloutPhase, "commit" | "state" | "ledger">;
  return {
    model: model(forks, cap),
    targetRead: true,
    environment: "free",
    otherRollout: false,
    now,
    schedule: { crons: [] },
    phase:
      kind === "deliver"
        ? { ...common, kind, targets: services.map(target) }
        : { ...common, kind, targets: services.map(mergeTarget) },
  };
}

const mergeFork = (s: string, overrides?: Partial<PrFact>) => fork(s, { pr: pr(s, overrides) });
const appCla = { id: 9, name: "license/cla", status: "QUEUED" };
function unstablePr(s: string, checks = pr(s).checks): PrFact {
  return pr(s, {
    author: "osdu-spi-automation",
    authorApp: true,
    mergeState: "UNSTABLE",
    checks: [...checks, appCla],
  });
}
const sends = (value: PhasePlanInput) => planRolloutPhase(value).send.map((t) => t.service);
const reason = (value: PhasePlanInput, s: string) =>
  planRolloutPhase(value).waiting.find((w) => w.target.service === s)?.reason;
const red = (s: string) => merged(s, { state: "red", run: run(s) });
const firstGreen = () => merged("first");
const busy = (s: string) => ({ ...target(s), what: "workflow running" });
const noBorrow = {
  pr: false,
  merge: false,
  run: false,
  proved: { pr: true, merge: true, run: true },
} as const;

function heldDeploy(borrow: RolloutFork["borrow"]) {
  const value = input(
    [fork("held", {}, borrow), fork("first", {}, noBorrow), fork("next", {}, noBorrow)],
    "deliver",
    ["first", "next"],
    1,
  );
  value.phase.held = [{ service: "held", stopId: "previous" }];
  const load = value.model.phaseEvidence?.laneLoad;
  if (!load) throw new Error("missing lane evidence");
  load.inflight = [busy("elsewhere")];
  return value;
}

const provedDeploy = { ...noBorrow, pr: true };

function patchFork(
  value: PhasePlanInput & { model: RolloutModel },
  name: string,
  evidence: Partial<ForkEvidence>,
) {
  value.model.forks = value.model.forks.map((f) =>
    f.service === name
      ? { ...f, phaseEvidence: { prsRead: true, sync: "idle", ...f.phaseEvidence, ...evidence } }
      : f,
  );
}

describe("A: phase gates", () => {
  test.each(["not-approved", "ended", "superseded", "finished"] as const)(
    "A1 %s never sends",
    (state) => {
      const value = input([fork("a")]);
      value.phase.state = state;
      expect(sends(value)).toEqual([]);
      expect(reason(value, "a")).toEqual({ code: "inactive" });
    },
  );

  test("A2 pause does not send and reads completed work", () => {
    const value = input([firstGreen(), fork("a")]);
    value.phase.state = "paused";
    expect(planRolloutPhase(value)).toMatchObject({
      send: [],
      word: "paused",
      finished: false,
      counts: { green: 1 },
    });
    expect(reason(value, "a")).toEqual({ code: "paused" });
  });

  test("A3 a retained target is not fresh", () => {
    const value = input([fork("a")]);
    value.targetRead = false;
    expect(reason(value, "a")).toEqual({ code: "not-read", fact: "target" });
    expect(planRolloutPhase(value).finished).toBe(false);
  });

  test("A4 stops on a new effective target, not a template-only head", () => {
    const value = input([fork("a")]);
    value.model.head = { sha: "equivalent" };
    expect(sends(value)).toEqual(["a"]);
    value.model.target = newer;
    expect(planRolloutPhase(value)).toMatchObject({
      send: [],
      word: "stopped",
      gate: { code: "newer-commit", sha: newer.sha },
    });
  });

  test("A5 Finish first never delivers and merges only authorized heads carrying the old position", () => {
    const delivery = input([fork("a")]);
    delivery.model.target = newer;
    delivery.phase.newer = "finish-first";
    expect(sends(delivery)).toEqual([]);
    const value = input(
      [
        firstGreen(),
        mergeFork("a"),
        mergeFork("b"),
        mergeFork("c", { headMarker: "older" }),
        mergeFork("d", { headSha: "changed" }),
      ],
      "merge",
      ["a", "c", "d"],
    );
    value.model.target = newer;
    value.phase.newer = "finish-first";
    expect(sends(value)).toEqual(["a"]);
    expect(reason(value, "c")).toEqual({ code: "other-commit", marker: "older" });
    expect(reason(value, "d")).toEqual({ code: "new-head", headSha: "changed" });
    expect(planRolloutPhase(value).counts.green).toBe(1);
    value.model.forks[0] = red("first");
    expect(sends(value)).toEqual([]);
    expect(planRolloutPhase(value).stops.map((s) => s.code)).toEqual(["main-failed"]);
  });

  test("A6 raw failure, newest Validation, expired step and unknown-send stops are ordered and exact", () => {
    const prFailed = pr("b", {
      checks: [
        {
          id: 1,
          status: "COMPLETED",
          workflow: "Validation",
          runId: 6,
          name: "Other",
          conclusion: "SUCCESS",
        },
        {
          id: 2,
          status: "COMPLETED",
          workflow: "Validation",
          runId: 7,
          name: "Build",
          conclusion: "FAILURE",
          completedAt: at(-15),
        },
      ],
    });
    const value = input(
      [red("first"), mergeFork("a"), fork("b", { pr: prFailed }), mergeFork("c"), mergeFork("d")],
      "merge",
      ["a", "b", "c", "d"],
    );
    value.phase.limits = [
      { ...target("a"), id: "limit", deadline: at(-20), step: "checks", number: 31 },
    ];
    value.phase.ledger = { ...value.phase.ledger, c: { state: "unknown", sentAt: at(-8) } };
    expect(value.model.phase).toBe("ready");
    expect(value.model.stops).toEqual([]);
    expect(planRolloutPhase(value)).toMatchObject({
      send: [],
      word: "stopped",
      finished: false,
      stops: [
        { service: "first", code: "main-failed", run: 42, url: run("first").url },
        { service: "a", code: "step-limit" },
        { service: "b", code: "pr-failed", run: 7, number: 31, url: prFailed.url },
        { service: "c", code: "send-unknown" },
      ],
    });
  });

  test("A6 main stays stopped through its rerun, a PR stop clears when its head changes", () => {
    const value = input([red("first"), mergeFork("a"), mergeFork("b")], "merge", ["a", "b"]);
    const mainStop = planRolloutPhase(value).stops[0];
    if (!mainStop) throw new Error("expected red main stop");
    const prStop: PhaseStop = {
      ...target("a"),
      id: "pr-stop",
      code: "pr-failed",
      run: 6,
      at: at(-30),
      number: 31,
      headSha: "head-a",
    };
    value.phase.stops = [mainStop, prStop];
    value.model.forks[0] = merged("first", {
      state: "pending",
      why: "running",
      run: run("first", { attempt: 2 }),
    });
    patchFork(value, "a", { pr: pr("a", { headSha: "rewritten" }) });
    expect(planRolloutPhase(value).stops.map((s) => s.id)).toEqual([mainStop.id]);
    patchFork(value, "a", { prsRead: false });
    expect(planRolloutPhase(value).stops.map((s) => s.id)).toEqual([prStop.id, mainStop.id]);
    patchFork(value, "a", { prsRead: true, pr: undefined });
    expect(planRolloutPhase(value).stops.map((s) => s.id)).toEqual([mainStop.id]);
    patchFork(value, "a", { pr: pr("a") });
    expect(planRolloutPhase(value).stops.map((s) => s.id)).toEqual([mainStop.id]);
    value.model.forks[0] = firstGreen();
    expect(sends(value)).toEqual(["a", "b"]);
  });

  test("A6 a Hold acknowledges only its stop, not the next cause on the same fork", () => {
    const value = input([red("first"), mergeFork("a")], "merge", ["a"]);
    const [main] = planRolloutPhase(value).stops;
    if (!main) throw new Error("expected main stop");
    value.phase.held = [{ service: "first", stopId: main.id }];
    expect(sends(value)).toEqual(["a"]);
    value.model.forks[0] = merged("first", { state: "red", run: run("first", { id: 43 }) });
    expect(planRolloutPhase(value).stops.map((s) => s.id)).toEqual([`${repo("first")}:main:43`]);
    expect(sends(value)).toEqual([]);
  });

  test("R36 an expired clock does not stop independent forks after a Hold", () => {
    const value = input([red("first"), mergeFork("a")], "merge", ["a"]);
    value.phase.held = [{ service: "first", stopId: `${repo("first")}:main:42` }];
    value.phase.limits = [{ ...target("first"), id: "other", step: "main", deadline: at(0) }];
    expect(planRolloutPhase(value).stops).toEqual([]);
    expect(sends(value)).toEqual(["a"]);
  });

  test("D1 a Deliver finishes in Reviews when one fork is held and the rest are delivered", () => {
    const failed = pr("a");
    failed.checks = failed.checks.map((check) => ({ ...check, conclusion: "FAILURE" }));
    const value = input(
      [
        firstGreen(),
        fork("a", { pr: failed }),
        mergeFork("b"),
        mergeFork("c", { reviewDecision: "REVIEW_REQUIRED" }),
      ],
      "deliver",
      ["a", "b", "c"],
    );
    value.phase.ledger = {
      a: { state: "applied" },
      b: { state: "applied" },
      c: { state: "applied" },
    };
    const [stop] = planRolloutPhase(value).stops;
    if (stop?.code !== "pr-failed") throw new Error("Expected the failed check to stop delivery.");
    value.phase.stops = [stop];
    value.phase.held = [{ service: stop.service, stopId: stop.id }];
    expect(planRolloutPhase(value)).toMatchObject({ word: "reviews", finished: true, send: [] });
  });

  test.each(["deliver", "merge"] as const)(
    "R36 finishes %s when only held lane room or its order is left",
    (kind) => {
      const next = (service: string) => (kind === "merge" ? mergeFork(service) : fork(service));
      const settlement: Settlement =
        kind === "merge"
          ? { state: "held", reason: "not read" }
          : { state: "pending", why: "awaiting" };
      const value = input([merged("first", settlement), next("a"), next("b")], kind, ["a", "b"], 1);
      value.model.ordering = [{ service: "b", after: ["a"] }];
      value.phase.held = [{ service: "first", stopId: `${repo("first")}:main:42` }];
      const held = planRolloutPhase(value);
      expect(held).toMatchObject({ word: "held", finished: true, send: [] });
      expect(held.waiting.map(({ retire }) => retire)).toEqual([
        { code: "held", forks: ["first"] },
        { code: "held", forks: ["first"] },
      ]);
      value.model.lanes.cap = 2;
      expect(planRolloutPhase(value)).toMatchObject({ finished: false, send: [target("a")] });
    },
  );

  test("Finish first can wait for already merged main CI without a phase send", () => {
    const value = input(
      [merged("first", { state: "pending", why: "running", run: run("first") }), mergeFork("a")],
      "merge",
      ["a"],
    );
    value.model.target = newer;
    expect(planRolloutPhase(value)).toMatchObject({ finishable: true, send: [] });
    value.model.forks[0] = red("first");
    expect(planRolloutPhase(value).finishable).toBe(false);
  });

  test("A6 an expired step is no longer a stop once its limit is removed", () => {
    const value = input([fork("a")]);
    value.phase.limits = [{ ...target("a"), id: "limit", step: "sync", deadline: at(0) }];
    const expired = planRolloutPhase(value);
    expect(expired.stops).toMatchObject([{ code: "step-limit" }]);
    expect(expired.send).toEqual([]);
    value.phase.stops = expired.stops;
    value.phase.limits = [];
    expect(planRolloutPhase(value).stops).toEqual([]);
    expect(sends(value)).toEqual(["a"]);
  });

  test("A7 a nightly blackout ends only on ended evidence for every named fork in the slot", () => {
    const value = input([firstGreen(), fork("a"), fork("b")], "deliver", ["a", "b"]);
    value.schedule.crons = ["0 8 * * *"];
    const sync = "2026-12-20T08:00:00.000Z";
    function clock(date: string) {
      value.now = new Date(date);
      value.schedule.currentReadAt = value.now.toISOString();
    }
    function evidence(
      s: string,
      state: "running" | "ended" | "never started" | "not read",
      checksEnded = true,
    ) {
      return {
        repo: repo(s),
        slot: value.now < new Date("2026-12-20T07:30:00Z") ? "2026-12-19T08:00:00.000Z" : sync,
        readAt: value.now.toISOString(),
        scheduledRun: state,
        checksEnded,
      };
    }
    clock("2026-12-20T07:29:59.999Z");
    value.schedule.read = {
      at: value.now.toISOString(),
      forks: { [repo("a")]: evidence("a", "ended"), [repo("b")]: evidence("b", "ended") },
    };
    expect(sends(value)).toEqual(["a", "b"]);
    clock("2026-12-20T07:30:00Z");
    expect(planRolloutPhase(value).gate).toEqual({
      code: "scheduled-sync",
      at: sync,
      forks: ["a", "b"],
    });
    clock("2026-12-20T22:00:00Z");
    for (const [state, checks] of [
      ["running", true],
      ["never started", true],
      ["not read", false],
      ["ended", false],
    ] as const) {
      value.schedule.read = {
        at: value.now.toISOString(),
        forks: { [repo("a")]: evidence("a", "ended"), [repo("b")]: evidence("b", state, checks) },
      };
      expect(sends(value)).toEqual([]);
      expect(reason(value, "a")).toEqual({ code: "scheduled-sync", at: sync, forks: ["b"] });
    }
    value.schedule.read = {
      at: value.now.toISOString(),
      forks: { [repo("a")]: evidence("a", "ended") },
    };
    expect(sends(value)).toEqual([]);
    value.schedule.read = {
      at: value.now.toISOString(),
      forks: {
        [repo("a")]: evidence("a", "ended"),
        [repo("b")]: { ...evidence("b", "ended"), slot: "2026-12-19T08:00:00.000Z" },
      },
    };
    expect(planRolloutPhase(value).gate).toEqual({
      code: "scheduled-sync",
      at: sync,
      forks: ["b"],
    });
    value.schedule.read = {
      at: value.now.toISOString(),
      forks: {
        [repo("a")]: evidence("a", "ended"),
        [repo("b")]: { ...evidence("b", "ended"), readAt: sync },
      },
    };
    expect(sends(value)).toEqual([]);
    value.schedule.read = {
      at: value.now.toISOString(),
      forks: {
        [repo("a")]: evidence("a", "ended"),
        [repo("b")]: evidence("b", "ended"),
      },
    };
    expect(sends(value)).toEqual(["a", "b"]);
    clock("2026-12-20T22:01:00Z");
    expect(sends(value)).toEqual(["a", "b"]);
    clock("2026-12-21T07:30:00Z");
    expect(sends(value)).toEqual([]);
  });

  test.each(["held", "not-read"] as const)("A8 environment %s holds deploys", (environment) => {
    const value = input([fork("a")]);
    value.environment = environment;
    expect(sends(value)).toEqual([]);
    expect(reason(value, "a")).toEqual(
      environment === "held" ? { code: "environment" } : { code: "not-read", fact: "environment" },
    );
  });

  describe("A8 a commit on main that no known template merge brought", () => {
    const states: readonly (readonly [string, Settlement | undefined])[] = [
      ["not read", undefined],
      ["never started", { state: "held", reason: "expected main run absent" }],
      [
        "running",
        { state: "pending", why: "running", run: run("first", { status: "in_progress" }) },
      ],
      ["failed", { state: "red", run: run("first") }],
    ];
    const kinds = ["deliver", "merge"] as const;
    const plan = (kind: (typeof kinds)[number], first: RolloutFork) => {
      const next = kind === "merge" ? mergeFork("a") : fork("a");
      return planRolloutPhase(input([first, next], kind, ["a"]));
    };

    test.each(states)("holds every send while Validation on main's head is %s", (name, head) => {
      for (const kind of kinds) {
        const held = plan(kind, placed("first", head));
        expect(held.send).toEqual([]);
        expect(held).toMatchObject({ finished: false, counts: { green: 0, taking: 2 } });
        expect(held.stops.map(({ code }) => code)).toEqual(
          name === "failed" ? ["main-failed"] : [],
        );
        const words = {
          "not read": "its CI on main was not read",
          "never started": "CI on main has not started",
        };
        expect(held.holds.map((h) => h.words)).toEqual(
          words[name as keyof typeof words] ? [words[name as keyof typeof words]] : [],
        );
        expect(held.waits.map(({ step }) => step)).toEqual(
          name === "failed" ? [] : [name === "running" ? "main" : "read"],
        );
      }
    });

    test("clears its own stop, and lets the next go, once the head is green", () => {
      const value = input(
        [placed("first", { state: "red", run: run("first") }), mergeFork("a")],
        "merge",
        ["a"],
      );
      value.phase.stops = planRolloutPhase(value).stops;
      expect(value.phase.stops).toHaveLength(1);
      patchFork(value, "first", { headSettlement: headGreen });
      expect(planRolloutPhase(value).stops).toEqual([]);
      expect(sends(value)).toEqual(["a"]);
    });

    test("is asked of a merge that carried an older commit, and never stands in for that merge", () => {
      const by = (settle: Settlement, head: Settlement) => {
        const first = mergedOlder("first");
        first.settle = settle;
        first.phaseEvidence = {
          ...first.phaseEvidence,
          mainMarker: commit.sha,
          latestSettlement: settle,
          headSettlement: head,
        } as ForkEvidence;
        return plan("merge", first);
      };
      const failed: Settlement = { state: "red", run: run("first") };
      expect(by(headGreen, headGreen).send).toHaveLength(1);
      expect(by(headGreen, failed).stops).toMatchObject([{ code: "main-failed" }]);
      const running: Settlement = { state: "pending", why: "running", run: run("first") };
      for (const head of [headGreen, running])
        expect(by(failed, head).stops).toMatchObject([{ code: "main-failed" }]);
    });

    test("is not asked of a fork its own merge brought, one with a pull request on the commit, or a mirror", () => {
      const held = { state: "held", reason: "expected main run absent" } as const;
      const own = merged("first");
      own.phaseEvidence = { ...own.phaseEvidence, headSettlement: held } as ForkEvidence;
      const mirror = { ...placed("first", held), skip: "mirror" as const };
      for (const first of [own, mirror])
        expect(plan("merge", first).send.map(({ service }) => service)).toEqual(["a"]);
      const open = input(
        [placed("a", held, { pr: pr("a"), nextSync: "stage" }), firstGreen()],
        "merge",
        ["a"],
      );
      expect(sends(open)).toEqual(["a"]);
    });
  });

  test("A9 another rollout stops this one from sending", () => {
    const value = input([fork("a")]);
    value.otherRollout = { commit: "other" };
    expect(reason(value, "a")).toEqual({ code: "other-rollout", commit: "other" });
  });
});

describe("B: dispositions", () => {
  test.each(["sent", "applied", "failed", "left-out"] as const)(
    "B1 ledger %s is never planned again",
    (state) => {
      const value = input([fork("a")]);
      value.phase.ledger = { a: { state } };
      expect(sends(value)).toEqual([]);
      expect(reason(value, "a")).toEqual({ code: state });
    },
  );

  test("B2 unknown retains room and blocks its transitive order even when GitHub already looks green", () => {
    const value = input(
      [firstGreen(), merged("a"), mergeFork("b"), mergeFork("c"), mergeFork("d")],
      "merge",
      ["a", "b", "c", "d"],
    );
    value.phase.ledger = { ...value.phase.ledger, a: { state: "unknown", sentAt: at(-4) } };
    value.model.ordering = [
      { service: "c", after: ["b"] },
      { service: "b", after: ["a"] },
    ];
    expect(reason(value, "a")).toEqual({ code: "unknown" });
    expect(reason(value, "c")).toEqual({ code: "order", forks: ["b", "a"] });
    expect(reason(value, "d")).toEqual({ code: "batch", forks: ["a"] });
    expect(sends(value)).toEqual([]);
    expect(planRolloutPhase(value).stops).toEqual([]);
  });

  test("B3 a changed authorized head leaves even when the new head is approved", () => {
    const value = input([mergeFork("a", { headSha: "another" })], "merge");
    expect(reason(value, "a")).toEqual({ code: "new-head", headSha: "another" });
    const left = planRolloutPhase(value).waiting[0]?.retire;
    value.phase.ledger = { a: { state: "left-out", reason: left } };
    patchFork(value, "a", { pr: pr("a") });
    expect(sends(value)).toEqual([]);
    expect(planRolloutPhase(value).finished).toBe(true);
  });

  test("B4 a known older PR does not carry the rollout", () => {
    const value = input([mergeFork("a", { headMarker: "older" })], "merge");
    expect(reason(value, "a")).toEqual({ code: "other-commit", marker: "older" });
    expect(sends(value)).toEqual([]);
  });

  test("B4 a PR built on a later commit no fork takes carries the rollout", () => {
    const value = input([firstGreen(), mergeFork("a", { headMarker: "equivalent" })], "merge", [
      "a",
    ]);
    value.model.head = { sha: "equivalent" };
    expect(planRolloutPhase(value).counts.open).toBe(1);
    expect(sends(value)).toEqual(["a"]);
    const delivery = input([mergeFork("a", { headMarker: "equivalent" })]);
    expect(reason(delivery, "a")).toEqual({ code: "already-open" });
  });

  test("B4 after a newer target lands, only a PR that has it leaves the old rollout", () => {
    const value = input(
      [
        fork("first", { ...firstGreen().phaseEvidence, mainMarker: newer.sha }),
        mergeFork("a", { headMarker: newer.sha }),
        mergeFork("b", { headMarker: "equivalent" }),
      ],
      "merge",
      ["a", "b"],
    );
    value.model.target = newer;
    value.phase.newer = "finish-first";
    expect(planRolloutPhase(value).counts).toMatchObject({ green: 1, open: 1, taking: 2 });
    expect(reason(value, "a")).toEqual({ code: "other-commit", marker: newer.sha });
    expect(sends(value)).toEqual(["b"]);
  });

  test("B5 a fresh closed PR is terminal; an absent PR without history is not", () => {
    const value = input(
      [
        fork("a", {
          past: [
            {
              number: 31,
              title: "",
              head: "template-sync/rollout",
              base: "main",
              url: prUrl("a", 31),
              createdAt: at(-60),
              closedAt: at(-5),
            },
          ],
        }),
      ],
      "merge",
    );
    expect(reason(value, "a")).toEqual({ code: "closed" });
    expect(planRolloutPhase(value).finished).toBe(true);
    patchFork(value, "a", { past: [] });
    expect(reason(value, "a")).toEqual({ code: "not-read", fact: "prs" });
    expect(planRolloutPhase(value).finished).toBe(false);
  });

  test("B6 merges by hand and main markers count from GitHub without a ledger send", () => {
    const value = input([merged("a"), fork("b", { mainMarker: "equivalent" })], "merge");
    expect(reason(value, "a")).toEqual({ code: "merged" });
    expect(reason(value, "b")).toEqual({ code: "on-commit" });
    expect(planRolloutPhase(value).counts).toMatchObject({ green: 1, merged: 1 });
    expect(sends(value)).toEqual([]);
  });

  test("B6 an older or reverted merge does not retire delivery when the fork still takes work", () => {
    const value = input([merged("a", undefined, "older")]);
    patchFork(value, "a", { nextSync: "stage" });
    expect(sends(value)).toEqual(["a"]);
    value.phase.ledger = { a: { state: "sent" } };
    expect(sends(value)).toEqual([]);
  });

  test("B7 an open carrying PR does not dispatch, but pending checks keep delivery alive", () => {
    const value = input([mergeFork("a")]);
    expect(reason(value, "a")).toEqual({ code: "already-open" });
    expect(planRolloutPhase(value).finished).toBe(true);
    const left = planRolloutPhase(value).waiting[0]?.retire;
    value.phase.ledger = { a: { state: "left-out", reason: left } };
    patchFork(value, "a", {
      pr: pr("a", { checks: pr("a").checks.map((c) => ({ ...c, status: "IN_PROGRESS" })) }),
    });
    expect(planRolloutPhase(value).finished).toBe(false);
    patchFork(value, "a", { sync: "active", pr: pr("a") });
    expect(planRolloutPhase(value).finished).toBe(false);
    patchFork(value, "a", { sync: "idle" });
    expect(planRolloutPhase(value).finished).toBe(true);
  });

  test("Deliver publishes unresolved sends and read stages outside clock waits", () => {
    const value = input([fork("a"), fork("b")], "deliver", ["a", "b"]);
    value.phase.ledger = { ...value.phase.ledger, a: { state: "sent" } };
    expect(planRolloutPhase(value).waits).toEqual([]);
    expect(planRolloutPhase(value).waitsOn).toEqual([{ service: "a", stage: false }]);

    value.phase.ledger = {
      ...value.phase.ledger,
      a: { state: "unknown", sentAt: at(-2) },
    };
    expect(planRolloutPhase(value).waits).toEqual([]);
    expect(planRolloutPhase(value).waitsOn).toEqual([{ service: "a", stage: false }]);

    value.phase.ledger = { ...value.phase.ledger, a: { state: "pending" } };
    patchFork(value, "a", {
      pr: pr("a", { checks: pr("a").checks.map((check) => ({ ...check, status: "IN_PROGRESS" })) }),
    });
    expect(planRolloutPhase(value).waits).toMatchObject([
      { service: "a", step: "checks", number: 31 },
    ]);
    expect(planRolloutPhase(value).waitsOn).toEqual([{ service: "a", stage: true }]);

    patchFork(value, "a", {
      pr: pr("a", { checks: pr("a").checks.map((check) => ({ ...check, status: "UNKNOWN" })) }),
    });
    expect(planRolloutPhase(value).waits).toMatchObject([{ service: "a", step: "checks" }]);
    expect(planRolloutPhase(value).waitsOn).toEqual([{ service: "a", stage: false }]);

    value.phase.ledger = { ...value.phase.ledger, a: { state: "applied" } };
    patchFork(value, "a", { pr: pr("a") });
    expect(planRolloutPhase(value).waits.map(({ service }) => service)).not.toContain("a");
    expect(planRolloutPhase(value).waitsOn).not.toContainEqual(
      expect.objectContaining({ service: "a" }),
    );
  });

  test("seed 92 counts a merged fork's active sync beside a sent fork", () => {
    const second = activeSyncMerge("b");
    const value = input([fork("a"), second], "deliver", ["a", "b"]);
    value.phase.ledger = {
      a: { state: "sent" },
      b: { state: "applied" },
    };
    expect(planRolloutPhase(value)).toMatchObject({
      waits: [{ service: "b", step: "sync" }],
      waitsOn: [
        { service: "a", stage: false },
        { service: "b", stage: true },
      ],
    });
  });

  test("seed 86 counts both active syncs after green merges", () => {
    const first = activeSyncMerge("a");
    const third = activeSyncMerge("c");
    const value = input([first, fork("b"), third, fork("d", { pr: pr("d") })]);
    expect(planRolloutPhase(value).waitsOn).toEqual([
      { service: "a", stage: true },
      { service: "c", stage: true },
    ]);
  });

  test("Deliver counts a single-first card until its read passes", () => {
    const value = input([fork("single"), fork("a")], "deliver", ["a"]);
    value.singleDeliveries = new Map([["single", { state: "sent" }]]);
    expect(planRolloutPhase(value).waits).toEqual([]);
    expect(planRolloutPhase(value).waitsOn).toEqual([{ service: "single", stage: false }]);

    patchFork(value, "single", { pr: pr("single") });
    value.singleDeliveries = new Map([["single", { state: "applied" }]]);
    expect(planRolloutPhase(value).waits.map(({ service }) => service)).not.toContain("single");
    expect(planRolloutPhase(value).waitsOn).toEqual([]);
  });

  test("B8 Deliver leaves a current but staged fork out", () => {
    const value = input([placed("a", headGreen, { nextSync: "stage" })]);
    expect(reason(value, "a")).toEqual({ code: "current" });
    expect(planRolloutPhase(value).counts.taking).toBe(0);
    expect(sends(value)).toEqual([]);
  });

  test.each(["deliver", "merge"] as const)(
    "B9 held first and all its descendants leave %s; the next independent fork goes alone",
    (kind) => {
      const rest = ["b", "c", "d", "e"].map((s) => (kind === "merge" ? mergeFork(s) : fork(s)));
      const value = input([red("a"), ...rest], kind, undefined, 5);
      const [stop] = planRolloutPhase(value).stops;
      if (!stop) throw new Error("expected main stop");
      value.phase.held = [{ service: "a", stopId: stop.id }];
      value.model.ordering = [
        { service: "b", after: ["a"] },
        { service: "c", after: ["b"] },
      ];
      expect(reason(value, "c")).toEqual({ code: "held", forks: ["a"] });
      expect(sends(value)).toEqual(["d"]);
      value.model.forks[0] = merged("a");
      value.model.forks[3] = merged("d");
      expect(sends(value)).toEqual(["e"]);
      expect(reason(value, "b")).toEqual({ code: "held", forks: ["a"] });
    },
  );
});

describe("C and D: local admission", () => {
  test("C2 an unread marker reserves admission instead of giving away its slot", () => {
    const value = input([firstGreen(), mergeFork("a"), mergeFork("b")], "merge", ["a", "b"], 1);
    expect(sends(value)).toEqual(["a"]);
    patchFork(value, "a", { pr: pr("a", { headMarker: undefined }) });
    expect(reason(value, "a")).toEqual({ code: "not-read", fact: "marker" });
    expect(reason(value, "b")).toEqual({ code: "room" });
    expect(sends(value)).toEqual([]);
    patchFork(value, "a", {
      pr: pr("a", { headMarker: undefined, reviewDecision: "CHANGES_REQUESTED" }),
    });
    expect(sends(value)).toEqual(["b"]);
  });

  test.each([
    ["prs", { prsRead: false }],
    ["checks", { pr: pr("a", { checksCut: true }) }],
    ["review", { pr: pr("a", { reviewDecision: undefined }) }],
    ["auto-merge", { autoMerge: undefined }],
  ] satisfies [string, Partial<ForkEvidence>][])(
    "C2 %s not read is alive and never plans",
    (fact, evidence) => {
      const value = input([firstGreen(), mergeFork("a")], "merge", ["a"]);
      patchFork(value, "a", evidence);
      expect(reason(value, "a")).toEqual({ code: "not-read", fact });
      expect(planRolloutPhase(value)).toMatchObject({ send: [], finished: false });
    },
  );

  test("C3 order follows dependencies, including a cycle without an alive root", () => {
    const value = input([firstGreen(), mergeFork("a"), mergeFork("b"), mergeFork("c")], "merge", [
      "a",
      "b",
      "c",
    ]);
    value.model.ordering = [
      { service: "b", after: ["a"] },
      { service: "c", after: ["b"] },
    ];
    expect(reason(value, "c")).toEqual({ code: "order", forks: ["b", "a"] });
    expect(sends(value)).toEqual(["a"]);
    expect(planRolloutPhase(value).finished).toBe(false);
    value.model.ordering.push({ service: "a", after: ["c"] });
    expect(sends(value)).toEqual([]);
    expect(planRolloutPhase(value).finished).toBe(true);
    value.model.forks = value.model.forks.map((f) => ({ ...f, borrow: noBorrow }));
    expect(planRolloutPhase(value).order).toMatchObject({
      after: [
        { service: "a", after: ["c", "b"] },
        { service: "b", after: ["a", "c"] },
        { service: "c", after: ["b", "a"] },
      ],
    });
  });

  test("C4 first fork goes alone even though the cap has room", () => {
    const value = input([fork("a"), fork("b")], "deliver", ["b", "a"], 5);
    expect(sends(value)).toEqual(["a"]);
    expect(reason(value, "b")).toEqual({ code: "first", forks: ["a"] });
    patchFork(value, "a", {
      pr: pr("a", { checks: pr("a").checks.map((c) => ({ ...c, status: "IN_PROGRESS" })) }),
    });
    expect(reason(value, "b")).toEqual({ code: "first", forks: ["a"] });
    expect(sends(value)).toEqual([]);
    patchFork(value, "a", { pr: pr("a") });
    expect(sends(value)).toEqual(["b"]);
  });

  test("an applied first delivery with no visible effect keeps delivery open", () => {
    const value = input([fork("a"), fork("b")], "deliver", ["a", "b"], 5);
    value.phase.ledger = { ...value.phase.ledger, a: { state: "applied" } };
    expect(planRolloutPhase(value)).toMatchObject({
      word: "delivering",
      send: [],
      finished: false,
    });
    patchFork(value, "a", { pr: pr("a") });
    expect(sends(value)).toEqual(["b"]);
  });

  test.each(["active", "not-read"] as const)(
    "C5 a %s Sync Template run keeps a lane charged",
    (sync) => {
      const value = input(
        [firstGreen(), fork("a", { sync, syncUrl: "https://github.com/run/a" }), fork("b")],
        "deliver",
        ["a", "b"],
        1,
      );
      expect(reason(value, "a")).toMatchObject({
        code: sync === "active" ? "sync-active" : "sync-not-read",
      });
      expect(reason(value, "b")).toEqual({ code: "room" });
      expect(sends(value)).toEqual([]);
    },
  );

  test.each([
    ["needs-approval", { reviewDecision: "REVIEW_REQUIRED", mergeState: "BLOCKED" }],
    [
      "approval-dismissed",
      {
        reviewDecision: "REVIEW_REQUIRED",
        reviewers: {
          latest: [{ login: "reviewer", state: "DISMISSED" }],
          requested: [],
          cut: false,
        },
      },
    ],
    ["changes-requested", { reviewDecision: "CHANGES_REQUESTED" }],
    ["draft", { draft: true }],
    ["conflicts", { mergeState: "DIRTY" }],
    ["behind", { mergeState: "BEHIND" }],
    ["merge-blocked", { mergeState: "BLOCKED" }],
    ["checks-running", { checks: pr("a").checks.map((c) => ({ ...c, status: "IN_PROGRESS" })) }],
    [
      "checks-failed",
      {
        checks: pr("a").checks.map((c) => ({ ...c, workflow: "Required", conclusion: "FAILURE" })),
      },
    ],
  ] satisfies [string, Partial<PrFact>][])("C6 %s cannot merge", (code, patch) => {
    const value = input([firstGreen(), mergeFork("a", patch), mergeFork("b")], "merge", ["a", "b"]);
    expect(reason(value, "a")).toEqual({ code });
    expect(sends(value)).toEqual(["b"]);
  });

  test("C6 auto-merge is not an authorized merge", () => {
    const value = input([mergeFork("a")], "merge");
    patchFork(value, "a", { autoMerge: true });
    expect(reason(value, "a")).toEqual({ code: "auto-merge" });
    expect(sends(value)).toEqual([]);
  });

  test("C6 pending required checks take precedence over BLOCKED", () => {
    const value = input(
      [
        mergeFork("a", {
          mergeState: "BLOCKED",
          checks: pr("a").checks.map((c) => ({ ...c, status: "IN_PROGRESS" })),
        }),
        mergeFork("b"),
      ],
      "merge",
    );
    expect(reason(value, "a")).toEqual({ code: "checks-running" });
    expect(planRolloutPhase(value)).toMatchObject({ send: [], finished: false });
  });

  test.each(["UNKNOWN", undefined])("C6 merge state %s is not read", (mergeState) => {
    const value = input([mergeFork("a", { mergeState })], "merge");
    expect(reason(value, "a")).toEqual({ code: "not-read", fact: "mergeability" });
    expect(sends(value)).toEqual([]);
    expect(planRolloutPhase(value).finished).toBe(false);
  });

  test.each([
    ["required pending", { workflow: "CI", status: "IN_PROGRESS" }, { code: "checks-running" }],
    [
      "required failed",
      { workflow: "CI", status: "COMPLETED", conclusion: "FAILURE" },
      {
        code: "checks-failed",
      },
    ],
    [
      "required not read",
      { workflow: "CI", status: "COMPLETED" },
      {
        code: "not-read",
        fact: "checks",
      },
    ],
    ["unknown pending", { status: "QUEUED" }, { code: "checks-running" }],
    ["unknown failed", { status: "COMPLETED", conclusion: "FAILURE" }, { code: "checks-failed" }],
    ["unknown not read", { status: "UNKNOWN" }, { code: "not-read", fact: "checks" }],
  ] as const)("C6 UNSTABLE with a %s check cannot merge", (_, check, expected) => {
    const pull = unstablePr("a", [...pr("a").checks, { id: 10, name: "Policy", ...check }]);
    const value = input([mergeFork("a", pull)], "merge");
    expect(reason(value, "a")).toEqual(expected);
    expect(sends(value)).toEqual([]);
  });

  test("C2 a cut UNSTABLE check rollup cannot merge", () => {
    const value = input([mergeFork("a", { ...unstablePr("a"), checksCut: true })], "merge");
    expect(reason(value, "a")).toEqual({ code: "not-read", fact: "checks" });
    expect(sends(value)).toEqual([]);
  });

  test("C6 an UNSTABLE PR waits for its Validation Summary even when its jobs have passed", () => {
    const jobs = pr("a").checks;
    const summary = { id: 10, name: "Validation Summary", runId: 7, workflow: "Validation" };
    const pull = unstablePr("a", [...jobs, { ...summary, status: "IN_PROGRESS" }]);
    const value = input([mergeFork("a", pull)], "merge");
    expect(reason(value, "a")).toEqual({ code: "checks-running" });
    expect(sends(value)).toEqual([]);
    patchFork(value, "a", {
      pr: unstablePr("a", [...jobs, { ...summary, status: "COMPLETED", conclusion: "SUCCESS" }]),
    });
    expect(sends(value)).toEqual(["a"]);
  });

  test.each<Settlement>([
    { state: "pending", why: "awaiting" },
    { state: "pending", why: "running" },
    { state: "held", reason: "not read" },
  ])("C7 unsettled manual merge ($state) holds the next batch even without a cap", (settle) => {
    const value = input([firstGreen(), merged("a", settle), mergeFork("b")], "merge", ["b"], null);
    expect(reason(value, "b")).toEqual({ code: "batch", forks: ["a"] });
    expect(sends(value)).toEqual([]);
    expect(planRolloutPhase(value).finished).toBe(false);
  });

  test("C7 a ledger send and a single-fork press unseen by the sweep each hold the batch", () => {
    const value = input([firstGreen(), mergeFork("a"), mergeFork("b"), mergeFork("c")], "merge", [
      "a",
      "c",
    ]);
    value.phase.ledger = { ...value.phase.ledger, a: { state: "sent" } };
    patchFork(value, "b", { mergePress: at(-3) });
    expect(reason(value, "c")).toEqual({ code: "batch", forks: ["a", "b"] });
    expect(sends(value)).toEqual([]);
  });

  test.each(["deliver", "merge"] as const)(
    "Hold releases independent %s targets but charges the held fork whose run may still be going",
    (kind) => {
      const candidates =
        kind === "deliver" ? [fork("a"), fork("b")] : [mergeFork("a"), mergeFork("b")];
      const value = input(
        [firstGreen(), merged("held", { state: "held", reason: "not read" }), ...candidates],
        kind,
      );
      patchFork(value, "held", { prsRead: false, past: undefined });
      value.phase.held = [{ service: "held", stopId: "hold" }];
      expect(sends(value)).toEqual(["a"]);
      expect(reason(value, "b")).toEqual({ code: "room" });
    },
  );

  test("C7 a newer manual merge does not hide the already observed named merge", () => {
    const original = merged("a");
    const later = {
      ...original.phaseEvidence?.latestMerge,
      number: 32,
      at: at(-3),
      url: prUrl("a", 32),
    };
    const value = input([firstGreen(), original, mergeFork("b")], "merge", ["a", "b"]);
    value.phase.ledger = { ...value.phase.ledger, a: { state: "sent" } };
    patchFork(value, "a", { latestMerge: later });
    expect(sends(value)).toEqual(["b"]);
  });

  test("C7 a merge whose run may sit past a capped list holds the next batch until the list covers it", () => {
    const a = merged("a");
    const merge = a.phaseEvidence?.latestMerge;
    if (!merge) throw new Error("expected a campaign merge");
    const read = (from: string) => {
      const settle = settleMerge({
        merge,
        runs: {
          main: [1, 2, 3, 4, 5].map((id) => run("a", { id, sha: `later-${id}` })),
          sync: [],
          template: [],
          cascade: [],
          history: { ...whole, main: { from, complete: false } },
        },
        runsRead: true,
        now: new Date(Date.parse(merge.at) + 60_000),
      });
      const value = input([firstGreen(), { ...a, settle }, mergeFork("b")], "merge", ["a", "b"]);
      patchFork(value, "a", { latestSettlement: settle });
      value.phase.ledger = { ...value.phase.ledger, a: { state: "sent" } };
      value.mergeAttempts = [{ ...mergeTarget("a"), covered: true, inBatch: true }];
      return value;
    };
    for (const from of [at(-39), merge.at]) {
      expect(sends(read(from))).toEqual([]);
      expect(reason(read(from), "b")).toEqual({ code: "batch", forks: ["a"] });
    }
    expect(sends(read(at(-41)))).toEqual(["b"]);
  });

  test("C7 past evidence of a merge does not release the batch when its settlement is missing", () => {
    const a = merged("a", { state: "pending", why: "awaiting" });
    const value = input([firstGreen(), a, mergeFork("b")], "merge", ["a", "b"]);
    value.phase.ledger = { ...value.phase.ledger, a: { state: "sent" } };
    expect(reason(value, "b")).toEqual({ code: "batch", forks: ["a"] });
    delete a.settle;
    patchFork(value, "a", { latestMerge: undefined, latestSettlement: undefined });
    expect(reason(value, "b")).toEqual({ code: "batch", forks: ["a"] });
    expect(planRolloutPhase(value)).toMatchObject({ send: [], finished: false });
  });

  test.each(["green", "unvalidated"] as const)(
    "a later merge settled as %s releases the named merge only if it built main",
    (how) => {
      const a = merged("a", { state: "pending", why: "awaiting" });
      const value = input([firstGreen(), a, mergeFork("b")], "merge", ["a", "b"]);
      value.phase.ledger = { ...value.phase.ledger, a: { state: "sent" } };
      expect(reason(value, "b")).toEqual({ code: "batch", forks: ["a"] });
      const first = a.phaseEvidence?.past?.[0];
      if (!first) throw new Error("expected named campaign merge");
      const later = { number: 32, at: at(-3), url: prUrl("a", 32), sha: "manual-merge-a" };
      a.settle = { state: "settled", how, at: at(-1) };
      patchFork(value, "a", {
        latestMerge: later,
        latestSettlement: a.settle,
        past: [first, { ...first, ...later, mergedAt: later.at, mergeSha: later.sha }],
      });
      expect(planRolloutPhase(value).finished).toBe(false);
      if (how === "green") {
        expect(sends(value)).toEqual(["b"]);
      } else {
        expect(sends(value)).toEqual([]);
        expect(reason(value, "b")).toEqual({ code: "batch", forks: ["a"] });
        value.phase.targets = [mergeTarget("a")];
        expect(planRolloutPhase(value)).toMatchObject({ word: "merging", finished: false });
      }
    },
  );

  test("a green campaign merge does not release the batch for an unseen named PR", () => {
    const value = input([firstGreen(), merged("a"), mergeFork("b")], "merge", ["a", "b"]);
    value.phase = {
      ...value.phase,
      kind: "merge",
      targets: [{ ...mergeTarget("a"), number: 32 }, mergeTarget("b")],
      ledger: { ...value.phase.ledger, a: { state: "sent" } },
    };
    expect(reason(value, "b")).toEqual({ code: "batch", forks: ["a"] });
    expect(planRolloutPhase(value)).toMatchObject({ send: [], finished: false });
  });

  test("C8 lane room includes claims, unnamed work, and held runs", () => {
    const value = input(
      [firstGreen(), fork("held", { sync: "active" }), fork("a"), fork("b")],
      "deliver",
      ["a", "b"],
      4,
    );
    value.phase.held = [{ service: "held", stopId: "previous" }];
    const load = value.model.phaseEvidence?.laneLoad;
    if (!load) throw new Error("missing lane evidence");
    load.inflight = [busy("elsewhere")];
    load.claims = [busy("cascade")];
    expect(sends(value)).toEqual(["a"]);
    expect(reason(value, "b")).toEqual({ code: "room" });
  });

  test("C8 a green PR for a sent delivery still takes the only lane", () => {
    const value = input([firstGreen(), mergeFork("a"), fork("b")], "deliver", ["a", "b"], 1);
    value.phase.ledger = { ...value.phase.ledger, a: { state: "sent" } };
    expect(planRolloutPhase(value)).toMatchObject({
      send: [],
      finished: false,
      word: "delivering",
      counts: { green: 1, open: 1, namedOpen: 1 },
    });
    expect(reason(value, "b")).toEqual({ code: "room" });
    value.phase.ledger = { ...value.phase.ledger, a: { state: "applied" } };
    expect(sends(value)).toEqual(["b"]);
  });

  test.each(["first", "order"] as const)(
    "a green PR for a sent delivery cannot satisfy %s",
    (blocker) => {
      const value = input([mergeFork("storage"), fork("search")]);
      if (blocker === "order") value.model.ordering = [{ service: "search", after: ["storage"] }];
      value.phase.ledger = { ...value.phase.ledger, storage: { state: "sent" } };
      expect(planRolloutPhase(value)).toMatchObject({ send: [], finished: false });
      expect(reason(value, "search")).toEqual({ code: blocker, forks: ["storage"] });
      value.phase.ledger = { ...value.phase.ledger, storage: { state: "applied" } };
      expect(sends(value)).toEqual(["search"]);
    },
  );

  test("D1 a recorded sweep with no legal template PR can deliver", () => {
    const value = recorded("deliver");
    expect(sends(value)).toEqual(["legal"]);
  });

  test("D2 a recorded app-opened PR with green Validation and queued CLA merges once approved", () => {
    const review = recorded("review");
    expect(reason(review, "legal")).toEqual({ code: "needs-approval" });
    expect(planRolloutPhase(review).word).toBe("reviews");
    const merge = recorded("merge");
    expect(sends(merge)).toEqual(["legal"]);
    expect(planRolloutPhase(merge).send).toEqual(merge.phase.targets);
  });

  test("D3 proved no deploy bypasses first-alone and room but an unread proof does not", () => {
    const value = input(
      [fork("a", {}, noBorrow), fork("b", {}, noBorrow)],
      "deliver",
      ["b", "a"],
      0,
    );
    value.environment = "held";
    expect(sends(value)).toEqual(["a", "b"]);
    const a = value.model.forks[0];
    if (!a) throw new Error("expected fork a");
    a.borrow = { ...a.borrow, proved: { ...a.borrow.proved, merge: false } };
    expect(sends(value)).toEqual([]);
    value.environment = "free";
    expect(reason(value, "a")).toEqual({ code: "room" });
  });

  test.each([
    { proof: "proved", borrow: provedDeploy, expected: [] },
    { proof: "never read", borrow: forkBorrow(undefined, undefined), expected: ["first", "next"] },
  ])("D3 a held fork with deploy proof $proof keeps the same limits on PR read loss", (row) => {
    const value = heldDeploy(row.borrow);
    expect.soft(sends(value)).toEqual(row.expected);
    patchFork(value, "held", { prsRead: false });
    expect(sends(value)).toEqual(row.expected);
    if (row.proof === "proved") {
      expect(reason(value, "first")).toEqual({ code: "room" });
      expect(reason(value, "next")).toEqual({ code: "first", forks: ["first"] });
    }
  });
});

function recorded(path: "deliver" | "review" | "merge"): PhasePlanInput {
  const facts = settled(fixtureFacts());
  const repoFacts = facts.github.data?.repos["Azure/osdu-spi-legal"];
  const prFact = repoFacts?.prs.find((p) => p.head.startsWith("template-sync/"));
  if (!repoFacts || !prFact) throw new Error("recorded legal template PR missing");
  if (path === "deliver") repoFacts.prs = repoFacts.prs.filter((p) => p !== prFact);
  else {
    const { reviewDecision, mergeState } = prFact;
    const cla = prFact.checks.find((c) => c.name === "license/cla" && c.status === "QUEUED");
    if (!cla) throw new Error("recorded legal PR missing its queued CLA check");
    ready(facts, "legal");
    prFact.checks = prFact.checks.map((c) => (c.id === cla.id ? cla : c));
    prFact.authorApp = true;
    prFact.mergeState = "UNSTABLE";
    if (path === "review") Object.assign(prFact, { reviewDecision, mergeState });
  }
  const reads = proveTemplateFacts(facts);
  const m = buildModel(
    facts,
    FIXTURE_NOW,
    { reads, rolloutPhaseEvidence: true },
    fixtureContext,
  ).rollout;
  if (!m?.phaseEvidence) throw new Error("recorded rollout missing");
  const legal = m.forks.find((f) => f.service === "legal");
  if (!legal?.phaseEvidence) throw new Error("recorded legal fork missing");
  const first = { service: "legal", repo: legal.repo };
  const commit = m.target;
  const common = { commit, state: "active", ledger: { legal: { state: "pending" } } } as const;
  return {
    model: { ...m, forks: [legal], ordering: [] },
    phase:
      path === "deliver"
        ? { ...common, kind: "deliver", targets: [first] }
        : {
            ...common,
            kind: "merge",
            targets: [{ ...first, number: prFact.number, headSha: prFact.headSha }],
          },
    targetRead: true,
    otherRollout: false,
    environment: "free",
    schedule: { crons: [] },
    now: FIXTURE_NOW,
  };
}

describe("E: green, counts and transitions", () => {
  test("E1 proved path filtering and green CI count without treating mere absence as green", () => {
    const value = input(
      [
        firstGreen(),
        merged("a", { state: "settled", how: "unvalidated", at: at(-20) }),
        fork("b", { mainMarker: commit.sha }),
      ],
      "merge",
    );
    expect(planRolloutPhase(value).counts).toMatchObject({ green: 2, taking: 3, merged: 2 });
  });

  test("E2 running and unread settlements are neither red nor green", () => {
    const value = input(
      [
        merged("a", { state: "pending", why: "running" }),
        merged("b", { state: "held", reason: "not read", atLeast: true }),
      ],
      "merge",
    );
    expect(planRolloutPhase(value)).toMatchObject({
      counts: { green: 0, merged: 2 },
      stops: [],
      finished: false,
    });
  });

  test("E3 a green run on a reverted fork cannot satisfy a predecessor", () => {
    const value = input([firstGreen(), merged("a", undefined, "older"), mergeFork("b")], "merge", [
      "a",
      "b",
    ]);
    patchFork(value, "a", { nextSync: "stage" });
    value.model.ordering = [{ service: "b", after: ["a"] }];
    expect(planRolloutPhase(value).counts.green).toBe(1);
    expect(reason(value, "b")).toEqual({ code: "order", forks: ["a"] });
  });

  test.each([
    { prsRead: false },
    { mainMarker: undefined },
    { past: undefined },
    { nextSync: "stale" as const },
    { nextSync: "unknown" as const },
  ])("D3 a lost read outside the phase does not end one about to send: %o", (lost) => {
    const undeployed = (f: RolloutFork) => ({ ...f, borrow: noBorrow });
    for (const kind of ["deliver", "merge"] as const) {
      const waiting =
        kind === "merge"
          ? mergeFork("a", { reviewDecision: "REVIEW_REQUIRED", mergeState: "BLOCKED" })
          : fork("a", { pr: pr("a", { headMarker: "older" }) });
      const take = (s: string) => (kind === "merge" ? mergeFork(s) : fork(s));
      const value = input(
        [waiting, take("b"), take("c"), fork("d", { nextSync: "nothing" })].map(undeployed),
        kind,
        ["a", "b", "c"],
        5,
      );
      expect(sends(value)).toEqual(["b", "c"]);
      patchFork(value, "d", lost);
      expect(planRolloutPhase(value)).toMatchObject({ send: [], finished: false });
    }
  });

  test.each([{ past: undefined }, { prsRead: false }])(
    "D3 a held fork's lost read does not make a proved change deploy: %o",
    (lost) => {
      const waiting = { reviewDecision: "REVIEW_REQUIRED", mergeState: "BLOCKED" } as const;
      const value = input(
        [red("held"), mergeFork("first", waiting), mergeFork("next")].map((f) => ({
          ...f,
          borrow: noBorrow,
        })),
        "merge",
        ["first", "next"],
      );
      const stop = planRolloutPhase(value).stops[0];
      if (!stop) throw new Error("expected a main stop");
      value.phase.held = [{ service: "held", stopId: stop.id }];
      expect(sends(value)).toEqual(["next"]);
      patchFork(value, "held", lost);
      expect(planRolloutPhase(value)).toMatchObject({ finished: false });
      expect(sends(value)).toEqual(["next"]);
    },
  );

  test.each<[string, Partial<ForkEvidence>]>([
    ["its repository read cut", { prsRead: false, openRead: true }],
    ["its open pull requests cut", { prsRead: false }],
    ["its next sync stale", { nextSync: "stale" }],
    ["its next sync not read", { nextSync: "unknown" }],
  ])("a settled merge is done with %s, sent by the app or by hand", (_name, cut) => {
    for (const state of [undefined, "sent", "applied"] as const) {
      const value = input([merged("a"), mergeFork("b")], "merge");
      if (state) value.phase.ledger = { ...value.phase.ledger, a: { state } };
      patchFork(value, "a", cut);
      const plan = planRolloutPhase(value);
      expect(plan.send.map(({ service }) => service)).toEqual(["b"]);
      expect(plan).toMatchObject({ unread: [], holds: [], counts: { green: 1, taking: 2 } });
    }
  });

  test("a merge still in CI on main keeps its place in the count while its repository is cut", () => {
    const value = input(
      [merged("a", { state: "pending", why: "running" }), mergeFork("b")],
      "merge",
    );
    patchFork(value, "a", { prsRead: false });
    expect(planRolloutPhase(value)).toMatchObject({
      send: [],
      unread: [],
      mergeBatch: ["a"],
      holds: [],
      counts: { taking: 2, merged: 1 },
    });
  });

  const review = pr("a", { reviewDecision: "REVIEW_REQUIRED", mergeState: "BLOCKED" });
  test.each<[string, RolloutFork, Partial<ForkEvidence>, string, string]>([
    ["reverted", merged("a", undefined, "older"), { nextSync: "stage" }, "reverted", "main"],
    [
      "reverted, its next sync stale",
      merged("a", undefined, "older"),
      { nextSync: "stale" },
      "reverted",
      "main",
    ],
    ["with main's marker not read", merged("a"), { mainMarker: undefined }, "marker", "fork"],
    [
      "with main's marker off osdu-spi's line",
      merged("a"),
      { mainMarker: "own" },
      "marker",
      "fork",
    ],
    ["with its past pull requests not read", merged("a"), { past: undefined }, "history", "fork"],
    [
      "with its main runs not read",
      merged("a", { state: "held", reason: "main runs not read" }),
      {},
      "main",
      "fork",
    ],
    [
      "not merged, in review, its marker not read",
      fork("a", { pr: review }),
      { mainMarker: undefined },
      "marker",
      "fork",
    ],
    [
      "not merged, in review, its past not read",
      fork("a", { pr: review }),
      { past: undefined },
      "history",
      "fork",
    ],
  ])(
    "a fork %s holds the merges, says why and reaches the read limit",
    (_name, held, lost, why, wait) => {
      const value = input([firstGreen(), held, mergeFork("b")], "merge", ["b"]);
      patchFork(value, "a", lost);
      for (const newerTarget of [false, true]) {
        if (newerTarget) {
          value.model.target = { ...value.model.target, ...newer };
          value.phase.newer = "finish-first";
        }
        const plan = planRolloutPhase(value);
        expect(plan).toMatchObject({
          send: [],
          finished: false,
          mergeBatch: ["a"],
          holds: [{ service: "a", why }],
          counts: { green: 1 },
        });
        const step = why === "reverted" ? ("reverted" as const) : ("read" as const);
        const id = `${repo("a")}:${step}:${wait}`;
        expect(plan.waits).toContainEqual(expect.objectContaining({ id, step }));
        const limits = [{ ...target("a"), id: `${id}:1`, step, deadline: at(-1) }];
        const stopped = planRolloutPhase({ ...value, phase: { ...value.phase, limits } });
        expect(stopped.stops).toMatchObject([{ service: "a", code: "step-limit" }]);
      }
    },
  );

  test("a reverted fork with a new pull request on the commit can be merged again", () => {
    const value = input([firstGreen(), merged("a", undefined, "older")], "merge", ["a"]);
    patchFork(value, "a", { nextSync: "stage", pr: pr("a", { number: 40 }) });
    value.phase = {
      ...value.phase,
      targets: [{ ...mergeTarget("a"), number: 40 }],
    } as typeof value.phase;
    expect(sends(value)).toEqual(["a"]);
  });

  test("a new pull request on the commit puts a reverted fork back, whatever else of the fork was cut", () => {
    const whole = { prsRead: true, openRead: true, repoRead: true };
    for (const [pull, back] of [
      [pr("a", { number: 40 }), true],
      [pr("a", { number: 40, headMarker: newer.sha }), false],
    ] as const)
      for (const later of [false, true])
        for (const read of [whole, { ...whole, prsRead: false }]) {
          if (!later && !back) continue;
          const forks = [firstGreen(), merged("a", undefined, "older"), mergeFork("b")];
          const value = input(forks, "merge", ["b"]);
          patchFork(value, "a", { nextSync: "stage", pr: pull, ...read });
          if (later) {
            value.model.target = { ...value.model.target, ...newer };
            value.phase.newer = "finish-first";
          }
          const plan = planRolloutPhase(value);
          expect(plan).toMatchObject({
            reverted: back ? [] : ["a"],
            holds: back ? [] : [{ service: "a", why: "reverted" }],
            counts: { open: back ? 2 : 1 },
            finished: false,
          });
          expect(plan.counts.taking + plan.kept.length).toBe(3);
          expect(plan.send.map(({ service }) => service)).toEqual(back ? ["b"] : []);
        }
  });

  test("a reverted fork's new pull request is not merged while its pull requests were cut", () => {
    const forks = [firstGreen(), merged("a", undefined, "older")];
    const value = input(forks, "merge", ["a"]);
    value.phase.targets = [{ ...mergeTarget("a"), number: 40 }];
    const whole = { nextSync: "stage", pr: pr("a", { number: 40 }), repoRead: true } as const;
    patchFork(value, "a", { ...whole, openRead: true });
    expect(sends(value)).toEqual(["a"]);
    for (const openRead of [true, false]) {
      patchFork(value, "a", { prsRead: false, openRead });
      expect(planRolloutPhase(value)).toMatchObject({ send: [], holds: [], finished: false });
      expect(reason(value, "a")).toEqual({ code: "not-read", fact: "prs" });
    }
  });

  test("a merge that carried an older template commit is not a revert", () => {
    const value = input([firstGreen(), mergedOlder("a"), mergeFork("b")], "merge", ["b"]);
    patchFork(value, "a", { nextSync: "stage" });
    expect(planRolloutPhase(value)).toMatchObject({ holds: [], mergeBatch: [] });
    expect(sends(value)).toEqual(["b"]);
  });

  test("a named fork's cut read holds the others only when it may hide a failed check", () => {
    const pending = pr("a").checks.map((c) => ({ ...c, status: "IN_PROGRESS" }));
    const failed = pr("a").checks.map((c) => ({ ...c, conclusion: "FAILURE" }));
    for (const [checks, extra, expected] of [
      [pr("a").checks, {}, ["b"]],
      [pending, {}, ["b"]],
      [failed, {}, []],
      [pr("a").checks, { checksCut: true }, []],
      [[], {}, []],
    ] as const) {
      const value = input([firstGreen(), mergeFork("a"), mergeFork("b")], "merge", ["a", "b"]);
      patchFork(value, "a", {
        pr: pr("a", { checks: [...checks], ...extra }),
        prsRead: false,
        openRead: true,
      });
      expect(sends(value)).toEqual(expected);
      patchFork(value, "a", { openRead: false });
      expect(sends(value)).toEqual([]);
    }
  });

  test("a cut read lets the others go only on the checks of the pull request it may merge", () => {
    for (const over of [{ number: 32 }, { headSha: "head-newer" }, { number: 32, headSha: "x" }]) {
      const value = input([firstGreen(), mergeFork("a"), mergeFork("b")], "merge", ["a", "b"]);
      patchFork(value, "a", { pr: pr("a", over), prsRead: false, openRead: true });
      expect(planRolloutPhase(value)).toMatchObject({
        send: [],
        gate: { code: "not-read", fact: "checks" },
        waits: [{ service: "a", step: "read" }],
      });
    }
  });

  test("a whole open list with no template pull request on it hides nothing, whatever else was cut", () => {
    for (const kind of ["deliver", "merge"] as const) {
      const value = input(
        [firstGreen(), fork("a"), kind === "merge" ? mergeFork("b") : fork("b")],
        kind,
        ["a", "b"],
        3,
      );
      patchFork(value, "a", { prsRead: false, openRead: true, repoRead: true });
      const plan = planRolloutPhase(value);
      expect(plan.send.map(({ service }) => service)).toEqual(["b"]);
      expect(plan).toMatchObject({ unread: [], holds: [], counts: { taking: 3 } });
      expect(reason(value, "a")).toEqual({ code: "not-read", fact: "prs" });
      expect(plan.waits).toContainEqual(expect.objectContaining({ service: "a", step: "read" }));
      patchFork(value, "a", { openRead: false });
      expect(sends(value)).toEqual([]);
    }
  });

  const unproved: [string, Partial<ForkEvidence>][] = [
    ["marker", { mainMarker: undefined }],
    ["history", { past: undefined }],
    ["main", { latestSettlement: { state: "held", reason: "main runs not read" } }],
  ];
  test.each(unproved)(
    "Deliver waits for a fork whose %s is not read, and names it",
    (why, lost) => {
      for (const held of [merged("a"), fork("a")]) {
        if (why === "main" && !held.settle) continue;
        delete held.settle;
        const value = input([firstGreen(), held, fork("b")], "deliver", ["b"]);
        patchFork(value, "a", lost);
        const plan = planRolloutPhase(value);
        expect(plan).toMatchObject({
          send: [],
          gate: undefined,
          finished: false,
          holds: [{ service: "a", why }],
          waits: [{ service: "a", step: "read" }],
          waitsOn: [{ service: "a", stage: false }],
        });
        expect(plan.waits[0]?.fact?.toLowerCase()).toBe(`${plan.holds[0]?.words.toLowerCase()}.`);
        value.phase.held = [{ service: "a", stopId: "acknowledged" }];
        expect(sends(value)).toEqual(["b"]);
      }
    },
  );

  test("a revert holds Deliver only where a fork it will not deliver to comes first", () => {
    const back = () => {
      const value = merged("a", undefined, "older");
      if (value.phaseEvidence) value.phaseEvidence.nextSync = "stage";
      return value;
    };
    expect(sends(input([firstGreen(), back(), fork("b")], "deliver", ["b"]))).toEqual(["b"]);
    const repaired = planRolloutPhase(input([back(), fork("b")], "deliver", ["a", "b"]));
    expect(repaired).toMatchObject({ send: [{ service: "a" }], holds: [], waits: [] });
    const ordered = input([firstGreen(), back(), fork("b"), fork("c")], "deliver", ["b"]);
    ordered.model.ordering = [{ service: "b", after: ["a"] }];
    for (const value of [input([back(), fork("b")], "deliver", ["b"]), ordered]) {
      const plan = planRolloutPhase(value);
      expect(plan).toMatchObject({
        send: [],
        finished: false,
        reverted: ["a"],
        holds: [{ service: "a", why: "reverted" }],
        waits: [{ service: "a", step: "reverted" }],
      });
      const limits = plan.waits.map(({ since: _, ...wait }) => ({ ...wait, deadline: at(-1) }));
      expect(planRolloutPhase({ ...value, phase: { ...value.phase, limits } }).stops).toMatchObject(
        [{ service: "a", code: "step-limit", step: "reverted" }],
      );
    }
    ordered.phase.targets = [target("b"), target("c")];
    ordered.phase.ledger = { b: { state: "pending" }, c: { state: "pending" } };
    expect(sends(ordered)).toEqual(["c"]);
  });

  test("a merge phase stays active while a reverted fork it names blocks what is left", () => {
    const value = input([firstGreen(), merged("a", undefined, "older"), mergeFork("b")], "merge", [
      "a",
      "b",
    ]);
    value.phase.ledger = { ...value.phase.ledger, a: { state: "applied" } };
    value.model.ordering = [{ service: "b", after: ["a"] }];
    patchFork(value, "a", { nextSync: "stage" });
    const plan = planRolloutPhase(value);
    expect(plan).toMatchObject({ send: [], finished: false, word: "merging" });
    expect(plan.waits).toContainEqual(expect.objectContaining({ service: "a", step: "reverted" }));
    value.phase.held = [{ service: "a", stopId: "acknowledged" }];
    expect(planRolloutPhase(value).finished).toBe(true);
  });

  test("a fork not read stays in the total by its marker or its open pull request", () => {
    const past = { past: undefined };
    const kept = (held: RolloutFork, lost: Partial<ForkEvidence>, later = false) => {
      const value = input([firstGreen(), held, mergeFork("b")], "merge", ["b"]);
      if (later) value.model.target = { ...value.model.target, ...newer };
      patchFork(value, "a", { repoRead: true, ...lost });
      const plan = planRolloutPhase(value);
      expect(plan.unread).toEqual(["a"]);
      return plan.kept;
    };
    expect(kept(merged("a"), past)).toEqual(["a"]);
    expect(kept(mergeFork("a"), past)).toEqual(["a"]);
    const cut = { prsRead: false, openRead: false, mainMarker: undefined };
    expect(kept(mergeFork("a"), cut)).toEqual(["a"]);
    expect(kept(mergeFork("a"), { ...cut, repoRead: false })).toEqual([]);
    expect(kept(merged("a"), { mainMarker: undefined })).toEqual([]);
    expect(kept(fork("a", { pr: pr("a", { headMarker: "older" }) }), past)).toEqual([]);
    for (const lost of [past, { prsRead: false }]) {
      expect(kept(mergeFork("a"), lost, true)).toEqual(["a"]);
      expect(kept(mergeFork("a", { headMarker: newer.sha }), lost, true)).toEqual([]);
    }
  });

  test("a fork whose open pull requests were cut is charged a lane, and reaches the read limit when that is the last", () => {
    const value = input([merged("first"), merged("a"), mergeFork("b")], "merge", ["b"], 3);
    const load = value.model.phaseEvidence?.laneLoad;
    if (!load) throw new Error("missing lane evidence");
    load.cut = ["a"];
    load.inflight = [busy("x")];
    expect(planRolloutPhase(value)).toMatchObject({ send: [{ service: "b" }], waits: [] });
    load.inflight = [busy("x"), busy("y")];
    const plan = planRolloutPhase(value);
    expect(plan).toMatchObject({ send: [], finished: false, counts: { green: 2 } });
    expect(reason(value, "b")).toEqual({ code: "room" });
    expect(plan.waits).toEqual([expect.objectContaining({ service: "a", step: "read" })]);
    delete load.cut;
    expect(sends(value)).toEqual(["b"]);
    load.cut = ["a"];
    load.inflight = [busy("x"), busy("y"), busy("z")];
    expect(planRolloutPhase(value)).toMatchObject({ send: [], waits: [] });
    value.model.forks = value.model.forks.map((f) => ({ ...f, borrow: noBorrow }));
    expect(sends(value)).toEqual(["b"]);
  });

  test("E4 a fork on the commit with nothing to take and no template merge takes no part", () => {
    const current = () => placed("current", headGreen);
    const value = input([current(), mergeFork("b"), mergeFork("c")], "merge", ["b", "c"]);
    expect(sends(value)).toEqual(["b"]);
    const done = input([current(), merged("b"), merged("c")], "merge", ["b", "c"]);
    done.phase.ledger = { b: { state: "sent" }, c: { state: "sent" } };
    expect(planRolloutPhase(done).word).toBe("done");
  });

  test.each(["deliver", "merge"] as const)(
    "C3 a fork with nothing to take that merged an older template does not block %s after it",
    (kind) => {
      const value = input(
        [firstGreen(), mergedOlder("a"), kind === "deliver" ? fork("b") : mergeFork("b")],
        kind,
        ["b"],
      );
      value.model.ordering = [{ service: "b", after: ["a"] }];
      expect(sends(value)).toEqual(["b"]);
    },
  );

  test("E4 nothing to take and staged current do not count until a PR carries the commit", () => {
    const value = input([
      fork("a", { nextSync: "nothing" }),
      placed("b", headGreen, { nextSync: "stage" }),
      firstGreen(),
    ]);
    expect(planRolloutPhase(value).counts).toMatchObject({ taking: 1, green: 1, open: 0 });
    patchFork(value, "b", { pr: pr("b") });
    expect(planRolloutPhase(value).counts).toMatchObject({
      taking: 2,
      green: 1,
      open: 1,
      approved: 1,
    });
    const merge = input(
      [firstGreen(), fork("b", { mainMarker: commit.sha, nextSync: "rewrite", pr: pr("b") })],
      "merge",
      ["b"],
    );
    expect(sends(merge)).toEqual(["b"]);
  });

  test("E5 every participating fork green ends the rollout", () => {
    const value = input([merged("a"), merged("b")], "merge");
    expect(planRolloutPhase(value)).toMatchObject({ word: "done", finished: true, send: [] });
  });

  test.each([
    { fact: "PR", fork: mergeFork("a"), word: "reviews", counts: { green: 0, namedOpen: 1 } },
    { fact: "main", fork: merged("a"), word: "done", counts: { green: 1, namedMerged: 1 } },
  ])("E5 only named delivery stays open even with a green $fact", ({ fork, word, counts }) => {
    const value = input([fork], "deliver", ["a"], 1);
    value.phase.ledger = { a: { state: "sent" } };
    expect(planRolloutPhase(value)).toMatchObject({
      word: "delivering",
      finished: false,
      send: [],
      counts,
    });
    value.phase.ledger = { a: { state: "applied" } };
    expect(planRolloutPhase(value)).toMatchObject({ word, finished: true, send: [], counts });
  });

  test("E4 a behind fork that would take nothing is out despite an older campaign merge", () => {
    const value = input([mergedOlder("a"), fork("b")]);
    expect(planRolloutPhase(value).counts.taking).toBe(1);
    expect(reason(value, "a")).toEqual({ code: "nothing-to-take" });
    expect(sends(value)).toEqual(["b"]);
  });

  test("Finish first completes the old merge, then a new Deliver sends each fork that takes the change", () => {
    const none = fork("none", { nextSync: "nothing" });
    const old = input([none, mergeFork("a"), mergeFork("b"), mergeFork("c")], "merge", [
      "a",
      "b",
      "c",
    ]);
    expect(sends(old)).toEqual(["a"]);
    old.phase.ledger = { ...old.phase.ledger, a: { state: "sent" } };
    old.model.forks[1] = merged("a");
    old.model.target = newer;
    expect(sends(old)).toEqual([]);
    old.phase.newer = "finish-first";
    expect(planRolloutPhase(old).send).toEqual([mergeTarget("b"), mergeTarget("c")]);
    old.model.forks[2] = merged("b");
    old.model.forks[3] = merged("c");
    old.phase.ledger = { ...old.phase.ledger, b: { state: "sent" }, c: { state: "sent" } };
    expect(planRolloutPhase(old)).toMatchObject({
      finished: false,
      gate: { code: "newer-commit", sha: newer.sha },
    });

    const delivery = input([none, ...old.model.forks.slice(1)]);
    delivery.model.target = newer;
    delivery.phase.commit = newer;
    for (const service of ["a", "b", "c"]) patchFork(delivery, service, { nextSync: "stage" });
    expect(sends(delivery)).toEqual(["a"]);
    delivery.phase.ledger = { ...delivery.phase.ledger, a: { state: "applied" } };
    patchFork(delivery, "a", { pr: pr("a", { headMarker: newer.sha }) });
    expect(sends(delivery)).toEqual(["b", "c"]);
    expect(reason(delivery, "none")).toEqual({ code: "nothing-to-take" });
  });

  test.each(["mainMarker", "past", "settlement"] as const)(
    "E6 a sent merge losing %s keeps a dependent alive",
    (fact) => {
      const a = merged("a");
      const value = input([a, mergeFork("b")], "merge");
      value.phase.ledger = { ...value.phase.ledger, a: { state: "sent" } };
      expect(sends(value)).toEqual(["b"]);
      if (fact === "settlement") {
        a.settle = { state: "held", reason: "not read" };
        patchFork(value, "a", { latestSettlement: a.settle });
      } else {
        patchFork(value, "a", { [fact]: undefined });
      }
      expect(planRolloutPhase(value)).toMatchObject({ send: [], finished: false });
    },
  );

  test("E6 an applied delivery whose PR marker was not read stays alive", () => {
    const value = input([mergeFork("a", { headMarker: undefined })]);
    value.phase.ledger = { a: { state: "applied" } };
    expect(planRolloutPhase(value)).toMatchObject({ send: [], finished: false });
  });

  test("E6 an unread root keeps its dependants alive; only permanent blockers finish a phase", () => {
    const value = input(
      [firstGreen(), mergeFork("a", { headMarker: undefined }), mergeFork("b"), mergeFork("c")],
      "merge",
      ["a", "b", "c"],
    );
    value.model.ordering = [
      { service: "b", after: ["a"] },
      { service: "c", after: ["b"] },
    ];
    expect(planRolloutPhase(value)).toMatchObject({ word: "merging", finished: false, send: [] });
    patchFork(value, "a", { pr: pr("a", { reviewDecision: "CHANGES_REQUESTED" }) });
    expect(planRolloutPhase(value)).toMatchObject({ word: "reviews", finished: true, send: [] });
  });

  test("E6 a named fork waiting on an unnamed merge stays alive until it settles", () => {
    const value = input(
      [merged("a", { state: "pending", why: "running" }), mergeFork("b")],
      "merge",
      ["b"],
    );
    value.model.ordering = [{ service: "b", after: ["a"] }];
    expect(reason(value, "b")).toEqual({ code: "order", forks: ["a"] });
    expect(planRolloutPhase(value).finished).toBe(false);
    value.model.forks[0] = merged("a");
    expect(sends(value)).toEqual(["b"]);
  });

  test("E7 finished with only held forks or their dependants left reads Held, then Reviews after a fix", () => {
    const value = input([red("a"), mergeFork("b"), merged("c")], "merge", ["b"]);
    const [stop] = planRolloutPhase(value).stops;
    if (!stop) throw new Error("expected main stop");
    value.phase.held = [{ service: "a", stopId: stop.id }];
    value.model.ordering = [{ service: "b", after: ["a"] }];
    expect(planRolloutPhase(value)).toMatchObject({ word: "held", finished: true, send: [] });
    value.phase.state = "finished";
    value.model.forks[0] = merged("a");
    expect(planRolloutPhase(value)).toMatchObject({ word: "reviews", finished: true, send: [] });
  });

  type Scenario = ReturnType<typeof input>;

  function scenarios() {
    let seed = 0x51_2026;
    const next = (max: number) => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % max;
    };
    const values: Scenario[] = [
      input(
        [firstGreen(), mergeFork("a", unstablePr("a")), mergeFork("b")],
        "merge",
        ["a", "b"],
        1,
      ),
    ];
    for (let i = 0; i < 24; i++) {
      const kind = i % 2 === 0 ? "deliver" : "merge";
      const names = ["a", "b", "c"];
      const generated = names.map((s) =>
        kind === "deliver" ? fork(s) : mergeFork(s, next(3) === 0 ? undefined : unstablePr(s)),
      );
      const value = input([firstGreen(), ...generated, mergeFork("outside")], kind, names, next(4));
      const load = value.model.phaseEvidence?.laneLoad;
      if (!load) throw new Error("missing generated lane evidence");
      if (next(3) === 0) load.inflight.push(busy("external-run"));
      if (next(3) === 0) load.claims = [busy("external-claim")];
      if (next(3) === 0) value.model.ordering.push({ service: "c", after: ["b"] });
      if (next(3) === 0) {
        const state = (["sent", "applied", "failed", "unknown"] as const)[i % 4];
        if (!state) throw new Error("missing generated ledger state");
        value.phase.ledger = {
          ...value.phase.ledger,
          c: state === "unknown" ? { state, sentAt: at(-3) } : { state },
        };
      }
      if (next(3) === 0 && kind === "merge") patchFork(value, "a", { autoMerge: true });
      if (next(3) === 0 && kind === "merge")
        patchFork(value, "b", { pr: pr("b", { mergeState: "BEHIND" }) });
      if (next(3) === 0 && kind === "deliver") patchFork(value, "a", { sync: "active" });
      if (next(4) === 0) for (const f of value.model.forks) f.borrow = noBorrow;
      if (next(3) === 0) {
        value.schedule = {
          crons: ["0 8 * * *"],
          currentReadAt: at(0),
          read: {
            at: at(0),
            forks: Object.fromEntries(
              names.map((s) => [
                repo(s),
                {
                  repo: repo(s),
                  readAt: at(0),
                  slot: "2026-12-20T08:00:00.000Z",
                  scheduledRun: "ended",
                  checksEnded: true,
                },
              ]),
            ),
          },
        };
      }
      values.push(value);
    }
    for (const kind of ["deliver", "merge"] as const) {
      for (const namedFirst of [true, false]) {
        for (const noDeploy of [true, false]) {
          const value = input(
            [
              fork("staged", { mainMarker: commit.sha, nextSync: "stage" }),
              fork("nothing", { nextSync: "nothing" }),
              firstGreen(),
              ...(kind === "deliver" ? [fork("a"), fork("b")] : [mergeFork("a"), mergeFork("b")]),
            ],
            kind,
            namedFirst ? ["first", "a", "b"] : ["a", "b"],
          );
          if (namedFirst) value.phase.ledger = { ...value.phase.ledger, first: { state: "sent" } };
          if (noDeploy) for (const f of value.model.forks) f.borrow = noBorrow;
          values.push(value);
        }
      }
    }
    for (const state of ["sent", "applied", "failed", "unknown"] as const) {
      const value = input([firstGreen(), fork("a"), fork("b")], "deliver", ["a", "b"], 2);
      value.phase.ledger = {
        ...value.phase.ledger,
        a: state === "unknown" ? { state, sentAt: at(-2) } : { state },
      };
      values.push(value);
    }
    return values;
  }

  type Loss = readonly [string, (value: Scenario) => void];

  function copy<T>(value: T): T {
    if (Array.isArray(value)) return value.map(copy) as T;
    if (value === null || typeof value !== "object" || value instanceof Date) return value;
    const result = {} as T;
    for (const key in value) result[key] = copy(value[key]);
    return result;
  }

  function losses(value: Scenario): Loss[] {
    const fleet: Loss[] = [
      [
        "target",
        (v) => {
          v.targetRead = false;
        },
      ],
      [
        "environment",
        (v) => {
          v.environment = "not-read";
        },
      ],
      [
        "other rollout",
        (v) => {
          v.otherRollout = "not-read";
        },
      ],
      [
        "cron",
        (v) => {
          v.schedule.crons = undefined;
        },
      ],
      [
        "scheduled read",
        (v) => {
          v.schedule.read = undefined;
        },
      ],
      [
        "scheduled current read",
        (v) => {
          v.schedule.currentReadAt = undefined;
        },
      ],
      [
        "history",
        (v) => {
          if (v.model.phaseEvidence) v.model.phaseEvidence.history = [];
        },
      ],
      [
        "ahead",
        (v) => {
          if (v.model.phaseEvidence) v.model.phaseEvidence.ahead = {};
        },
      ],
      [
        "lane evidence",
        (v) => {
          if (v.model.phaseEvidence) v.model.phaseEvidence.laneLoad.unread = "not read";
        },
      ],
      [
        "fleet evidence",
        (v) => {
          v.model.phaseEvidence = undefined;
        },
      ],
    ];
    for (const { service } of value.phase.targets) {
      fleet.push([
        `${service}: ledger`,
        (v) => {
          v.phase.ledger = { ...v.phase.ledger, [service]: undefined };
        },
      ]);
      for (const field of ["readAt", "slot", "scheduledRun", "checksEnded"] as const) {
        fleet.push([
          `${service}: scheduled ${field}`,
          (v) => {
            const row = v.schedule.read?.forks[repo(service)];
            if (row)
              Object.assign(row, {
                [field]: { readAt: null, slot: null, scheduledRun: "not read", checksEnded: false }[
                  field
                ],
              });
          },
        ]);
      }
    }
    for (const f of value.model.forks) {
      const { service } = f;
      for (const [field, patch] of Object.entries({
        mainMarker: { mainMarker: undefined },
        prs: { prsRead: false, openRead: false },
        autoMerge: { autoMerge: undefined },
        sync: { sync: "not-read" },
        past: { past: undefined },
        nextSync: { nextSync: "unknown" },
        latestMerge: { latestMerge: undefined, latestSettlement: undefined },
      } satisfies Record<string, Partial<ForkEvidence>>)) {
        fleet.push([`${service}: ${field}`, (v) => patchFork(v, service, patch)]);
      }
      fleet.push(
        [
          `${service}: repository cut`,
          (v) => {
            const row = v.model.forks.find((item) => item.service === service)?.phaseEvidence;
            patchFork(v, service, { prsRead: false, openRead: row?.openRead !== false });
          },
        ],
        [
          `${service}: lanes cut`,
          (v) => {
            const load = v.model.phaseEvidence?.laneLoad;
            if (load) load.cut = [...new Set([...(load.cut ?? []), service])].sort();
          },
        ],
      );
      for (const [field, patch] of Object.entries({
        marker: { headMarker: undefined },
        checks: { checksCut: true },
        review: { reviewDecision: undefined },
        draft: { draftUnread: true },
        mergeability: { mergeState: undefined },
      } satisfies Record<string, Partial<PrFact>>)) {
        fleet.push([
          `${service}: PR ${field}`,
          (v) => {
            const known = v.model.forks.find((item) => item.service === service)?.phaseEvidence?.pr;
            if (known) patchFork(v, service, { pr: { ...known, ...patch } });
          },
        ]);
      }
      fleet.push([
        `${service}: settlement`,
        (v) => {
          const row = v.model.forks.find((item) => item.service === service);
          if (row?.phaseEvidence?.latestMerge) {
            row.settle = { state: "held", reason: "not read" };
            row.phaseEvidence.latestSettlement = row.settle;
          }
        },
      ]);
      for (const side of ["pr", "merge"] as const) {
        // A held fork's positive proof is retained independently of its membership read.
        if (
          value.phase.held?.some((h) => h.service === service) &&
          f.borrow[side] &&
          f.borrow.proved[side]
        )
          continue;
        fleet.push([
          `${service}: borrow ${side}`,
          (v) => {
            const row = v.model.forks.find((item) => item.service === service);
            if (row)
              row.borrow = { ...row.borrow, proved: { ...row.borrow.proved, [side]: false } };
          },
        ]);
      }
    }
    return fleet;
  }

  describe("invariants (fixed seed)", () => {
    test("I1 only named targets can be sent, at most once and with their authorization", () => {
      for (const value of scenarios()) {
        const sent = planRolloutPhase(value).send;
        expect(sent.every((t) => value.phase.targets.some((named) => named === t))).toBe(true);
        expect(new Set(sent.map((t) => t.service)).size).toBe(sent.length);
      }
    });

    test("I2 deploying sends fit the room, including claims and work outside the phase", () => {
      for (const value of scenarios()) {
        if (value.model.forks.every((f) => !f.borrow.pr && !f.borrow.merge)) continue;
        const load = value.model.phaseEvidence?.laneLoad;
        if (!load || load.cap === null) throw new Error("expected bounded scenario");
        const knownBusy = load.inflight.length + (load.claims?.length ?? 0);
        expect(sends(value).length).toBeLessThanOrEqual(Math.max(0, load.cap - knownBusy));
      }
    });

    test("I3 sent, applied, failed, and unknown entries cannot send", () => {
      for (const value of scenarios()) {
        expect(sends(value).every((s) => value.phase.ledger[s]?.state === "pending")).toBe(true);
      }
    });

    test("I4 losing any one or pair of reads cannot add a send", () => {
      const generated = [...scenarios(), heldDeploy(provedDeploy), heldDeploy(noBorrow)];
      const admittedUnstable = generated.filter((value) =>
        sends(value).some((service) =>
          value.model.forks.some(
            (f) => f.service === service && f.phaseEvidence?.pr?.mergeState === "UNSTABLE",
          ),
        ),
      );
      expect(admittedUnstable.length).toBeGreaterThanOrEqual(4);
      for (const [index, original] of generated.entries()) {
        const base = planRolloutPhase(original);
        const initial = new Set(base.send.map((t) => t.service));
        const mutations = losses(original).flatMap(([label, lose]) => {
          const one = copy(original);
          lose(one);
          // A loss that changes nothing here pairs into a single loss, checked on its own.
          if (isDeepStrictEqual(one, original)) return [];
          const plan = planRolloutPhase(one);
          const remaining = plan.send.map((t) => t.service);
          if (remaining.some((s) => !initial.has(s)))
            throw new Error(
              `scenario ${index}, ${label}: ${remaining} not a subset of ${[...initial]}`,
            );
          if (
            !base.finished &&
            plan.finished &&
            !plan.waiting.some(({ reason }) =>
              ["needs-approval", "approval-dismissed", "changes-requested"].includes(reason.code),
            )
          )
            throw new Error(`scenario ${index}, ${label}: read loss finished an open phase`);
          return [{ label, lose, one, allowed: new Set(remaining) }];
        });
        for (const [i, { label, one, allowed }] of mutations.entries()) {
          for (const { label: otherLabel, lose: other, allowed: allowedReverse } of mutations.slice(
            i + 1,
          )) {
            const two = copy(one);
            other(two);
            const result = sends(two);
            if (result.some((s) => !allowed.has(s)))
              throw new Error(
                `scenario ${index}, ${label} + ${otherLabel}: ${result} not a subset of ${[...allowed]}`,
              );
            if (result.some((s) => !allowedReverse.has(s)))
              throw new Error(
                `scenario ${index}, ${otherLabel} + ${label}: ${result} not a subset of ${[...allowedReverse]}`,
              );
          }
        }
      }
    });

    test("I4 what main's head says only takes sends away", () => {
      const heads: (Settlement | undefined)[] = [
        undefined,
        { state: "held", reason: "expected main run absent" },
        { state: "pending", why: "running", run: run("x", { status: "in_progress" }) },
        { state: "red", run: run("x") },
      ];
      let taken = 0;
      for (const original of scenarios())
        for (const { service } of original.model.forks)
          for (const stopped of [false, true]) {
            const value = copy(original);
            // Only the read of main's head differs from here on; green leaves the fork as it was judged before.
            patchFork(value, service, {
              mainMarker: commit.sha,
              past: [],
              latestMerge: undefined,
              latestSettlement: undefined,
              headSettlement: headGreen,
            });
            const fact = value.model.forks.find((f) => f.service === service);
            delete fact?.settle;
            if (stopped) value.phase.held = [...(value.phase.held ?? []), { service, stopId: "x" }];
            const allowed = sends(value);
            for (const headSettlement of heads) {
              patchFork(value, service, { headSettlement });
              const left = sends(value);
              expect(allowed).toEqual(expect.arrayContaining(left));
              if (left.length < allowed.length) taken++;
            }
          }
      expect(taken).toBeGreaterThan(20);
    });

    test("I5 a finished phase never reopens even when the next fresh read makes a target eligible", () => {
      for (const value of scenarios()) {
        value.phase.state = "finished";
        expect(sends(value)).toEqual([]);
        expect(planRolloutPhase(value).finished).toBe(true);
      }
    });
  });

  test("E8 a partial completed merge returns to Reviews and retains the review counts", () => {
    const value = input(
      [merged("a"), mergeFork("b", { reviewDecision: "REVIEW_REQUIRED" })],
      "merge",
      ["a"],
    );
    expect(planRolloutPhase(value)).toMatchObject({
      word: "reviews",
      finished: true,
      counts: {
        taking: 2,
        green: 1,
        open: 1,
        toReview: 1,
        merged: 1,
        named: 1,
      },
    });
  });

  test("E9 ended beats done; done beats paused; stopped beats paused", () => {
    const value = input([merged("a")], "merge");
    value.phase.state = "paused";
    expect(planRolloutPhase(value).word).toBe("done");
    value.phase.state = "ended";
    expect(planRolloutPhase(value).word).toBe("ended");
    value.phase.state = "paused";
    value.model.forks[0] = red("a");
    expect(planRolloutPhase(value).word).toBe("stopped");
  });

  test("an unapproved phase reads done when the fleet is green", () => {
    const value = input([merged("a")], "merge");
    value.phase.state = "not-approved";
    expect(planRolloutPhase(value)).toMatchObject({
      word: "done",
      finished: false,
      send: [],
    });
  });

  test("an unapproved phase reads not started even when a fork stopped", () => {
    const value = input([red("a")], "merge");
    value.phase.state = "not-approved";
    expect(planRolloutPhase(value)).toMatchObject({
      word: "not-started",
      finished: false,
      send: [],
      stops: [{ code: "main-failed" }],
    });
  });
});

describe("order the start card names", () => {
  const deploysBorrow = { ...noBorrow, pr: true } as const;
  const ordered = (
    forks: RolloutFork[],
    services: string[],
    ordering: RolloutModel["ordering"],
  ) => {
    const value = input(forks, "deliver", services, 3);
    value.model.ordering = ordering;
    return value;
  };

  test("names the first fork, the cap and only the edges that still hold a covered fork back", () => {
    const forks = ["a", "b", "c"].map((s) => fork(s, {}, deploysBorrow));
    const value = ordered(
      forks,
      ["a", "b", "c"],
      [
        { service: "c", after: ["b", "outside"] },
        { service: "b", after: ["a"] },
      ],
    );
    expect(planRolloutPhase(value).order).toEqual({
      deploys: true,
      first: "a",
      cap: 3,
      after: [
        { service: "b", after: ["a"] },
        { service: "c", after: ["b"] },
      ],
      outside: [{ service: "c", after: ["outside"] }],
    });
    value.model.forks = [merged("a"), ...forks.slice(1)];
    expect(planRolloutPhase(value).order).toMatchObject({
      after: [{ service: "c", after: ["b"] }],
    });
    expect(planRolloutPhase(value).order).not.toHaveProperty("first");
  });

  test("names a first fork outside the card only as what each covered fork waits for", () => {
    const forks = ["a", "b", "c"].map((s) => fork(s, {}, deploysBorrow));
    expect(planRolloutPhase(ordered(forks, ["b", "c"], [])).order).toEqual({
      deploys: true,
      cap: 3,
      after: [],
      outside: [
        { service: "b", after: ["a"] },
        { service: "c", after: ["a"] },
      ],
    });
  });

  test("keeps order edges but no first fork or cap when the change is proved not to deploy", () => {
    const forks = ["a", "b", "c"].map((s) => fork(s, {}, noBorrow));
    const value = ordered(forks, ["a", "b", "c"], [{ service: "c", after: ["a"] }]);
    expect(planRolloutPhase(value).order).toEqual({
      deploys: false,
      cap: null,
      after: [{ service: "c", after: ["a"] }],
      outside: [],
    });
  });

  test("reads the order as not read while whether the change deploys is unproved", () => {
    const value = ordered([fork("a"), fork("b", {}, noBorrow)], ["a", "b"], []);
    expect(planRolloutPhase(value).order).toBe("not-read");
    value.model.forks = [fork("a", {}, deploysBorrow), fork("b")];
    expect(planRolloutPhase(value).order).toMatchObject({ deploys: true, first: "a" });
  });
});
