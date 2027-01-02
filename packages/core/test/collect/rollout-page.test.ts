// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, test } from "vitest";
import { readRolloutPage } from "../../src/collect/rollout-page.js";
import { fleetOf } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import type { Exec } from "../../src/exec/port.js";
import type { Facts } from "../../src/facts.js";
import { factsSchema } from "../../src/facts-schema.js";
import { BUDGET_KEY } from "../../src/forge.js";
import { emptyCache } from "../../src/sweep/cache.js";
import {
  capturedLiveFacts,
  githubEvidence,
  LIVE_NOW,
  landFix,
  required,
  templateEvidence,
} from "../live-template.js";

const REPO = "Azure/osdu-spi-file";
const T = "e".repeat(40);
const HEAD = "f".repeat(40);
const MARKER = ".github/.template-sync-commit";
const ACTION = ".github/actions/java-build/build-env.sh";
const FLOW = ".github/workflows/dev-ci.yml";
type Tree = Record<string, string>;

const template: Tree = {
  [ACTION]: "100755 action-new",
  ".github/actions/setup-maven/action.yml": "100644 maven",
  ".github/template-workflows/dev-ci.yml": "100644 flow-new",
  ".github/workflows/dev-ci.yml": "100644 osdu-spi-own",
  ".github/fork-resources/copilot-instructions.md": "100644 copilot-new",
  "build/entry.sh": "100755 entry",
  "docs/adr.md": "100644 adr",
};
const base: Tree = {
  [MARKER]: "100644 old-marker",
  [ACTION]: "100755 action-old",
  ".github/actions/setup-maven/action.yml": "100644 maven",
  ".github/actions/retired/action.yml": "100644 retired",
  [FLOW]: "100644 flow-old",
  ".github/copilot-instructions.md": "100644 copilot-old",
  "build/entry.sh": "100755 entry",
  "pom.xml": "100644 pom",
};
const exactHead = (): Tree => {
  const { ".github/actions/retired/action.yml": _gone, ...kept } = base;
  return {
    ...kept,
    [MARKER]: "100644 new-marker",
    [ACTION]: "100755 action-new",
    [FLOW]: "100644 flow-new",
    ".github/copilot-instructions.md": "100644 copilot-new",
  };
};

let facts: Facts;
let head: Tree;
let trees: Record<string, { truncated?: boolean; fail?: boolean }>;
let mergeState: string;
let pushed: string;
let listed: { total: number; ids: number[] };
let calls: string[];
/** How many minutes each successful run took, by the query that lists them. */
let took: Record<string, number[]>;
let now: Date;
/** Paths answered with HTTP 502, and paths answered only after a timer, counted while waiting. */
let failing: RegExp | undefined;
let slow: RegExp | undefined;
let waiting: number;

beforeEach(() => {
  failing = undefined;
  slow = undefined;
  waiting = 0;
  facts = capturedLiveFacts();
  landFix(facts, "2026-12-10T10:00:00Z", T);
  now = LIVE_NOW;
  head = exactHead();
  trees = {};
  mergeState = "BLOCKED";
  pushed = HEAD;
  listed = { total: 0, ids: [] };
  calls = [];
  took = {};
  const data = required(facts.template.data);
  data.synced = {
    dirs: [".github/actions", ".github/fork-resources", "build"],
    files: [".github/template-workflows/dev-ci.yml", ".github/rulesets.json"],
  };
  Object.assign(required(data.syncs?.[REPO]), {
    paths: [
      ACTION,
      ".github/template-workflows/dev-ci.yml",
      ".github/fork-resources/copilot-instructions.md",
      "docs/adr.md",
    ],
  });
});

const exec: Exec = {
  async runJSON<T>(_cmd: string, args: string[]) {
    const path = args[1] ?? "";
    calls.push(path);
    if (failing?.test(path)) return { ok: false as const, error: "HTTP 502", code: 1 };
    if (slow?.test(path)) {
      waiting++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      waiting--;
    }
    const sha = /\/git\/trees\/(\w+)/.exec(path)?.[1];
    if (sha === undefined) {
      const minutes = took[path];
      if (minutes)
        return {
          ok: true as const,
          data: {
            total: minutes.length && 240,
            runs: minutes.map((length, i) => ({
              id: i + 1,
              name: "Validation",
              path: ".github/workflows/validate.yml",
              event: "push",
              status: "completed",
              conclusion: "success",
              created_at: "2026-12-09T10:00:00Z",
              updated_at: new Date(Date.UTC(2026, 11, 9, 10, length)).toISOString(),
              head_branch: "main",
              head_sha: HEAD,
              display_title: "Merge pull request #4",
              html_url: `https://github.com/${REPO}/actions/runs/${i + 1}`,
              run_attempt: 1,
            })),
          } as T,
        };
      const page = Number(/&page=(\d+)/.exec(path)?.[1] ?? 1);
      const ids = path.includes("created=") ? listed.ids.slice((page - 1) * 100, page * 100) : [];
      const runs = ids.map((id) => ({
        id,
        name: "Validation",
        path: ".github/workflows/validate.yml",
        event: "push",
        status: "completed",
        conclusion: "success",
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
        head_branch: "main",
        head_sha: HEAD,
        html_url: `https://github.com/${REPO}/actions/runs/${id}`,
        run_attempt: 1,
      }));
      return { ok: true as const, data: { total: ids.length ? listed.total : 0, runs } as T };
    }
    expect(args[3]).toContain('[.path, .mode + " " + .sha]');
    if (trees[sha]?.fail) return { ok: false as const, error: "HTTP 502", code: 1 };
    const tree = sha === T ? template : sha === HEAD ? head : base;
    return {
      ok: true as const,
      data: { truncated: trees[sha]?.truncated ?? false, blobs: Object.entries(tree) } as T,
    };
  },
  async runText(_cmd: string, args: string[]) {
    calls.push("graphql");
    const repo = /name: "([^"]+)"/.exec(args.join(" "))?.[1];
    const nodes =
      `Azure/${repo}` === REPO
        ? [
            {
              number: 4,
              url: `https://github.com/${REPO}/pull/4`,
              state: "OPEN",
              updatedAt: now.toISOString(),
              baseRefName: "main",
              headRefName: "template-sync/a",
              headRefOid: HEAD,
              changedFiles: 5,
              additions: 9,
              deletions: 5,
              mergeStateStatus: mergeState,
              isDraft: false,
              reviewDecision: "REVIEW_REQUIRED",
              autoMergeRequest: null,
              reviewThreads: {
                totalCount: 102,
                nodes: [{ isResolved: true }, { isResolved: false }],
              },
              reviews: {
                nodes: [
                  {
                    state: "APPROVED",
                    submittedAt: "2026-12-10T16:00:00Z",
                    author: { login: "octocat" },
                    commit: { oid: HEAD },
                  },
                ],
              },
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: pushed,
                      committedDate: "2026-12-10T11:00:00Z",
                      file: { object: { text: `${T}\n` } },
                    },
                  },
                ],
              },
            },
          ]
        : [];
    const main = required(facts.github.data?.repos[`Azure/${repo}`]?.head).sha;
    return {
      ok: true as const,
      exitCode: 0,
      data: JSON.stringify({
        data: {
          fork: {
            nameWithOwner: `Azure/${repo}`,
            main: { target: { oid: main } },
            pulls: { nodes },
          },
          [BUDGET_KEY]: { cost: 1, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" },
        },
      }),
    };
  },
};

let made: Awaited<ReturnType<typeof readRolloutPage>>;
async function read() {
  const ctx = createContext({
    fleet: fleetOf([{ id: "file", repo: REPO, upstream: "osdu/file" }]),
    clock: { now: () => now },
  });
  made = await readRolloutPage({
    ctx,
    exec,
    facts,
    cache: emptyCache(),
    clock: ctx.clock,
    force: false,
    reads: { github: githubEvidence(facts), template: templateEvidence(facts) },
  });
  return required(facts.rolloutPage);
}
const pull = async () => (await read()).forks[REPO]?.pulls[0];

describe("exactly the template", () => {
  test("the whole change and nothing else, each file where Sync Template puts it", async () => {
    expect((await pull())?.exact).toEqual({
      base: facts.github.data?.repos[REPO]?.head?.sha,
      differs: [],
    });
    expect(factsSchema.safeParse(facts).error).toBeUndefined();
  });

  test.each<[string, (tree: Tree) => void, string]>([
    [
      "a marker that is not a plain file",
      (tree) => {
        tree[MARKER] = "100755 new-marker";
      },
      MARKER,
    ],
    [
      "a changed mode",
      (tree) => {
        tree[ACTION] = "100644 action-new";
      },
      ACTION,
    ],
    [
      "changed content",
      (tree) => {
        tree[ACTION] = "100755 other";
      },
      ACTION,
    ],
    [
      "an extra file",
      (tree) => {
        tree["src/Extra.java"] = "100644 extra";
      },
      "src/Extra.java",
    ],
    [
      "another file changed",
      (tree) => {
        tree["pom.xml"] = "100644 pom2";
      },
      "pom.xml",
    ],
    [
      "a file removed that the template kept",
      (tree) => {
        delete tree["pom.xml"];
      },
      "pom.xml",
    ],
    [
      "a file the template dropped, still there",
      (tree) => {
        tree[".github/actions/retired/action.yml"] = "100644 retired";
      },
      ".github/actions/retired/action.yml",
    ],
    [
      "a missing file",
      (tree) => {
        tree[ACTION] = base[ACTION] ?? "";
      },
      ACTION,
    ],
    [
      "a moved workflow left as it was",
      (tree) => {
        tree[FLOW] = "100644 flow-old";
      },
      FLOW,
    ],
    [
      "a moved workflow taken from the wrong path",
      (tree) => {
        tree[FLOW] = "100644 osdu-spi-own";
      },
      FLOW,
    ],
    [
      "a workflow left at the path it moves from",
      (tree) => {
        tree[".github/template-workflows/dev-ci.yml"] = "100644 flow-new";
      },
      ".github/template-workflows/dev-ci.yml",
    ],
    [
      "no marker",
      (tree) => {
        delete tree[MARKER];
      },
      MARKER,
    ],
  ])("Different: %s", async (_name, change, path) => {
    change(head);
    expect((await pull())?.exact?.differs).toEqual([path]);
  });

  test("a file rendered for this fork is not proved the template's", async () => {
    Object.assign(required(facts.template.data?.syncs?.[REPO]), { codeowners: true });
    head[".github/CODEOWNERS"] = "100644 planted";
    expect((await pull())?.exact?.differs).toEqual([".github/CODEOWNERS"]);
  });

  test("a new sync-config takes everything it lists", async () => {
    required(facts.template.data?.syncs?.[REPO]).paths = [".github/sync-config.json"];
    head["build/entry.sh"] = "100644 entry";
    expect((await pull())?.exact?.differs).toEqual(["build/entry.sh"]);
  });

  test("osdu-spi's tree not read proves nothing, and is asked again", async () => {
    trees[T] = { fail: true };
    expect((await pull())?.exact).toBeUndefined();
    trees = {};
    expect((await pull())?.exact?.differs).toEqual([]);
  });

  test.each(["paths", "codeowners", "notice", "dependabot"] as const)(
    "an expected change whose %s was not read proves nothing",
    async (part) => {
      delete required(facts.template.data?.syncs?.[REPO])[part];
      expect((await pull())?.exact).toBeUndefined();
    },
  );

  test("an expected change that was not read whole proves nothing", async () => {
    required(facts.template.data?.syncs?.[REPO]).pathRead = "cut";
    expect((await pull())?.exact).toBeUndefined();
  });

  test.each([
    ["cut", { truncated: true }],
    ["failed", { fail: true }],
  ])(
    "a fork's tree read %s leaves the fork not read, since when, and keeps its last row",
    async (_name, reply) => {
      await read();
      const kept = facts.rolloutPage?.forks[REPO];
      now = new Date(LIVE_NOW.getTime() + 60_000);
      const row = required(kept?.pulls[0]);
      delete row.exact;
      trees[HEAD] = reply;
      const page = await read();
      expect(page.failing).toEqual({ [REPO]: now.toISOString() });
      expect(made).toEqual([
        expect.objectContaining({ source: REPO, failure: expect.any(String) }),
      ]);
      expect(page.forks[REPO]).toBe(kept);
      const since = now.toISOString();
      now = new Date(LIVE_NOW.getTime() + 120_000);
      expect((await read()).failing).toEqual({ [REPO]: since });
      trees = {};
      expect((await read()).failing).toBeUndefined();
    },
  );
});

test("a proved pull request's trees are read once for its head and main", async () => {
  await read();
  calls = [];
  expect((await pull())?.exact?.differs).toEqual([]);
  expect(calls.filter((path) => path.includes("/git/trees/"))).toEqual([]);
});

test("a head that moved during the read leaves the fork not read", async () => {
  pushed = "a".repeat(40);
  const page = await read();
  expect(page.failing).toEqual({ [REPO]: LIVE_NOW.toISOString() });
  expect(page.forks[REPO]).toBeUndefined();
});

test("each review's commit, login and time; threads past the page count as open; since when GitHub does not know", async () => {
  mergeState = "UNKNOWN";
  const first = await pull();
  expect(first).toMatchObject({
    openThreads: 101,
    autoMerge: false,
    unknownSince: LIVE_NOW.toISOString(),
    marker: T,
    decision: "REVIEW_REQUIRED",
    reviews: [{ headSha: HEAD, state: "APPROVED", at: "2026-12-10T16:00:00Z", by: "octocat" }],
  });
  now = new Date(LIVE_NOW.getTime() + 60_000);
  expect((await pull())?.unknownSince).toBe(LIVE_NOW.toISOString());
  mergeState = "BLOCKED";
  expect((await pull())?.unknownSince).toBeUndefined();
});

describe("runs since the commit", () => {
  const ids = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

  test("a list past one page is read whole", async () => {
    listed = { total: 101, ids: ids(101) };
    const row = (await read()).forks[REPO];
    expect([row?.sync.length, row?.validation.length]).toEqual([101, 101]);
  });

  test("a list never read whole leaves the fork not read", async () => {
    listed = { total: 900, ids: ids(900) };
    const page = await read();
    expect(page.failing).toEqual({ [REPO]: LIVE_NOW.toISOString() });
    expect(page.forks[REPO]).toBeUndefined();
  });
});

describe("usual times", () => {
  const successful = (workflow: string, event = "") =>
    `repos/${REPO}/actions/workflows/${workflow}/runs?status=success${event}&per_page=10`;
  const SYNC = successful("sync-template.yml");
  const CHECKS = successful("validate.yml", "&event=pull_request");
  const MAIN = successful("validate.yml", "&branch=main&event=push");
  const MINUTE = 60_000;
  const ten = (length: number, outlier: number) => [...Array(9).fill(length), outlier];

  test("each step's is the median of its last ten successful runs", async () => {
    took = {
      [SYNC]: ten(2, 90),
      [CHECKS]: ten(31, 1),
      [MAIN]: [50, 44, 41, 0, 47, 0, 0, 0, 0, 300],
    };
    expect((await read()).usual?.[REPO]).toEqual({
      at: LIVE_NOW.toISOString(),
      sync: 2 * MINUTE,
      checks: 31 * MINUTE,
      main: 47 * MINUTE,
    });
    expect(calls.filter((path) => path.includes("status=success"))).toEqual([SYNC, CHECKS, MAIN]);
  });

  test("a step with no successful run yet has none", async () => {
    took = { [SYNC]: ten(2, 2), [CHECKS]: [], [MAIN]: ten(44, 44) };
    const usual = (await read()).usual?.[REPO];
    expect(usual).toEqual({ at: usual?.at, sync: 2 * MINUTE, main: 44 * MINUTE });
  });

  test("a list cut short keeps the last times", async () => {
    took = { [SYNC]: ten(2, 2), [CHECKS]: [31], [MAIN]: ten(44, 44) };
    const page = await read();
    expect(page.usual?.[REPO]).toBeUndefined();
    const last = { at: "2026-12-01T00:00:00.000Z", sync: 3 * MINUTE };
    facts.rolloutPage = { ...page, usual: { [REPO]: last } };
    expect((await read()).usual?.[REPO]).toEqual(last);
  });
});

test("a Done fork is read again once the sweep shows a newer attempt or run on main, or one of its own still ran", async () => {
  await read();
  const page = required(facts.rolloutPage);
  const row = required(page.forks[REPO]);
  const fact = required(facts.github.data?.repos[REPO]);
  const run = {
    id: 7,
    name: "Validation",
    path: ".github/workflows/validate.yml",
    event: "push",
    status: "completed",
    conclusion: "success",
    createdAt: LIVE_NOW.toISOString(),
    updatedAt: LIVE_NOW.toISOString(),
    branch: "main",
    sha: HEAD,
    title: "run",
    url: `https://github.com/${REPO}/actions/runs/7`,
    attempt: 1,
  };
  const pulls = row.pulls.map((one) => ({
    ...one,
    state: "MERGED",
    mergedAt: run.createdAt,
    mergeSha: HEAD,
  }));
  const settled = { ...row, pulls, validation: [run] };
  Object.assign(fact, { marker: T, prs: [] });
  const swept = required(facts.runs.data?.[REPO]);
  const reads = async (main: (typeof run)[], own = settled) => {
    swept.main = main;
    facts.rolloutPage = { ...page, forks: { [REPO]: own } };
    calls = [];
    await read();
    return calls.length > 0;
  };
  expect(await reads([run])).toBe(false);
  expect(await reads([{ ...run, attempt: 2, status: "in_progress" }])).toBe(true);
  const later = new Date(LIVE_NOW.getTime() + 1000).toISOString();
  expect(await reads([{ ...run, id: 8, createdAt: later }, run])).toBe(true);
  const running = { ...run, id: 9, status: "in_progress" };
  expect(await reads([run], { ...settled, validation: [run, running] })).toBe(true);
});

test("a duration read that fails is on the record", async () => {
  failing = /status=success/;
  await read();
  expect(made?.filter(({ failure }) => failure !== undefined)).toEqual([
    expect.objectContaining({ source: REPO, object: "rollout-durations" }),
  ]);
});

test("a fork that fails is not left with reads still running", async () => {
  failing = /sync-template\.yml/;
  slow = /validate\.yml/;
  await read();
  expect(waiting).toBe(0);
});

test("a settled fork asks nothing and makes no record", async () => {
  await read();
  const page = required(facts.rolloutPage);
  const row = required(page.forks[REPO]);
  const pulls = row.pulls.map((one) => ({
    ...one,
    state: "MERGED",
    mergedAt: LIVE_NOW.toISOString(),
    mergeSha: HEAD,
  }));
  const run = {
    id: 7,
    name: "Validation",
    path: ".github/workflows/validate.yml",
    event: "push",
    status: "completed",
    conclusion: "success",
    createdAt: LIVE_NOW.toISOString(),
    updatedAt: LIVE_NOW.toISOString(),
    branch: "main",
    sha: HEAD,
    title: "run",
    url: `https://github.com/${REPO}/actions/runs/7`,
    attempt: 1,
  };
  Object.assign(required(facts.github.data?.repos[REPO]), { marker: T, prs: [] });
  required(facts.runs.data?.[REPO]).main = [run];
  facts.rolloutPage = { ...page, forks: { [REPO]: { ...row, pulls, validation: [run] } } };
  calls = [];
  await read();
  expect([calls, made]).toEqual([[], undefined]);
});
