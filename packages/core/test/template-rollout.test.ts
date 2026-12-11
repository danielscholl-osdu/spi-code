// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { todayCounts } from "@spi-code/contracts";
import { describe, expect, test } from "vitest";
import { flowActions } from "../src/act/flow.js";
import { buildBriefing } from "../src/brief/index.js";
import { todayLines } from "../src/brief/lines.js";
import { rolloutVisual } from "../src/brief/place-visuals.js";
import { rolloutMove, rolloutProjection } from "../src/brief/rollout.js";
import type { Facts } from "../src/facts.js";
import { buildModel } from "../src/model/index.js";
import type { RolloutFork, RolloutModel } from "../src/model/rollout.js";
import { heldBecause, heldGates } from "../src/model/template.js";
import { fixtureContext } from "./briefing-setup.js";
import { heldFacts, job, merged, ready, settled } from "./flow-states.js";
import { FIXTURE_NOW, fixtureFacts } from "./harness.js";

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
  return buildModel(facts, FIXTURE_NOW, {}, fixtureContext);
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

  test("a later green main run makes an on-target fork Current", () => {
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
    runs.unshift(later);

    expect(fork(rollout(facts), "legal")).toMatchObject({
      stage: "Current",
      mainRun: { id: later.id, conclusion: "success" },
    });
  });
});

describe("template rollout move", () => {
  test("review-only becomes the next move and offers no new write before M4", () => {
    const facts = exactMain();
    for (const service of ["partition", "entitlements", "schema", "file"]) {
      merged(facts, service);
    }
    ready(facts, "legal");
    templatePr(facts, "legal").reviewDecision = "REVIEW_REQUIRED";
    const found = rollout(facts);
    expect(found.next).toBe("review");
    expect(found.reviewNext.map(({ service }) => service)).toEqual(["legal"]);
    const reviewOnly = { ...found, mergeNext: [], mergeWaits: found.mergeNext };
    const action = flowActions(reviewOnly, {
      swept: FIXTURE_NOW.toISOString(),
      item: "rollout",
      load: { cap: null, inflight: [] },
      now: FIXTURE_NOW,
    }).primary;
    expect(action).toMatchObject({ disabled: true, label: "Approve 1 template PR on GitHub" });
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
      headline: "Approve 1 template PR on GitHub and merge 1 approved",
      count: 2,
      forks: ["legal", "schema"],
      status: { n: 2, word: "to do" },
    });
    expect(rolloutProjection(mixed)).toMatchObject({
      stages: expect.arrayContaining([
        { service: "legal", stage: review.stage },
        { service: "schema", stage: merge.stage },
      ]),
      gates: expect.arrayContaining([
        { service: "legal", gates: review.gates },
        { service: "schema", gates: merge.gates },
      ]),
      move: { count: 2, forks: ["legal", "schema"] },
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
      "Verifying on main",
    ],
  ] as const)("names the %s gate on wait", (_name, edit, headline) => {
    const found = structuredClone(rollout());
    edit(found);
    expect(rolloutMove(found)).toMatchObject({ headline, count: 0 });
    expect(rolloutMove(found)).not.toHaveProperty("status");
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
      expect(rolloutMove({ ...base, next }).count).toBe(0);
    }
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
      status: { n: 1, word: "to do", atLeast: true },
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
    expect(rolloutMove(found.rollout).status).toEqual({
      n: 0,
      word: "not read",
      atLeast: true,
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

  test.each(["review", "stopped", "held"] as const)(
    "briefing rollout Status matches the Template move for %s",
    (state) => {
      const facts = exactMain(state === "held" ? heldFacts() : undefined);
      if (state !== "held") {
        for (const service of ["partition", "entitlements", "schema", "file"]) {
          merged(facts, service);
        }
      }
      if (state === "review") {
        ready(facts, "legal");
        templatePr(facts, "legal").reviewDecision = "REVIEW_REQUIRED";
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
      const projection = rolloutVisual({
        model: found,
        facts,
        context: fixtureContext,
      })?.projection;
      if (!projection?.move) throw new Error(`${state} has a Template move`);
      expect(line?.status).toEqual(projection.move.status ? [projection.move.status] : undefined);
    },
  );
});
