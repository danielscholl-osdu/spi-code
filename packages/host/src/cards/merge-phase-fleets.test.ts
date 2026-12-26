// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import { mergeSimulation, need, useMergeFixture, validSweep } from "../../test/merge-pr-fixture.js";

useMergeFixture();

it.each([0, 70, 140])(
  "keeps Merge safe through 70 seeded fleets, starting at %d",
  async (start) => {
    const captured = await validSweep();
    for (let seed = start + 1; seed <= start + 70; seed++) {
      const mode = seed % 10;
      const sim = mergeSimulation(captured, seed, mode === 4, mode === 2);
      try {
        const last = need(sim.rows.at(-1));
        if (mode === 0) last.changedHead = true;
        if (mode === 1) last.approvalGone = true;
        if (mode === 2) last.approvalGone = false;
        if (mode === 3) need(sim.rows[0]).red = true;
        if (mode === 5) need(sim.rows[0]).unread = true;
        if (mode === 6) need(sim.rows[0]).filtered = true;
        if (mode === 7) last.otherCommit = true;
        if (mode === 8) last.auto = true;
        sim.read();
        // Only the scheduled fleet waits: every other one has sent its last merge by minute 14.
        const minutes = mode === 4 ? 50 : 25;
        for (let minute = 0; minute < minutes; minute++) {
          await sim.drive();
          sim.tick();
        }
        const wanted = mode === 3 || mode === 5 ? 1 : [0, 1, 2, 7, 8].includes(mode) ? 4 : 5;
        const { threadId, phaseId } = sim.input;
        const stored = sim.phases.readStored({ threadId, phaseId });
        expect(
          sim.log,
          `seed ${seed}: ${sim.calls} calls, ${JSON.stringify(stored.phase.targets)}; ${JSON.stringify(sim.plan)}`,
        ).toHaveLength(wanted);
        if (mode === 3)
          expect(stored.phase.stops).toMatchObject([{ code: "main-failed", service: "first" }]);
        if ([0, 1, 2, 7, 8].includes(mode))
          expect(stored.phase.state, `seed ${seed}`).toBe("finished");
        if ([4, 6, 9].includes(mode)) expect(stored.phase.state).toBe("done");
      } finally {
        await sim.close();
      }
    }
  },
  60_000,
);
