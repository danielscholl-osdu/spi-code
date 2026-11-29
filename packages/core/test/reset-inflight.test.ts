// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import "./utc";
import { dispatchActions } from "../src/act/rerun";
import { buildBriefing, todayFleet } from "../src/brief/index";
import { todayLines } from "../src/brief/lines";
import { createContext, defaultContext } from "../src/context";
import type { Facts, JobDetail, LifecycleRun } from "../src/facts";
import { buildModel, type Model } from "../src/model/index";
import { heldText, overdue, usualText } from "../src/model/stack";
import { environmentReading } from "../src/readings/environment";
import { settled } from "./flow-states";
import { FIXTURE_NOW, fixtureFacts } from "./harness";

const NOW = FIXTURE_NOW;
const DISPATCHED = NOW.getTime() - 12 * 60_000;
const at = (seconds: number) => new Date(DISPATCHED + seconds * 1000).toISOString();
const STACK = "Azure/osdu-spi-stack";
const app = createContext({
  words: "app",
  timeStyle: "instant",
  clock: { now: () => NOW },
});

type StepSpec = [name: string, conclusion: string | undefined, from?: number, to?: number];

function job(name: string, start: number, end: number | undefined, specs: StepSpec[]): JobDetail {
  const cut = specs.find(
    ([, conclusion]) => conclusion === "cancelled" || conclusion === "failure",
  );
  return {
    id: 141_458_976_987 + start,
    name,
    status: end === undefined ? "in_progress" : "completed",
    ...(end === undefined ? {} : { conclusion: cut?.[1] ?? "success", completedAt: at(end) }),
    startedAt: at(start),
    url: `https://github.com/${STACK}/actions/runs/46298877101/job/${start}`,
    steps: specs.map(([step, conclusion, from = start, to], index) => ({
      number: index + 1,
      name: step,
      status: conclusion ? "completed" : "in_progress",
      ...(conclusion ? { conclusion } : {}),
      startedAt: at(from),
      ...(conclusion ? { completedAt: at(to ?? from) } : {}),
    })),
  };
}

// The jobs and steps of Environment Reset #5 (run 46298877101), in its order and with its offsets.
const declared = () => [
  job("declare", 5, 18, [["Gate on declaration presence and confirmation", "success"]]),
  job("verify-release", 21, 25, [["Verify the release and wheel asset exist", "success"]]),
  job("detect-existing-environment", 31, 46, [
    ["Detect existing resource group and AKS cluster", "success"],
  ]),
];
const drained = () =>
  job("quiesce-and-drain", 51, 579, [
    ["Set maintenance", "success", 79, 82],
    ["Sweep stale pins and drain fork deploys", "success", 82, 574],
  ]);
const quiescing = () =>
  job("quiesce-and-drain", 51, undefined, [
    ["Set maintenance", "success", 79, 82],
    ["Sweep stale pins and drain fork deploys", undefined, 82],
  ]);
const deleting = () => job("teardown", 584, undefined, [["spi down", undefined, 598]]);

function reset(jobs: JobDetail[] | undefined, over: Partial<LifecycleRun> = {}): LifecycleRun {
  return {
    id: 46_298_877_101,
    kind: "reset",
    name: "Environment Reset",
    path: ".github/workflows/env-reset.yml",
    event: "workflow_dispatch",
    status: "in_progress",
    createdAt: at(0),
    updatedAt: at(585),
    branch: "main",
    sha: "abc",
    title: "Environment Reset",
    url: `https://github.com/${STACK}/actions/runs/46298877101`,
    attempt: 1,
    ...(jobs ? { jobs } : {}),
    ...over,
  };
}

function lifecycle(facts: Facts) {
  if (!facts.lifecycle.data) throw new Error("fixture has lifecycle runs");
  return facts.lifecycle.data;
}

/** A settled environment, with the resets given; undefined leaves them unread. */
function withResets(resets: LifecycleRun[] | undefined): Facts {
  const facts = settled(fixtureFacts());
  if (resets) lifecycle(facts).reset = resets;
  return facts;
}

function project(facts: Facts, context = app) {
  const model = buildModel(facts, NOW, {}, context);
  const briefing = buildBriefing(model, { state: "clear", problems: [] }, NOW, context);
  const items = [...briefing.focus, ...briefing.rest];
  return { model, briefing, items, env: briefing.environment };
}

function today(facts: Facts) {
  const { model, items, env } = project(facts);
  const lines = todayLines(model, items, NOW, app);
  const fleet = todayFleet([], env, undefined, { rows: [] } as never, lines, {
    upstream: [],
    deployments: [],
    sources: [],
    stack: model.stack,
  });
  return { lines, fleet };
}

const headline = (model: Model, facts: Facts) =>
  environmentReading({
    model,
    context: app,
    items: [],
    facts,
    lifecycle: [],
    reads: [],
    stackRepo: STACK,
    now: NOW,
  }).headline;

const environmentLines = (lines: ReturnType<typeof todayLines>) =>
  lines.filter(({ members }) => members.some(({ fork }) => fork === "Environment"));

const maintenanceItem = (model: Model) =>
  model.queue.items.find(({ kind }) => kind === "maintenance");

const hold = {
  id: "stack:maintenance",
  rung: 0 as const,
  scope: "Environment",
  text: "",
  effects: [],
  cause: [],
  incident: true,
  blocks: 0,
} satisfies Omit<Parameters<typeof dispatchActions>[0], "kind">;

const runningReset = () => reset([...declared(), drained(), deleting()]);

describe("a reset in flight", () => {
  test("files no maintenance item once its Set maintenance step succeeded", () => {
    const { model } = project(withResets([reset([...declared(), quiescing()])]));
    expect(model.stack.maintenance).toMatchObject({ state: "set", run: { kind: "reset" } });
    expect(maintenanceItem(model)).toBeUndefined();
    expect(model.stack.inflight?.run).toMatchObject({ id: 46_298_877_101, kind: "reset" });
  });

  test.each([
    ["queued", reset(undefined, { status: "queued" }), undefined, undefined],
    ["waiting for approval", reset(declared(), { status: "waiting" }), undefined, undefined],
    [
      "quiescing",
      reset([...declared(), quiescing()]),
      "quiesce-and-drain",
      "quiesce-and-drain \u203a Sweep stale pins and drain fork deploys",
    ],
    ["tearing down", runningReset(), "teardown", "teardown \u203a spi down"],
  ])("%s, it is the run in flight and the gates refuse", (_, run, job, where) => {
    const facts = withResets([run]);
    const { model, briefing, env } = project(facts);
    const { stack } = model;
    expect(stack.inflight?.run.kind).toBe("reset");
    expect(stack.inflight?.current).toBe(job);
    expect(
      stack.inflight?.at && `${stack.inflight.at.stage} \u203a ${stack.inflight.at.step}`,
    ).toBe(where);
    expect(stack.deployable).toEqual({
      state: "no",
      reason: `env-reset in flight${job ? ` (${job})` : ""}`,
    });
    expect(heldText(stack)).toBe(`env-reset ${job ? `in ${job}` : "in flight"}`);
    expect(dispatchActions({ ...hold, kind: "maintenance" }, stack, { swept: "s" })).toEqual([
      expect.objectContaining({
        disabled: true,
        reason: `env-reset is ${run.status === "queued" ? "queued" : "running"} in concurrency group env-shared`,
      }),
      expect.objectContaining({ disabled: true }),
    ]);
    expect(env.headline).toBe(`A reset is running${job ? `, at ${job}` : ""}.`);
    expect(env.facts.find(({ label }) => label === "Running")).toMatchObject({
      tone: "warn",
      sub: expect.stringMatching(job ? `^reset running · at ${job}` : "^reset running"),
    });
    expect(headline(model, facts)).toMatch(/ is in maintenance while a reset runs\.$/);
    const { lines, fleet } = today(facts);
    expect(environmentLines(lines)).toEqual([]);
    expect(fleet.environment.state).toBe("maintenance");
    expect(fleet.environment).not.toHaveProperty("resetsNotRead");
    expect(JSON.stringify(briefing)).not.toMatch(/re-dispatch/i);
  });

  test("the Environment place names it and its current job, even when an earlier run set maintenance", () => {
    expect(project(withResets([runningReset()])).env.status).toMatchObject({
      state: "maintenance",
      reason: `Reset running ${at(0)}, at teardown`,
    });
    const facts = withResets([runningReset()]);
    const [refresh] = lifecycle(facts).refresh;
    if (!refresh) throw new Error("fixture has a refresh");
    lifecycle(facts).refresh = [
      {
        ...refresh,
        createdAt: at(-200),
        updatedAt: at(-100),
        conclusion: "failure",
        jobs: [job("refresh", -190, -100, [["Quiesce (set maintenance)", "success", -180, -170]])],
      },
      ...lifecycle(facts).refresh,
    ];
    const { model, env } = project(facts);
    expect(model.stack.maintenance.run?.kind).toBe("refresh");
    expect(env.status?.reason).toBe(`Reset running ${at(0)}, at teardown`);
  });

  test("the newest of the runs in flight is chosen, whatever its kind", () => {
    const facts = withResets([runningReset()]);
    const [upgrade] = lifecycle(facts).upgrade;
    if (!upgrade) throw new Error("fixture has an upgrade");
    const queued = (seconds: number): LifecycleRun => ({
      ...upgrade,
      id: 7,
      status: "queued",
      createdAt: at(seconds),
      jobs: [],
    });
    lifecycle(facts).upgrade = [queued(-60), ...lifecycle(facts).upgrade];
    expect(project(facts).model.stack.inflight?.run.kind).toBe("reset");
    lifecycle(facts).upgrade[0] = queued(60);
    expect(project(facts).model.stack.inflight?.run.kind).toBe("upgrade");
  });

  test("its step in flight is measured against the same step on green resets", () => {
    const green = reset([job("teardown", -4000, -3400, [["spi down", "success", -4000, -3400]])], {
      id: 4,
      status: "completed",
      conclusion: "success",
      createdAt: at(-5000),
      updatedAt: at(-1000),
    });
    const { stack } = project(withResets([runningReset(), green])).model;
    expect(usualText(stack.usual)).toBe("green runs 10\u00a0min");
    expect(overdue(stack, NOW)).toBe(false);
    expect(overdue(stack, new Date(Date.parse(at(598 + 16 * 60))))).toBe(true);
  });

  test("a finished reset that left maintenance set files the item, and a cleared one does not", () => {
    const stopped = project(
      withResets([
        reset([...declared(), drained(), job("teardown", 584, 700, [["spi down", "cancelled"]])], {
          status: "completed",
          conclusion: "cancelled",
        }),
      ]),
    ).model;
    expect(stopped.stack.inflight).toBeUndefined();
    expect(maintenanceItem(stopped)?.id).toBe("stack:maintenance");
    expect(stopped.stack.attempts).toEqual([]);
    const cleared = project(
      withResets([
        reset(
          [...declared(), drained(), job("verify", 600, 700, [["Clear maintenance", "success"]])],
          {
            status: "completed",
            conclusion: "success",
          },
        ),
      ]),
    ).model;
    expect(cleared.stack.inflight).toBeUndefined();
    expect(cleared.stack.deployable.state).toBe("yes");
    expect(maintenanceItem(cleared)).toBeUndefined();
  });

  test("the default context reads no reset: its model and briefing are the same without one", () => {
    const plain = createContext({ ...defaultContext, clock: { now: () => NOW } });
    const at0 = project(withResets(undefined), plain);
    for (const resets of [[runningReset()], [reset(undefined, { status: "queued" })]])
      expect(JSON.stringify(project(withResets(resets), plain))).toBe(JSON.stringify(at0));
  });
});

/** The refresh that set maintenance is green by its conclusion, so no stopped attempt explains the hold. */
function stuck(resets: LifecycleRun[] | undefined): Facts {
  const facts = withResets(resets);
  const [refresh] = lifecycle(facts).refresh;
  if (!refresh) throw new Error("fixture has a refresh");
  lifecycle(facts).refresh = [
    {
      ...refresh,
      createdAt: at(0),
      updatedAt: at(120),
      conclusion: "success",
      jobs: [job("refresh", 10, 120, [["Quiesce (set maintenance)", "success", 20, 30]])],
    },
    ...lifecycle(facts).refresh,
  ];
  return facts;
}

describe("maintenance with nothing running", () => {
  test("Today says what it means, with the hold's age and no time in its words", () => {
    const { lines, fleet } = today(stuck([]));
    const line = lines.find(({ members }) => members.some(({ id }) => id === "stack:maintenance"));
    expect(line).toMatchObject({
      section: "blocked",
      what: "Maintenance",
      detail: "nothing is running to clear it",
      status: [{ n: 1, word: "blocked" }],
      headline: "Maintenance: nothing is running to clear it",
      age: "12m",
    });
    expect(line?.members[0]?.since).toBe(at(0));
    expect(fleet.environment).not.toHaveProperty("resetsNotRead");
    const { items, env } = project(stuck([]));
    const item = items.find(({ id }) => id === "stack:maintenance");
    expect(item?.title).toBe(`In maintenance since ${at(0)} with nothing running to clear it`);
    expect(JSON.stringify([items, env])).not.toContain("lifecycle run in flight");
  });

  test("with resets not read it files nothing and claims no run is absent", () => {
    const facts = stuck(undefined);
    const { model, briefing, env } = project(facts);
    expect(model.stack.maintenance.state).toBe("set");
    expect(maintenanceItem(model)).toBeUndefined();
    const { lines, fleet } = today(facts);
    expect(environmentLines(lines)).toEqual([]);
    expect(fleet.environment).toMatchObject({ state: "maintenance", resetsNotRead: true });
    expect(headline(model, facts)).toMatch(/ in maintenance for 12\u00a0min\.$/);
    for (const text of [JSON.stringify(briefing), env.headline, headline(model, facts)])
      expect(text).not.toMatch(/no run in flight|nothing is running|re-dispatch/i);
    expect(heldText(model.stack)).toBe("maintenance mode");
  });

  test("with the resets read it does claim so", () => {
    const { model, env } = project(stuck([]));
    expect(env.headline).toMatch(/no run in flight\.$/);
    expect(headline(model, stuck([]))).toMatch(/, no run in flight\.$/);
  });
});
