// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { fileURLToPath } from "node:url";
import { todayCounts } from "@spi-code/contracts";
import { describe, expect, test } from "vitest";

import { buildBriefing } from "../src/brief/index.js";
import { todayLines } from "../src/brief/lines.js";
import { rolloutMove, rolloutProjection, rolloutWords, verifyWait } from "../src/brief/rollout.js";
import { builtInFleet, fleetOf } from "../src/config.js";
import { createContext } from "../src/context.js";
import { emptyFacts, type Facts, type RunFact } from "../src/facts.js";
import { buildModel } from "../src/model/index.js";
import type { RolloutFork, RolloutModel } from "../src/model/rollout.js";
import type { Settlement } from "../src/model/settled.js";
import { heldBecause, heldGates } from "../src/model/template.js";
import { fixtureContext } from "./briefing-setup.js";
import sweep1106 from "./fixtures/upstream-1106.json";
import { heldFacts, job, merged, ready, settled } from "./flow-states.js";
import { FIXTURE_NOW, fixtureFacts, proveTemplateFacts } from "./harness.js";

const NOVEMBER_NOW = new Date("2026-11-06T14:02:00.133Z");
const NOVEMBER_CONTEXT = createContext({
  fleet: fleetOf(
    builtInFleet(fileURLToPath(new URL("./fixtures/upstream-services.json", import.meta.url))),
  ),
  clock: { now: () => NOVEMBER_NOW },
});

function novemberFacts(): Facts {
  return {
    ...emptyFacts(),
    ...(structuredClone(sweep1106) as unknown as Partial<Facts>),
  };
}

function sharedReviewPosition(facts: Facts): void {
  const marker = repo(facts, "legal").marker;
  if (!marker) throw new Error("fixture has a shared template marker");
  for (const fork of fixtureContext.fleet.forks) {
    const current = repo(facts, fork.id);
    if (current.prs.some(({ head }) => head.startsWith("template-sync/"))) {
      current.marker = marker;
    }
  }
}

function draftReviewPeer(facts: Facts): void {
  const legal = templatePr(facts, "legal");
  const schema = repo(facts, "schema");
  const pr = structuredClone(legal);
  pr.repo = schema.repo;
  pr.number += 1;
  pr.url = `https://github.com/${schema.repo}/pull/${pr.number}`;
  pr.reviewDecision = "APPROVED";
  pr.draft = true;
  schema.prs.push(pr);
  schema.openPrs = schema.prs.length;
  schema.marker = repo(facts, "legal").marker;
}

function novemberRollout(facts = novemberFacts(), proved = false): RolloutModel {
  const reads = proved ? proveTemplateFacts(facts) : undefined;
  const found = buildModel(facts, NOVEMBER_NOW, reads ? { reads } : {}, NOVEMBER_CONTEXT).rollout;
  if (!found) throw new Error("6 Nov fixture has a rollout");
  return found;
}

function exactMain(facts = settled(fixtureFacts())): Facts {
  const head = facts.github.data?.repos["Azure/osdu-spi"]?.head?.sha;
  if (!head) throw new Error("fixture has a template head");
  for (const repo of Object.values(facts.github.data?.repos ?? {})) {
    for (const pr of repo.prs) {
      if (pr.head.startsWith("template-sync/")) pr.headMarker = head;
    }
  }
  return facts;
}

function model(facts = exactMain()) {
  const reads = proveTemplateFacts(facts);
  return buildModel(facts, FIXTURE_NOW, { reads }, fixtureContext);
}

function rollout(facts = exactMain()): RolloutModel {
  const found = model(facts).rollout;
  if (!found) throw new Error("fixture has a rollout");
  return found;
}

function repo(facts: Facts, service: string) {
  const found = facts.github.data?.repos[`Azure/osdu-spi-${service}`];
  if (!found) throw new Error(`fixture has ${service}`);
  return found;
}

function templatePr(facts: Facts, service: string) {
  const pr = repo(facts, service).prs.find((candidate) =>
    candidate.head.startsWith("template-sync/"),
  );
  if (!pr) throw new Error(`${service} has a template-sync PR`);
  return pr;
}

function fork(r: RolloutModel, service: string): RolloutFork {
  const found = r.forks.find((candidate) => candidate.service === service);
  if (!found) throw new Error(`rollout has ${service}`);
  return found;
}

describe("template rollout stages and gates", () => {
  const noPr = (facts: Facts) => {
    const legal = repo(facts, "legal");
    legal.prs = legal.prs.filter((pr) => !pr.head.startsWith("template-sync/"));
  };
  test.each([
    ["merge", "merge", (facts: Facts) => ready(facts, "legal")],
    ["validation", "Sync Template", noPr],
    [
      "validation",
      "Sync Template",
      (facts: Facts) => {
        noPr(facts);
        delete repo(facts, "legal").marker;
      },
    ],
  ] as const)("a %s that waits says the lanes are full, or not read", (cell, what, change) => {
    const context = createContext({
      ...fixtureContext,
      rollout: { lanes: 1, ordering: [] },
    });
    const note = (runs: "full" | "unread") => {
      const facts = exactMain();
      change(facts);
      const other = facts.runs.data?.["Azure/osdu-spi-schema"]?.main[0];
      if (!other) throw new Error("fixture has a schema main run");
      other.status = "in_progress";
      delete other.conclusion;
      const reads = proveTemplateFacts(facts);
      if (runs === "unread") facts.runs = {};
      const found = buildModel(facts, FIXTURE_NOW, { reads }, context).rollout;
      if (!found) throw new Error("fixture has a rollout");
      return fork(found, "legal")[cell].note;
    };
    expect(note("full")).toBe(`${what} waits for a lane`);
    expect(note("unread")).toBe("lanes unknown until fork workflow runs are read");
  });

  test.each([
    ["rolling", "full"],
    ["rolling", "unread"],
    ["ready", "full"],
    ["ready", "unread"],
  ])("a %s rollout with its lanes %s waits, and syncs no fork", (phase, runs) => {
    const context = createContext({ ...fixtureContext, rollout: { lanes: 1, ordering: [] } });
    const facts = exactMain();
    if (phase === "rolling") noPr(facts);
    else
      for (const own of Object.values(facts.github.data?.repos ?? {}))
        own.prs = own.prs.filter((pr) => !pr.head.startsWith("template-sync/"));
    const other = facts.runs.data?.["Azure/osdu-spi-schema"]?.main[0];
    if (!other) throw new Error("fixture has a schema main run");
    other.status = "in_progress";
    delete other.conclusion;
    const reads = proveTemplateFacts(facts);
    if (runs === "unread") facts.runs = {};
    const found = buildModel(facts, FIXTURE_NOW, { reads }, context).rollout;
    if (!found) throw new Error("fixture has a rollout");
    const { headline, status } = rolloutMove(found);
    const unread = "lanes unknown until fork workflow runs are read";
    expect([found.phase, headline, status]).toEqual([
      phase,
      runs === "full" ? "Waiting for a lane (1 of 1 busy)" : `Waiting: ${unread}`,
      { n: 0, word: "waiting" },
    ]);
    if (phase === "rolling")
      expect(rolloutWords(found, FIXTURE_NOW, context).sub).toContain(
        runs === "full" ? "1 of 1 lanes busy" : unread,
      );
  });

  test.each([
    [
      "Deliver",
      "no PR",
      (facts: Facts) => {
        repo(facts, "legal").prs = repo(facts, "legal").prs.filter(
          (pr) => !pr.head.startsWith("template-sync/"),
        );
      },
    ],
    [
      "Not read",
      "a fork marker is not read",
      (facts: Facts) => {
        delete repo(facts, "legal").marker;
      },
    ],
    [
      "Review",
      "review is the only gate",
      (facts: Facts) => {
        ready(facts, "legal");
        templatePr(facts, "legal").reviewDecision = "REVIEW_REQUIRED";
      },
    ],
    [
      "Review",
      "an unread review decision stays gated when merge state is BLOCKED",
      (facts: Facts) => {
        ready(facts, "legal");
        const pr = templatePr(facts, "legal");
        delete pr.reviewDecision;
        pr.mergeState = "BLOCKED";
      },
    ],
    [
      "Review",
      "checks are running",
      (facts: Facts) => {
        ready(facts, "legal");
        templatePr(facts, "legal").reviewDecision = "REVIEW_REQUIRED";
        const check = templatePr(facts, "legal").checks[0];
        if (check) {
          check.status = "IN_PROGRESS";
          delete check.conclusion;
        }
      },
    ],
    ["Merge", "the carrying PR is approved and green", (facts: Facts) => ready(facts, "legal")],
    [
      "Verify",
      "the merge is waiting on main",
      (facts: Facts) => {
        merged(facts, "legal", { status: "in_progress" });
      },
    ],
    [
      "Current",
      "the merge and main run are green",
      (facts: Facts) => {
        merged(facts, "legal");
      },
    ],
    [
      "Stopped",
      "core classified a main stop",
      (facts: Facts) => {
        merged(facts, "legal", {
          conclusion: "failure",
          jobs: [
            {
              id: 7,
              name: "Deploy and Test",
              status: "completed",
              conclusion: "failure",
              url: "https://example.com/job/7",
              steps: [],
              failedStep: "Run acceptance suite",
              reason: "failed",
              environment: [],
              attempt: 1,
            },
          ],
        });
      },
    ],
  ] as const)("%s: %s", (stage, _case, edit) => {
    const facts = exactMain();
    sharedReviewPosition(facts);
    edit(facts);
    expect(fork(rollout(facts), "legal").stage).toBe(stage);
  });

  test("a proved older PR is Deliver, while an unknown PR marker is Not read", () => {
    const older = exactMain();
    const marker = repo(older, "schema").marker;
    if (!marker) throw new Error("schema has a marker");
    templatePr(older, "legal").headMarker = marker;
    if (!older.template.data) throw new Error("fixture has template facts");
    older.template.data.targets = { ...older.template.data.targets, [marker]: "v1.2.0 +6" };
    const carryingOlder = fork(rollout(older), "legal");
    expect(carryingOlder).toMatchObject({
      stage: "Deliver",
      note: expect.stringMatching(/^PR carries \+\d+$/),
    });

    const unread = exactMain();
    templatePr(unread, "legal").headMarker = "unknown-marker";
    expect(fork(rollout(unread), "legal")).toMatchObject({
      stage: "Not read",
      note: "Evidence",
      unread: true,
    });
  });

  test("no PR is Not read while the open pull request page is capped", () => {
    const facts = exactMain();
    const legal = repo(facts, "legal");
    legal.prs = legal.prs.filter((pr) => !pr.head.startsWith("template-sync/"));
    legal.openPrs = legal.prs.length + 1;
    expect(fork(rollout(facts), "legal")).toMatchObject({
      stage: "Not read",
      note: "Evidence",
    });
  });

  test("a carrying PR reports every known gate and none leaves the review list", () => {
    const facts = exactMain();
    ready(facts, "legal");
    const pr = templatePr(facts, "legal");
    pr.reviewDecision = "REVIEW_REQUIRED";
    pr.mergeState = "DIRTY";
    const first = pr.checks[0];
    const second = pr.checks[1];
    if (!first || !second) throw new Error("fixture has two checks");
    first.status = "COMPLETED";
    first.conclusion = "FAILURE";
    second.status = "IN_PROGRESS";
    delete second.conclusion;
    const found = model(facts);
    const row = found.template.rows.find((candidate) => candidate.service === "legal");
    const legal = found.rollout && fork(found.rollout, "legal");
    if (!row || !legal) throw new Error("fixture has legal");
    expect(legal.stage).toBe("Review");
    expect(legal.gates).toEqual(
      expect.arrayContaining([
        `fails ${first.name}`,
        `checks running: ${second.name}`,
        "needs review",
        "conflicts",
      ]),
    );
    expect(heldGates(row)).toEqual(legal.gates);
    expect(heldBecause(row)?.split("; ")).toHaveLength(legal.gates.length);
    expect(found.rollout?.reviewNext).not.toContain(legal);
  });

  test("missing checks, review and mergeability are positive-evidence gates", () => {
    const facts = exactMain();
    const pr = templatePr(facts, "legal");
    pr.checks = [];
    delete pr.reviewDecision;
    delete pr.mergeState;
    expect(fork(rollout(facts), "legal").gates).toEqual(
      expect.arrayContaining(["checks not read", "review not read", "mergeability not read"]),
    );
  });

  test("a later green main run on another SHA does not make an on-target fork Current", () => {
    const facts = exactMain();
    merged(facts, "legal", {}, 60);
    const runs = facts.runs.data?.["Azure/osdu-spi-legal"]?.main;
    const mergeRun = runs?.[0];
    if (!runs || !mergeRun) throw new Error("fixture has legal's merge run");
    const later = {
      ...mergeRun,
      id: mergeRun.id + 1,
      createdAt: new Date(FIXTURE_NOW.getTime() - 30 * 60_000).toISOString(),
      updatedAt: FIXTURE_NOW.toISOString(),
      sha: "later-green-main",
    };
    mergeRun.status = "in_progress";
    delete mergeRun.conclusion;
    runs.unshift(later);

    expect(fork(rollout(facts), "legal")).toMatchObject({
      stage: "Verify",
      mainRun: { id: mergeRun.id, status: "in_progress" },
      settle: { state: "pending", why: "running" },
    });
  });
});

describe("template rollout move", () => {
  test.each([
    [
      "main label unread",
      (value: RolloutModel) => {
        if (!value.head) throw new Error("rollout has a template head");
        value.head = { sha: value.head.sha };
      },
      (projection: ReturnType<typeof rolloutProjection>) => {
        expect(projection.head).not.toHaveProperty("tag");
        expect(projection.head).not.toHaveProperty("ahead");
        expect(projection).not.toHaveProperty("changes");
      },
    ],
    [
      "target change missing",
      (value: RolloutModel) => {
        value.phase = "ready";
        for (const fork of value.forks) fork.gates = [];
        value.changes = value.changes.map(({ change, ...rest }) => ({
          change: change.sha === value.target.sha ? { ...change, sha: "missing-target" } : change,
          ...rest,
        }));
      },
      (projection: ReturnType<typeof rolloutProjection>) => {
        expect(projection.status).toEqual({ state: "ready", started: novemberRollout().target.at });
        expect(projection.status).not.toHaveProperty("since");
        expect(projection.status).not.toHaveProperty("last");
      },
    ],
  ])("does not guess unread facts when %s", (_case, edit, verify) => {
    const value = structuredClone(novemberRollout());
    edit(value);
    verify(rolloutProjection(value));
  });

  test("uses a collected target label for the status line", () => {
    const facts = exactMain();
    const template = facts.template.data;
    if (!template) throw new Error("fixture has template facts");
    const target = rollout(facts).target.sha;
    template.targets = { ...template.targets, [target]: "v1.2.0 +9" };

    const projection = rolloutProjection(rollout(facts));
    expect(projection.target.label).toBe("v1.2.0 +9");
  });

  test("uses first-parent labels despite tied, out-of-order fork compare changes", () => {
    const facts = exactMain();
    const template = facts.template.data;
    const marker = repo(facts, "partition").marker;
    const compare = marker ? template?.compares[marker] : undefined;
    if (!template || !marker || !compare) throw new Error("fixture has a compare");
    const primary = compare.changes.map((change) => ({
      ...change,
      at: "2026-10-12T12:00:00Z",
    }));
    compare.changes = primary;
    const otherMarker = "out-of-order-compare";
    template.compares[otherMarker] = {
      ...structuredClone(compare),
      marker: otherMarker,
      changes: structuredClone(primary).reverse(),
    };
    repo(facts, "partition").marker = otherMarker;
    const base = primary[0];
    if (!base) throw new Error("fixture compare has a change");
    const todayTitles = [...primary].reverse().map(({ title }) => title);
    compare.changes.push({
      ...base,
      sha: "no-fork-reaches-this-change",
      title: "no fork reaches this change",
    });

    const value = rollout(facts);
    expect(value.changes.map(({ change }) => change.title)).toEqual(todayTitles);
    const steps = value.changes.map(({ change }) =>
      Number(/ \+(\d+)$/.exec(change.label ?? "")?.[1]),
    );
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
  });

  test.each([
    ["a real job beside the Environment one", false],
    ["an attempt whose job list was cut", true],
  ])("with %s, main is never re-run", (_, cut) => {
    const facts = settled(fixtureFacts());
    const environment = job(["Shared environment did not answer within 20m"]);
    const real = { ...job([]), id: 8, name: "Java Build", failedStep: "Build" };
    const id = merged(facts, "partition", {
      conclusion: "failure",
      jobs: cut ? [environment] : [environment, real],
    });
    const runs = facts.runs.data?.["Azure/osdu-spi-partition"];
    if (cut && runs) runs.mainJobsCut = [`${id}#1`];
    expect(model(facts).rollout?.envReruns).toEqual([]);
  });

  test("review-only becomes the next move and offers no new write before M4", () => {
    const facts = exactMain();
    for (const service of ["partition", "entitlements", "schema", "file"]) {
      merged(facts, service);
    }
    ready(facts, "legal");
    templatePr(facts, "legal").reviewDecision = "REVIEW_REQUIRED";
    draftReviewPeer(facts);
    const found = rollout(facts);
    expect(found.next).toBe("review");
    expect(found.reviewNext.map(({ service }) => service)).toEqual(["legal"]);
  });

  test("move priority is stopped and env, then merge, review and dispatch", () => {
    const greenOthers = (facts: Facts) => {
      for (const service of ["partition", "entitlements", "schema", "file"]) {
        merged(facts, service);
      }
    };
    const merge = exactMain();
    for (const service of ["partition", "entitlements", "file"]) {
      merged(merge, service);
    }
    ready(merge, "legal");
    ready(merge, "schema");
    templatePr(merge, "schema").reviewDecision = "REVIEW_REQUIRED";

    const review = exactMain();
    greenOthers(review);
    ready(review, "legal");
    templatePr(review, "legal").reviewDecision = "REVIEW_REQUIRED";
    draftReviewPeer(review);

    const dispatch = exactMain();
    greenOthers(dispatch);
    repo(dispatch, "legal").prs = repo(dispatch, "legal").prs.filter(
      (pr) => !pr.head.startsWith("template-sync/"),
    );

    const stopped = exactMain();
    greenOthers(stopped);
    merged(stopped, "legal", { conclusion: "failure", jobs: [job([])] }, 45);

    const held = exactMain(heldFacts());

    expect([
      rollout(stopped).next,
      rollout(held).next,
      rollout(merge).next,
      rollout(review).next,
      rollout(dispatch).next,
    ]).toEqual(["stopped", "env", "merge", "review", "dispatch"]);
  });

  test("a mixed review and merge move counts each fork once", () => {
    const base = rollout();
    const review = fork(base, "legal");
    const merge = fork(base, "schema");
    const mixed = {
      ...base,
      next: "review" as const,
      reviewNext: [review],
      mergeNext: [merge],
      mergeWaits: [],
    };
    expect(rolloutMove(mixed)).toMatchObject({
      headline: "A code owner approves this 1 template PR on GitHub and merge 1 approved",
      count: 2,
      forks: ["legal", "schema"],
      status: { n: 2, word: "to review" },
    });
  });

  test.each([
    [
      "lane",
      (r: RolloutModel) => {
        r.next = "wait";
        r.lanes = { ...r.lanes, cap: 2, busy: 2, room: 0 };
        r.dispatchWaits = [r.forks[0] as RolloutFork];
        r.forks.forEach((entry) => {
          entry.stage = "Deliver";
          entry.gates = [];
        });
      },
      "Waiting for a lane (2 of 2 busy)",
    ],
    [
      "checks",
      (r: RolloutModel) => {
        r.next = "wait";
        r.dispatchWaits = [];
        r.mergeWaits = [];
        r.forks.forEach((entry, at) => {
          entry.stage = at < 2 ? "Review" : "Current";
          entry.gates = at < 2 ? ["checks running: Validation"] : [];
        });
      },
      "Checks running on 2 PRs",
    ],
    [
      "main",
      (r: RolloutModel) => {
        r.next = "wait";
        r.dispatchWaits = [];
        r.mergeWaits = [];
        r.forks.forEach((entry, at) => {
          entry.stage = at === 0 ? "Verify" : "Current";
          entry.gates = [];
        });
      },
      "Waiting on CI",
    ],
  ] as const)("names the %s gate on wait", (_name, edit, headline) => {
    const found = structuredClone(rollout());
    edit(found);
    expect(rolloutMove(found)).toMatchObject({ headline, count: 0 });
    expect(rolloutMove(found)).toMatchObject({
      status: { n: 0, word: "waiting" },
    });
  });

  describe("a merge verifying on main", () => {
    const MERGED = "2026-12-10T12:00:00.000Z";
    const verifying = (
      settles: readonly Settlement[],
      edit: (entry: RolloutFork, at: number) => void = () => {},
    ) => {
      const found = structuredClone(rollout());
      found.next = "wait";
      found.dispatchWaits = [];
      found.mergeWaits = [];
      found.hold = [];
      found.forks.forEach((entry, at) => {
        const settle = settles[at];
        entry.gates = [];
        entry.stage = settle ? "Verify" : "Current";
        if (!settle) return;
        entry.settle = settle;
        entry.merged = { at: MERGED, number: 80 + at, url: `https://github.com/x/pull/${80 + at}` };
        edit(entry, at);
      });
      return found;
    };
    const filtered: Settlement = { state: "pending", why: "filtered" };
    const awaiting: Settlement = { state: "pending", why: "awaiting" };
    const running: Settlement = {
      state: "pending",
      why: "running",
      run: { url: "https://github.com/x/actions/runs/9" } as RunFact,
    };
    const held: Settlement = { state: "held", reason: "main run history capped", atLeast: true };
    const red: Settlement = {
      state: "red",
      run: { url: "https://github.com/x/actions/runs/8" } as RunFact,
    };
    const UNTIL = "2026-12-10T12:10:00.000Z";

    test.each([
      ["every merge filtered", [filtered, filtered], "2 forks count as current"],
      ["one merge filtered", [filtered], "1 fork counts as current"],
      ["a merge awaiting its run", [filtered, awaiting], "Waiting on CI"],
      ["a run in flight", [filtered, running], "Waiting on CI"],
      ["a held merge", [running, held], "Can't check CI"],
      ["a failed run beside a filtered merge", [filtered, red], "CI failed on main"],
    ] as const)("titles the wait card when %s", (_name, settles, headline) => {
      expect(rolloutMove(verifying(settles)).headline).toBe(headline);
    });

    test("names no time when the merge time was not read", () => {
      const found = verifying([filtered], (entry) => {
        delete entry.merged;
      });
      expect(rolloutMove(found).headline).toBe("1 fork counts as current");
      expect(verifyWait(found.forks[0] as RolloutFork)).toEqual({ state: "filtered" });
    });

    test("another fork's unproved hold keeps its name over a Verify hold", () => {
      const found = verifying([held]);
      const [first, other] = found.forks;
      found.hold = [
        { service: first?.service ?? "", reason: "main run history capped", atLeast: true },
        { service: other?.service ?? "", reason: "merge history not read", atLeast: true },
      ];
      expect(rolloutMove(found).headline).toBe(`Held: ${other?.service}, merge history not read`);
      found.hold = found.hold.slice(0, 1);
      expect(rolloutMove(found).headline).toBe("Can't check CI");
    });

    test("each Verify fork says what it waits on", () => {
      const found = verifying([filtered, running, held], (entry, at) => {
        if (at === 0) entry.borrow.push = { ...entry.borrow.push, folders: [".github/"] } as never;
      });
      expect(found.forks.slice(0, 4).map(verifyWait)).toEqual([
        { state: "filtered", until: UNTIL, folders: [".github/"] },
        { state: "running", run: "https://github.com/x/actions/runs/9" },
        { state: "held", reason: "Main's run history ends before the merge" },
        undefined,
      ]);
    });

    test("a failed run on a Verify fork carries its run", () => {
      const found = verifying([red]);
      expect(verifyWait(found.forks[0] as RolloutFork)).toEqual({
        state: "failed",
        run: "https://github.com/x/actions/runs/8",
      });
    });

    test("an unproved hold from a merge's history names the wait in plain words", () => {
      const found = verifying([{ state: "held", reason: "merge history not read", atLeast: true }]);
      const [first] = found.forks;
      found.hold = [
        { service: first?.service ?? "", reason: "merge history not read", atLeast: true },
      ];
      expect(rolloutMove(found).headline).toBe("Can't check CI");
      expect(verifyWait(found.forks[0] as RolloutFork)).toEqual({
        state: "held",
        reason: "The fork's merge history was not read",
      });
    });
  });

  test("stopped counts blocked; held, wait and release count nothing", () => {
    const base = rollout();
    const stopped = {
      ...base,
      next: "stopped" as const,
      stops: [fork(base, "legal"), fork(base, "schema")],
    };
    expect(rolloutMove(stopped)).toMatchObject({
      count: 2,
      status: { n: 2, word: "blocked" },
    });
    for (const next of ["env", "wait", "release"] as const) {
      expect(rolloutMove({ ...base, next })).toMatchObject({
        count: 0,
        status: { n: 0, word: next === "env" ? "held" : "waiting" },
      });
    }
  });

  test.each([
    ["review", "to review"],
    ["merge", "to merge"],
    ["start", "to dispatch"],
    ["dispatch", "to dispatch"],
    ["retarget", "to dispatch"],
    ["stopped", "blocked"],
  ] as const)("the %s move names its action while keeping its count", (next, word) => {
    const base = rollout();
    const move = fork(base, "legal");
    const candidate = {
      ...base,
      next,
      reviewNext: next === "review" ? [move] : [],
      mergeNext: next === "merge" ? [move] : [],
      dispatchNext: ["start", "dispatch", "retarget"].includes(next) ? [move] : [],
      stops: next === "stopped" ? [move] : [],
    };
    expect(rolloutMove(candidate).status).toEqual({ n: 1, word });
  });

  test("a partial read marks the move's Status as a lower bound", () => {
    const base = rollout();
    const moveFork = fork(base, "legal");
    const partial = {
      ...base,
      next: "review" as const,
      reviewNext: [moveFork],
      mergeNext: [],
      forks: base.forks.map((entry, at) =>
        at === 0 ? { ...entry, stage: "Not read" as const } : entry,
      ),
    };
    expect(rolloutMove(partial)).toMatchObject({
      count: 1,
      atLeast: true,
      status: { n: 1, word: "to review", atLeast: true },
    });
  });

  test.each([
    ["with PR members", true, 2],
    ["without PR members", false, 1],
  ] as const)("a full lane keeps main's Today count %s", (_name, withMembers, expected) => {
    const found = model();
    const rollout = found.rollout;
    if (!rollout) throw new Error("fixture has a rollout");
    const member = fork(rollout, "legal");
    const dispatch = fork(rollout, "schema");
    for (const entry of rollout.forks) {
      entry.onTarget = true;
      entry.unread = false;
      entry.gates = [];
      entry.stage = "Current";
    }
    if (!member.pr) throw new Error("legal has a template PR");
    member.onTarget = !withMembers;
    member.pr = { ...member.pr };
    member.validation = { ...member.validation, text: "green", tone: "ok" };
    dispatch.onTarget = false;
    delete dispatch.pr;
    rollout.next = "wait";
    rollout.lanes = { ...rollout.lanes, cap: 1, busy: 1, room: 0 };
    rollout.reviewNext = withMembers ? [member] : [];
    rollout.mergeNext = [];
    rollout.mergeWaits = [];
    rollout.dispatchNext = [];
    rollout.dispatchWaits = [dispatch];
    rollout.hold = [];

    const briefing = buildBriefing(
      found,
      { state: "clear", problems: [] },
      FIXTURE_NOW,
      fixtureContext,
    );
    const item = [...briefing.focus, ...briefing.rest].find(({ id }) => id === "rollout");
    if (!item) throw new Error("fixture has a rollout item");
    const lines = todayLines(found, [item], FIXTURE_NOW, fixtureContext, {
      facts: exactMain(),
    }).filter(({ rollout: isRollout }) => isRollout);
    const template = lines.find(({ subject }) => subject === "Template");

    expect(template?.status).toEqual([{ n: 1, word: "waiting" }]);
    expect(todayCounts({ lines })).toEqual({
      total: expected,
      blocked: 0,
      waiting: expected,
    });
  });

  test("keeps unread template reviews on the rollout row without counting them as to do", () => {
    const facts = exactMain();
    for (const repo of Object.values(facts.github.data?.repos ?? {})) {
      for (const pr of repo.prs) {
        if (!pr.head.startsWith("template-sync/")) continue;
        delete pr.reviewDecision;
        pr.mergeState = "BLOCKED";
      }
    }
    const found = model(facts);
    if (!found.rollout) throw new Error("fixture has a rollout");
    const unread = found.rollout.forks.filter(({ gates }) => gates.includes("review not read"));
    expect(rolloutMove(found.rollout)).toMatchObject({
      next: "wait",
      status: {
        n: 0,
        word: "not read",
        atLeast: true,
      },
    });
    const briefing = buildBriefing(
      found,
      { state: "clear", problems: [] },
      FIXTURE_NOW,
      fixtureContext,
    );
    const item = [...briefing.focus, ...briefing.rest].find(({ id }) => id === "rollout");
    if (!item) throw new Error("fixture has a rollout item");
    const [line] = todayLines(found, [item], FIXTURE_NOW, fixtureContext, { facts }).filter(
      ({ rollout }) => rollout,
    );
    expect(line).toMatchObject({
      status: [{ n: 0, word: "not read", atLeast: true }],
      forks: unread.map(({ service }) => service),
      members: unread.map(({ service }) => ({ fork: service })),
    });
    expect(todayCounts({ lines: line ? [line] : [] })).toEqual({
      total: 0,
      blocked: 0,
      waiting: 0,
    });
  });

  test("6 Nov projects readable status and head without guessing unread timing", () => {
    const november = novemberRollout();
    const projection = rolloutProjection(november);

    expect(projection).toMatchObject({
      status: { state: "not-read" },
      head: {
        sha: "7d269b57e9b114711a7de9d0052b5ae4fd261e97",
        tag: "v1.4.0",
        ahead: 80,
      },
    });
    expect(november.forks).toHaveLength(13);
    expect(
      november.forks.every(
        ({ gateReasons }) => gateReasons?.["not read"] === "template proof not read",
      ),
    ).toBe(true);
    expect(projection.status).not.toHaveProperty("since");
    expect(projection.status).not.toHaveProperty("last");
  });

  test.each(["v1.5.0 +3", "v1.3.0 +5"])(
    "6 Nov keeps each fork's own marker position, from %s",
    (label) => {
      const facts = novemberFacts();
      for (const repo of Object.values(facts.github.data?.repos ?? {})) {
        for (const pr of repo.prs) {
          if (!pr.head.startsWith("template-sync/")) continue;
          pr.reviewDecision = "REVIEW_REQUIRED";
          pr.mergeState = "CLEAN";
        }
      }
      const template = facts.template.data;
      const marker = repo(facts, "partition").marker;
      const compare = marker ? template?.compares[marker] : undefined;
      if (!template || !marker || !compare) throw new Error("6 Nov has a template position");
      template.latestTag = "v2.0.0";
      template.mainAhead = 8;
      compare.label = "v1.5.0 +11";
      const otherMarker = "another-template-position";
      template.compares[otherMarker] = {
        ...structuredClone(compare),
        marker: otherMarker,
        label,
        aheadBy: 11,
      };
      repo(facts, "partition").marker = otherMarker;
      const reviewed = novemberRollout(facts, true);
      const projection = rolloutProjection(reviewed);

      expect(projection.status).toEqual({
        state: "rolling",
        since: "2026-11-06T08:03:42Z",
        started: reviewed.target.at,
        last: "The rollout started",
      });
      // One clock: the target landed the day before Sync Template opened the first PR.
      expect(reviewed.target.at < "2026-11-06T08:03:42Z").toBe(true);
      for (const hold of [
        (value: RolloutModel) => Object.assign(value, { phase: "ready" }),
        (value: RolloutModel) => Object.assign(value, { next: "env" }),
        (value: RolloutModel) => Object.assign(value, { phase: "stopped" }),
      ]) {
        const held = hold(structuredClone(reviewed));
        expect(rolloutProjection(held).status).toMatchObject({ started: reviewed.target.at });
      }
      // A stop proved under an older target keeps its start through the retarget.
      const retargeted = Object.assign(structuredClone(reviewed), {
        phase: "stopped",
        stopRecords: { "Azure/osdu-spi-legal": { from: "2026-11-01T18:00:00Z" } },
      });
      expect(rolloutProjection(retargeted).status).toMatchObject({
        started: "2026-11-01T18:00:00Z",
      });
      // The recorded page of partition's past PRs is full and carries no update times, so it cannot say
      // a campaign merge fell outside it: the wave holds.
      expect(reviewed.hold).toEqual([
        { service: "partition", reason: "merge history not read", atLeast: true },
      ]);
      expect(rolloutMove(reviewed)).toMatchObject({
        next: "wait",
        headline: "Held: partition, merge history not read",
        atLeast: true,
      });
      expect(reviewed.reviewPosition?.label).toBe("v1.5.0 +11");
      expect(fork(reviewed, "partition").position?.label).toBe(label);
    },
  );

  test.each([
    ["review", 1, { n: 1, word: "to review" }],
    ["one review alone", 1, { n: 0, word: "waiting" }],
    ["stopped", 1, { n: 1, word: "blocked" }],
    ["held", 4, { n: 0, word: "held" }],
  ] as const)("briefing rollout Status matches the Template move for %s", (state, n, status) => {
    const facts = exactMain(state === "held" ? heldFacts() : undefined);
    if (state !== "held") {
      for (const service of ["partition", "entitlements", "schema", "file"]) {
        merged(facts, service);
      }
    }
    if (state === "review" || state === "one review alone") {
      ready(facts, "legal");
      templatePr(facts, "legal").reviewDecision = "REVIEW_REQUIRED";
      if (state === "review") draftReviewPeer(facts);
    } else if (state === "stopped") {
      merged(facts, "legal", { conclusion: "failure", jobs: [job([])] }, 45);
    }
    const found = model(facts);
    if (!found.rollout) throw new Error(`${state} has a rollout`);
    const briefing = buildBriefing(
      found,
      { state: "clear", problems: [] },
      FIXTURE_NOW,
      fixtureContext,
    );
    const rolloutItem = [...briefing.focus, ...briefing.rest].find(({ id }) => id === "rollout");
    if (!rolloutItem) throw new Error(`${state} has a rollout item`);
    const [line] = todayLines(
      found,
      [{ ...rolloutItem, actor: "operator" }],
      FIXTURE_NOW,
      fixtureContext,
      { facts },
    );
    expect(line?.status).toEqual([{ ...status, n }]);
    expect(rolloutMove(found.rollout).status).toEqual(status);
  });
});
