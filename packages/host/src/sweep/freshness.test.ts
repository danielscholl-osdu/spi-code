// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AREAS,
  createContext,
  type Exec,
  factsSchema,
  fleetOf,
  INFLIGHT_POLL_MS,
  RecordingExec,
  ReplayExec,
  SWEEP_MS,
} from "@spi-code/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WatchRoutes } from "../process/routes.js";
import { openRunStore } from "../store/store.js";
import { ruleReading } from "../threads/context/security.js";
import { SweepService, type SweepServiceOptions } from "./service.js";

const START = "2026-10-14T00:00:00.000Z";
const REPO = "owner/partition";
const ONE_SYNC =
  "Sync Upstream opens 1 sync PR. They wait for you; SPI Code adopts them into the plan.";
const QUEUE = {
  commits: [
    {
      id: "head",
      title: "docs: a",
      created_at: START,
      web_url: "https://community.opengroup.org/osdu/partition/-/commit/head",
      parent_ids: ["bbbbbbbb"],
    },
  ],
};
let directory: string;
const databases: DatabaseSync[] = [];
const services: SweepService[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(START));
  directory = mkdtempSync(join(tmpdir(), "spi-freshness-"));
});

afterEach(async () => {
  for (const service of services.splice(0)) await service.stop();
  for (const db of databases.splice(0)) db.close();
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

function database(name: string) {
  const path = join(directory, `${name}.sqlite`);
  openRunStore(path).close();
  const db = new DatabaseSync(path);
  databases.push(db);
  return db;
}

function service(
  exec: Exec,
  name: string,
  overrides: Partial<SweepServiceOptions> = {},
  db = database(name),
) {
  const instance = new SweepService({
    db,
    fleet: name,
    appData: directory,
    ctx: createContext({
      fleet: {
        ...fleetOf([{ id: "partition", repo: REPO, upstream: "osdu/partition" }]),
        planned: [],
      },
      clock: { now: () => new Date(Date.now()) },
    }),
    exec,
    factsSchema,
    ttlMs: 2 * 60 * 60_000,
    doctor: () => ({ state: "clear", problems: [] }),
    timers: { after: () => () => {} },
    onError: (error) => {
      throw error;
    },
    ...overrides,
  });
  services.push(instance);
  return instance;
}

function recording(queue?: Record<string, unknown>) {
  let remaining = 4000;
  let githubOffline = false;
  let cutJobs = false;
  let upgrading = false;
  const log: string[] = [];
  const unexpected: string[] = [];
  const run = {
    id: 5,
    name: "Run",
    path: "workflow.yml",
    event: "push",
    status: "completed",
    conclusion: "success",
    created_at: START,
    updated_at: START,
    head_branch: "main",
    head_sha: "head",
    display_title: "Upgrade shared environment",
    html_url: "https://github.com/Azure/osdu-spi-stack/actions/runs/5",
    run_attempt: 1,
  };
  const upgrade = () => (upgrading ? { ...run, status: "in_progress", conclusion: null } : run);
  const exec = new RecordingExec(
    async (cmd, args) => {
      const path = args.find((arg) => /^(repos|projects|groups)\//.test(arg)) ?? "";
      const query = args.find((arg) => arg.startsWith("query=")) ?? "";
      let data: unknown;
      if (cmd === "gh" && query) {
        let payload: object;
        if (/(?:\s|\{)stack: repository/.test(query)) {
          payload = {
            stack: { object: { text: `forks:\n  - service: partition\n    repo: ${REPO}\n` } },
            template: { object: null },
          };
        } else if (query.includes("r_template:") || query.includes("r_fork0:")) {
          const repo = (nameWithOwner: string) => ({
            nameWithOwner,
            url: `https://github.com/${nameWithOwner}`,
            defaultBranchRef: { target: { oid: "head", committedDate: START } },
            marker: { text: "head" },
            ...(queue && {
              issues: { totalCount: 0, nodes: [] },
              upstreamLog: {
                target: {
                  history: { nodes: [{ message: "Upstream-Sha: bbbbbbbb", committedDate: START }] },
                },
              },
            }),
            ...(nameWithOwner === REPO
              ? {
                  pullRequests: {
                    totalCount: 1,
                    nodes: [
                      {
                        number: 1,
                        title: "Test change",
                        url: `https://github.com/${REPO}/pull/1`,
                        createdAt: START,
                        updatedAt: START,
                        isDraft: false,
                        headRefName: "change",
                        baseRefName: "main",
                        headRefOid: "pr-head",
                        commits: {
                          nodes: [
                            {
                              commit: {
                                statusCheckRollup: {
                                  contexts: {
                                    nodes: [
                                      {
                                        __typename: "CheckRun",
                                        databaseId: 9,
                                        name: "Unit tests",
                                        status: "COMPLETED",
                                        conclusion: "FAILURE",
                                        checkSuite: {
                                          workflowRun: {
                                            databaseId: 10,
                                            workflow: { name: "Validate" },
                                          },
                                        },
                                      },
                                    ],
                                  },
                                },
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                }
              : {}),
          });
          if (githubOffline) return { stdout: "", stderr: "fixture GitHub unavailable", exit: 1 };
          payload = query.includes("r_template:")
            ? {
                r_template: repo("Azure/osdu-spi"),
                r_stack: repo("Azure/osdu-spi-stack"),
                ...Object.fromEntries(
                  [...query.matchAll(/(p_\d+): repository/g)].map((match) => [match[1], null]),
                ),
              }
            : { r_fork0: repo(REPO) };
        } else if (query.includes("port_o0")) {
          payload = Object.fromEntries(
            ["port_o0", "port_m0"].map((key) => [
              key,
              { issueCount: 0, nodes: [], pageInfo: { hasNextPage: false } },
            ]),
          );
        } else if (query.includes("pom0:")) {
          payload = { pom0: { root: { oid: "blob" } } };
        } else if (query.includes("createdAt")) {
          payload = Object.fromEntries(
            ["r0", "r1", "r2", "r3"].map((key) => [key, { createdAt: START }]),
          );
        } else {
          payload = { repository: { p0: { text: "<java.version>21</java.version>" } } };
        }
        data = {
          data: {
            ...payload,
            spicodeBudget: {
              cost: 2,
              remaining,
              resetAt: new Date(
                Math.floor(Date.now() / 3600_000) * 3600_000 + 3600_000,
              ).toISOString(),
            },
          },
        };
      } else if (cmd === "glab" && query) {
        data = query.includes("rootRef")
          ? { data: { p0: { repository: { rootRef: "master" } } } }
          : { data: { p0: { mergeRequests: { nodes: [], pageInfo: { hasNextPage: false } } } } };
      } else if (args.includes("status") || args[1] === "user") {
        return { stdout: "", stderr: "", exit: 0 };
      } else if (path.endsWith("SYNC_LAST_EVALUATED_SHA")) {
        return { stdout: "", stderr: "gh: Not Found (HTTP 404)", exit: 1 };
      } else if (path.endsWith("actions/variables?per_page=100&page=1")) {
        data = { total_count: 0, variables: [] };
      } else if (path.includes("/attempts/")) {
        data = { total: cutJobs ? 1 : 0, jobs: [] };
      } else if (path.includes("/check-runs/") || path.endsWith("/logs")) {
        return { stdout: "", stderr: "", exit: 0 };
      } else if (path.includes("/actions/jobs/")) {
        data = {
          id: 9,
          name: "Unit tests",
          status: "completed",
          conclusion: "failure",
          started_at: START,
          completed_at: START,
          html_url: `https://github.com/${REPO}/actions/jobs/9`,
          steps: [],
          run_attempt: 1,
        };
      } else if (path.endsWith("/actions/runs/5")) {
        data = upgrade();
      } else if (path.includes("/workflows/env-upgrade.yml/")) {
        data = { total: 1, runs: [upgrade()] };
      } else if (path.includes("/workflows/validate.yml/")) {
        data = { total: 1, runs: [run] };
      } else if (path.endsWith("/actions/workflows?per_page=100")) {
        data = { total: 0, workflows: [] };
      } else if (path.includes("/actions/")) {
        data = { total: 0, runs: [] };
      } else if (path.includes("/compare/")) {
        const jq = args[args.indexOf("--jq") + 1] ?? "";
        if (jq.startsWith("[.files")) {
          data = [];
        } else if (path.includes("?per_page=100")) {
          const marker = /\/compare\/([^?]+)\.\.\./.exec(path)?.[1] ?? "head";
          data = {
            status: "identical",
            ahead_by: 0,
            behind_by: 0,
            total_commits: 0,
            commits: [],
            base_commit: {
              sha: marker,
              parents: [`${marker}-parent`],
              message: "docs: base",
              date: START,
              url: "",
            },
          };
        } else {
          data = { status: "identical", ahead_by: 0, behind_by: 0 };
        }
      } else if (path.includes("sync-config.json")) {
        data = { dirs: [], files: [] };
      } else if (path.includes("/contents/ops/environments/shared.yaml?ref=")) {
        data = { text: "stackVersion: v1.0.0\n" };
      } else if (path.includes("/contents/.github/workflows/validate.yml?ref=")) {
        data = { text: "name: Validation\n" };
      } else if (path.includes("/releases?")) {
        data = { tag: "v1.0.0", at: START, body: "" };
      } else if (path.includes("/git/matching-refs/tags/")) {
        data = { tag: "v1.0.0", sha: "a".repeat(40) };
      } else if (path.includes("/git/trees/")) {
        data = { paths: [], truncated: false };
      } else if (path.includes("/git/blobs/")) {
        data = {
          content: Buffer.from("<os-core-common.version>1.0.0</os-core-common.version>").toString(
            "base64",
          ),
        };
      } else if (path.includes("upstream-filter.yml")) {
        data = {
          sha: "filter",
          content: Buffer.from("top_level:\n  docs: shared\n").toString("base64"),
        };
      } else if (queue && path.includes("/repository/compare?")) {
        data = queue;
      } else if (queue && path.includes("/repository/commits/")) {
        data = [{ new_path: "docs/a.md", old_path: "docs/a.md", diff: "+a" }];
      } else if (path.includes("/repository/branches/")) {
        data = { commit: { id: "head", committed_date: START } };
      } else if (path.includes("/repository/files/")) {
        data = { content: Buffer.from("<project/>").toString("base64") };
      } else if (path.includes("/repository/tags")) {
        data = [{ name: "v1.0.0" }];
      } else if (cmd === "glab") {
        data = [];
      } else if (path.includes("/dependabot/") || path.includes("/code-scanning/")) {
        return { stdout: "", stderr: "", exit: 0 };
      } else {
        unexpected.push(`${cmd} ${args.join(" ")}`);
        return { stdout: "", stderr: "unhandled fixture read", exit: 1 };
      }
      return { stdout: JSON.stringify(data), stderr: "", exit: 0 };
    },
    (line) => {
      log.push(line);
    },
  );
  return {
    exec,
    log,
    unexpected,
    setBudget: (value: number) => {
      remaining = value;
    },
    failGithub: () => {
      githubOffline = true;
    },
    cutJobs: () => {
      cutJobs = true;
    },
    setUpgrading: (value: boolean) => {
      upgrading = value;
    },
  };
}

async function fiveSweeps(exec: Exec, name: string) {
  vi.setSystemTime(new Date(START));
  const instance = service(exec, name);
  await instance.start();
  for (let sweep = 0; sweep < 5; sweep++) {
    if (sweep) {
      vi.setSystemTime(Date.parse(START) + (sweep + 2) * SWEEP_MS);
      await instance.sweep();
    }
    expect(instance.latest()?.reads.filter((read) => read.failure)).toEqual([]);
    expect(instance.latest()?.areas.map(({ area, envelope }) => [area, envelope.state])).toEqual(
      AREAS.map((area) => [area, "fresh"]),
    );
    if (sweep) {
      for (const area of ["runs", "lifecycle", "details", "template"]) {
        expect(
          instance.latest()?.areas.find((entry) => entry.area === area)?.envelope,
        ).toMatchObject({ observedAt: new Date(Date.now()).toISOString() });
      }
      expect(instance.latest()?.reads).toContainEqual(
        expect.objectContaining({
          object: `repos/${REPO}/actions/jobs/9`,
          observedAt: START,
        }),
      );
    }
  }
  await instance.stop();
}

it("keeps every area fresh across recorded sweeps with unchanged cache keys and longer cadences", async () => {
  const fixture = recording();
  await fiveSweeps(fixture.exec, "record");
  expect(fixture.unexpected).toEqual([]);
  const replay = new ReplayExec(fixture.log.join(""));
  await fiveSweeps(replay, "replay");
  replay.assertExhausted();
});

it("exposes a due area's budget skip reason without refreshing its last good observation", async () => {
  const fixture = recording();
  const instance = service(fixture.exec, "skip");
  await instance.start();
  fixture.setBudget(50);
  vi.setSystemTime(Date.parse(START) + 35 * 60_000);
  await instance.sweep();
  expect(fixture.unexpected).toEqual([]);
  expect(instance.latest()?.reads).toContainEqual(
    expect.objectContaining({
      source: "security",
      object: "security",
      failure: "Read deferred: insufficient budget",
      retainedFrom: START,
    }),
  );
  expect(instance.latest()?.areas.find(({ area }) => area === "security")?.envelope).toMatchObject({
    state: "failed",
    observedAt: START,
  });
  fixture.setBudget(4000);
  vi.setSystemTime(Date.parse(START) + 65 * 60_000);
  await instance.sweep();
  expect(instance.latest()?.areas.find(({ area }) => area === "security")?.envelope).toMatchObject({
    state: "fresh",
    observedAt: new Date(Date.now()).toISOString(),
  });
  expect(
    instance.latest()?.reads.filter((read) => read.failure?.startsWith("Read deferred:")),
  ).toEqual([]);
});

it.each([
  [
    "code scanning",
    "code-scanning",
    "dependabot alerts",
    "shipped:code:CodeQL:x",
    "shipped:dep:maven:x",
  ],
  [
    "vulnerabilities",
    "dependabot",
    "code scanning alerts",
    "shipped:dep:maven:x",
    "shipped:code:CodeQL:x",
  ],
])(
  "a first sweep whose %s lists all failed keeps the other scanner's whole, until the budget puts it off",
  async (lost, path, whole, lostRule, wholeRule) => {
    const fixture = recording();
    const runText: Exec["runText"] = (cmd, args, options) =>
      args.some((arg) => arg.includes(`/${path}/`))
        ? Promise.resolve({ ok: true, data: "", exitCode: 1, stderr: "HTTP 502" })
        : fixture.exec.runText(cmd, args, options);
    const exec: Exec = { runText, runJSON: (...args) => fixture.exec.runJSON(...args) };
    const instance = service(exec, "first");
    await instance.start();
    const seen = () => {
      const view = instance.latest();
      if (!view) throw new Error("No view");
      const reads = view.reads.filter(({ object }) => /security|alerts/.test(object));
      return { view, reads, notRead: view.briefing.today?.causes?.notRead.alert };
    };
    const first = seen();
    const names = ["osdu-spi", "osdu-spi-stack", "partition"];
    expect(first.notRead).toEqual(names.map((name) => `${name}: ${lost}`));
    expect(first.view.security?.unread.map(({ list }) => list)).toEqual(
      names.map(() => (lost === "code scanning" ? "code" : "dependabot")),
    );
    const [stack] = first.view.briefing.repositories.rows.filter(
      ({ id }) => id === "repo:osdu-spi",
    );
    expect(stack?.sub).not.toContain("not read whole");
    expect(first.reads).toHaveLength(6);
    for (const { object, failure } of first.reads)
      expect(failure === undefined, object).toBe(object === whole);
    expect(first.view.areas.find(({ area }) => area === "security")?.envelope.state).toBe("failed");
    expect(JSON.stringify(ruleReading(first.view, lostRule))).toContain("may still hold it");
    expect(JSON.stringify(ruleReading(first.view, wholeRule))).toContain(
      "No open alert this sweep.",
    );

    fixture.setBudget(50);
    vi.setSystemTime(Date.parse(START) + 5 * 60_000);
    await instance.sweep();
    expect(seen().notRead).toHaveLength(6);
    expect(fixture.unexpected).toEqual([]);
  },
);

it("promises no sync PR once GitHub is put off, though the older reads were whole", async () => {
  const fixture = recording(QUEUE);
  const instance = service(fixture.exec, "put-off");
  const sweepAt = async (minutes: number) => {
    vi.setSystemTime(Date.parse(START) + minutes * 60_000);
    await instance.sweep();
    return instance.latest()?.briefing.flow?.schedule?.text;
  };
  await instance.start();
  const row = () => {
    const found = instance.latest()?.upstreamPlace?.stages.queued.fork.sections[0]?.rows[0];
    return [found?.status[0]?.word, ...(found?.gaps ?? []).map(({ text }) => text)];
  };
  // GitLab is not due yet, so this sweep keeps the queue, the filter and the diffs it holds.
  expect(await sweepAt(5)).toBe(ONE_SYNC);
  expect(row()).toEqual(["Arriving"]);
  fixture.setBudget(50);
  expect(await sweepAt(10)).toBe("1 fork unread.");
  expect(row()).toEqual([
    "Queued",
    "partition's pull requests",
    "partition's issues",
    "partition's runs",
  ]);
  expect(instance.latest()?.reads).toContainEqual(
    expect.objectContaining({
      source: "github",
      object: "github",
      failure: "Read deferred: insufficient budget",
    }),
  );
  expect(fixture.unexpected).toEqual([]);
});

/** A service whose fork has one queued commit and whose stack has an upgrade in flight, put off at minute 10. */
async function putOff(name: string) {
  const fixture = recording(QUEUE);
  const db = database(name);
  const armed = new Map<number, () => void>();
  const rearmed = new Map<number, () => void>();
  const options: Partial<SweepServiceOptions> = {
    needsRolloutRead: () => true,
    timers: {
      after: (ms, callback) => {
        armed.set(ms, callback);
        rearmed.get(ms)?.();
        return () => {};
      },
    },
  };
  const instance = service(fixture.exec, name, options, db);
  const watch = new WatchRoutes({
    db: () => db,
    fleet: name,
    ctx: createContext(),
    appData: directory,
    exec: fixture.exec,
    onError: (error) => {
      throw error;
    },
  });
  const at = (minutes: number) => vi.setSystemTime(Date.parse(START) + minutes * 60_000);
  /** Runs the in-flight poll and waits for the service to arm the next one. */
  const poll = async () => {
    const next = new Promise<void>((resolve) => rearmed.set(INFLIGHT_POLL_MS, resolve));
    armed.get(INFLIGHT_POLL_MS)?.();
    await next;
    rearmed.clear();
  };
  const shown = () => {
    const latest = instance.latest();
    return {
      sentence: latest?.briefing.flow?.schedule?.text,
      github: latest?.areas.find(({ area }) => area === "github")?.envelope.state,
      // A rollout read lists its own wait beside the areas a sweep put off.
      settings: watch.status.deferredAreas
        .map(({ area }) => area)
        .filter((area) => area !== "rollout"),
    };
  };
  fixture.setUpgrading(true);
  await instance.start();
  at(5);
  await instance.sweep();
  expect(shown()).toEqual({ sentence: ONE_SYNC, github: "fresh", settings: [] });
  fixture.setBudget(50);
  at(10);
  await instance.sweep();
  return { fixture, db, options, instance, at, poll, shown };
}

const PUT_OFF = {
  sentence: "1 fork unread.",
  github: "failed",
  settings: ["github", "runs", "approvals", "lifecycle", "template", "details"],
};

function budgetLog() {
  return readFileSync(join(directory, "sweep-budget.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

it("keeps an area put off through polls and rollout reads until a full sweep reads it", async () => {
  const { fixture, instance, at, poll, shown } = await putOff("kept");
  expect(shown()).toEqual(PUT_OFF);
  const queriesSince = (mark: number) =>
    fixture.log.slice(mark).filter((line) => line.includes("spicodeBudget")).length;
  // At minute 11 the budget holds the rollout read back too; by 61 it has reset and the read runs.
  for (const [minute, reads] of [
    [11, false],
    [61, true],
  ] as const) {
    if (reads) fixture.setBudget(4000);
    at(minute);
    const mark = fixture.log.length;
    const cursor = instance.latest()?.cursor ?? 0;
    const lines = budgetLog().length;
    await poll();
    expect(fixture.log.length).toBeGreaterThan(mark);
    expect(budgetLog()).toHaveLength(lines);
    await instance.scopedRead();
    expect(instance.latest()?.cursor).toBe(cursor + 1);
    const queries = queriesSince(mark);
    expect(queries > 0).toBe(reads);
    expect(budgetLog().at(-1)).toMatchObject({ cost: 2 * queries, calls: queries });
    expect(shown()).toEqual(PUT_OFF);
  }

  // The settled upgrade makes the poll itself run the full sweep that reads everything again.
  fixture.setUpgrading(false);
  at(65);
  const mark = fixture.log.length;
  await poll();
  const queries = queriesSince(mark);
  expect(queries).toBeGreaterThan(0);
  expect(budgetLog().at(-1)).toMatchObject({ calls: queries, cost: 2 * queries, deferred: [] });
  expect(shown()).toMatchObject({ github: "fresh", settings: [] });
  expect(fixture.unexpected).toEqual([]);
});

it("keeps an area put off through a restart whose first sweep fails before it reads", async () => {
  const { fixture, db, options, instance, at, shown } = await putOff("restarted");
  await instance.stop();
  const restarted = service(fixture.exec, "restarted", options, db);
  at(11);
  const cursor = vi.spyOn(restarted["snapshots"], "latestCursor").mockImplementationOnce(() => {
    throw new Error("database is locked");
  });
  await expect(restarted.start()).rejects.toThrow("database is locked");
  cursor.mockRestore();
  const before = restarted.latest()?.cursor ?? 0;
  await restarted.scopedRead();
  expect(restarted.latest()?.cursor).toBe(before + 1);
  expect(shown()).toEqual(PUT_OFF);
});

it("does not confirm cached template or detail reads from failed GitHub selectors, or stop later areas", async () => {
  const fixture = recording();
  const instance = service(fixture.exec, "failed");
  await instance.start();
  fixture.failGithub();
  vi.setSystemTime(Date.parse(START) + 3 * SWEEP_MS);
  await instance.sweep();
  expect(fixture.unexpected).toEqual([]);
  const areas = new Map(instance.latest()?.areas.map(({ area, envelope }) => [area, envelope]));
  expect(areas.get("github")?.state).toBe("failed");
  expect(areas.get("template")?.state).toBe("stale");
  expect(areas.get("details")?.state).toBe("stale");
  expect(areas.get("runs")?.state).toBe("fresh");
  expect(areas.get("lifecycle")?.state).toBe("fresh");
});

it("carries template and detail reads forward from the last sweep that confirmed them when GitHub fails", async () => {
  const fixture = recording();
  const instance = service(fixture.exec, "carried");
  await instance.start();
  const confirmed = Date.parse(START) + 3 * SWEEP_MS;
  vi.setSystemTime(confirmed);
  await instance.sweep();
  const envelopes = () =>
    ["template", "details"].map(
      (area) => instance.latest()?.areas.find((entry) => entry.area === area)?.envelope,
    );
  const t1 = new Date(confirmed).toISOString();
  expect(envelopes()).toEqual([
    expect.objectContaining({ state: "fresh", observedAt: t1 }),
    expect.objectContaining({ state: "fresh", observedAt: t1 }),
  ]);
  fixture.failGithub();
  for (const [offset, state] of [
    [SWEEP_MS, "fresh"],
    [2 * SWEEP_MS, "fresh"],
    [2 * SWEEP_MS + 60_000, "stale"],
  ] as const) {
    vi.setSystemTime(confirmed + offset);
    await instance.sweep();
    expect(instance.latest()?.areas.find(({ area }) => area === "github")?.envelope.state).toBe(
      "failed",
    );
    expect(envelopes()).toEqual([
      expect.objectContaining({ state, observedAt: t1 }),
      expect.objectContaining({ state, observedAt: t1 }),
    ]);
  }
  expect(fixture.unexpected).toEqual([]);
});

it("keeps a cut job listing incomplete on subsequent successful area reads", async () => {
  const fixture = recording();
  fixture.cutJobs();
  const instance = service(fixture.exec, "cut");
  await instance.start();
  vi.setSystemTime(Date.parse(START) + 3 * SWEEP_MS);
  await instance.sweep();
  expect(fixture.unexpected).toEqual([]);
  for (const area of ["runs", "lifecycle"]) {
    expect(instance.latest()?.areas.find((entry) => entry.area === area)?.envelope).toMatchObject({
      state: "incomplete",
      completeness: { kind: "cut" },
    });
  }
});
