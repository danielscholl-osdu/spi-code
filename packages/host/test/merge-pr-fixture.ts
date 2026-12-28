// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { PhaseStartCard, RolloutNotice } from "@spi-code/contracts";
import {
  AUTOMATION_APP,
  createContext,
  type Exec,
  type ExecOptions,
  emptyCache,
  fleetOf,
  Gh,
  type GithubLists,
  githubListKey,
  type PrFact,
  parseGithub,
  type ReadRecord,
  type RepoFact,
  type RolloutFork,
  readGithub,
  readRolloutScope,
  readTemplateMergeProof,
  TEMPLATE_REPO,
  templateProofKey,
} from "@spi-code/core";
import { ThreadEngine } from "@spi-code/threads";
import { afterEach, beforeEach, expect, vi } from "vitest";
import rolloutCapture from "../../core/test/fixtures/rollout-fork-missing-marker.json" with {
  type: "json",
};
import { fakeForge, type Reply } from "../src/cards/fixtures/fake-forge.mjs";
import { replyTo, rightSignin } from "../src/cards/fixtures/merge-pr-gh.mjs";
import { type PhaseEvidence, phaseEvidence } from "../src/cards/phase-evidence.js";
import { PhaseRunner } from "../src/cards/phase-runner.js";
import { type PhaseLine, PhaseStore } from "../src/cards/phase-store.js";
import { CardStore } from "../src/cards/store.js";
import { readSyncMode } from "../src/cards/sync-template-bindings.js";
import { HostExec } from "../src/exec/host-exec.js";
import type { SendExec } from "../src/exec/send-credential.js";
import { ScopeRegistry } from "../src/scopes/registry.js";
import { migrate } from "../src/store/migrations.js";
import { openStore } from "../src/store/open.js";
import type { SavedSweep } from "../src/threads/context/sweep.js";
import { openThreadHost } from "../src/threads/wiring.js";
import { mergePrTool } from "../src/tools/merge-pr.js";
import { sendCredential, sendToken, withSendCredential } from "./send-credential.js";
import { recordedInput, recordedRoot } from "./watch/snapshot-fixture.js";
import { syncTemplateFixture } from "./watch/sync-template-fixture.js";

const gh = fileURLToPath(new URL("../src/cards/fixtures/merge-pr-gh.mjs", import.meta.url));
export const repo = "Azure/osdu-spi-legal";
export const peer = "Azure/osdu-spi-schema";
export const services = [
  { id: "legal", repo, upstream: "osdu/platform/system/legal" },
  { id: "schema", repo: peer, upstream: "osdu/platform/system/schema" },
];
export const account = { id: 26447046, login: "maintainer" };
export const other = "f".repeat(40);
export const tokenRead = "auth token --hostname github.com";
export const mergeSha = "e".repeat(40);
export const checkName = "Validation Summary";
const branch = "main";
export const rules = [
  {
    type: "pull_request",
    parameters: {
      require_code_owner_review: true,
      dismiss_stale_reviews_on_push: true,
      require_last_push_approval: true,
    },
  },
  {
    type: "required_status_checks",
    parameters: {
      strict_required_status_checks_policy: true,
      required_status_checks: [{ context: checkName }],
    },
  },
];
const validation = readFileSync(join(recordedRoot, "validation", "validate-1210.yml"), "utf8");
const forbidden = ["GH_TOKEN", "GITHUB_TOKEN", "SPI_SKIP_GUARD", "ANOTHER_GUARD_BYPASS"];
export const stop = () => {
  throw new Error("This test only uses the card host.");
};

export function need<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Incomplete merge fixture.");
  return value;
}

export const { facts: captured } = recordedInput();
export const snapshot = syncTemplateFixture().sweep.view;
const shape = (repository: RepoFact, pr: PrFact) => ({
  number: pr.number,
  title: pr.title,
  url: pr.url,
  createdAt: pr.createdAt,
  updatedAt: pr.updatedAt,
  state: "OPEN",
  isDraft: false,
  headRefName: pr.head,
  baseRefName: branch,
  headRefOid: pr.headSha,
  baseRefOid: need(repository.head).sha,
  headRepository: { nameWithOwner: repository.repo },
  baseRepository: { nameWithOwner: repository.repo },
  headRef: { target: { file: { object: { text: pr.headMarker } } } },
  isMergeQueueEnabled: false,
  mergeQueueEntry: null,
  author: { __typename: "Bot", login: AUTOMATION_APP },
  mergeStateStatus: "CLEAN",
  reviewDecision: "APPROVED",
  labels: { totalCount: 1, nodes: [{ name: "template-sync" }] },
  commits: {
    nodes: [
      {
        commit: {
          oid: pr.headSha,
          statusCheckRollup: {
            contexts: {
              totalCount: 1,
              nodes: [
                {
                  __typename: "CheckRun",
                  databaseId: 101,
                  name: checkName,
                  status: "COMPLETED",
                  conclusion: "SUCCESS",
                  checkSuite: { workflowRun: { workflow: { name: "Validation" } } },
                },
              ],
            },
          },
        },
      },
    ],
  },
});
export const forks = services.map(({ repo: name }, index) => {
  const repository = need(captured.github.data?.repos[name]);
  const pr = need(repository.prs.find(({ head }) => head.startsWith("template-sync/")));
  return { name, repository, pr, alias: `r_fork${index}` };
});
export const primary = need(forks[0]);
export const { number, headSha } = primary.pr;
export const headMarker = need(primary.pr.headMarker);
export const baseSha = need(primary.repository.head).sha;
export const pullUrl = (name: string, id: number) => `repos/${name}/pulls/${id}`;
export const variableUrl = (name: string) => `repos/${name}/actions/variables?per_page=100&page=1`;
export const url = pullUrl(repo, number);
export const rulesUrl = `repos/${repo}/rules/branches/main?per_page=100&page=1`;
export const reviewsUrl = `${url}/reviews?per_page=100&page=1`;
export const commits = `repos/${repo}/commits/${headSha}`;
export const compareUrl = `repos/${repo}/compare/${baseSha}...${headSha}`;
export const mergeArgv = [
  "pr",
  "merge",
  String(number),
  "-R",
  repo,
  "--merge",
  "--match-head-commit",
  headSha,
];
export const sendKey = mergeArgv.join(" ");
export const ack = `✓ Merged pull request ${repo}#${number} (Sync Template)`;
export const review = (sha: string) => ({
  commit_id: sha,
  state: "APPROVED",
  submitted_at: "2026-12-18T14:13:54Z",
  user: { id: 71 },
  author_association: "OWNER",
});
export const check = (sha: string, app: number, conclusion = "success") => ({
  name: checkName,
  head_sha: sha,
  status: "completed",
  conclusion,
  app: { id: app },
});

/**
 * The test in hand: its folder, what gh answers, the saved sweep the host reads and its cleanup.
 * While `spawnReads` is true, no gh read is answered in this process.
 */
export const world = {
  directory: "",
  forge: "",
  configPath: "",
  replies: {} as Record<string, Reply>,
  saved: undefined as SavedSweep | undefined,
  beforeCommand: undefined as ((args: string[]) => void | Promise<void>) | undefined,
  spawnReads: false,
  /** Every command the host has run, and what was wrong with how it asked for one. */
  hostCalls: [] as { args: string[]; opts: ExecOptions }[],
  faults: [] as string[],
  dispose: undefined as (() => Promise<void>) | undefined,
};
let path: string;
let commandIndex: number;

export function rawPull(name: string, pr: PrFact, base: string) {
  return {
    number: pr.number,
    state: "open",
    auto_merge: null,
    head: { sha: pr.headSha, ref: pr.head, repo: { full_name: name } },
    base: { sha: base, ref: branch, repo: { full_name: name } },
  };
}

export function fixtureFork(
  name: string,
  repository: RepoFact,
  pr: PrFact,
  file = "build/Dockerfile",
) {
  const base = need(repository.head).sha;
  const pull = shape(repository, { ...pr, headMarker });
  const marker = primary.repository.marker;
  const graph = {
    nameWithOwner: name,
    url: repository.url,
    marker: { text: marker },
    defaultBranchRef: { target: { oid: base, committedDate: repository.head?.at } },
    pullRequests: { totalCount: 1, nodes: [pull] },
    issues: { totalCount: 0, nodes: [] },
    pastPrs: { nodes: [] },
    closedIssues: { nodes: [] },
  };
  const root = `repos/${name}`;
  const checks = `${root}/commits/${pr.headSha}`;
  const endpoint = pullUrl(name, pr.number);
  const tree = (sha: string) => ({ truncated: false, tree: [{ path: file, sha, type: "blob" }] });
  return {
    pull,
    graph,
    routes: {
      [endpoint]: { json: rawPull(name, pr, base) },
      [`${root}/compare/${base}...${pr.headSha}`]: {
        json: { merge_base_commit: { sha: base }, files: [{ filename: file, status: "modified" }] },
      },
      [`${root}/git/trees/${base}?recursive=1`]: { json: tree("a".repeat(40)) },
      [`${root}/git/trees/${pr.headSha}?recursive=1`]: { json: tree("b".repeat(40)) },
      [`${root}/rules/branches/main?per_page=100&page=1`]: { json: rules },
      [`${endpoint}/reviews?per_page=100&page=1`]: { json: [review(pr.headSha)] },
      [`${checks}/check-runs?filter=latest&per_page=100&page=1`]: {
        json: { total_count: 1, check_runs: [check(pr.headSha, 101)] },
      },
      [`${checks}/status?per_page=100&page=1`]: {
        json: { sha: pr.headSha, total_count: 0, statuses: [] },
      },
      [`${root}/contents/.github/CODEOWNERS?ref=${base}`]: { json: { text: "* @maintainer" } },
      [`${root}/contents/.github/workflows/validate.yml?ref=${base}`]: {
        json: { text: validation },
      },
      [variableUrl(name)]: { json: { total_count: 0, variables: [] } },
    },
  };
}

const legal = fixtureFork(repo, primary.repository, primary.pr);
export function graphPull(patch: Record<string, unknown>, forkHead = baseSha) {
  const pullRequest = { ...legal.pull, ...patch };
  world.replies.fork = {
    json: {
      data: {
        fork: {
          nameWithOwner: repo,
          main: { target: { oid: forkHead } },
          pullRequest,
        },
      },
    },
  };
  world.replies[primary.alias] = {
    json: {
      data: {
        [primary.alias]: {
          ...legal.graph,
          defaultBranchRef: {
            target: { oid: forkHead, committedDate: primary.repository.head?.at },
          },
          pullRequests: { totalCount: 1, nodes: [pullRequest] },
        },
      },
    },
  };
}

export function setMerged(mergedAt?: string) {
  world.replies.lookup = {
    json: {
      data: {
        repository: {
          nameWithOwner: repo,
          pullRequest: {
            number,
            state: "MERGED",
            headRefOid: headSha,
            mergeQueueEntry: null,
            autoMergeRequest: null,
            mergeCommit: { oid: mergeSha },
          },
        },
      },
    },
  };
  world.replies[url] = {
    json: {
      number,
      state: "closed",
      merged: true,
      ...(mergedAt ? { merged_at: mergedAt } : {}),
      merge_commit_sha: mergeSha,
      merged_by: account,
      base: { repo: { full_name: repo } },
    },
  };
  world.replies[`repos/${repo}/commits/${mergeSha}`] = {
    json: { sha: mergeSha, parents: [{ sha: baseSha }, { sha: headSha }] },
  };
}

/** Registers the hooks that build a new world for each test and remove it. */
export function useMergeFixture({ spawnReads = false } = {}) {
  beforeEach(() => {
    world.directory = realpathSync(mkdtempSync(join(tmpdir(), "spi-merge-send-")));
    world.forge = join(world.directory, "forge");
    path = join(world.directory, "bin");
    world.configPath = join(world.directory, "config.json");
    commandIndex = 0;
    mkdirSync(path);
    mkdirSync(world.forge);
    world.replies = {
      user: { json: account },
      [tokenRead]: { stdout: `${sendToken}\n` },
      [sendKey]: { stderr: `${ack}\n` },
    };
    const templateRepo = need(captured.github.data?.repos[TEMPLATE_REPO]);
    world.replies.r_template = {
      json: {
        data: {
          r_template: {
            nameWithOwner: TEMPLATE_REPO,
            url: templateRepo.url,
            defaultBranchRef: {
              target: { oid: templateRepo.head?.sha, committedDate: templateRepo.head?.at },
            },
            pullRequests: { totalCount: 0, nodes: [] },
            issues: { totalCount: 0, nodes: [] },
            pastPrs: { nodes: [] },
            releases: { nodes: [] },
          },
        },
      },
    };
    for (const { name, repository, pr, alias } of forks) {
      const fixture = fixtureFork(name, repository, pr);
      Object.assign(world.replies, fixture.routes, {
        [alias]: { json: { data: { [alias]: fixture.graph } } },
      });
    }
    graphPull({});
    world.replies.lookup = {
      json: {
        data: {
          repository: {
            nameWithOwner: repo,
            pullRequest: {
              number,
              state: "OPEN",
              headRefOid: headSha,
              mergeQueueEntry: null,
              autoMergeRequest: null,
              mergeCommit: null,
            },
          },
        },
      },
    };
    world.saved = undefined;
    world.beforeCommand = undefined;
    world.spawnReads = spawnReads;
    world.hostCalls = [];
    world.faults = [];
  });

  afterEach(async () => {
    try {
      await world.dispose?.();
    } finally {
      world.dispose = undefined;
      await rm(world.directory, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 250,
      });
    }
    // The host turns a failed read into "not read", so a bad call may change nothing else here.
    expect(world.faults).toEqual([]);
  });
}

const log = () => join(world.directory, "gh.log");
export function writeConfig(waitAtSend = false, file = world.configPath) {
  writeFileSync(
    file,
    JSON.stringify({
      cwd: world.forge,
      log: log(),
      replies: world.replies,
      forbidden,
      token: sendToken,
      waitAtSend,
    }),
  );
}
export function commands() {
  if (!existsSync(log())) return [];
  return readFileSync(log(), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}
export const sends = () =>
  commands().filter(([command]) => command === "pr" || command === "workflow");

export function fixtureExec(): Exec {
  const host = new HostExec({
    appData: world.directory,
    capturedPath: path,
    installer: { binDir: async () => path },
    env: {
      PATH: path,
      ...Object.fromEntries(forbidden.map((key) => [key, "fixture-secret-value"])),
    },
  });
  const real = (args: string[], opts?: ExecOptions): [string, string[], ExecOptions] => {
    const file = join(world.directory, `gh-${++commandIndex}.json`);
    writeConfig(false, file);
    return [process.execPath, [gh, file, ...args], { ...opts, cwd: opts?.cwd ?? world.forge }];
  };
  const forge = fakeForge({
    replyTo: (args) => replyTo(args, world),
    answered(args, opts) {
      expect(opts.cwd ?? world.forge).toBe(world.forge);
      const env = { ...opts.env, ...opts.credential?.env() };
      expect(rightSignin(args, env, { forbidden, token: sendToken })).toBe(true);
      appendFileSync(log(), `${JSON.stringify(args)}\n`);
    },
    spawned: (args, opts) => host.runText(...real(args, opts)),
  });
  const prepare = async (cmd: string, args: string[]) => {
    expect(cmd).toBe("gh");
    await world.beforeCommand?.(args);
  };
  return {
    async runText(cmd, args, opts) {
      await prepare(cmd, args);
      return world.spawnReads ? host.runText(...real(args, opts)) : forge.runText(args, opts);
    },
    async runJSON<T>(cmd: string, args: string[], opts?: ExecOptions) {
      await prepare(cmd, args);
      return world.spawnReads ? host.runJSON<T>(...real(args, opts)) : forge.runJSON<T>(args, opts);
    },
  };
}

export async function collect(exec: Exec, roster = services): Promise<SavedSweep> {
  const facts = structuredClone(captured);
  const now = new Date(snapshot.sweptAt);
  const at = now.toISOString();
  const context = createContext({
    fleet: fleetOf(roster),
    clock: { now: () => now },
    rollout: { ...recordedInput().context.rollout, lanes: 1 },
  });
  const gh = new Gh(exec);
  const { facts: data, records: github } = await readGithub(gh, context, parseGithub);
  const template: ReadRecord[] = [];
  const fleet: ReadRecord[] = [
    {
      source: TEMPLATE_REPO,
      object: ".github/fleet/rollout.json",
      observedAt: at,
      completeness: { kind: "complete" },
    },
  ];
  const runs: ReadRecord[] = [];
  const atRecord = (source: string, object: string): ReadRecord => ({
    source,
    object,
    observedAt: at,
    completeness: { kind: "complete" },
  });
  template.push(atRecord(TEMPLATE_REPO, "compare"));
  const vars = Object.fromEntries(
    await Promise.all(
      roster.map(async ({ repo: name }) => {
        const sync = await readSyncMode(exec, name);
        return [name, !sync ? null : sync.mode ? { syncMode: sync.mode } : {}] as const;
      }),
    ),
  );
  const proofs = Object.fromEntries(
    await Promise.all(
      roster.map(async ({ repo: name }) => {
        const fork = need(data.repos[name]);
        const pr = need(fork.prs[0]);
        const proof = await readTemplateMergeProof(gh, name, pr, now);
        template.push(...proof.reads);
        if (vars[name]) fleet.push(atRecord(name, "actions/variables"));
        runs.push(atRecord(name, "fork-runs"));
        return [templateProofKey(name, pr.number), proof.proof] as const;
      }),
    ),
  );
  const lists = Object.fromEntries(
    roster.map(({ repo: name }) => {
      const list = (kind: keyof GithubLists) => ({
        read: need(github.find(({ object }) => object === githubListKey(name, kind))),
      });
      const fork = need(data.repos[name]);
      return [
        name,
        {
          pullRequests: {
            ...list("pullRequests"),
            data: { total: need(fork.openPrs), rows: fork.prs },
          },
          issues: list("issues"),
          pastPrs: { ...list("pastPrs"), data: { rows: fork.pastPrs ?? [] } },
          closedIssues: list("closedIssues"),
        },
      ];
    }),
  );
  facts.github = {
    at,
    data: {
      ...data,
      lists,
    },
  };
  facts.fleet = { at, data: { vars, rollout: JSON.stringify({ schema: 1, ...context.rollout }) } };
  const proved = Object.fromEntries(
    Object.entries(proofs).flatMap(([key, proof]) => (proof ? [[key, proof] as const] : [])),
  );
  facts.template = { at, data: { ...need(facts.template.data), proofs: proved } };
  facts.runs = {
    at,
    data: Object.fromEntries(
      roster.map(({ repo: name }) => [name, { main: [], template: [], cascade: [], sync: [] }]),
    ),
  };
  const reads = { github, template, fleet, runs };

  return {
    view: snapshot,
    reads,
    actionEvidence: { facts, reads, context },
    inspect: async () => undefined,
  };
}

let baseline: SavedSweep | undefined;
export async function validSweep(exec = fixtureExec()): Promise<SavedSweep> {
  baseline ??= await collect(exec);
  const { facts, reads, context } = need(baseline.actionEvidence);
  const copiedReads = structuredClone(reads);
  return {
    ...baseline,
    reads: copiedReads,
    actionEvidence: { facts: structuredClone(facts), reads: copiedReads, context },
  };
}

export async function mergeReadySweep(exec: Exec) {
  const sweep = await validSweep(exec);
  const source = need(sweep.actionEvidence);
  const { facts, reads } = source;
  const repos = need(facts.github.data?.repos);
  for (const { repo } of services) need(repos[repo]).syncCrons = [];
  const read = `validation:${repo}:${baseSha}`;
  need(facts.template.data).borrow = {
    [repo]: {
      forkHead: baseSha,
      main: {
        read,
        rules: {
          pushIgnore: [".github/workflows/**"],
          configRegex: "^(\\.github/|devops/|docs/|\\.)|\\.md$",
          never: [".mvn/", ".spi/"],
          legal: ["LICENSE", "NOTICE", "NOTICE-OSDU-SPI"],
          pushBorrowsConfigOnly: false,
        },
      },
    },
  };
  const ruleRead: ReadRecord = {
    source: TEMPLATE_REPO,
    object: read,
    observedAt: sweep.view.sweptAt,
    completeness: { kind: "complete" },
  };
  const proved = { ...reads, template: [...(reads.template ?? []), ruleRead] };
  return { ...sweep, reads: proved, actionEvidence: { ...source, reads: proved } };
}

/** Notes each command the host runs, which must come with the forge folder and some cancel signal. */
function hostExec(exec: Exec): Exec {
  const note = (args: string[], opts: ExecOptions = {}) => {
    world.hostCalls.push({ args, opts });
    if (opts.cwd !== world.forge)
      world.faults.push(`${args.join(" ")}: ran in ${opts.cwd ?? "no named folder"}`);
    if (!opts.signal) world.faults.push(`${args.join(" ")}: came without a cancel signal`);
  };
  return {
    runText(cmd, args, opts) {
      note(args, opts);
      return exec.runText(cmd, args, opts);
    },
    runJSON<T>(cmd: string, args: string[], opts?: ExecOptions) {
      note(args, opts);
      return exec.runJSON<T>(cmd, args, opts);
    },
  };
}

export function open(
  exec = fixtureExec(),
  phases = false,
  mergeEnabled = true,
  onRolloutNotice?: (notice: RolloutNotice) => void,
) {
  const database = join(world.directory, "store.sqlite");
  const db = openStore(database);
  const scopes = new ScopeRegistry(services);
  const requestSweep = vi.fn(async () => true);
  const host = openThreadHost({
    db,
    storePath: database,
    requestSweep,
    scopes,
    savedSweep: () => world.saved,
    git: stop,
    runtime: stop,
    workspaces: stop,
    forgeCwd: world.forge,
    exec: hostExec(exec),
    ...(onRolloutNotice ? { onRolloutNotice } : {}),
    env: {
      ...(phases ? { SPI_CODE_ROLLOUT_PHASES: "1" } : {}),
      ...(mergeEnabled ? {} : { SPI_CODE_ROLLOUT: "0" }),
    },
  });
  world.dispose = async () => {
    await host.stop();
    db.close();
  };
  const threadId = host.engine.create({ scope: "program" });
  function raise(
    fork: string | ((name: string) => { repo: string } | { reason: string }) = repo,
    args: { number: number; fork?: string } = { number },
  ) {
    return mergePrTool({ cards: host.cards, latest: () => world.saved }, fork, {
      threadId,
      signal: new AbortController().signal,
    }).tool.handler(args, {
      sessionId: "session",
      toolCallId: "merge",
      toolName: "merge_pr",
      arguments: args,
    });
  }
  return { host, db, threadId, raise, requestSweep };
}

export function cardId(offer: unknown): string {
  expect(offer, JSON.stringify(offer)).toMatchObject({ raised: true });
  return (offer as { id: string }).id;
}

let emptyStore: Uint8Array | undefined;
function migratedStore() {
  if (emptyStore) return emptyStore;
  using db = new DatabaseSync(":memory:");
  migrate(db);
  emptyStore = db.serialize();
  return emptyStore;
}

/** Building a sweep's projection costs more than the simulation that starts from it. */
const projections = new WeakMap<SavedSweep, NonNullable<PhaseEvidence>>();
function projectionOf(saved: SavedSweep) {
  const projection = projections.get(saved) ?? need(phaseEvidence(saved));
  projections.set(saved, projection);
  return projection;
}

/** The stores prepare a statement on every call, and one simulation makes thousands of calls. */
function reuseStatements(db: DatabaseSync) {
  const prepare = db.prepare.bind(db);
  const prepared = new Map<string, StatementSync>();
  db.prepare = (sql) => {
    const statement = prepared.get(sql) ?? prepare(sql);
    prepared.set(sql, statement);
    return statement;
  };
  return () => prepared.clear();
}

/** A simulation between two reads, when nothing is in flight, for others to go on from. */
type Midway = {
  store: Uint8Array;
  phase: PhaseStartCard;
  t: number;
  calls: number;
  log: readonly string[];
  merges: readonly { mergedAt: number; visibleAt: number; greenAt: number }[];
};

export function mergeSimulation(
  saved: SavedSweep,
  seed: number,
  scheduled = false,
  excluded = false,
  wide = false,
  from?: Midway,
) {
  const baseline = projectionOf(saved);
  const model = need(baseline.model);
  const fork = need(model.forks.find((row) => row.repo === repo));
  const proof = need(baseline.merges().pullRequests.find((row) => row.repo === repo));
  const baseMarker = need(fork.phaseEvidence?.mainMarker);
  const commit = model.target;
  const active = Date.parse(commit.at) + 2 * 86_400_000;
  const day = new Date(active);
  const slot = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 8);
  let t = slot + (scheduled ? -15 : 60) * 60_000;
  const approval = new Date(t - 60_000).toISOString();
  const deniedUntil = slot + 8 * 60_000;
  let word = seed;
  const random = () => (word = (Math.imul(word, 1664525) + 1013904223) >>> 0);
  const cap = wide ? 5 : 1 + (random() % 3);
  const names = [
    "first",
    "file",
    "legal",
    "storage",
    "last",
    ...(wide ? ["unit", "indexer", "register"] : []),
  ];
  if (random() % 2) [names[1], names[2]] = [need(names[2]), need(names[1])];
  const rows = names.map((service, i) => {
    const repo = `Test/osdu-spi-${service}`;
    const base = { ...primary.repository, repo };
    const number = i + 21;
    const headSha = (i + 11).toString(16).padStart(2, "0").repeat(20);
    const pr = {
      ...primary.pr,
      repo,
      number,
      headSha,
      headMarker,
      url: `https://github.com/${repo}/pull/${number}`,
    };
    const fixture = fixtureFork(repo, base, pr);
    fixture.routes[`${pullUrl(repo, number)}/reviews?per_page=100&page=1`] = {
      json: [{ ...review(headSha), submitted_at: approval }],
    };
    return {
      service,
      repo,
      base,
      number,
      headSha,
      fixture,
      pr,
      mergeSha: (i + 1).toString().repeat(40),
      delays: 1 + (random() % 4),
      mergedAt: 0,
      visibleAt: 0,
      greenAt: 0,
      red: false,
      run: number,
      runAttempt: 1,
      filtered: false,
      unread: false,
      changedHead: false,
      approvalGone: excluded && service === "last",
      auto: false,
      otherCommit: false,
      failedSend: undefined as "open" | "closed" | "refused" | undefined,
      refusalDiagnostic: undefined as string | undefined,
      refusalExit: 1 as number | null,
    };
  });
  from?.merges.forEach((merge, i) => {
    Object.assign(need(rows[i]), merge);
  });
  if (from) t = from.t;
  const db = new DatabaseSync(":memory:");
  db.deserialize(migratedStore());
  const forgetStatements = reuseStatements(db);
  let canSettle = false;
  const openEngine = () =>
    new ThreadEngine<never>(db, {
      runtime: { run: async () => {} },
      workspace: { resolve: () => ({ cwd: "." }) },
      context: { prepare: () => ({ instructions: "", attachments: [] }) },
      tools: { offer: () => [] },
      blocksSettlement: () => !canSettle,
    });
  let engine = openEngine();
  const journal: ConstructorParameters<typeof PhaseStore>[1] = {
    hasThread: (id) => engine.hasThread(id),
    list: () => engine.list(),
    transactCards: (write) => engine.transactCards(write),
  };
  const lines: PhaseLine[] = [];
  let onLine: ((line: PhaseLine) => void) | undefined;
  const heard = (line: PhaseLine) => {
    lines.push(line);
    onLine?.(line);
  };
  let phases = new PhaseStore(db, journal, true, undefined, () => t, heard);
  if (from) {
    // Phases opened on a store with a phase in it record a restart, so the store comes after them.
    forgetStatements();
    db.deserialize(from.store);
    engine = openEngine();
  }
  const cards = new CardStore(db, engine, undefined, undefined, undefined, true);
  const threadId =
    from?.phase.threadId ?? engine.create({ scope: "template", rollout: commit.sha });
  const targetOf = ({ service, repo, number, headSha }: (typeof rows)[number]) => ({
    service,
    repo,
    number,
    headSha,
  });
  const draft = {
    kind: "merge" as const,
    commit: { sha: commit.sha, at: commit.at, label: commit.label },
    targets: rows.filter((row) => !row.approvalGone).map(targetOf),
  };
  const phase = from?.phase ?? phases.raise(threadId, draft);
  const input = { threadId, phaseId: phase.id, confirmation: `merge ${draft.targets.length}` };
  if (!from) phases.decide(input, draft, "You");
  let abort = new AbortController();
  let latest: PhaseEvidence;
  let stopAt = Infinity;
  let calls = from?.calls ?? 0;
  let intercept: ((command: string) => void | Promise<void>) | undefined;
  let rolloutScope: "marker" | "mixed" | undefined;
  let liveMain = commit.sha;
  let observedMain = liveMain;
  let target = commit;
  let provedNewer = false;
  const log = [...(from?.log ?? [])];
  const sendsAt: number[] = [];
  const activeStates: boolean[] = [];
  let onSend: ((service: string) => void) | undefined;
  let delayed: "never started" | "running" | "not read" | undefined;
  let runsEnd = deniedUntil;
  let history: { created_at: string; updated_at: string }[] = [];
  const stamp = (at: number) => new Date(at).toISOString();
  const elapsed = () => ++t;
  const after = need(rows[1]).service;
  const dependent = "storage";
  function read() {
    const stampAt = stamp(t);
    const record = (source: string, object: string): ReadRecord => ({
      source,
      object,
      observedAt: stampAt,
      completeness: { kind: "complete" },
    });
    const roster = rows.map(({ service, repo }) => ({
      id: service,
      repo,
      upstream: `osdu/test/${service}`,
    }));
    const github = rows.map(({ repo }) => record("github", repo));
    const runs = rows.map(({ repo }) => record(repo, "fork-runs"));
    const source = {
      ...baseline.source,
      context: {
        ...baseline.source.context,
        fleet: fleetOf(roster),
        clock: { now: () => new Date(t) },
      },
      reads: { github, runs },
      facts: {
        ...baseline.source.facts,
        sweep: { at: stampAt, ms: 0, calls: 1, errors: 0 },
        github: {
          data: {
            planned: {},
            repos: Object.fromEntries(
              rows.map(({ repo, base, pr }) => [
                repo,
                { ...base, prs: [pr], openPrs: 1, syncCrons: scheduled ? ["0 8 * * *"] : [] },
              ]),
            ),
            lists: Object.fromEntries(
              rows.map(({ repo, pr }) => {
                const list = { read: record(repo, "pullRequests") };
                return [
                  repo,
                  {
                    pullRequests: { ...list, data: { rows: [pr], total: 1 } },
                    issues: list,
                    pastPrs: list,
                    closedIssues: list,
                  },
                ];
              }),
            ),
          },
        },
      },
    };
    const fleet: RolloutFork[] = rows.map((row) => {
      const { repo, service, number, mergeSha, pr } = row;
      const visible = row.mergedAt > 0 && t >= row.visibleAt;
      const merge = visible
        ? { sha: mergeSha, at: stamp(row.mergedAt), number, url: pr.url }
        : undefined;
      const settle: RolloutFork["settle"] = !merge
        ? undefined
        : row.unread
          ? { state: "held", reason: "not read", atLeast: true }
          : t < row.greenAt
            ? { state: "pending", why: "running" }
            : row.red
              ? {
                  state: "red",
                  run: {
                    id: row.run,
                    name: "Validation",
                    path: ".github/workflows/validate.yml",
                    event: "push",
                    status: "completed",
                    conclusion: "failure",
                    createdAt: merge.at,
                    updatedAt: stamp(row.greenAt),
                    sha: mergeSha,
                    title: "",
                    url: `${pr.url}/checks`,
                    attempt: row.runAttempt,
                  },
                }
              : {
                  state: "settled",
                  how: row.filtered ? "unvalidated" : "green",
                  at: stamp(row.greenAt),
                  run: {
                    id: row.run,
                    name: "Validation",
                    path: ".github/workflows/validate.yml",
                    event: "push",
                    status: "completed",
                    conclusion: "success",
                    createdAt: merge.at,
                    updatedAt: stamp(row.greenAt),
                    sha: mergeSha,
                    attempt: row.runAttempt,
                    title: "",
                    url: `${pr.url}/checks`,
                  },
                };
      return {
        ...fork,
        service,
        repo,
        ...(settle ? { settle } : {}),
        phaseEvidence: {
          mainMarker: visible ? commit.sha : baseMarker,
          prsRead: true,
          sync: "idle",
          autoMerge: row.auto,
          nextSync: visible ? "nothing" : "rewrite",
          ...(merge && settle ? { latestMerge: merge, latestSettlement: settle } : {}),
          past: merge
            ? [
                {
                  ...merge,
                  mergedAt: merge.at,
                  templateCommit: commit.sha,
                  title: pr.title,
                  head: pr.head,
                  base: "main",
                  createdAt: pr.createdAt,
                },
              ]
            : [],
          ...(!merge
            ? {
                pr: {
                  ...pr,
                  state: "OPEN",
                  draft: false,
                  mergeState: "CLEAN",
                  headSha: row.changedHead ? "b0".repeat(20) : row.headSha,
                  headMarker: row.otherCommit ? baseMarker : headMarker,
                  reviewDecision: row.approvalGone ? "REVIEW_REQUIRED" : "APPROVED",
                  checks: [
                    {
                      id: 8,
                      name: checkName,
                      runId: 7,
                      workflow: "Validation",
                      status: "COMPLETED",
                      conclusion: "SUCCESS",
                      completedAt: approval,
                    },
                  ],
                },
              }
            : {}),
        },
      };
    });
    const scope = {
      at: stampAt,
      templateMain: observedMain,
      forks: Object.fromEntries(
        rows.map(({ repo, service }) => [
          repo,
          {
            repo,
            slot: stamp(slot),
            readAt: service === "last" && delayed === "not read" ? null : stampAt,
            scheduledRun:
              (service === "last" && delayed) ||
              (t < runsEnd ? ("running" as const) : ("ended" as const)),
            checksEnded: !(service === "last" && delayed) && t >= runsEnd + 2 * 60_000,
          },
        ]),
      ),
    };
    latest = {
      ...baseline,
      now: new Date(t),
      source,
      targetRead: true,
      environment: "free",
      schedule: {
        crons: undefined,
        ...(scheduled || wide ? { currentReadAt: stampAt, read: scope } : {}),
      },
      model: {
        ...model,
        head: { ...model.head, sha: observedMain },
        target,
        ordering: [{ service: dependent, after: [after] }],
        forks: fleet,
        lanes: { ...model.lanes, cap, busy: 0 },
        phaseEvidence: {
          ...need(model.phaseEvidence),
          ...(provedNewer ? { history: [target.sha, ...need(model.phaseEvidence).history] } : {}),
          laneLoad: { cap, inflight: [] },
        },
      },
      merges: () => ({
        ...baseline.merges(),
        forksNotRead: [],
        pullRequests: rows.map((row) => ({
          ...proof,
          repo: row.repo,
          number: row.number,
          held: { ...need(proof.held), headSha: row.headSha, baseSha },
          evidence: { ...proof.evidence, headSha: row.headSha, baseSha },
        })),
      }),
    };
    if (wide) latest.source.facts.rolloutRead = scope;
    return latest;
  }
  function repeatRead(ms = 1) {
    const previous = need(latest);
    t += ms;
    const at = stamp(t);
    const facts = structuredClone(previous.source.facts);
    const scope = need(facts.rolloutRead);
    scope.at = at;
    for (const row of Object.values(scope.forks)) row.readAt = at;
    for (const lists of Object.values(need(facts.github.data?.lists)))
      lists.pullRequests = {
        ...lists.pullRequests,
        read: { ...lists.pullRequests.read, observedAt: at },
      };
    latest = {
      ...previous,
      now: new Date(t),
      source: { ...previous.source, facts },
      schedule: { ...previous.schedule, read: scope, currentReadAt: at },
    };
    return latest;
  }
  const exec: SendExec = withSendCredential({
    async runText(cmd, args, opts) {
      expect(cmd).toBe("gh");
      elapsed();
      const sending = args[0] === "pr";
      if (++calls === stopAt) await intercept?.(sending ? "send" : "read");
      opts?.signal?.throwIfAborted();
      const path = args[1] === "--hostname" ? args[3] : args[1];
      const query = args.find((value) => value.startsWith("query=")) ?? "";
      const row = rows.find(
        ({ repo }) =>
          args.includes(repo) ||
          path?.startsWith(`repos/${repo}/`) ||
          query.includes(`name: "${repo.split("/")[1]}"`) ||
          args.includes(`name=${repo.split("/")[1]}`),
      );
      const ok = (value: unknown) => ({
        ok: true as const,
        data: JSON.stringify(value),
        exitCode: 0,
      });
      if (sending && row) {
        const { repo, number, headSha, service } = row;
        log.push(service);
        sendsAt.push(calls);
        const first = need(rows[0]);
        const green = (other: (typeof rows)[number]) =>
          other.mergedAt > 0 &&
          !other.red &&
          !other.unread &&
          t >= other.greenAt &&
          t >= other.visibleAt;
        const unsettled = rows.filter((other) => other.mergedAt && !green(other));
        expect(args).toEqual([
          "pr",
          "merge",
          String(number),
          "-R",
          repo,
          "--merge",
          "--match-head-commit",
          headSha,
        ]);
        expect(draft.targets).toContainEqual(targetOf(row));
        expect(row.mergedAt).toBe(0);
        expect(row.changedHead || row.approvalGone || row.auto || row.otherCommit).toBe(false);
        expect(service === "first" ? unsettled.length === 0 : green(first)).toBe(true);
        expect(unsettled.length).toBeLessThan(cap);
        if (service === dependent)
          expect(green(need(rows.find((item) => item.service === after)))).toBe(true);
        if (scheduled) {
          expect(t).toBeGreaterThanOrEqual(runsEnd + 2 * 60_000);
          expect(delayed).toBeUndefined();
        }
        expect(opts?.credential).toBe(sendCredential);
        if (row.failedSend) {
          if (row.refusalExit === null)
            return { ok: false, error: "Command aborted.", code: null, notStarted: true };
          if (row.failedSend === "refused")
            opts?.onOutput?.(
              "stderr",
              row.refusalDiagnostic ??
                "GraphQL: HTTP 422: Base branch was modified (mergePullRequest)\n",
            );
          opts?.onExit?.();
          return { ok: true, data: "", exitCode: row.refusalExit };
        }
        row.mergedAt = t;
        row.visibleAt = t + row.delays * 45_000;
        row.greenAt = t + row.delays * 60_000;
        opts?.onOutput?.("stderr", `✓ Merged pull request ${repo}#${number} (Sync Template)\n`);
        opts?.onExit?.();
        onSend?.(service);
        return ok("");
      }
      if (path === "user") {
        expect(opts?.credential).toBe(sendCredential);
        return ok(account);
      }
      if (path?.includes("/runs?status=success")) {
        const runs = history.map((time, i) => ({
          ...time,
          id: i + 1,
          name: "Sync Template",
          path: ".github/workflows/sync-template.yml",
          event: "schedule",
          status: "completed",
          conclusion: "success",
          head_sha: baseSha,
          head_branch: "main",
          run_attempt: 1,
          display_title: "Sync Template",
          html_url: `https://github.com/${repo}/actions/runs/${i + 1}`,
        }));
        return ok({ total: runs.length, runs });
      }
      if (path === `repos/${TEMPLATE_REPO}/commits/main`) return ok({ sha: liveMain });
      if (path === "graphql" && query.includes("template: repository")) {
        return ok({
          data: { template: { nameWithOwner: TEMPLATE_REPO, main: { target: { oid: liveMain } } } },
        });
      }
      if (rolloutScope && row && path?.includes("/actions/workflows/")) {
        if (!path.includes("event=schedule")) return ok({ total: 0, runs: [] });
        return ok({
          total: 1,
          runs: [
            {
              id: row.number,
              name: "Sync Template",
              path: ".github/workflows/sync-template.yml",
              event: "schedule",
              status: t >= deniedUntil ? "completed" : "in_progress",
              conclusion: t >= deniedUntil ? "success" : null,
              created_at: stamp(slot),
              updated_at: stamp(deniedUntil),
              head_branch: "main",
              head_sha: baseSha,
              display_title: "Sync Template",
              html_url: `https://github.com/${row.repo}/actions/runs/${row.number}`,
              run_attempt: 1,
            },
          ],
        });
      }
      if (row && path === "graphql") {
        if (query.includes("fragment RolloutFork")) {
          const capturedFork = rolloutCapture.data.fork;
          const otherPulls = capturedFork.pullRequests.nodes.slice(1).map((pr) => ({
            ...pr,
            url: `https://github.com/${row.repo}/pull/${pr.number}`,
          }));
          const pull = structuredClone(row.fixture.pull);
          const contexts = need(pull.commits.nodes[0]).commit.statusCheckRollup.contexts;
          const validation = {
            __typename: "CheckRun",
            databaseId: 102,
            name: "Java Build",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            checkSuite: {
              workflowRun: { databaseId: row.number, workflow: { name: "Validation" } },
            },
          };
          contexts.nodes.push(validation);
          contexts.totalCount = contexts.nodes.length;
          const pulls = row.mergedAt ? otherPulls : [pull, ...otherPulls];
          const errors = rolloutCapture.errors.map((error) => ({
            ...error,
            path: error.path.map((part) => (part === 2 && row.mergedAt ? 1 : part)),
          }));
          return {
            ...ok({
              data: {
                fork: {
                  ...capturedFork,
                  nameWithOwner: row.repo,
                  url: `https://github.com/${row.repo}`,
                  main: {
                    target: { oid: row.mergedAt ? row.mergeSha : baseSha, committedDate: stamp(t) },
                  },
                  pullRequests: { totalCount: pulls.length, nodes: pulls },
                  marker: { text: `${row.mergedAt ? headMarker : baseMarker}\n` },
                  pastPrs: {
                    nodes: row.mergedAt
                      ? [
                          {
                            number: row.number,
                            title: row.pr.title,
                            url: row.pr.url,
                            headRefName: row.pr.head,
                            baseRefName: "main",
                            createdAt: row.pr.createdAt,
                            updatedAt: stamp(row.mergedAt),
                            mergedAt: stamp(row.mergedAt),
                            closedAt: stamp(row.mergedAt),
                            mergeCommit: {
                              oid: row.mergeSha,
                              file: { object: { text: `${headMarker}\n` } },
                            },
                          },
                        ]
                      : [],
                  },
                },
              },
              errors:
                rolloutScope === "mixed" && row === rows[0]
                  ? [
                      ...errors,
                      {
                        type: "INTERNAL",
                        message: "checks unavailable",
                        path: ["fork", "pullRequests"],
                      },
                    ]
                  : errors,
            }),
            exitCode: 1,
          };
        }
        if (query.includes("pullRequest(number: $number)")) {
          return ok({
            data: {
              repository: {
                nameWithOwner: row.repo,
                pullRequest: {
                  number: row.number,
                  state: row.mergedAt ? "MERGED" : row.failedSend === "closed" ? "CLOSED" : "OPEN",
                  headRefOid: row.headSha,
                  mergeQueueEntry: null,
                  autoMergeRequest: null,
                  mergeCommit: row.mergedAt ? { oid: row.mergeSha } : null,
                },
              },
            },
          });
        }
        return ok({
          data: {
            fork: {
              nameWithOwner: row.repo,
              main: { target: { oid: baseSha } },
              pullRequest: {
                ...row.fixture.pull,
                headRefOid: row.changedHead ? "b0".repeat(20) : row.headSha,
                reviewDecision: row.approvalGone ? "REVIEW_REQUIRED" : "APPROVED",
              },
            },
          },
        });
      }
      if (row && path === `repos/${row.repo}/commits/${row.mergeSha}` && row.mergedAt)
        return ok({ sha: row.mergeSha, parents: [{ sha: baseSha }, { sha: row.headSha }] });
      if (row && path === pullUrl(row.repo, row.number) && row.mergedAt)
        return ok({
          number: row.number,
          state: "closed",
          merged: true,
          merged_at: stamp(row.mergedAt),
          merged_by: account,
          merge_commit_sha: row.mergeSha,
          base: { repo: { full_name: row.repo } },
        });
      const reply = path && row?.fixture.routes[path];
      return reply ? ok(reply.json) : { ok: false, code: 404, error: "fixture response missing" };
    },
    async runJSON<T>(cmd: string, args: string[], opts?: ExecOptions) {
      const result = await exec.runText(cmd, args, opts);
      return result.ok ? { ...result, data: JSON.parse(result.data) as T } : result;
    },
  } satisfies Exec);
  const runnerFor = () =>
    new PhaseRunner(
      phases,
      cards,
      exec,
      abort.signal,
      () => {},
      (active) => activeStates.push(active),
    );
  let runner = runnerFor();
  return {
    rows,
    input,
    cards,
    draft,
    phase,
    log,
    lines,
    sendsAt,
    activeStates,
    engine,
    read,
    repeatRead,
    midway: (): Midway => ({
      store: db.serialize(),
      phase,
      t,
      calls,
      log: [...log],
      merges: rows.map(({ mergedAt, visibleAt, greenAt }) => ({ mergedAt, visibleAt, greenAt })),
    }),
    fullSweep() {
      const previous = need(latest);
      const at = stamp(++t);
      const facts = {
        ...structuredClone(previous.source.facts),
        sweep: { at, ms: 12, calls: 5, errors: 0 },
      };
      const refresh = (record: ReadRecord) => ({ ...record, observedAt: at });
      for (const lists of Object.values(need(facts.github.data?.lists)))
        for (const list of Object.values(lists)) list.read = refresh(list.read);
      const reads = {
        github: need(previous.source.reads.github).map(refresh),
        runs: need(previous.source.reads.runs).map(refresh),
      };
      const { currentReadAt: _currentReadAt, ...schedule } = previous.schedule;
      latest = {
        ...previous,
        now: new Date(t),
        source: { ...previous.source, facts, reads },
        schedule,
      };
      return latest;
    },
    scheduledHistory(end: number, runs: typeof history) {
      runsEnd = slot + end;
      history = runs;
    },
    onSend: (hook: typeof onSend) => {
      onSend = hook;
    },
    onLine: (hook: typeof onLine) => {
      onLine = hook;
    },
    delayScheduled: (state: typeof delayed) => {
      delayed = state;
    },
    slot,
    get phases() {
      return phases;
    },
    get calls() {
      return calls;
    },
    get runner() {
      return runner;
    },
    get plan() {
      return runner.view(latest, need(phases.read(phase.id))).plan;
    },
    get t() {
      return t;
    },
    tick: (ms = 60_000, refresh = true) => {
      t += ms;
      if (refresh) read();
    },
    async readScope(mixed = false) {
      const projection = need(read());
      const { source } = projection;
      rolloutScope = mixed ? "mixed" : "marker";
      try {
        const result = await readRolloutScope({
          ctx: source.context,
          exec,
          clock: source.context.clock,
          force: false,
          facts: source.facts,
          reads: source.reads,
          cache: emptyCache(),
        });
        const scope = need(source.facts.rolloutRead);
        projection.schedule = { ...projection.schedule, read: scope, currentReadAt: scope.at };
        return result;
      } finally {
        rolloutScope = undefined;
      }
    },
    drive: (allowed?: (kind: "deliver" | "merge") => boolean, committed = () => latest) =>
      runner.afterRead(committed, undefined, allowed, () => latest),
    interrupt: (n: number, hook: NonNullable<typeof intercept>) => {
      stopAt = n;
      intercept = hook;
    },
    kill: () => abort.abort(),
    restart: (enabled = true) => {
      phases = new PhaseStore(db, engine, enabled, undefined, () => t, heard);
      abort = new AbortController();
      runner = runnerFor();
    },
    moveMain: (newTarget: boolean, proved = false) => {
      liveMain = other;
      if (newTarget) {
        observedMain = liveMain;
        target = { ...target, sha: other };
        provedNewer = proved;
        read();
      }
    },
    settle: () => {
      canSettle = true;
      engine.settle(threadId);
      latest = undefined;
    },
    delete: () => {
      engine.transactCards(() => {
        phases.deleteThread(threadId);
      });
      latest = undefined;
    },
    close: async () => {
      await engine.shutdown();
      db.close();
    },
  };
}

export async function driveMerge(sim: ReturnType<typeof mergeSimulation>, minutes = 20) {
  sim.read();
  for (let i = 0; i < minutes; i++) {
    await sim.drive();
    sim.tick();
  }
}

export const noGhAuth =
  "To get started with GitHub CLI, please run:  gh auth login\n" +
  "Alternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n";
export const ghUsage = "\nUsage:  gh pr merge [<number> | <url> | <branch>] [flags]\n\nFlags:\n";
export const liveChecks = `${commits}/check-runs?filter=latest&per_page=100&page=1`;
