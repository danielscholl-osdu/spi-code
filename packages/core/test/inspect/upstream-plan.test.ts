// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { createHash } from "node:crypto";
import { afterAll, describe, expect, test, vi } from "vitest";
import { upstreamView } from "../../src/brief/upstream.js";
import { builtInFleet, fleetOf } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import { inspectUpstreamPlan } from "../../src/inspect/upstream-plan.js";
import { buildModel } from "../../src/model/index.js";
import { parseRollout } from "../../src/rollout.js";
import { RIB_VOICE } from "../../src/voice.js";
import { UPSTREAM_NOW, UPSTREAM_SERVICES, UPSTREAM_STATES } from "../upstream-states.js";

vi.stubEnv("TZ", "UTC");
afterAll(() => vi.unstubAllEnvs());

const hashes: Record<string, string> = {
  "plan-ready": "b63db6aeb4b7b502858c077984d355ba5c551a020b86179a919770f97830a8f9",
  "pilot-cascade": "693d74e0c493c9e4bf927f5ac6d7e4e7b2a146ba8b143097722b3deacfd1601c",
  "wave-gates": "c45e8e806defe41964169e1f2b33c3af266be582f81361c5095edd58d4f51b8e",
  "fork-stopped": "1589611b8793d702a0055ee0005370c4b1801315db20c2f5c6bb634a0da9097e",
  "same-cause": "99feed13f773c393c9f4a7d0e41c687a7ff39123dca2f4bd58610e76eb7e5c1d",
  "env-held": "a0fdbff49a0b619f3cd380cb97dc5666233cae440b44f4f5f5f44f29ef30c9b8",
};
const cases = Object.entries(UPSTREAM_STATES).map(([name, build]) => {
  const facts = build();
  const context = createContext({
    fleet: fleetOf(builtInFleet(UPSTREAM_SERVICES)),
    rollout: parseRollout(facts.fleet.data?.rollout as string).rollout,
    clock: { now: () => UPSTREAM_NOW },
  });
  const model = buildModel(facts, UPSTREAM_NOW, {}, context);
  return { name, model, board: inspectUpstreamPlan(model, UPSTREAM_NOW, { voice: RIB_VOICE }) };
});

describe("pinned rib upstream-plan parity", () => {
  test.each(cases)(
    "$name matches the whole rib board from identical recorded Facts",
    ({ name, board }) => {
      expect(createHash("sha256").update(JSON.stringify(board)).digest("hex")).toBe(hashes[name]);
      expect(board.sections.some((section) => section.title === "Schedule")).toBe(true);
      expect(board.sections.some((section) => section.title === "Lanes")).toBe(true);
      expect(board.sections.some((section) => section.title === "Waves")).toBe(true);
      expect(board.header.status.label).toBe(
        name === "same-cause" ? "UPSTREAM PLAN PAUSED" : "UPSTREAM PLAN",
      );
    },
  );

  test("by default the plan and Flow name SPI Code where the rib named itself", () => {
    const text = cases
      .flatMap(({ model }) => [
        JSON.stringify(inspectUpstreamPlan(model, UPSTREAM_NOW)),
        JSON.stringify(upstreamView(model.upstream, UPSTREAM_NOW)),
      ])
      .join("\n");
    expect(text).not.toMatch(/\b[Rr]ib\b/);
    for (const said of [
      "you · SPI Code",
      "SPI Code dispatches the cascade at once",
      "Start · SPI Code",
      "in SPI Code · ",
    ])
      expect(text).toContain(said);
  });

  test("every text about the cascade monitor gives its hourly schedule", () => {
    const text = cases
      .flatMap(({ model }) => [
        JSON.stringify(inspectUpstreamPlan(model, UPSTREAM_NOW)),
        JSON.stringify(upstreamView(model.upstream, UPSTREAM_NOW)),
      ])
      .join("\n");
    expect(
      new Set(
        text.match(/[^.;"]*\bmonitor\b/g)?.map((said) => said.split(" ").slice(-2).join(" ")),
      ),
    ).toEqual(new Set(["hourly monitor"]));
    expect(text).not.toMatch(/\b6.hours?\b/);
  });

  test("the fork table follows Flow, with one-word pills and no plan column", () => {
    const scenario = cases.find(({ name }) => name === "wave-gates");
    if (!scenario) throw new Error("Missing wave fixture");
    const table = scenario.board.sections.find(
      (section) => section.kind === "table" && section.title.startsWith("Forks"),
    );
    if (table?.kind !== "table") throw new Error("Missing fork table");
    const flow = upstreamView(scenario.model.upstream, UPSTREAM_NOW);
    expect(
      table.rows.map((row) => (typeof row.fork === "object" ? row.fork.value : row.fork)),
    ).toEqual(flow.rows.map((row) => row.fork));
    for (const row of table.rows) {
      expect(row.plan).toBeUndefined();
      for (const key of ["sync", "cascade", "toMain", "main"]) {
        const cell = row[key];
        expect(typeof cell === "object" ? (cell.badges?.[0]?.text ?? "·") : cell).not.toContain(
          " ",
        );
      }
    }
    expect(flow.rows.find((row) => row.fork === "file")?.line[0]?.text).toBe("ready");
  });
});
