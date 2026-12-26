// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, test } from "vitest";
import { buildBriefing } from "../src/brief/index";
import { nextWhy, rolloutWords, upstreamPrs, watchText } from "../src/brief/rollout";
import { createContext } from "../src/context";
import type { Facts } from "../src/facts";
import { buildModel } from "../src/model/index";
import { upstreamOpens } from "../src/model/rollout";
import { parseRollout } from "../src/rollout";
import { RIB_VOICE } from "../src/voice";
import { fixtureContext } from "./briefing-setup";
import {
  doneFacts,
  environmentFacts,
  heldFacts,
  job,
  merged,
  ready,
  readyFacts,
  rollingFacts,
  settled,
  stoppedFacts,
} from "./flow-states";
import { FIXTURE_NOW, fixtureFacts, proveTemplateFacts } from "./harness";

let context = fixtureContext;
afterEach(() => {
  context = fixtureContext;
});

describe("a change only on main", () => {
  test("raises a P1 Rollout item with the plan, the reach and the schedule", () => {
    context = createContext({
      ...fixtureContext,
      rollout: parseRollout(
        JSON.stringify({
          schema: 1,
          lanes: 2,
          ordering: [{ service: "file", after: ["legal", "schema"] }],
        }),
      ).rollout,
    });
    const m = buildModel(readyFacts(), FIXTURE_NOW, {}, context);
    expect(m.rollout).toMatchObject({ phase: "ready", next: "start", total: 5, merged: 0 });
    const item = m.queue.items.find((i) => i.id === "rollout");
    expect(item).toMatchObject({ rung: 1, cls: "ROLLOUT", scope: "fleet" });
    expect(m.queue.items.some((i) => i.id === "template-set")).toBe(false);
    const b = buildBriefing(m, { state: "clear", problems: [] }, FIXTURE_NOW, context);
    const focus = b.focus.find((f) => f.id === "rollout");
    expect(focus?.verb).toBe("Start rollout");
    expect(focus?.next).toBe("Sync 2 forks to v1.3.0");
    expect(focus?.more?.find((x) => x.label === "Plan")?.text).toBe(
      "3 waves · lanes 2 from rollout.json · file merges after legal and schema",
    );
    expect(focus?.more?.map((x) => x.label)).toEqual(["Plan", "Watch", "Reaches"]);
  });
});

describe("a main run that fails after its merge", () => {
  test("an Environment title on a second attempt stops the line", () => {
    const f = settled(fixtureFacts());
    merged(f, "partition", { conclusion: "failure", attempt: 2, jobs: [job(["timeout"], 2)] });
    expect(buildModel(f, FIXTURE_NOW, {}, context).rollout?.phase).toBe("stopped");
  });
});

describe("every fork on the change", () => {
  function done(ago = 60) {
    const f = settled(fixtureFacts());
    for (const svc of ["partition", "entitlements", "legal", "schema", "file"]) {
      merged(f, svc, {}, ago);
    }
    return f;
  }

  test("a day after the last merge the item leaves the queue", () => {
    expect(buildModel(done(25 * 60), FIXTURE_NOW, {}, context).rollout).toBeUndefined();
  });
});

describe("the rollout file's ordering", () => {
  test("a rule SPI Code cannot read is dropped with a warning", () => {
    const text = JSON.stringify({
      schema: 1,
      lanes: 5,
      ordering: [{ service: "search", after: "storage" }],
    });
    const parsed = parseRollout(text);
    expect(parsed.rollout).toEqual({ lanes: 5, orderingUnread: true });
    expect(parsed.warnings[0]).toContain("an ordering rule SPI Code cannot read");
    expect(parseRollout(text, RIB_VOICE).warnings[0]).toContain(
      "an ordering rule the rib cannot read",
    );
    expect(parseRollout(JSON.stringify({ schema: 2 })).warnings[0]).toContain("SPI Code reads 1;");
    expect(parseRollout(JSON.stringify({ schema: 2 }), RIB_VOICE).warnings[0]).toContain(
      "the rib reads 1;",
    );
  });
});

describe("the states dev/states.ts replays", () => {
  test("each lands in the phase and next press it is named for", () => {
    context = createContext({
      ...fixtureContext,
      rollout: { lanes: 2, ordering: [{ service: "file", after: ["legal", "schema"] }] },
    });
    const phase = (f: Facts) => {
      const r = buildModel(f, FIXTURE_NOW, { reads: proveTemplateFacts(f) }, context).rollout;
      return [r?.phase, r?.next];
    };
    expect(phase(readyFacts())).toEqual(["ready", "start"]);
    expect(phase(rollingFacts({}))).toEqual(["rolling", "merge"]);
    expect(phase(rollingFacts())).toEqual(["rolling", "wait"]);
    expect(phase(stoppedFacts())).toEqual(["stopped", "stopped"]);
    expect(phase(environmentFacts())).toEqual(["rolling", "rerun"]);
    expect(phase(heldFacts())).toEqual(["rolling", "env"]);
    expect(phase(doneFacts())).toEqual(["done", "release"]);
  });
});

describe("a held environment", () => {
  test("an approved PR waits on the environment, not on the next press", () => {
    const f = heldFacts();
    ready(f, "legal");
    const m = buildModel(f, FIXTURE_NOW, { reads: proveTemplateFacts(f) }, context);
    expect(m.rollout?.next).toBe("env");
    expect(m.rollout?.forks.find((x) => x.service === "legal")?.merge).toMatchObject({
      text: "env",
      note: "merges once the environment is deployable",
    });
  });
});

describe("the words around a rollout", () => {
  test("an upstream sync that only halts says so instead of nothing queued", () => {
    const r = buildModel(readyFacts(), FIXTURE_NOW, {}, context).rollout as NonNullable<
      ReturnType<typeof buildModel>["rollout"]
    >;
    const only = {
      ...r,
      schedule: {
        ...r.schedule,
        upstreamForks: 0,
        upstreamMaybe: 0,
        upstreamHalts: ["entitlements"],
      },
    };
    expect(upstreamPrs(only)).toBe("no PR (entitlements halts instead)");
    expect(watchText(only, FIXTURE_NOW)).toMatch(
      /^Upstream sync at 10-13 00:00 opens no PR \(entitlements halts instead\)\. /,
    );
  });

  test("a sync is filtered-only by its queued commits, not by open upstream MRs", () => {
    const filtered = { bucket: "Filtered" as const, paths: ["docs/a.md"] };
    const shared = { bucket: "Shared" as const, paths: ["pom.xml"] };
    const radar = (certain: (typeof filtered)[], possible: (typeof shared)[]) => ({
      services: {
        legal: { state: "clean" as const, queued: 1, mrs: 1, certain, possible },
      },
    });
    const next = { opens: ["legal"], updates: [], halts: [] };
    expect(upstreamOpens(next, radar([filtered], [shared]))).toEqual({
      upstreamForks: 1,
      upstreamMaybe: 1,
      upstreamHalts: [],
    });
  });

  test("the rollout's fingerprint tells an owed re-run from an unjudged environment failure", () => {
    const inputs = (f: Facts) =>
      buildModel(f, FIXTURE_NOW, {}, context).queue.items.find((i) => i.id === "rollout")?.inputs ??
      [];
    const owed = inputs(environmentFacts()).find((x) => x.startsWith("partition:"));
    const unjudged = inputs(heldFacts()).find((x) => x.startsWith("entitlements:"));
    expect(owed).toContain(":rerun");
    expect(unjudged).not.toContain(":rerun");
    expect(unjudged).toContain("Validation failed on the environment's own hold");
  });

  test("the upstream sync counts the PRs it opens and updates, and names what was not read", () => {
    const says = (change: (facts: Facts) => void) => {
      const facts = readyFacts();
      change(facts);
      const { rollout } = buildModel(facts, FIXTURE_NOW, {}, context);
      if (!rollout) throw new Error("fixture has a rollout");
      return watchText(rollout, FIXTURE_NOW).split(" The 10-13 08:00 template sync ")[0];
    };
    const syncPr = (facts: Facts) => {
      const pr = facts.github.data?.repos["Azure/osdu-spi-legal"]?.prs.find(
        ({ number }) => number === 31,
      );
      if (!pr) throw new Error("fixture has legal's sync PR");
      return pr;
    };
    const commits = readyFacts().upstream.data?.legal?.commits ?? [];
    const halts = "Upstream sync at 10-13 00:00 opens no PR (entitlements halts instead).";
    expect(
      says(() => {}),
      "legal's PR holds all it has queued",
    ).toBe(halts);
    expect(
      says((facts) => {
        syncPr(facts).title = `Sync with upstream ${commits[0]?.sha.slice(0, 8)}`;
      }),
    ).toBe(`${halts} 1 prepared PR updates in place.`);
    expect(
      says((facts) => {
        syncPr(facts).title = "Sync with upstream v0.29.1";
      }),
    ).toBe(`${halts} 1 prepared PR may update in place.`);
    expect(
      says((facts) => {
        const pr = syncPr(facts);
        const repo = facts.github.data?.repos["Azure/osdu-spi-legal"];
        if (repo) repo.prs = repo.prs.filter((other) => other !== pr);
      }),
    ).toBe(
      "Upstream sync at 10-13 00:00 opens 1 PR (entitlements halts instead) that share these lanes.",
    );
    expect(
      says((facts) => {
        facts.upstream.data = {};
      }),
    ).toBe("Upstream sync at 10-13 00:00: entitlements halts. 5 forks unread.");
    const settle = (facts: Facts) => {
      const repo = facts.github.data?.repos["Azure/osdu-spi-entitlements"];
      if (!repo) throw new Error("fixture has entitlements");
      repo.issues = repo.issues.filter(({ halt }) => !halt);
      if (facts.radar.data) facts.radar.data.services = {};
      delete facts.upstream.data?.entitlements;
    };
    expect(says(settle)).toBe("Upstream sync at 10-13 00:00 opens no PR. 1 fork unread.");
    expect(
      says((facts) => {
        settle(facts);
        facts.upstream.data = {};
      }),
    ).toBe("Upstream sync at 10-13 00:00: 5 forks unread.");
  });

  test("the evidence leads with main's sha and how far the forks trail it", () => {
    const m = buildModel(readyFacts(), FIXTURE_NOW, {}, context);
    const b = buildBriefing(m, { state: "clear", problems: [] }, FIXTURE_NOW, context);
    const evidence = b.focus.find((f) => f.id === "rollout")?.evidence.map((e) => e.label);
    expect(evidence?.slice(0, 2)).toEqual(["main c0de000", "forks on ea9a2e1"]);
  });

  test("a Ready rollout names the oldest commit unless every fork runs it", () => {
    const cause = (f: Facts) => {
      const { rollout } = buildModel(f, FIXTURE_NOW, {}, context);
      expect(rollout?.phase).toBe("ready");
      return rollout && rolloutWords(rollout, FIXTURE_NOW).cause;
    };
    const facts = readyFacts();
    expect(cause(facts)).toContain("past what the oldest fork runs (ea9a2e1)");
    const repos = Object.values(facts.github.data?.repos ?? {}).filter(({ marker }) => marker);
    const oldest = repos.find(({ marker }) => marker?.startsWith("ea9a2e1"))?.marker;
    expect(new Set(repos.map(({ marker }) => marker)).size).toBeGreaterThan(1);
    for (const repo of repos) repo.marker = oldest;
    expect(cause(facts)).toContain("past what every fork runs (ea9a2e1)");
  });

  test("a fork whose name ends in s takes a bare apostrophe", () => {
    const m = buildModel(stoppedFacts(), FIXTURE_NOW, {}, context);
    expect(nextWhy(m.rollout as NonNullable<typeof m.rollout>)).toMatch(
      /^entitlements' main run failed after its merge\./,
    );
  });
});
