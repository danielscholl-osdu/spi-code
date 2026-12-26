// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import { flowStatement, upstreamView } from "../src/brief/upstream";
import { builtInFleet, fleetOf } from "../src/config";
import { createContext } from "../src/context";
import type { Facts } from "../src/facts";
import { buildModel, type Model } from "../src/model/index";
import { errorKey, type UpPhase, wavesOf } from "../src/model/upstream";
import { parseRollout } from "../src/rollout";
import { SWEEP_1116_NOW, sweep1116Facts, sweep1116Model } from "./sweep-1116";
import {
  cascading,
  heldFacts,
  pausedFacts,
  pilotFacts,
  planReadyFacts,
  prepared,
  stopped,
  stoppedFacts,
  templateDone,
  toMain,
  UPSTREAM_NOW,
  UPSTREAM_SERVICES,
  upstreamFacts,
  waveFacts,
} from "./upstream-states";

const fleet = fleetOf(builtInFleet(UPSTREAM_SERVICES));

function modelOf(f: Facts): Model {
  const context = createContext({
    fleet,
    rollout: parseRollout(f.fleet.data?.rollout as string).rollout,
  });
  return buildModel(f, UPSTREAM_NOW, {}, context);
}

function fork(m: Model, service: string) {
  const f = m.upstream.forks.find((x) => x.service === service);
  if (!f) throw new Error(`no ${service}`);
  return f;
}

describe("the plan before anything starts", () => {
  const m = modelOf(planReadyFacts());
  const u = m.upstream;

  test("counts the commits waiting upstream and the forks that move a toolchain", () => {
    expect(u.mode).toBe("planning");
    expect(u.commits).toBe(114);
    expect(u.behind).toBe(13);
    expect(u.moving).toHaveLength(12);
    expect(u.snapshots.map((f) => f.service)).toEqual(["legal"]);
    expect(u.halts.map((f) => f.service)).toEqual(["crs-catalog"]);
  });

  test("pilots the reference fork and every fork with no toolchain move", () => {
    expect(u.pilot).toEqual(["partition", "indexer-queue"]);
    expect(u.gate).toBe("waiting");
  });

  test("sizes waves to the lane cap and keeps search after storage and indexer", () => {
    expect(u.waves.map((w) => w.forks)).toEqual([
      ["entitlements", "schema", "file", "storage", "indexer"],
      ["search", "workflow", "unit", "crs-conversion"],
    ]);
    expect(u.waves[0]?.gate).toBe("partition's cascade is green");
  });

  test("holds the SNAPSHOT move and the coming halt out of every wave", () => {
    expect(u.held.map((f) => [f.service, f.held])).toEqual([
      ["legal", "snapshot"],
      ["crs-catalog", "halt"],
    ]);
    expect(fork(m, "crs-catalog").phase).toBe("halted");
    expect(fork(m, "crs-catalog").wait).toBe("halts on schemathesis-tests; add a filter rule");
  });

  test("reads the lanes the template rollout holds from the same ledger", () => {
    expect(u.lanes.cap).toBe(5);
    expect(u.lanes.busy).toBe(3);
  });
});

describe("waves", () => {
  test("a fork ordered after another waits for a later wave though lanes are free", () => {
    const order = [{ service: "search", after: ["storage"] }];
    expect(wavesOf(["search", "storage", "file"], 5, order)).toEqual([
      ["storage", "file"],
      ["search"],
    ]);
  });

  test("no lane cap puts every fork in one wave", () => {
    expect(wavesOf(["a", "b", "c"], null, [])).toEqual([["a", "b", "c"]]);
  });
});

describe("the pilot in cascade", () => {
  const m = modelOf(pilotFacts());
  const u = m.upstream;

  test("a merged sync PR with its cascade running reads as cascading", () => {
    expect(fork(m, "partition").phase).toBe("cascading");
    expect(fork(m, "indexer-queue").phase).toBe("cascading");
    expect(u.mode).toBe("flight");
  });

  test("a running cascade claims a lane before its Sync to Main opens", () => {
    expect(u.lanes.claims).toBe(2);
  });

  test("wave 1 sync PRs are prepared but Start waits for the pilot's green cascade", () => {
    expect(u.startNext).toEqual([]);
    expect(fork(m, "file").phase).toBe("prepared");
    expect(fork(m, "file").planWait).toBe("wave 1 starts once partition's cascade is green");
  });
});

describe("a wave in progress", () => {
  const m = modelOf(waveFacts());
  const u = m.upstream;

  test("gates come to you as Start and Review", () => {
    expect(u.startNext.map((f) => f.service)).toEqual(["file", "workflow"]);
    expect(u.reviews.map((f) => f.service)).toEqual(["schema"]);
    expect(fork(m, "entitlements").phase).toBe("review");
    expect(fork(m, "entitlements").cells.toMain.text).toBe("testing");
    expect(fork(m, "file").cells.sync.text).toBe("ready");
  });

  test("search waits until storage and indexer are on main", () => {
    expect(fork(m, "search").wait).toBe("after storage, indexer are on main");
  });
});

describe("the same first error", () => {
  test("matches on the message, not the file and position it names", () => {
    const a = "[ERROR] /w/storage/src/StorageAzureConfig.java:[42,8] cannot find symbol: class X";
    const b = "[ERROR] /w/file/src/FileAzureConfig.java:[31,15] cannot find symbol: class X";
    expect(errorKey(a)).toBe("cannot find symbol: class X");
    expect(errorKey(a)).toBe(errorKey(b));
    expect(errorKey("src/Main.java:12: error: package x does not exist")).toBe(
      "package x does not exist",
    );
  });

  test("different messages do not pause the wave", () => {
    expect(modelOf(stoppedFacts()).upstream.paused).toBeUndefined();
  });
});

describe("two forks stopped on the same first error", () => {
  const m = modelOf(pausedFacts());
  const u = m.upstream;

  test("pauses the wave and asks the rest to absorb the move", () => {
    expect(u.paused).toEqual({
      forks: ["file", "storage"],
      error: "cannot find symbol: class TenantFactory",
    });
    expect(u.startNext).toEqual([]);
    expect(fork(m, "workflow").planWait).toBe("the wave is paused: absorb the move first");
  });
});

describe("the environment held", () => {
  const m = modelOf(heldFacts());
  const u = m.upstream;

  test("Start waits, Review and the cascade carry on", () => {
    expect(u.envHeld).toBeDefined();
    expect(u.startNext).toEqual([]);
    expect(fork(m, "file").wait).toBe("the environment is held");
    expect(u.reviews.map((f) => f.service)).toEqual(["schema"]);
  });
});

describe("proof before a step counts", () => {
  test("a Sync to Main merge with no main run read stays on main and keeps its dependents waiting", () => {
    const f = waveFacts();
    const runs = f.runs.data?.["Azure/osdu-spi-partition"];
    if (runs) runs.main = runs.main.filter((r) => r.id < 990_000);
    const m = modelOf(f);
    expect(fork(m, "partition").phase).toBe("main");
    expect(fork(m, "partition").cells.main.text).toBe("waiting");
    expect(m.upstream.done.map((x) => x.service)).toEqual(["indexer-queue"]);
  });

  test("a sync PR with no checks yet does not offer Start", () => {
    const f = templateDone(upstreamFacts());
    prepared(f, "partition");
    const pr = f.github.data?.repos["Azure/osdu-spi-partition"]?.prs.find((p) =>
      p.head.startsWith("sync/upstream-"),
    );
    if (pr) pr.checks = [];
    const m = modelOf(f);
    expect(fork(m, "partition").wait).toBe("its sync PR has no checks yet");
    expect(m.upstream.startNext).toEqual([]);
  });
});

describe("the flight headline", () => {
  test("a gate list too long for the headline names the first and leads sub whole", () => {
    const u = modelOf(stoppedFacts()).upstream;
    const view = upstreamView(u, UPSTREAM_NOW);
    const whole =
      "4 gates wait on you: start file, start workflow, re-run storage's cascade, review schema.";
    expect(view.headline).toBe("4 gates wait on you: start file and 3 more.");
    expect(view.sub.startsWith(whole)).toBe(true);
    expect(flowStatement(u)).toBe(whole);
  });

  test("a statement that would push the headline past 12 words moves to sub", () => {
    const u = modelOf(pilotFacts()).upstream;
    const view = upstreamView(u, UPSTREAM_NOW);
    expect(view.headline).toBe("Partition and indexer-queue are in cascade; nothing waits on you.");
    expect(view.sub.startsWith("0 of 13 forks are on main.")).toBe(true);
    expect(flowStatement(u)).toBe(`${view.headline} 0 of 13 forks are on main.`);
  });
});

describe("what the next sync does on each fork", () => {
  const plan = (m: Model) => {
    const { opens, updates, halts } = m.upstream.schedule;
    const { upstreamForks, upstreamUpdates = 0, upstreamHalts } = m.rollout?.schedule ?? {};
    expect({ upstreamForks, upstreamUpdates, upstreamHalts }, "the rollout says the same").toEqual({
      upstreamForks: opens.length,
      upstreamUpdates: updates.length,
      upstreamHalts: halts.map(({ service }) => service),
    });
    return { opens, updates, halts };
  };
  const says = (m: Model, now: Date) => upstreamView(m.upstream, now).schedule?.text;
  const repo = (f: Facts, service: string) => {
    const found = f.github.data?.repos[`Azure/osdu-spi-${service}`];
    if (!found) throw new Error(`fixture has ${service}`);
    return found;
  };
  const unread = (f: Facts, service: string) => {
    delete f.upstream.data?.[service];
  };
  // Upstream moved on after the fork's last sync.
  const requeue = (f: Facts, service: string) => {
    const from = upstreamFacts();
    const [up, radar] = [from.upstream.data?.[service], from.radar.data?.services[service]];
    if (!up || !radar || !f.upstream.data || !f.radar.data)
      throw new Error(`fixture has ${service}`);
    f.upstream.data[service] = up;
    f.radar.data.services[service] = radar;
  };
  const stop = (f: Facts, service: string) => {
    stopped(f, service, "COMPILATION ERROR");
    requeue(f, service);
  };
  // An open sync PR that holds the first `n` queued commits.
  const holding = (f: Facts, service: string, n: number) => {
    const issues = repo(f, service).issues;
    prepared(f, service);
    repo(f, service).issues = issues;
    const pr = repo(f, service).prs.find(({ base }) => base === "fork_upstream");
    const target = f.upstream.data?.[service]?.commits[n - 1];
    if (!pr || !target) throw new Error(`${service} has ${n} commits`);
    pr.title = `Sync with upstream ${target.sha.slice(0, 8)}`;
  };
  const track = (f: Facts, service: string, labels: string[]) => {
    for (const issue of repo(f, service).issues)
      if (/Upstream Sync/.test(issue.title)) issue.labels = labels;
  };
  const runAgain = (f: Facts, service: string, kind: "sync" | "cascade") => {
    const run = f.runs.data?.[`Azure/osdu-spi-${service}`]?.[kind][0];
    if (!run) throw new Error(`fixture has a ${service} ${kind} run`);
    run.status = "in_progress";
    delete run.conclusion;
  };

  test("16 Nov updates no PR, since each holds its fork's queue, and names crs-conversion's open halt", () => {
    const says1116 = (f: Facts) => {
      const m = sweep1116Model(f);
      expect(plan(m)).toEqual({
        opens: [],
        updates: [],
        halts: [{ service: "crs-conversion", open: true }],
      });
      return says(m, SWEEP_1116_NOW);
    };
    const [read, some] = [sweep1116Facts(), sweep1116Facts()];
    unread(some, "crs-conversion");
    expect(says1116(read)).toBe("Sync Upstream has nothing new to open or update.");
    expect(says1116(some)).toBe("Sync Upstream has nothing new to open or update. 1 fork unread.");
  });

  test("with every fork unread the schedule claims nothing", () => {
    const f = upstreamFacts();
    f.upstream.data = {};
    if (f.radar.data) f.radar.data.services = {};
    const m = modelOf(f);
    expect(plan(m)).toEqual({ opens: [], updates: [], halts: [] });
    expect(says(m, UPSTREAM_NOW)).toBe("13 forks unread.");
  });

  test("a PR titled with a tag may hold everything, so its update is not promised", () => {
    const text = (tagged: string[], lacking: string[]) => {
      const f = upstreamFacts();
      for (const service of [...tagged, ...lacking]) holding(f, service, 3);
      for (const service of tagged) {
        const pr = repo(f, service).prs.find(({ base }) => base === "fork_upstream");
        if (pr) pr.title = "Sync with upstream v0.29.1";
      }
      const m = modelOf(f);
      expect(plan(m).updates.sort()).toEqual([...tagged, ...lacking].sort());
      return says(m, UPSTREAM_NOW)?.split("into the plan. ")[1];
    };
    expect(text([], ["file"])).toBe("1 prepared PR updates in place.");
    expect(text(["file"], [])).toBe("1 prepared PR may update in place.");
    expect(text([], ["file", "legal"])).toBe("2 prepared PRs update in place.");
    expect(text(["file"], ["legal", "schema"])).toBe("Up to 3 prepared PRs update in place.");
  });

  // The next sync halts on crs-catalog; file has five commits queued.
  const cases: [
    string,
    string,
    (f: Facts) => void,
    UpPhase,
    "opens" | "updates" | "halts" | undefined,
  ][] = [
    ["idle", "file", () => {}, "idle", "opens"],
    ["idle and unread", "file", (f) => unread(f, "file"), "unread", undefined],
    ["syncing now", "file", (f) => runAgain(f, "file", "sync"), "preparing", undefined],
    ["halts and unread", "crs-catalog", (f) => unread(f, "crs-catalog"), "unread", "halts"],
    ["prepared, its PR lacks some", "file", (f) => holding(f, "file", 3), "prepared", "updates"],
    ["prepared, its PR holds all", "file", (f) => holding(f, "file", 5), "prepared", undefined],
    ["prepared and halts", "crs-catalog", (f) => holding(f, "crs-catalog", 3), "prepared", "halts"],
    [
      "prepared and unread",
      "file",
      (f) => {
        holding(f, "file", 3);
        unread(f, "file");
      },
      "prepared",
      undefined,
    ],
    ["stopped with new commits", "file", (f) => stop(f, "file"), "stopped", "opens"],
    [
      "stopped with none",
      "file",
      (f) => stopped(f, "file", "COMPILATION ERROR"),
      "stopped",
      undefined,
    ],
    ["stopped and halts", "crs-catalog", (f) => stop(f, "crs-catalog"), "stopped", "halts"],
    [
      "stopped with a new PR",
      "file",
      (f) => {
        stop(f, "file");
        holding(f, "file", 3);
      },
      "stopped",
      "updates",
    ],
    [
      "stopped and active",
      "file",
      (f) => {
        stop(f, "file");
        track(f, "file", ["upstream-sync", "cascade-active"]);
      },
      "stopped",
      undefined,
    ],
    [
      "stopped and running again",
      "file",
      (f) => {
        stop(f, "file");
        runAgain(f, "file", "cascade");
      },
      "stopped",
      undefined,
    ],
    [
      "merged, its cascade not started",
      "file",
      (f) => {
        cascading(f, "file");
        requeue(f, "file");
        track(f, "file", ["upstream-sync"]);
        f.runs.data?.["Azure/osdu-spi-file"]?.cascade.shift();
      },
      "merged",
      undefined,
    ],
    [
      "in review with new commits",
      "file",
      (f) => {
        toMain(f, "file", "review");
        requeue(f, "file");
      },
      "review",
      "opens",
    ],
    [
      "in review with a new PR",
      "file",
      (f) => {
        toMain(f, "file", "review");
        requeue(f, "file");
        holding(f, "file", 3);
      },
      "review",
      "updates",
    ],
  ];
  test.each(cases)("%s", (_name, service, change, phase, list) => {
    const f = upstreamFacts();
    change(f);
    const m = modelOf(f);
    expect(fork(m, service).phase).toBe(phase);
    const { opens, updates, halts } = plan(m);
    expect({
      opens: opens.includes(service),
      updates: updates.includes(service),
      halts: halts.some((halt) => halt.service === service),
    }).toEqual({ opens: list === "opens", updates: list === "updates", halts: list === "halts" });
    // Only a halt whose issue is not open yet is one the sync opens.
    expect(halts).toEqual([{ service: "crs-catalog", open: false }]);
    expect(says(m, UPSTREAM_NOW)).toContain("a sync-failed issue on crs-catalog.");
  });

  test("a failed cascade with commits queued still gets its sync PR", () => {
    const f = upstreamFacts();
    stop(f, "file");
    expect(says(modelOf(f), UPSTREAM_NOW)).toBe(
      "Sync Upstream opens 12 sync PRs and a sync-failed issue on crs-catalog. They wait for you; SPI Code adopts them into the plan.",
    );
  });
});
