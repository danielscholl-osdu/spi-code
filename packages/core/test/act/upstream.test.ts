// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";

import { forkActions, planActions } from "../../src/act/upstream.js";
import { PREPARE, RERUN_CASCADE, START } from "../../src/act/upstream-targets.js";
import { type ActionItem, bindingSchema, commandText } from "../../src/act/verbs.js";
import { builtInFleet, fleetOf } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import type { Facts } from "../../src/facts.js";
import { inspectUpstreamPlan } from "../../src/inspect/upstream-plan.js";
import { buildModel, type Model } from "../../src/model/index.js";
import { parseRollout } from "../../src/rollout.js";
import {
  cascading,
  envHeld,
  heldFacts,
  pausedFacts,
  planReadyFacts,
  prepared,
  stoppedFacts,
  UPSTREAM_NOW,
  UPSTREAM_SERVICES,
  upstreamFacts,
  waveFacts,
} from "../upstream-states.js";

function modelOf(f: Facts): Model {
  return buildModel(
    f,
    UPSTREAM_NOW,
    {},
    createContext({
      fleet: fleetOf(builtInFleet(UPSTREAM_SERVICES)),
      rollout: parseRollout(f.fleet.data?.rollout as string).rollout,
    }),
  );
}

function fork(m: Model, service: string) {
  const f = m.upstream.forks.find((x) => x.service === service);
  if (!f) throw new Error(`no ${service}`);
  return f;
}

function opts(m: Model) {
  return { swept: m.sweptAt ?? "", load: m.lanes, now: UPSTREAM_NOW };
}

function binding(a: ActionItem) {
  expect(a.disabled).toBeUndefined();
  expect(a.reason).toBeUndefined();
  expect(a.confirm).toBeDefined();
  return bindingSchema.parse(a.binding);
}

describe("upstream planning", () => {
  test("the primary press prepares the pilot and nothing merges", () => {
    const m = modelOf(planReadyFacts());
    const a = planActions(m.upstream, opts(m));
    const b = binding(a.primary);
    expect(b.item).toBe("upstream");
    expect(b.verb).toBe(PREPARE.id);
    expect(b.targets.map((t) => t.label)).toEqual(["partition", "indexer-queue"]);
    const t = b.targets[0];
    if (!t) throw new Error("fixture has a pilot");
    expect(commandText(PREPARE, t)).toBe("gh workflow run sync.yml -R Azure/osdu-spi-partition");
    expect(a.primary.confirm?.body).toContain("Nothing merges, and no lane is taken.");
  });

  test("a template rollout PR still open keeps Start off the fork", () => {
    const f = upstreamFacts();
    prepared(f, "partition");
    const m = modelOf(f);
    expect(fork(m, "partition").wait).toContain("template");
    expect(forkActions(m.upstream, fork(m, "partition"), opts(m)).primary.disabled).toBe(true);
  });

  test("Start merges the sync PR, then dispatches the cascade with its tracking issue", () => {
    const m = modelOf(waveFacts());
    const b = binding(planActions(m.upstream, opts(m)).primary);
    expect(b.verb).toBe(START.id);
    expect(b.targets.map((t) => t.label.split(" ")[0])).toEqual(["file", "workflow"]);
    const t = b.targets[0];
    if (!t) throw new Error("fixture has a Start target");
    expect(commandText(START, t)).toBe(
      `gh pr merge ${t.number} -R Azure/osdu-spi-file --merge && gh workflow run cascade.yml -R Azure/osdu-spi-file -f issue_number=${t.issue}`,
    );
  });

  test("Review is a link, never a verb", () => {
    const m = modelOf(waveFacts());
    const a = forkActions(m.upstream, fork(m, "schema"), opts(m));
    expect(a.primary).toEqual({
      type: "act",
      label: "Nothing to press",
      disabled: true,
      reason: "the Sync to Main PR auto-merges when green",
    });
    expect(a.secondary).toEqual([]);
  });

  test("a stopped cascade waits for a fix on fork_integration before Re-run", () => {
    const m = modelOf(waveFacts());
    const s = fork(m, "storage");
    expect(s.stop?.fixLanded).toBe(false);
    expect(forkActions(m.upstream, s, opts(m)).primary.disabled).toBe(true);
  });

  test("Re-run dispatches the cascade again with the tracking issue", () => {
    const m = modelOf(stoppedFacts());
    const s = fork(m, "storage");
    const b = binding(forkActions(m.upstream, s, opts(m)).primary);
    expect(b.item).toBe("upstream:storage");
    expect(b.verb).toBe(RERUN_CASCADE.id);
    expect(b.targets[0]?.issue).toBe(s.tracking?.number);
  });

  test("a landed fix does not open Re-run while the environment is held", () => {
    const m = modelOf(heldFacts());
    const s = fork(m, "storage");
    expect(s.stop?.fixLanded).toBe(true);
    expect(m.upstream.reruns).toEqual([]);
    const own = forkActions(m.upstream, s, opts(m)).primary;
    expect(own.disabled).toBe(true);
    expect(own.label).toBe("Re-run the cascade · the environment is held");
    expect(own.reason).toBe("the environment is held");
    expect(planActions(m.upstream, opts(m)).secondary.map((a) => a.label)).toContain(
      "Re-run storage's cascade · the environment is held",
    );
  });

  test("Prepare is not gated on the environment", () => {
    const m = modelOf(envHeld(planReadyFacts()));
    expect(m.upstream.envHeld).toBeDefined();
    const a = forkActions(m.upstream, fork(m, "partition"), opts(m));
    expect(binding(a.primary).verb).toBe(PREPARE.id);
  });

  test("global blocking strips live bindings and confirmations but preserves existing waits", () => {
    const m = modelOf(waveFacts());
    const open = planActions(m.upstream, opts(m));
    const blocked = planActions(m.upstream, { ...opts(m), blocked: "no repo scope" });
    expect(blocked.secondary).toHaveLength(open.secondary.length);
    for (const [i, a] of [open.primary, ...open.secondary].entries()) {
      const off = [blocked.primary, ...blocked.secondary][i];
      expect(off).toEqual(
        a.disabled
          ? a
          : {
              type: "act",
              label: a.label,
              disabled: true,
              reason: "no repo scope",
            },
      );
    }
    const own = forkActions(m.upstream, fork(m, "file"), { ...opts(m), blocked: "no repo scope" });
    expect(own.primary.reason).toBe("no repo scope");
    expect(own.primary.binding).toBeUndefined();
    expect(own.primary.confirm).toBeUndefined();
  });
});

describe("upstream reason sources", () => {
  function everyAction(m: Model, extra: { blocked?: string } = {}) {
    const o = { ...opts(m), ...extra };
    return [
      planActions(m.upstream, o),
      ...m.upstream.forks.map((f) => forkActions(m.upstream, f, o)),
    ].flatMap((a) => [a.primary, ...a.secondary]);
  }

  test("every disabled action in every recorded state gives a reason, and no enabled one does", () => {
    let reasons = 0;
    for (const facts of [
      planReadyFacts,
      waveFacts,
      stoppedFacts,
      heldFacts,
      pausedFacts,
      upstreamFacts,
    ]) {
      for (const a of everyAction(modelOf(facts()))) {
        expect(Boolean(a.reason), a.label).toBe(a.disabled === true);
        if (a.reason) reasons++;
      }
    }
    expect(reasons).toBeGreaterThan(10);
  });

  test("each wait gives the reason of the branch that holds it", () => {
    const w = modelOf(waveFacts());
    const storage = forkActions(w.upstream, fork(w, "storage"), opts(w)).primary;
    expect(storage.reason).toBe("once a fix lands on fork_integration");
    const p = modelOf(pausedFacts());
    const paused = planActions(p.upstream, opts(p)).primary;
    expect(paused.label).toMatch(/^Paused · /);
  });

  test("a lane wait names the unread lane on Start, Dispatch and Re-run", () => {
    const f = stoppedFacts();
    cascading(f, "workflow");
    const workflow = "Azure/osdu-spi-workflow";
    const runs = f.runs.data?.[workflow];
    const tracking = f.github.data?.repos[workflow]?.issues.find((i) =>
      i.labels.includes("cascade-active"),
    );
    if (!runs || !tracking) throw new Error("fixture has a workflow cascade");
    runs.cascade = [];
    tracking.labels = ["upstream-sync"];
    const m = modelOf(f);
    const reasons = (unread?: string) =>
      ["file", "workflow", "storage"].map((service) => {
        const load = { ...m.lanes, cap: 0, ...(unread ? { unread } : {}) };
        const { label, reason } = forkActions(m.upstream, fork(m, service), {
          ...opts(m),
          load,
        }).primary;
        return [label, reason];
      });
    for (const [why, unread] of [
      ["waits for a lane"],
      ["lanes unknown until fork workflow runs are read", "fork workflow runs"],
    ] as const)
      expect(reasons(unread)).toEqual([
        [`Start · ${why}`, why],
        [`Dispatch cascade · ${why}`, why],
        [`Re-run the cascade · ${why}`, why],
      ]);
  });

  test("the plan says the lanes are unknown, not full, until the runs are read", () => {
    const f = waveFacts();
    for (const pr of f.github.data?.repos["Azure/osdu-spi-schema"]?.prs ?? [])
      pr.reviewDecision = "APPROVED";
    f.runs = {};
    const m = modelOf(f);
    const why = "lanes unknown until fork workflow runs are read";
    const { primary, secondary } = planActions(m.upstream, opts(m));
    expect(primary).toMatchObject({ label: `Nothing to press yet · ${why}`, reason: why });
    expect(secondary[0]).toMatchObject({ label: `Start file · ${why}`, reason: why });
    const plan = JSON.stringify(inspectUpstreamPlan(m, UPSTREAM_NOW));
    expect(plan).toContain("Lanes unknown until fork workflow runs are read: file is ready");
    expect(plan).not.toMatch(/waits? for a lane/i);
  });

  test("a scope block leaves existing waits their own reason", () => {
    const m = modelOf(waveFacts());
    const open = everyAction(m);
    const blocked = everyAction(m, { blocked: "no repo scope" });
    expect(blocked.some((a) => a.reason === "no repo scope")).toBe(true);
    for (const [i, a] of blocked.entries()) {
      const was = open[i];
      if (!was) throw new Error("same actions either way");
      expect(a.reason).toBe(was.disabled ? was.reason : "no repo scope");
    }
  });
});
