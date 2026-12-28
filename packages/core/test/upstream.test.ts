// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import { watchText } from "../src/brief/rollout";
import { flowStatement, upstreamView } from "../src/brief/upstream";
import { FILTER_PATH } from "../src/collect/filters";
import { builtInFleet, fleetOf, TEMPLATE_REPO } from "../src/config";
import { createContext } from "../src/context";
import type { ReadRecord } from "../src/evidence/index";
import type { Facts } from "../src/facts";
import { buildModel, type Model } from "../src/model/index";
import { errorKey, type UpPhase, wavesOf } from "../src/model/upstream";
import { parseRollout } from "../src/rollout";
import type { SweepReads } from "../src/sweep/index";
import reads1116 from "./fixtures/upstream-1116-reads.json";
import { SWEEP_1116_NOW, sweep1116Context, sweep1116Facts } from "./sweep-1116";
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

function modelOf(f: Facts, reads?: SweepReads): Model {
  const context = createContext({
    fleet,
    rollout: parseRollout(f.fleet.data?.rollout as string).rollout,
  });
  return buildModel(f, UPSTREAM_NOW, reads ? { reads } : {}, context);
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
    const { opens, maybe = 0, updates, halts, cascades } = m.upstream.schedule;
    const { rollout } = m;
    if (!rollout) throw new Error("fixture has a rollout");
    const { upstreamForks, upstreamMaybe, upstreamUpdates = 0, upstreamHalts } = rollout.schedule;
    expect(
      { upstreamForks, upstreamMaybe, upstreamUpdates, upstreamHalts },
      "the rollout says the same",
    ).toEqual({
      upstreamForks: opens.length,
      upstreamMaybe: maybe,
      upstreamUpdates: updates.length,
      upstreamHalts: halts.map(({ service }) => service),
    });
    const both = [says(m, UPSTREAM_NOW) ?? "", watchText(rollout, UPSTREAM_NOW)];
    for (const text of both) {
      expect(text.includes(`opens up to ${opens.length} `)).toBe(maybe > 0);
      expect(/A cascade is active on ([^.]+)\./.exec(text)?.[1]).toBe(cascades?.join(" and "));
    }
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

  const ok = (source: string, object: string): ReadRecord => ({
    source,
    object,
    observedAt: "2026-11-04T23:40:00Z",
    completeness: { kind: "complete" },
  });
  const diffOf = (sha: string) => `repository/commits/${sha}/diff`;
  // Every fork's queue, lists, runs, filter and queued diffs, each read whole.
  const wholeReads = (f: Facts) => ({
    upstream: fleet.forks.flatMap(({ id, upstream }) => {
      const up = f.upstream.data?.[id];
      const compare = `repository/compare?from=${up?.synced}&to=${up?.head?.sha}`;
      return [ok(upstream, "repository/branches/master"), ok(upstream, compare)];
    }),
    github: [TEMPLATE_REPO, ...fleet.forks.map(({ repo: name }) => name)].map((name) =>
      ok("github", name),
    ),
    runs: fleet.forks.map(({ repo: name }) => ok(name, "fork-runs")),
    radar: fleet.forks.flatMap(({ id, repo: name, upstream }) => [
      ok(name, FILTER_PATH),
      ...(f.upstream.data?.[id]?.commits ?? []).map(({ sha }) => ok(upstream, diffOf(sha))),
    ]),
  });
  type Reads = ReturnType<typeof wholeReads>;
  // The read failed, so the sweep kept what an earlier one read.
  const kept = { failure: "HTTP 502", retainedFrom: "2026-11-04T22:40:00Z" };
  const failed = (records: ReadRecord[], key: string) => {
    for (const record of records)
      if (record.source === key || record.object === key) Object.assign(record, kept);
  };

  test("16 Nov updates no PR, since each holds its fork's queue, and names crs-conversion's open halt", () => {
    const says1116 = (f: Facts, reads?: SweepReads) => {
      const m = buildModel(f, SWEEP_1116_NOW, reads ? { reads } : {}, sweep1116Context);
      expect(plan(m)).toEqual({
        opens: [],
        updates: [],
        halts: [{ service: "crs-conversion", files: false }],
      });
      return says(m, SWEEP_1116_NOW);
    };
    const nothing = "Sync Upstream has nothing new to open or update.";
    expect(says1116(sweep1116Facts(), reads1116 as SweepReads)).toBe(nothing);
    const some = sweep1116Facts();
    unread(some, "crs-conversion");
    expect(says1116(some, reads1116 as SweepReads)).toBe(`${nothing} 1 fork unread.`);
    // Older sweeps hold no records, or one for a whole area.
    expect(says1116(sweep1116Facts())).toBe(nothing);
    expect(says1116(sweep1116Facts(), { runs: [ok("runs", "runs")] })).toBe(nothing);
    expect(says1116(sweep1116Facts(), { runs: [{ ...ok("runs", "runs"), ...kept }] })).toBe(
      "13 forks unread.",
    );
  });

  describe("a cascade active with nothing queued, 16 Nov", () => {
    const sweep = (service: string) => {
      const f = sweep1116Facts();
      const issue = f.github.data?.repos[repo(f, "crs-conversion").repo]?.issues[0];
      if (!issue) throw new Error("the sweep has an issue");
      const labels = ["upstream-sync", "cascade-active"];
      const { halt: _halt, ...plain } = issue;
      const of = repo(f, service);
      of.issues.push({ ...plain, repo: of.repo, number: 799, title: "Sync", labels });
      return { f, reads: structuredClone(reads1116) as SweepReads };
    };
    const texts = ({ f, reads }: ReturnType<typeof sweep>) => {
      const m = buildModel(f, SWEEP_1116_NOW, { reads }, sweep1116Context);
      const { halts } = plan(m);
      if (!m.rollout) throw new Error("the sweep has a rollout");
      return {
        place: says(m, SWEEP_1116_NOW),
        rollout: watchText(m.rollout, SWEEP_1116_NOW),
        halts,
      };
    };

    // crs-conversion's halt is open, and its sync stops on the cascade before it reaches it.
    test.each(["file", "crs-conversion"])("%s: both schedules name it", (service) => {
      const swept = sweep(service);
      expect(swept.f.upstream.data?.file?.lag).toBe(0);
      const { place, rollout, halts } = texts(swept);
      expect(place).toBe(`A cascade is active on ${service}.`);
      expect(rollout).toContain(
        ` opens no PR${halts.length ? " (crs-conversion halts instead)" : ""}. A cascade is active on ${service}.`,
      );
      expect(halts.length).toBe(service === "file" ? 1 : 0);
    });

    test("its queue not read leaves the cascade named", () => {
      const swept = sweep("file");
      failed(swept.reads.upstream as ReadRecord[], FILE_UPSTREAM);
      expect(texts(swept).place).toBe("A cascade is active on file.");
    });

    test.each<[string, string, (records: ReadRecord[]) => unknown]>([
      [
        "failed",
        "Sync Upstream has nothing new to open or update. 1 fork unread.",
        (records) => failed(records, FILE),
      ],
      [
        "put off",
        "13 forks unread.",
        (records) =>
          records.push({
            ...ok("github", "github"),
            failure: "Read deferred: GitHub throttled GraphQL",
          }),
      ],
    ])("its issues %s: neither schedule claims it", (_, expected, change) => {
      const swept = sweep("file");
      change(swept.reads.github as ReadRecord[]);
      const { place, rollout } = texts(swept);
      expect(place).toBe(expected);
      expect(rollout).not.toContain("cascade is active");
    });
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

  interface Row {
    name: string;
    // The next sync halts on crs-catalog; file, the default, has five commits queued.
    on?: "crs-catalog";
    change?: (f: Facts, reads: Reads) => void;
    phase: UpPhase;
    does?: "opens" | "updates" | "halts";
    unread?: true;
    // crs-catalog's halt opens no issue.
    noIssue?: true;
    // The filter drops all of its queued commits, so the sync may open nothing.
    maybe?: true;
    cascade?: true;
    says?: string;
  }
  const FILE = "Azure/osdu-spi-file";
  const FILE_UPSTREAM = "osdu/platform/system/file";
  const queued = (f: Facts) => {
    const commit = f.radar.data?.services.file?.queued[0];
    if (!commit) throw new Error("fixture queues commits on file");
    return commit;
  };
  const rows: Row[] = [
    { name: "idle", phase: "idle", does: "opens" },
    {
      name: "idle, the filter drops all it has queued",
      change: (f) => {
        const { queued: commits = [] } = f.radar.data?.services.file ?? {};
        for (const [n, commit] of commits.entries()) {
          commit.paths = [n ? "provider/file-aws/a.java" : "provider/file-azure/a.java"];
          delete commit.hunks;
        }
      },
      phase: "idle",
      does: "opens",
      maybe: true,
      says: "Sync Upstream opens up to 12 sync PRs and a sync-failed issue on crs-catalog. They wait for you; SPI Code adopts them into the plan.",
    },
    { name: "idle and unread", change: (f) => unread(f, "file"), phase: "unread", unread: true },
    { name: "syncing now", change: (f) => runAgain(f, "file", "sync"), phase: "preparing" },
    {
      name: "halts and unread",
      on: "crs-catalog",
      change: (f) => unread(f, "crs-catalog"),
      phase: "unread",
      unread: true,
    },
    {
      name: "halts with a sync-failed issue open that names no halt",
      on: "crs-catalog",
      change: (f) => {
        const of = repo(f, "crs-catalog");
        const [issue] = Object.values(f.github.data?.repos ?? {}).flatMap(({ issues }) => issues);
        if (!issue) throw new Error("fixture has an issue");
        const { halt: _halt, ...plain } = issue;
        of.issues.push({ ...plain, repo: of.repo, number: 799, labels: ["sync-failed"] });
      },
      phase: "halted",
      does: "halts",
      noIssue: true,
    },
    {
      name: "prepared, its PR lacks some",
      change: (f) => holding(f, "file", 3),
      phase: "prepared",
      does: "updates",
    },
    { name: "prepared, its PR holds all", change: (f) => holding(f, "file", 5), phase: "prepared" },
    {
      name: "prepared and halts",
      on: "crs-catalog",
      change: (f) => holding(f, "crs-catalog", 3),
      phase: "prepared",
      does: "halts",
    },
    {
      name: "prepared and halts, its PR titled with a tag",
      on: "crs-catalog",
      change: (f) => prepared(f, "crs-catalog"),
      phase: "prepared",
      unread: true,
    },
    {
      name: "prepared and unread",
      change: (f) => {
        holding(f, "file", 3);
        unread(f, "file");
      },
      phase: "prepared",
      unread: true,
    },
    {
      name: "stopped with new commits",
      change: (f) => stop(f, "file"),
      phase: "stopped",
      does: "opens",
      says: "Sync Upstream opens 12 sync PRs and a sync-failed issue on crs-catalog. They wait for you; SPI Code adopts them into the plan.",
    },
    {
      name: "stopped with none",
      change: (f) => stopped(f, "file", "COMPILATION ERROR"),
      phase: "stopped",
    },
    {
      name: "stopped and halts",
      on: "crs-catalog",
      change: (f) => stop(f, "crs-catalog"),
      phase: "stopped",
      does: "halts",
    },
    {
      name: "stopped with a new PR",
      change: (f) => {
        stop(f, "file");
        holding(f, "file", 3);
      },
      phase: "stopped",
      does: "updates",
    },
    {
      name: "stopped and syncing now",
      change: (f) => {
        stop(f, "file");
        runAgain(f, "file", "sync");
      },
      phase: "stopped",
    },
    {
      name: "stopped and active",
      change: (f) => {
        stop(f, "file");
        track(f, "file", ["upstream-sync", "cascade-active"]);
      },
      phase: "stopped",
      cascade: true,
    },
    {
      name: "stopped, active on a second tracking issue under another title",
      change: (f) => {
        stop(f, "file");
        const { issues } = repo(f, "file");
        const [issue] = issues;
        if (!issue) throw new Error("stopped opens an issue");
        const labels = ["human-required", "cascade-active", "upstream-sync"];
        issues.push({ ...issue, number: 799, title: "Sync of file", labels });
      },
      phase: "stopped",
      cascade: true,
    },
    {
      name: "cascading with none queued",
      change: (f) => cascading(f, "file"),
      phase: "cascading",
      cascade: true,
    },
    {
      name: "stopped and running again",
      change: (f) => {
        stop(f, "file");
        runAgain(f, "file", "cascade");
      },
      phase: "stopped",
    },
    {
      name: "merged, its cascade not started",
      change: (f) => {
        cascading(f, "file");
        requeue(f, "file");
        track(f, "file", ["upstream-sync"]);
        f.runs.data?.[FILE]?.cascade.shift();
      },
      phase: "merged",
    },
    {
      name: "in review with new commits",
      change: (f) => {
        toMain(f, "file", "review");
        requeue(f, "file");
      },
      phase: "review",
      does: "opens",
    },
    {
      name: "in review and syncing now",
      change: (f) => {
        toMain(f, "file", "review");
        requeue(f, "file");
        runAgain(f, "file", "sync");
      },
      phase: "review",
    },
    {
      name: "in review with a new PR",
      change: (f) => {
        toMain(f, "file", "review");
        requeue(f, "file");
        holding(f, "file", 3);
      },
      phase: "review",
      does: "updates",
    },
    {
      name: "its queue kept from an earlier sweep",
      change: (_f, reads) => failed(reads.upstream, FILE_UPSTREAM),
      phase: "idle",
      unread: true,
    },
    {
      name: "prepared, its queue kept from an earlier sweep",
      change: (f, reads) => {
        holding(f, "file", 3);
        failed(reads.upstream, FILE_UPSTREAM);
      },
      phase: "prepared",
      unread: true,
    },
    {
      name: "its runs not read",
      change: (_f, reads) => failed(reads.runs, FILE),
      phase: "idle",
      unread: true,
    },
    {
      name: "its filter not read",
      change: (_f, reads) => failed(reads.radar, FILE),
      phase: "idle",
      unread: true,
    },
    {
      name: "a queued commit's diff not read",
      change: (f, reads) => failed(reads.radar, diffOf(queued(f).sha)),
      phase: "idle",
      unread: true,
    },
    {
      name: "a queued commit's diff cut",
      change: (f) => {
        queued(f).cut = true;
      },
      phase: "idle",
      unread: true,
    },
    {
      name: "prepared, its PR holds all, a diff not read",
      change: (f, reads) => {
        holding(f, "file", 5);
        failed(reads.radar, diffOf(queued(f).sha));
      },
      phase: "prepared",
    },
    {
      name: "its PR list read in part",
      change: (f) => {
        repo(f, "file").openPrs = repo(f, "file").prs.length + 1;
      },
      phase: "idle",
      unread: true,
    },
    {
      name: "its issue list not read",
      change: (f) => {
        repo(f, "file").issuesUnread = true;
      },
      phase: "idle",
      unread: true,
    },
    {
      name: "a new PR in lists read beside the older rows",
      change: (f, reads) => {
        const now = structuredClone(f);
        prepared(now, "file");
        const { prs, issues } = repo(now, "file");
        const list = <T>(name: string, data: T[]) => ({
          read: ok("github-list", `${FILE}@${name}`),
          data: { rows: data, total: data.length },
        });
        const lists = {
          pullRequests: list("pullRequests", prs),
          issues: list("issues", issues),
          pastPrs: list("pastPrs", []),
          closedIssues: list("closedIssues", []),
        };
        if (f.github.data) f.github.data.lists = { [FILE]: lists };
        failed(reads.github, FILE);
        reads.github.push(...Object.values(lists).map(({ read }) => read));
      },
      phase: "idle",
      unread: true,
    },
  ];
  test.each(rows)("$name", ({ on: service = "file", change, phase, does, ...row }) => {
    const f = upstreamFacts();
    const reads = wholeReads(f);
    change?.(f, reads);
    const m = modelOf(f, reads);
    expect(fork(m, service).phase).toBe(phase);
    const { opens, updates, halts } = plan(m);
    expect({
      opens: opens.includes(service),
      updates: updates.includes(service),
      halts: halts.some((halt) => halt.service === service),
      unread: m.upstream.schedule.unread,
    }).toEqual({
      opens: does === "opens",
      updates: does === "updates",
      halts: does === "halts",
      unread: row.unread ? 1 : undefined,
    });
    const halted = service !== "crs-catalog" || does === "halts";
    const files = halted && !row.noIssue;
    expect(halts).toEqual(halted ? [{ service: "crs-catalog", files }] : []);
    const text = says(m, UPSTREAM_NOW) ?? "";
    expect(text.includes("a sync-failed issue on crs-catalog.")).toBe(files);
    expect(text.endsWith(" 1 fork unread.")).toBe(!!row.unread);
    const { maybe, cascades } = m.upstream.schedule;
    expect([maybe, cascades]).toEqual([row.maybe && 1, row.cascade && [service]]);
    if (row.says) expect(text).toBe(row.says);
  });

  // The host adds this record beside the ones an area kept when a sweep puts the area off.
  test.each(["upstream", "github", "runs", "radar"] as const)(
    "stopped with new commits, the %s read put off",
    (area) => {
      const f = upstreamFacts();
      stop(f, "file");
      const reads: SweepReads = wholeReads(f);
      expect(plan(modelOf(f, reads)).opens).toContain("file");
      const failure = "Read deferred: GitHub throttled GraphQL";
      const off = { ...reads, [area]: [...(reads[area] ?? []), { ...ok(area, area), failure }] };
      const m = modelOf(f, off);
      expect(plan(m)).toEqual({ opens: [], updates: [], halts: [] });
      expect(says(m, UPSTREAM_NOW)).toBe("13 forks unread.");
    },
  );
});
