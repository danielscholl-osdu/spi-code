// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dueOf } from "../src/attention";
import { todayLines } from "../src/brief/lines";
import { sinceOf } from "../src/brief/since";
import { todaySummary } from "../src/brief/today-summary";
import { type CheckFact, emptyFacts, type Facts, type RunFact } from "../src/facts";
import { buildModel } from "../src/model/index";
import { movingToJava } from "./java-moves";
import {
  sweep1116Context as context,
  SWEEP_1116_NOW as now,
  sweep1116Facts,
  sweep1116Items,
  sweep1116Model,
} from "./sweep-1116";

const FORK = "unit";
const REPO = `Azure/osdu-spi-${FORK}`;
const RUN = 51204224973;

type Parts = ReturnType<typeof partsOf>;
function partsOf(facts: Facts) {
  const repo = facts.github.data?.repos[REPO];
  const pr = repo?.prs.find(({ number }) => number === 50);
  const upstream = facts.upstream.data?.[FORK];
  const radar = facts.radar.data?.services[FORK];
  const runs = facts.runs.data?.[REPO];
  if (!repo || !pr || !upstream || !radar || !runs) throw new Error(`the sweep has ${FORK}`);
  return { repo, pr, upstream, radar, runs };
}

/** The 16 Nov sweep with one fork changed, and what the app says about that fork. */
function said(change: (parts: Parts) => void = () => {}, from = sweep1116Facts()) {
  const facts = structuredClone(from);
  change(partsOf(facts));
  const model = sweep1116Model(facts);
  const items = sweep1116Items(model);
  const lines = todayLines(model, items, now, context);
  const since = sinceOf(model, facts, now, 300_000);
  const summary = todaySummary({ model, facts, items, lines, since, now, context });
  const members = lines.flatMap((line) =>
    line.members
      .filter(({ fork }) => fork === FORK)
      .map((member) => ({
        ids: member.ids,
        word: line.status?.[0]?.word,
        detail: line.detail,
        proved: line.proved,
        step: member.steps[0],
        cause: member.cause,
        brings: member.brings,
      })),
  );
  const queued = model.queue.items.filter(({ scope }) => scope === FORK);
  return {
    members,
    kinds: queued.map(({ kind }) => kind).sort(),
    upgrades: queued.filter(({ kind }) => kind === "radar").map(({ text }) => text),
    due: queued.filter((item) => dueOf([item], model, now)).map(({ kind }) => kind),
    syncPr: model.upstream.forks.find(({ service }) => service === FORK)?.syncPr,
    station: model.lines
      .find(({ fork }) => fork.id === FORK)
      ?.stations.find(({ id }) => id === "sync"),
    scheduled: summary.moving.find(({ id }) => id === "sync"),
  };
}

const targets =
  (sha: string) =>
  ({ pr }: Parts) => {
    pr.title = `⬆️ Sync with upstream ${sha}`;
  };
const closed = ({ repo }: Parts) => {
  repo.prs = repo.prs.filter(({ number }) => number !== 50);
};
const check =
  (part: Partial<CheckFact>) =>
  ({ pr }: Parts) => {
    const build = pr.checks.find(({ name }) => name === "Java Build");
    if (!build) throw new Error("the PR has a Java Build");
    Object.assign(build, part);
  };
const cascading = ({ repo }: Parts) => {
  const issue = repo.issues.find(({ labels }) => labels.includes("upstream-sync"));
  if (!issue) throw new Error("the fork has a tracking issue");
  issue.labels.push("cascade-active");
};
const all =
  (...changes: ((parts: Parts) => void)[]) =>
  (parts: Parts) => {
    for (const change of changes) change(parts);
  };

const BRINGS = "brings os-core-common 10.0.0";

describe("an os-core-common bump on a fork", () => {
  it("is an Upgrade due at the next sync when no sync PR is open", () => {
    const { members, kinds, upgrades, due } = said(closed);
    expect(members).toMatchObject([{ word: "to upgrade", brings: undefined }]);
    expect([kinds, due]).toEqual([["radar"], ["radar"]]);
    expect(upgrades[0]).toMatch(/^next sync carries os-core-common .* · 9 commits queued$/);
  });

  it("is an Upgrade that names no PR when the fork's pull requests were not read", () => {
    const facts = sweep1116Facts();
    delete facts.github.data?.repos[REPO];
    const model = sweep1116Model(facts);
    const text = model.queue.items.find(({ id }) => id === `radar:${FORK}`)?.text;
    expect(text).toContain("next sync carries os-core-common");
    expect(text).not.toContain("PR #");
  });

  it.each([
    ["passing", () => {}, "to review", "Sync PR #50 waits for review."],
    ["failing", check({ conclusion: "FAILURE" }), "failing", /Java Build/],
  ] as const)("is part of a %s sync PR's own move", (_case, change, word, cause) => {
    const { members, kinds, due } = said(change);
    expect(members).toMatchObject([{ ids: ["gate1:unit"], word, brings: BRINGS }]);
    expect(members[0]?.detail).toBe(word === "failing" ? "Java Build" : undefined);
    expect(members[0]?.cause).toMatch(cause);
    expect(JSON.stringify(members)).not.toMatch(/upgrade|absorb/i);
    expect([kinds, due]).toEqual([["gate1"], []]);
  });

  it("asks for nothing while the sync PR's checks run", () => {
    const { upgrades, syncPr } = said(check({ status: "IN_PROGRESS", conclusion: undefined }));
    expect(upgrades).toEqual([]);
    expect(syncPr).toMatchObject({
      verdict: "pending",
      brings: "os-core-common 10.0.0",
    });
  });

  it("stays an Upgrade apart from the PR's move when a later commit brings it", () => {
    const { members, upgrades, due } = said(targets("e78da94e"));
    expect(members).toMatchObject([
      { word: "to upgrade", brings: undefined },
      { word: "to review", brings: "brings os-core-common 8.5.0" },
    ]);
    expect(upgrades).toEqual(["next sync carries os-core-common 10.0.0 · 5 commits queued"]);
    expect(due).toEqual(["radar"]);
  });

  it("stays an Upgrade when the PR holds a bump whose later commit it does not hold", () => {
    const { syncPr, upgrades } = said(targets("3ff6e03a"));
    expect(syncPr).toMatchObject({ holds: 3 });
    expect(syncPr?.brings).toBeUndefined();
    expect(upgrades).toHaveLength(1);
  });

  it.each([
    ["the PR names no queued commit", targets("0badc0de")],
    [
      "the queue was not read",
      ({ upstream }: Parts) => {
        upstream.commits = [];
      },
    ],
    [
      "a queued commit is dated after the target it precedes",
      ({ upstream }: Parts) => {
        const first = upstream.commits[0];
        if (first) first.at = "2026-11-10T00:00:00.000+00:00";
      },
    ],
  ] as const)("is not said to be in the PR when %s", (_case, change) => {
    const { syncPr, upgrades } = said(change);
    expect(syncPr?.holds).toBeUndefined();
    expect(syncPr?.brings).toBeUndefined();
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]).not.toContain("PR #50");
  });

  it("is in the PR when its target and the commits before it share a second", () => {
    const { syncPr, kinds } = said(({ upstream }) => {
      const last = upstream.commits.at(-1)?.at;
      for (const commit of upstream.commits.slice(-3)) if (last) commit.at = last;
    });
    expect(syncPr).toMatchObject({
      holds: 9,
      brings: "os-core-common 10.0.0",
    });
    expect(kinds).toEqual(["gate1"]);
  });

  it("never folds a Java move, though the PR holds it", () => {
    const { members, syncPr } = said(() => {}, movingToJava(sweep1116Facts(), [FORK]));
    expect(syncPr?.holds).toBe(9);
    expect(syncPr?.brings).toBeUndefined();
    expect(members).toMatchObject([{ ids: ["radar:unit", "gate1:unit"], word: "to upgrade" }]);
  });
});

describe("the version a sync PR brings", () => {
  const facts1106 = (): Facts => ({
    ...emptyFacts(),
    ...JSON.parse(readFileSync(new URL("./fixtures/upstream-1106.json", import.meta.url), "utf8")),
  });

  it.each([
    ["storage", ["os-core-common 8.5.0"], []],
    ["indexer", ["os-core-common 8.5.0"], ["os-core-common 10.0.0"]],
  ] as const)(
    "is not the one a side branch said when %s's root pom.xml kept a later one",
    (fork, folds, upgrades) => {
      const model = buildModel(facts1106(), new Date("2026-11-06T17:23:00Z"), {}, context);
      const syncPr = model.upstream.forks.find(({ service }) => service === fork)?.syncPr;
      expect(syncPr?.folds).toEqual(folds);
      expect(syncPr?.brings).toBeUndefined();
      const radar = model.queue.items.filter(({ id }) => id === `radar:${fork}`);
      expect(radar.map(({ cause }) => cause.find(({ label }) => label === "value")?.value)).toEqual(
        upgrades,
      );
    },
  );

  // Unit's target is a commit after the merge that moved the library.
  const MERGE = "fc0252af";
  const diffOf = ({ radar }: Parts, sha: string) => {
    const diff = radar.queued.find((commit) => commit.sha.startsWith(sha));
    if (!diff) throw new Error(`the sweep has ${sha}`);
    return diff;
  };
  const pomOf = (parts: Parts, lines: string[]) => {
    diffOf(parts, MERGE).hunks = { "pom.xml": lines };
  };

  it("is read along the target's first parents", () => {
    expect(said().syncPr?.brings).toBe("os-core-common 10.0.0");
    expect(said(targets("e78da94e")).syncPr?.brings).toBe("os-core-common 8.5.0");
    const released = said(targets("44d1d900")).syncPr;
    expect(released?.folds).toEqual(["os-core-common 8.5.0"]);
    expect(released?.brings).toBeUndefined();
  });

  it.each([
    [
      "the commits' parents were not read",
      ({ upstream }: Parts) => {
        for (const commit of upstream.commits) delete commit.parents;
      },
    ],
    [
      "the merge's diff was not read",
      (parts: Parts) => {
        delete diffOf(parts, MERGE).paths;
      },
    ],
    [
      "the merge's diff was cut",
      (parts: Parts) => {
        diffOf(parts, MERGE).cut = true;
      },
    ],
    [
      "the merge takes the version out",
      (parts: Parts) => pomOf(parts, ["-<os-core-common.version>8.6.0</os-core-common.version>"]),
    ],
  ] as const)("is not said when %s, and the bump stays the PR's", (_case, change) => {
    const { syncPr, members, upgrades } = said(change);
    expect(syncPr?.brings).toBeUndefined();
    expect(members).toMatchObject([{ word: "to review", brings: undefined }]);
    expect(upgrades).toEqual([]);
  });

  it("is the target's own when its diff says it, though no parents were read", () => {
    const { syncPr } = said((parts) => {
      for (const commit of parts.upstream.commits) delete commit.parents;
      const target = parts.radar.queued.at(-1);
      if (!target) throw new Error("the sweep has unit's target");
      target.paths = ["pom.xml"];
      target.hunks = {
        "pom.xml": ["+<os-core-common.version>10.0.0</os-core-common.version>"],
      };
    });
    expect(syncPr?.brings).toBe("os-core-common 10.0.0");
  });
});

describe("a fork with an active cascade", () => {
  it("has nothing due at the next sync, which stops at its guard", () => {
    const { kinds, due } = said(all(closed, cascading));
    expect([kinds, due]).toEqual([["radar"], []]);
  });

  it("is left out of the forks the scheduled sync will try", () => {
    expect(said().scheduled).toMatchObject({ count: 13, names: expect.arrayContaining([FORK]) });
    expect(said(cascading).scheduled).toMatchObject({
      count: 12,
      names: expect.not.arrayContaining([FORK]),
    });
  });
});

describe("a failed Sync Upstream run", () => {
  const JOB = { status: "completed", url: "u", steps: [] };
  const failedRun =
    (name: string, failedStep: string) =>
    ({ runs }: Parts) => {
      const run: RunFact = {
        ...(runs.sync[0] as RunFact),
        id: RUN,
        conclusion: "failure",
        createdAt: "2026-11-17T00:30:00Z",
        updatedAt: "2026-11-17T00:34:00Z",
      };
      runs.sync.unshift(run);
      runs.syncRunJobs = {
        [`${RUN}#1`]: [
          {
            ...JOB,
            id: 1,
            name: "Sync",
            conclusion: name === "Sync Build" ? "success" : "failure",
          },
          {
            ...JOB,
            id: 2,
            name: "Sync Build",
            conclusion: name === "Sync Build" ? "failure" : "skipped",
          },
        ].map((job) => (job.name === name ? { ...job, failedStep } : job)),
      };
    };
  const buildFailed = failedRun("Sync Build", "Build and test");
  const status =
    (runId: number) =>
    ({ pr }: Parts) => {
      pr.checks.push({
        id: runId,
        name: "Sync Build",
        posted: true,
        runId,
        status: "COMPLETED",
        conclusion: "FAILURE",
        url: `https://github.com/${REPO}/actions/runs/${runId}`,
        description: "Generated upstream tree failed to build",
      });
    };

  it("belongs to its PR when only Sync Build failed", () => {
    const { members, kinds } = said(all(buildFailed, status(RUN)));
    expect(kinds).toEqual(["gate1"]);
    expect(members).toMatchObject([{ ids: ["gate1:unit"], word: "failing", brings: BRINGS }]);
    expect(members[0]).toMatchObject({ detail: "fails Sync Build", proved: "fails Sync Build" });
  });

  it.each([
    ["the PR carries no status from the run", buildFailed],
    ["the PR's status is an older run's", all(buildFailed, status(RUN - 1))],
    [
      "the run's jobs were not read",
      all(buildFailed, status(RUN), ({ runs }) => {
        delete runs.syncRunJobs;
      }),
    ],
    ["the sync itself failed too", all(failedRun("Sync", "Merge upstream"), status(RUN))],
  ] as const)("stays its own item when %s", (_case, change) => {
    expect(said(change).kinds).toContain("sync-run");
  });

  it("raises nothing once the PR it brought has merged", () => {
    const merged = ({ repo, pr }: Parts) => {
      repo.pastPrs = [
        {
          number: pr.number,
          title: pr.title,
          url: pr.url,
          head: pr.head,
          base: "fork_upstream",
          createdAt: pr.createdAt,
          mergedAt: "2026-11-17T00:50:00Z",
        },
        ...(repo.pastPrs ?? []),
      ];
    };
    const after = said(all(buildFailed, merged, closed));
    expect(after.kinds).not.toContain("sync-run");
    expect(after.station?.state).toBe("idle");
    const before = said(all(buildFailed, closed));
    expect(before.kinds).toContain("sync-run");
    expect(before.station?.state).toBe("stopped");
  });

  it("raises nothing when it stopped because a cascade is active", () => {
    const stopped = failedRun("Sync", "Check for active cascades");
    expect(said(stopped).kinds).toEqual(["gate1"]);
    expect(said(all(stopped, closed)).kinds).not.toContain("sync-run");
  });
});
