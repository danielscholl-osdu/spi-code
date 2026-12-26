// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PhaseStop } from "@spi-code/core";
import { expect, it } from "vitest";
import {
  driveMerge,
  mergeSimulation,
  need,
  useMergeFixture,
  validSweep,
} from "../../test/merge-pr-fixture.js";

useMergeFixture();

// As long as driveMerge's own default, so a restart can come more than 15 minutes after a kill.
const MINUTES = 20;

it.each([
  "kill",
  "pause",
  "end",
  "hold",
  "delete",
  "settle",
  "newer",
  "moved main",
  "quit",
  "flag off",
])(
  "does not widen the Merge approval when %s interrupts each GitHub call",
  async (action) => {
    const captured = await validSweep();
    const baseline = mergeSimulation(captured, 9);
    baseline.read();
    const minutes = [baseline.midway()];
    for (let minute = 1; minute < MINUTES; minute++) {
      await baseline.drive();
      baseline.tick();
      minutes.push(baseline.midway());
    }
    const points = baseline.calls;
    expect(baseline.log).toHaveLength(5);
    await baseline.close();
    for (let point = 1; point <= points; point++) {
      // One whole minute before the call, so the runner has in memory what a full run would.
      const start = Math.max(minutes.filter(({ calls }) => calls < point).length - 2, 0);
      const sim = mergeSimulation(captured, 9, false, false, false, need(minutes[start]));
      const { threadId, phaseId } = sim.input;
      const input = { threadId, phaseId, confirmation: "" as const };
      let permitted: number | undefined;
      let quit: Promise<void> | undefined;
      let heldAlreadySent = false;
      try {
        sim.interrupt(point, (command) => {
          permitted = sim.log.length + Number(command === "send");
          switch (action) {
            case "kill":
            case "flag off":
              sim.kill();
              break;
            case "pause":
            case "end":
              sim.phases.operate(action, input, "You");
              break;
            case "hold": {
              const { service, repo } = need(sim.rows.find((row) => row.service === "last"));
              heldAlreadySent =
                sim.log.includes(service) ||
                sim.phases.attempt(phaseId, service)?.state === "sending";
              const stop: PhaseStop = {
                service,
                repo,
                id: "stop",
                at: new Date(sim.t).toISOString(),
                code: "main-failed",
                run: 31,
              };
              sim.phases.updateStops(phaseId, [stop]);
              sim.phases.operate("hold", { ...input, stopId: stop.id }, "You", [stop]);
              break;
            }
            case "delete":
              sim.delete();
              break;
            case "settle":
              sim.settle();
              break;
            case "newer":
              sim.moveMain(true);
              break;
            case "moved main":
              sim.moveMain(false);
              break;
            case "quit":
              quit = sim.runner.pauseForQuit();
              break;
          }
        });
        await driveMerge(sim, MINUTES - start);
        await quit;
        expect(permitted, `call ${point} was not exercised`).toBeDefined();
        if (action !== "hold")
          expect(sim.log.length, `${action} at call ${point}`).toBeLessThanOrEqual(need(permitted));
        else expect(sim.log.includes("last"), `hold at call ${point}`).toBe(heldAlreadySent);
        if (action === "kill" || action === "flag off") {
          const before = sim.log.length;
          sim.restart(action !== "flag off");
          await driveMerge(sim);
          expect(sim.log).toHaveLength(action === "flag off" ? before : 5);
        }
      } finally {
        await sim.close();
      }
    }
  },
  60_000,
);
