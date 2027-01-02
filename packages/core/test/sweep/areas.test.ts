// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import { pullsComplete } from "../../src/brief/repo-today.js";
import { repositoriesOf } from "../../src/brief/repos.js";
import { forkReads } from "../../src/brief/service-home.js";
import { serviceWork } from "../../src/brief/service-work.js";
import { JOB_LOG_LIMIT } from "../../src/collect/lifecycle.js";
import { releaseBodyKey } from "../../src/collect/releases.js";
import {
  builtInFleet,
  CORE_LIB_REPO,
  fleetOf,
  GITLAB_EVERY_MS,
  PAST_PR_PAGE,
  RELEASES_EVERY_MS,
  SECURITY_EVERY_MS,
  type ServiceDef,
  STACK_REPO,
  SWEEP_MS,
  shortRepo,
} from "../../src/config.js";
import { createContext } from "../../src/context.js";
import { RecordingExec, ReplayExec } from "../../src/exec/index.js";
import type { Exec, ExecOutput } from "../../src/exec/port.js";
import { emptyFacts, type GithubLists } from "../../src/facts.js";
import { factsSchema } from "../../src/facts-schema.js";
import { GATEWAY_RETRY_WAIT_MS, type GqlError, GraphqlBudget } from "../../src/forge.js";
import { itemEvidence } from "../../src/inspect/item-evidence.js";
import { inspectRepo } from "../../src/inspect/repo.js";
import { syncRunFailure } from "../../src/inspect/run-failure.js";
import { buildModel, type Model } from "../../src/model/index.js";
import { nextText } from "../../src/model/next.js";
import { alertLists, openListRead } from "../../src/model/read-freshness.js";
import { detailsRead, prEvidence } from "../../src/model/rollout-stop.js";
import { createSweeper } from "../../src/sweep/areas.js";
import { cacheSchema, emptyCache, pruneCache } from "../../src/sweep/cache.js";
import { due } from "../../src/sweep/cadence.js";
import type { SweepProgress, SweepReads, SweepState } from "../../src/sweep/sweeper.js";
import { APP_VOICE } from "../../src/voice.js";
import storage1090 from "../fixtures/radar-storage-1090.json";
import {
  capturedLiveFacts,
  collectedLiveModel,
  LIVE_NOW,
  liveContext,
  required,
} from "../live-template";
import { servicePages, tabLines } from "../service-page";

const START = "2026-10-14T00:00:00.000Z";
const SIGNED_OUT = {
  gh: { stdout: "", stderr: "You are not logged into any accounts on github.com\n", exit: 1 },
  glab: {
    stdout: "",
    stderr: "X community.opengroup.org has not been authenticated with glab.\n",
    exit: 1,
  },
};
const aliases = (query: string, pattern: RegExp, value: unknown) =>
  Object.fromEntries([...query.matchAll(pattern)].map(([alias]) => [alias, value]));

function harness(repo = "owner/partition", remaining = 4000) {
  let time = Date.parse(START);
  let offline = false;
  let resetAt = "2099-01-01T00:00:00Z";
  let retry = true;
  let stored: unknown;
  let route: ((cmd: string, args: string[]) => ExecOutput | undefined) | undefined;
  const costs: number[] = [];
  const queries: string[] = [];
  const log: string[] = [];
  const ctx = createContext({
    fleet: fleetOf([{ id: "partition", repo, upstream: "osdu/partition", seeded: "2026-10-13" }]),
    clock: { now: () => new Date(time) },
  });
  const exec = new RecordingExec(
    async (cmd, args) => {
      const overridden = route?.(cmd, args);
      if (overridden) return overridden;
      if (offline) return { stdout: "", stderr: `${cmd} unavailable`, exit: 1 };
      const path =
        args.find(
          (a) => a.startsWith("repos/") || a.startsWith("projects/") || a.startsWith("groups/"),
        ) ?? "";
      const query = args.find((a) => a.startsWith("query=")) ?? "";
      let data: unknown;
      if (cmd === "gh" && query) {
        queries.push(query);
        if (query.includes("port_o0") && retry) {
          retry = false;
          costs.push(4);
          return { stdout: "", stderr: "", exit: 0 };
        }
        let payload: object;
        if (query.includes("stack: repository"))
          payload = {
            stack: { object: { text: `forks:\n  - service: partition\n    repo: ${repo}\n` } },
            template: { object: null },
          };
        else if (query.includes("r_template:") || query.includes("r_fork0:")) {
          const raw = (nameWithOwner: string) => ({
            nameWithOwner,
            url: `https://github.com/${nameWithOwner}`,
          });
          payload = query.includes("r_template:")
            ? { r_template: raw("Azure/osdu-spi"), r_stack: raw("Azure/osdu-spi-stack") }
            : { r_fork0: raw(repo) };
        } else if (query.includes("port_o"))
          payload = aliases(query, /port_[om]\d+/g, {
            issueCount: 0,
            nodes: [],
            pageInfo: { hasNextPage: false },
          });
        else if (query.includes("pom0:"))
          payload = aliases(query, /pom\d+(?=:)/g, { root: { oid: "blob" } });
        else if (query.includes("createdAt"))
          payload = Object.fromEntries(
            ctx.fleet.releaseRepos.map((_, i) => [`r${i}`, { createdAt: START }]),
          );
        else payload = { repository: { p0: { text: "<java.version>21</java.version>" } } };
        const cost = query.includes("port_o0") ? 7 : query.includes("createdAt") ? 3 : 2;
        costs.push(cost);
        data = {
          data: {
            ...payload,
            spicodeBudget: {
              cost,
              remaining,
              resetAt,
            },
          },
        };
      } else if (cmd === "glab" && query)
        data = query.includes("rootRef")
          ? {
              data: aliases(query, /p\d+(?=:)/g, {
                repository: { rootRef: "master" },
              }),
            }
          : {
              data: aliases(query, /p\d+(?=:)/g, {
                mergeRequests: { nodes: [], pageInfo: { hasNextPage: false } },
              }),
            };
      else if (args.includes("status"))
        return { stdout: `  ✓ Logged in to ${cmd} fixture host\n`, stderr: "", exit: 0 };
      else if (path.endsWith("SYNC_LAST_EVALUATED_SHA"))
        return { stdout: "", stderr: "gh: Not Found (HTTP 404)", exit: 1 };
      else if (path.endsWith("actions/variables?per_page=100&page=1"))
        data = { total_count: 0, variables: [] };
      else if (path.includes("/attempts/")) data = { total: 0, jobs: [] };
      else if (path.includes("/workflows/cascade.yml/"))
        data = {
          total: 1,
          runs: [
            {
              id: 5,
              name: "Cascade",
              path: "cascade.yml",
              event: "push",
              status: "completed",
              conclusion: "failure",
              created_at: START,
              updated_at: START,
              head_branch: "main",
              head_sha: "cascade",
              display_title: "Cascade",
              html_url: "u",
              run_attempt: 1,
            },
          ],
        };
      else if (path.includes("/actions/")) data = { total: 0, runs: [] };
      else if (path.endsWith("/commits/fork_integration")) data = { sha: "integration", at: START };
      else if (path.includes("/releases?"))
        return {
          stdout: JSON.stringify({ tag: "v1.0.0", at: START, body: "" }),
          stderr: "",
          exit: 0,
        };
      else if (path.includes("/git/matching-refs/tags/"))
        data = { tag: "v1.0.0", sha: "a".repeat(40) };
      else if (path.includes("/git/trees/")) data = { paths: [], truncated: false };
      else if (path.includes("/git/blobs/"))
        data = {
          content: Buffer.from("<os-core-common.version>1.0.0</os-core-common.version>").toString(
            "base64",
          ),
        };
      else if (path.includes("upstream-filter.yml"))
        data = {
          sha: "filter",
          content: Buffer.from("top_level:\n  docs: shared\n").toString("base64"),
        };
      else if (path.includes("/repository/branches/"))
        data = { commit: { id: "head", committed_date: START } };
      else if (path.includes("/repository/files/"))
        data = { content: Buffer.from("<project/>").toString("base64") };
      else if (path.includes("/repository/tags")) data = [{ name: "v1.0.0" }];
      else if (cmd === "glab") data = [];
      else if (path.includes("/dependabot/") || path.includes("/code-scanning/"))
        return { stdout: "", stderr: "", exit: 0 };
      else return { stdout: "", stderr: `unhandled ${cmd} ${args.join(" ")}`, exit: 1 };
      return { stdout: JSON.stringify(data), stderr: "", exit: 0 };
    },
    (line) => {
      log.push(line);
    },
  );
  const persist = {
    load: async () => structuredClone(stored),
    save: async (state: SweepState<ReturnType<typeof emptyCache>>) => {
      stored = structuredClone(state);
    },
  };
  const options = { ctx, exec, persist, factsSchema };
  return {
    options,
    costs,
    queries,
    log,
    setRoute: (next: typeof route) => {
      route = next;
    },
    setBudget: (left: number, until: string) => {
      remaining = left;
      resetAt = until;
    },
    setOffline: () => {
      offline = true;
    },
    advance: (ms: number) => {
      time += ms;
    },
  };
}

test("multi-area exec replay accounts for ledger, release, pin and retried GraphQL calls", async () => {
  const h = harness();
  const progress: SweepProgress[] = [];
  const sweeper = createSweeper({ ...h.options, progress: (event) => progress.push(event) });
  await sweeper.sweep();
  expect(sweeper.facts.github.error).toBeUndefined();
  expect(sweeper.facts.radar.error).toBeUndefined();
  expect(sweeper.facts.runs.data?.["owner/partition"]?.integration).toEqual({
    sha: "integration",
    at: START,
  });
  expect(sweeper.cache.releases.pins).toHaveProperty("owner/partition@v1.0.0");
  expect(h.queries.filter((q) => q.includes("port_o0"))).toHaveLength(2);
  expect(sweeper.cache.budget.cost).toBe(h.costs.reduce((sum, cost) => sum + cost, 0));
  expect(sweeper.cache.budget.calls).toBe(h.costs.length);
  expect(sweeper.cache.budget.deferred).toEqual([]);
  const replay = createSweeper({
    ...h.options,
    exec: new ReplayExec(h.log.join("")),
    persist: { load: async () => undefined, save: async () => {} },
  });
  await replay.sweep();
  expect(replay.facts).toEqual(sweeper.facts);
  expect(replay.cache).toEqual(sweeper.cache);
  expect(replay.reads).toEqual(sweeper.reads);
  expect(replay.model).toEqual(sweeper.model);
  expect(progress.length).toBeGreaterThan(0);
});

test("a full sweep falls back from a schema-invalid startup pin and persists the failure", async () => {
  const h = harness();
  const pin = JSON.stringify([{ id: "partition", repo: "owner/partition" }]);
  const startup = JSON.parse(pin) as ServiceDef[];
  const ctx = createContext({ ...h.options.ctx, fleet: fleetOf(startup) });
  let saved: SweepState<ReturnType<typeof emptyCache>> | undefined;
  const sweeper = createSweeper({
    ...h.options,
    ctx,
    fleetFiles: { services: "/services", rollout: "/rollout" },
    readFile: (path) => (path === "/services" ? pin : JSON.stringify({ schema: 1, lanes: 1 })),
    persist: {
      load: h.options.persist.load,
      save: async (state) => {
        saved = structuredClone(state);
        await h.options.persist.save(state);
      },
    },
  });

  await expect(sweeper.sweep()).resolves.toBeUndefined();
  expect(saved?.resolvedServices).toEqual(builtInFleet(null));
  expect(saved?.reads.fleet?.find((read) => read.object === "/services")).toMatchObject({
    object: "/services",
    failure: expect.stringContaining("upstream"),
  });
});

test("the releases read keeps the body of each open release PR the github area listed", async () => {
  const h = harness();
  const head = "c".repeat(40);
  const reads: string[] = [];
  h.setRoute((cmd, args) => {
    const query = args.find((a) => a.startsWith("query=")) ?? "";
    if (cmd === "gh" && query.includes("r_fork0:")) {
      const release = {
        number: 41,
        title: "chore(main): release 1.1.0",
        url: "https://github.com/owner/partition/pull/41",
        createdAt: START,
        updatedAt: START,
        isDraft: false,
        baseRefName: "main",
        headRefName: "release-please--branches--main",
        headRefOid: head,
      };
      const r_fork0 = {
        nameWithOwner: "owner/partition",
        url: "https://github.com/owner/partition",
        pullRequests: { totalCount: 1, nodes: [release] },
      };
      const spicodeBudget = { cost: 2, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" };
      return { stdout: JSON.stringify({ data: { r_fork0, spicodeBudget } }), stderr: "", exit: 0 };
    }
    const path = args.find((a) => a.startsWith("repos/") && a.includes("/pulls/"));
    if (cmd === "gh" && path) {
      reads.push(path);
      return {
        stdout: JSON.stringify({ state: "open", sha: head, body: "* synthetic\n" }),
        stderr: "",
        exit: 0,
      };
    }
    return undefined;
  });
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  expect(sweeper.facts.github.data?.repos["owner/partition"]?.prs.map((p) => p.number)).toEqual([
    41,
  ]);
  expect(reads).toEqual(["repos/owner/partition/pulls/41"]);
  expect(sweeper.cache.releases.bodies).toEqual({
    [releaseBodyKey("owner/partition", 41, head)]: {
      state: "read",
      repo: "owner/partition",
      number: 41,
      sha: head,
      at: START,
      body: "* synthetic\n",
    },
  });
});

test("a release PR's body waits between releases reads while the budget is below the floor", async () => {
  const h = harness();
  const head = "c".repeat(40);
  let reads = 0;
  let remaining = 4000;
  h.setRoute((cmd, args) => {
    if (cmd !== "gh") return undefined;
    if (args.some((a) => a.includes("/pulls/41"))) {
      reads += 1;
      return { stdout: "", stderr: "gh: HTTP 502", exit: 1 };
    }
    if (!args.some((a) => a.startsWith("query=") && a.includes("r_fork0:"))) return undefined;
    const release = {
      number: 41,
      title: "chore(main): release 1.1.0",
      url: "https://github.com/owner/partition/pull/41",
      createdAt: START,
      updatedAt: START,
      isDraft: false,
      baseRefName: "main",
      headRefName: "release-please--branches--main",
      headRefOid: head,
    };
    const r_fork0 = {
      nameWithOwner: "owner/partition",
      url: "https://github.com/owner/partition",
      pullRequests: { totalCount: 1, nodes: [release] },
    };
    const spicodeBudget = { cost: 2, remaining, resetAt: "2099-01-01T00:00:00Z" };
    return { stdout: JSON.stringify({ data: { r_fork0, spicodeBudget } }), stderr: "", exit: 0 };
  });
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  const first = reads;
  expect(first).toBeGreaterThan(0);
  h.advance(300_000);
  await sweeper.sweep();
  expect(reads).toBeGreaterThan(first);
  const funded = reads;
  remaining = 50;
  h.setBudget(50, "2099-01-01T00:00:00Z");
  h.advance(300_000);
  await sweeper.sweep();
  expect(reads).toBe(funded);
});

test("a release GitHub shows after the last releases read is read in the same sweep, once", async () => {
  const h = harness();
  const RELEASED = "2026-10-14T00:03:00.000Z";
  let released = false;
  let ledgerReads = 0;
  h.setRoute((cmd, args) => {
    const query = args.find((a) => a.startsWith("query=")) ?? "";
    if (cmd === "gh" && args.some((a) => a.startsWith("repos/owner/partition/releases?")))
      ledgerReads += 1;
    if (cmd !== "gh" || !query.includes("r_fork0:")) return undefined;
    const r_fork0 = {
      nameWithOwner: "owner/partition",
      url: "https://github.com/owner/partition",
      pullRequests: { totalCount: 0, nodes: [] },
      latestRelease: released
        ? { tagName: "v1.1.0", publishedAt: RELEASED, url: "https://github.com/owner/partition" }
        : null,
    };
    const spicodeBudget = { cost: 2, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" };
    return { stdout: JSON.stringify({ data: { r_fork0, spicodeBudget } }), stderr: "", exit: 0 };
  });
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  h.advance(120_000);
  await sweeper.sweep();
  const settled = ledgerReads;
  released = true;
  h.advance(120_000);
  await sweeper.sweep();
  expect(sweeper.facts.github.data?.repos["owner/partition"]?.release?.tag).toBe("v1.1.0");
  expect(ledgerReads).toBeGreaterThan(settled);
  const once = ledgerReads;
  h.advance(120_000);
  await sweeper.sweep();
  expect(ledgerReads).toBe(once);
});

test.each(["read", "deferred", "throttled"] as const)(
  "a factory hook throwing on every event cannot change a %s sweep",
  async (outcome) => {
    const run = async (progress?: (event: SweepProgress) => void) => {
      const h = harness("owner/partition", outcome === "deferred" ? 50 : 4000);
      if (outcome === "throttled")
        h.setRoute((cmd, args) =>
          cmd === "gh" && args.some((arg) => arg.startsWith("query="))
            ? {
                stdout: JSON.stringify({ message: "Retry after 600 seconds." }),
                stderr: "gh: HTTP 429\n",
                exit: 1,
              }
            : undefined,
        );
      let saved: unknown;
      const sweeper = createSweeper({
        ...h.options,
        progress,
        persist: {
          ...h.options.persist,
          save: async (state) => {
            saved = structuredClone(state);
            await h.options.persist.save(state);
          },
        },
      });
      const first = await sweeper.sweep();
      h.advance(1);
      const second = await sweeper.sweep();
      return {
        results: [first, second],
        facts: sweeper.facts,
        cache: sweeper.cache,
        reads: sweeper.reads,
        model: sweeper.model,
        saved,
      };
    };
    const baseline = await run();
    const events: SweepProgress[] = [];
    expect(
      await run((event) => {
        events.push(event);
        throw new Error("observer failed");
      }),
    ).toEqual(baseline);
    expect(events).toContainEqual(
      expect.objectContaining({ kind: "source", source: "releases", state: outcome }),
    );
    if (outcome === "read")
      expect(events).toContainEqual(expect.objectContaining({ state: "skipped" }));
    if (outcome === "throttled")
      expect(events).toContainEqual(expect.objectContaining({ kind: "throttle" }));
  },
);

test.each(["gh", "glab", "neither"] as const)(
  "when %s is signed out and GitLab answers, only gh can fail Sign-in",
  async (tool) => {
    const h = harness();
    h.setRoute((cmd, args) =>
      tool !== "neither" && cmd === tool && args[0] === "auth" ? SIGNED_OUT[tool] : undefined,
    );
    const events: SweepProgress[] = [];
    const sweeper = createSweeper({ ...h.options, progress: (event) => events.push(event) });
    await sweeper.sweep();
    if (tool !== "neither") {
      const status = sweeper.facts.auth.data?.[tool];
      expect(status?.ok).toBe(false);
      expect(sweeper.reads.auth).toContainEqual(
        expect.objectContaining({ source: tool, failure: status?.detail }),
      );
    }
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "source",
        source: "auth",
        ...(tool === "gh"
          ? {
              state: "failed",
              code: "signin",
              signinTool: "gh",
              reason: sweeper.facts.auth.data?.gh.detail,
            }
          : { state: "read" }),
      }),
    );
    for (const source of ["upstream", "radar"]) {
      expect(events).toContainEqual(
        expect.objectContaining({ kind: "source", source, state: "read" }),
      );
    }
  },
);

// glab 1.141 reports GitLab's 401 without the HTTP status for GraphQL.
const invalidGraphqlToken = {
  stdout: '{"errors":[{"message":"Invalid token"}]}',
  stderr: "glab: Invalid token\n",
  exit: 1,
};
const unauthorized = {
  stdout: '{"message":"401 Unauthorized"}',
  stderr: "glab: 401 Unauthorized (HTTP 401)\n",
  exit: 1,
};
test.each([
  ["upstream", "rootRef", invalidGraphqlToken],
  [
    "upstream",
    "/repository/branches/",
    {
      stdout: '{"error":"invalid_token","error_description":"Token was revoked."}',
      stderr: "glab: HTTP 401\n",
      exit: 1,
    },
  ],
  [
    "radar",
    "merge_requests?state=opened",
    {
      stdout: '{"message":"403 Forbidden"}',
      stderr: "glab: 403 Forbidden (HTTP 403)\n",
      exit: 1,
    },
  ],
  ["radar", "mergeRequests", invalidGraphqlToken],
] as const)("only %s needs glab when GitLab refuses %s", async (source, match, refusal) => {
  const h = harness();
  h.setRoute((cmd, args) => {
    if (cmd !== "glab") return;
    if (args[0] === "auth") return SIGNED_OUT.glab;
    if (args.some((arg) => arg.includes(match))) return refusal;
  });
  const events: SweepProgress[] = [];
  const sweeper = createSweeper({ ...h.options, progress: (event) => events.push(event) });
  await sweeper.sweep();
  expect(events).toContainEqual(expect.objectContaining({ source: "auth", state: "read" }));
  expect(events.filter((event) => "code" in event && event.code === "signin")).toEqual([
    expect.objectContaining({
      source,
      state: "failed",
      signinTool: "glab",
      reason: expect.stringContaining("glab"),
    }),
  ]);
  h.setRoute(undefined);
  events.length = 0;
  await sweeper.sweep({ force: true });
  for (const area of ["auth", "upstream", "radar"]) {
    expect(events).toContainEqual(expect.objectContaining({ source: area, state: "read" }));
  }
});

test("an expired glab token fails Upstream at rootRef before any REST branch read", async () => {
  const h = harness();
  let branchReads = 0;
  h.setRoute((cmd, args) => {
    if (cmd !== "glab") return;
    if (args[0] === "auth") return SIGNED_OUT.glab;
    if (args.some((arg) => arg.includes("/repository/branches/"))) branchReads++;
    return args[1] === "graphql" ? invalidGraphqlToken : unauthorized;
  });
  const events: SweepProgress[] = [];
  await createSweeper({ ...h.options, progress: (event) => events.push(event) }).sweep();
  expect(branchReads).toBe(0);
  expect(events).toContainEqual(expect.objectContaining({ source: "auth", state: "read" }));
  for (const source of ["upstream", "radar"]) {
    expect(events).toContainEqual(
      expect.objectContaining({
        source,
        state: "failed",
        code: "signin",
        signinTool: "glab",
        reason: expect.stringContaining("glab"),
      }),
    );
  }
});

test("a refused full diff names glab even after both sign-ins passed and the MR list was read", async () => {
  const h = harness();
  const json = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "", exit: 0 });
  h.setRoute((cmd, args) => {
    if (cmd !== "glab") return;
    const path = args.at(-1) ?? "";
    if (path.includes("merge_requests?state=opened"))
      return json([
        {
          iid: storage1090.iid,
          title: "Change",
          sha: storage1090.sha,
          created_at: START,
          updated_at: START,
          web_url: "https://community.opengroup.org/osdu/partition/-/merge_requests/1090",
        },
      ]);
    if (path.includes("/1090/diffs?")) return json(storage1090.diffs[Number(path.at(-1)) - 1]);
    if (path.includes("/1090/changes?")) return unauthorized;
  });
  const events: SweepProgress[] = [];
  const sweeper = createSweeper({ ...h.options, progress: (event) => events.push(event) });
  await sweeper.sweep();
  expect(events).toContainEqual(expect.objectContaining({ source: "auth", state: "read" }));
  expect(events).toContainEqual(
    expect.objectContaining({ source: "radar", state: "failed", code: "signin" }),
  );
  expect(sweeper.reads.radar).toContainEqual(
    expect.objectContaining({
      object: "merge_requests/1090/changes?access_raw_diffs=true",
      failure: expect.stringContaining("glab"),
    }),
  );
});

test.each([
  { stdout: "", stderr: "", exit: null, error: "spawn glab ENOENT" },
  { ...invalidGraphqlToken, stdout: "<html>proxy</html>" },
  { ...invalidGraphqlToken, stderr: "glab: Invalid token (HTTP 502)" },
  { ...invalidGraphqlToken, stdout: '{"errors":[{"message":"Invalid token"}],"data":null}' },
  { ...invalidGraphqlToken, exit: 0 },
  { stdout: "<html>proxy</html>", stderr: "glab: HTTP 403", exit: 1 },
  {
    stdout: '{"message":"401 Unauthorized"}',
    stderr: "glab: Request ID: 401-a (HTTP 502)",
    exit: 1,
  },
  { stdout: '{"message":"404 Not Found"}', stderr: "glab: 404 Not Found (HTTP 404)", exit: 1 },
  { stdout: '{"data":{"p0":null}}', stderr: "", exit: 0 },
])("signed-out glab does not explain an unproven GitLab failure ($stderr)", async (failure) => {
  const h = harness();
  h.setRoute((cmd, args) =>
    cmd !== "glab" ? undefined : args[0] === "auth" ? SIGNED_OUT.glab : failure,
  );
  const events: SweepProgress[] = [];
  await createSweeper({ ...h.options, progress: (event) => events.push(event) }).sweep();
  expect(events).toContainEqual(expect.objectContaining({ source: "auth", state: "read" }));
  for (const source of ["upstream", "radar"]) {
    expect(events).toContainEqual(
      expect.objectContaining({ kind: "source", source, state: "failed", code: "other" }),
    );
  }
});

test("merge request lists that all fail name the one that truly failed, not a throttle met first", async () => {
  const h = harness();
  let lists = 0;
  const forks = ["partition", "legal"].map((id) => ({
    id,
    repo: `owner/${id}`,
    upstream: `osdu/${id}`,
  }));
  const yaml = forks.map(({ id, repo }) => `  - service: ${id}\n    repo: ${repo}\n`).join("");
  h.setRoute((cmd, args) => {
    if (cmd === "glab" && args.some((arg) => arg.includes("merge_requests?state=opened")))
      return {
        stdout: "",
        stderr: lists++ ? "glab: 503 Service Unavailable" : "glab: 429 Too Many Requests",
        exit: 1,
      };
    if (!args.some((arg) => arg.includes("stack: repository"))) return undefined;
    const data = { stack: { object: { text: `forks:\n${yaml}` } }, template: { object: null } };
    return { stdout: JSON.stringify({ data }), stderr: "", exit: 0 };
  });
  const sweeper = createSweeper({
    ...h.options,
    ctx: createContext({ fleet: fleetOf(forks), clock: { now: () => new Date(START) } }),
  });
  await sweeper.sweep();
  expect(lists).toBe(2);
  expect(sweeper.facts.radar.error).toContain("503");
});

test.each(["timeout", "signed in"] as const)(
  "GitLab failures stay other when glab status is %s, regardless of API error prose",
  async (state) => {
    const h = harness();
    h.setRoute((cmd, args) => {
      if (cmd !== "glab") return undefined;
      if (args[0] === "auth")
        return state === "signed in"
          ? undefined
          : { stdout: "", stderr: "", exit: null, error: "Command timed out after 15000ms." };
      return { stdout: "", stderr: "sign in or retry after a timeout", exit: 1 };
    });
    const events: SweepProgress[] = [];
    await createSweeper({ ...h.options, progress: (event) => events.push(event) }).sweep();
    for (const source of ["upstream", "radar"]) {
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "source",
          source,
          state: "failed",
          code: "other",
        }),
      );
    }
  },
);

test("an unclassified auth transport failure reports other instead of guessing signin", async () => {
  const h = harness();
  h.setRoute((cmd, args) =>
    cmd === "gh" && args[0] === "auth"
      ? { stdout: "", stderr: "", exit: null, error: "sign in or retry" }
      : undefined,
  );
  const events: SweepProgress[] = [];
  await createSweeper({ ...h.options, progress: (event) => events.push(event) }).sweep();
  expect(
    events.find(
      (event) => event.kind === "source" && event.source === "auth" && event.state === "failed",
    ),
  ).toMatchObject({ code: "other", reason: "gh sign-in could not be checked: gh did not finish." });
});

test.each(["gh", "glab"] as const)(
  "when %s is signed out and the other check fails, the auth reason comes from gh",
  async (tool) => {
    const h = harness();
    h.setRoute((cmd, args) => {
      if (args[0] !== "auth") return undefined;
      return cmd === tool
        ? SIGNED_OUT[tool]
        : { stdout: "", stderr: "", exit: null, error: `${cmd} transport unavailable` };
    });
    const calls: SweepProgress[] = [];
    const sweeper = createSweeper({ ...h.options, progress: (event) => calls.push(event) });
    await sweeper.sweep();
    expect(
      calls.find(
        (event) => event.kind === "source" && event.source === "auth" && event.state === "failed",
      ),
    ).toMatchObject({
      code: tool === "gh" ? "signin" : "other",
      reason: sweeper.facts.auth.data?.gh.detail,
    });
    expect(sweeper.reads.auth?.find((record) => record.source !== tool)?.failure).toContain(
      "could not be checked",
    );
  },
);

test.each(["cut", "failed", "throttled"] as const)(
  "mixed release reads expose state-appropriate incomplete counts for %s reads",
  async (state) => {
    const h = harness();
    const initial = createSweeper(h.options);
    await initial.sweep();
    const saved = structuredClone({
      facts: initial.facts,
      cache: initial.cache,
      reads: initial.reads,
    });
    saved.cache.releases.records = saved.cache.releases.records.map((record) =>
      record.source === "github-pins"
        ? {
            ...record,
            completeness: { kind: "cut", reason: "page limit", read: 1, total: 2 },
          }
        : record,
    );
    if (state === "failed")
      h.setRoute((cmd, args) =>
        cmd === "gh" && args.some((arg) => arg.startsWith("repos/owner/partition/releases?"))
          ? { stdout: "", stderr: "releases unavailable", exit: 1 }
          : undefined,
      );
    if (state === "throttled")
      h.setRoute((cmd, args) =>
        cmd === "gh" &&
        args.some((arg) => arg.startsWith("query=") && arg.includes("{ createdAt }"))
          ? {
              stdout: JSON.stringify({ message: "Retry after 600 seconds." }),
              stderr: "gh: HTTP 429\n",
              exit: 1,
            }
          : undefined,
      );
    const calls: SweepProgress[] = [];
    const sweeper = createSweeper({
      ...h.options,
      persist: { ...h.options.persist, load: async () => structuredClone(saved) },
      progress: (event) => calls.push(event),
    });
    await sweeper.sweep({ force: true });
    const records = sweeper.cache.releases.records;
    expect(records.filter((record) => record.completeness.kind === "cut")).toHaveLength(1);
    const outcome = calls.find(
      (event) =>
        event.kind === "source" &&
        event.source === "releases" &&
        event.state === (state === "failed" ? "cut" : state),
    );
    expect(outcome).toBeDefined();
    if (state === "cut")
      expect(outcome).toMatchObject({ incomplete: { count: 1, total: records.length } });
    else if (state === "failed")
      expect(outcome).toMatchObject({
        incomplete: { count: 1, total: records.length },
        failed: { count: 1, services: ["partition"] },
      });
    else {
      expect(records.some((record) => record.failure !== undefined)).toBe(true);
      expect(outcome).not.toHaveProperty("incomplete");
    }
  },
);

test("run history that fails for a fork says so on its own source, and names the service", async () => {
  const h = harness();
  h.setRoute((cmd, args) => {
    if (cmd !== "gh") return undefined;
    // The harness serves no workflow list; an empty one leaves the recent runs page as the only failure.
    if (args.some((arg) => arg.endsWith("/actions/workflows?per_page=100")))
      return { stdout: JSON.stringify({ total: 0, workflows: [] }), stderr: "", exit: 0 };
    return args.some((arg) => arg.startsWith("repos/owner/partition/actions/runs?per_page=60"))
      ? { stdout: "", stderr: "run history unavailable", exit: 1 }
      : undefined;
  });
  const calls: SweepProgress[] = [];
  await createSweeper({ ...h.options, progress: (event) => calls.push(event) }).sweep();
  expect(calls.filter((event) => event.kind === "source" && event.source === "history")).toEqual([
    { kind: "source", source: "history", state: "reading", startedAt: START },
    expect.objectContaining({
      state: "cut",
      failed: expect.objectContaining({ services: ["partition"] }),
    }),
  ]);
});

test("every command of a sweep runs while a source says it is reading", async () => {
  const h = harness();
  let reading: string | undefined;
  const unlisted: string[] = [];
  const note = (args: readonly unknown[]) => {
    if (!reading) unlisted.push(JSON.stringify(args.slice(0, 2)));
  };
  const sweeper = createSweeper({
    ...h.options,
    exec: {
      runJSON: <T>(...args: Parameters<Exec["runJSON"]>) => {
        note(args);
        return h.options.exec.runJSON<T>(...args);
      },
      runText: (...args) => {
        note(args);
        return h.options.exec.runText(...args);
      },
    },
    progress: (event) => {
      if (event.kind === "source") reading = event.state === "reading" ? event.source : undefined;
    },
  });
  await sweeper.sweep();
  expect(unlisted).toEqual([]);
  h.advance(RELEASES_EVERY_MS);
  await sweeper.sweep();
  expect(unlisted).toEqual([]);
});

test("a release PR's body read between releases reads is listed under Release lines", async () => {
  const h = harness();
  const head = "c".repeat(40);
  let open = false;
  let reading: string | undefined;
  const bodies: (string | undefined)[] = [];
  h.setRoute((cmd, args) => {
    if (cmd !== "gh" || !open) return undefined;
    if (args.some((arg) => arg.includes("/pulls/41"))) {
      bodies.push(reading);
      return {
        stdout: JSON.stringify({ state: "open", sha: head, body: "* synthetic\n" }),
        stderr: "",
        exit: 0,
      };
    }
    if (!args.some((arg) => arg.startsWith("query=") && arg.includes("r_fork0:"))) return undefined;
    const release = {
      number: 41,
      title: "chore(main): release 1.1.0",
      url: "https://github.com/owner/partition/pull/41",
      createdAt: START,
      updatedAt: START,
      isDraft: false,
      baseRefName: "main",
      headRefName: "release-please--branches--main",
      headRefOid: head,
    };
    const r_fork0 = {
      nameWithOwner: "owner/partition",
      url: "https://github.com/owner/partition",
      pullRequests: { totalCount: 1, nodes: [release] },
    };
    const spicodeBudget = { cost: 2, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" };
    return { stdout: JSON.stringify({ data: { r_fork0, spicodeBudget } }), stderr: "", exit: 0 };
  });
  const calls: SweepProgress[] = [];
  const sweeper = createSweeper({
    ...h.options,
    progress: (event) => {
      calls.push(event);
      if (event.kind === "source") reading = event.state === "reading" ? event.source : undefined;
    },
  });
  await sweeper.sweep();
  open = true;
  calls.length = 0;
  h.advance(SWEEP_MS);
  await sweeper.sweep();
  expect(bodies).toEqual(["releases"]);
  expect(
    calls.flatMap((event) =>
      event.kind === "source" && event.source === "releases" ? [event.state] : [],
    ),
  ).toEqual(["reading", "read"]);
});

test("the collector reports releases in sweep order, including cadence skips and failed reads", async () => {
  const h = harness();
  const calls: SweepProgress[] = [];
  const sweeper = createSweeper({ ...h.options, progress: (event) => calls.push(event) });
  await sweeper.sweep();
  expect(
    calls
      .filter((event) => event.kind === "source" && event.state === "reading")
      .map((event) => event.kind === "source" && event.source),
  ).toEqual([
    "auth",
    "fleet",
    "github",
    "runs",
    "approvals",
    "lifecycle",
    "template",
    "details",
    "upstream",
    "radar",
    "security",
    "history",
    "rollout",
    "releases",
  ]);
  expect(calls.filter((event) => event.kind === "source").slice(-3, -1)).toEqual([
    { kind: "source", source: "releases", state: "reading", startedAt: START },
    {
      kind: "source",
      source: "releases",
      state: "read",
      endedAt: START,
      completeness: { kind: "complete" },
    },
  ]);
  calls.length = 0;
  await sweeper.sweep();
  expect(calls.filter((event) => event.kind === "source" && event.state === "skipped")).toEqual(
    ["upstream", "radar", "security", "rollout", "releases", "ranges"].map((source) => ({
      kind: "source",
      source,
      state: "skipped",
      endedAt: START,
      reason: "not due",
      code: "cadence",
    })),
  );
  h.setRoute((cmd, args) =>
    cmd === "gh" && args.some((arg) => arg.includes("/releases?"))
      ? { stdout: "", stderr: "releases unavailable", exit: 1 }
      : undefined,
  );
  calls.length = 0;
  await sweeper.sweep({ force: true });
  expect(calls.filter((event) => event.kind === "source" && event.source === "releases")).toEqual([
    { kind: "source", source: "releases", state: "reading", startedAt: START },
    {
      kind: "source",
      source: "releases",
      state: "cut",
      endedAt: START,
      completeness: { kind: "complete" },
      incomplete: { count: 0, total: sweeper.cache.releases.records.length },
      failed: {
        count: sweeper.cache.releases.records.filter((record) => record.failure).length,
        services: [],
      },
    },
  ]);
  h.setRoute((cmd, args) =>
    cmd === "gh" && args.some((arg) => arg.startsWith("query=") && arg.includes("{ createdAt }"))
      ? {
          stdout: JSON.stringify({ message: "Retry after 600 seconds." }),
          stderr: "gh: HTTP 429\n",
          exit: 1,
        }
      : undefined,
  );
  calls.length = 0;
  await sweeper.sweep({ force: true });
  expect(calls.filter((event) => event.kind === "source" && event.source === "releases")).toEqual([
    { kind: "source", source: "releases", state: "reading", startedAt: START },
    {
      kind: "source",
      source: "releases",
      state: "throttled",
      endedAt: START,
      reason: sweeper.cache.releases.records.find((record) => record.failure)?.failure,
      code: "throttled",
      completeness: { kind: "complete" },
      resumeAt: "2026-10-14T00:10:00.000Z",
    },
  ]);
});

test.each(["fleet", "releases"] as const)(
  "the factory reports %s's live throttle before its wait completes even if the hook throws",
  async (source) => {
    const h = harness();
    const calls: SweepProgress[] = [];
    let limited = false;
    h.setRoute((cmd, args) => {
      const marker = source === "fleet" ? "stack: repository" : "{ createdAt }";
      if (
        limited ||
        cmd !== "gh" ||
        !args.some((arg) => arg.startsWith("query=") && arg.includes(marker))
      )
        return undefined;
      limited = true;
      return {
        stdout: JSON.stringify({ message: "Retry after 30 seconds." }),
        stderr: "gh: HTTP 429\n",
        exit: 1,
      };
    });
    let release: (() => void) | undefined;
    let entered: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sleeping = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const budget = new GraphqlBudget(h.options.ctx.clock, async (ms) => {
      expect(ms).toBe(30_000);
      entered?.();
      await waiting;
      h.advance(ms);
    });
    const sweeper = createSweeper({
      ...h.options,
      budget,
      progress: (event) => {
        calls.push(event);
        throw new Error("observer failed");
      },
    });
    const pending = sweeper.sweep();
    await sleeping;
    try {
      expect(calls.filter((event) => event.kind === "throttle")).toEqual([
        {
          kind: "throttle",
          source,
          code: "throttled",
          reason: "Retry after 30 seconds.",
          resumeAt: "2026-10-14T00:00:30.000Z",
        },
      ]);
      expect(calls.filter((event) => event.kind === "source" && event.source === source)).toEqual([
        { kind: "source", source, state: "reading", startedAt: START },
      ]);
      expect(sweeper.sweeping).toBe(true);
    } finally {
      release?.();
      await pending;
    }
    expect(
      calls.filter((event) => event.kind === "source" && event.source === source).at(-1),
    ).toMatchObject({ state: "read", endedAt: "2026-10-14T00:00:30.000Z" });
    expect(sweeper.cache.budget.deferred).toEqual([]);
  },
);

test("a low budget defers every GitHub read but auth until the reset; an unknown budget runs core reads", async () => {
  const low = harness("owner/partition", 50);
  const gh: string[] = [];
  low.setRoute((cmd, args) => {
    if (cmd === "gh") gh.push(args.join(" "));
    return undefined;
  });
  const calls: SweepProgress[] = [];
  const sweeper = createSweeper({ ...low.options, progress: (event) => calls.push(event) });
  const github = ["github", "runs", "approvals", "lifecycle", "template", "details"];
  const optional = ["radar", "security", "releases"];
  const deferred = (sources: readonly string[]) => {
    expect(sweeper.cache.budget.deferred).toEqual(
      sources.map((area) => ({ area, reason: "insufficient budget" })),
    );
    expect(calls.filter((event) => event.kind === "source" && event.state === "deferred")).toEqual(
      // Run history and the Rollout page wait with the areas they read behind.
      sources
        .flatMap((s) => (s === "releases" ? ["history", "rollout", s] : [s]))
        .map((source) => ({
          kind: "source",
          source,
          state: "deferred",
          endedAt: START,
          reason: "insufficient budget",
          code: "budget",
          resumeAt: "2099-01-01T00:00:00Z",
        })),
    );
    expect(calls.filter((event) => event.kind === "source" && event.state === "failed")).toEqual(
      [],
    );
    calls.length = 0;
  };
  // The first sweep has no budget yet, so fleet reads and reports the 50 points left.
  await sweeper.sweep();
  expect(sweeper.facts.fleet.data).toBeDefined();
  expect(sweeper.facts.github.data).toBeUndefined();
  expect(sweeper.facts.auth.data?.gh.ok).toBe(true);
  expect(sweeper.facts.upstream.data?.partition).toBeDefined();
  deferred([...github, ...optional]);
  for (const force of [false, true]) {
    gh.length = 0;
    await sweeper.sweep({ force });
    // Only the auth area touches GitHub: its status check and the login it reads.
    expect(gh).toEqual(["auth status --hostname github.com", "api user --jq .login"]);
    deferred(["fleet", ...github, ...optional]);
  }
  low.setRoute(undefined);
  low.setOffline();
  calls.length = 0;
  const cold = createSweeper({
    ...low.options,
    progress: (event) => calls.push(event),
    persist: { load: async () => undefined, save: async () => {} },
  });
  await cold.sweep({ force: true });
  expect(cold.cache.budget.deferred).toEqual(
    ["details", "radar", "security", "releases"].map((area) => ({
      area,
      reason: "budget unknown",
    })),
  );
  expect(calls.filter((event) => event.kind === "source" && event.state === "deferred")).toEqual(
    ["details", "radar", "security", "releases"].map((source) => ({
      kind: "source",
      source,
      state: "deferred",
      endedAt: START,
      reason: "budget unknown",
      code: "budget",
    })),
  );
  expect(cold.facts.github.error).toContain("gh");
  expect(cold.facts.auth.data?.gh.ok).toBe(false);
  expect(cold.model.measured).toBe(false);
  expect(cold.facts.sweep?.errors).toBeGreaterThan(0);
});

test("an area put off stays put off until a sweep reads it, though its interval has not passed", async () => {
  const h = harness();
  const reset = "2026-10-14T00:02:00.000Z";
  const events: SweepProgress[] = [];
  const saved: string[][] = [];
  const sweeper = createSweeper({
    ...h.options,
    progress: (event) => events.push(event),
    persist: {
      ...h.options.persist,
      save: async (state) => {
        saved.push(state.cache.budget.deferred.map(({ area }) => area));
        await h.options.persist.save(state);
      },
    },
  });
  const slow = ["radar", "security", "releases"];
  const states = async (force = false) => {
    events.length = 0;
    await sweeper.sweep({ force });
    return slow.map((name) => {
      const ended = events.filter((event) => event.kind === "source" && event.source === name);
      return ended.at(-1);
    });
  };
  const each = (state: string) => slow.map(() => expect.objectContaining({ state }));
  h.setBudget(4000, reset);
  await states();
  const at = () => [sweeper.facts.radar.at, sweeper.facts.security.at, sweeper.cache.releases.at];
  const first = at();

  h.setBudget(50, reset);
  h.advance(60_000);
  expect(await states(true)).toEqual(each("deferred"));
  expect(saved.at(-1)).toEqual(expect.arrayContaining(slow));

  // None is due by its interval, and the budget is still under its floor.
  h.advance(30_000);
  h.queries.length = 0;
  expect(await states()).toEqual(each("deferred"));
  expect(h.queries).toEqual([]);
  expect(saved.at(-1)).toEqual(expect.arrayContaining(slow));
  expect(saved.at(-1)).toHaveLength(new Set(saved.at(-1)).size);
  expect(at()).toEqual(first);

  h.setBudget(4000, "2026-10-14T01:02:00.000Z");
  h.advance(60_000);
  expect(await states()).toEqual(each("read"));
  expect(saved.at(-1)).toEqual([]);
  expect(at()).toEqual(slow.map(() => h.options.ctx.clock.now().toISOString()));

  h.advance(1);
  expect(await states()).toEqual(each("skipped"));
});

test("cadences include the exact boundary, force and missing-fork retry", async () => {
  for (const interval of [GITLAB_EVERY_MS, SECURITY_EVERY_MS, RELEASES_EVERY_MS]) {
    expect(due(START, interval, new Date(Date.parse(START) + interval - 1))).toBe(false);
    expect(due(START, interval, new Date(Date.parse(START) + interval))).toBe(true);
    expect(due(START, interval, new Date(START), true)).toBe(true);
  }
  const h = harness();
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  const upstream = sweeper.facts.upstream.at;
  const radar = sweeper.facts.radar.at;
  h.advance(1);
  await sweeper.sweep();
  expect(sweeper.facts.upstream.at).toBe(upstream);
  expect(sweeper.facts.radar.at).toBe(radar);
  delete sweeper.facts.upstream.data?.partition;
  await sweeper.sweep();
  expect(sweeper.facts.upstream.at).not.toBe(upstream);
  expect(sweeper.facts.radar.at).not.toBe(radar);
  const retried = sweeper.facts.upstream.at;
  h.advance(GITLAB_EVERY_MS - 1);
  await sweeper.sweep();
  expect(sweeper.facts.upstream.at).toBe(retried);
  expect(sweeper.facts.security.at).toBe(h.options.ctx.clock.now().toISOString());
  h.advance(1);
  await sweeper.sweep();
  expect(sweeper.facts.upstream.at).toBe(h.options.ctx.clock.now().toISOString());
  h.advance(RELEASES_EVERY_MS - GITLAB_EVERY_MS - 1);
  await sweeper.sweep();
  expect(sweeper.cache.releases.at).toBe(h.options.ctx.clock.now().toISOString());
});

test("a sweep re-reads an interval source whose last read failed or was cut by failures, and skips one read whole", async () => {
  const h = harness();
  const events: SweepProgress[] = [];
  const sweeper = createSweeper({ ...h.options, progress: (event) => events.push(event) });
  const states = async (force = false) => {
    events.length = 0;
    await sweeper.sweep({ force });
    return Object.fromEntries(
      events.flatMap((event) =>
        event.kind === "source" &&
        ["github", "upstream", "radar", "security", "releases"].includes(event.source) &&
        event.state !== "reading"
          ? [[event.source, event.state]]
          : [],
      ),
    );
  };
  const { github } = await states();
  expect(github).not.toBe("skipped");
  h.setRoute((cmd, args) =>
    cmd === "gh" &&
    args.some(
      (arg) =>
        arg.includes("/releases?") ||
        arg.includes("/dependabot/") ||
        arg.includes("/code-scanning/"),
    )
      ? { stdout: "", stderr: "GitHub timed out", exit: 1 }
      : undefined,
  );
  expect(await states(true)).toMatchObject({ security: "failed", releases: "cut" });
  h.setRoute(undefined);
  h.advance(1);
  const skipped = { upstream: "skipped", radar: "skipped" };
  expect(await states()).toEqual({
    github,
    ...skipped,
    security: "read",
    releases: "read",
  });
  h.advance(1);
  expect(await states()).toEqual({
    github,
    ...skipped,
    security: "skipped",
    releases: "skipped",
  });
});

test("a security list read beside one that failed in every repository is saved, and the area is as it was", async () => {
  const h = harness();
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  const at = h.options.ctx.clock.now().toISOString();
  const before = structuredClone(sweeper.facts.security);
  h.setRoute((cmd, args) =>
    cmd === "gh" && args.some((arg) => arg.includes("/code-scanning/"))
      ? { stdout: "", stderr: "GitHub timed out", exit: 1 }
      : undefined,
  );
  h.advance(1);
  await sweeper.sweep({ force: true });
  const now = h.options.ctx.clock.now().toISOString();
  expect(sweeper.facts.security).toMatchObject({ ...before, error: expect.any(String) });
  const saved = factsSchema.parse(Reflect.get(Object(await h.options.persist.load()), "facts"));
  for (const facts of [sweeper.facts, saved]) {
    const own = facts.securitySources?.["owner/partition"];
    expect(own?.dependabot).toMatchObject({ read: { observedAt: now }, rows: [] });
    expect(own?.dependabot.read.failure).toBeUndefined();
    expect(own?.code).toMatchObject({ read: { retainedFrom: at }, rows: [] });
    expect(own?.code.read.failure).toBeDefined();
  }
});

test.each([
  ["dependabot", "code", "code-scanning"],
  ["code", "dependabot", "dependabot"],
] as const)(
  "a first sweep's %s lists are whole though every %s one failed, and only a deferral cuts them",
  async (whole, lost, path) => {
    const h = harness();
    h.setRoute((cmd, args) =>
      cmd === "gh" && args.some((arg) => arg.includes(`/${path}/`))
        ? { stdout: "", stderr: "GitHub timed out", exit: 1 }
        : undefined,
    );
    const sweeper = createSweeper(h.options);
    await sweeper.sweep();
    expect(sweeper.facts.security.data).toBeUndefined();
    const { sweep, ...facts } = sweeper.facts;
    const lists = (reads: SweepReads) =>
      alertLists("owner/partition", { sweep, ...facts }, h.options.ctx.clock.now(), reads);
    const read = lists(sweeper.reads);
    expect([read[whole].read, read[lost].read]).toEqual(["complete", "unread"]);
    const rows = sweeper.model?.repositories.rows ?? [];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect([row.reads[whole], row.reads[lost]]).toEqual(["complete", "unread"]);
      const chip = inspectRepo(
        sweeper.model as Model,
        `repo:${row.name}`,
        h.options.ctx.clock.now(),
      );
      expect(chip?.chip).toContain(
        `${lost === "code" ? "code scanning" : "vulnerabilities"} not read yet`,
      );
    }
    const [area] = sweeper.reads.security ?? [];
    if (!area) throw new Error("The failed area has a record");
    const putOff = { ...area, failure: "Read deferred: insufficient budget" };
    expect(lists({ security: [area, putOff] })[whole].read).toBe("capped");
  },
);

test("a fork that leaves the fleet in an outage and returns still unread keeps its last alerts and their time", async () => {
  const h = harness();
  const alert = {
    number: 82,
    severity: "high",
    package: "netty",
    ecosystem: "maven",
    manifest: "pom.xml",
    url: "https://github.com/owner/partition/security/dependabot/82",
    createdAt: START,
  };
  const sweep = async (services: string[], outage: boolean) => {
    const forks = services.map((id) => ({ id, repo: `owner/${id}`, upstream: `osdu/${id}` }));
    h.setRoute((cmd, args) => {
      if (cmd !== "gh") return undefined;
      if (args.some((arg) => arg.startsWith("query=") && arg.includes("stack: repository"))) {
        const text = `forks:\n${forks.map(({ id, repo }) => `  - service: ${id}\n    repo: ${repo}\n`).join("")}`;
        const data = { stack: { object: { text } }, template: { object: null } };
        return { stdout: JSON.stringify({ data }), stderr: "", exit: 0 };
      }
      if (outage && args.some((arg) => /\/(dependabot|code-scanning)\//.test(arg)))
        return { stdout: "", stderr: "GitHub timed out", exit: 1 };
      return args.some((arg) => arg.includes("owner/partition/dependabot/"))
        ? { stdout: JSON.stringify(alert), stderr: "", exit: 0 }
        : undefined;
    });
    const ctx = createContext({ ...h.options.ctx, fleet: fleetOf(forks) });
    const sweeper = createSweeper({ ...h.options, ctx });
    await sweeper.sweep({ force: true });
    h.advance(1);
    return sweeper.facts.securitySources;
  };
  const read = h.options.ctx.clock.now().toISOString();
  await sweep(["partition", "legal"], false);
  expect(await sweep(["legal"], true)).not.toHaveProperty("owner/partition");
  expect(
    (await sweep(["partition", "legal"], true))?.["owner/partition"]?.dependabot,
  ).toMatchObject({
    read: { failure: expect.stringContaining("GitHub timed out"), retainedFrom: read },
    rows: [{ number: 82, severity: "high" }],
  });
});

test("two interleaved fleets keep facts, caches and budgets independent", async () => {
  const a = harness("owner/one");
  const b = harness("owner/two", 50);
  const one = createSweeper(a.options);
  const two = createSweeper(b.options);
  await Promise.all([one.sweep(), two.sweep()]);
  const budget = structuredClone(two.cache.budget);
  a.advance(1);
  await one.sweep({ force: true });
  expect(Object.keys(one.facts.runs.data ?? {})).toEqual(["owner/one"]);
  // Fleet two sits below the budget floor, so its runs wait for the reset.
  expect(two.facts.runs.data).toBeUndefined();
  expect(one.cache.radar.pins.forks).toHaveProperty("owner/one:main:pom.xml");
  expect(Object.keys(two.cache.radar.pins.forks)).toEqual([]);
  expect(one.cache.budget.deferred).toEqual([]);
  expect(two.cache.budget).toEqual(budget);
});

test("a fleet without the core library makes no release reads for it; the default fleet does", async () => {
  const library = (log: readonly string[]) =>
    log.filter((line) => line.includes(shortRepo(CORE_LIB_REPO)));
  const standard = harness();
  expect(standard.options.ctx.fleet.releaseRepos).toContain(CORE_LIB_REPO);
  await createSweeper(standard.options).sweep();
  expect(library(standard.log).length).toBeGreaterThan(0);

  const without = harness();
  const fleet = fleetOf(without.options.ctx.fleet.services, STACK_REPO, null);
  const sweeper = createSweeper({
    ...without.options,
    ctx: createContext({ ...without.options.ctx, fleet }),
  });
  await sweeper.sweep();
  expect(sweeper.cache.releases.at).toBe(START);
  expect(sweeper.cache.releases.releases).toHaveProperty("owner/partition");
  expect(library(without.log)).toEqual([]);
});

test("sweeper fleet reads and pruning use its context stack after fleet context rebuilding", async () => {
  const runs = ["one", "two"].map((owner, i) => {
    const h = harness(`owner/fork${i}`);
    const sweeper = createSweeper({
      ...h.options,
      ctx: createContext({ ...h.options.ctx, stackRepo: `${owner}/environment` }),
    });
    return { owner, h, sweeper };
  });
  await Promise.all(runs.map(({ sweeper }) => sweeper.sweep()));
  for (const { owner, h, sweeper } of runs) {
    const stackRepo = `${owner}/environment`;
    const declaration = h.queries.find((q) => q.includes("stack: repository"));
    expect(declaration).toContain(`stack: repository(owner: "${owner}", name: "environment")`);
    const job = { id: 9, name: "Deploy", status: "completed", url: "u", steps: [] };
    sweeper.facts.lifecycle.data = {
      refresh: [
        {
          id: 7,
          name: "Refresh",
          path: "env-refresh.yml",
          event: "workflow_dispatch",
          status: "completed",
          createdAt: START,
          updatedAt: START,
          sha: "abc",
          title: "Refresh",
          url: "u",
          attempt: 1,
          kind: "refresh",
          jobs: [job],
        },
      ],
      upgrade: [],
      smoke: [],
      sweeper: [],
    };
    sweeper.cache.details[`${stackRepo}#9`] = {
      data: job,
      reads: [
        {
          source: "github",
          object: `repos/${stackRepo}/actions/jobs/9`,
          observedAt: START,
          completeness: { kind: "complete" },
        },
      ],
    };
    sweeper.prune();
    expect(sweeper.cache.details[`${stackRepo}#9`]?.data).toEqual(job);
    expect(sweeper.model.work.stack.repo).toBe(stackRepo);
  }
});

test("a total outage keeps last-good radar and per-fork/approval evidence through repeated sweeps", async () => {
  const h = harness();
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  const radar = structuredClone(sweeper.facts.radar);
  const reads = structuredClone(sweeper.reads);
  h.setOffline();
  for (let i = 0; i < 2; i++) {
    h.advance(60_000);
    await sweeper.sweep({ force: true });
    expect(sweeper.facts.radar.data).toEqual(radar.data);
    expect(sweeper.facts.radar.at).toBe(radar.at);
    expect(sweeper.facts.radar.error).toContain("glab");
    for (const area of ["runs", "approvals"] as const) {
      expect(sweeper.reads[area]?.[0]?.retainedFrom).toBe(reads[area]?.[0]?.observedAt);
    }
  }
});

test("commits the dedicated fork history separately from the four Line feeds", async () => {
  const h = harness();
  const repo = "owner/partition";
  let reads = 0;
  let unavailable = false;
  h.setRoute((_cmd, args) => {
    if (!args[1]?.startsWith(`repos/${repo}/actions/runs?per_page=60&created=`)) return;
    reads++;
    return unavailable
      ? { stdout: "", stderr: "HTTP 403 Forbidden", exit: 1 }
      : { stdout: JSON.stringify({ total: 0, runs: [] }), stderr: "", exit: 0 };
  });
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  expect(reads).toBe(1);
  expect(sweeper.facts.serviceRuns?.[repo]?.history?.runs).toEqual([]);
  const prior = sweeper.facts.runs.data?.[repo];
  expect(prior?.cascade[0]?.id).toBe(5);

  unavailable = true;
  await sweeper.sweep();
  expect(reads).toBe(2);
  expect(sweeper.facts.serviceRuns?.[repo]?.read.failure).toContain("Forbidden");
  expect(sweeper.facts.runs.data?.[repo]).toEqual(prior);
  expect(sweeper.reads.runs?.every(({ failure }) => failure === undefined)).toBe(true);
  expect(await h.options.persist.load()).toMatchObject({
    facts: { serviceRuns: sweeper.facts.serviceRuns },
  });
});

test("cut run-job listings are retried until the Java Build is observed", async () => {
  const h = harness();
  let complete = false;
  let calls = 0;
  const job = (id: number, name: string) => ({
    id,
    name,
    status: "completed",
    conclusion: "success",
    started_at: START,
    completed_at: START,
    html_url: "u",
    steps: [],
    run_attempt: 1,
  });
  h.setRoute((_cmd, args) => {
    const path = args[1] ?? "";
    if (!path.includes("/attempts/1/jobs?")) return;
    calls++;
    return {
      stdout: JSON.stringify({
        total: 2,
        jobs: complete ? [job(1, "Prepare"), job(2, "Java Build")] : [job(1, "Prepare")],
      }),
      stderr: "",
      exit: 0,
    };
  });
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  expect(
    sweeper.cache.lifecycle.runJobs["5#1"]?.reads.some((r) => r.completeness.kind === "cut"),
  ).toBe(true);
  const before = calls;
  complete = true;
  await sweeper.sweep();
  expect(calls).toBeGreaterThan(before);
  expect(
    sweeper.facts.runs.data?.["owner/partition"]?.cascadeRunJobs?.[5]?.map((j) => j.name),
  ).toContain("Java Build");
  const settled = calls;
  await sweeper.sweep();
  expect(calls).toBe(settled);
});

test("a run whose only cut is an over-limit job log settles and is not re-listed", async () => {
  const h = harness();
  const logSize = JOB_LOG_LIMIT + 6_000;
  let listings = 0;
  h.setRoute((_cmd, args) => {
    const path = args[1] ?? "";
    if (path.includes("/attempts/1/jobs?")) {
      listings++;
      return {
        stdout: JSON.stringify({
          total: 1,
          jobs: [
            {
              id: 9,
              name: "Java Build",
              status: "completed",
              conclusion: "failure",
              started_at: START,
              completed_at: START,
              html_url: "u",
              steps: [],
              run_attempt: 1,
            },
          ],
        }),
        stderr: "",
        exit: 0,
      };
    }
    const all = args.join(" ");
    if (all.includes("/check-runs/9/annotations")) return { stdout: "", stderr: "", exit: 0 };
    if (all.includes("/jobs/9/logs")) return { stdout: "x".repeat(logSize), stderr: "", exit: 0 };
  });
  const progress: SweepProgress[] = [];
  const sweeper = createSweeper({ ...h.options, progress: (event) => progress.push(event) });
  await sweeper.sweep();
  expect(
    sweeper.cache.lifecycle.runJobs["5#1"]?.reads.some(
      (r) => r.completeness.kind === "cut" && r.completeness.reason === "Job log character limit",
    ),
  ).toBe(true);
  expect(
    progress.find(
      (event) => event.kind === "source" && event.source === "runs" && event.state === "cut",
    ),
  ).toMatchObject({
    incomplete: { count: 1, total: sweeper.reads.runs?.length },
    completeness: {
      kind: "cut",
      reason: "Job log character limit",
      read: JOB_LOG_LIMIT,
      total: logSize,
    },
  });
  const settled = listings;
  await sweeper.sweep();
  await sweeper.sweep();
  expect(listings).toBe(settled);
});

test("a permanently failing upstream retries only that fork without rerunning radar before cadence", async () => {
  const h = harness();
  const branches: string[] = [];
  let radarLists = 0;
  h.setRoute((cmd, args) => {
    const query = args.find((a) => a.startsWith("query=")) ?? "";
    if (cmd === "gh" && query.includes("stack: repository"))
      return {
        stdout: JSON.stringify({
          data: {
            stack: {
              object: {
                text: "forks:\n  - service: partition\n    repo: owner/partition\n  - service: storage\n    repo: owner/storage\n",
              },
            },
            template: { object: null },
            spicodeBudget: { cost: 2, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" },
          },
        }),
        stderr: "",
        exit: 0,
      };
    const path = args.at(-1) ?? "";
    if (cmd === "glab" && path.includes("merge_requests?state=opened")) radarLists++;
    if (cmd === "glab" && path.includes("/repository/branches/")) {
      branches.push(path);
      if (path.includes(encodeURIComponent("osdu/platform/system/storage")))
        return { stdout: "", stderr: "storage unavailable", exit: 1 };
    }
  });
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  const failed = sweeper.reads.upstream?.find((r) => r.failure)?.source;
  expect(failed).toBeDefined();
  const goodReads = structuredClone(sweeper.reads.upstream?.filter((r) => !r.failure));
  const radar = structuredClone(sweeper.facts.radar);
  const initialLists = radarLists;
  expect(initialLists).toBeGreaterThan(0);
  branches.length = 0;
  const resumed = createSweeper(h.options);
  for (let i = 0; i < 2; i++) {
    h.advance(1);
    await resumed.sweep();
    expect(resumed.facts.radar).toEqual(radar);
    expect(resumed.reads.upstream?.filter((r) => !r.failure)).toEqual(goodReads);
  }
  expect(branches).toHaveLength(2);
  expect(branches.every((path) => path.includes(encodeURIComponent(failed ?? "")))).toBe(true);
  expect(radarLists).toBe(initialLists);
  branches.length = 0;
  h.advance(GITLAB_EVERY_MS - 2);
  await resumed.sweep();
  expect(branches).toHaveLength(2);
  expect(radarLists).toBeGreaterThan(initialLists);
});

test("a changed evaluated SHA refreshes lag before the GitLab cadence", async () => {
  const h = harness();
  const sha = "a".repeat(40);
  let evaluated: string | undefined = `${sha}:1`;
  let branches = 0;
  h.setRoute((cmd, args) => {
    const path = args.at(-1) ?? "";
    if (cmd === "gh" && path.endsWith("SYNC_LAST_EVALUATED_SHA"))
      return evaluated
        ? {
            stdout: JSON.stringify({ name: "SYNC_LAST_EVALUATED_SHA", value: evaluated }),
            stderr: "",
            exit: 0,
          }
        : { stdout: "", stderr: "gh: Not Found (HTTP 404)", exit: 1 };
    if (cmd === "glab" && path.includes("/repository/branches/")) branches++;
  });
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  expect(sweeper.facts.upstream.data?.partition?.evaluated).toBe(sha);
  const first = branches;
  await sweeper.sweep();
  expect(branches).toBe(first);
  evaluated = undefined;
  await sweeper.sweep();
  expect(sweeper.facts.fleet.data?.evaluated).toEqual({});
  expect(branches).toBe(first + 1);
  expect(sweeper.facts.upstream.data?.partition?.evaluated).toBeUndefined();
});

test("forks dropped from the declaration leave the upstream data and reads", async () => {
  const h = harness();
  let forks =
    "  - service: partition\n    repo: owner/partition\n  - service: storage\n    repo: owner/storage\n";
  h.setRoute((cmd, args) => {
    const query = args.find((a) => a.startsWith("query=")) ?? "";
    if (cmd === "gh" && query.includes("stack: repository"))
      return {
        stdout: JSON.stringify({
          data: {
            stack: { object: { text: `forks:\n${forks}` } },
            template: { object: null },
            spicodeBudget: { cost: 2, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" },
          },
        }),
        stderr: "",
        exit: 0,
      };
  });
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  const storage = sweeper.facts.radar.data?.services.storage?.project;
  expect(storage).toBeDefined();
  expect(sweeper.facts.upstream.data?.storage).toBeDefined();
  expect(sweeper.reads.upstream?.some((r) => r.source === storage)).toBe(true);
  forks = "  - service: partition\n    repo: owner/partition\n";
  h.advance(1);
  await sweeper.sweep({ force: true });
  expect(Object.keys(sweeper.facts.upstream.data ?? {})).toEqual(["partition"]);
  expect(sweeper.reads.upstream?.some((r) => r.source === storage)).toBe(false);
});

test("partial upstream failures retain queued commits and retry the failed fork before cadence", async () => {
  const h = harness();
  let failedProject: string | undefined;
  let fail = true;
  let retries = 0;
  h.setRoute((cmd, args) => {
    const query = args.find((a) => a.startsWith("query=")) ?? "";
    if (cmd === "gh" && query.includes("stack: repository"))
      return {
        stdout: JSON.stringify({
          data: {
            stack: {
              object: {
                text: "forks:\n  - service: partition\n    repo: owner/partition\n  - service: storage\n    repo: owner/storage\n",
              },
            },
            template: { object: null },
            spicodeBudget: { cost: 2, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" },
          },
        }),
        stderr: "",
        exit: 0,
      };
    const path = args.at(-1) ?? "";
    if (
      failedProject &&
      path.includes(encodeURIComponent(failedProject)) &&
      path.includes("/repository/branches/")
    ) {
      retries++;
      if (fail) return { stdout: "", stderr: "storage unavailable", exit: 1 };
    }
  });
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  const old = sweeper.facts.upstream.data?.storage;
  if (!old) throw new Error("storage was not read");
  old.commits = [{ sha: "queued", title: "Queued", at: START, url: "u" }];
  const good = structuredClone(old);
  failedProject = sweeper.facts.radar.data?.services.storage?.project;
  expect(failedProject).toBeDefined();
  for (let i = 0; i < 2; i++) {
    h.advance(1);
    await sweeper.sweep({ force: i === 0 });
    expect(sweeper.facts.upstream.data?.storage).toEqual(good);
    expect(sweeper.reads.upstream?.find((r) => r.source === failedProject)).toMatchObject({
      failure: expect.stringContaining("storage unavailable"),
      retainedFrom: START,
    });
    expect(sweeper.facts.radar.data?.services.storage?.queued[0]?.sha).toBe("queued");
    const fresh = sweeper.reads.upstream?.find((r) => r.source !== failedProject);
    expect(fresh?.failure).toBeUndefined();
    expect(fresh?.retainedFrom).toBeUndefined();
  }
  expect(retries).toBe(2);
  fail = false;
  h.advance(1);
  await sweeper.sweep();
  expect(retries).toBe(3);
  expect(sweeper.reads.upstream?.find((r) => r.source === failedProject)?.failure).toBeUndefined();
  expect(sweeper.facts.upstream.data?.storage?.commits).toEqual([]);
  expect(sweeper.facts.radar.data?.services.storage?.queued).toEqual([]);
  expect(sweeper.facts.radar.at).toBe(h.options.ctx.clock.now().toISOString());
});

test("a failed sync range keeps the fork's freshly read head and queue", async () => {
  const h = harness();
  const project = "osdu/platform/system/partition";
  const fromSha = "aaaaaaaa";
  const toSha = "bbbbbbbb";
  const firstHead = "1111111100";
  const nextHead = "2222222200";
  const rangeObject = `projects/${encodeURIComponent(project)}/repository/compare?from=${fromSha}&to=${toSha}`;
  let head = firstHead;
  const ok = (data: object): ExecOutput => ({ stdout: JSON.stringify(data), stderr: "", exit: 0 });
  h.setRoute((cmd, args) => {
    if (cmd === "gh" && args.some((arg) => arg.startsWith("query=") && arg.includes("r_fork0:"))) {
      const nodes =
        head === firstHead
          ? []
          : [fromSha, toSha].map((sha, i) => ({
              number: i + 1,
              title: `Sync with upstream ${sha}`,
              url: `https://github.com/owner/partition/pull/${i + 1}`,
              createdAt: `2026-10-1${i}T00:00:00.000Z`,
              mergedAt: `2026-10-1${i}T00:00:00.000Z`,
              headRefName: `sync/upstream-${sha}`,
              baseRefName: "main",
            }));
      return ok({
        data: {
          r_fork0: {
            nameWithOwner: "owner/partition",
            url: "https://github.com/owner/partition",
            pastPrs: { nodes },
            upstreamLog: {
              target: {
                history: { nodes: [{ message: `Upstream-Sha: ${toSha}`, committedDate: START }] },
              },
            },
          },
          spicodeBudget: { cost: 2, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" },
        },
      });
    }
    if (cmd !== "glab") return;
    const path = args.at(-1) ?? "";
    if (path.endsWith("/repository/branches/master"))
      return ok({ commit: { id: head, committed_date: START } });
    if (path === rangeObject) return { stdout: "", stderr: "range unavailable", exit: 1 };
    if (path.endsWith(`/repository/compare?from=${toSha}&to=${head}`)) {
      const commit = (id: string) => ({
        id,
        title: id,
        created_at: START,
        web_url: `https://gitlab/commit/${id}`,
        parent_ids: [toSha],
      });
      return ok({
        commits: head === firstHead ? [commit(firstHead)] : [commit(firstHead), commit(nextHead)],
      });
    }
  });
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  expect(sweeper.facts.upstream.data?.partition).toMatchObject({
    head: { sha: firstHead },
    commits: [{ sha: firstHead }],
    lag: 1,
  });

  head = nextHead;
  h.advance(1);
  await sweeper.sweep({ force: true });
  const fresh = sweeper.facts.upstream.data?.partition;
  expect(fresh).toMatchObject({
    head: { sha: nextHead },
    commits: [{ sha: firstHead }, { sha: nextHead }],
    lag: 2,
  });
  expect(fresh?.syncRange).toBeUndefined();
  const reads = sweeper.reads.upstream ?? [];
  expect(reads.filter((read) => read.source === project)).toEqual(
    [
      "project default branch",
      "repository/branches/master",
      `repository/compare?from=${toSha}&to=${nextHead}`,
    ].map((object) => ({
      source: project,
      object,
      observedAt: h.options.ctx.clock.now().toISOString(),
      completeness: { kind: "complete" },
    })),
  );
  expect(reads.find((read) => read.source === "sync-range")).toMatchObject({
    object: rangeObject,
    failure: expect.stringContaining("range unavailable"),
  });
});

/** A fork with three merged syncs: the newest's range and one older range can be asked for. */
function syncHarness() {
  const h = harness();
  const project = "projects/osdu%2Fplatform%2Fsystem%2Fpartition";
  const state = { remaining: 4000, compare: true, branch: true, replies: [] as string[] };
  const calls: string[] = [];
  const shas = ["aaaaaaaa", "bbbbbbbb", "cccccccc"];
  const rangeOf = (from: string, to: string) =>
    `${project}/repository/compare?from=${from}&to=${to}`;
  const ok = (data: object): ExecOutput => ({ stdout: JSON.stringify(data), stderr: "", exit: 0 });
  h.setRoute((cmd, args) => {
    if (cmd === "gh" && args.some((arg) => arg.startsWith("query=") && arg.includes("r_fork0:"))) {
      const days = ["2026-09-20", "2026-10-05", "2026-10-12"];
      const nodes = shas.map((sha, i) => ({
        number: i + 1,
        title: `Sync with upstream ${sha}`,
        url: `https://github.com/owner/partition/pull/${i + 1}`,
        createdAt: `${days[i]}T00:00:00.000Z`,
        mergedAt: `${days[i]}T00:00:00.000Z`,
        headRefName: `sync/upstream-${sha}`,
        baseRefName: "fork_upstream",
      }));
      return ok({
        data: {
          r_fork0: {
            nameWithOwner: "owner/partition",
            url: "https://github.com/owner/partition",
            pastPrs: { nodes },
            upstreamLog: {
              target: {
                history: { nodes: [{ message: "Upstream-Sha: cccccccc", committedDate: START }] },
              },
            },
          },
          spicodeBudget: { cost: 2, remaining: state.remaining, resetAt: "2099-01-01T00:00:00Z" },
        },
      });
    }
    const reply = args.some((arg) => arg.includes("{ createdAt }")) && state.replies.shift();
    if (reply === "") return { stdout: "", stderr: "", exit: 0 };
    if (reply) return { stdout: reply, stderr: "gh: HTTP 429\n", exit: 1 };
    if (cmd !== "glab") return;
    const path = args.at(-1) ?? "";
    if (path.startsWith("projects/")) calls.push(path);
    const fail = { stdout: "", stderr: "GitLab unavailable", exit: 1 };
    if (path.endsWith("/repository/branches/master"))
      return state.branch ? ok({ commit: { id: "cccccccc", committed_date: START } }) : fail;
    const to = /from=\w+&to=(\w+)$/.exec(path)?.[1];
    if (!to) return;
    if (!state.compare && to === "bbbbbbbb") return fail;
    const commit = { id: `${to}00`, title: to, created_at: START, web_url: `https://gitlab/${to}` };
    return ok({ commits: [{ ...commit, parent_ids: ["p"] }] });
  });
  const compares = () => calls.splice(0).filter((path) => path.includes("/compare?"));
  return {
    h,
    state,
    compares,
    older: rangeOf("aaaaaaaa", "bbbbbbbb"),
    newest: rangeOf("bbbbbbbb", "cccccccc"),
  };
}
const OLDER_RANGE = { pr: 2, fromSha: "aaaaaaaa", toSha: "bbbbbbbb" };
const OLDER_READ = { ...OLDER_RANGE, commits: [{ sha: "bbbbbbbb00" }] };

test("an older sync's range is asked for once, last, and outside the shared compares", async () => {
  const { h, compares, older, newest } = syncHarness();
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  expect(compares()).toEqual([newest, older]);
  expect(sweeper.facts.syncRanges).toMatchObject({ partition: [OLDER_READ] });
  expect(Object.keys(sweeper.cache.upstream)).toEqual([
    expect.stringContaining("bbbbbbbb...cccccccc"),
  ]);
  const radar = sweeper.facts.radar.at;
  for (const force of [false, true]) {
    h.advance(force ? GITLAB_EVERY_MS : 1);
    await sweeper.sweep({ force });
    expect(compares()).toEqual([]);
    expect(sweeper.facts.syncRanges).toMatchObject({ partition: [OLDER_READ] });
    if (!force) expect(sweeper.facts.radar.at).toBe(radar);
  }
  const restored = createSweeper(h.options);
  h.advance(GITLAB_EVERY_MS);
  await restored.sweep();
  expect(compares()).toEqual([]);
});

test("a full compare cache keeps every newest range and takes no older one", async () => {
  const { h, compares, older, newest } = syncHarness();
  const sweeper = createSweeper(h.options);
  const stamp = (i: number) => `2026-01-01T00:${String(i).padStart(2, "0")}:00.000Z`;
  sweeper.cache.upstream = Object.fromEntries(
    Array.from({ length: 39 }, (_, i) => [`live-${i}`, { commits: [], usedAt: stamp(i) }]),
  );
  const held = Object.keys(sweeper.cache.upstream);
  await sweeper.sweep();
  expect(compares()).toEqual([newest, older]);
  expect(Object.keys(sweeper.cache.upstream).sort()).toEqual(
    [...held, "osdu%2Fplatform%2Fsystem%2Fpartition:bbbbbbbb...cccccccc"].sort(),
  );
});

test("a saved sweep without older ranges loads, and the next one asks", async () => {
  const { h, compares, older } = syncHarness();
  await createSweeper(h.options).sweep();
  compares();
  const saved = (await h.options.persist.load()) as SweepState<ReturnType<typeof emptyCache>>;
  delete saved.facts.syncRanges;
  const options = { ...h.options, persist: { ...h.options.persist, load: async () => saved } };
  const sweeper = createSweeper(options);
  h.advance(1);
  await sweeper.sweep();
  expect(sweeper.reads.persist).toBeUndefined();
  expect(compares()).toEqual([older]);
  expect(sweeper.facts.syncRanges).toMatchObject({ partition: [OLDER_READ] });
});

test("a sweep that defers any read asks for no older range and keeps the newest's", async () => {
  const { h, state, compares, older, newest } = syncHarness();
  state.remaining = 100;
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  expect(sweeper.cache.budget.deferred.length).toBeGreaterThan(0);
  expect(compares()).toEqual([newest]);
  expect(sweeper.facts.upstream.data?.partition?.syncRange).toMatchObject({ pr: 3 });
  expect(sweeper.facts.syncRanges).toEqual({});
  state.remaining = 4000;
  h.advance(1);
  const next = createSweeper({ ...h.options, budget: new GraphqlBudget(h.options.ctx.clock) });
  await next.sweep();
  expect(next.cache.budget.deferred).toEqual([]);
  expect(compares()).toEqual([older]);
});

const retryAfter = (seconds: number) =>
  JSON.stringify({ message: `Retry after ${seconds} seconds.` });
test.each([
  ["it cannot wait out", [retryAfter(600)]],
  ["it waits out", [retryAfter(30)]],
  ["that answers its last try", ["", retryAfter(600)]],
])("a throttle in the Releases read %s defers older ranges", async (_what, replies) => {
  const { h, state, compares, older, newest } = syncHarness();
  state.compare = false;
  const budget = new GraphqlBudget(h.options.ctx.clock, async (ms) => h.advance(ms));
  const sweeper = createSweeper({ ...h.options, budget });
  await sweeper.sweep();
  expect(compares()).toEqual([newest, older]);
  state.compare = true;
  state.replies = [...replies];
  h.advance(GITLAB_EVERY_MS);
  await sweeper.sweep({ force: true });
  expect(state.replies).toEqual([]);
  expect(sweeper.cache.budget.deferred).toEqual([]);
  expect(compares()).toEqual([]);
  h.advance(600_000);
  await sweeper.sweep({ force: true });
  expect(compares()).toEqual([older]);
});

test("a failed older range waits for the GitLab cadence, and none is asked of an unread branch", async () => {
  const { h, state, compares, older, newest } = syncHarness();
  state.compare = false;
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  expect(compares()).toEqual([newest, older]);
  const failed = [{ ...OLDER_RANGE, read: { failure: expect.stringContaining("unavailable") } }];
  expect(sweeper.facts.syncRanges).toMatchObject({ partition: failed });
  expect(sweeper.reads.upstream?.some(({ object }) => object === older)).toBe(false);
  h.advance(1);
  await sweeper.sweep();
  expect(compares()).toEqual([]);
  expect(sweeper.facts.syncRanges).toMatchObject({ partition: failed });
  state.branch = false;
  h.advance(GITLAB_EVERY_MS);
  await sweeper.sweep();
  expect(compares()).toEqual([]);
  state.branch = state.compare = true;
  h.advance(1);
  await sweeper.sweep();
  expect(compares()).toEqual([older]);
  expect(sweeper.facts.syncRanges).toMatchObject({ partition: [OLDER_READ] });
});

test("a fork GitHub answers 502 twice keeps its last-good repo while the other fork reads", async () => {
  const h = harness();
  const rate = { cost: 2, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" };
  const ok = (data: object): ExecOutput => ({
    stdout: JSON.stringify({ data: { ...data, spicodeBudget: rate } }),
    stderr: "",
    exit: 0,
  });
  let failStorage = false;
  const storageSends: string[] = [];
  h.setRoute((cmd, args) => {
    const query = args.find((a) => a.startsWith("query=")) ?? "";
    if (cmd !== "gh") return undefined;
    if (query.includes("stack: repository"))
      return ok({
        stack: {
          object: {
            text: "forks:\n  - service: partition\n    repo: owner/partition\n  - service: storage\n    repo: owner/storage\n",
          },
        },
        template: { object: null },
      });
    if (!query.includes("r_fork1:")) return undefined;
    storageSends.push(query);
    if (failStorage)
      return {
        stdout: "<html><head><title>502 Bad Gateway</title></head></html>",
        stderr: "gh: HTTP 502\n",
        exit: 1,
      };
    return ok({
      r_fork1: { nameWithOwner: "owner/storage", url: "https://github.com/owner/storage" },
    });
  });
  const sleeps: number[] = [];
  const budget = new GraphqlBudget(h.options.ctx.clock, async (ms) => {
    sleeps.push(ms);
  });
  const sweeper = createSweeper({ ...h.options, budget });
  await sweeper.sweep();
  const storage = structuredClone(sweeper.facts.github.data?.repos["owner/storage"]);
  expect(storage?.repo).toBe("owner/storage");
  failStorage = true;
  storageSends.length = 0;
  h.advance(1);
  await sweeper.sweep({ force: true });
  expect(storageSends).toHaveLength(2);
  expect(storageSends.every((q) => !q.includes("r_fork0:"))).toBe(true);
  expect(sleeps).toEqual([GATEWAY_RETRY_WAIT_MS]);
  expect(sweeper.facts.github.error).toBeUndefined();
  expect(sweeper.facts.github.data?.repos["owner/storage"]).toEqual(storage);
  expect(sweeper.reads.github?.find((r) => r.object === "owner/storage")).toMatchObject({
    failure: expect.stringContaining("GitHub answered HTTP 502 twice"),
    retainedFrom: START,
  });
  const partition = sweeper.reads.github?.find((r) => r.object === "owner/partition");
  expect(partition?.failure).toBeUndefined();
  expect(partition?.retainedFrom).toBeUndefined();
  expect(partition?.observedAt).toBe(h.options.ctx.clock.now().toISOString());
});

test("shared budget accounts attribute interleaved sweeps only their own GraphQL charges", async () => {
  const a = harness("owner/one");
  const b = harness("owner/two");
  const budget = new GraphqlBudget(a.options.ctx.clock);
  const one = createSweeper({ ...a.options, budget });
  const two = createSweeper({ ...b.options, budget });
  await Promise.all([one.sweep(), two.sweep()]);
  expect(one.cache.budget.cost).toBe(a.costs.reduce((sum, cost) => sum + cost, 0));
  expect(two.cache.budget.cost).toBe(b.costs.reduce((sum, cost) => sum + cost, 0));
  expect(one.cache.budget.calls).toBe(a.costs.length);
  expect(two.cache.budget.calls).toBe(b.costs.length);
  expect(budget.snapshot().spent).toBe(one.cache.budget.cost + two.cache.budget.cost);
  const costs = a.costs.length;
  await one.sweep({ force: true });
  expect(one.cache.budget.cost).toBe(a.costs.slice(costs).reduce((sum, cost) => sum + cost, 0));
});

test("failed detail rereads retain only their previous job and observation", async () => {
  const h = harness();
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  const repo = "owner/partition";
  const entry = sweeper.facts.github.data?.repos[repo];
  if (!entry) throw new Error("missing repository");
  entry.prs = [
    {
      repo,
      number: 1,
      title: "Failing PR",
      url: "u",
      createdAt: START,
      updatedAt: START,
      draft: false,
      head: "feature",
      base: "main",
      headSha: "sha",
      labels: [],
      checks: [901, 902].map((id) => ({
        id,
        name: `Check ${id}`,
        workflow: "CI",
        status: "COMPLETED",
        conclusion: "FAILURE",
      })),
    },
  ];
  const job = { id: 901, name: "Check 901", status: "in_progress", url: "u", steps: [] };
  sweeper.facts.details.data = { [`${repo}#901`]: job };
  Object.assign(sweeper.reads, {
    details: [
      {
        source: "github",
        object: `repos/${repo}/actions/jobs/901`,
        observedAt: START,
        completeness: { kind: "complete" },
      },
    ],
  });
  h.setRoute((_cmd, args) => {
    if (args.some((a) => a.startsWith("query=") && /r_(template|fork0):/.test(a)))
      return { stdout: "", stderr: "github unavailable", exit: 1 };
    if (args[1]?.endsWith("/actions/jobs/901"))
      return { stdout: "", stderr: "job unavailable", exit: 1 };
    if (args[1]?.endsWith("/actions/jobs/902"))
      return {
        stdout: JSON.stringify({
          id: 902,
          name: "Check 902",
          status: "completed",
          conclusion: "success",
          started_at: START,
          completed_at: START,
          html_url: "u",
          steps: [],
        }),
        stderr: "",
        exit: 0,
      };
  });
  h.advance(1);
  await sweeper.sweep();
  expect(sweeper.facts.details.data?.[`${repo}#901`]).toEqual(job);
  expect(sweeper.facts.details.data?.[`${repo}#902`]?.id).toBe(902);
  expect(sweeper.reads.details?.find((r) => r.object.endsWith("/901"))).toMatchObject({
    retainedFrom: START,
    failure: expect.stringContaining("job unavailable"),
  });
});

test("a template PR's running Validation job is read for the attempt it is on, and the rollout sees the re-run", async () => {
  const h = harness();
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  const repo = "owner/partition";
  const entry = sweeper.facts.github.data?.repos[repo];
  if (!entry) throw new Error("missing repository");
  const pr = (number: number, head: string, workflow: string, ids: [number, number]) => ({
    repo,
    number,
    title: "chore: sync template",
    url: "u",
    createdAt: START,
    updatedAt: START,
    draft: false,
    head,
    base: "main",
    headSha: "sha",
    labels: [],
    checks: [
      {
        id: ids[0],
        name: "Java Build",
        workflow,
        runId: number * 10,
        status: "COMPLETED",
        conclusion: "SUCCESS",
      },
      { id: ids[1], name: "Deploy and Test", workflow, runId: number * 10, status: "IN_PROGRESS" },
    ],
  });
  entry.prs = [
    pr(1, "template-sync/live", "Validation", [901, 903]),
    pr(2, "feature", "Validation", [902, 904]),
  ];
  const asked: string[] = [];
  h.setRoute((_cmd, args) => {
    if (args.some((a) => a.startsWith("query=") && /r_(template|fork0):/.test(a)))
      return { stdout: "", stderr: "github unavailable", exit: 1 };
    const path = args[1] ?? "";
    if (/\/actions\/jobs\/\d+$/.test(path)) asked.push(path);
    if (path.endsWith("/actions/jobs/903"))
      return {
        stdout: JSON.stringify({
          id: 903,
          name: "Deploy and Test",
          status: "in_progress",
          conclusion: null,
          started_at: START,
          completed_at: null,
          html_url: "u",
          run_attempt: 2,
          steps: [],
        }),
        stderr: "",
        exit: 0,
      };
  });
  h.advance(1);
  await sweeper.sweep();
  expect(asked).toEqual([`repos/${repo}/actions/jobs/903`]);
  expect(sweeper.facts.details.data?.[`${repo}#903`]).toMatchObject({
    status: "in_progress",
    attempt: 2,
  });
  const open = sweeper.facts.github.data?.repos[repo]?.prs[0];
  if (!open) throw new Error("missing PR");
  expect(
    prEvidence({
      pr: open,
      details: sweeper.facts.details.data ?? {},
      read: detailsRead(sweeper.reads.details),
      deployable: true,
    }),
  ).toEqual({ kind: "rerunning", runId: 10 });
});

test("an auth exception cannot accumulate deferred entries across sweeps", async () => {
  const h = harness("owner/partition", 50);
  let throwAuth = false;
  const sweeper = createSweeper({
    ...h.options,
    exec: {
      runJSON: h.options.exec.runJSON.bind(h.options.exec),
      runText: async (...args) => {
        if (throwAuth && args[1][0] === "auth") throw new Error("auth transport failed");
        return h.options.exec.runText(...args);
      },
    },
  });
  // The first sweep learns the budget during fleet; the second defers from the start.
  await sweeper.sweep();
  await sweeper.sweep();
  const deferred = structuredClone(sweeper.cache.budget.deferred);
  throwAuth = true;
  await sweeper.sweep();
  expect(sweeper.facts.auth.error).toContain("auth transport failed");
  expect(sweeper.cache.budget.deferred).toEqual(deferred);
});

test("cache loading rejects malformed pin times and pruning bounds every collector cache", () => {
  const facts = emptyFacts();
  const cache = emptyCache();
  const read = {
    source: "github",
    object: "old",
    observedAt: START,
    completeness: { kind: "complete" as const },
  };
  cache.lifecycle.runJobs.old = { data: [], reads: [read] };
  cache.lifecycle.files.old = { data: "v1", reads: [read] };
  cache.approvals.old = { files: [], changedFiles: 0, additions: 0, deletions: 0 };
  const job = { id: 1, name: "job", status: "completed", url: "u", steps: [] };
  cache.details["repo#1"] = { data: job, reads: [read] };
  cache.details["repo#2"] = { data: { ...job, id: 2 }, reads: [read] };
  facts.details.data = { "repo#1": job };
  for (let i = 0; i < 210; i++) cache.radar.commitDiffs[String(i)] = { paths: [] };
  cache.radar.pins.latestAt = "bad";
  expect(cacheSchema.safeParse(cache).success).toBe(false);
  delete cache.radar.pins.latestAt;
  pruneCache(facts, cache, createContext());
  expect(cache.lifecycle.runJobs).toEqual({});
  expect(cache.lifecycle.files).toEqual({});
  expect(cache.approvals).toEqual({});
  expect(Object.keys(cache.details)).toEqual(["repo#1"]);
  expect(Object.keys(cache.radar.commitDiffs)).toHaveLength(200);
});

test("a GitHub throttle longer than the sweep may wait defers the remaining GraphQL areas with its reason", async () => {
  const h = harness();
  const throttled: string[] = [];
  h.setRoute((cmd, args) => {
    if (cmd !== "gh" || !args.some((a) => a.startsWith("query="))) return undefined;
    throttled.push(args.at(-1) ?? "");
    return {
      stdout: JSON.stringify({
        message: "You have exceeded a secondary rate limit. Retry after 600 seconds.",
      }),
      stderr: "gh: HTTP 403\n",
      exit: 1,
    };
  });
  const calls: SweepProgress[] = [];
  const sweeper = createSweeper({ ...h.options, progress: (event) => calls.push(event) });
  await sweeper.sweep();
  const reason = expect.stringMatching(
    /^GitHub throttled GraphQL until 2026-10-14T00:10:00\.000Z \(.*secondary rate limit/,
  );
  expect(sweeper.facts.fleet.error).toContain("throttled");
  expect(sweeper.cache.budget.deferred).toEqual([
    { area: "fleet", reason },
    { area: "github", reason },
    { area: "details", reason },
    { area: "radar", reason },
    { area: "security", reason: "budget unknown" },
    { area: "releases", reason },
  ]);
  expect(calls.filter((event) => event.kind === "source" && event.state === "throttled")).toEqual(
    ["fleet", "github", "details", "radar", "rollout", "releases"].map((source) => ({
      kind: "source",
      source,
      state: "throttled",
      endedAt: START,
      reason: source === "fleet" ? sweeper.facts.fleet.error : reason,
      code: "throttled",
      ...(source === "fleet" ? { completeness: { kind: "complete" } } : {}),
      resumeAt: "2026-10-14T00:10:00.000Z",
    })),
  );
  expect(throttled).toHaveLength(1);
});

test("a main run re-running reads its failed attempt's jobs, and a cut listing is marked cut", async () => {
  const h = harness();
  const repo = "owner/partition";
  let total = 3;
  const job = (id: number, name: string, conclusion: string) => ({
    id,
    name,
    status: "completed",
    conclusion,
    started_at: START,
    completed_at: START,
    html_url: "u",
    steps: [],
    run_attempt: 1,
  });
  h.setRoute((_cmd, args) => {
    const path = args[1] ?? "";
    if (path.includes("/workflows/validate.yml/runs?"))
      return {
        stdout: JSON.stringify({
          total: 1,
          runs: [
            {
              id: 77,
              name: "Validation",
              path: "validate.yml",
              event: "push",
              status: "in_progress",
              conclusion: null,
              created_at: START,
              updated_at: START,
              head_branch: "main",
              head_sha: "main",
              display_title: "Validation",
              html_url: "u",
              run_attempt: 2,
            },
          ],
        }),
        stderr: "",
        exit: 0,
      };
    if (!path.includes("/runs/77/attempts/")) return;
    return {
      stdout: JSON.stringify({
        total,
        jobs: path.includes("/attempts/1/")
          ? [job(1, "Java Build", "success"), job(2, "Deploy and Test", "failure")]
          : [],
      }),
      stderr: "",
      exit: 0,
    };
  });
  const sweeper = createSweeper(h.options);
  const runs = () => sweeper.facts.runs.data?.[repo];
  await sweeper.sweep();
  expect(runs()?.mainJobsCut).toEqual(["77#1"]);

  total = 2;
  await sweeper.sweep();
  expect(runs()?.mainRunJobs?.["77#1"]?.map(({ name }) => name)).toEqual([
    "Java Build",
    "Deploy and Test",
  ]);
  expect(runs()?.mainJobsCut).toBeUndefined();
});

const LOG_NOISE = "unrelated log line";
const mavenLog = (error: string) =>
  [
    `##[group]${LOG_NOISE}`,
    "\u001b[1;31m[ERROR]\u001b[m Failed to execute goal com.example:rules-plugin:enforce (rules) on project unit: failed",
    `[\u001b[1;31mERROR\u001b[m] \t${error}`,
    "[ERROR] -> [Help 1]",
    "##[error]Process completed with exit code 1.",
    `Cleaning up: ${LOG_NOISE}`,
  ]
    .map((line, k) => `2026-10-13T00:06:${10 + k}.1684330Z ${line}`)
    .join("\r\n");
const DESCRIPTOR = "Failed to read artifact descriptor for com.example:build-rules:jar:1.0.0";

/** A fork whose sync PR carries a failing Sync Build status from run 41, as GitHub answers it. */
function syncBuildHarness() {
  const h = harness();
  const repo = "owner/partition";
  const url = `https://github.com/${repo}`;
  const state = {
    attempt: 2,
    status: "completed",
    listed: true,
    log: mavenLog(DESCRIPTOR) as string | undefined,
    listing: true,
    build: "failure",
    annotation: "Process completed with exit code 1.",
    preparation: undefined as { log: string } | undefined,
    java: undefined as "read" | "lost" | undefined,
    olderAttempt: undefined as null | undefined,
    jobAttempt: undefined as number | undefined,
    jobUrl: undefined as null | undefined,
  };
  const asked: string[] = [];
  const run = (id: number, conclusion: string | null, day: number, attempt = 1) => ({
    id,
    name: "Sync Upstream",
    path: ".github/workflows/sync.yml",
    event: "schedule",
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    created_at: `2026-10-${day}T00:04:31Z`,
    updated_at: `2026-10-${day}T00:06:31Z`,
    head_branch: "main",
    head_sha: "b".repeat(40),
    display_title: "Sync Upstream",
    html_url: `${url}/actions/runs/${id}`,
    run_attempt: attempt,
  });
  const failed = () => run(41, state.status === "completed" ? "failure" : null, 12, state.attempt);
  const step = (conclusion: string) => ({
    number: 7,
    name: "Build",
    status: "completed",
    conclusion,
    started_at: START,
    completed_at: START,
  });
  const job = (id: number, name: string, conclusion: string) => ({
    id: id + state.attempt * 100,
    name,
    status: "completed",
    conclusion,
    started_at: START,
    completed_at: START,
    html_url: `${url}/actions/runs/41/job/${id + state.attempt * 100}`,
    steps: name === "Sync Build" ? [step(conclusion)] : [],
    run_attempt: state.attempt,
  });
  const jobs = () => [
    ...(state.preparation
      ? [{ ...job(4, "Preparation", "failure"), steps: [{ ...step("failure"), name: "Prepare" }] }]
      : []),
    job(1, "sync", "success"),
    {
      ...job(2, "Sync Build", state.build),
      ...(state.jobAttempt ? { run_attempt: state.jobAttempt } : {}),
      ...(state.jobUrl === null ? { html_url: null } : {}),
    },
    job(3, "Report Sync Build", "success"),
  ];
  const javaCheck = {
    __typename: "CheckRun",
    databaseId: 508,
    name: "Java Build",
    status: "COMPLETED",
    conclusion: "FAILURE",
    detailsUrl: `${url}/actions/runs/71/job/508`,
    checkSuite: { workflowRun: { databaseId: 71, workflow: { name: "Validation" } } },
  };
  const json = (data: unknown) => ({ stdout: JSON.stringify(data), stderr: "", exit: 0 });
  h.setRoute((cmd, args) => {
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    if (cmd === "gh" && query.includes("r_fork0:"))
      return json({
        data: {
          r_fork0: {
            nameWithOwner: repo,
            url,
            pullRequests: {
              totalCount: 1,
              nodes: [
                {
                  number: 126,
                  title: "Sync with upstream",
                  url: `${url}/pull/126`,
                  createdAt: "2026-10-12T00:04:58Z",
                  updatedAt: "2026-10-12T00:06:58Z",
                  isDraft: false,
                  headRefName: "sync/upstream-20261012-000452",
                  baseRefName: "fork_upstream",
                  headRefOid: "a".repeat(40),
                  commits: {
                    nodes: [
                      {
                        commit: {
                          oid: "a".repeat(40),
                          statusCheckRollup: {
                            contexts: {
                              totalCount: state.java ? 2 : 1,
                              nodes: [
                                ...(state.java ? [javaCheck] : []),
                                {
                                  __typename: "StatusContext",
                                  context: "Sync Build",
                                  state: "FAILURE",
                                  targetUrl: `${url}/actions/runs/41`,
                                  description: "Generated upstream tree failed to build",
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
          },
          spicodeBudget: { cost: 1, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" },
        },
      });
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (path.startsWith(`repos/${repo}/actions/workflows/sync.yml/runs`)) {
      const runs = [run(42, "success", 13), ...(state.listed ? [failed()] : [])];
      return json({ total: runs.length, runs });
    }
    if (/\/runs\/41(\/|$)|\/check-runs\/|\/logs$/.test(path)) asked.push(path);
    if (path === `repos/${repo}/actions/runs/41`)
      return json({
        ...failed(),
        ...(state.olderAttempt === null ? { run_attempt: null } : {}),
      });
    if (path === `repos/${repo}/actions/jobs/508`)
      return state.java === "read"
        ? json({
            ...job(8, "Java Build", "failure"),
            id: 508,
            html_url: `${url}/actions/runs/71/job/508`,
            steps: [{ ...step("failure"), name: "Compile" }],
          })
        : { stdout: "", stderr: "gh: Not Found (HTTP 404)", exit: 1 };
    if (path.includes("/runs/41/attempts/"))
      return state.listing
        ? json({ total: jobs().length, jobs: jobs() })
        : { stdout: "", stderr: "HTTP 502", exit: 1 };
    if (path.includes("/annotations"))
      return json({
        level: "failure",
        title: "",
        message: path.includes("/check-runs/508/") ? "Java compile error" : state.annotation,
      });
    if (path.endsWith(`/jobs/${4 + state.attempt * 100}/logs`))
      return { stdout: state.preparation?.log ?? "", stderr: "", exit: 0 };
    if (path.endsWith("/jobs/508/logs"))
      return { stdout: "[ERROR] Java compile error", stderr: "", exit: 0 };
    if (path.endsWith("/logs"))
      return state.log === undefined
        ? { stdout: "", stderr: "gh: Not Found (HTTP 404)", exit: 1 }
        : { stdout: state.log, stderr: "", exit: 0 };
  });
  const sweeper = createSweeper(h.options);
  return {
    h,
    sweeper,
    state,
    async sweep() {
      asked.length = 0;
      await sweeper.sweep();
      const line = sweeper.model.lines[0];
      const item = sweeper.model.queue.items.find(({ kind }) => kind === "gate1");
      if (!line || !item) throw new Error("the sync PR has no queue item");
      return {
        asked: asked.map((path) => path.replace(`repos/${repo}/`, "")),
        failure: line.syncPr?.failures[0],
        item,
        next: nextText(item),
        notRead: itemEvidence(sweeper.model, [item.id]).notRead,
        runs: sweeper.facts.runs.data?.[repo],
        saved: JSON.stringify([await h.options.persist.load(), sweeper.facts, sweeper.model]),
      };
    },
  };
}

describe("a Sync Build status on a sync PR", () => {
  test("takes its job, step and reason from the run it names, though a later sync passed", async () => {
    const { h, sweeper, sweep } = syncBuildHarness();
    const first = await sweep();
    expect(first.failure).toMatchObject({
      check: "Sync Build",
      step: "Build",
      reason: DESCRIPTOR,
      cls: "BUILD",
      jobUrl: "https://github.com/owner/partition/actions/runs/41/job/202",
    });
    expect(Object.keys(first.runs?.syncRunJobs ?? {})).toEqual(["41#2"]);
    expect(first.item.text).toBe(`sync PR #126 fails Sync Build: ${DESCRIPTOR}`);
    expect(first.item.cause).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "check", value: "Sync Build › Build" }),
        { label: "reason", value: DESCRIPTOR },
      ]),
    );
    expect(first.next).toBe(
      "Open the failed job (Sync Build › Build); the reason is in the cause above",
    );
    expect(first.notRead).toEqual([]);
    expect(first.asked).toEqual([
      "actions/runs/41/attempts/2/jobs?per_page=100&page=1",
      "check-runs/202/annotations?per_page=100",
      "actions/jobs/202/logs",
    ]);

    expect((await sweep()).asked).toEqual([]);
    const stored = JSON.stringify(await h.options.persist.load());
    expect(stored).toContain(DESCRIPTOR);
    expect(stored).not.toContain(LOG_NOISE);
    expect(stored).not.toContain("rules-plugin");

    const replay = createSweeper({
      ...h.options,
      exec: new ReplayExec(h.log.join("")),
      persist: { load: async () => undefined, save: async () => {} },
    });
    await replay.sweep();
    expect(replay.facts.runs.data).toEqual(sweeper.facts.runs.data);
  });

  test("follows the run to its current attempt, and says nothing of one still running", async () => {
    const { state, sweep } = syncBuildHarness();
    await sweep();
    Object.assign(state, { attempt: 3, status: "in_progress" });
    const running = await sweep();
    expect(running.asked).toEqual([]);
    expect(running.failure).toMatchObject({ cls: "UNREAD", unread: "job", fromStatus: true });
    expect(running.notRead).toEqual(["failed job log"]);

    Object.assign(state, { status: "completed", log: mavenLog("Could not resolve com.example:b") });
    const third = await sweep();
    expect(third.failure?.reason).toBe("Could not resolve com.example:b");
    expect(Object.keys(third.runs?.syncRunJobs ?? {})).toEqual(["41#3"]);
  });

  test("reads a run older than the sync list by its id", async () => {
    const { state, sweep } = syncBuildHarness();
    state.listed = false;
    const { failure, runs, asked } = await sweep();
    expect(asked[0]).toBe("actions/runs/41");
    expect(failure).toMatchObject({ step: "Build", reason: DESCRIPTOR });
    expect(runs?.sync.map(({ id }) => id)).toEqual([42]);
    expect(runs?.syncBuildRuns?.map(({ id, attempt }) => [id, attempt])).toEqual([[41, 2]]);
    expect((await sweep()).asked).toEqual(["actions/runs/41"]);
  });

  test("says the log was not read when it cannot be, keeps the job, and asks again", async () => {
    const { state, sweep } = syncBuildHarness();
    state.log = undefined;
    const lost = await sweep();
    expect(lost.failure).toMatchObject({ step: "Build", unread: "log", fromStatus: true });
    expect(lost.item.cause.some(({ label }) => label === "reason")).toBe(false);
    expect(lost.next).toBe("Open the failed job (Sync Build › Build); no reason was read");
    expect(lost.notRead).toEqual(["failed job log"]);

    state.listing = false;
    expect((await sweep()).failure).toMatchObject({ step: "Build", unread: "log" });

    Object.assign(state, { listing: true, log: mavenLog(DESCRIPTOR) });
    const found = await sweep();
    expect(found.failure?.reason).toBe(DESCRIPTOR);
    expect(found.failure).not.toHaveProperty("unread");
  });

  test("a log with no reason in it was still read", async () => {
    const { state, sweep } = syncBuildHarness();
    state.log = LOG_NOISE;
    const { failure, next, notRead } = await sweep();
    expect(failure).not.toHaveProperty("unread");
    expect([next, notRead]).toEqual([
      "Open the failed job (Sync Build › Build); no reason was read",
      [],
    ]);
  });

  test("claims no reason when its jobs cannot be listed or the attempt's build passed", async () => {
    const { state, sweep } = syncBuildHarness();
    state.listing = false;
    const unlisted = await sweep();
    expect(unlisted.runs?.syncRunJobs).toBeUndefined();
    expect(unlisted.notRead).toEqual(["failed job log"]);
    Object.assign(state, { listing: true, build: "success" });
    expect((await sweep()).failure).toMatchObject({ cls: "UNREAD", unread: "job" });
  });

  test("reads the log of a job list an earlier version saved without one", async () => {
    const { sweeper, sweep } = syncBuildHarness();
    await sweep();
    const kept = sweeper.cache.lifecycle.runJobs["41#2"];
    if (!kept) throw new Error("the run's jobs are cached");
    for (const job of kept.data) {
      delete job.log;
      delete job.reason;
    }
    kept.reads = kept.reads.filter(({ object }) => object.includes("/jobs?"));
    sweeper.cache.details = {};
    const { failure, asked } = await sweep();
    expect(failure?.reason).toBe(DESCRIPTOR);
    expect(asked.at(-1)).toBe("actions/jobs/202/logs");
  });

  const github = ["ghp_", "SYNTHETIC123456"].join("");
  const gitlab = ["glpat-", "SYNTHETIC123456"].join("");
  const split = "ghp_\u001b[31mSYNTHETIC123456\u001b[0m";
  test.each([
    ["in a Maven error", { log: `[ERROR] access denied ${github} ${gitlab}` }],
    ["split by a color", { log: `[ERROR] access denied ${split}` }],
    ["in an annotation, its log lost", { log: undefined, annotation: `access denied ${github}` }],
    ["split in an annotation", { log: undefined, annotation: `access denied ${split}` }],
    ["in a Maven password", { log: "[ERROR] access denied -Dpassword=SYNTHETIC123456 x" }],
    ["in an AWS key", { log: "Error: access denied aws_secret_access_key=SYNTHETIC123456" }],
  ])("saves no credential %s", async (_where, given) => {
    const { state, sweep } = syncBuildHarness();
    Object.assign(state, given);
    const { failure, saved } = await sweep();
    expect(failure?.raw).toMatch(/^access denied .*<redacted>/);
    expect(saved).toContain("access denied");
    expect(saved).not.toContain("SYNTHETIC123456");
  });

  test.each([
    ["cleanup output", "UNRELATED cleanup output\n2026-10-12T01:23:47Z UNRELATED other command"],
    ["a second error", "Error: UNRELATED cleanup failed"],
    ["a carriage return", "x\rUNRELATED progress"],
  ])("keeps the failure's own line, not %s after it", async (_what, after) => {
    const { state, sweep } = syncBuildHarness();
    state.log = `2026-10-12T01:23:45Z Error: Compile failed\n2026-10-12T01:23:46Z ${after}`;
    const { failure, saved } = await sweep();
    expect(failure?.raw).toBe("Compile failed");
    expect(saved).not.toContain("UNRELATED");
  });

  test("keeps one line of an annotation", async () => {
    const { state, sweep } = syncBuildHarness();
    Object.assign(state, { log: undefined, annotation: "Missing artifact\nUNRELATED detail" });
    const { failure, notRead, saved } = await sweep();
    expect(failure).toMatchObject({ raw: "Missing artifact", unread: "log" });
    expect(notRead).toEqual(["failed job log"]);
    expect(saved).not.toContain("UNRELATED");
  });

  test.each([
    ["read", []],
    ["lost", ["Java Build job"]],
  ] as const)(
    "leads the row when Java Build is listed first and its job is %s",
    async (java, gaps) => {
      const { state, sweeper, sweep } = syncBuildHarness();
      state.java = java;
      const { item, next, notRead } = await sweep();
      expect(sweeper.model.lines[0]?.syncPr?.pr.checks.map(({ name }) => name)).toEqual([
        "Java Build",
        "Sync Build",
      ]);
      expect(sweeper.model.lines[0]?.syncPr?.failures.map(({ check }) => check)).toEqual([
        "Sync Build",
        "Java Build",
      ]);
      expect(item).toMatchObject({
        cls: "BUILD",
        text: `sync PR #126 fails Sync Build: ${DESCRIPTOR}`,
      });
      expect(item.cause).toContainEqual({ label: "reason", value: DESCRIPTOR });
      expect(next).toContain("(Sync Build › Build)");
      expect(notRead).toEqual(gaps);
    },
  );

  test.each([
    ["read", { log: mavenLog(DESCRIPTOR) }, DESCRIPTOR, []],
    ["lost", { log: undefined }, undefined, ["failed job log"]],
  ])(
    "its run answers for Sync Build, %s, when another job failed first",
    async (_log, given, reason, gaps) => {
      const { state, sweep } = syncBuildHarness();
      Object.assign(state, given, { preparation: { log: "[ERROR] Preparation failed" } });
      const { runs, notRead } = await sweep();
      const run = runs?.sync.find(({ id }) => id === 41);
      if (!run) throw new Error("run 41 is listed");
      expect(runs?.syncRunJobs?.["41#2"]?.[0]?.reason).toBe("Preparation failed");
      const failure = syncRunFailure(runs, "owner/partition", run, [], APP_VOICE);
      expect(failure?.job?.path).toBe("Sync Build › Build");
      expect(failure?.reason).toBe(reason);
      expect(failure?.notRead).toEqual(gaps);
      expect(notRead).toEqual(gaps);
    },
  );

  test("turns away an older run without its attempt, and keeps the runs it listed", async () => {
    const { state, h, sweeper, sweep } = syncBuildHarness();
    Object.assign(state, { listed: false, olderAttempt: null });
    const { asked, failure, notRead, runs } = await sweep();
    expect(asked).toEqual(["actions/runs/41"]);
    expect(failure).toMatchObject({ cls: "UNREAD", unread: "job" });
    expect(notRead).toEqual(["failed job log"]);
    expect(runs?.sync.map(({ id }) => id)).toEqual([42]);
    expect(runs?.syncBuildRuns).toBeUndefined();
    expect(factsSchema.safeParse(sweeper.facts).success).toBe(true);
    expect(JSON.stringify(await h.options.persist.load())).toContain('"id":42');
  });

  test("turns away a job list it could not save", async () => {
    const { state, sweeper, sweep } = syncBuildHarness();
    state.jobUrl = null;
    const { failure, notRead, runs } = await sweep();
    expect(failure).toMatchObject({ cls: "UNREAD", unread: "job" });
    expect(notRead).toEqual(["failed job log"]);
    expect(runs?.sync.map(({ id }) => id)).toEqual([42, 41]);
    expect(factsSchema.safeParse(sweeper.facts).success).toBe(true);
  });

  test("takes no reason from a job of another attempt", async () => {
    const { state, sweep } = syncBuildHarness();
    state.jobAttempt = 1;
    const { asked, failure, notRead, saved } = await sweep();
    expect(asked).toEqual(["actions/runs/41/attempts/2/jobs?per_page=100&page=1"]);
    expect(failure).toMatchObject({ cls: "UNREAD", unread: "job" });
    expect(notRead).toEqual(["failed job log"]);
    expect(saved).not.toContain(DESCRIPTOR);
  });
});

const githubListFields = ["pullRequests", "issues", "pastPrs", "closedIssues"] as const;
const partitionRepo = "owner/partition";
const storageRepo = "owner/storage";
const githubForks = [
  { id: "partition", repo: partitionRepo, upstream: "osdu/partition" },
  { id: "storage", repo: storageRepo, upstream: "osdu/storage" },
];

function listHarness() {
  const h = harness();
  let generation = 1;
  let broken: keyof GithubLists | "pastIssues" | undefined;
  let nullNode = false;
  let graphError = true;
  let full = false;
  const updatedAt = (day: number) => new Date(Date.parse(START) - day * 86_400_000).toISOString();
  const raw = (repo: string) => {
    const url = `https://github.com/${repo}`;
    const pr = (number: number, day = 0) => ({
      number,
      title: `PR ${number}`,
      url: `${url}/pull/${number}`,
      createdAt: START,
      updatedAt: updatedAt(day),
      isDraft: false,
      headRefName: "feature",
      baseRefName: "main",
      headRefOid: "head",
    });
    const issue = (number: number, day = 0) => ({
      ...pr(number, day),
      url: `${url}/issues/${number}`,
      updatedAt: updatedAt(day),
    });
    const pastPr = (number: number, day = 0) => ({ ...pr(number, day), mergedAt: START });
    const pastIssue = (number: number, day = 0) => ({ ...issue(number, day), closedAt: START });
    const result = {
      nameWithOwner: repo,
      url,
      pullRequests: { totalCount: 1, nodes: [pr(generation)] },
      issues: { totalCount: 1, nodes: [issue(generation + 10)] },
      pastPrs: {
        nodes: full
          ? Array.from({ length: PAST_PR_PAGE }, (_, i) => pastPr(i + 30, i))
          : [pastPr(generation + 30), ...(generation === 2 ? [pastPr(1)] : [])],
      },
      pastIssues: { nodes: [pastIssue(generation + 40)] },
      closedIssues: {
        nodes: full
          ? Array.from({ length: 20 }, (_, i) => pastIssue(i + 50, i))
          : [pastIssue(generation + 50)],
      },
    };
    if (repo === partitionRepo && broken && nullNode)
      return {
        ...result,
        [broken]: { ...result[broken], nodes: [null] },
      };
    return result;
  };
  const ok = (data: object, errors: GqlError[] = []): ExecOutput => ({
    stdout: JSON.stringify({
      data: {
        ...data,
        spicodeBudget: { cost: 2, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" },
      },
      errors,
    }),
    stderr: "",
    exit: errors.length ? 1 : 0,
  });
  h.setRoute((cmd, args) => {
    const query = args.find((a) => a.startsWith("query=")) ?? "";
    if (cmd !== "gh") return undefined;
    if (query.includes("stack: repository"))
      return ok({
        stack: {
          object: {
            text: `forks:
  - service: partition
    repo: ${partitionRepo}
  - service: storage
    repo: ${storageRepo}
`,
          },
        },
      });
    if (query.includes("r_fork0:"))
      return ok(
        { r_fork0: raw(partitionRepo) },
        broken && graphError
          ? [{ message: "list unavailable", path: ["r_fork0", broken, "nodes", 0] }]
          : [],
      );
    if (query.includes("r_fork1:")) return ok({ r_fork1: raw(storageRepo) });
    return undefined;
  });
  const sweeper = createSweeper(h.options);
  return {
    sweeper,
    ctx: { ...h.options.ctx, fleet: fleetOf(githubForks) },
    clock: h.options.ctx.clock,
    raw,
    next() {
      generation++;
      h.advance(1000);
    },
    fail(field: typeof broken, useNull = false, reportError = true) {
      broken = field;
      nullNode = useNull;
      graphError = reportError;
    },
    fill() {
      full = true;
    },
  };
}

const SAID: Readonly<Record<keyof GithubLists, string[]>> = {
  pullRequests: [
    "0+ blocked, 0+ to do, 1+ open",
    "Backlog △ partition's pull requests",
    "  issues:12 | 1 open",
    "Activity 14d",
    "  activity:other | 2 merged",
    "    1 32",
    "  issues:52 | 1 closed",
  ],
  issues: [
    "0+ blocked, 0+ to do, 1+ open",
    "Backlog",
    "  pulls:2 | 1 open",
    "  Issues not read 00:00",
    "  ~issues:11 | 1 open",
    "Activity 14d",
    "  activity:other | 2 merged",
    "    1 32",
    "  issues:52 | 1 closed",
  ],
  pastPrs: [
    "0+ blocked, 0+ to do, 2 open",
    "Backlog",
    "  pulls:2 | 1 open",
    "  issues:12 | 1 open",
    "Activity △ partition's merged pull requests",
    "  issues:52 | 1 closed",
    "  Merged pull requests not read 00:00",
    "  ~pulls:31 | 1 merged",
  ],
  closedIssues: [
    "0+ blocked, 0+ to do, 2 open",
    "Backlog",
    "  pulls:2 | 1 open",
    "  issues:12 | 1 open",
    "Activity △ partition's closed issues",
    "  activity:other | 2 merged",
    "    1 32",
    "  Closed issues not read 00:00",
    "  ~issues:51 | 1 closed",
  ],
};
test.each(githubListFields)(
  "the sweeper retains only the failed %s list beside the legacy repository",
  async (field) => {
    const h = listHarness();
    const { sweeper, ctx, clock } = h;
    await sweeper.sweep();
    const data = sweeper.facts.github.data;
    const prior = data?.lists?.[partitionRepo];
    const repoAtFirstRead = data?.repos[partitionRepo];
    expect(prior?.pullRequests.data?.total).toBe(1);
    h.fail(field);
    h.next();
    await sweeper.sweep();
    const { facts, reads } = sweeper;
    const fresh = facts.github.data?.lists?.[partitionRepo];
    const newAt = clock.now().toISOString();
    expect(facts.github.at).toBe(newAt);
    expect(fresh?.[field]).toMatchObject({
      read: { failure: "list unavailable", retainedFrom: START },
    });
    expect(fresh?.[field].data).toEqual(prior?.[field].data);
    for (const other of githubListFields.filter((other) => other !== field)) {
      expect(fresh?.[other].read).toMatchObject({
        observedAt: newAt,
        completeness: { kind: "complete" },
      });
      expect(fresh?.[other].read.failure).toBeUndefined();
      expect(fresh?.[other].data?.rows[0]?.number).not.toBe(prior?.[other].data?.rows[0]?.number);
    }
    expect(facts.github.data?.repos[storageRepo]?.prs[0]?.number).toBe(2);
    const heldRepo = facts.github.data?.repos[partitionRepo];
    if (field === "closedIssues") {
      expect(heldRepo?.prs[0]?.number).toBe(2);
      expect(heldRepo?.closedIssues).toBeUndefined();
    } else expect(heldRepo).toEqual(repoAtFirstRead);

    const model = buildModel(facts, clock.now(), { reads }, ctx);
    const line = model.lines.find(({ fork }) => fork.repo === partitionRepo);
    if (!line) throw new Error("missing partition line");
    expect(forkReads(facts, reads, line).pulls).toBe(field === "closedIssues");
    expect(pullsComplete(partitionRepo, facts, reads)).toBe(field === "closedIssues");
    const withoutLists = structuredClone(facts);
    if (withoutLists.github.data) delete withoutLists.github.data.lists;
    const but = ({ repositories, ...rest }: typeof model) => ({
      ...rest,
      rows: repositories.rows.map(({ reads: _reads, ...row }) => row),
    });
    expect(but(model)).toEqual(but(buildModel(withoutLists, clock.now(), { reads }, ctx)));
    expect(reads.github?.some((record) => record.source === "github-list")).toBe(false);

    const work = serviceWork(model, facts, reads, new Map()).get("partition");
    expect(work?.pulls.read).toBe(field !== "pullRequests");
    expect(work?.issues.read).toBe(field !== "issues");
    expect(work?.pulls.pastRead).toBe(field !== "pastPrs");
    expect(work?.issues.closedRead).toBe(field !== "closedIssues");
    if (field === "pullRequests") {
      expect(work?.pulls).toMatchObject({ count: null, at: START });
      expect(work?.pulls.rows.filter((row) => row.number === 1)).toMatchObject([
        { state: "merged" },
      ]);
    }

    const page = servicePages(facts, reads, clock.now(), ctx).views.get("partition");
    expect(page && tabLines(page)).toEqual(SAID[field]);

    h.fail(undefined);
    h.next();
    await sweeper.sweep();
    const recovered = sweeper.facts.github.data?.lists?.[partitionRepo]?.[field];
    expect(recovered?.read.failure).toBeUndefined();
    expect(recovered?.read.retainedFrom).toBeUndefined();
    expect(recovered?.data?.rows[0]?.number).not.toBe(prior?.[field].data?.rows[0]?.number);
  },
);

test.each([
  ["pullRequests", true, true],
  ["pullRequests", false, true],
  ["pullRequests", true, false],
  ["pullRequests", false, false],
  ["issues", true, false],
  ["pastPrs", true, false],
  ["pastIssues", true, false],
  ["closedIssues", true, false],
] as const)(
  "a null %s node keeps the sibling fresh (prior %s, error %s)",
  async (field, prior, graphError) => {
    const h = listHarness();
    if (prior) {
      await h.sweeper.sweep();
      h.next();
    }
    h.fail(field, true, graphError);
    await h.sweeper.sweep();
    const { facts, reads } = h.sweeper;
    expect(facts.github.error).toBeUndefined();
    expect(facts.github.data?.repos[storageRepo]?.prs[0]?.number).toBe(prior ? 2 : 1);
    const repoRead = reads.github?.find((record) => record.object === partitionRepo);
    const fact = facts.github.data?.repos[partitionRepo];
    expect(fact?.prsUnread).toBeUndefined();
    expect(fact?.issuesUnread).toBeUndefined();
    if (field === "closedIssues") {
      expect(repoRead?.failure).toBeUndefined();
      expect(fact?.closedIssues).toEqual([]);
      expect(pullsComplete(partitionRepo, facts, reads)).toBe(true);
    } else {
      expect(repoRead?.failure).toBeTruthy();
      expect(pullsComplete(partitionRepo, facts, reads)).toBe(false);
      const model = buildModel(facts, h.clock.now(), { reads }, h.ctx);
      const line = model.lines.find(({ fork }) => fork.repo === partitionRepo);
      if (!line) throw new Error("missing partition line");
      expect(forkReads(facts, reads, line).pulls).toBe(false);
    }
    if (field !== "pastIssues") {
      const list = facts.github.data?.lists?.[partitionRepo]?.[field];
      expect(list?.read.failure).toBeTruthy();
      expect(list?.read.retainedFrom).toBe(prior ? START : undefined);
      if (prior) expect(list?.data?.rows).toHaveLength(1);
      else expect(list?.data).toBeUndefined();
    }
  },
);

test("recent closed and past lists are whole only as far back as a full page proves", async () => {
  const h = listHarness();
  await h.sweeper.sweep();
  const before = h.sweeper.facts.github.data?.lists?.[partitionRepo];
  expect(before?.closedIssues.data?.wholeSince).toBeNull();
  expect(before?.pastPrs.data?.wholeSince).toBeNull();
  h.fill();
  h.next();
  await h.sweeper.sweep();
  const after = h.sweeper.facts.github.data?.lists?.[partitionRepo];
  const past = h.raw(partitionRepo).pastPrs.nodes.at(-1)?.updatedAt;
  const closed = h.raw(partitionRepo).closedIssues.nodes.at(-1)?.updatedAt;
  expect(after?.pastPrs.data?.wholeSince).toBe(past);
  expect(after?.closedIssues.data?.wholeSince).toBe(closed);
  expect(
    h.sweeper.reads.github?.find((record) => record.object === partitionRepo)?.completeness.kind,
  ).toBe("complete");
});

test("a proven legacy list observation can be held on the first new read", async () => {
  const h = listHarness();
  await h.sweeper.sweep();
  const github = h.sweeper.facts.github.data;
  if (!github) throw new Error("Missing prior GitHub facts");
  delete github.lists;
  h.fail("pullRequests");
  h.next();
  await h.sweeper.sweep();
  expect(h.sweeper.facts.github.data?.lists?.[partitionRepo]?.pullRequests).toMatchObject({
    read: { failure: "list unavailable", retainedFrom: START },
    data: { total: 1, rows: [{ number: 1 }] },
  });
});

test("a program repository's PR list that fails keeps its last read while its issue list reads fresh", async () => {
  const h = harness();
  const rate = { cost: 2, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" };
  const node = (kind: "pull" | "issues", number: number) => ({
    number,
    title: `#${number}`,
    url: `https://github.com/Azure/osdu-spi/${kind}/${number}`,
    createdAt: START,
    updatedAt: START,
    labels: { totalCount: 0, nodes: [] },
    ...(kind === "pull"
      ? { isDraft: false, headRefName: `feat/${number}`, baseRefName: "main", headRefOid: "a" }
      : { comments: { totalCount: 0 } }),
  });
  const list = (kind: "pull" | "issues", number: number) => ({
    totalCount: 1,
    nodes: [node(kind, number)],
  });
  let pullsFail = false;
  h.setRoute((cmd, args) => {
    const query = args.find((a) => a.startsWith("query=")) ?? "";
    if (cmd !== "gh" || !query.includes("r_template:")) return undefined;
    const repo = (nameWithOwner: string, extra: object = {}) => ({
      nameWithOwner,
      url: `https://github.com/${nameWithOwner}`,
      ...extra,
    });
    return {
      stdout: JSON.stringify({
        data: {
          r_template: repo("Azure/osdu-spi", {
            pullRequests: pullsFail ? null : list("pull", 1),
            issues: list("issues", pullsFail ? 3 : 2),
          }),
          r_stack: repo("Azure/osdu-spi-stack"),
          spicodeBudget: rate,
        },
        ...(pullsFail
          ? { errors: [{ path: ["r_template", "pullRequests"], message: "timeout" }] }
          : {}),
      }),
      stderr: "",
      exit: 0,
    };
  });
  const sweeper = createSweeper(h.options);
  await sweeper.sweep();
  pullsFail = true;
  h.advance(1);
  await sweeper.sweep({ force: true });
  const fact = sweeper.facts.github.data?.repos["Azure/osdu-spi"];
  expect(fact?.prs.map(({ number }) => number)).toEqual([1]);
  expect(fact?.issues.map(({ number }) => number)).toEqual([3]);
  const read = (list: "pulls" | "issues") =>
    openListRead("Azure/osdu-spi", list, sweeper.facts, h.options.ctx.clock.now());
  expect(read("pulls")).toEqual({ kind: "retained", at: START });
  expect(read("issues")).toEqual({ kind: "complete" });
});

test.each([
  ["within twice the sweep interval", 2 * SWEEP_MS, true],
  ["past it", 2 * SWEEP_MS + 1, false],
])("empty lists a rate limit left unread %s", async (_name, wait, none) => {
  const h = harness();
  const empty = { totalCount: 0, nodes: [] };
  let limited = false;
  h.setRoute((cmd, args) => {
    const query = args.find((a) => a.startsWith("query=")) ?? "";
    if (cmd !== "gh" || !query) return undefined;
    if (limited) {
      const message = "You have exceeded a secondary rate limit. Retry after 600 seconds.";
      return { stdout: JSON.stringify({ message }), stderr: "HTTP 403", exit: 1 };
    }
    const repo = (nameWithOwner: string) => ({
      nameWithOwner,
      url: `https://github.com/${nameWithOwner}`,
      pullRequests: empty,
      issues: empty,
    });
    const data = query.includes("r_template:")
      ? { r_template: repo("Azure/osdu-spi"), r_stack: repo(STACK_REPO) }
      : query.includes("r_fork0:")
        ? { r_fork0: repo("owner/partition") }
        : undefined;
    if (!data) return undefined;
    const spicodeBudget = { cost: 2, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" };
    return { stdout: JSON.stringify({ data: { ...data, spicodeBudget } }), stderr: "", exit: 0 };
  });
  const sweeper = createSweeper(h.options);
  const said = () => {
    const now = h.options.ctx.clock.now();
    return ["partition", "osdu-spi-stack"].map((name) => {
      const row = repositoriesOf(sweeper.model, now).rows.find((entry) => entry.name === name);
      const tabs = inspectRepo(sweeper.model, `repo:${name}`, now)?.tabs.slice(0, 2) ?? [];
      return [row?.title, ...tabs.map(({ sections }) => sections[0]?.items[0]?.text)];
    });
  };
  const clear = [
    "Nothing open that is ours to fix",
    "No issues open.",
    "No pull requests or Dependabot bumps open.",
  ];
  await sweeper.sweep();
  expect(said()).toEqual([clear, clear]);
  limited = true;
  h.advance(wait);
  await sweeper.sweep();
  expect(sweeper.cache.budget.deferred.map(({ area }) => area)).toContain("github");
  expect(sweeper.facts.github.error).toBeUndefined();
  const unread = [
    "Pull requests and issues not read this sweep",
    "Issues were not read this sweep.",
    "Pull requests were not read this sweep.",
  ];
  expect(said()).toEqual(none ? [clear, clear] : [unread, unread]);
});

test("osdu-spi's past PRs keep their own read, so a kept finish never clears a PR read open again", async () => {
  const h = harness();
  const rate = { cost: 2, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" };
  const url = (number: number) => `https://github.com/Azure/osdu-spi/pull/${number}`;
  const open = (number: number) => ({
    number,
    title: `#${number}`,
    url: url(number),
    createdAt: START,
    updatedAt: START,
    labels: { totalCount: 0, nodes: [] },
    isDraft: false,
    headRefName: `feat/${number}`,
    baseRefName: "main",
    headRefOid: "a",
  });
  const past = (number: number, at: "mergedAt" | "closedAt") => ({
    number,
    title: `#${number}`,
    url: url(number),
    createdAt: START,
    updatedAt: START,
    [at]: START,
    headRefName: `feat/${number}`,
    baseRefName: "main",
  });
  let sweep: {
    pulls: number;
    past: [number, "mergedAt" | "closedAt"];
    fail?: "issues" | "pastPrs";
  } = { pulls: 92, past: [91, "closedAt"] };
  h.setRoute((cmd, args) => {
    const query = args.find((a) => a.startsWith("query=")) ?? "";
    if (cmd !== "gh" || !query.includes("r_template:")) return undefined;
    const {
      pulls,
      past: [number, at],
      fail,
    } = sweep;
    return {
      stdout: JSON.stringify({
        data: {
          r_template: {
            nameWithOwner: "Azure/osdu-spi",
            url: "https://github.com/Azure/osdu-spi",
            pullRequests: { totalCount: 1, nodes: [open(pulls)] },
            issues: fail === "issues" ? null : { totalCount: 0, nodes: [] },
            pastPrs: fail === "pastPrs" ? null : { nodes: [past(number, at)] },
          },
          r_stack: {
            nameWithOwner: "Azure/osdu-spi-stack",
            url: "https://github.com/Azure/osdu-spi-stack",
          },
          spicodeBudget: rate,
        },
        ...(fail ? { errors: [{ path: ["r_template", fail], message: "timeout" }] } : {}),
      }),
      stderr: "",
      exit: 0,
    };
  });
  const sweeper = createSweeper(h.options);
  const finished = () =>
    servicePages(sweeper.facts, sweeper.reads, h.options.ctx.clock.now(), h.options.ctx).causes
      .finished;
  await sweeper.sweep();
  expect(finished()).toEqual([url(91)]);

  sweep = { pulls: 91, past: [92, "mergedAt"], fail: "issues" };
  h.advance(1);
  await sweeper.sweep({ force: true });
  const fact = () => sweeper.facts.github.data?.repos["Azure/osdu-spi"];
  expect(fact()?.prs.map(({ number }) => number)).toEqual([91]);
  expect(fact()?.pastPrs?.map(({ number }) => number)).toEqual([92]);
  expect(finished()).toEqual([url(92)]);

  sweep = { pulls: 93, past: [91, "closedAt"], fail: "pastPrs" };
  h.advance(1);
  await sweeper.sweep({ force: true });
  expect(fact()?.pastPrs?.map(({ number }) => number)).toEqual([92]);
  expect(sweeper.facts.github.data?.programReads?.["Azure/osdu-spi"]?.pastPrs).toMatchObject({
    failure: "timeout",
    retainedFrom: expect.any(String),
  });
  expect(finished()).toBeUndefined();
});

describe("the merge history the rollout reads, as the sweep leaves it", () => {
  const LEGAL = "Azure/osdu-spi-legal";
  const node = (number: number) => ({
    number,
    title: `chore(deps): bump lib-${number}`,
    url: `https://github.com/${LEGAL}/pull/${number}`,
    createdAt: START,
    updatedAt: START,
    mergedAt: START,
    closedAt: null,
    headRefName: `dependabot/maven/lib-${number}`,
    baseRefName: "main",
    author: { login: "dependabot[bot]" },
  });
  type Past = { nodes: unknown[] | null } | null;
  const swept = (steps: { past: Past; extra?: object; errors?: GqlError[] }[]) => {
    const h = harness(LEGAL);
    let step = steps[0];
    h.setRoute((cmd, args) => {
      const query = args.find((a) => a.startsWith("query=")) ?? "";
      if (cmd !== "gh" || !query.includes("r_fork0:")) return undefined;
      const errors = step?.errors ?? [];
      const bare = (nameWithOwner: string) => ({
        nameWithOwner,
        url: `https://github.com/${nameWithOwner}`,
      });
      return {
        stdout: JSON.stringify({
          data: {
            r_template: bare("Azure/osdu-spi"),
            r_stack: bare("Azure/osdu-spi-stack"),
            r_fork0: {
              nameWithOwner: LEGAL,
              url: `https://github.com/${LEGAL}`,
              pullRequests: { totalCount: 0, nodes: [] },
              issues: { totalCount: 0, nodes: [] },
              pastPrs: step?.past,
              pastIssues: { nodes: [] },
              closedIssues: { nodes: [] },
              ...step?.extra,
            },
            spicodeBudget: { cost: 2, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" },
          },
          errors,
        }),
        stderr: "",
        exit: errors.length ? 1 : 0,
      };
    });
    const sweeper = createSweeper(h.options);
    return {
      async sweep(index: number) {
        step = steps[index];
        if (index > 0) h.advance(1000);
        await sweeper.sweep({ force: true });
      },
      sweeper,
    };
  };
  // The legal fork as the sweep left it, set in the captured campaign.
  const legal = async (run: Awaited<ReturnType<typeof swept>>) => {
    const { facts, reads } = run.sweeper;
    const fork = required(facts.github.data?.repos[LEGAL]);
    const collected = await collectedLiveModel(capturedLiveFacts(), undefined, undefined, {
      setup: (live) => {
        const github = required(live.github.data);
        required(github.repos[LEGAL]).pastPrs = fork.pastPrs;
        github.lists = { [LEGAL]: required(facts.github.data?.lists?.[LEGAL]) };
      },
    });
    const own = required(reads.github?.find((r) => r.source === "github" && r.object === LEGAL));
    const github = [...collected.reads.github.filter((r) => r.object !== LEGAL), own];
    const model = buildModel(
      collected.facts,
      LIVE_NOW,
      { reads: { ...collected.reads, github } },
      liveContext,
    );
    return required(required(model.rollout).forks.find(({ service }) => service === "legal"));
  };
  const held = { state: "held", reason: "merge history not read", atLeast: true };
  const ok = { nodes: Array.from({ length: PAST_PR_PAGE - 1 }, (_, i) => node(i + 1)) };

  test("a whole short page proves no merge fell outside it", async () => {
    const run = swept([{ past: ok }]);
    await run.sweep(0);
    expect((await legal(run)).settle).toBeUndefined();
  });

  test("a valid empty page proves none either", async () => {
    const run = swept([{ past: { nodes: [] } }]);
    await run.sweep(0);
    expect((await legal(run)).settle).toBeUndefined();
  });

  test.each([
    ["nodes null", { nodes: null }],
    ["the list missing", null],
  ])("a pastPrs read with %s is not read", async (_name, past) => {
    const run = swept([{ past }]);
    await run.sweep(0);
    expect(run.sweeper.facts.github.data?.lists?.[LEGAL]?.pastPrs.data).toBeUndefined();
    expect((await legal(run)).settle).toEqual(held);
  });

  test("a page held from an earlier sweep is not read", async () => {
    const run = swept([{ past: ok }, { past: { nodes: null } }]);
    await run.sweep(0);
    await run.sweep(1);
    const list = run.sweeper.facts.github.data?.lists?.[LEGAL]?.pastPrs;
    expect(list?.data?.rows).toHaveLength(PAST_PR_PAGE - 1);
    expect(list?.read.retainedFrom).toBeDefined();
    expect((await legal(run)).settle).toEqual(held);
  });

  test("a cut on another nested connection leaves an intact list read", async () => {
    const cut = { totalCount: 81, nodes: Array.from({ length: 80 }, () => ({ name: "x" })) };
    const run = swept([{ past: ok, extra: { unrelated: cut } }]);
    await run.sweep(0);
    expect(run.sweeper.reads.github?.find((r) => r.object === LEGAL)?.completeness.kind).toBe(
      "cut",
    );
    expect((await legal(run)).settle).toBeUndefined();
  });

  test("a failed sweep is not masked by the list its last good sweep left", async () => {
    const run = swept([
      { past: ok },
      { past: ok, errors: [{ message: "timeout", path: ["r_fork0"] }] },
    ]);
    await run.sweep(0);
    await run.sweep(1);
    const read = run.sweeper.reads.github?.find((r) => r.object === LEGAL);
    expect(read?.failure).toBeTruthy();
    expect(run.sweeper.facts.github.data?.lists?.[LEGAL]?.pastPrs.read.failure).toBeUndefined();
    expect((await legal(run)).settle).toEqual(held);
  });
});
