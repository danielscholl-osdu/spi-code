// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import "./utc";
import { flowActions } from "../src/act/flow";
import { dispatchActions, laneActions } from "../src/act/rerun";
import { attentionOf, LEAD_TIME_MS } from "../src/attention";
import { buildBriefing, todayFleet } from "../src/brief/index";
import { todayLines } from "../src/brief/lines";
import { createContext, defaultContext } from "../src/context";
import type { Facts, JobDetail, LifecycleRun } from "../src/facts";
import { inspectItem } from "../src/inspect/item";
import { buildModel, type Model } from "../src/model/index";
import {
  heldText,
  overdue,
  RECOVERY_UNPROVEN,
  recoveryUnproven,
  usualText,
} from "../src/model/stack";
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
    attempt: 1,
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
  else delete lifecycle(facts).reset;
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
    expect(model.stack).not.toHaveProperty("handling");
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
      reason: `Reset running since ${at(0)}, at teardown`,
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
    expect(env.status?.reason).toBe(`Reset running since ${at(0)}, at teardown`);
  });

  test.each([
    ["an older queued upgrade", "queued", -60, "reset"],
    ["a newer queued upgrade", "queued", 60, "reset"],
    ["a newer upgrade waiting for approval", "waiting", 60, "reset"],
    ["an older upgrade in progress", "in_progress", -60, "reset"],
    ["a newer upgrade in progress", "in_progress", 60, "upgrade"],
  ])("beside %s, the run in progress is chosen, then the newest", (_, status, seconds, kind) => {
    const facts = withResets([runningReset()]);
    const [upgrade] = lifecycle(facts).upgrade;
    if (!upgrade) throw new Error("fixture has an upgrade");
    lifecycle(facts).upgrade = [
      { ...upgrade, id: 7, status, createdAt: at(seconds), jobs: [] },
      ...lifecycle(facts).upgrade,
    ];
    const { model, env } = project(facts);
    expect(model.stack.inflight?.run.kind).toBe(kind);
    if (kind === "reset")
      expect(env.status?.reason).toBe(`Reset running since ${at(0)}, at teardown`);
    lifecycle(facts).reset = [reset(undefined, { status: "queued" })];
    if (status === "queued")
      expect(project(facts).model.stack.inflight?.run.kind).toBe(seconds > 0 ? "upgrade" : "reset");
  });

  test.each([
    ["queued", "queued"],
    ["pending", "queued"],
    ["waiting", "waiting"],
  ])(
    "a %s run on its own blocks the gates and the lead never says it is running",
    (status, word) => {
      const { model, env } = project(stuck([reset(undefined, { status, createdAt: at(300) })]));
      expect(model.stack.deployable.state).toBe("no");
      expect(env.status?.reason).toBe(`Reset ${word} since ${at(300)}`);
      for (const action of dispatchActions({ ...hold, kind: "maintenance" }, model.stack, {
        swept: "s",
      }))
        expect(action.disabled).toBe(true);
    },
  );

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
    const clearedFacts = () =>
      withResets([
        reset(
          [...declared(), drained(), job("verify", 600, 700, [["Clear maintenance", "success"]])],
          {
            status: "completed",
            conclusion: "success",
          },
        ),
      ]);
    const cleared = project(wholeReads(clearedFacts())).model;
    expect(cleared.stack.inflight).toBeUndefined();
    expect(cleared.stack.deployable.state).toBe("yes");
    expect(maintenanceItem(cleared)).toBeUndefined();
    const unread = project(clearedFacts()).model;
    expect(unread.stack.deployable).toEqual({ state: "unknown", reason: RECOVERY_UNPROVEN });
    expect(maintenanceItem(unread)).toBeUndefined();
  });

  test("a reset that failed in teardown leads its Blocked row with the run, its job and the step", () => {
    const failed = () =>
      withResets([
        reset([...declared(), drained(), job("teardown", 584, 700, [["spi down", "failure"]])], {
          status: "completed",
          conclusion: "failure",
        }),
      ]);
    const { items, env } = project(failed());
    const where = env.status?.reason?.split(", at ")[1];
    expect(where).toMatch(/^teardown\b.*spi down$/);
    const step = `Fix the cause in ${where}, then re-dispatch Reset.`;
    const { lines } = today(failed());
    const line = lines.find(({ members }) => members.some(({ id }) => id === "stack:maintenance"));
    expect(line).toMatchObject({
      section: "blocked",
      headline: "Reset failed and holds the environment in maintenance",
      detail: step.replace(" › ", ", step "),
    });
    const item = items.find(({ id }) => id === "stack:maintenance");
    expect(item?.next).toBe(step);
    expect(item?.cause).toContain(`failed in ${where}`);
    const plain = createContext({ ...defaultContext, clock: { now: () => NOW } });
    const other = project(failed(), plain).items.find(({ id }) => id === "stack:maintenance");
    expect(other).toBeUndefined();
  });

  test("the default context reads no reset: its model and briefing are the same without one", () => {
    const plain = createContext({ ...defaultContext, clock: { now: () => NOW } });
    const at0 = project(withResets(undefined), plain);
    for (const resets of [[runningReset()], [reset(undefined, { status: "queued" })]])
      expect(JSON.stringify(project(withResets(resets), plain))).toBe(JSON.stringify(at0));
    const { stack } = project(failedThen([], [later({})]), plain).model;
    expect(stack.inflight?.run.kind).toBe("refresh");
    expect(stack).not.toHaveProperty("handling");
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
    expect(item?.next).toBe(
      "Re-dispatch the Refresh, Upgrade or Reset that left it in maintenance.",
    );
    expect(line?.members[0]?.steps).toEqual([item?.next]);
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

/** A refresh that ended as given, after the newest green run, without setting maintenance. */
function refreshEnded(resets: LifecycleRun[] | undefined, conclusion: string): Facts {
  const facts = withResets(resets);
  const [refresh] = lifecycle(facts).refresh;
  if (!refresh) throw new Error("fixture has a refresh");
  lifecycle(facts).refresh = [
    {
      ...refresh,
      createdAt: at(0),
      updatedAt: at(120),
      status: "completed",
      conclusion,
      jobs: [job("refresh", 10, 120, [["Wait for Flux", conclusion, 20, 30]])],
    },
    ...lifecycle(facts).refresh,
  ];
  return facts;
}

const UNSEEN = "resets not read, so one may be in flight";
const lanesItem = {
  ...hold,
  id: "stack:lanes",
  kind: "lanes" as const,
  lanes: [
    {
      repo: "Azure/osdu-spi-schema",
      service: "schema",
      pr: 37,
      runId: 38224682332,
      headSha: "abc",
    },
  ],
};
const gates = (model: Model) => ({
  lanes: laneActions(lanesItem, model.stack, { swept: "s", now: NOW, ops: true }),
  dispatch: dispatchActions({ ...hold, kind: "stack" }, model.stack, { swept: "s" }),
});

describe("resets not read", () => {
  test.each([
    ["a settled environment", () => withResets(undefined)],
    ["a cancelled refresh", () => refreshEnded(undefined, "cancelled")],
  ])("%s is not proven ready: unknown, with the resets as the gap", (_, build) => {
    const facts = build();
    const { model, env } = project(facts);
    expect(model.stack.deployable).toEqual({ state: "unknown", reason: "resets not read" });
    expect(model.queue.items.filter(({ kind }) => kind === "stack")).toEqual([]);
    expect(env.headline).toBe("Readiness is unknown; resets not read.");
    expect(env.facts[0]).toMatchObject({
      tone: "neutral",
      sub: expect.stringMatching(/^readiness unread/),
    });
    expect(headline(model, facts)).toMatch(/: resets not read, so readiness is unclear\.$/);
    const { lines, fleet } = today(facts);
    expect(environmentLines(lines)).toEqual([]);
    expect(fleet.environment).toMatchObject({ state: "unread", resetsNotRead: true });
    expect(heldText(model.stack)).toBe("resets not read");
  });

  test("a refresh that failed stays a known failure, and Blocked", () => {
    const facts = refreshEnded(undefined, "failure");
    const { model } = project(facts);
    expect(model.stack.deployable).toEqual(
      project(refreshEnded([], "failure")).model.stack.deployable,
    );
    expect(model.queue.items.filter(({ kind }) => kind === "stack")).toHaveLength(1);
    expect(environmentLines(today(facts).lines)).toMatchObject([{ section: "blocked" }]);
    expect(today(facts).fleet.environment).not.toHaveProperty("resetsNotRead");
    expect(heldText(model.stack)).toBe("resets not read");
  });

  test.each([
    ["settled", (resets?: LifecycleRun[]) => withResets(resets)],
    ["a failed refresh", (resets?: LifecycleRun[]) => refreshEnded(resets, "failure")],
    ["a hold", (resets?: LifecycleRun[]) => stuck(resets)],
  ])("%s: every action that checks for a run in flight names the unread resets", (_, build) => {
    const unread = gates(project(build()).model);
    expect(unread.dispatch).toHaveLength(2);
    for (const action of [...unread.lanes, ...unread.dispatch])
      expect(action).toMatchObject({ disabled: true, reason: UNSEEN });
    const read = gates(project(build([])).model);
    for (const action of [...read.lanes, ...read.dispatch]) expect(action.disabled).toBeUndefined();
  });

  test("a run known to be in flight keeps its own reason", () => {
    const facts = withResets(undefined);
    const [refresh] = lifecycle(facts).refresh;
    if (!refresh) throw new Error("fixture has a refresh");
    lifecycle(facts).refresh = [
      { ...refresh, status: "in_progress", createdAt: at(0), jobs: [] },
      ...lifecycle(facts).refresh,
    ];
    const { stack } = project(facts).model;
    expect(stack.deployable).toEqual({ state: "no", reason: "env-refresh in flight" });
    expect(heldText(stack)).toBe("env-refresh in flight");
    expect(dispatchActions({ ...hold, kind: "stack" }, stack, { swept: "s" })[0]?.reason).toMatch(
      /^env-refresh .*is running in concurrency group env-shared$/,
    );
  });

  test("the fleet's merges, dispatches and re-runs wait, naming the resets", () => {
    const { model } = project(withResets(undefined));
    expect(model.rollout).toMatchObject({ next: "env", held: "resets not read" });
    expect(model.upstream.envHeld).toBe("resets not read");
    if (!model.rollout) throw new Error("fixture has a rollout");
    const flow = flowActions(model.rollout, {
      swept: "s",
      item: "rollout",
      load: model.lanes,
      now: NOW,
    });
    expect(flow.primary).toMatchObject({
      disabled: true,
      reason: expect.stringMatching(/^resets not read;/),
    });
    const read = project(withResets([])).model;
    expect(read.rollout?.held).toBeUndefined();
    expect(read.upstream.envHeld).toBeUndefined();
  });
});

/** A refresh that failed after setting maintenance, then the resets given and any other refreshes. */
function failedThen(
  resets: LifecycleRun[],
  refreshes: Partial<LifecycleRun>[] = [],
  change: Partial<LifecycleRun> = {},
): Facts {
  const facts = withResets(resets);
  const [refresh] = lifecycle(facts).refresh;
  if (!refresh) throw new Error("fixture has a refresh");
  const failed: LifecycleRun = {
    ...refresh,
    id: 900,
    attempt: 1,
    createdAt: at(-120),
    updatedAt: at(-60),
    status: "completed",
    conclusion: "failure",
    jobs: [
      job("refresh", -115, -60, [
        ["Quiesce (set maintenance)", "success", -110, -100],
        ["Wait for Flux", "failure", -100, -60],
      ]),
    ],
    ...change,
  };
  lifecycle(facts).refresh = [
    ...refreshes.map((over, i) => ({ ...failed, id: 901 + i, ...over })),
    failed,
    ...lifecycle(facts).refresh,
  ];
  return facts;
}

function failedItem(facts: Facts) {
  const { model, items, env } = project(facts);
  const item = items.find(({ id }) => id === "stack:900");
  const queued = model.queue.items.find(({ id }) => id === "stack:900");
  return {
    model,
    env,
    item,
    queued,
    inspected: queued && inspectItem(model, queued, NOW, app),
    attention: item && attentionOf(item, model, { now: NOW, leadTimeMs: LEAD_TIME_MS }).attention,
    rows: environmentLines(today(facts).lines),
  };
}

/** A refresh or upgrade of the fixture's own shape, after the failed one. */
const later = (over: Partial<LifecycleRun>): Partial<LifecycleRun> => ({
  attempt: 1,
  status: "in_progress",
  createdAt: at(0),
  updatedAt: at(600),
  conclusion: undefined,
  jobs: [job("refresh", 10, undefined, [["spi reconcile", undefined, 20]])],
  ...over,
});
const stopped = (over: Partial<LifecycleRun>) => later({ status: "completed", ...over });
const ended = (conclusion: string) =>
  reset([...declared(), drained(), job("teardown", 584, 640, [["spi down", conclusion]])], {
    status: "completed",
    conclusion,
    updatedAt: at(640),
  });

/** Jobs as the newer attempt's listing gives them. */
const onAttempt = (attempt: number, jobs: JobDetail[]) => jobs.map((j) => ({ ...j, attempt }));
const untimed = (key: "startedAt" | "completedAt", jobs: JobDetail[]) =>
  jobs.map((j) => ({ ...j, [key]: undefined }));
const failedJob = (from: number, to: number) =>
  job("refresh", from, to, [
    ["Quiesce (set maintenance)", "success", from, from + 1],
    ["Wait for Flux", "failure", from + 1, to],
  ]);
/** The failed refresh, re-run under its old dispatch time. */
const rerun = (from: number, to: number): Partial<LifecycleRun> => ({
  updatedAt: at(to),
  attempt: 2,
  jobs: onAttempt(2, [failedJob(from, to)]),
});
function retained(facts: Facts, kind: "refresh" | "reset" | "upgrade"): Facts {
  lifecycle(facts).retainedFrom = { [kind]: at(-30) };
  return facts;
}

/** What the failed run's own times can fail to prove, with a run in flight after it. */
const UNPROVEN: readonly [string, (resets: LifecycleRun[]) => Facts][] = [
  ["the failed run's jobs unread", (r) => failedThen(r, [], { jobs: undefined })],
  ["no job listed for the failed run", (r) => failedThen(r, [], { jobs: [] })],
  ["an earlier attempt's jobs on the failed run", (r) => failedThen(r, [], { attempt: 2 })],
  [
    "unnumbered jobs on a failed run that was re-run",
    (r) =>
      failedThen(r, [], { attempt: 2, jobs: [{ ...failedJob(-115, -60), attempt: undefined }] }),
  ],
  [
    "a failed job with no end",
    (r) => failedThen(r, [], { jobs: untimed("completedAt", [failedJob(-115, -60)]) }),
  ],
  ["no time the failed run ended", (r) => failedThen(r, [], { updatedAt: "" })],
];

describe("a failed refresh while a run is in flight", () => {
  test.each<[string, () => Facts]>([
    ["a reset", () => failedThen([runningReset()])],
    [
      "a reset dispatched before it and started after it ended",
      () => failedThen([{ ...runningReset(), createdAt: at(-200) }]),
    ],
    [
      "a reset whose first job started the second it ended",
      () => failedThen([runningReset()], [], { updatedAt: at(5), jobs: [failedJob(-115, 5)] }),
    ],
    ["a refresh", () => failedThen([], [later({})])],
    [
      "a reset, with unnumbered jobs on a failed first attempt,",
      () =>
        failedThen([runningReset()], [], {
          jobs: [{ ...failedJob(-115, -60), attempt: undefined }],
        }),
    ],
    ["an upgrade", () => failedThen([], [later({ kind: "upgrade", target: "v0.99.0" })])],
    [
      "a refresh, with resets not read",
      () => {
        const facts = failedThen([], [later({})]);
        delete lifecycle(facts).reset;
        return facts;
      },
    ],
    [
      "a reset beside a later cancelled refresh",
      () => failedThen([runningReset()], [stopped({ createdAt: at(60), conclusion: "cancelled" })]),
    ],
    [
      "a reset, after a refresh that was cancelled",
      () => failedThen([runningReset()], [], { conclusion: "cancelled" }),
    ],
  ])("%s in progress after it handles it: nothing asks for a re-dispatch", (_, build) => {
    const { item, queued, inspected, rows, env } = failedItem(build());
    expect(rows).toEqual([]);
    expect(item).toMatchObject({ actor: "system", next: "Wait for the run in flight." });
    expect(inspected?.next).toBe("Wait for the run in flight.");
    expect(JSON.stringify([item, inspected, env])).not.toMatch(/re-dispatch/i);
    expect(queued?.cause).toContainEqual(
      expect.objectContaining({ label: "first", url: expect.stringContaining("/actions/runs/") }),
    );
  });

  test.each<[string, string, () => Facts]>([
    ["a queued reset", "queued now", () => failedThen([reset(undefined, { status: "queued" })])],
    [
      "a reset queued between jobs",
      "queued now",
      () => failedThen([reset([...declared(), drained()], { status: "queued" })]),
    ],
    [
      "a reset waiting for approval",
      "waiting now",
      () => failedThen([reset(undefined, { status: "waiting" })]),
    ],
    [
      "a queued refresh",
      "queued now",
      () => failedThen([], [later({ status: "pending", jobs: undefined })]),
    ],
    [
      "a reset that started before the failed run's re-run ended",
      "in teardown › spi down now",
      () => failedThen([runningReset()], [], rerun(590, 600)),
    ],
    [
      "a reset in progress from before a second failure",
      "in teardown › spi down now",
      () =>
        failedThen(
          [runningReset()],
          [
            stopped({
              createdAt: at(60),
              updatedAt: at(90),
              conclusion: "failure",
              jobs: [failedJob(65, 90)],
            }),
          ],
        ),
    ],
    [
      "a reset that started before an older run's re-run ended, beyond the eight attempts kept",
      "in teardown › spi down now",
      () =>
        failedThen(
          [runningReset()],
          Array.from({ length: 8 }, (_, i) =>
            stopped({
              createdAt: at(-50 + i),
              updatedAt: at(-30 + i),
              conclusion: "failure",
              jobs: [failedJob(-45 + i, -30 + i)],
            }),
          ),
          rerun(590, 600),
        ),
    ],
    ["a reset whose jobs are unread", "in progress now", () => failedThen([reset(undefined)])],
    [
      "a reset with no job started",
      "in progress now",
      () => failedThen([reset([{ ...job("declare", 5, undefined, []), status: "queued" }])]),
    ],
    [
      "a re-run reset shown with its first attempt's jobs",
      "in teardown › spi down now",
      () => failedThen([{ ...runningReset(), attempt: 2 }]),
    ],
    [
      "a reset with a job whose start is missing",
      "in teardown › spi down now",
      () => {
        const run = runningReset();
        const [first, ...rest] = run.jobs ?? [];
        return failedThen([
          { ...run, jobs: [...untimed("startedAt", first ? [first] : []), ...rest] },
        ]);
      },
    ],
    ...(["refresh", "reset"] as const).map((kind): [string, string, () => Facts] => [
      `a reset, with the ${kind} listing retained,`,
      "in teardown › spi down now",
      () => retained(failedThen([runningReset()]), kind),
    ]),
    ...UNPROVEN.map(([name, build]): [string, string, () => Facts] => [
      `a reset, with ${name},`,
      "in teardown › spi down now",
      () => build([runningReset()]),
    ]),
  ])(
    "%s proves nothing: it stays the operator's, with no re-dispatch advice",
    (_, words, build) => {
      const { model } = project(build());
      const queued = model.queue.items.find(({ kind }) => kind === "stack");
      const { items } = project(build());
      const item = items.find(({ id }) => id === queued?.id);
      const inspected = queued && inspectItem(model, queued, NOW, app);
      const rows = environmentLines(today(build()).lines);
      expect(queued?.text).toContain(words);
      expect(rows).toMatchObject([{ section: "blocked", members: [{ id: queued?.id }] }]);
      expect(rows[0]?.members[0]?.steps).toEqual(["Wait for the run in flight."]);
      expect(item).toMatchObject({ actor: "operator", next: "Wait for the run in flight." });
      expect(inspected?.next).toBe("Wait for the run in flight.");
      expect(JSON.stringify([item, inspected])).not.toMatch(/re-dispatch/i);
    },
  );

  const inFlux = "Fix the cause in Wait for Flux, then re-dispatch Refresh.";
  test.each<[string, () => Facts, string]>([
    ["a reset that failed", () => failedThen([ended("failure")]), inFlux],
    ["a reset that was cancelled", () => failedThen([ended("cancelled")]), inFlux],
    [
      "a refresh that failed",
      () => failedThen([], [stopped({ conclusion: "failure" })]),
      "Fix the cause the last attempt names, then re-dispatch Refresh.",
    ],
  ])("%s without clearing it leaves it the operator's again", (_, build, next) => {
    const { item, inspected, rows } = failedItem(build());
    expect(rows).toMatchObject([{ section: "blocked", members: [{ id: "stack:900" }] }]);
    expect(item).toMatchObject({ actor: "operator", next });
    expect(inspected?.next).toBe(next);
  });

  test("the status names the job the run that set maintenance failed in, and the version stands apart", () => {
    const { model, env, item } = failedItem(failedThen([]));
    const target = model.stack.maintenance.run?.target;
    expect(model.stack.maintenance.run?.id).toBe(900);
    expect(env.status?.reason).toBe(`Refresh ${target} failed ${at(-60)}, at Wait for Flux`);
    expect(item?.title).toBe(`Refresh ${target} failed and holds the environment in maintenance`);
    expect(env.version).toMatch(/^v\d/);
    expect(env.version).toBe(model.stack.running?.version);
  });

  test("it interrupts whether or not the run in flight is handling it, and after that run ends", () => {
    for (const resets of [
      [runningReset()],
      [reset(undefined, { status: "queued" })],
      [ended("failure")],
    ])
      expect(failedItem(failedThen(resets)).attention).toBe("interrupt");
  });
});

const clearedReset = (
  over: Partial<LifecycleRun> = {},
  verify = job("verify", 600, 640, [["Clear maintenance", "success"]]),
) =>
  reset([...declared(), drained(), verify], {
    status: "completed",
    conclusion: "success",
    updatedAt: at(650),
    ...over,
  });

/** Every listing read whole after the reset ended, and every run's jobs read whole at its updatedAt. */
function wholeReads(facts: Facts, listedAt = at(700)): Facts {
  const data = lifecycle(facts);
  data.whole = { refresh: listedAt, upgrade: listedAt, reset: listedAt };
  data.jobsWhole = Object.fromEntries(
    [...data.refresh, ...data.upgrade, ...(data.reset ?? [])].map((run) => [
      `${run.id}#${run.attempt}`,
      run.updatedAt,
    ]),
  );
  return facts;
}

function recovery(facts: Facts) {
  const { model, items } = project(facts);
  return {
    stack: model.stack,
    item: items.find(({ id }) => id === "stack:900"),
    rows: environmentLines(today(facts).lines),
  };
}

describe("a green reset after a failed refresh", () => {
  test("proven by whole reads, it supersedes the failure: ready, no item, no Blocked row", () => {
    const { stack, item, rows } = recovery(wholeReads(failedThen([clearedReset()])));
    expect(stack.attempts).toEqual([]);
    expect(stack.deployable.state).toBe("yes");
    expect(stack.running).toBeUndefined();
    const named = recovery(wholeReads(failedThen([clearedReset({ target: "v9.9.9" })])));
    expect(named.stack.running).toMatchObject({ version: "v9.9.9", source: "green env-reset" });
    expect(item).toBeUndefined();
    expect(rows).toEqual([]);
  });

  test.each<[string, (facts: Facts) => Facts]>([
    ["no listing read whole", (facts) => facts],
    ["the refresh listing retained", (facts) => retained(wholeReads(facts), "refresh")],
    [
      "the reset listing read before the reset ended",
      (facts) => {
        const data = lifecycle(wholeReads(facts));
        data.whole = { ...data.whole, reset: at(640) };
        return facts;
      },
    ],
    [
      "the reset's jobs read at an older updatedAt",
      (facts) => {
        const data = lifecycle(wholeReads(facts));
        data.jobsWhole = { ...data.jobsWhole, [`${46_298_877_101}#1`]: at(600) };
        return facts;
      },
    ],
    [
      "a later green reset whose jobs were not read whole",
      (facts) => {
        lifecycle(wholeReads(facts)).reset?.unshift(
          reset(
            [
              job("declare", 661, 690, [
                ["Gate on declaration presence and confirmation", "success"],
              ]),
            ],
            {
              id: 46_298_877_150,
              createdAt: at(660),
              updatedAt: at(690),
              status: "completed",
              conclusion: "success",
            },
          ),
        );
        return facts;
      },
    ],
    [
      "a later reset that failed and set nothing",
      (facts) => {
        const data = lifecycle(facts);
        data.reset?.unshift(
          reset(
            [
              job("declare", 700, 710, [
                ["Gate on declaration presence and confirmation", "failure"],
              ]),
            ],
            {
              id: 46_298_877_200,
              createdAt: at(695),
              updatedAt: at(710),
              status: "completed",
              conclusion: "failure",
            },
          ),
        );
        return wholeReads(facts, at(720));
      },
    ],
  ])("with %s, the failure stays away but readiness is not claimed", (_, prove) => {
    const { stack, item, rows } = recovery(prove(failedThen([clearedReset()])));
    expect(stack.attempts).toEqual([]);
    expect(stack.deployable).toEqual({ state: "unknown", reason: RECOVERY_UNPROVEN });
    expect(recoveryUnproven(stack)).toBe(true);
    expect(item).toBeUndefined();
    expect(rows).toEqual([]);
  });

  test("a later cancelled refresh that set nothing stays an attempt but files no item while unproven", () => {
    const facts = failedThen(
      [clearedReset()],
      [
        stopped({
          createdAt: at(660),
          updatedAt: at(690),
          conclusion: "cancelled",
          jobs: [job("refresh", 661, 690, [["spi reconcile", "cancelled"]])],
        }),
      ],
    );
    const unproven = recovery(facts);
    expect(unproven.stack.attempts.map(({ run }) => run.id)).toEqual([901]);
    expect(unproven.stack.deployable.reason).toBe(RECOVERY_UNPROVEN);
    expect(environmentLines(today(facts).lines)).toEqual([]);
    expect(project(facts).model.queue.items.filter(({ kind }) => kind === "stack")).toEqual([]);
    expect(recovery(wholeReads(facts)).stack.deployable.state).toBe("yes");
  });

  test.each<[string, () => Facts]>([
    ["the reset failed", () => failedThen([ended("failure")])],
    [
      "the reset is green with Clear maintenance skipped",
      () =>
        failedThen([clearedReset({}, job("verify", 600, 640, [["Clear maintenance", "skipped"]]))]),
    ],
    [
      "the reset's Clear maintenance has no end",
      () =>
        failedThen([
          clearedReset(
            {},
            {
              ...job("verify", 600, 640, [["Clear maintenance", "success"]]),
              steps: [
                {
                  number: 1,
                  name: "Clear maintenance",
                  status: "completed",
                  conclusion: "success",
                  startedAt: at(600),
                },
              ],
            },
          ),
        ]),
    ],
    [
      "the reset cleared maintenance and then failed",
      () =>
        failedThen([
          clearedReset(
            { conclusion: "failure" },
            job("verify", 600, 640, [
              ["Clear maintenance", "success", 600, 610],
              ["Require deployable status", "failure", 610, 640],
            ]),
          ),
        ]),
    ],
    [
      "the reset started before the failure ended",
      () => failedThen([clearedReset()], [], { updatedAt: at(30), jobs: [failedJob(-115, 30)] }),
    ],
    [
      "the reset was dispatched before the failure",
      () => failedThen([clearedReset({ createdAt: at(-200) })]),
    ],
    [
      "the failure was re-run and ended after the reset started",
      () => failedThen([clearedReset()], [], rerun(590, 600)),
    ],
    ...UNPROVEN.map(([name, build]): [string, () => Facts] => [
      name,
      () => build([clearedReset()]),
    ]),
  ])("when %s, the failure stands as on main", (_, build) => {
    const { stack, item, rows } = recovery(wholeReads(build()));
    expect(stack.attempts.map(({ run }) => run.id)).toContain(900);
    expect(stack.deployable.state).not.toBe("yes");
    expect(stack.deployable.reason).not.toBe(RECOVERY_UNPROVEN);
    expect(item).toBeDefined();
    expect(rows).toMatchObject([{ section: "blocked" }]);
  });

  test("a later cancelled refresh that started before the clear ended leaves readiness unproven", () => {
    const facts = failedThen(
      [clearedReset()],
      [
        stopped({
          createdAt: at(590),
          updatedAt: at(690),
          conclusion: "cancelled",
          jobs: [job("refresh", 595, 690, [["spi reconcile", "cancelled"]])],
        }),
      ],
    );
    const { stack, item, rows } = recovery(wholeReads(facts));
    expect(stack.attempts.map(({ run }) => run.id)).toEqual([901]);
    expect(stack.deployable.reason).toBe(RECOVERY_UNPROVEN);
    expect(item).toBeUndefined();
    expect(rows).toEqual([]);
  });

  test("after only a cancelled refresh, the reset's clear reads ready only on whole reads", () => {
    const facts = failedThen([clearedReset()], [], { conclusion: "cancelled" });
    expect(recovery(facts).stack.deployable.reason).toBe(RECOVERY_UNPROVEN);
    expect(recovery(wholeReads(facts)).stack.deployable.state).toBe("yes");
  });

  test.each<[string, (facts: Facts) => Facts]>([
    [
      "a refresh listing unread that hides the failure",
      (facts) => {
        const data = lifecycle(wholeReads(facts));
        data.refresh = data.refresh.filter(({ id }) => id !== 900);
        data.whole = { upgrade: at(700), reset: at(700) };
        return facts;
      },
    ],
    [
      "the lifecycle area failed this sweep",
      (facts) => {
        wholeReads(facts).lifecycle.error = "HTTP 502";
        return facts;
      },
    ],
    [
      "eight later quiet cancellations, the newest with jobs unread",
      (facts) => {
        const data = lifecycle(facts);
        const base = data.refresh.find(({ id }) => id === 900) as LifecycleRun;
        data.refresh.unshift(
          ...Array.from(
            { length: 8 },
            (_, i): LifecycleRun => ({
              ...base,
              id: 980 + i,
              createdAt: at(660 + i * 10),
              updatedAt: at(665 + i * 10),
              conclusion: "cancelled",
              jobs: [job("refresh", 661 + i * 10, 665 + i * 10, [["spi reconcile", "cancelled"]])],
            }),
          ),
        );
        wholeReads(facts);
        delete lifecycle(facts).jobsWhole?.[`${987}#1`];
        return facts;
      },
    ],
    [
      "a later failed reset with an unorderable updatedAt",
      (facts) => {
        lifecycle(facts).reset?.unshift(
          reset(
            [
              job("declare", 700, 710, [
                ["Gate on declaration presence and confirmation", "failure"],
              ]),
            ],
            {
              id: 46_298_877_300,
              createdAt: at(695),
              updatedAt: "not a time",
              status: "completed",
              conclusion: "failure",
            },
          ),
        );
        return wholeReads(facts, at(720));
      },
    ],
  ])("with %s, a reset's clear does not read ready", (_, change) => {
    const { stack, item, rows } = recovery(change(failedThen([clearedReset()])));
    expect(stack.deployable).toEqual({ state: "unknown", reason: RECOVERY_UNPROVEN });
    expect(item).toBeUndefined();
    expect(rows).toEqual([]);
  });

  test.each<[string, () => Facts]>([
    [
      "an earlier cancelled refresh retried and queued",
      () =>
        failedThen(
          [clearedReset()],
          [
            stopped({
              createdAt: at(-300),
              updatedAt: at(700),
              status: "queued",
              conclusion: undefined,
              attempt: 2,
              jobs: undefined,
            }),
          ],
        ),
    ],
    [
      "the failure itself re-run and queued",
      () =>
        failedThen([clearedReset()], [], {
          status: "queued",
          conclusion: undefined,
          attempt: 2,
          updatedAt: at(700),
          jobs: undefined,
        }),
    ],
  ])("with %s, the superseded failure is not filed again", (_, build) => {
    const { stack, item, rows } = recovery(wholeReads(build()));
    expect(item).toBeUndefined();
    expect(rows.filter(({ section }) => section === "blocked")).toEqual([]);
    expect(stack.deployable.state).toBe("no");
  });

  test("an unproven clear holds lane re-runs and the wait, and hands the rollout and upstream planners a hold", () => {
    const unproven = project(failedThen([clearedReset()])).model;
    expect(heldText(unproven.stack)).toBe(RECOVERY_UNPROVEN);
    const [wait] = gates(unproven).lanes;
    expect(wait).toMatchObject({
      type: "rerun-when-deployable",
      disabled: true,
      reason: RECOVERY_UNPROVEN,
    });
    const proven = project(wholeReads(failedThen([clearedReset()]))).model;
    expect(heldText(proven.stack)).toBeUndefined();
    expect(gates(proven).lanes[0]?.disabled).toBeUndefined();
  });

  test("a later failed refresh stands under its own id, and the superseded one stays away", () => {
    const facts = wholeReads(
      failedThen(
        [clearedReset()],
        [
          stopped({
            createdAt: at(660),
            updatedAt: at(690),
            conclusion: "failure",
            jobs: [failedJob(661, 690)],
          }),
        ],
      ),
    );
    const { model, items } = project(facts);
    expect(model.stack.attempts.map(({ run }) => run.id)).toEqual([901]);
    expect(items.map(({ id }) => id)).toContain("stack:901");
    expect(items.map(({ id }) => id)).not.toContain("stack:900");
  });

  test.each<[string, (facts: Facts) => Facts]>([
    [
      "a refresh in flight after it",
      (facts) => {
        lifecycle(facts).refresh.unshift({
          ...(lifecycle(facts).refresh[0] as LifecycleRun),
          id: 960,
          ...later({
            createdAt: at(660),
            updatedAt: at(680),
            jobs: [job("refresh", 661, undefined, [["spi reconcile", undefined, 662]])],
          }),
        } as LifecycleRun);
        return facts;
      },
    ],
    ["the reset listing retained", (facts) => retained(facts, "reset")],
  ])("with %s, the superseded failure is not offered again", (_, change) => {
    const facts = change(wholeReads(failedThen([clearedReset()])));
    const { stack, item } = recovery(facts);
    expect(stack.attempts.map(({ run }) => run.id)).not.toContain(900);
    expect(item).toBeUndefined();
    expect(stack.deployable.state).not.toBe("yes");
  });
});
