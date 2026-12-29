// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { readJob } from "../packages/core/src/collect/lifecycle.js";
import { readMainRepair } from "../packages/core/src/collect/main-repair.js";
import { emptyRadarState, readRadar } from "../packages/core/src/collect/radar.js";
import { ReleaseReader } from "../packages/core/src/collect/releases.js";
import { readRolloutPage } from "../packages/core/src/collect/rollout-page.js";
import { readForkRuns, readRun } from "../packages/core/src/collect/runs.js";
import { readTemplate } from "../packages/core/src/collect/template.js";
import { readUpstream } from "../packages/core/src/collect/upstream.js";
import { fleetOf } from "../packages/core/src/config.js";
import { createContext } from "../packages/core/src/context.js";
import type { ReadRecord } from "../packages/core/src/evidence/index.js";
import type { Exec } from "../packages/core/src/exec/port.js";
import { RecordingExec } from "../packages/core/src/exec/recording.js";
import type { Facts } from "../packages/core/src/facts.js";
import { factsSchema } from "../packages/core/src/facts-schema.js";
import { BUDGET_KEY, Gh, Glab } from "../packages/core/src/forge.js";
import { createSweeper } from "../packages/core/src/sweep/areas.js";
import { emptyCache } from "../packages/core/src/sweep/cache.js";
import { classify } from "./audit-exec-log.js";

const CORE = join(import.meta.dirname, "..", "packages", "core", "src");
const REPO = "Azure/osdu-spi-file";
const NOW = new Date("2026-12-10T17:05:00.000Z");
const AT = NOW.toISOString();
const FIXTURES = join(CORE, "..", "test", "fixtures");
const repair = JSON.parse(readFileSync(join(FIXTURES, "file-main-repair.json"), "utf8"));
// core's tests are a type-checking project of their own, which this one cannot import from by name.
const LIVE: string = "../packages/core/test/live-template.js";
const {
  capturedLiveFacts,
  githubEvidence,
  liveCollectorExec,
  required,
  templateBase,
  templateEvidence,
} = (await import(LIVE)) as {
  capturedLiveFacts: () => Facts;
  githubEvidence: (facts: Facts) => ReadRecord[];
  templateBase: (facts: Facts) => { sha: string } | undefined;
  templateEvidence: (facts: Facts) => ReadRecord[];
  liveCollectorExec: (facts: Facts) => Exec;
  required: <T>(value: T | undefined) => T;
};
const sha = (digit: string) => digit.repeat(40);
const base64 = (text: string) => ({
  encoding: "base64",
  content: Buffer.from(text).toString("base64"),
});

/** A tag git allows that a path and a document must each hold as it is. */
const TAG = "release/v1.0.0+build.2";

/** The functions no sweep runs: a rollout's reads, and what the host asks of an open page. */
const NOT_SWEPT = [
  "collect/filters.ts readTree",
  "collect/github-read.ts readMergePull",
  "collect/github-read.ts readRolloutFork",
  "collect/github-read.ts readRolloutTemplateMain",
  "collect/lifecycle.ts pollRun",
  "collect/template-active-runs.ts readTemplateActiveRuns",
  "collect/template-dispatch-runs.ts read",
];
const CALL =
  /\b(?:(?:gh|glab)\.(?:rest|restAll|pages|text|graphql)|exec\.run(?:JSON|Text))\b *[<(]/;

/** The files every read passes through on its way to a CLI. */
const PORTS = /^(?:forge\.ts|sweep\/sweeper\.ts|exec\/.*)$/;

const sites = new Set<string>();
const refused = new Set<string>();
/** The forges core read through, each over the stand-in it was given. */
const forges = new Set<Gh | Glab>();

function reached() {
  const frame = (new Error().stack ?? "")
    .split("\n")
    .map((line) => /packages\/core\/src\/([\w/.-]+\.ts):(\d+)/.exec(line))
    .find((match) => match && !PORTS.test(match[1] ?? ""));
  if (frame) sites.add(`${frame[1]}:${frame[2]}`);
}

const run = (id: number) => ({
  id,
  name: "Validation",
  path: ".github/workflows/validate.yml",
  event: "push",
  status: "completed",
  conclusion: "failure",
  created_at: AT,
  updated_at: AT,
  head_branch: "main",
  head_sha: sha("a"),
  display_title: "a change",
  html_url: "https://github.com/run",
  run_attempt: 1,
});
const serviceRun = (attempt: number) => ({
  id: 9,
  workflowId: 31,
  name: "Validation",
  path: ".github/workflows/validate.yml",
  branch: "main",
  attempt,
  status: "completed",
  conclusion: "failure",
  createdAt: AT,
  url: "https://github.com/run",
  event: "push",
});
const job = {
  id: 5,
  name: "Java Build",
  status: "completed",
  conclusion: "failure",
  started_at: AT,
  completed_at: AT,
  html_url: "https://github.com/job",
  run_attempt: 1,
  steps: [],
};
const mergeRequest = {
  iid: 7,
  title: "a change",
  created_at: AT,
  updated_at: AT,
  sha: sha("b"),
  web_url: "https://gitlab/mr/7",
};
const port = {
  number: 3,
  url: "https://github.com/pull/3",
  bodyText: "",
  commits: { totalCount: 200, pageInfo: { hasNextPage: true }, nodes: [] },
};
const search = (issueCount: number, hasNextPage: boolean) => ({
  issueCount,
  nodes: [port],
  pageInfo: { hasNextPage, endCursor: "next" },
});

/** The first answer whose pattern the path or document matches; a string is stdout as it is. */
const ANSWERS: [RegExp, unknown][] = [
  [
    /stack: repository/,
    {
      stack: { object: { text: `forks:\n  - service: file\n    repo: ${REPO}\n` } },
      template: { object: null },
    },
  ],
  [/port_o0: search/, { port_o0: search(2, true), port_m0: search(1, false) }],
  [/port_page: search/, { port_page: search(2, false) }],
  [/pom0: repository/, { pom0: { root: { oid: sha("c") }, azure: { oid: sha("d") } } }],
  [/createdAt \}/, { r0: { createdAt: AT } }],
  [/ p0: object/, { repository: { p0: { text: "<project/>" } } }],
  [/rootRef/, { data: { p0: { repository: { rootRef: "master" } } } }],
  [
    /mergeRequests\(state: merged/,
    { data: { p0: { mergeRequests: { nodes: [], pageInfo: { hasNextPage: false } } } } },
  ],
  [/SYNC_LAST_EVALUATED_SHA$/, { value: `${sha("e")}:v1` }],
  [/actions\/variables\?/, { total_count: 0, variables: [] }],
  [/(?:sync|cascade)\.yml\/runs|status=action_required/, { total: 1, runs: [run(1)] }],
  [/env-refresh\.yml\/runs/, { total: 1, runs: [run(2)] }],
  [/\/runs\?per_page=60&created=[^&]+$/, { total: 1, runs: [serviceRun(2)] }],
  [/\/workflows\/31\/runs/, { total: 1, runs: [serviceRun(2)] }],
  [
    /\/workflows\?/,
    {
      total: 1,
      workflows: [
        { id: 31, name: "Validation", path: ".github/workflows/validate.yml", state: "active" },
      ],
    },
  ],
  [/\/workflows\/[a-z-]+\.yml\/runs/, { total: 0, runs: [] }],
  [/\/attempts\/1$/, serviceRun(1)],
  [/\/jobs\?/, { total: 1, jobs: [job] }],
  [/\/jobs\/5$/, job],
  [/\/jobs\/5\/logs$/, "a log"],
  [/\/annotations\?/, ""],
  [/\/actions\/runs\/1$/, run(1)],
  [/contents\/ops\//, { text: "stackVersion: v1.0.0" }],
  [
    /\/pulls\?/,
    JSON.stringify({
      number: 4,
      title: "a change",
      url: "u",
      author: "a",
      association: "NONE",
      draft: false,
      sha: sha("a"),
    }),
  ],
  [/\/pulls\/4\/files/, JSON.stringify({ path: "a.txt", additions: 1, deletions: 0 })],
  [/\/pulls\/4$/, { changed: 1, additions: 1, deletions: 0, sha: sha("a") }],
  [/\/pulls\/3\/commits/, '"a change"'],
  [/\/pulls\/\d+$/, { state: "open", sha: sha("f"), body: "" }],
  [/\/releases\?/, JSON.stringify({ tag: TAG, at: AT, body: "" })],
  [/matching-refs/, JSON.stringify({ tag: TAG, sha: sha("a") })],
  [/git\/trees/, { paths: [], truncated: false }],
  [/git\/blobs/, base64("<project/>")],
  [
    /upstream-filter\.yml$/,
    { sha: sha("a"), ...base64("top_level:\n  provider/file-azure: fork-owned\n") },
  ],
  [/repository\/branches/, { commit: { id: sha("b"), committed_date: AT } }],
  [
    /repository\/compare/,
    { commits: [{ id: sha("b"), title: "a change", created_at: AT, web_url: "u" }] },
  ],
  [/repository\/files/, base64("<project/>")],
  [/repository\/tags/, [{ name: TAG }]],
  [/merge_requests\?/, [mergeRequest]],
  [/\/diffs\?/, [{ old_path: "pom.xml", new_path: "pom.xml", collapsed: true }]],
  [/\/changes\?/, { sha: sha("b"), changes: [] }],
  [/\/diff\?|\/issues\?/, []],
  [/alerts\?/, ""],
];

/** Classifies every call before a stand-in answers it: each one core is given goes through this. */
const checked = (answers: Exec): Exec => {
  const check = (cmd: string, args: string[]) => {
    reached();
    const call = classify(cmd, args);
    if ("refused" in call) refused.add(`${call.refused}: ${call.detail}`);
  };
  return {
    runText: (cmd, args, options) => {
      check(cmd, args);
      return answers.runText(cmd, args, options);
    },
    runJSON: (cmd, args, options) => {
      check(cmd, args);
      return answers.runJSON(cmd, args, options);
    },
  };
};

const recording = new RecordingExec(
  async (cmd, args) => {
    const asked = args.find((arg) => /^(?:query=|repos\/|projects\/|groups\/)/.test(arg)) ?? "";
    const answer = ANSWERS.find(([pattern]) => pattern.test(asked))?.[1];
    const github = cmd === "gh" && asked.startsWith("query=");
    if (answer === undefined && !github)
      return { stdout: "", stderr: `no answer: ${asked}`, exit: 1 };
    const budget = { [BUDGET_KEY]: { cost: 1, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" } };
    const body = github ? { data: { ...(answer as object), ...budget } } : answer;
    return { stdout: typeof body === "string" ? body : JSON.stringify(body), stderr: "", exit: 0 };
  },
  () => {},
);
const exec = checked(recording);

beforeAll(() => {
  for (const [of, names] of [
    [Gh.prototype, ["rest", "pages", "text", "graphql"]],
    [Glab.prototype, ["rest", "restAll", "graphql"]],
  ] as const)
    for (const name of names) {
      const methods = of as unknown as Record<string, (...args: unknown[]) => unknown>;
      const send = methods[name] as (...args: unknown[]) => unknown;
      vi.spyOn(methods, name).mockImplementation(function (this: Gh | Glab, ...args: unknown[]) {
        reached();
        forges.add(this);
        return send.apply(this, args);
      });
    }
});
afterAll(() => {
  vi.restoreAllMocks();
});

const service = {
  id: "file",
  repo: REPO,
  upstream: "osdu/platform/system/file",
  seeded: "2026-10-01",
};
const contextAt = (now: Date) =>
  createContext({ fleet: fleetOf([service]), clock: { now: () => now } });

/** The template's reads, of a fork with an open template pull request, a merged one and a release. */
async function template() {
  const facts = capturedLiveFacts();
  const repos = required(facts.github.data).repos;
  const fork = required(repos[REPO]);
  const pr = required(fork.prs[0]);
  pr.headSha = sha("f");
  fork.release = { tag: TAG, at: AT, url: "u" };
  fork.pastPrs = [
    {
      number: 1,
      title: "chore: sync template",
      url: "u",
      head: "template-sync/a",
      base: "main",
      createdAt: AT,
      mergedAt: AT,
      mergeSha: sha("d"),
    },
  ];
  const validate = readFileSync(join(FIXTURES, "validation", "validate-1210.yml"), "utf8");
  const live = liveCollectorExec(facts);
  const commit = (id: string) => ({
    sha: id,
    parents: [sha("1")],
    message: "a change",
    date: AT,
    url: "u",
  });
  const answering: Exec = {
    runText: (cmd, args, options) => live.runText(cmd, args, options),
    runJSON: async <T>(cmd: string, args: string[], options?: object) => {
      const path = args[1] ?? "";
      const own = path.startsWith(`repos/${REPO}/`);
      const answers: [boolean, unknown][] = [
        [path.includes("/git/ref/tags/"), { sha: sha("2"), type: "tag" }],
        [path.includes("/git/tags/"), { sha: sha("3"), type: "commit" }],
        [path.includes("/.template-sync-commit?"), { text: required(fork.marker) }],
        [path.includes("/validate.yml?"), { text: validate }],
        [path.endsWith(`/commits/${sha("d")}`), { parents: [], files: [] }],
        [path.includes("/CODEOWNERS?"), { text: "* @Azure/owners" }],
        [path.startsWith("orgs/"), { state: "active" }],
        [path.includes("/actions/variables?"), { total_count: 0, variables: [] }],
        [path.includes("/upstream-filter.yml?") || path.includes("dependabot.yml?"), { text: "" }],
        [
          path.includes("/git/trees/") && args.length > 2,
          {
            truncated: false,
            paths: own
              ? [
                  ".github/upstream-filter.yml",
                  ".github/actions/upstream-filter/fork_resources.py",
                  ".github/dependabot.yml",
                ]
              : [".github/fork-resources/dependabot.yml"],
          },
        ],
        [
          path.includes(`${required(fork.marker)}...`) && path.includes("&page="),
          {
            status: "ahead",
            ahead_by: 101,
            behind_by: 0,
            total_commits: 101,
            files: [],
            base_commit: commit(sha("4")),
            commits: [commit(sha("5"))],
          },
        ],
      ];
      const answer = answers.find(([matches]) => matches);
      return answer
        ? { ok: true as const, data: answer[1] as T }
        : live.runJSON<T>(cmd, args, options);
    },
  };
  await readTemplate(contextAt(NOW), new Gh(checked(answering)), repos);
}

/** What the rollout page reads beside the sweep, of a fork with an open template pull request. */
async function rolloutPage() {
  const facts = capturedLiveFacts();
  const fork = required(facts.github.data?.repos[REPO]);
  const head = sha("f");
  const main = required(fork.head).sha;
  const target = required(templateBase(facts)).sha;
  const runs = { total: 1, runs: [run(1)] };
  const pull = {
    number: 4,
    url: "u",
    state: "OPEN",
    updatedAt: NOW.toISOString(),
    baseRefName: "main",
    headRefName: "template-sync/a",
    headRefOid: head,
    changedFiles: 1,
    additions: 1,
    deletions: 0,
    mergeStateStatus: "BLOCKED",
    isDraft: false,
    reviewThreads: { totalCount: 0, nodes: [] },
    reviews: { nodes: [] },
    commits: {
      nodes: [{ commit: { oid: head, committedDate: AT, file: { object: { text: target } } } }],
    },
  };
  const page = {
    fork: { nameWithOwner: REPO, main: { target: { oid: main } }, pulls: { nodes: [pull] } },
  };
  const answering: Exec = {
    runJSON: async <T>(_cmd: string, args: string[]) => ({
      ok: true as const,
      data: ((args[1] ?? "").includes("/git/trees/")
        ? { truncated: false, blobs: [["a.txt", "100644 a"]] }
        : runs) as T,
    }),
    runText: async () => ({
      ok: true as const,
      data: JSON.stringify({
        data: {
          ...page,
          [BUDGET_KEY]: { cost: 1, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" },
        },
      }),
      exitCode: 0,
    }),
  };
  await readRolloutPage({
    ctx: contextAt(NOW),
    exec: checked(answering),
    facts,
    cache: emptyCache(),
    reads: { github: githubEvidence(facts), template: templateEvidence(facts) },
    clock: { now: () => NOW },
    force: false,
  });
  expect(facts.rolloutPage?.failing).toBeUndefined();
  expect(facts.rolloutPage?.forks[REPO]?.pulls[0]?.exact).toEqual({
    base: main,
    differs: [".github/.template-sync-commit"],
  });
}

/** The proof that a later push repaired a red template merge, from the capture of one. */
async function mainRepair() {
  const facts: Facts = capturedLiveFacts();
  const fork = required(facts.github.data?.repos[REPO]);
  fork.marker = Buffer.from(repair.marker.content, "base64").toString("utf8").trim();
  fork.head = { sha: repair.head.sha, at: repair.merge.at };
  fork.prs = [];
  fork.pastPrs = [
    {
      number: 59,
      title: "chore(template-sync): sync",
      url: "u",
      head: "template-sync/a",
      base: "main",
      createdAt: repair.merge.at,
      updatedAt: repair.merge.at,
      mergedAt: repair.merge.at,
      mergeSha: repair.merge.sha,
    },
  ];
  const answers: [RegExp, unknown][] = [
    [/validate\.yml\/runs/, repair.runs],
    [/\/runs\?/, { total: 0, runs: [] }],
    [/\/compare\//, repair.comparison],
    [/\/jobs\?/, repair.jobs],
    [/\.template-sync-commit/, repair.marker],
    [/\/commits\/main/, repair.head],
  ];
  const answering: Exec = {
    runJSON: async <T>(_cmd: string, args: string[]) => {
      const data = answers.find(([pattern]) => pattern.test(args[1] ?? ""))?.[1];
      return { ok: true as const, data: data as T };
    },
    runText: async () => ({ ok: false as const, error: "no text read", code: 1 }),
  };
  const gh = new Gh(checked(answering));
  const ctx = contextAt(new Date("2026-10-20T21:02:00Z"));
  const listed = await readForkRuns(gh, ctx);
  const read = await readMainRepair(
    gh,
    ctx,
    REPO,
    required(listed.data[REPO]),
    required(listed.reads[0]),
    facts.github,
    [{ source: "github", object: REPO, observedAt: AT, completeness: { kind: "complete" } }],
  );
  expect(read.proof).toBeDefined();
}

/** A whole sweep of the small fleet, and the reads that follow only from what one finds. */
async function sweep() {
  const ctx = contextAt(NOW);
  const gh = new Gh(exec);
  const glab = new Glab(exec);
  const repos = required(capturedLiveFacts().github.data).repos;
  const fork = required(repos[REPO]);
  fork.upstreamSha = { sha: sha("9"), at: AT };
  const pr = { ...required(fork.prs[0]), head: "release-please--branches--main" };
  const persist = { load: async () => undefined, save: async () => {} };
  await createSweeper({ ctx, exec, persist, factsSchema }).sweep({ force: true });
  await readRun(gh, ctx, REPO, 1);
  await readJob(gh, undefined, REPO, 5, "Java Build", ctx);
  const upstream = await readUpstream(glab, repos, {}, ctx);
  await readRadar(gh, glab, upstream.upstream, emptyRadarState(), ctx, upstream.reads);
  await new ReleaseReader(gh, persist, ctx).read({
    force: true,
    openPrs: { [REPO]: { ...fork, prs: [pr] } },
  });
}

/** Every line of core that asks a forge for something, but those of functions no sweep runs. */
function sweptSites(): string[] {
  const names = readdirSync(CORE, { recursive: true, encoding: "utf8" })
    .map((name) => name.replaceAll("\\", "/"))
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .filter((name) => !PORTS.test(name));
  return names.flatMap((name) => {
    let within = "";
    return readFileSync(join(CORE, name), "utf8")
      .split("\n")
      .flatMap((line, i) => {
        within = /^(?:export )?(?:async )?function (\w+)/.exec(line)?.[1] ?? within;
        const swept = CALL.test(line) && !NOT_SWEPT.includes(`${name} ${within}`);
        return swept ? [`${name}:${i + 1}`] : [];
      });
  });
}

test("every read core's sweep sends is on the allowlist", async () => {
  await Promise.all([template(), rolloutPage(), mainRepair(), sweep()]);

  expect([...refused]).toEqual([]);
  expect(sweptSites().filter((site) => !sites.has(site))).toEqual([]);

  const unlisted = [...forges].flatMap((forge, i) => {
    const [json, text] = [`repos/acme/widgets/hooks/${i}`, `repos/acme/widgets/keys/${i}`];
    return forge instanceof Gh
      ? [
          { path: json, read: forge.rest(json) },
          { path: text, read: forge.text(text) },
        ]
      : [{ path: json, read: forge.rest(json) }];
  });
  await Promise.allSettled(unlisted.map(({ read }) => read));
  const caught = [...refused].map((call) => call.split(" ").at(-1));
  expect(caught.sort()).toEqual(unlisted.map(({ path }) => path).sort());
});
