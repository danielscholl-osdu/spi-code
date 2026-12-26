// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { createHash } from "node:crypto";
import { afterAll, describe, expect, test, vi } from "vitest";
import { builtInFleet, fleetOf } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import type { Facts } from "../../src/facts.js";
import { inspectUpstreamFork } from "../../src/inspect/upstream-fork.js";
import type { UpstreamBoardOptions } from "../../src/inspect/upstream-shared.js";
import { buildModel, type Model } from "../../src/model/index.js";
import { parseRollout } from "../../src/rollout.js";
import { RIB_VOICE } from "../../src/voice.js";
import {
  cascading,
  planReadyFacts,
  UPSTREAM_NOW,
  UPSTREAM_SERVICES,
  UPSTREAM_STATES,
  upstreamFacts,
  waveFacts,
} from "../upstream-states.js";

vi.stubEnv("TZ", "UTC");
afterAll(() => vi.unstubAllEnvs());

const BLOCKED: UpstreamBoardOptions = {
  blocked: "read-only token",
  extra: [{ kind: "rows", title: "Last action", items: [{ text: "x" }] }],
};

const states: Record<string, { facts: () => Facts; opts?: UpstreamBoardOptions }> = {
  ...Object.fromEntries(Object.entries(UPSTREAM_STATES).map(([name, facts]) => [name, { facts }])),
  "upstream-unread": {
    facts: () => {
      const f = upstreamFacts();
      f.upstream = { ...f.upstream, data: undefined };
      return f;
    },
  },
  "current-and-unread": {
    facts: () => {
      const f = planReadyFacts();
      const data = f.upstream.data as NonNullable<Facts["upstream"]["data"]>;
      data.partition = {
        ...(data.partition as NonNullable<typeof data.partition>),
        commits: [],
        lag: 0,
      };
      data.unit = { ...(data.unit as NonNullable<typeof data.unit>), commits: [], lag: 0 };
      delete data.legal;
      return f;
    },
  },
  "blocked-plus-extra": { facts: waveFacts, opts: BLOCKED },
};

// Captured from the pinned rib's upstreamForkBoard for every fork, in fork order, from identical Facts.
const hashes: Record<string, string> = {
  "plan-ready": "7e5fb4a8fca5d51f5c5691c5804dda350a470e40f0ffd4fc8debea7587930bff",
  "pilot-cascade": "f9ec3898760311f9690687f44fac2bb6e774e3794a4f324685c39de648d1b9be",
  "wave-gates": "051ace78206c799bb06c0ba246b079da7337bd55d3b2f64ef45c016f83ede2fd",
  "fork-stopped": "6ac9bd98e0c519165014208e480c9f30df93ef18c7c984935f683545457a3a69",
  "same-cause": "2f36bd237b1f73a23b1d660b1dcdd2fbd4934c0aeb55f4912e616c2805b132d6",
  "env-held": "02f8d1a065c9a45fd289980cefbf81e1e5b33d2b8258e8a35d56ba56b1bc29d3",
  "upstream-unread": "9efb0aeeed2e8a6d7ffc4da8485180833f98d2ec1cedb9b0d3fc0a2d16517bd7",
  "current-and-unread": "cc8f7545a67d08849483f86caa93474e5b0da3b24013bdeb1ed237bc776749f8",
  "blocked-plus-extra": "83b57cc52cd0d8f02a6421e04dd0a9ed62c5e77f93e625e357e16bae1e3459e7",
};

function modelOf(facts: Facts): Model {
  const context = createContext({
    fleet: fleetOf(builtInFleet(UPSTREAM_SERVICES)),
    rollout: parseRollout(facts.fleet.data?.rollout as string).rollout,
    clock: { now: () => UPSTREAM_NOW },
  });
  return buildModel(facts, UPSTREAM_NOW, {}, context);
}

const cases = Object.entries(states).map(([name, { facts, opts }]) => {
  const model = modelOf(facts());
  const boards = model.upstream.forks.map((f) =>
    inspectUpstreamFork(model, f.service, UPSTREAM_NOW, { ...opts, voice: RIB_VOICE }),
  );
  return { name, model, boards };
});

function board(name: string, service: string) {
  const scenario = cases.find((c) => c.name === name);
  const index = scenario?.model.upstream.forks.findIndex((f) => f.service === service) ?? -1;
  const found = scenario?.boards[index];
  if (!found) throw new Error(`Missing ${name}/${service}`);
  return found;
}

describe("pinned rib upstream-fork parity", () => {
  test.each(cases)(
    "$name matches every rib fork board from identical Facts",
    ({ name, boards }) => {
      expect(createHash("sha256").update(JSON.stringify(boards)).digest("hex")).toBe(hashes[name]);
    },
  );

  test("a stopped cascade says what failed, with no action on that card", () => {
    const b = board("fork-stopped", "storage");
    expect(b.header.status).toEqual({ label: "P1 · CASCADE STOPPED", tone: "error" });
    const failed = b.sections.find((s) => s.title === "What failed");
    if (failed?.kind !== "cards") throw new Error("Missing What failed");
    expect(failed.items[0]?.actions).toBeUndefined();
    expect(failed.items[0]?.fields.map((f) => f.label)).toContain("First error");
  });

  test("held forks name their hold, and the next step comes back to the plan", () => {
    const legal = board("wave-gates", "legal");
    expect(legal.header.status.label).toBe("PREPARED");
    expect(legal.header.chip).toContain("legal");
    const halted = board("plan-ready", "crs-catalog");
    expect(halted.header.status).toEqual({ label: "SYNC HALTS", tone: "error" });
    expect(halted.sections.at(-1)).toEqual({
      kind: "rows",
      items: [
        {
          text: "Back to the upstream plan",
          action: { type: "inspect", payload: { id: "upstream" } },
        },
      ],
    });
  });

  test("a merged sync PR with no cascade names the hourly monitor", () => {
    const facts = waveFacts();
    cascading(facts, "file");
    const file = "Azure/osdu-spi-file";
    const runs = facts.runs.data?.[file];
    const tracking = facts.github.data?.repos[file]?.issues.find((i) =>
      i.labels.includes("cascade-active"),
    );
    if (!runs || !tracking) throw new Error("fixture has a file cascade");
    runs.cascade = [];
    tracking.labels = ["upstream-sync"];
    expect(JSON.stringify(inspectUpstreamFork(modelOf(facts), "file", UPSTREAM_NOW))).toContain(
      "The hourly monitor would dispatch it; this runs it now.",
    );
  });

  test("current and unread forks read as such", () => {
    expect(board("current-and-unread", "partition").header.status.label).toBe("CURRENT");
    expect(board("current-and-unread", "legal").header.status.label).toBe("UNREAD");
    expect(board("upstream-unread", "file").header.status.label).toBe("UNREAD");
  });

  test("by default every fork board names SPI Code where the rib named itself", () => {
    const text = cases
      .flatMap(({ name, model }) =>
        model.upstream.forks.map((f) =>
          JSON.stringify(inspectUpstreamFork(model, f.service, UPSTREAM_NOW, states[name]?.opts)),
        ),
      )
      .join("\n");
    expect(text).not.toMatch(/\b[Rr]ib\b/);
    for (const said of [
      "SPI Code never approves.",
      "SPI Code pauses the wave",
      "SPI Code shows it as Prepared",
    ])
      expect(text).toContain(said);
  });

  test("an unknown or inexact service has no board", () => {
    const { model } = cases[0] as (typeof cases)[number];
    for (const service of ["", "nope", "Partition", " partition", "__proto__", "partition/x"]) {
      expect(inspectUpstreamFork(model, service, UPSTREAM_NOW)).toBeUndefined();
    }
  });
});
