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
  readRolloutScope,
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
    state: "deferred",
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
  ["all of GitHub", "github", /r_template:|r_fork0:/],
  ["one fork", "github", /r_fork0:/],
  ["Releases", "releases", /\{ createdAt \}/],
] as const)(
  "a throttle met while reading %s puts its area off, beside a GitLab outage that still fails",
  async (what, source, stopped) => {
    const fixture = recording();
    let hot = false;
    let gitlab = true;
    const exec: Exec = {
      runText: async (cmd, args, options) =>
        hot && args.some((arg) => arg.startsWith("query=") && stopped.test(arg))
          ? {
              ok: true,
              data: '{"message":"You have exceeded a secondary rate limit. Retry after 600 seconds."}',
              exitCode: 1,
              stderr: "gh: HTTP 403",
            }
          : fixture.exec.runText(cmd, args, options),
      runJSON: async (cmd, ...rest) =>
        gitlab || cmd !== "glab"
          ? fixture.exec.runJSON(cmd, ...rest)
          : { ok: false, error: "HTTP 502", code: 1 },
    };
    const instance = service(exec, "throttled");
    const shown = (name: string) => {
      const view = instance.latest();
      return name === "releases"
        ? view?.provenance.find(({ path }) => path === "/releases/lines")?.envelope
        : view?.areas.find(({ area }) => area === name)?.envelope;
    };
    await instance.start();
    expect(shown(source)).toMatchObject({ state: "fresh", observedAt: START });

    hot = true;
    gitlab = false;
    vi.setSystemTime(Date.parse(START) + 65 * 60_000);
    await instance.sweep();
    expect(shown(source)).toMatchObject({ state: "deferred", observedAt: START });
    expect(shown("upstream")).toMatchObject({ state: "failed" });
    if (what === "all of GitHub")
      expect(instance.latest()?.reads.filter(({ area }) => area === "github")).toEqual([
        expect.objectContaining({
          object: "github",
          failure: expect.stringMatching(/^Read deferred: GitHub throttled GraphQL until /),
          retainedFrom: START,
        }),
      ]);

    hot = false;
    vi.setSystemTime(Date.parse(START) + 76 * 60_000);
    await instance.sweep();
    expect(shown(source)).toMatchObject({
      state: "fresh",
      observedAt: new Date(Date.now()).toISOString(),
    });
  },
);

it.each([
  ["template", "Bad credentials"],
  ["fork", "Bad credentials"],
  ["template", "cut the response short"],
  ["fork", "cut the response short"],
] as const)(
  "a sweep that throttles the %s batch while the other fails with '%s' reads failed, and later throttles keep it so",
  async (first, wrong) => {
    const fixture = recording();
    let answer: (batch: string) => "throttled" | "wrong" | "read" = () => "read";
    const exec: Exec = {
      runText: async (cmd, args, options) => {
        const query = args.find((arg) => arg.startsWith("query=")) ?? "";
        const batch = /r_(template|fork)\d*:/.exec(query)?.[1];
        const said = batch ? answer(batch) : "read";
        if (said === "read") return fixture.exec.runText(cmd, args, options);
        return said === "throttled"
          ? {
              ok: true,
              data: '{"message":"You have exceeded a secondary rate limit. Retry after 600 seconds."}',
              exitCode: 1,
              stderr: "gh: HTTP 403",
            }
          : wrong === "cut the response short"
            ? { ok: true, data: "", exitCode: 1, stderr: "gh: unexpected EOF" }
            : {
                ok: true,
                data: '{"message":"Bad credentials","status":"401"}',
                exitCode: 1,
                stderr: "gh: Bad credentials (HTTP 401)",
              };
      },
      runJSON: (...args) => fixture.exec.runJSON(...args),
    };
    const instance = service(exec, `mixed-${first}-${wrong}`);
    const github = () => {
      const view = instance.latest();
      return {
        state: view?.areas.find(({ area }) => area === "github")?.envelope.state,
        progress: instance.progress?.sources.find(({ source }) => source === "github")?.state,
        fork: view?.reads.find(({ area, object }) => area === "github" && object === REPO)?.failure,
      };
    };
    const sweep = async (minutes: number, next: typeof answer) => {
      answer = next;
      vi.setSystemTime(Date.parse(START) + minutes * 60_000);
      await instance.sweep();
      return github();
    };
    await instance.start();
    const lost = { state: "failed", fork: expect.stringContaining(wrong) };
    expect(await sweep(65, (batch) => (batch === first ? "throttled" : "wrong"))).toMatchObject({
      ...lost,
      progress: "failed",
    });
    expect(await sweep(80, (batch) => (batch === "fork" ? "throttled" : "read"))).toMatchObject(
      lost,
    );
    expect(await sweep(95, () => "throttled")).toMatchObject(lost);
    expect((await sweep(110, () => "read")).state).toBe("fresh");
  },
);

it("a Releases read that is signed out on one list and throttled on another says it failed", async () => {
  const fixture = recording();
  let hot = false;
  let listError = "gh: Bad credentials (HTTP 401)";
  const instance = service(
    {
      runText: async (cmd, args, options) =>
        !hot
          ? fixture.exec.runText(cmd, args, options)
          : args.some((arg) => /\/releases\?/.test(arg))
            ? { ok: false, error: listError, code: 1 }
            : args.some((arg) => arg.startsWith("query=") && /\{ createdAt \}/.test(arg))
              ? {
                  ok: true,
                  data: '{"message":"You have exceeded a secondary rate limit. Retry after 600 seconds."}',
                  exitCode: 1,
                  stderr: "gh: HTTP 403",
                }
              : fixture.exec.runText(cmd, args, options),
      runJSON: (...args) => fixture.exec.runJSON(...args),
    },
    "releases-mixed",
  );
  await instance.start();
  hot = true;
  vi.setSystemTime(Date.parse(START) + 65 * 60_000);
  await instance.sweep();
  const state = () =>
    instance.latest()?.provenance.find(({ path }) => path === "/releases/lines")?.envelope?.state;
  expect(state()).toBe("failed");
  expect(instance.progress?.sources.find(({ source }) => source === "releases")?.state).toBe("cut");
  listError = "gh: You have exceeded a secondary rate limit (HTTP 403)";
  vi.setSystemTime(Date.parse(START) + 110 * 60_000);
  await instance.sweep();
  expect(state()).toBe("failed");
});

it("says Releases was put off when the budget stops it before it starts", async () => {
  const fixture = recording();
  const instance = service(fixture.exec, "releases-off");
  await instance.start();
  fixture.setBudget(50);
  vi.setSystemTime(Date.parse(START) + 65 * 60_000);
  await instance.sweep();
  const view = instance.latest();
  expect(view?.provenance.find(({ path }) => path === "/releases/lines")?.envelope).toMatchObject({
    state: "deferred",
    observedAt: START,
  });
});

it("an area whose last read failed still reads failed when the budget then puts it off", async () => {
  const fixture = recording();
  const instance = service(fixture.exec, "failed-first");
  const state = () =>
    instance.latest()?.areas.find(({ area }) => area === "github")?.envelope.state;
  await instance.start();
  fixture.failGithub();
  await instance.sweep();
  expect(state()).toBe("failed");
  fixture.setBudget(50);
  vi.setSystemTime(Date.parse(START) + 5 * 60_000);
  await instance.sweep();
  expect(state()).toBe("failed");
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

/** A service whose fork has one queued commit and whose stack has an upgrade in flight. */
async function upgradingFleet(name: string, wrap = (exec: Exec) => exec) {
  const fixture = recording(QUEUE);
  const db = database(name);
  const armed = new Map<number, () => void>();
  const rearmed = new Map<number, () => void>();
  const options: Partial<SweepServiceOptions> = {
    needsRolloutRead: () => true,
    // The reader that writes to the areas' own records; the Rollout page's keeps its failures on the page.
    readRollout: readRolloutScope,
    ttlMs: 10 * 60 * 60_000,
    onStatus: (status) => watch.publishStatus(status),
    timers: {
      after: (ms, callback) => {
        armed.set(ms, callback);
        rearmed.get(ms)?.();
        return () => {};
      },
    },
  };
  const instance = service(wrap(fixture.exec), name, options, db);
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
  return { fixture, db, options, instance, watch, at, poll, shown };
}

/** The same fleet, put off by the budget at minute 10. */
async function putOff(name: string) {
  const fleet = await upgradingFleet(name);
  fleet.fixture.setBudget(50);
  fleet.at(10);
  await fleet.instance.sweep();
  return fleet;
}

const PUT_OFF = {
  sentence: "1 fork unread.",
  github: "deferred",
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

const WRONG = "gh: Service Unavailable (HTTP 503)";
const THROTTLE = "gh: You have exceeded a secondary rate limit (HTTP 403)";
const DISABLED = "gh: Dependabot alerts are disabled for this repository (HTTP 403)";

/** A GraphQL throttle as gh replies it, with a wait that outlasts the sweep: the query throws by class. */
const HELD = "You have exceeded a secondary rate limit. Retry after 600 seconds.";

/** The upgrading fleet with a sync schedule on its fork, so the rollout read runs, and requests that fail on demand. */
async function failingFleet(name: string) {
  /** The latest rule that matches a request fails it. */
  let failing: { match: RegExp; error: string }[] = [];
  const fork = {
    nameWithOwner: REPO,
    url: `https://github.com/${REPO}`,
    main: { target: { oid: "head", committedDate: START } },
    marker: { text: "head" },
    pullRequests: { totalCount: 0, nodes: [] },
    pastPrs: { nodes: [] },
  };
  const fails = (args: readonly string[]) => {
    const rule = failing.find(({ match }) => args.some((arg) => match.test(arg)));
    return rule && { ok: false as const, error: rule.error, code: 1 };
  };
  const fleet = await upgradingFleet(name, (exec) => ({
    runText: async (cmd, args, options) => {
      const failed = fails(args);
      if (failed?.error === DISABLED) return { ok: true, data: "", stderr: DISABLED, exitCode: 1 };
      if (failed?.error === HELD)
        return { ok: true, data: JSON.stringify({ message: HELD }), stderr: HELD, exitCode: 1 };
      if (failed) return failed;
      const query = args.find((arg) => arg.startsWith("query=")) ?? "";
      const rollout = /\bfork: repository/.test(query)
        ? { fork }
        : /\btemplate: repository/.test(query) && query.includes("main: ref")
          ? { template: { nameWithOwner: "Azure/osdu-spi", main: { target: { oid: "head" } } } }
          : undefined;
      if (rollout) return { ok: true, data: JSON.stringify({ data: rollout }), exitCode: 0 };
      const reply = await exec.runText(cmd, args, options);
      if (!reply.ok || !query.includes("r_fork0:")) return reply;
      const body = JSON.parse(reply.data);
      if (body.data?.r_fork0)
        body.data.r_fork0.syncTemplate = { text: 'on:\n  schedule:\n    - cron: "0 2 * * *"\n' };
      return { ...reply, data: JSON.stringify(body) };
    },
    runJSON: async (cmd, args, options) => fails(args) ?? exec.runJSON(cmd, args, options),
  }));
  const fail = (match: RegExp, error: string) => {
    failing = [{ match, error }, ...failing];
  };
  const heal = () => {
    failing = [];
  };
  return { ...fleet, fail, heal };
}

const SYNC_RUNS = new RegExp(`${REPO}/actions/workflows/sync\\.yml/runs`);
/** Every writer of an area's read records, by the requests that fail and what makes it write. */
const WRITERS = {
  runs: {
    "a sweep losing one list": [SYNC_RUNS, "sweep"],
    "a sweep losing every list": [/repos\/.*\/actions\//, "sweep"],
    "a rollout read": [SYNC_RUNS, "scopedRead"],
  },
  github: {
    "a sweep losing one repository": [/r_fork0:/, "sweep"],
    "a sweep losing every repository": [/r_(fork0|template):/, "sweep"],
    "a rollout read": [/\bfork: repository/, "scopedRead"],
  },
  lifecycle: {
    "a sweep losing one workflow": [/env-upgrade\.yml\/runs/, "sweep"],
    "a sweep losing every workflow": [/osdu-spi-stack\/actions\//, "sweep"],
    "a poll": [/\/actions\/runs\/5$/, "poll"],
  },
  releases: { "a Releases read": [/\/releases\?/, "sweep"] },
} as const satisfies Record<string, Record<string, readonly [RegExp, string]>>;
const PAIRS = Object.entries(WRITERS).flatMap(([area, writers]) =>
  Object.entries(writers).flatMap(([failed, first]) =>
    Object.entries(writers).map(([throttled, second]) => ({
      area,
      failed,
      throttled,
      first,
      second,
    })),
  ),
);

it.each(PAIRS)(
  "$area: a failure in $failed stands through a throttle in $throttled and a budget skip, until a good read",
  async ({ area, failed, throttled, first, second }) => {
    const { fixture, instance, at, poll, fail, heal } = await failingFleet(
      `${area} ${failed} ${throttled}`,
    );
    const state = () => {
      const view = instance.latest();
      return area === "releases"
        ? view?.provenance.find(({ path }) => path === "/releases/lines")?.envelope?.state
        : view?.areas.find((entry) => entry.area === area)?.envelope.state;
    };
    const write = async (
      minute: number,
      [match, by]: (typeof PAIRS)[number]["first"],
      error: string,
    ) => {
      fail(match, error);
      at(minute);
      if (by === "sweep") await instance.sweep();
      else {
        if (by === "poll") await poll();
        await instance.scopedRead();
      }
      heal();
      return state();
    };
    // Finished runs keep their cached jobs, so a good read of runs can be stale.
    const read = /^(fresh|stale)$/;
    expect(state()).toMatch(read);
    expect(await write(66, first, WRONG)).toBe("failed");
    expect(await write(74, second, THROTTLE)).toBe("failed");
    fixture.setBudget(50);
    at(82);
    await instance.sweep();
    expect(state()).toBe("failed");
    fixture.setBudget(4000);
    at(130);
    await instance.sweep();
    expect(state()).toMatch(read);
    if (area === "releases" || first !== second) return;
    expect(await write(138, second, THROTTLE)).toBe("deferred");
  },
);

type WindowWords = {
  sweepSegment(view: unknown, progress: null, next: null, now: number): { text?: string };
  sourceStanding(input: Record<string, unknown>): { text?: string };
  failedReadGroups(reads: readonly unknown[]): { source: string; words: string }[];
  sourceState(envelope: unknown, now: number): { text: string };
  SweepSection: unknown;
  SweepEvidence: unknown;
  createElement(type: unknown, props: Record<string, unknown>): unknown;
  renderToStaticMarkup(element: unknown): string;
};
// The host has no dependency on the window; this draws a real sweep in the window's own words, by path.
const windowWords = async (...paths: string[]): Promise<WindowWords> =>
  Object.assign(
    {},
    ...(await Promise.all(paths.map((path) => import(/* @vite-ignore */ `../../../../${path}`)))),
  );

it("one alert list's failure stands through its throttle, a budget skip and a restart, until it is read", async () => {
  const { sweepSegment, sourceStanding, failedReadGroups } = await windowWords(
    "apps/window/src/components/capsule/sweep.js",
    "apps/window/src/settings/SweepSection.js",
    "apps/window/src/components/evidence/FailedReads.js",
  );
  const { fixture, db, options, instance, at, fail, heal } = await failingFleet("alerts");
  const said = (from = instance) => {
    const view = from.latest();
    if (!view) throw new Error("No view");
    const envelope = view.areas.find(({ area }) => area === "security")?.envelope;
    const put = view.reads.find((r) => r.object === "security" && r.source === "security");
    const settings = sourceStanding({
      source: "security",
      envelope,
      deferral: put?.failure,
      now: Date.now(),
    }).text;
    return {
      footer: sweepSegment(view, null, null, Date.now()).text,
      settings: settings?.replace(/ showing .*/, ""),
      evidence: failedReadGroups(view.reads.filter((r) => r !== put)).flatMap((group) =>
        group.source === "security" ? [group.words] : [],
      ),
    };
  };
  const list = new RegExp(`${REPO}/code-scanning/alerts`);
  const sweep = async (minute: number, error?: string) => {
    if (error) fail(list, error);
    at(minute);
    await instance.sweep();
    heal();
    return said();
  };
  const failed = {
    footer: "1 failed",
    settings: "failed ·",
    evidence: ["unavailable for code scanning"],
  };
  expect(await sweep(35, WRONG)).toEqual(failed);
  expect(await sweep(70, THROTTLE)).toEqual(failed);
  fixture.setBudget(50);
  expect(await sweep(105)).toEqual(failed);
  await instance.stop();
  const restarted = service(fixture.exec, "alerts", options, db);
  at(106);
  await restarted.start();
  expect(said(restarted)).toEqual(failed);
  fixture.setBudget(4000);
  at(140);
  await restarted.sweep();
  expect(said(restarted)).toMatchObject({ settings: undefined, evidence: [] });
});

const ALERTS = /\/alerts/;
const RUNS = new RegExp(`repos/${REPO}/actions/(runs|workflows/)`);
const REPOS = /r_(fork0|template):/;
type Rule = readonly [RegExp, string];
/** Every way an area's read ends, as the requests each of its sweeps loses; "budget" loses them all. */
const ENDS: [
  end: string,
  area: string,
  said: "failed" | "put off",
  sweeps: (Rule[] | "budget")[],
][] = [
  [
    "a recovered list and a throttled sibling",
    "security",
    "put off",
    [[[/partition\/dependabot\/alerts/, WRONG]], [[/partition\/code-scanning\/alerts/, THROTTLE]]],
  ],
  [
    "a recovered list and a throttled sibling on every repository",
    "security",
    "put off",
    [[[/dependabot\/alerts/, WRONG]], [[/code-scanning\/alerts/, THROTTLE]]],
  ],
  [
    "a throttle after Dependabot was disabled",
    "security",
    "failed",
    [[[/dependabot\/alerts/, DISABLED]], [[/dependabot\/alerts/, THROTTLE]]],
  ],
  [
    "a throttle on the one repository whose Dependabot was disabled",
    "security",
    "failed",
    [[[/partition\/dependabot\/alerts/, DISABLED]], [[/partition\/dependabot\/alerts/, THROTTLE]]],
  ],
  [
    "the same list still throttled",
    "security",
    "failed",
    [[[/dependabot\/alerts/, WRONG]], [[/dependabot\/alerts/, THROTTLE]]],
  ],
  ["every read throttled by class", "github", "put off", [[[REPOS, HELD]]]],
  ["some reads throttled by class", "github", "put off", [[[/r_fork0:/, HELD]]]],
  ["every list throttled as a plain 403", "security", "put off", [[[ALERTS, THROTTLE]]]],
  ["every list throttled as a plain 403", "runs", "put off", [[[RUNS, THROTTLE]]]],
  ["every read throttled as a plain 403", "releases", "put off", [[[/\/releases\?/, THROTTLE]]]],
  [
    "some lists throttled as a plain 403",
    "security",
    "put off",
    [[[/code-scanning\/alerts/, THROTTLE]]],
  ],
  ["some lists throttled as a plain 403", "runs", "put off", [[[SYNC_RUNS, THROTTLE]]]],
  [
    "one real failure among throttles",
    "security",
    "failed",
    [
      [
        [ALERTS, THROTTLE],
        [/code-scanning\/alerts/, WRONG],
      ],
    ],
  ],
  [
    "one real failure among throttles",
    "runs",
    "failed",
    [
      [
        [RUNS, THROTTLE],
        [SYNC_RUNS, WRONG],
      ],
    ],
  ],
  [
    "a real failure, then a throttle by class",
    "github",
    "failed",
    [[[REPOS, WRONG]], [[REPOS, HELD]]],
  ],
  [
    "one real failure, then a throttle by class",
    "github",
    "failed",
    [[[/r_fork0:/, WRONG]], [[REPOS, HELD]]],
  ],
  [
    "a real failure, then a plain 403",
    "security",
    "failed",
    [[[ALERTS, WRONG]], [[ALERTS, THROTTLE]]],
  ],
  ["a real failure, then a plain 403", "runs", "failed", [[[RUNS, WRONG]], [[RUNS, THROTTLE]]]],
  ["the budget", "github", "put off", ["budget"]],
  ["the budget", "security", "put off", ["budget"]],
  ["a plain 403, then the budget", "security", "put off", [[[ALERTS, THROTTLE]], "budget"]],
];

it.each(ENDS)(
  "%s in %s reads as %s in the footer, its popover, Settings and Evidence, until a good read",
  async (end, area, said, sweeps) => {
    const {
      sweepSegment,
      sourceState,
      SweepSection,
      SweepEvidence,
      createElement,
      renderToStaticMarkup,
    } = await windowWords(
      "apps/window/src/components/capsule/sweep.js",
      "apps/window/src/settings/SweepSection.js",
      "apps/window/src/components/evidence/EvidenceTab.js",
      "node_modules/react/index.js",
      "node_modules/react-dom/server.js",
    );
    const { fixture, instance, watch, at, fail, heal } = await failingFleet(`${end} ${area}`);
    // Evidence's summary says a source with some failed reads was read only in part.
    const kind = (text: string | undefined) =>
      /failed|only in part/.test(text ?? "")
        ? "failed"
        : /put off|waits for/.test(text ?? "")
          ? "put off"
          : "read";
    const between = (html: string, from: string, to: string) => {
      const start = html.indexOf(from);
      expect(start, from).toBeGreaterThan(-1);
      return html.slice(html.indexOf(">", start), html.indexOf(to, start)).replace(/<[^>]*>/g, " ");
    };
    const places = () => {
      const view = instance.latest();
      const { progress } = instance;
      if (!view || !progress) throw new Error("No sweep");
      const envelope =
        view.areas.find((entry) => entry.area === area)?.envelope ??
        view.provenance.find(({ path }) => path === "/releases/lines")?.envelope;
      const state = {
        sweep: watch.status,
        progress,
        completed: progress,
        snapshot: { body: view },
        setup: { watchReady: true },
      };
      const store = {
        getState: () => state,
        getInitialState: () => state,
        subscribe: () => () => {},
      };
      const settings = renderToStaticMarkup(createElement(SweepSection, { store }));
      const evidence = renderToStaticMarkup(
        createElement(SweepEvidence, {
          snapshot: view,
          sweep: watch.status,
          progress,
          observed: true,
          now: Date.now(),
        }),
      );
      return {
        footer: kind(sweepSegment(view, null, null, Date.now()).text),
        popover: kind(sourceState(envelope, Date.now()).text),
        "last sweep": /\d+ sources? failed/.test(between(settings, 'data-tile="last"', "</div>")),
        settings: kind(between(settings, `data-source="${area}"`, "</li>").split("·")[1]),
        summary: kind(between(evidence, "</header>", "<section")),
        row: kind(between(evidence, `data-source="${area}"`, "</li>")),
        // A read that names only its repository says its real failure in a list of its own.
        listed: evidence.includes("Failed reads") ? "failed" : "",
      };
    };
    const all = (word: string) => ({
      footer: word,
      popover: word,
      "last sweep": word === "failed",
      settings: word,
      summary: word,
      row: word,
      listed: word === "failed" ? expect.any(String) : "",
    });
    let minute = 0;
    const sweep = async () => {
      minute += 65;
      at(minute);
      await instance.sweep();
      heal();
      return places();
    };
    expect(await sweep()).toEqual(all("read"));
    let last: unknown;
    let resumes: unknown;
    for (const lost of sweeps) {
      if (lost === "budget") fixture.setBudget(50);
      else for (const [match, error] of lost) fail(match, error);
      last = await sweep();
      resumes = instance.progress?.sources.flatMap((source) =>
        source.source === area && "resumeAt" in source ? [[area, source.resumeAt]] : [],
      );
      fixture.setBudget(4000);
    }
    expect(last).toEqual(all(said));
    if (end === "every read throttled by class")
      expect(resumes).toEqual([[area, new Date(Date.now() + 600_000).toISOString()]]);
    expect(await sweep()).toEqual(all("read"));
  },
);

it("a poll that meets a throttle keeps a failure until a good poll", async () => {
  const { instance, at, poll, fail, heal } = await failingFleet("polled");
  const lifecycle = async (minute: number, error?: string) => {
    if (error) fail(/\/actions\/runs\/5$/, error);
    else heal();
    at(minute);
    await poll();
    await instance.scopedRead();
    return instance.latest()?.areas.find(({ area }) => area === "lifecycle")?.envelope.state;
  };
  expect(await lifecycle(6, THROTTLE)).toBe("deferred");
  expect(await lifecycle(8, WRONG)).toBe("failed");
  expect(await lifecycle(10, THROTTLE)).toBe("failed");
  expect(await lifecycle(12)).toBe("fresh");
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
