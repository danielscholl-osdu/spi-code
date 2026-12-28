// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import {
  driveMerge,
  mergeSimulation,
  need,
  useMergeFixture,
  validSweep,
} from "../../test/merge-pr-fixture.js";
import { rolloutNotice } from "../threads/rollout-notice.js";
import { phaseSilence } from "./phase-alerts.js";

useMergeFixture();

type Sim = ReturnType<typeof mergeSimulation>;
const MINUTE = 60_000;
const noticesOf = ({ lines }: Sim) =>
  lines.flatMap((line) => {
    const notice = rolloutNotice(line);
    return notice ? [notice] : [];
  });
const bodiesOf = (sim: Sim) => noticesOf(sim).map(({ title, body }) => `${title} | ${body}`);
const notesOf = ({ engine, input }: Sim) =>
  engine
    .eventsSince(input.threadId, 0)
    .flatMap((event) => (event.type === "thread.note" ? [event.text] : []));
const shaOf = (sim: Sim) => sim.draft.commit.sha.slice(0, 7);

async function using(sim: Sim, run: (sim: Sim) => Promise<void>) {
  try {
    await run(sim);
  } finally {
    await sim.close();
  }
}

function holdRed(sim: Sim, service: string) {
  const { threadId, phaseId } = sim.input;
  const stops = sim.phases.read(phaseId)?.stops ?? [];
  const stopId = need(stops.find((stop) => stop.service === service)).id;
  sim.phases.operate("hold", { threadId, phaseId, confirmation: "", stopId }, "You", stops);
}

/** Heartbeats 30 seconds apart with no read between them. */
function beat(sim: Sim, silence: () => void, minutes: number) {
  for (let i = 0; i < minutes * 2; i++) {
    sim.tick(MINUTE / 2, false);
    silence();
  }
}

it("sends a whole Merge as two notices, the sync warning and Done, across restarts", async () => {
  await using(mergeSimulation(await validSweep(), 9, true), async (sim) => {
    await driveMerge(sim, 8);
    sim.restart();
    await driveMerge(sim, 42);
    sim.restart();
    await driveMerge(sim, 3);
    expect(sim.log).toHaveLength(5);
    expect(bodiesOf(sim)).toEqual([
      expect.stringMatching(
        new RegExp(
          `^Rollout ${shaOf(sim)} \\| 5 approved pull requests are not merged\\. The scheduled sync runs at \\d\\d:\\d\\d and rebuilds every open template pull request, which dismisses its approval\\.$`,
        ),
      ),
      `Rollout ${shaOf(sim)} | Rollout done. All 5 forks are merged and green on ${shaOf(sim)}.`,
    ]);
    expect(new Set(noticesOf(sim).map(({ id }) => id)).size).toBe(2);
  });
});

it("sends nothing for what the operator does", async () => {
  await using(mergeSimulation(await validSweep(), 9), async (sim) => {
    await driveMerge(sim, 3);
    const { threadId, phaseId } = sim.input;
    const input = { threadId, phaseId, confirmation: "" as const };
    sim.phases.operate("pause", input, "You");
    await driveMerge(sim, 2);
    sim.phases.operate("resume", input, "You");
    await driveMerge(sim, 2);
    sim.phases.operate("end", input, "You");
    await driveMerge(sim, 2);
    expect(noticesOf(sim)).toEqual([]);
  });
});

it("tells one stop once, then the held fork, then its green main", async () => {
  await using(mergeSimulation(await validSweep(), 9), async (sim) => {
    const legal = need(sim.rows.find(({ service }) => service === "legal"));
    legal.red = true;
    await driveMerge(sim, 25);
    sim.restart();
    await driveMerge(sim, 3);
    expect(bodiesOf(sim)).toEqual([
      expect.stringMatching(/^Needs you · Rollout \w{7} \| legal failed CI on main/),
    ]);
    holdRed(sim, "legal");
    await driveMerge(sim, 40);
    expect(bodiesOf(sim).slice(1)).toEqual([
      `Needs you · Rollout ${shaOf(sim)} | Nothing more can be merged. 3 of 5 green on ${shaOf(sim)}. legal is held and storage waits for it.`,
    ]);
    legal.red = false;
    await driveMerge(sim, 3);
    sim.restart();
    await driveMerge(sim, 2);
    expect(notesOf(sim)).toContain(
      `legal's main is green on ${sim.draft.commit.label}. Read from GitHub.`,
    );
    expect(bodiesOf(sim).slice(2)).toEqual([
      `Needs you · Rollout ${shaOf(sim)} | Merge phase ended. 4 pull requests are merged and green. 0 left to review. 1 approved pull request is still open.`,
    ]);
  });
});

it("never calls a held fork green when its main ran no CI", async () => {
  await using(mergeSimulation(await validSweep(), 9), async (sim) => {
    const legal = need(sim.rows.find(({ service }) => service === "legal"));
    legal.red = true;
    await driveMerge(sim, 25);
    holdRed(sim, "legal");
    await driveMerge(sim, 40);
    legal.red = false;
    legal.filtered = true;
    await driveMerge(sim, 3);
    expect(notesOf(sim)).toContain(
      `legal settled on ${sim.draft.commit.label} without a CI run on main. Read from GitHub.`,
    );
    expect(bodiesOf(sim).at(-1)).toContain("CI on main did not run for this change on 1.");
    expect(notesOf(sim).filter((text) => text.startsWith("legal's main is green"))).toEqual([]);
  });
});

it("tells the approval that lands after a Merge ended, once for its head", async () => {
  await using(mergeSimulation(await validSweep(), 9), async (sim) => {
    const last = need(sim.rows.at(-1));
    last.approvalGone = true;
    await driveMerge(sim, 40);
    expect(bodiesOf(sim)).toEqual([
      expect.stringContaining("Merge phase ended. 4 pull requests are merged and green. 1 left"),
    ]);
    last.approvalGone = false;
    await driveMerge(sim, 2);
    sim.restart();
    await driveMerge(sim, 2);
    expect(bodiesOf(sim).slice(1)).toEqual([
      `Needs you · Rollout ${shaOf(sim)} | The pull request is approved on GitHub.`,
    ]);
  });
});

it("tells a newer commit once", async () => {
  await using(mergeSimulation(await validSweep(), 9), async (sim) => {
    await driveMerge(sim, 1);
    sim.moveMain(true, true);
    await driveMerge(sim, 3);
    sim.restart();
    await driveMerge(sim, 3);
    expect(bodiesOf(sim)).toEqual([
      expect.stringMatching(/is on osdu-spi main\. Paused: nothing more is sent\.$/),
    ]);
  });
});

it("tells the newer commit again when the merges chosen to finish first have ended", async () => {
  await using(mergeSimulation(await validSweep(), 9), async (sim) => {
    await driveMerge(sim, 1);
    sim.moveMain(true, true);
    await driveMerge(sim, 3);
    const { threadId, phaseId } = sim.input;
    sim.phases.operate(
      "finish-first",
      { threadId, phaseId, confirmation: "" },
      "You",
      [],
      need(sim.read()?.model?.target.sha),
    );
    await driveMerge(sim, 30);
    sim.restart();
    await driveMerge(sim, 3);
    expect(bodiesOf(sim)).toEqual([
      expect.stringMatching(/\| \w{7} is on osdu-spi main\. Paused/),
      expect.stringMatching(/\| The merges you chose to finish first have ended\. \w{7} is on/),
    ]);
  });
});

it("says no fork is done, approved or green on a read that lacks one", async () => {
  await using(mergeSimulation(await validSweep(), 9), async (sim) => {
    need(sim.rows.at(-1)).unread = true;
    await driveMerge(sim, 50);
    expect(sim.log).toHaveLength(5);
    expect(bodiesOf(sim).filter((body) => /done|all .*(?:approved|green)/iu.test(body))).toEqual(
      [],
    );
    sim.restart();
    await sim.drive(undefined, () => undefined as never);
    expect(bodiesOf(sim).filter((body) => body.includes("Rollout done"))).toEqual([]);
  });
});

it("tells 10 minutes without a read once, and again only after a read", async () => {
  await using(mergeSimulation(await validSweep(), 9), async (sim) => {
    await driveMerge(sim, 2);
    let silence = phaseSilence(sim.phases);
    const unread = () => bodiesOf(sim).filter((body) => body.includes("10 minutes"));
    beat(sim, silence, 9);
    expect(unread()).toEqual([]);
    beat(sim, silence, 2);
    expect(unread()).toEqual([
      expect.stringMatching(
        /^Rollout \w{7} \| GitHub has not been read for 10 minutes\. Last read \d\d:\d\d\. Nothing is sent until it is read\.$/,
      ),
    ]);
    beat(sim, silence, 30);
    sim.restart();
    silence = phaseSilence(sim.phases);
    beat(sim, silence, 30);
    expect(unread()).toHaveLength(1);

    sim.tick();
    await sim.drive();
    beat(sim, silence, 9);
    expect(unread()).toHaveLength(1);
    beat(sim, silence, 2);
    expect(unread()).toHaveLength(2);
  });
});

it("counts no time the computer slept as time without a read", async () => {
  await using(mergeSimulation(await validSweep(), 9), async (sim) => {
    await driveMerge(sim, 2);
    const silence = phaseSilence(sim.phases);
    beat(sim, silence, 1);
    sim.tick(8 * 60 * MINUTE, false);
    silence();
    beat(sim, silence, 5);
    expect(noticesOf(sim)).toEqual([]);
  });
});

it.each([true, false])(
  "warns before the scheduled sync of forks with no pull request only when their pull requests were read: %s",
  async (prsRead) => {
    await using(mergeSimulation(await validSweep(), 9, true), async (sim) => {
      const read = need(sim.read());
      for (const { phaseEvidence } of need(read.model).forks) {
        if (!phaseEvidence) continue;
        phaseEvidence.prsRead = prsRead;
        delete phaseEvidence.pr;
      }
      await sim.drive();
      expect(bodiesOf(sim)).toEqual(
        prsRead
          ? [
              expect.stringMatching(
                /^Rollout \w{7} \| 5 forks have no pull request\. The scheduled sync runs at \d\d:\d\d\.$/,
              ),
            ]
          : [],
      );
    });
  },
);
