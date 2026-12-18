// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { buildBriefing, todayFleet } from "../src/brief/index";
import { todayLines } from "../src/brief/lines";
import { readLifecycle } from "../src/collect/lifecycle";
import { STACK_REPO as STACK } from "../src/config";
import { createContext, defaultContext } from "../src/context";
import { RecordingExec } from "../src/exec/recording";
import { emptyFacts, type Facts } from "../src/facts";
import { factsSchema } from "../src/facts-schema";
import { Gh } from "../src/forge";
import { buildModel } from "../src/model/index";

// Azure/osdu-spi-stack on 2026-12-18: env-upgrade to v2.5.0 failed at spi up twice (a partial re-run), then a dispatched Environment Reset went green.
const live = JSON.parse(
  readFileSync(new URL("./fixtures/lifecycle-1218/live.json", import.meta.url), "utf8"),
);
const NOW = new Date("2026-12-18T20:03:00Z");
const app = createContext({ words: "app", timeStyle: "instant", clock: { now: () => NOW } });

function answer(path: string): unknown {
  const listing = (kind: "upgrade" | "reset") => ({ total: 1, runs: [live[kind].run] });
  if (path.includes("/workflows/env-upgrade.yml/runs")) return listing("upgrade");
  if (path.includes("/workflows/env-reset.yml/runs")) return listing("reset");
  if (path.includes("/workflows/")) return { total: 0, runs: [] };
  if (path.includes(`/runs/${live.upgrade.run.id}/attempts/2/jobs?`)) return live.upgrade.jobs;
  if (path.includes(`/runs/${live.reset.run.id}/attempts/1/jobs?`)) return live.reset.jobs;
  if (path.includes(`/check-runs/${live.annotations.job}/annotations`))
    return live.annotations.rows;
  if (path === `repos/${STACK}/actions/jobs/${live.annotations.job}/logs`) return live.logExcerpt;
  if (path.includes(`/contents/`) && path.endsWith(`ref=${live.declaration.sha}`))
    return live.declaration.response;
  throw new Error(`Unexpected read ${path}`);
}

async function collect() {
  const exec = new RecordingExec(
    async (_cmd, args) => {
      const path =
        args[args.includes("--paginate") || args.includes("--allow-escape-sequences") ? 2 : 1] ??
        "";
      const value = answer(path);
      const stdout =
        typeof value === "string"
          ? value
          : args.includes("--paginate")
            ? (value as unknown[]).map((v) => JSON.stringify(v)).join("\n")
            : JSON.stringify(value);
      return { stdout, stderr: "", exit: 0 };
    },
    () => {},
  );
  const result = await readLifecycle(new Gh(exec), {}, { runJobs: {}, files: {} }, app);
  expect(result.reads.filter((r) => r.failure)).toEqual([]);
  return result;
}

function factsOf(data: Facts["lifecycle"]["data"]): Facts {
  const facts = emptyFacts();
  facts.github = { at: NOW.toISOString(), data: { repos: {}, planned: {} } };
  facts.lifecycle = { at: NOW.toISOString(), data };
  return factsSchema.parse(facts) as Facts;
}

function project(facts: Facts, context = app) {
  const model = buildModel(facts, NOW, {}, context);
  const briefing = buildBriefing(model, { state: "clear", problems: [] }, NOW, context);
  const items = [...briefing.focus, ...briefing.rest];
  const lines = todayLines(model, items, NOW, context);
  const fleet = todayFleet([], briefing.environment, undefined, { rows: [] } as never, lines, {
    upstream: [],
    deployments: [],
    sources: [],
    stack: model.stack,
  });
  const blocked = lines.filter(
    ({ section, members }) =>
      section === "blocked" && members.some(({ fork }) => fork === "Environment"),
  );
  return { model, items, fleet, blocked };
}

test("the live green reset after the failed v2.5.0 upgrade reads ready on v2.5.0, with no Blocked row", async () => {
  const { data } = await collect();
  expect(data.reset?.[0]).toMatchObject({ id: live.reset.run.id, target: "v2.5.0" });
  expect(Object.keys(data.whole ?? {}).sort()).toEqual([
    "refresh",
    "reset",
    "smoke",
    "sweeper",
    "upgrade",
  ]);
  expect(data.jobsWhole).toEqual({
    [`${live.upgrade.run.id}#2`]: live.upgrade.run.updated_at,
    [`${live.reset.run.id}#1`]: live.reset.run.updated_at,
  });
  const { model, items, fleet, blocked } = project(factsOf(data));
  expect(model.stack.attempts).toEqual([]);
  expect(model.stack.deployable.state).toBe("yes");
  expect(model.stack.running).toMatchObject({ version: "v2.5.0", source: "green env-reset" });
  expect(fleet.environment).toMatchObject({ state: "ready", version: "v2.5.0" });
  expect(blocked).toEqual([]);
  expect(items.filter(({ id }) => id === `stack:${live.upgrade.run.id}`)).toEqual([]);
});

test("without the reset, the same failed upgrade stays Blocked, holding maintenance", async () => {
  const { data } = await collect();
  const { model, fleet, blocked } = project(factsOf({ ...data, reset: [] }));
  expect(model.stack.attempts.map(({ run }) => run.id)).toEqual([live.upgrade.run.id]);
  expect(model.stack.deployable.state).toBe("no");
  expect(fleet.environment.state).toBe("maintenance");
  expect(blocked).toHaveLength(1);
});

test("the default context reads no reset: the failed upgrade still stands", async () => {
  const { data } = await collect();
  const plain = createContext({ ...defaultContext, clock: { now: () => NOW } });
  const { model } = project(factsOf(data), plain);
  expect(model.stack.attempts.map(({ run }) => run.id)).toEqual([live.upgrade.run.id]);
  expect(model.stack.deployable.state).toBe("no");
  expect(model.stack.running).toBeUndefined();
});
