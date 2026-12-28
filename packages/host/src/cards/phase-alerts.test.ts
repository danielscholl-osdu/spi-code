// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  driveMerge,
  mergeSimulation,
  need,
  useMergeFixture,
  validSweep,
} from "../../test/merge-pr-fixture.js";
import { openStore } from "../store/open.js";
import { rolloutNotice } from "../threads/rollout-notice.js";
import { phaseSilence } from "./phase-alerts.js";

useMergeFixture();
afterEach(() => {
  vi.restoreAllMocks();
});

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

const unreadOf = (sim: Sim) => bodiesOf(sim).filter((body) => body.includes("10 minutes"));

/** Reads each minute, changed by `edit`, with the heartbeats between them. */
async function readEach(
  sim: Sim,
  silence: () => void,
  minutes: number,
  edit: (read: ReturnType<Sim["read"]>, sim: Sim) => void = () => {},
) {
  for (let i = 0; i < minutes; i++) {
    sim.tick(MINUTE);
    edit(sim.read(), sim);
    await sim.drive();
    silence();
  }
}

/** Heartbeats 30 seconds apart with no read between them. */
function beat(sim: Sim, silence: () => void, minutes: number) {
  for (let i = 0; i < minutes * 2; i++) {
    sim.tick(MINUTE / 2, false);
    silence();
  }
}

it("sends a whole Merge as two notices, the sync warning and Done, across restarts, and keeps its count", async () => {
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
    expect(sim.phases.read(sim.input.phaseId)?.closed).toMatchObject({
      state: "done",
      count: { green: 5, taking: 5, notRead: 0, noRun: 0 },
    });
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

/** A Merge that ended with one approval gone, so no phase is sending and the rollout is in Reviews. */
async function inReviews(sim: Sim) {
  need(sim.rows.at(-1)).approvalGone = true;
  await driveMerge(sim, 40);
  expect(sim.phases.read(sim.phase.id)?.state).toBe("finished");
  expect(sim.plan.word).toBe("reviews");
  expect(bodiesOf(sim)).toEqual([expect.stringContaining("Merge phase ended.")]);
}

it("tells a newer commit once when no phase is sending", async () => {
  await using(mergeSimulation(await validSweep(), 9), async (sim) => {
    await inReviews(sim);
    sim.moveMain(true, true);
    await driveMerge(sim, 3);
    sim.restart();
    await driveMerge(sim, 3);
    expect(bodiesOf(sim).slice(1)).toEqual([
      `Needs you · Rollout ${shaOf(sim)} | fffffff is on osdu-spi main. Paused: nothing more is sent.`,
    ]);
    expect(sim.phases.read(sim.phase.id)?.state).toBe("finished");
  });
});

it("tells a failed main run once when no phase is sending, and a later failure of its re-run", async () => {
  await using(mergeSimulation(await validSweep(), 9), async (sim) => {
    await inReviews(sim);
    const legal = need(sim.rows.find(({ service }) => service === "legal"));
    legal.red = true;
    await driveMerge(sim, 3);
    sim.restart();
    await driveMerge(sim, 3);
    const failed = expect.stringMatching(
      /^Needs you · Rollout \w{7} \| legal failed CI on main after its merge\. Paused: nothing more is sent\./,
    );
    expect(bodiesOf(sim).slice(1)).toEqual([failed]);
    legal.red = false;
    await driveMerge(sim, 2);
    legal.red = true;
    legal.runAttempt = 2;
    await driveMerge(sim, 3);
    expect(bodiesOf(sim).slice(1)).toEqual([failed, failed]);
  });
});

it("neither stops nor tells a pull request's failed checks when no phase is sending", async () => {
  await using(mergeSimulation(await validSweep(), 9), async (sim) => {
    await inReviews(sim);
    for (let i = 0; i < 3; i++) {
      sim.tick();
      const { service } = need(sim.rows.at(-1));
      const pr = need(sim.read().model).forks.find((fork) => fork.service === service)
        ?.phaseEvidence?.pr;
      need(need(pr).checks[0]).conclusion = "FAILURE";
      await sim.drive();
      expect(sim.plan.stops).toEqual([]);
    }
    await readEach(sim, phaseSilence(sim.phases), 15);
    expect(bodiesOf(sim)).toHaveLength(1);
  });
});

it("tells a read the rollout waits on once while other reads succeed, and again only after it recovers", async () => {
  await using(mergeSimulation(await validSweep(), 9), async (sim) => {
    const last = need(sim.rows.at(-1));
    let silence = phaseSilence(sim.phases);
    for (let i = 0; i < 60 && !last.mergedAt; i++) await readEach(sim, silence, 1);
    last.unread = true;
    await readEach(sim, silence, 9);
    expect(sim.log).toHaveLength(5);
    expect(unreadOf(sim)).toEqual([]);
    await readEach(sim, silence, 6);
    const told = `Rollout ${shaOf(sim)} | last's CI on main has not been read for 10 minutes. The rollout waits until it is read.`;
    expect(unreadOf(sim)).toEqual([told]);
    sim.restart();
    silence = phaseSilence(sim.phases);
    await readEach(sim, silence, 15);
    beat(sim, silence, 15);
    expect(unreadOf(sim)).toEqual([told]);
    last.unread = false;
    last.greenAt = sim.t + 5 * MINUTE;
    await readEach(sim, silence, 2);
    last.unread = true;
    await readEach(sim, silence, 9);
    expect(unreadOf(sim)).toEqual([told]);
    await readEach(sim, silence, 4);
    expect(unreadOf(sim)).toEqual([told, told]);
  });
});

it.each(["not read", "running"] as const)(
  "tells a scheduled run unread after its slot when full sweeps come between or in place of its reads: %s",
  async (run) => {
    await using(mergeSimulation(await validSweep(), 72, true, false, true), async (sim) => {
      const silence = phaseSilence(sim.phases);
      await readEach(sim, silence, 14);
      sim.delayScheduled(run);
      // The runs are still going and read each minute, which is a wait but not a missing read.
      if (run === "running") await readEach(sim, silence, 20);
      expect(unreadOf(sim)).toEqual([]);
      let minute = 0;
      await readEach(sim, silence, 15, () => {
        if (run === "running" || ++minute % 5 === 0) sim.fullSweep();
      });
      expect(sim.plan.gate).toMatchObject({ code: "scheduled-sync", forks: ["last"] });
      expect(unreadOf(sim)).toEqual([
        `Rollout ${shaOf(sim)} | last's scheduled sync run has not been read for 10 minutes. The rollout waits until it is read.`,
      ]);
    });
  },
);

it.each<
  [
    string,
    (sim: Sim) => void,
    ((read: ReturnType<Sim["read"]>, sim: Sim) => void) | undefined,
    boolean,
  ]
>([
  [
    "checks running on main",
    (sim) => {
      need(sim.rows[0]).delays = 40;
    },
    undefined,
    false,
  ],
  [
    "a main run that has not started",
    () => {},
    (read) => {
      for (const fork of need(read.model).forks) {
        const { phaseEvidence: facts } = fork;
        if (!facts?.latestMerge) continue;
        fork.settle = { state: "held", reason: "expected main run absent" };
        facts.latestSettlement = fork.settle;
      }
    },
    false,
  ],
  [
    "the environment held",
    () => {},
    (read) => {
      read.environment = "held";
    },
    false,
  ],
  [
    "the environment held over an unread fork",
    (sim) => {
      need(sim.rows[0]).unread = true;
    },
    (read, sim) => {
      if (sim.log.length) read.environment = "held";
    },
    false,
  ],
  [
    "lane room",
    () => {},
    (read) => {
      const facts = need(need(read.model).phaseEvidence);
      const cap = need(facts.laneLoad.cap ?? undefined);
      facts.laneLoad = {
        ...facts.laneLoad,
        inflight: Array.from({ length: cap }, (_, i) => ({
          service: `other${i}`,
          repo: `Test/other${i}`,
          what: "main",
        })),
      };
    },
    false,
  ],
  ["the quiet window", (sim) => sim.delayScheduled("running"), undefined, true],
])("does not tell %s as a read that is missing", async (_wait, set, edit, scheduled) => {
  await using(mergeSimulation(await validSweep(), 9, scheduled), async (sim) => {
    const silence = phaseSilence(sim.phases);
    set(sim);
    await readEach(sim, silence, 25, edit);
    expect(sim.phases.read(sim.phase.id)?.state).toBe("active");
    expect(sim.log.length).toBeLessThan(5);
    expect(unreadOf(sim)).toEqual([]);
  });
});

it.each(["telling", "building"])(
  "sends the same merges from the same reads when %s a notice throws",
  async (part) => {
    const run = async (throws: boolean) => {
      const sim = mergeSimulation(await validSweep(), 9, true);
      const steps: object[] = [];
      await using(sim, async () => {
        const telling = throws && part === "telling";
        const building = throws && part === "building";
        if (telling)
          sim.onLine((line) => {
            if (rolloutNotice(line)) throw new Error("No banner.");
          });
        // Ninety minutes before the next sync its warning is due and sends still go out, so one read does both.
        while (sim.t < sim.slot + 22.5 * 60 * MINUTE) {
          sim.tick(20 * MINUTE);
          sim.phases.markSeen();
        }
        for (let i = 0; i < 40; i++) {
          if (building) Object.assign(sim.read().source.context, { timeZone: "No/Zone" });
          await sim.drive();
          const { state } = need(sim.phases.read(sim.phase.id));
          steps.push({ log: [...sim.log], calls: sim.calls, t: sim.t, state });
          sim.tick();
        }
        const warned = expect.stringContaining("are not merged");
        const done = expect.stringContaining("Rollout done.");
        expect(bodiesOf(sim)).toEqual(building ? [done] : [warned, done]);
        if (!building)
          expect(sim.engine.list().find(({ id }) => id === sim.input.threadId)?.unread).toBe(true);
      });
      return steps;
    };
    const quiet = await run(false);
    expect(quiet[0]).toMatchObject({ log: ["first"] });
    expect(await run(true)).toEqual(quiet);
  },
);

type Snapshot = ReturnType<Sim["midway"]>;
let lastRead: Snapshot | undefined;
/** A whole Merge as it stands just before the read that closes it. */
async function beforeDone(): Promise<Snapshot> {
  if (lastRead) return lastRead;
  await using(mergeSimulation(await validSweep(), 9, true), async (sim) => {
    sim.read();
    for (let i = 0; i < 60 && !sim.phases.read(sim.phase.id)?.closed; i++) {
      lastRead = sim.midway();
      await sim.drive();
      sim.tick();
    }
    expect(sim.phases.read(sim.phase.id)?.closed?.state).toBe("done");
  });
  return need<Snapshot>(lastRead);
}
const from = async (snapshot: Snapshot) =>
  mergeSimulation(await validSweep(), 9, true, false, false, snapshot);
function edited(snapshot: Snapshot, sql: string): Snapshot {
  using db = new DatabaseSync(":memory:");
  db.deserialize(snapshot.store);
  db.exec(sql);
  return { ...snapshot, store: db.serialize() };
}
const doneText = (sim: Sim) => `Rollout done. All 5 forks are merged and green on ${shaOf(sim)}.`;
const doneNotes = (sim: Sim) => notesOf(sim).filter((text) => text.startsWith("Rollout done"));
const doneNotices = (sim: Sim) =>
  noticesOf(sim).filter(({ body }) => body.startsWith("Rollout done"));
const closeOf = (sim: Sim) => {
  const { phases, engine, phase, input } = sim;
  return {
    closed: phases.read(phase.id)?.closed,
    identity: phases.noteData(phase.id, "merge-done"),
    ends: engine
      .eventsSince(input.threadId, 0)
      .filter((event) => event.type === "phase.changed" && event.action === "done").length,
    notes: doneNotes(sim),
  };
};
const open = { closed: undefined, identity: undefined, ends: 0, notes: [] };
const done = (sim: Sim) => ({
  closed: {
    state: "done",
    count: expect.objectContaining({ green: 5, taking: 5, notRead: 0, noRun: 0 }),
  },
  identity: {},
  ends: 1,
  notes: [doneText(sim)],
});

it("has closed a Merge with its count by the time it tells Done, whatever hears it", async () => {
  let told: Snapshot | undefined;
  await using(await from(await beforeDone()), async (sim) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    sim.read();
    sim.onLine(({ text }) => {
      if (!text?.startsWith("Rollout done")) return;
      expect(closeOf(sim)).toEqual(done(sim));
      told = sim.midway();
      throw new Error("The notice failed.");
    });
    await driveMerge(sim, 1);
    expect(told).toBeDefined();
    expect(sim.engine.eventsSince(sim.input.threadId, 0).slice(-2)).toMatchObject([
      { type: "thread.note", kind: "done", text: doneText(sim) },
      { type: "phase.changed", action: "done" },
    ]);
    expect(sim.engine.read(sim.input.threadId)?.unread).toBe(true);
    sim.restart();
    await driveMerge(sim, 3);
    expect(closeOf(sim)).toEqual(done(sim));
    expect(doneNotices(sim)).toHaveLength(1);
  });
  for (const unread of [false, true])
    await using(await from(need(told)), async (sim) => {
      need(sim.rows[0]).unread = unread;
      sim.restart();
      expect(closeOf(sim)).toEqual(done(sim));
      expect(sim.engine.read(sim.input.threadId)?.unread).toBe(true);
      await driveMerge(sim, 4);
      expect(closeOf(sim)).toEqual(done(sim));
      expect(doneNotices(sim)).toEqual([]);
      expect(sim.log).toHaveLength(5);
    });
});

it.each(["closing count", "notice"])(
  "keeps all of a Merge's Done or none of it when the process is killed at its %s",
  async (killAt) => {
    const snapshot = await beforeDone();
    const dir = mkdtempSync(join(tmpdir(), "spi-merge-done-"));
    try {
      const path = join(dir, "host.sqlite");
      const input = join(dir, "read.json");
      writeFileSync(path, snapshot.store);
      await using(await from(snapshot), async (sim) => {
        const read = need(sim.read());
        writeFileSync(
          input,
          JSON.stringify({ ...read, source: { ...read.source, context: undefined } }),
        );
      });
      const fixture = fileURLToPath(new URL("./fixtures/phase-done-crash.mjs", import.meta.url));
      const child = spawnSync(process.execPath, [fixture, path, input, killAt], {
        encoding: "utf8",
      });
      expect(child.stdout, child.stderr).toBe(killAt);
      const db = openStore(path);
      db.exec("PRAGMA journal_mode = DELETE");
      const store = db.serialize();
      db.close();
      const told = killAt === "notice";
      await using(await from({ ...snapshot, store }), async (sim) => {
        sim.restart();
        expect(closeOf(sim)).toEqual(told ? done(sim) : open);
        await driveMerge(sim, 4);
        expect(closeOf(sim)).toEqual(done(sim));
        expect(doneNotices(sim)).toHaveLength(told ? 0 : 1);
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it("says nothing of Done while the closing count cannot be written", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const full = edited(
    await beforeDone(),
    `CREATE TRIGGER full BEFORE INSERT ON phase_receipts WHEN NEW.event = 'closing-count'
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
  );
  let failed: Snapshot | undefined;
  await using(await from(full), async (sim) => {
    await driveMerge(sim, 3);
    expect(sim.phases.read(sim.phase.id)?.state).toBe("active");
    expect(closeOf(sim)).toEqual(open);
    expect(doneNotices(sim)).toEqual([]);
    failed = edited(sim.midway(), "DROP TRIGGER full");
  });
  await using(await from(need(failed)), async (sim) => {
    sim.restart();
    await driveMerge(sim, 3);
    expect(closeOf(sim)).toEqual(done(sim));
    expect(doneNotices(sim)).toHaveLength(1);
  });
  await using(await from(need(failed)), async (sim) => {
    const { threadId, phaseId } = sim.input;
    sim.phases.operate("end", { threadId, phaseId, confirmation: "" }, "You");
    sim.restart();
    await driveMerge(sim, 3);
    expect(closeOf(sim)).toEqual({ ...open, closed: { state: "ended", count: "not read" } });
    expect(doneNotices(sim)).toEqual([]);
  });
});

it.each<[string, (sim: Sim) => void]>([
  [
    "its stops cannot be stored",
    () => {
      throw new Error("disk full");
    },
  ],
  [
    "the computer slept",
    ({ phases }) => {
      phases.power(true);
      phases.power(false);
    },
  ],
  [
    "it was paused",
    ({ phases, input: { threadId, phaseId } }) =>
      phases.operate("pause", { threadId, phaseId, confirmation: "" }, "You"),
  ],
])("does not say Done on a read that leaves the Merge open because %s", async (_why, during) => {
  await using(await from(await beforeDone()), async (sim) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    sim.read();
    const { phases } = sim;
    const updateStops = phases.updateStops.bind(phases);
    const pass = vi.spyOn(phases, "updateStops").mockImplementationOnce((...args) => {
      during(sim);
      updateStops(...args);
    });
    await sim.drive();
    expect(pass).toHaveBeenCalledOnce();
    expect(sim.plan.word).toBe("done");
    expect(closeOf(sim)).toEqual(open);
    expect(doneNotices(sim)).toEqual([]);
    sim.tick();
    await driveMerge(sim, 3);
    expect(closeOf(sim)).toEqual(done(sim));
    expect(doneNotices(sim)).toHaveLength(1);
  });
});

it("closes a Merge whose Done an older build told, without telling it again", async () => {
  await using(await from(await beforeDone()), async (sim) => {
    const first = need(sim.rows[0]);
    sim.phases.note(sim.phase.id, "merge-done", doneText(sim), "done", {});
    sim.restart();
    first.unread = true;
    await driveMerge(sim, 2);
    expect(closeOf(sim)).toEqual({ ...done(sim), closed: undefined, ends: 0 });
    first.unread = false;
    await driveMerge(sim, 3);
    sim.restart();
    await driveMerge(sim, 2);
    expect(closeOf(sim)).toEqual(done(sim));
    expect(doneNotices(sim)).toHaveLength(1);
  });
});
