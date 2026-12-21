// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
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
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { type Message, PROTOCOL_VERSION } from "@spi-code/contracts";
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
  type PhaseStop,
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
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import rolloutCapture from "../../../core/test/fixtures/rollout-fork-missing-marker.json" with {
  type: "json",
};
import { recordedInput, recordedRoot } from "../../test/watch/snapshot-fixture.js";
import { syncTemplateFixture } from "../../test/watch/sync-template-fixture.js";
import { HostExec } from "../exec/host-exec.js";
import { attachHostPort } from "../process/port.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { migrate } from "../store/migrations.js";
import { openStore } from "../store/open.js";
import { admissionLanes } from "../sweep/template-dispatch.js";
import type { SavedSweep } from "../threads/context/sweep.js";
import { phaseActions } from "../threads/rollout-phase-view.js";
import { ThreadRoutes } from "../threads/routes.js";
import { openThreadHost } from "../threads/wiring.js";
import { mergePrTool } from "../tools/merge-pr.js";
import { rolloutHostFacts } from "../tools/rollout-phases.js";
import { sendMergePr } from "./merge-pr-send.js";
import { phaseControl } from "./phase-controls.js";
import { type PhaseEvidence, phaseEvidence } from "./phase-evidence.js";
import { PhaseRunner } from "./phase-runner.js";
import { PhaseStore } from "./phase-store.js";
import { CardStore } from "./store.js";
import { readSyncMode } from "./sync-template-bindings.js";

type Reply = {
  json?: unknown;
  stdout?: string;
  stderr?: string;
  exit?: number;
  kill?: boolean;
  wait?: number;
};
const repo = "Azure/osdu-spi-legal";
const peer = "Azure/osdu-spi-schema";
const services = [
  { id: "legal", repo, upstream: "osdu/platform/system/legal" },
  { id: "schema", repo: peer, upstream: "osdu/platform/system/schema" },
];
const account = { id: 26447046, login: "maintainer" };
const other = "f".repeat(40);
const mergeSha = "e".repeat(40);
const checkName = "Validation Summary";
const branch = "main";
const rules = [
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
const stop = () => {
  throw new Error("This test only uses the card host.");
};

function need<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Incomplete merge fixture.");
  return value;
}

const { facts: captured } = recordedInput();
const snapshot = syncTemplateFixture().sweep.view;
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
const forks = services.map(({ repo: name }, index) => {
  const repository = need(captured.github.data?.repos[name]);
  const pr = need(repository.prs.find(({ head }) => head.startsWith("template-sync/")));
  return { name, repository, pr, alias: `r_fork${index}` };
});
const primary = need(forks[0]);
const { number, headSha } = primary.pr;
const headMarker = need(primary.pr.headMarker);
const baseSha = need(primary.repository.head).sha;
const pullUrl = (name: string, id: number) => `repos/${name}/pulls/${id}`;
const variableUrl = (name: string) => `repos/${name}/actions/variables?per_page=100&page=1`;
const url = pullUrl(repo, number);
const rulesUrl = `repos/${repo}/rules/branches/main?per_page=100&page=1`;
const reviewsUrl = `${url}/reviews?per_page=100&page=1`;
const commits = `repos/${repo}/commits/${headSha}`;
const compareUrl = `repos/${repo}/compare/${baseSha}...${headSha}`;
const mergeArgv = [
  "pr",
  "merge",
  String(number),
  "-R",
  repo,
  "--merge",
  "--match-head-commit",
  headSha,
];
const sendKey = mergeArgv.join(" ");
const ack = `✓ Merged pull request ${repo}#${number} (Sync Template)`;
const review = (sha: string) => ({
  commit_id: sha,
  state: "APPROVED",
  submitted_at: "2026-12-18T14:13:54Z",
  user: { id: 71 },
  author_association: "OWNER",
});
const check = (sha: string, app: number, conclusion = "success") => ({
  name: checkName,
  head_sha: sha,
  status: "completed",
  conclusion,
  app: { id: app },
});

let directory: string;
let forge: string;
let path: string;
let configPath: string;
let commandIndex: number;
let replies: Record<string, Reply>;
let saved: SavedSweep | undefined;
let beforeCommand: ((args: string[], opts?: ExecOptions) => void) | undefined;
let dispose: (() => Promise<void>) | undefined;

function rawPull(name: string, pr: PrFact, base: string) {
  return {
    number: pr.number,
    state: "open",
    auto_merge: null,
    head: { sha: pr.headSha, ref: pr.head, repo: { full_name: name } },
    base: { sha: base, ref: branch, repo: { full_name: name } },
  };
}

function fixtureFork(name: string, repository: RepoFact, pr: PrFact, file = "build/Dockerfile") {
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
function graphPull(patch: Record<string, unknown>, forkHead = baseSha) {
  const pullRequest = { ...legal.pull, ...patch };
  replies.fork = {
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
  replies[primary.alias] = {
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

function setMerged(mergedAt?: string) {
  replies.lookup = {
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
  replies[url] = {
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
  replies[`repos/${repo}/commits/${mergeSha}`] = {
    json: { sha: mergeSha, parents: [{ sha: baseSha }, { sha: headSha }] },
  };
}

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "spi-merge-send-")));
  forge = join(directory, "forge");
  path = join(directory, "bin");
  configPath = join(directory, "config.json");
  commandIndex = 0;
  mkdirSync(path);
  mkdirSync(forge);
  cpSync(new URL("./fixtures/merge-pr-gh.mjs", import.meta.url), join(path, "gh"));
  replies = { user: { json: account }, [sendKey]: { stderr: `${ack}\n` } };
  const templateRepo = need(captured.github.data?.repos[TEMPLATE_REPO]);
  replies.r_template = {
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
    Object.assign(replies, fixture.routes, {
      [alias]: { json: { data: { [alias]: fixture.graph } } },
    });
  }
  graphPull({});
  replies.lookup = {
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
  saved = undefined;
  beforeCommand = undefined;
});

afterEach(async () => {
  try {
    await dispose?.();
  } finally {
    dispose = undefined;
    await rm(directory, { recursive: true, force: true });
  }
});

const log = () => join(directory, "gh.log");
function writeConfig(waitAtSend = false, file = configPath) {
  writeFileSync(file, JSON.stringify({ cwd: forge, log: log(), replies, forbidden, waitAtSend }));
}
function commands() {
  if (!existsSync(log())) return [];
  return readFileSync(log(), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}
const sends = () => commands().filter(([command]) => command === "pr" || command === "workflow");

function fixtureExec(): Exec {
  const host = new HostExec({
    appData: directory,
    capturedPath: path,
    installer: { binDir: async () => path },
    env: {
      PATH: path,
      ...Object.fromEntries(forbidden.map((key) => [key, "fixture-secret-value"])),
    },
  });
  const prepare = (
    cmd: string,
    args: string[],
    opts?: ExecOptions,
  ): [string, string[], ExecOptions] => {
    expect(cmd).toBe("gh");
    beforeCommand?.(args, opts);
    const file = join(directory, `gh-${++commandIndex}.json`);
    writeConfig(false, file);
    return [process.execPath, [join(path, "gh"), file, ...args], { ...opts, cwd: forge }];
  };
  return {
    runText: (cmd, args, opts) => host.runText(...prepare(cmd, args, opts)),
    runJSON: <T>(cmd: string, args: string[], opts?: ExecOptions) =>
      host.runJSON<T>(...prepare(cmd, args, opts)),
  };
}

async function collect(exec: Exec, roster = services): Promise<SavedSweep> {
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
async function validSweep(exec = fixtureExec()): Promise<SavedSweep> {
  baseline ??= await collect(exec);
  const { facts, reads, context } = need(baseline.actionEvidence);
  const copiedReads = structuredClone(reads);
  return {
    ...baseline,
    reads: copiedReads,
    actionEvidence: { facts: structuredClone(facts), reads: copiedReads, context },
  };
}

async function mergeReadySweep(exec: Exec) {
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

it.each([
  ["short sleep", 5, "active", undefined],
  ["long sleep", 31, "paused", "asleep"],
  ["Copilot pause", 31, "paused", undefined],
  ["operator pause", 31, "paused", undefined],
  ["wake only", 5, "active", undefined],
  ["two short sleeps", 10, "active", undefined],
  ["short crash", 3, "active", undefined],
  ["away without power", 31, "paused", "away"],
  ["finish first", 31, "active", undefined],
  ["crossed sync", 5, "paused", "closed"],
  ["unread schedule", 5, "paused", "asleep"],
  ["different schedules", 5, "paused", "asleep"],
  ["quit and relaunch", 120, "paused", "closed"],
] as const)("covers a %s return on real host evidence", async (kind, minutes, state, reason) => {
  const exec = fixtureExec();
  const sweep = await mergeReadySweep(exec);
  const source = need(sweep.actionEvidence);
  const rawCron = (at: number) => {
    const date = new Date(at);
    return { text: `  - cron: '${date.getUTCMinutes()} ${date.getUTCHours()} * * *'` };
  };
  const covered = +source.context.clock.now();
  const minute = 60_000;
  const cron = rawCron(covered + (kind === "crossed sync" ? -2 : 120) * minute);
  for (const [i, { alias, name, repository, pr }] of forks.entries()) {
    const { graph } = fixtureFork(name, repository, pr);
    const parsed = parseGithub(
      {
        [alias]: {
          ...graph,
          ...(i === 0 && kind === "unread schedule"
            ? {}
            : {
                syncTemplate: i === 0 && kind === "different schedules" ? rawCron(covered) : cron,
              }),
        },
      },
      source.context,
    );
    const fact = need(source.facts.github.data?.repos[name]);
    delete fact.syncCrons;
    const { syncCrons } = need(parsed.repos[name]);
    if (syncCrons) fact.syncCrons = syncCrons;
  }
  const read = need(phaseEvidence(sweep));
  expect(source.facts.github.data?.repos[TEMPLATE_REPO]?.syncCrons).toBeUndefined();
  expect(read.targetRead).toBe(true);
  const { sha, label, at } = need(read.model?.target);
  const commit = { sha, label, at };
  let t = covered - minutes * minute;
  const wall = vi.spyOn(Date, "now").mockImplementation(() => t);
  try {
    let { host } = open(exec, true);
    const threadId = host.engine.create({ scope: "template", rollout: commit.sha });
    const draft = {
      kind: "merge" as const,
      commit,
      targets: forks.map(({ name, pr }, i) => ({
        repo: name,
        service: need(services[i]).id,
        number: pr.number,
        headSha: pr.headSha,
      })),
    };
    const card = host.phases.raise(threadId, draft);
    const input = { threadId, phaseId: card.id, confirmation: `merge ${draft.targets.length}` };
    host.phases.decide(input, draft, "You");
    const phase = () => need(host.phases.read(card.id));
    const actor =
      kind === "Copilot pause" ? "Copilot" : kind === "operator pause" ? "You" : undefined;
    if (actor) host.phases.operate("pause", { ...input, confirmation: "" }, actor);
    const sidebar = () => host.rollouts(threadId).phase?.sidebar;
    const attribution = actor === "Copilot" ? "Paused · by Copilot" : "Paused · by you";
    if (actor) expect(sidebar()).toBe(attribution);
    if (kind === "short crash" || kind === "crossed sync" || kind === "quit and relaunch") {
      if (kind === "quit and relaunch") await host.pauseRolloutForQuit();
      await dispose?.();
      t = covered;
      ({ host } = open(exec, true));
    } else {
      if (kind !== "wake only" && kind !== "away without power") host.rolloutPower(true);
      if (kind === "two short sleeps") {
        t += 4 * minute;
        host.rolloutPower(false);
        host.rolloutPower(true);
      }
      t = covered;
      if (kind === "away without power") host.phases.pauseIfAway();
      else host.rolloutPower(false);
    }
    if (kind === "finish first") {
      host.phases.operate(
        "finish-first",
        { ...input, confirmation: "" },
        "You",
        [],
        "f".repeat(40),
      );
      expect(host.phases.appPause(card.id)).toBeNull();
    }
    expect(host.phases.reopenedAt(card.id)?.lastSeen).toBe(covered - minutes * minute);
    if (phase().state === "paused")
      expect(phaseActions(host.phases, threadId, phase(), undefined, undefined)).not.toContain(
        "resume",
      );
    if (actor) expect(sidebar()).toBe(attribution);
    saved = sweep;
    await host.reconcileRolloutPhases();
    expect(host.phases.reopenedAt(card.id)).toBeUndefined();
    expect(phase().state).toBe(state);
    if (actor) {
      expect(sidebar()).toBe(attribution);
      expect(host.phases.appPause(card.id)).toBeNull();
    }
    if (reason) {
      expect(host.phases.appPause(card.id)).toEqual({ reason, ms: minutes * minute });
      expect(phaseActions(host.phases, threadId, phase(), undefined, undefined)).toContain(
        "resume",
      );
    }
    await host.reconcileRolloutPhases();
    const notes = rolloutHostFacts(host.engine.eventsSince(threadId, 0))
      .filter(({ text }) => text.startsWith("SPI Code last saw"))
      .map(({ text }) => text);
    expect(notes).toHaveLength(1);
    if (actor)
      expect(rolloutHostFacts(host.engine.eventsSince(threadId, 0))).toContainEqual({
        kind: "receipt",
        text: `Paused by ${actor === "Copilot" ? "Copilot" : "you"}. Nothing more is sent.`,
      });
    if (kind === "crossed sync") expect(notes[0]).toContain("scheduled runs and checks");
    if (kind === "unread schedule" || kind === "different schedules")
      expect(notes[0]).toContain("The scheduled sync could not be read.");
    expect(sends()).toEqual([]);
  } finally {
    wall.mockRestore();
  }
});

function open(exec = fixtureExec(), phases = false, mergeEnabled = true) {
  const database = join(directory, "store.sqlite");
  const db = openStore(database);
  const scopes = new ScopeRegistry(services);
  const requestSweep = vi.fn(async () => true);
  const host = openThreadHost({
    db,
    storePath: database,
    requestSweep,
    scopes,
    savedSweep: () => saved,
    git: stop,
    runtime: stop,
    workspaces: stop,
    forgeCwd: forge,
    exec,
    env: {
      ...(phases ? { SPI_CODE_ROLLOUT_PHASES: "1" } : {}),
      ...(mergeEnabled ? {} : { SPI_CODE_ROLLOUT: "0" }),
    },
  });
  dispose = async () => {
    await host.stop();
    db.close();
  };
  const threadId = host.engine.create({ scope: "program" });
  function raise(
    fork: string | ((name: string) => { repo: string } | { reason: string }) = repo,
    args: { number: number; fork?: string } = { number },
  ) {
    return mergePrTool({ cards: host.cards, latest: () => saved }, fork, {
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

function cardId(offer: unknown): string {
  expect(offer, JSON.stringify(offer)).toMatchObject({ raised: true });
  return (offer as { id: string }).id;
}

it("keeps the flag-off refusal key order if another card wins the raise", async () => {
  const exec = fixtureExec();
  saved = await validSweep(exec);
  const { host, raise } = open(exec);
  vi.spyOn(host.cards, "raise").mockReturnValueOnce({
    raised: false,
    id: "other-card",
    state: "pending",
    threadId: "other-thread",
    count: 1,
  });
  const refusal = await raise();
  expect(refusal).toMatchObject({ raised: false, id: "other-card" });
  expect(Object.keys(refusal as object)).toEqual([
    "raised",
    "id",
    "state",
    "threadId",
    "count",
    "reason",
  ]);
});

it("recomputes the named merge heads from captured single-fork proofs at approval", async () => {
  saved = await validSweep();
  const { host } = open(fixtureExec(), true);
  const sha = need(phaseEvidence(saved)?.model?.target.sha);
  const id = host.engine.create({ scope: "template", rollout: sha });
  const card = host.raisePhase(id, "merge");
  expect(card.targets).toContainEqual({ repo, service: "legal", number, headSha });
  const source = need(saved.actionEvidence);
  const proof = need(source.facts.template.data?.proofs?.[templateProofKey(repo, number)]);
  proof.reviews = need(proof.reviews).map((review) => ({ ...review, headSha: other }));
  expect(() =>
    host.decidePhase({
      threadId: id,
      phaseId: card.id,
      confirmation: `merge ${card.targets.length}`,
    }),
  ).toThrow(
    expect.objectContaining({
      code: "phase_void",
      message: expect.stringMatching(/raise a new start card/i),
    }),
  );
  expect(host.phases.queued(card.id)).toEqual([]);
  expect(commands().filter((args) => args[0] === "pr" || args[0] === "workflow")).toEqual([]);
});

it("names a next sync still to come in the plan, though the sweep was read before it", async () => {
  saved = await validSweep();
  const { host } = open(fixtureExec(), true);
  const sha = need(phaseEvidence(saved)?.model?.target.sha);
  const id = host.engine.create({ scope: "template", rollout: sha });
  const repos = need(need(saved.actionEvidence).facts.github.data?.repos);
  for (const fact of Object.values(repos)) fact.syncCrons = ["0 2 * * 3"];
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-11-20T12:00:00Z") });
  try {
    expect(host.rollouts(id).phase?.plan?.sync).toBe("2026-11-25T02:00:00.000Z");
  } finally {
    vi.useRealTimers();
  }
});

it("reads a start card's words from the live plan and refuses a start once the rollout ended", async () => {
  saved = await validSweep();
  const { host } = open(fixtureExec(), true);
  const sha = need(phaseEvidence(saved)?.model?.target.sha);
  const id = host.engine.create({ scope: "template", rollout: sha });
  const card = host.raisePhase(id, "merge");
  const read = () => host.readPhase({ threadId: id }).words;
  expect(host.readPhase({ threadId: id }).phaseId).toBe(card.id);
  expect(read()).toMatchObject({
    order: "not-read",
    now: "not-read",
    wait: "not-read",
    sync: "not-read",
  });
  const repos = need(need(saved.actionEvidence).facts.github.data?.repos);
  for (const { repo } of services) need(repos[repo]).syncCrons = ["0 2 * * 3"];
  expect(read()).toMatchObject({
    now: 0,
    wait: 2,
    sync: { at: "2026-11-11T02:00:00.000Z", quietFrom: "2026-11-11T01:30:00.000Z" },
  });
  repos[repo] = { ...need(repos[repo]), syncCrons: ["0 1 * * 3"] };
  expect(read()?.sync).toBe("not-read");
  for (const { repo } of services) need(repos[repo]).syncCrons = ["not a cron"];
  expect(read()?.sync).toBe("not-read");
  for (const { repo } of services) need(repos[repo]).syncCrons = [];
  expect(read()?.sync).toBe("none");
  saved = undefined;
  expect(read()).toMatchObject({ order: "not-read", now: "not-read", sync: "not-read" });
  host.operatePhase("end", { threadId: id, phaseId: card.id, confirmation: "" });
  expect(read()).toBeUndefined();
  expect(() => host.raisePhase(id, "merge")).toThrow(
    "This rollout was ended. Nothing more is sent from this thread. Plan rollout › on the Template tab opens a new thread that plans only what is left.",
  );
});

it("refuses an approval while the words it agrees to are not read and keys them by order and sync", async () => {
  saved = await validSweep();
  const { host } = open(fixtureExec(), true);
  const sha = need(phaseEvidence(saved)?.model?.target.sha);
  const id = host.engine.create({ scope: "template", rollout: sha });
  const card = host.raisePhase(id, "merge");
  const words = () => need(host.readPhase({ threadId: id }).words);
  const repos = need(need(saved.actionEvidence).facts.github.data?.repos);
  for (const { repo } of services) need(repos[repo]).syncCrons = ["0 2 * * 3"];
  const drawn = words();
  expect(drawn.order).toBe("not-read");
  expect(() =>
    host.decidePhase({
      threadId: id,
      phaseId: card.id,
      confirmation: `merge ${card.targets.length}`,
      revision: drawn.revision,
    }),
  ).toThrow("GitHub was not read. Try again after a read.");
  expect(host.readPhase({ threadId: id }).phase.state).toBe("not-approved");
  expect(words().revision).toBe(drawn.revision);
  for (const { repo } of services) need(repos[repo]).syncCrons = ["0 3 * * 3"];
  expect(words().revision).not.toBe(drawn.revision);
});

it("raises and approves Start merging through the operator port", async () => {
  const exec = fixtureExec();
  saved = await mergeReadySweep(exec);
  const db = openStore(join(directory, "route.sqlite"));
  const engine = new ThreadEngine<never>(db, {
    runtime: { run: async () => {} },
    workspace: { resolve: () => ({ cwd: "." }) },
    context: { prepare: () => ({ instructions: "", attachments: [] }) },
    tools: { offer: () => [] },
  });
  const threadId = engine.create({
    scope: "template",
    rollout: need(phaseEvidence(saved)?.model?.target.sha),
  });
  await engine.shutdown();
  const routes = new ThreadRoutes({
    db,
    storePath: join(directory, "route.sqlite"),
    scopes: new ScopeRegistry(services),
    savedSweep: () => saved,
    env: { SPI_CODE_ROLLOUT_PHASES: "1" },
    git: stop,
    runtime: stop,
    workspaces: stop,
    exec,
    forgeCwd: forge,
  });
  const results: Message[] = [];
  let receive: (event: { data: unknown }) => void = stop;
  const detach = attachHostPort(
    {
      on: (_, listener) => {
        receive = listener;
      },
      start: () => {},
      postMessage: (message) => results.push(message as Message),
    },
    process.pid,
    routes.routes,
  );
  dispose = async () => {
    detach();
    await routes.stop();
    db.close();
  };
  const request = (type: string, payload: object) =>
    receive({
      data: { version: PROTOCOL_VERSION, id: "operator", kind: "request", type, payload },
    });
  request("thread.phase.merge", { threadId });
  await vi.waitFor(() => expect(results.at(-1)).toMatchObject({ type: "thread.phase.changed" }));
  const offered = results.at(-1);
  if (offered?.type !== "thread.phase.changed" || !offered.payload.card)
    throw new Error("The operator port did not offer Start merging.");
  const card = offered.payload.card;
  if (card.kind !== "merge") throw new Error("The operator port offered the wrong phase.");
  request("thread.phase.read", { threadId, phaseId: card.id });
  await vi.waitFor(() =>
    expect(results.at(-1)).toMatchObject({ type: "thread.phase.read-result" }),
  );
  const drawn = results.at(-1);
  if (drawn?.type !== "thread.phase.read-result") throw new Error("Start merging was not read.");
  const words = need(drawn.payload.words);
  expect(words.order).toMatchObject({ deploys: true });
  expect(sends()).toEqual([]);
  request("thread.phase.decide", { threadId, phaseId: card.id, confirmation: "" });
  await vi.waitFor(() =>
    expect(results.at(-1)).toMatchObject({ type: "error", payload: { code: "phase_refused" } }),
  );
  request("thread.phase.decide", {
    threadId,
    phaseId: card.id,
    confirmation: `merge ${card.targets.length}`,
    revision: words.revision,
  });
  await vi.waitFor(() =>
    expect(results.at(-1)).toMatchObject({
      type: "thread.phase.changed",
      payload: { phaseId: card.id },
    }),
  );
  expect(routes.needsRolloutRead()).toBe(true);
});

it.each([
  "merged",
  "queued",
  "auto-merge",
  "new approval",
  "approval in the Start second",
  "base requires a queue",
  "unread",
  "approval time unread",
])(
  "executes an operator-started Merge through the shared bindings and reads: %s",
  async (change) => {
    const exec = fixtureExec();
    saved = await mergeReadySweep(exec);
    const source = need(saved.actionEvidence);
    const main = need(source.facts.github.data?.repos[TEMPLATE_REPO]?.head?.sha);
    replies[`repos/${TEMPLATE_REPO}/commits/main`] = { json: { sha: main } };
    const { host } = open(exec, true);
    const sha = need(phaseEvidence(saved)?.model?.target.sha);
    const threadId = host.engine.create({ scope: "template", rollout: sha });
    const card = host.raisePhase(threadId, "merge");
    host.decidePhase({
      threadId,
      phaseId: card.id,
      confirmation: `merge ${card.targets.length}`,
      revision: need(host.readPhase({ threadId }).words).revision,
    });
    if (change === "new approval" || change === "approval in the Start second") {
      const { at } = need(need(host.phases.read(card.id)).authorization);
      replies[reviewsUrl] = {
        json: [
          {
            ...review(headSha),
            submitted_at: new Date(
              Math.floor(at / 1000) * 1000 + (change === "new approval" ? 1000 : 0),
            ).toISOString(),
          },
        ],
      };
    }
    if (change === "approval time unread")
      replies[reviewsUrl] = { json: [{ ...review(headSha), submitted_at: null }] };
    if (change === "base requires a queue") graphPull({ isMergeQueueEnabled: true });
    if (change === "unread") replies.fork = { exit: 1 };
    beforeCommand = (args) => {
      if (args.join(" ") !== sendKey) return;
      if (change === "merged") setMerged(snapshot.sweptAt);
      if (change === "queued" || change === "auto-merge") {
        setMerged(snapshot.sweptAt);
        const row = {
          nameWithOwner: repo,
          pullRequest: {
            number,
            state: "MERGED",
            headRefOid: headSha,
            mergeQueueEntry: change === "queued" ? { id: "queue" } : null,
            autoMergeRequest: change === "auto-merge" ? { mergeMethod: "MERGE" } : null,
            mergeCommit: { oid: mergeSha },
          },
        };
        replies.lookup = { json: { data: { repository: row } } };
      }
    };
    await host.reconcileAll(() => false);
    const sent = ["merged", "queued", "auto-merge"].includes(change);
    expect(sends()).toEqual(sent ? [mergeArgv] : []);
    expect(host.phases.attempt(card.id, "legal")).toMatchObject({
      state:
        change === "merged"
          ? "applied"
          : sent
            ? "unknown"
            : change === "unread" || change === "approval time unread"
              ? "pending"
              : "failed",
    });
    await host.reconcileAll(() => false);
    expect(sends()).toEqual(sent ? [mergeArgv] : []);
  },
);

it("does not send an active approved Merge reopened with SPI_CODE_ROLLOUT=0", async () => {
  const exec = fixtureExec();
  saved = await mergeReadySweep(exec);
  const source = need(saved.actionEvidence);
  replies[`repos/${TEMPLATE_REPO}/commits/main`] = {
    json: { sha: need(source.facts.github.data?.repos[TEMPLATE_REPO]?.head?.sha) },
  };
  const { host } = open(exec, true);
  const threadId = host.engine.create({
    scope: "template",
    rollout: need(phaseEvidence(saved)?.model?.target.sha),
  });
  const card = host.raisePhase(threadId, "merge");
  host.decidePhase({
    threadId,
    phaseId: card.id,
    confirmation: `merge ${card.targets.length}`,
    revision: need(host.readPhase({ threadId }).words).revision,
  });
  await dispose?.();
  const reopened = open(exec, true, false).host;
  expect(reopened.phases.read(card.id)?.state).toBe("active");
  await reopened.reconcileAll(() => false);
  expect(sends()).toEqual([]);
  expect(reopened.phases.queued(card.id)).toEqual(card.targets);
});

it("sends on the approved binding even when a full sweep supersedes the scoped read", async () => {
  const exec = fixtureExec();
  saved = await mergeReadySweep(exec);
  const previous = saved;
  const source = need(previous.actionEvidence);
  const at = source.context.clock.now();
  const slot = new Date(+at - 60 * 60_000);
  slot.setUTCMinutes(0, 0, 0);
  const repos = need(source.facts.github.data?.repos);
  for (const fact of Object.values(repos)) fact.syncCrons = [`0 ${slot.getUTCHours()} * * *`];
  const main = need(repos[TEMPLATE_REPO]?.head?.sha);
  source.facts.rolloutRead = {
    at: at.toISOString(),
    templateMain: main,
    forks: Object.fromEntries(
      services.map(({ repo }) => [
        repo,
        {
          repo,
          slot: slot.toISOString(),
          readAt: at.toISOString(),
          scheduledRun: "ended" as const,
          checksEnded: true,
        },
      ]),
    ),
  };
  replies[`repos/${TEMPLATE_REPO}/commits/main`] = { json: { sha: main } };
  const { host } = open(exec, true);
  const threadId = host.engine.create({
    scope: "template",
    rollout: need(phaseEvidence(saved)?.model?.target.sha),
  });
  const card = host.raisePhase(threadId, "merge");
  host.decidePhase({
    threadId,
    phaseId: card.id,
    confirmation: `merge ${card.targets.length}`,
    revision: need(host.readPhase({ threadId }).words).revision,
  });
  let fullSweep: Promise<void> | undefined;
  let duringBinding = false;
  let liveReads = 0;
  beforeCommand = (args) => {
    if (args.includes(`repos/${TEMPLATE_REPO}/commits/main`)) liveReads++;
    if (!fullSweep && liveReads === 1) {
      const now = new Date(+at + 1000);
      const reads = {
        ...source.reads,
        github: need(source.reads.github).map((row) =>
          row.object === TEMPLATE_REPO ? { ...row, observedAt: now.toISOString() } : row,
        ),
      };
      saved = {
        ...previous,
        reads,
        actionEvidence: {
          ...source,
          facts: structuredClone(source.facts),
          reads,
          context: { ...source.context, clock: { now: () => now } },
        },
      };
      expect(phaseEvidence(saved)?.schedule.currentReadAt).toBeUndefined();
      fullSweep = host.reconcileAll(() => false);
      return;
    }
    if (args.join(" ") === sendKey) {
      duringBinding = fullSweep !== undefined && liveReads === 1;
      setMerged(snapshot.sweptAt);
    }
  };
  await host.reconcileAll(undefined, undefined, true);
  expect(duringBinding).toBe(true);
  expect(sends()).toEqual([mergeArgv]);
  await fullSweep;
  expect(sends()).toEqual([mergeArgv]);
});

function mergeSimulation(
  saved: SavedSweep,
  seed: number,
  scheduled = false,
  excluded = false,
  wide = false,
) {
  const baseline = need(phaseEvidence(saved));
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
      refusalExit: 1,
    };
  });
  const db = new DatabaseSync(":memory:");
  migrate(db);
  let canSettle = false;
  const engine = new ThreadEngine<never>(db, {
    runtime: { run: async () => {} },
    workspace: { resolve: () => ({ cwd: "." }) },
    context: { prepare: () => ({ instructions: "", attachments: [] }) },
    tools: { offer: () => [] },
    blocksSettlement: () => !canSettle,
  });
  let phases = new PhaseStore(db, engine, true, undefined, () => t);
  const cards = new CardStore(db, engine, undefined, undefined, undefined, true);
  const threadId = engine.create({ scope: "template", rollout: commit.sha });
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
  const phase = phases.raise(threadId, draft);
  const input = { threadId, phaseId: phase.id, confirmation: `merge ${draft.targets.length}` };
  phases.decide(input, draft, "You");
  let abort = new AbortController();
  let latest: PhaseEvidence;
  let stopAt = Infinity;
  let calls = 0;
  let intercept: ((command: string) => void | Promise<void>) | undefined;
  let rolloutScope: "marker" | "mixed" | undefined;
  let liveMain = commit.sha;
  let observedMain = liveMain;
  let target = commit;
  let provedNewer = false;
  const log: string[] = [];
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
  const exec: Exec = {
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
        if (row.failedSend) {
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
      if (path === "user") return ok(account);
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
  };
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
    sendsAt,
    activeStates,
    engine,
    read,
    repeatRead,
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
      phases = new PhaseStore(db, engine, enabled, undefined, () => t);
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

it("releases the scheduled Merge gate on captured missing-marker answers and finishes the rollout", async () => {
  const sim = mergeSimulation(await validSweep(), 9, true);
  try {
    for (const { repo, fixture } of sim.rows) {
      Object.assign(fixture.routes, {
        [`repos/${repo}/actions/workflows/validate.yml/runs?status=success&branch=main&event=push&per_page=10`]:
          {
            json: { total: 0, runs: [] },
          },
      });
    }
    sim.tick(16 * 60_000);
    await expect(sim.readScope()).resolves.toEqual({ failed: false });
    await sim.drive();
    expect(sim.log).toEqual([]);

    sim.tick(10 * 60_000);
    await expect(sim.readScope(true)).resolves.toEqual({ failed: true });
    await sim.drive();
    expect(sim.log).toEqual([]);
    expect(sim.plan.gate).toMatchObject({ code: "scheduled-sync", forks: ["first"] });

    await expect(sim.readScope()).resolves.toEqual({ failed: false });
    await sim.drive();
    expect(sim.log).toEqual(["first"]);

    for (let minute = 0; minute < 20; minute++) {
      sim.tick();
      await sim.readScope();
      await sim.drive();
    }
    expect([...sim.log].sort()).toEqual(sim.rows.map(({ service }) => service).sort());
    const { threadId, phaseId } = sim.input;
    expect(sim.phases.readStored({ threadId, phaseId }).phase.state).toBe("done");
  } finally {
    await sim.close();
  }
});

it.each([0, 70, 140])(
  "keeps Merge safe through 70 seeded fleets, starting at %d",
  async (start) => {
    const captured = await validSweep();
    for (let seed = start + 1; seed <= start + 70; seed++) {
      const mode = seed % 10;
      const sim = mergeSimulation(captured, seed, mode === 4, mode === 2);
      try {
        const last = need(sim.rows.at(-1));
        if (mode === 0) last.changedHead = true;
        if (mode === 1) last.approvalGone = true;
        if (mode === 2) last.approvalGone = false;
        if (mode === 3) need(sim.rows[0]).red = true;
        if (mode === 5) need(sim.rows[0]).unread = true;
        if (mode === 6) need(sim.rows[0]).filtered = true;
        if (mode === 7) last.otherCommit = true;
        if (mode === 8) last.auto = true;
        sim.read();
        for (let minute = 0; minute < 50; minute++) {
          await sim.drive();
          sim.tick();
        }
        const wanted = mode === 3 || mode === 5 ? 1 : [0, 1, 2, 7, 8].includes(mode) ? 4 : 5;
        const { threadId, phaseId } = sim.input;
        const stored = sim.phases.readStored({ threadId, phaseId });
        expect(
          sim.log,
          `seed ${seed}: ${sim.calls} calls, ${JSON.stringify(stored.phase.targets)}; ${JSON.stringify(sim.plan)}`,
        ).toHaveLength(wanted);
        if (mode === 3)
          expect(stored.phase.stops).toMatchObject([{ code: "main-failed", service: "first" }]);
        if ([0, 1, 2, 7, 8].includes(mode))
          expect(stored.phase.state, `seed ${seed}`).toBe("finished");
        if ([4, 6, 9].includes(mode)) expect(stored.phase.state).toBe("done");
      } finally {
        await sim.close();
      }
    }
  },
  60_000,
);

async function driveMerge(sim: ReturnType<typeof mergeSimulation>, minutes = 20) {
  sim.read();
  for (let i = 0; i < minutes; i++) {
    await sim.drive();
    sim.tick();
  }
}

it.each([72, 173, 274])(
  "keeps a five-wide Merge batch through equivalent read commits: seed %i",
  async (seed) => {
    const sim = mergeSimulation(await validSweep(), seed, false, false, true);
    try {
      sim.read();
      await sim.drive();
      expect(sim.log).toEqual(["first"]);
      sim.tick(5 * 60_000);
      let word = seed;
      let readCommits = 0;
      sim.onSend(() => {
        word = (Math.imul(word, 1664525) + 1013904223) >>> 0;
        if (readCommits === 0 || word % 3 !== 0) {
          sim.repeatRead();
          readCommits++;
        }
      });
      await sim.drive();
      expect(sim.log.slice(1)).toHaveLength(5);
      sim.restart();
      sim.tick(5 * 60_000);
      await sim.drive();
      expect(sim.log).toHaveLength(8);
      expect(new Set(sim.log).size).toBe(8);
      expect(readCommits).toBeGreaterThan(0);
    } finally {
      await sim.close();
    }
  },
);

it.each([
  { change: "scoped", sends: 5 },
  { change: "sweep", sends: 5 },
  { change: "own merge", sends: 5, ownMerge: true },
  { change: "sibling PR behind", sends: 5, ownMerge: true, behind: true },
  { change: "push run at merge SHA", sends: 5, ownMerge: true, push: true },
  {
    change: "sibling PR behind and push run at merge SHA",
    sends: 5,
    ownMerge: true,
    behind: true,
    push: true,
  },
  { change: "sibling PR head moved", sends: 2, ownMerge: true, behind: true, push: true },
  { change: "push run at another SHA", sends: 2, ownMerge: true, behind: true, push: true },
  {
    change: "another fork's sibling PR behind",
    sends: 2,
    ownMerge: true,
    behind: true,
    push: true,
  },
  { change: "sibling PR lost approval", sends: 2, ownMerge: true, behind: true, push: true },
  { change: "changed sent fork", sends: 1 },
  { change: "environment", sends: 1 },
])(
  "checks read equivalence during the next Merge binding: $change",
  async ({ change, sends, ownMerge, behind, push }) => {
    const sim = mergeSimulation(await validSweep(), 72, true, false, true);
    try {
      sim.tick(29 * 60_000);
      sim.read();
      await sim.drive();
      expect(sim.log).toEqual(["first"]);
      sim.tick(5 * 60_000);
      let fired = false;
      let changedAgain = false;
      const pullRequests = (evidence: NonNullable<PhaseEvidence>, repo: string, prs: PrFact[]) => {
        const github = need(evidence.source.facts.github.data);
        const row = need(github.repos[repo]);
        row.prs = prs;
        row.openPrs = prs.length;
        need(github.lists?.[repo]).pullRequests.data = { rows: prs, total: prs.length };
      };
      const mainRun = (
        evidence: NonNullable<PhaseEvidence>,
        row: (typeof sim.rows)[number],
        sha: string,
      ) => {
        const runs = need(evidence.source.facts.runs.data?.[row.repo]).main;
        const at = new Date(sim.t).toISOString();
        runs.unshift({
          id: 990 + runs.length,
          name: "Validation",
          path: ".github/workflows/validate.yml",
          event: "push",
          status: "in_progress",
          createdAt: at,
          updatedAt: at,
          sha,
          title: `Merge pull request #${row.number}`,
          url: `${row.pr.url}/checks`,
          attempt: 1,
        });
      };
      const alterSibling = (
        evidence: NonNullable<PhaseEvidence>,
        repo: string,
        change: Partial<PrFact>,
      ) => {
        const prs = need(evidence.source.facts.github.data?.repos[repo]).prs;
        pullRequests(
          evidence,
          repo,
          prs.map((pr) => (pr.number === 900 ? { ...pr, ...change } : pr)),
        );
      };
      const showMerge = (evidence: NonNullable<PhaseEvidence>, row: (typeof sim.rows)[number]) => {
        const { repo, mergeSha, number } = row;
        const github = need(evidence.source.facts.github.data?.repos[repo]);
        github.head = { sha: mergeSha, at: new Date(sim.t).toISOString() };
        pullRequests(
          evidence,
          repo,
          github.prs.filter((pr) => pr.number !== number),
        );
        if (behind) alterSibling(evidence, repo, { mergeState: "BEHIND" });
        if (push) mainRun(evidence, row, mergeSha);
        const facts = need(evidence.model?.forks.find((fork) => fork.repo === repo)?.phaseEvidence);
        delete facts.pr;
        facts.mainMarker = sim.draft.commit.sha;
        facts.latestMerge = {
          sha: mergeSha,
          number,
          at: new Date(row.mergedAt).toISOString(),
          url: row.pr.url,
        };
        facts.latestSettlement = { state: "pending", why: "awaiting" };
      };
      const arm = () =>
        sim.interrupt(sim.calls + 1, (kind) => {
          const last = sim.rows.find(({ service }) => service === sim.log.at(-1));
          if (
            !fired &&
            kind === "read" &&
            last &&
            sim.log.length >= 2 &&
            sim.phases.attempt(sim.phase.id, last.service)?.state === "applied"
          ) {
            fired = true;
            if (change === "sweep") sim.fullSweep();
            else {
              const refreshed = sim.repeatRead();
              if (ownMerge) showMerge(refreshed, last);
              else if (change === "changed sent fork")
                need(refreshed.source.facts.github.data?.repos[last.repo]).prsUnread = true;
              else if (change === "environment") refreshed.environment = "held";
            }
          } else if (
            fired &&
            sends === 2 &&
            !changedAgain &&
            kind === "read" &&
            sim.log.length >= 3 &&
            last &&
            sim.phases.attempt(sim.phase.id, last.service)?.state === "applied"
          ) {
            changedAgain = true;
            const refreshed = sim.repeatRead();
            showMerge(refreshed, last);
            if (change === "sibling PR head moved")
              alterSibling(refreshed, last.repo, { headSha: "8".repeat(40) });
            else if (change === "push run at another SHA") mainRun(refreshed, last, "a".repeat(40));
            else if (change === "another fork's sibling PR behind") {
              const unsent = need(sim.rows.find(({ service }) => !sim.log.includes(service)));
              alterSibling(refreshed, unsent.repo, { mergeState: "BEHIND" });
            } else if (change === "sibling PR lost approval")
              alterSibling(refreshed, last.repo, { reviewDecision: "REVIEW_REQUIRED" });
          }
          arm();
        });
      arm();
      const committed = sim.read();
      if (ownMerge) {
        committed.source.facts.runs.data ??= {};
        const runs = committed.source.facts.runs.data;
        for (const { repo, pr } of sim.rows) {
          runs[repo] = { sync: [], template: [], cascade: [], main: [] };
          const { headMarker: _headMarker, ...sibling } = pr;
          pullRequests(committed, repo, [
            pr,
            {
              ...sibling,
              number: 900,
              title: "chore: refresh notices",
              head: "chore/notice-refresh/main",
              headSha: "9".repeat(40),
              url: `https://github.com/${repo}/pull/900`,
              draft: change !== "sibling PR lost approval",
              mergeState: "BLOCKED",
              reviewDecision:
                change === "sibling PR lost approval" ? "APPROVED" : "REVIEW_REQUIRED",
              labels: [],
            },
          ]);
        }
      }
      if (change === "scoped") {
        const model = need(committed.model);
        model.lanes.cap = 7;
        need(model.phaseEvidence).laneLoad.cap = 7;
      }
      if (change === "environment") {
        for (const fork of need(committed.model).forks)
          fork.borrow = {
            pr: false,
            merge: false,
            run: false,
            proved: { pr: true, merge: true, run: true },
          };
        for (const row of sim.rows) {
          const reviews = `${pullUrl(row.repo, row.number)}/reviews?per_page=100&page=1`;
          const routes = fixtureFork(row.repo, row.base, row.pr, "docs/adr.md").routes;
          routes[reviews] = need(row.fixture.routes[reviews]);
          Object.assign(row.fixture.routes, routes);
        }
      }
      await sim.drive(undefined, () => (change === "sweep" && fired ? undefined : committed));
      expect(fired).toBe(true);
      expect(sim.log.slice(1)).toHaveLength(sends);
      if (sends === 2) expect(changedAgain).toBe(true);
    } finally {
      await sim.close();
    }
  },
);

it.each([11, 333, 9001, 4242, 77777, 123, 5150, 8080])(
  "keeps the seat 2 forge oracle through seeded reads: %i",
  async (seed) => {
    const sim = mergeSimulation(await validSweep(), seed, false, false, true);
    try {
      let word = seed;
      let reads = 0;
      const arm = () =>
        sim.interrupt(sim.calls + 1, () => {
          word = (Math.imul(word, 1664525) + 1013904223) >>> 0;
          if ((word >>> 16) % 12 === 0) {
            sim.repeatRead();
            reads++;
          }
          arm();
        });
      arm();
      sim.read();
      for (let i = 0; i < 60; i++) {
        await sim.drive();
        expect(sim.plan.stops).toEqual([]);
        sim.tick();
        if (i === 17) {
          sim.restart();
          arm();
        }
      }
      expect(new Set(sim.log).size).toBe(sim.log.length);
      expect(sim.log).toHaveLength(8);
      expect(reads).toBeGreaterThan(0);
    } finally {
      await sim.close();
    }
  },
  60_000,
);

it("does not stop on search's December 14 scheduled run timing", async () => {
  const sim = mergeSimulation(await validSweep(), 72, true);
  try {
    sim.scheduledHistory(
      21 * 60_000 + 31_000,
      [
        [21, "08:17:34", "08:17:57"],
        [20, "08:13:13", "08:13:37"],
        [19, "08:12:07", "08:12:30"],
        [18, "08:13:50", "08:14:12"],
        [17, "08:14:55", "08:15:07"],
        [16, "08:17:07", "08:17:20"],
        [15, "08:19:12", "08:19:24"],
        [14, "08:21:11", "08:21:31"],
        [13, "08:17:37", "08:17:57"],
        [12, "08:17:32", "08:17:50"],
      ].map(([date, start, end]) => ({
        created_at: `2026-12-${date}T${start}Z`,
        updated_at: `2026-12-${date}T${end}Z`,
      })),
    );
    await driveMerge(sim, 50);
    expect(sim.log).toHaveLength(5);
    expect(
      sim.engine
        .eventsSince(sim.input.threadId, 0)
        .filter((event) => event.type === "thread.note" && event.kind === "stop"),
    ).toEqual([]);
  } finally {
    await sim.close();
  }
});

it.each(["no scoped row", "stale sweep", "unread fork"] as const)(
  "does not start a scheduled clock from a %s hours after the slot",
  async (mode) => {
    const sim = mergeSimulation(await validSweep(), 72, true, false, true);
    try {
      for (let i = 0; i < 12; i++) {
        sim.tick(20 * 60_000);
        sim.phases.markSeen();
      }
      sim.delayScheduled(mode === "unread fork" ? "not read" : "running");
      if (mode === "no scoped row") {
        const evidence = sim.read();
        evidence.schedule = { crons: evidence.schedule.crons };
        delete evidence.source.facts.rolloutRead;
      } else {
        sim.read();
        if (mode === "stale sweep") sim.fullSweep();
      }
      await sim.drive();
      expect(sim.plan.gate).toMatchObject({ code: "scheduled-sync" });
      if (mode !== "no scoped row") expect(sim.plan.gate).toMatchObject({ forks: ["last"] });
      expect(sim.plan.stops).toEqual([]);
      expect(sim.log).toEqual([]);
      expect(
        sim.engine
          .eventsSince(sim.input.threadId, 0)
          .filter((event) => event.type === "thread.note" && event.kind === "stop"),
      ).toEqual([]);
    } finally {
      await sim.close();
    }
  },
);

it("does not schedule a wait for a done or closed phase", async () => {
  const sim = mergeSimulation(await validSweep(), 72, true);
  try {
    await driveMerge(sim, 55);
    expect(sim.log).toHaveLength(5);
    sim.delayScheduled("running");
    const evidence = sim.read();
    const phase = need(sim.phases.read(sim.phase.id));
    for (const state of ["active", "ended"] as const) {
      const view = sim.runner.view(evidence, { ...phase, state });
      expect(view.plan.gate?.code).toBe("inactive");
      expect(view.waits.filter(({ id }) => id.includes(":sync:scheduled:"))).toEqual([]);
    }
  } finally {
    await sim.close();
  }
});

it.each([
  "changed fact",
  "campaign",
  "scope",
  "scope read time",
  "scope current",
  "list read time",
  "pause",
  "newer commit",
  "stop",
  "quiet time",
] as const)("stops a Merge batch before the next write on a %s", async (change) => {
  const sim = mergeSimulation(await validSweep(), 72, change === "quiet time", false, true);
  try {
    if (change === "quiet time") sim.tick(25 * 60_000);
    sim.read();
    await sim.drive();
    sim.tick(5 * 60_000);
    if (change === "quiet time") {
      const near = sim.slot + (24 * 60 - 30) * 60_000 - 1_000;
      while (sim.t < near) {
        sim.tick(Math.min(20 * 60_000, near - sim.t));
        sim.phases.markSeen();
      }
    }
    if (change === "scope current") {
      const snapshot = sim.read();
      need(snapshot.source.facts.rolloutRead?.forks[need(sim.rows.at(-1)).repo]).scheduledRun =
        "running";
    }
    sim.onSend(() => {
      if (change === "pause")
        sim.phases.operate("pause", { ...sim.input, confirmation: "" }, "You");
      else if (change === "newer commit") sim.moveMain(true);
      else if (change === "quiet time") sim.repeatRead(2_000);
      else if (change === "stop") {
        const { service, repo, run } = need(sim.rows.at(-1));
        sim.phases.updateStops(sim.phase.id, [
          {
            service,
            repo,
            id: `${repo}:main:${run}`,
            code: "main-failed",
            run,
            at: new Date(sim.t).toISOString(),
          },
        ]);
      } else {
        const next = sim.repeatRead();
        const { repo } = need(sim.rows.at(-1));
        const scope = need(next.source.facts.rolloutRead);
        if (change === "campaign")
          next.source.facts.rolloutCampaign = { from: next.now.toISOString() };
        else if (change === "scope") need(scope.forks[repo]).checksEnded = false;
        else if (change === "scope read time") need(scope.forks[repo]).readAt = null;
        else if (change === "scope current") delete next.schedule.currentReadAt;
        else if (change === "list read time") {
          const list = need(next.source.facts.github.data?.lists?.[repo]).pullRequests;
          list.read = { ...list.read, observedAt: new Date(+next.now - 2000).toISOString() };
        } else need(need(next.source.facts.github.data).repos[repo]).prsUnread = true;
      }
    });
    await sim.drive();
    expect(sim.log).toHaveLength(2);
  } finally {
    await sim.close();
  }
});

it.each([
  [476, "never started"],
  [577, "running"],
] as const)(
  "stops a Merge for an unended scheduled run across restart: seed %i (%s)",
  async (seed, state) => {
    const sim = mergeSimulation(await validSweep(), seed, true);
    try {
      sim.delayScheduled(state);
      await driveMerge(sim, 74);
      expect(sim.log).toEqual([]);
      expect(sim.plan.stops).toEqual([]);
      sim.restart();
      await driveMerge(sim, 2);
      expect(sim.plan.stops).toMatchObject([
        {
          code: "step-limit",
          step: "sync",
          service: "last",
          at: new Date(sim.slot + 60 * 60_000).toISOString(),
        },
      ]);
      await driveMerge(sim, 12);
      expect(sim.plan.stops).toHaveLength(1);
      expect(sim.log).toEqual([]);
      if (state === "running") {
        sim.delayScheduled(undefined);
        await driveMerge(sim, 45);
        expect(sim.plan.stops).toEqual([]);
        expect(sim.log).toHaveLength(5);
        expect(new Set(sim.log).size).toBe(5);
      }
    } finally {
      await sim.close();
    }
  },
);

it("keeps one unanswered main failure, then raises a different failure on the same fork", async () => {
  const sim = mergeSimulation(await validSweep(), 72);
  try {
    const first = need(sim.rows[0]);
    first.red = true;
    await driveMerge(sim, 6);
    const failure = need(sim.plan.stops[0]);
    expect(failure).toMatchObject({ code: "main-failed", run: first.run });
    first.runAttempt++;
    sim.restart();
    await driveMerge(sim, 125);
    expect(sim.plan.stops.map(({ id }) => id)).toEqual([failure.id]);
    const notes = () =>
      sim.engine
        .eventsSince(sim.input.threadId, 0)
        .filter((event) => event.type === "thread.note" && event.kind === "stop");
    expect(notes()).toHaveLength(1);
    first.red = false;
    first.greenAt = sim.t + 65 * 60_000;
    await driveMerge(sim, 62);
    expect(sim.plan.stops.map(({ id }) => id)).toEqual([failure.id]);
    first.greenAt = sim.t;
    await sim.drive();
    sim.read();
    await sim.drive();
    expect(sim.plan.stops).toEqual([]);
    first.red = true;
    first.runAttempt++;
    sim.read();
    await sim.drive();
    expect(sim.plan.stops).toContainEqual(
      expect.objectContaining({ code: "main-failed", run: first.run, id: `${failure.id}#3` }),
    );
    expect(notes()).toHaveLength(2);
    expect(sim.log.filter((service) => service === first.service)).toHaveLength(1);
  } finally {
    await sim.close();
  }
});

it("raises a later failed attempt of the same main run after Hold", async () => {
  const sim = mergeSimulation(await validSweep(), 72);
  try {
    const first = need(sim.rows[0]);
    first.red = true;
    await driveMerge(sim, 6);
    const failure = need(sim.plan.stops[0]);
    sim.phases.operate(
      "hold",
      { ...sim.input, confirmation: "", stopId: failure.id },
      "You",
      sim.plan.stops,
    );
    first.runAttempt++;
    first.greenAt = sim.t;
    await driveMerge(sim, 2);
    expect(sim.plan.stops).toContainEqual(
      expect.objectContaining({ code: "main-failed", run: first.run, id: `${failure.id}#2` }),
    );
    expect(
      sim.engine
        .eventsSince(sim.input.threadId, 0)
        .filter((event) => event.type === "thread.note" && event.kind === "stop"),
    ).toHaveLength(2);
    const stored = need(sim.phases.read(sim.phase.id)?.stops);
    const stopId = `${failure.id}#2`;
    expect(stored.map(({ id }) => id)).toContain(stopId);
    sim.phases.operate("hold", { ...sim.input, confirmation: "", stopId }, "You", stored);
    expect(sim.phases.read(sim.phase.id)?.held?.map((held) => held.stopId)).toContain(stopId);
  } finally {
    await sim.close();
  }
});

const noGhAuth =
  "To get started with GitHub CLI, please run:  gh auth login\n" +
  "Alternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n";
const ghUsage = "\nUsage:  gh pr merge [<number> | <url> | <branch>] [flags]\n\nFlags:\n";

it.each([
  [4, noGhAuth, "not signed in"],
  [1, `unknown flag: --match-head-commit\n${ghUsage}`, "unknown flag: --match-head-commit"],
  [
    1,
    `flag needs an argument: --match-head-commit\n${ghUsage}`,
    "flag needs an argument: --match-head-commit",
  ],
  [1, "accepts at most 1 arg(s), received 2\n", "accepts at most 1 arg(s), received 2"],
] as const)("names a proved local Merge refusal from exit %i: %s", async (exit, stderr, reason) => {
  const sim = mergeSimulation(await validSweep(), 72);
  try {
    const first = need(sim.rows[0]);
    Object.assign(first, { failedSend: "refused", refusalDiagnostic: stderr, refusalExit: exit });
    await driveMerge(sim, 8);
    expect(sim.phases.read(sim.phase.id)?.ledger[first.service]?.state).toBe("pending");
    const stop = need(sim.plan.stops[0]);
    expect(sim.plan.stops).toEqual([
      expect.objectContaining({
        code: "local-refusal",
        service: first.service,
        reason: expect.stringContaining(reason),
      }),
    ]);
    expect(sim.log).toEqual([first.service]);
    sim.restart();
    await driveMerge(sim, 2);
    expect(sim.log).toEqual([first.service]);
    sim.phases.operate(
      "keep-waiting",
      { ...sim.input, confirmation: "", stopId: stop.id },
      "You",
      sim.plan.stops,
    );
    first.failedSend = undefined;
    await driveMerge(sim, 8);
    expect(first.mergedAt).toBeGreaterThan(0);
    expect(sim.log.filter((service) => service === first.service)).toHaveLength(2);
  } finally {
    await sim.close();
  }
});

it("stops a Merge batch once on a proved local refusal and offers only Keep waiting and End", async () => {
  const sim = mergeSimulation(await validSweep(), 72, false, false, true);
  try {
    sim.read();
    await sim.drive();
    sim.tick(5 * 60_000);
    const refused = need(sim.rows.find(({ service }) => service === "file"));
    Object.assign(refused, { failedSend: "refused", refusalDiagnostic: noGhAuth, refusalExit: 4 });
    await driveMerge(sim, 8);
    expect(sim.log.at(-1)).toBe(refused.service);
    const evidence = sim.read();
    const phase = need(sim.phases.read(sim.phase.id));
    const view = sim.runner.view(evidence, phase);
    const stop = need(view.plan.stops[0]);
    const control = phaseControl(
      sim.phases,
      phase,
      sim.phase,
      evidence,
      view,
      () => undefined,
      () => false,
      (text) => text,
    );
    expect(control?.card).toMatchObject({
      ways: ["keep-waiting", "end"],
      stop: { code: "local-refusal" },
    });
    const input = { ...sim.input, confirmation: "" as const, stopId: stop.id };
    const notes = () =>
      sim.engine
        .eventsSince(input.threadId, 0)
        .filter((event) => event.type === "thread.note" && event.kind === "stop");
    const before = sim.log.length;
    expect(notes()).toHaveLength(1);
    sim.phases.operate("keep-waiting", input, "You", view.plan.stops);
    expect(sim.log).toHaveLength(before);
    await driveMerge(sim, 3);
    expect(sim.plan.stops.map(({ id }) => id)).toEqual([stop.id]);
    expect(notes()).toHaveLength(1);
    expect(sim.log.slice(before)).toEqual([refused.service]);
    sim.phases.operate("end", input, "You", sim.plan.stops);
    await driveMerge(sim, 8);
    expect(sim.log).toHaveLength(before + 1);
  } finally {
    await sim.close();
  }
});

it.each([
  [1, noGhAuth],
  [4, "HTTP 401: Bad credentials"],
  [1, "unknown flag: --match-head-commit"],
  [1, "error connecting to api.github.com"],
  [97, ""],
] as const)(
  "does not mistake an unproved Merge error at exit %i for a local refusal",
  async (exit, stderr) => {
    replies[sendKey] = { exit, stderr };
    expect(await sendMergePr(fixtureExec(), mergeArgv)).toEqual({ receipt: expect.anything() });
  },
);

it.each([
  [null, false, "x"],
  [null, true, ""],
  [1, false, ""],
] as const)(
  "does not mistake an ambiguous spawn failure for a local refusal (%s, %s, %s)",
  async (code, exited, output) => {
    const exec: Exec = {
      ...fixtureExec(),
      async runText(_cmd, _args, opts) {
        if (output) opts?.onOutput?.("stderr", output);
        if (exited) opts?.onExit?.();
        return { ok: false, code, error: "spawn gh ENOENT" };
      },
    };
    expect(await sendMergePr(exec, mergeArgv)).toEqual({ receipt: expect.anything() });
  },
);

it.each([
  [4, noGhAuth, "output"],
  [4, noGhAuth.padEnd(4_001, "\n"), ""],
  [4, `unknown flag: --match-head-commit\n${ghUsage}`, ""],
  [1, "accepts at most 1 arg(s), received 1\n", ""],
] as const)(
  "does not accept an invalid local refusal diagnosis (%s, %s)",
  async (exitCode, stderr, data) => {
    const exec: Exec = {
      ...fixtureExec(),
      async runText(_cmd, _args, opts) {
        opts?.onOutput?.("stderr", stderr);
        opts?.onExit?.();
        return { ok: true, data, exitCode };
      },
    };
    expect(await sendMergePr(exec, mergeArgv)).toEqual({ receipt: expect.anything() });
  },
);

it("preserves the flag-off single-fork merge path for the same local diagnostic", async () => {
  saved = await validSweep();
  const { host, threadId, raise } = open();
  const id = cardId(await raise());
  replies[sendKey] = { exit: 4, stderr: noGhAuth };
  expect(await sendMergePr(fixtureExec(), mergeArgv)).toMatchObject({
    localRefusal: "gh is not signed in",
  });
  expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
    card: { state: "executing" },
  });
  expect(host.cards.laneCharges()).toEqual([repo.toLowerCase()]);
});

it("reports a missing gh executable as a local Merge refusal", async () => {
  const missing = join(directory, "empty-path");
  mkdirSync(missing);
  const exec = new HostExec({
    appData: directory,
    managedTools: [],
    capturedPath: missing,
    installer: { binDir: async () => undefined },
    env: { PATH: missing },
  });
  expect(await sendMergePr(exec, ["pr", "merge", "--help"])).toMatchObject({
    localRefusal: expect.stringMatching(/gh.*not found/i),
  });
});

it.each(["BLOCKED", "BEHIND", "UNKNOWN", "pending check", "pending status", "missing check"])(
  "keeps the first merge queued without recording a bind wait: %s",
  async (hold) => {
    const sim = mergeSimulation(await validSweep(), 9);
    try {
      const { phase, phases, rows, engine, input } = sim;
      const first = need(rows[0]);
      const { pull, routes } = first.fixture;
      const checks = `repos/${first.repo}/commits/${first.headSha}/check-runs?filter=latest&per_page=100&page=1`;
      const statuses = `repos/${first.repo}/commits/${first.headSha}/status?per_page=100&page=1`;
      const old = { ...routes };
      if (hold === "pending check" || hold === "missing check")
        Object.assign(routes, {
          [checks]: {
            json:
              hold === "pending check"
                ? {
                    total_count: 1,
                    check_runs: [
                      { ...check(first.headSha, 101), status: "in_progress", conclusion: null },
                    ],
                  }
                : { total_count: 0, check_runs: [] },
          },
        });
      else if (hold === "pending status")
        Object.assign(routes, {
          [statuses]: {
            json: { total_count: 1, statuses: [{ context: "build", state: "pending" }] },
          },
        });
      else Object.assign(pull, { mergeStateStatus: hold });

      sim.read();
      const notes = () =>
        engine
          .eventsSince(input.threadId, 0)
          .filter(
            (event) => event.type === "thread.note" && !event.text.includes("approved on GitHub"),
          );
      const before = notes();
      await sim.drive();
      expect(sim.log).toEqual([]);
      expect(phases.queued(phase.id)).toEqual(sim.draft.targets);
      expect(phases.attempt(phase.id, first.service)).toMatchObject({
        state: "pending",
        intent: null,
        outcome: null,
      });
      expect(sim.runner.charges(sim.read())).toEqual([]);
      expect(notes()).toEqual(before);

      Object.assign(routes, old);
      Object.assign(pull, { mergeStateStatus: "CLEAN" });
      sim.tick();
      await driveMerge(sim, 50);
      expect(sim.log).toHaveLength(5);
      expect(sim.log[0]).toBe(first.service);
    } finally {
      await sim.close();
    }
  },
);

it.each(["again", "after changes requested", "after dismissal"])(
  "preserves only a still-standing pre-Start approval when approved %s",
  async (history) => {
    const sim = mergeSimulation(await validSweep(), 9);
    try {
      const last = need(sim.rows.at(-1));
      const signed = review(last.headSha);
      const at = (offset: number) => new Date(sim.t + offset).toISOString();
      Object.assign(last.fixture.routes, {
        [`${pullUrl(last.repo, last.number)}/reviews?per_page=100&page=1`]: {
          json: [
            { ...signed, submitted_at: at(-60_000) },
            ...(history === "again"
              ? []
              : [
                  {
                    ...signed,
                    state: history === "after dismissal" ? "DISMISSED" : "CHANGES_REQUESTED",
                    submitted_at: at(1_000),
                  },
                ]),
            { ...signed, submitted_at: at(5_000) },
          ],
        },
      });
      await driveMerge(sim, 50);
      expect(sim.log.includes(last.service)).toBe(history === "again");
      expect(sim.phases.attempt(sim.phase.id, last.service)?.state).toBe(
        history === "again" ? "applied" : "failed",
      );
    } finally {
      await sim.close();
    }
  },
);

it("rechecks the merge switch after the bind and before committing an intent", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    let enabled = true;
    sim.read();
    sim.interrupt(1, () => {
      enabled = false;
    });
    await sim.drive(() => enabled);
    expect(sim.calls).toBeGreaterThan(1);
    expect(sim.log).toEqual([]);
    expect(sim.phases.queued(sim.phase.id)).toEqual(sim.draft.targets);
    expect(sim.runner.charges(sim.read())).toEqual([]);
  } finally {
    await sim.close();
  }
});

it("ends the current batch if a later merge cannot be confirmed", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    const [first, second] = sim.rows;
    need(first).mergedAt = sim.t - 5 * 60_000;
    need(second).failedSend = "closed";
    sim.read();
    await sim.drive();
    expect(sim.log).toEqual([need(second).service]);
    expect(sim.phases.attempt(sim.phase.id, need(second).service)?.state).toBe("failed");
    sim.tick();
    await driveMerge(sim, 30);
    expect(sim.log.filter((service) => service === need(second).service)).toHaveLength(1);
    expect(sim.log).toContain(need(sim.rows.at(-1)).service);
  } finally {
    await sim.close();
  }
});

it("leaves a refused merge out with GitHub's own reason", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    const first = need(sim.rows[0]);
    first.failedSend = "refused";
    sim.read();
    await sim.drive();
    expect(sim.phases.attempt(sim.phase.id, first.service)?.state).toBe("failed");
    const notes = sim.engine
      .eventsSince(sim.input.threadId, 0)
      .flatMap((event) => (event.type === "thread.note" ? [event.text] : []));
    expect(notes).toContain(
      `${first.service} left out: GitHub refused the merge: GraphQL: HTTP 422: Base branch was modified (mergePullRequest).`,
    );
  } finally {
    await sim.close();
  }
});

it("redacts a refusal before it clips it, so no part of a credential reaches the journal", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    const first = need(sim.rows[0]);
    first.failedSend = "refused";
    const marker = `ghp_${"q".repeat(36)}`;
    const lead = "GraphQL: HTTP 422: ";
    first.refusalDiagnostic = `\u001b[31m${lead}${marker} ${"x".repeat(261 - lead.length - marker.length - 1)}${marker} (mergePullRequest)\u001b[0m\n`;
    sim.read();
    await sim.drive();
    const line = sim.engine
      .eventsSince(sim.input.threadId, 0)
      .flatMap((event) =>
        event.type === "thread.note" && event.text.includes("GitHub refused") ? [event.text] : [],
      )[0];
    expect(line).toContain("GitHub refused the merge: GraphQL: HTTP 422: [redacted]");
    expect(line?.length).toBeLessThan(400);
    expect(line?.includes("\u001b")).toBe(false);
    expect(line?.includes(marker)).toBe(false);
    expect(line?.includes(marker.slice(0, 39))).toBe(false);
  } finally {
    await sim.close();
  }
});

it.each([1, 4])(
  "says a merge read late was merged and counts it, row %i",
  async (which) => {
    const sim = mergeSimulation(await validSweep(), 9);
    try {
      const row = need(sim.rows[which]);
      row.failedSend = "open";
      for (
        let i = 0;
        i < 40 && sim.phases.attempt(sim.phase.id, row.service)?.state !== "failed";
        i++
      ) {
        sim.read();
        await sim.drive();
        sim.tick();
      }
      expect(sim.phases.attempt(sim.phase.id, row.service)?.state).toBe("failed");
      Object.assign(row, {
        failedSend: undefined,
        mergedAt: sim.t,
        visibleAt: sim.t,
        greenAt: sim.t + 2 * 60_000,
      });
      await driveMerge(sim, 60);
      await driveMerge(sim, 2);
      const notes = sim.engine
        .eventsSince(sim.input.threadId, 0)
        .flatMap((event) => (event.type === "thread.note" ? [event.text] : []));
      expect(notes).toContain(`${row.service} #${row.number} was merged on GitHub.`);
      expect(
        notes.some((line) => line.includes(row.service) && line.endsWith("passed CI on main.")),
      ).toBe(true);
      expect(notes.at(-1)).toBe(
        `Rollout done. All 5 forks are merged and green on ${sim.draft.commit.sha.slice(0, 7)}.`,
      );
    } finally {
      await sim.close();
    }
  },
  60_000,
);

it("frees a proved failed merge without ever queuing that pull request again", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    const first = need(sim.rows[0]);
    first.failedSend = "open";
    sim.read();
    await sim.drive();
    expect(sim.phases.attempt(sim.phase.id, first.service)?.state).toBe("unknown");
    expect(sim.runner.charges(sim.read())).toContain(first.repo.toLowerCase());
    sim.tick(120_000);
    await driveMerge(sim, 5);
    expect(sim.phases.attempt(sim.phase.id, first.service)?.state).toBe("failed");
    expect(sim.phases.queued(sim.phase.id)).not.toContainEqual(sim.draft.targets[0]);
    expect(sim.runner.charges(sim.read())).toEqual([]);
    expect(sim.log).toEqual([first.service]);
  } finally {
    await sim.close();
  }
});

it("records an outside merge without claiming its author or sending the PR", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    const last = need(sim.rows.at(-1));
    last.mergedAt = sim.t - 60_000;
    await driveMerge(sim, 50);
    expect(sim.log).not.toContain(last.service);
    const notes = sim.engine
      .eventsSince(sim.input.threadId, 0)
      .flatMap((event) => (event.type === "thread.note" ? [event.text] : []));
    expect(notes).toContain(`${last.service} #${last.number} was merged on GitHub.`);
    expect(notes.some((note) => note.startsWith(`${last.service} left out:`))).toBe(false);
  } finally {
    await sim.close();
  }
});

it("writes Start before a binding refusal and names the first fork that could not merge", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    const first = need(sim.rows[0]);
    const checks = `repos/${first.repo}/commits/${first.headSha}/check-runs?filter=latest&per_page=100&page=1`;
    Object.assign(first.fixture.routes, {
      [checks]: { json: { total_count: 1, check_runs: [check(first.headSha, 101, "failure")] } },
    });
    await driveMerge(sim, 4);
    expect(sim.log).toEqual([]);
    expect(sim.plan.word).toBe("reviews");
    const notes = sim.engine
      .eventsSince(sim.input.threadId, 0)
      .flatMap((event) => (event.type === "thread.note" ? [event.text] : []));
    const refusal = notes.indexOf("first left out: checks failed.");
    expect(refusal).toBeGreaterThan(0);
    expect(notes[0]).toMatch(/^Start merging approved by you:/);
    expect(notes).toContain("first was left out. Nothing after it was merged.");
    expect(notes.some((note) => note.includes("must go first"))).toBe(false);
  } finally {
    await sim.close();
  }
});

it("notes the scheduled hold, covered batches and rollout completion once", async () => {
  const sim = mergeSimulation(await validSweep(), 9, true);
  try {
    await driveMerge(sim, 50);
    await driveMerge(sim, 2);
    const notes = sim.engine
      .eventsSince(sim.input.threadId, 0)
      .flatMap((event) => (event.type === "thread.note" ? [event.text] : []));
    expect(notes.filter((line) => line.startsWith("The scheduled sync runs at"))).toHaveLength(1);
    expect(notes.filter((line) => line.startsWith("The scheduled sync ran at"))).toHaveLength(1);
    expect(notes.filter((line) => line.startsWith("Merged first #21, alone"))).toHaveLength(1);
    expect(notes.filter((line) => line.startsWith("Merged the next"))).not.toHaveLength(0);
    expect(notes.filter((line) => line.startsWith("Rollout done."))).toEqual([
      `Rollout done. All 5 forks are merged and green on ${sim.draft.commit.sha.slice(0, 7)}.`,
    ]);
  } finally {
    await sim.close();
  }
});

it("names an excluded head and returns a partial Merge to Reviews with the count", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    need(sim.rows.at(-1)).changedHead = true;
    await driveMerge(sim, 50);
    await driveMerge(sim, 2);
    expect(sim.log).toHaveLength(4);
    expect(sim.plan.word).toBe("reviews");
    const notes = sim.engine
      .eventsSince(sim.input.threadId, 0)
      .flatMap((event) => (event.type === "thread.note" ? [event.text] : []));
    expect(notes.filter((line) => line.startsWith("last left out:"))).toEqual([
      "last left out: pull request head changed to b0b0b0b.",
    ]);
    expect(notes.filter((line) => line.startsWith("Merge phase ended."))).toHaveLength(1);
    expect(notes).toContain(
      "Merge phase ended. 4 pull requests are merged and green. 0 left to review. 1 approved pull request is still open.",
    );
  } finally {
    await sim.close();
  }
});

it("names the held fork and what waits for it when nothing more can merge", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    need(sim.rows.find((row) => row.service === "legal")).red = true;
    await driveMerge(sim, 50);
    const { threadId, phaseId } = sim.input;
    const stops = sim.phases.read(phaseId)?.stops ?? [];
    const stop = need(stops.find((one) => one.service === "legal"));
    sim.phases.operate(
      "hold",
      { threadId, phaseId, confirmation: "", stopId: stop.id },
      "You",
      stops,
    );
    await driveMerge(sim, 50);
    await driveMerge(sim, 2);
    const notes = sim.engine
      .eventsSince(threadId, 0)
      .flatMap((event) => (event.type === "thread.note" ? [event.text] : []));
    expect(notes.filter((line) => line.startsWith("Nothing more can be merged"))).toEqual([
      `Nothing more can be merged. 3 of 5 green on ${sim.draft.commit.sha.slice(0, 7)}. legal is held and storage waits for it.`,
    ]);
    const sent = [...sim.log];
    sim.restart();
    sim.moveMain(true, true);
    sim.tick();
    await sim.drive();
    expect(sim.phases.read(phaseId)?.state).toBe("finished");
    expect(sim.plan.finishable).toBe(false);
    expect(sim.log).toEqual(sent);
  } finally {
    await sim.close();
  }
});

it("never calls a fork green whose merge ran no CI on main", async () => {
  const notesOf = (sim: ReturnType<typeof mergeSimulation>) =>
    sim.engine
      .eventsSince(sim.input.threadId, 0)
      .flatMap((event) => (event.type === "thread.note" ? [event.text] : []));
  const done = mergeSimulation(await validSweep(), 9);
  try {
    for (const row of done.rows) row.filtered = true;
    await driveMerge(done, 50);
    await driveMerge(done, 2);
    expect(notesOf(done).filter((line) => line.startsWith("Rollout done."))).toEqual([
      `Rollout done. All 5 forks have ${done.draft.commit.sha.slice(0, 7)}. CI on main did not run for this change on 5.`,
    ]);
  } finally {
    await done.close();
  }
  const partial = mergeSimulation(await validSweep(), 9);
  try {
    for (const row of partial.rows) row.filtered = true;
    need(partial.rows.at(-1)).changedHead = true;
    await driveMerge(partial, 50);
    await driveMerge(partial, 2);
    expect(notesOf(partial).filter((line) => line.startsWith("Merge phase ended."))).toEqual([
      "Merge phase ended. 4 pull requests are merged. CI on main did not run for this change on 4. 0 left to review. 1 approved pull request is still open.",
    ]);
  } finally {
    await partial.close();
  }
  const held = mergeSimulation(await validSweep(), 9);
  try {
    for (const row of held.rows) row.filtered = true;
    need(held.rows.find((row) => row.service === "legal")).red = true;
    await driveMerge(held, 50);
    const { threadId, phaseId } = held.input;
    const stops = held.phases.read(phaseId)?.stops ?? [];
    const stop = need(stops.find((one) => one.service === "legal"));
    held.phases.operate(
      "hold",
      { threadId, phaseId, confirmation: "", stopId: stop.id },
      "You",
      stops,
    );
    await driveMerge(held, 50);
    await driveMerge(held, 2);
    expect(notesOf(held).filter((line) => line.startsWith("Nothing more can be merged"))).toEqual([
      `Nothing more can be merged. 3 of 5 done on ${held.draft.commit.sha.slice(0, 7)}. CI on main did not run for this change on 3. legal is held and storage waits for it.`,
    ]);
  } finally {
    await held.close();
  }
}, 60_000);

it("names a red main and stops before the next batch", async () => {
  const sim = mergeSimulation(await validSweep(), 9);
  try {
    need(sim.rows[0]).red = true;
    await driveMerge(sim, 50);
    await driveMerge(sim, 2);
    expect(sim.log).toEqual(["first"]);
    expect(sim.plan.word).toBe("stopped");
    const notes = sim.engine
      .eventsSince(sim.input.threadId, 0)
      .flatMap((event) => (event.type === "thread.note" ? [event.text] : []));
    expect(notes.filter((line) => line.includes("failed CI on main after its merge"))).toEqual([
      "first failed CI on main after its merge. Paused: nothing more is sent. 4 approved pull requests wait.",
    ]);
  } finally {
    await sim.close();
  }
});

it.each([
  "kill",
  "pause",
  "end",
  "hold",
  "delete",
  "settle",
  "newer",
  "moved main",
  "quit",
  "flag off",
])(
  "does not widen the Merge approval when %s interrupts each GitHub call",
  async (action) => {
    const captured = await validSweep();
    const baseline = mergeSimulation(captured, 9);
    await driveMerge(baseline);
    const points = baseline.calls;
    expect(baseline.log).toHaveLength(5);
    await baseline.close();
    for (let point = 1; point <= points; point++) {
      const sim = mergeSimulation(captured, 9);
      const { threadId, phaseId } = sim.input;
      const input = { threadId, phaseId, confirmation: "" as const };
      let permitted: number | undefined;
      let quit: Promise<void> | undefined;
      let heldAlreadySent = false;
      try {
        sim.interrupt(point, (command) => {
          permitted = sim.log.length + Number(command === "send");
          switch (action) {
            case "kill":
            case "flag off":
              sim.kill();
              break;
            case "pause":
            case "end":
              sim.phases.operate(action, input, "You");
              break;
            case "hold": {
              const { service, repo } = need(sim.rows.find((row) => row.service === "last"));
              heldAlreadySent =
                sim.log.includes(service) ||
                sim.phases.attempt(phaseId, service)?.state === "sending";
              const stop: PhaseStop = {
                service,
                repo,
                id: "stop",
                at: new Date(sim.t).toISOString(),
                code: "main-failed",
                run: 31,
              };
              sim.phases.updateStops(phaseId, [stop]);
              sim.phases.operate("hold", { ...input, stopId: stop.id }, "You", [stop]);
              break;
            }
            case "delete":
              sim.delete();
              break;
            case "settle":
              sim.settle();
              break;
            case "newer":
              sim.moveMain(true);
              break;
            case "moved main":
              sim.moveMain(false);
              break;
            case "quit":
              quit = sim.runner.pauseForQuit();
              break;
          }
        });
        await driveMerge(sim);
        await quit;
        expect(permitted, `call ${point} was not exercised`).toBeDefined();
        if (action !== "hold")
          expect(sim.log.length, `${action} at call ${point}`).toBeLessThanOrEqual(need(permitted));
        else expect(sim.log.includes("last"), `hold at call ${point}`).toBe(heldAlreadySent);
        if (action === "kill" || action === "flag off") {
          const before = sim.log.length;
          sim.restart(action !== "flag off");
          await driveMerge(sim);
          expect(sim.log).toHaveLength(action === "flag off" ? before : 5);
        }
      } finally {
        await sim.close();
      }
    }
  },
  60_000,
);

it.each(["before send", "before receipt"])(
  "never retries a committed merge across a crash %s",
  async (point) => {
    const sim = mergeSimulation(await validSweep(), 9);
    try {
      if (point === "before send") {
        const record = sim.phases.recordIntent.bind(sim.phases);
        vi.spyOn(sim.phases, "recordIntent").mockImplementationOnce((...args) => {
          record(...args);
          throw new Error("host stopped after the intent");
        });
      } else {
        vi.spyOn(sim.phases, "recordResult").mockImplementationOnce(() => {
          throw new Error("host stopped before the receipt");
        });
      }
      sim.read();
      await expect(sim.drive()).rejects.toThrow("host stopped");
      expect(sim.phases.attempt(sim.phase.id, "first")?.state).toBe("sending");
      sim.restart();
      expect(sim.phases.attempt(sim.phase.id, "first")?.state).toBe("unknown");
      await driveMerge(sim);
      if (point === "before send") {
        expect(sim.log).toEqual([]);
        expect(sim.phases.attempt(sim.phase.id, "first")?.state).toBe("unknown");
        expect(sim.plan.gate).toMatchObject({ code: "stopped", stops: [{ code: "send-unknown" }] });
      } else {
        expect(sim.log).toHaveLength(5);
        expect(sim.phases.attempt(sim.phase.id, "first")?.state).toBe("applied");
      }
    } finally {
      await sim.close();
    }
  },
);

it("keeps Merge awake and minute reads on, drains quit, and pauses after 30 minutes away", async () => {
  const captured = await validSweep();
  const sim = mergeSimulation(captured, 9);
  try {
    sim.read();
    expect(sim.runner.needsRead(sim.read())).toBe(true);
    await sim.drive();
    expect(sim.activeStates).toEqual([true]);
    sim.tick(31 * 60_000);
    await sim.drive();
    expect(sim.log).toEqual(["first"]);
    expect(sim.plan.word).toBe("paused");
    expect(sim.activeStates).toEqual([true, false]);
    const quitting = mergeSimulation(captured, 9);
    try {
      let quit: Promise<void> | undefined;
      let drained = false;
      quitting.interrupt(need(sim.sendsAt[0]), (command) => {
        expect(command).toBe("send");
        quit = quitting.runner.pauseForQuit().then(() => {
          drained = true;
        });
        expect(drained).toBe(false);
        expect(quitting.phases.attempt(quitting.phase.id, "first")?.state).toBe("sending");
      });
      await driveMerge(quitting, 1);
      await quit;
      expect(drained).toBe(true);
      expect(quitting.log).toEqual(["first"]);
      expect(quitting.phases.attempt(quitting.phase.id, "first")?.intent?.receipt).toMatchObject({
        exitCode: 0,
      });
    } finally {
      await quitting.close();
    }
  } finally {
    await sim.close();
  }
});

it.each(["unchanged", "rewritten", "newer target"] as const)(
  "returns Merge safely when closed across the scheduled sync: %s",
  async (change) => {
    const sim = mergeSimulation(await validSweep(), 9, true);
    try {
      sim.read();
      await sim.drive();
      expect(sim.log).toEqual([]);
      sim.tick(21 * 60_000, false);
      sim.restart();
      await sim.drive();
      expect(sim.log).toEqual([]);
      if (change === "rewritten") {
        need(sim.rows.find(({ service }) => service === "last")).changedHead = true;
        need(sim.rows.find(({ service }) => service === "legal")).approvalGone = true;
      } else if (change === "newer target") sim.moveMain(true, true);
      sim.read();
      await sim.drive();
      expect(sim.log).toEqual([]);
      expect(sim.phases.read(sim.phase.id)?.state).toBe("paused");
      if (change === "newer target") {
        expect(sim.plan.gate?.code).toBe("newer-commit");
        sim.phases.operate("end", { ...sim.input, confirmation: "" }, "You");
        sim.tick();
        await sim.drive();
        expect(sim.log).toEqual([]);
        return;
      }
      sim.phases.operate("resume", { ...sim.input, confirmation: "" }, "You");
      await sim.drive();
      expect(sim.log).toEqual([]);
      sim.tick(5 * 60_000);
      await sim.drive();
      expect(sim.log).toEqual(["first"]);
      if (change === "rewritten") {
        expect(sim.phases.read(sim.phase.id)?.ledger.last?.state).toBe("left-out");
        expect(sim.phases.read(sim.phase.id)?.ledger.legal?.state).toBe("failed");
      }
      await sim.drive();
      expect(sim.log).toEqual(["first"]);
    } finally {
      await sim.close();
    }
  },
);

it("keeps an approved card waiting when the newer sweep reads its merge order", async () => {
  const exec = fixtureExec();
  saved = await validSweep(exec);
  const { host, threadId, raise } = open(exec);
  const id = cardId(await raise());
  const evidence = need(saved.actionEvidence);
  const rollout = {
    ...evidence.context.rollout,
    ordering: [{ service: "legal", after: ["schema"] }],
  };
  need(evidence.facts.fleet.data).rollout = JSON.stringify({ schema: 1, ...rollout });
  saved = { ...saved, actionEvidence: { ...evidence, context: { ...evidence.context, rollout } } };
  expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
    card: { state: "waiting", outcome: { reason: "merges after schema" } },
  });
  expect(host.cards.listIntents()).toEqual([]);
  expect(sends()).toEqual([]);
});

it.each([
  ["a fleet stop", "merges paused: schema stopped on main"],
  ["an unread rollout", "rollout not read"],
] as const)(
  "waits when %s appears during the approved merge's binding reads",
  async (change, reason) => {
    const exec = fixtureExec();
    saved = await validSweep(exec);
    const clear = saved;
    const paused = await validSweep(exec);
    const { facts } = need(paused.actionEvidence);
    if (change === "a fleet stop")
      facts.rolloutStops = {
        [peer]: { why: "real", where: "main", run: 99, at: paused.view.sweptAt },
      };
    else delete need(facts.github.data).repos[TEMPLATE_REPO];
    const { host, threadId, raise } = open(exec);
    saved = paused;
    expect(await raise()).toMatchObject({ raised: false, reason });
    saved = clear;
    const id = cardId(await raise());
    beforeCommand = (args) => {
      if (args.includes(reviewsUrl)) saved = paused;
    };
    expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
      card: { state: "waiting", outcome: { reason } },
    });
    expect(host.cards.listIntents()).toEqual([]);
    expect(sends()).toEqual([]);

    beforeCommand = undefined;
    saved = clear;
    await host.reconcileAll(() => false);
    expect(sends()).toEqual([mergeArgv]);
  },
);

it("records the bound merge and charge before sending once, then looks up the receipt", async () => {
  saved = await validSweep();
  const { host, db, threadId, raise, requestSweep } = open();
  const templateThread = host.engine.create({ scope: "template" });
  const rollout = host.rollouts(templateThread);
  expect(rollout).toMatchObject({ sync: true, merge: true });
  const [board] = rollout.boards;
  expect(board).toMatchObject({ cardIds: [] });
  expect(board?.rows).toHaveLength(services.length);
  const id = cardId(await raise());
  expect(host.cards.get(id)).toMatchObject({
    target: { repo, label: `${repo}#${number} → main` },
    bindings: expect.arrayContaining([
      { name: "headSha", value: headSha },
      { name: "baseSha", value: baseSha },
      { name: "templateCommit", value: headMarker },
      { name: "laneRoom", value: "checked on approval" },
    ]),
  });
  expect(requestSweep).not.toHaveBeenCalled();
  requestSweep.mockImplementation(async () => {
    expect(host.cards.get(id)?.state).toBe("applied");
    throw new Error("sweep unavailable");
  });
  beforeCommand = (args) => {
    if (args[0] !== "pr") return;
    expect(host.cards.get(id)?.state).toBe("executing");
    const onDisk = db
      .prepare("SELECT intent_json, charged FROM act_intents WHERE card_id = ?")
      .get(id);
    expect(onDisk?.charged).toBe(1);
    expect(JSON.parse(String(onDisk?.intent_json))).toMatchObject({
      argv: mergeArgv,
      mergePr: { repo, number, headSha, baseSha },
      accountId: String(account.id),
      bindings: expect.arrayContaining([{ name: "laneRoom", value: "0 of 1 before dispatch" }]),
    });
    replies[sendKey] = {
      stderr: `${"line\n".repeat(1000)}\x1b[35m${ack}\x1b[0m\n`,
      stdout: "stdout is not a receipt",
    };
    setMerged();
  };
  const decision = { threadId, cardId: id, decision: "approve" as const };
  const logError = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const results = await Promise.all([host.decideCard(decision), host.decideCard(decision)]);
    expect(results.map(({ decided }) => decided)).toEqual([true, false]);
    await vi.waitFor(
      () =>
        expect(host.cards.get(id)).toMatchObject({
          state: "applied",
          outcome: { mergeSha, merge: { mergedBy: account, source: "receipt" } },
        }),
      { timeout: 8000 },
    );
    expect(requestSweep).toHaveBeenCalledOnce();
    await expect(requestSweep.mock.results[0]?.value).rejects.toThrow("sweep unavailable");
    expect(logError).toHaveBeenCalledExactlyOnceWith(
      "Could not request a sweep after a template write.",
    );
  } finally {
    logError.mockRestore();
  }
  expect(sends()).toEqual([mergeArgv]);
  const { intent } = need(host.cards.listIntents()[0]);
  expect(intent.receipt?.output).toContain(ack);
  expect(intent.receipt?.output).not.toContain("stdout");
  expect(intent.receipt?.output?.length).toBeLessThanOrEqual(4000);
  expect(intent.receipt?.sendEndedAt).toBeGreaterThanOrEqual(intent.intentAt);
});

const liveChecks = `${commits}/check-runs?filter=latest&per_page=100&page=1`;

it("waits on an applied merge until the next sweep reads it settled", async () => {
  const exec = fixtureExec();
  const extra = { id: "storage", repo: "Azure/osdu-spi-storage", upstream: "" };
  const repository = need(captured.github.data?.repos[extra.repo]);
  const extraPr = need(repository.prs.find(({ head }) => head.startsWith("template-sync/")));
  for (const fork of [...forks, { name: extra.repo, repository, pr: extraPr, alias: "r_fork2" }]) {
    const fixture = fixtureFork(fork.name, fork.repository, fork.pr, "docs/adr.md");
    Object.assign(replies, fixture.routes, {
      [fork.alias]: { json: { data: { [fork.alias]: fixture.graph } } },
    });
  }
  saved = await collect(exec, [...services, extra]);
  const { host, threadId, raise } = open(exec);
  const approve = (cardId: string) => host.decideCard({ threadId, cardId, decision: "approve" });
  const peerFork = need(forks[1]);
  const peerOffer = () => raise(peer, { number: peerFork.pr.number });
  const first = cardId(await raise());
  const second = cardId(await peerOffer());
  const mergedAt = new Date(Date.parse(saved.view.sweptAt) + 1000).toISOString();
  beforeCommand = (args) => {
    if (args[0] === "pr" && args.includes(repo)) setMerged(mergedAt);
  };
  await approve(first);
  await vi.waitFor(
    () =>
      expect(host.cards.get(first)).toMatchObject({
        state: "applied",
        outcome: { mergedAt },
      }),
    { timeout: 8000 },
  );

  beforeCommand = undefined;
  const peerFixture = fixtureFork(peer, peerFork.repository, peerFork.pr, "docs/adr.md");
  replies.fork = {
    json: {
      data: {
        fork: {
          nameWithOwner: peer,
          main: { target: { oid: peerFork.repository.head?.sha } },
          pullRequest: peerFixture.pull,
        },
      },
    },
  };
  const peerArgv = [
    "pr",
    "merge",
    String(peerFork.pr.number),
    "-R",
    peer,
    "--merge",
    "--match-head-commit",
    peerFork.pr.headSha,
  ];
  replies[peerArgv.join(" ")] = {
    stderr: `✓ Merged pull request ${peer}#${peerFork.pr.number} (Sync Template)\n`,
  };
  const reason = "merges after legal settles";
  expect(await raise(extra.repo, { number: extraPr.number })).toMatchObject({
    raised: false,
    reason,
  });
  expect(await approve(second)).toMatchObject({ card: { state: "waiting", outcome: { reason } } });
  expect(sends()).toEqual([mergeArgv]);

  const { facts } = need(saved.actionEvidence);
  const github = need(facts.github.data);
  const legalRepo = need(github.repos[repo]);
  const list = need(github.lists?.[repo]);
  const pr = need(legalRepo.prs[0]);
  legalRepo.marker = headMarker;
  legalRepo.prs = [];
  legalRepo.openPrs = 0;
  list.pullRequests = { ...list.pullRequests, data: { total: 0, rows: [] } };
  list.pastPrs = { ...list.pastPrs, data: { rows: [{ ...pr, mergedAt, mergeSha }] } };
  const run = need(captured.runs.data?.[repo]?.main[0]);
  need(facts.runs.data)[repo] = {
    main: [
      {
        ...run,
        sha: mergeSha,
        createdAt: mergedAt,
        updatedAt: mergedAt,
        status: "completed",
        conclusion: "success",
      },
    ],
    template: [],
    cascade: [],
    sync: [],
  };
  saved = {
    ...saved,
    view: { ...saved.view, sweptAt: new Date(Date.parse(mergedAt) + 1000).toISOString() },
  };
  await host.reconcileAll(() => false);
  expect(sends()).toEqual([mergeArgv, peerArgv]);
});

it.each([
  ["both required check apps", "success", null, "github-actions, github-advanced-security"],
  [
    "the neutral run's title",
    "neutral",
    "1 configuration\nnot found",
    "code scanning neutral: 1 configuration not found",
  ],
])(
  "shows %s and the unrequired queued CLA on the raised merge card",
  async (_label, conclusion, title, detail) => {
    graphPull({ mergeStateStatus: "UNSTABLE" });
    replies[liveChecks] = {
      json: {
        total_count: 3,
        check_runs: [
          {
            ...check(headSha, 15368),
            conclusion,
            app: { id: 15368, slug: "github-actions" },
          },
          {
            ...check(headSha, 57789),
            conclusion,
            output: { title },
            app: { id: 57789, slug: "github-advanced-security" },
          },
          {
            ...check(headSha, 95686),
            name: "license/cla",
            status: "queued",
            conclusion: null,
            app: { id: 95686, slug: "microsoft-github-policy-service" },
          },
        ],
      },
    };
    saved = await collect(fixtureExec());
    const { host, raise } = open();
    const id = cardId(
      await raise((name) => (name === repo ? { repo } : { reason: "Fork not read" }), {
        fork: repo,
        number,
      }),
    );
    expect(host.cards.get(id)?.bindings).toEqual(
      expect.arrayContaining([
        {
          name: "Required checks",
          value: `${checkName}: green (${detail})`,
        },
        {
          name: "Checks not required",
          value: "license/cla: queued (microsoft-github-policy-service)",
        },
      ]),
    );
    expect(sends()).toEqual([]);
  },
);
const cases: [string, () => void, string][] = [
  [
    "automation author",
    () => graphPull({ author: { __typename: "User", login: AUTOMATION_APP } }),
    "automation author not proved",
  ],
  ["template branch", () => graphPull({ headRefName: "typo" }), "template-sync branch not proved"],
  ["head repository", () => graphPull({ headRepository: null }), "head repository not read"],
  [
    "base repository",
    () => graphPull({ baseRepository: { nameWithOwner: peer } }),
    "base is not the fork's main",
  ],
  ["base branch", () => graphPull({ baseRefName: "staging" }), "base is not the fork's main"],
  ["head SHA", () => graphPull({ headRefOid: other }), "head or base moved"],
  ["main SHA", () => graphPull({}, other), "head or base moved"],
  [
    "base SHA",
    () => {
      replies[url] = { json: rawPull(repo, primary.pr, other) };
    },
    "head or base moved",
  ],
  ["draft", () => graphPull({ isDraft: null }), "draft state not read"],
  ["review decision", () => graphPull({ reviewDecision: "REVIEW_REQUIRED" }), "needs review"],
  [
    "approval only at the old head",
    () => {
      replies[reviewsUrl] = { json: [review(other)] };
    },
    "no approval at the bound head",
  ],
  [
    "last-push approval",
    () => {
      const [pullRule, checkRule] = rules;
      replies[rulesUrl] = {
        json: [
          {
            ...pullRule,
            parameters: { ...pullRule?.parameters, require_last_push_approval: false },
          },
          checkRule,
        ],
      };
    },
    "branch rules do not require the bound review",
  ],
  [
    "strict checks",
    () => {
      const [pullRule, checkRule] = rules;
      replies[rulesUrl] = {
        json: [
          pullRule,
          {
            ...checkRule,
            parameters: { ...checkRule?.parameters, strict_required_status_checks_policy: false },
          },
        ],
      };
    },
    "required checks are not strict",
  ],
  [
    "pinned check source",
    () => {
      replies[rulesUrl] = {
        json: [
          rules[0],
          {
            type: "required_status_checks",
            parameters: {
              strict_required_status_checks_policy: true,
              required_status_checks: [{ context: checkName, integration_id: 202 }],
            },
          },
        ],
      };
    },
    "Validation Summary: wrong source",
  ],
  [
    "unpinned red and green from different apps",
    () => {
      replies[liveChecks] = {
        json: { total_count: 2, check_runs: [check(headSha, 101), check(headSha, 202, "failure")] },
      };
    },
    "Validation Summary: failing",
  ],
  [
    "required checks page cut",
    () => {
      replies[liveChecks] = { json: { total_count: 2, check_runs: [check(headSha, 101)] } };
    },
    "Validation Summary: not read",
  ],
  [
    "required checks red",
    () => {
      replies[liveChecks] = {
        json: { total_count: 1, check_runs: [check(headSha, 101, "failure")] },
      };
    },
    "Validation Summary: failing",
  ],
  ["merge state", () => graphPull({ mergeStateStatus: "HAS_HOOKS" }), "merge state HAS_HOOKS"],
  [
    "auto-merge",
    () => {
      replies[url] = {
        json: { ...rawPull(repo, primary.pr, baseSha), auto_merge: { merge_method: "merge" } },
      };
    },
    "auto-merge is on",
  ],
  [
    "queue requirement",
    () => graphPull({ isMergeQueueEnabled: true }),
    "base requires a merge queue",
  ],
  [
    "queue entry",
    () => graphPull({ mergeQueueEntry: { id: "MQE_1" } }),
    "pull request is in the merge queue",
  ],
  [
    "core held gates",
    () =>
      graphPull({ commits: { nodes: [{ commit: { oid: headSha, statusCheckRollup: null } }] } }),
    "checks not read",
  ],
  [
    "delta JSON cut",
    () => {
      replies[compareUrl] = { stdout: '{"files":[' };
    },
    "template delta not read",
  ],
  [
    "mirror",
    () => {
      replies[variableUrl(repo)] = {
        json: { total_count: 1, variables: [{ name: "SYNC_MODE", value: "mirror" }] },
      };
    },
    "mirror fork",
  ],
  [
    "sync mode unread",
    () => {
      replies[variableUrl(repo)] = { stdout: "<html>Not available.</html>" };
    },
    "sync mode not read",
  ],
];

it.each(cases)("holds %s both when raising and when approving", async (field, change, reason) => {
  const exec = fixtureExec();
  const original = await validSweep(exec);
  const { host, threadId, raise } = open(exec);
  saved = original;
  const id = cardId(await raise());

  change();
  saved = await collect(exec);
  const otherThread = host.engine.create({ scope: "legal" });
  await host.decideCard({ threadId, cardId: id, decision: "decline" });
  const refused = await mergePrTool({ cards: host.cards, latest: () => saved }, repo, {
    threadId: otherThread,
    signal: new AbortController().signal,
  }).tool.handler(
    { number },
    { sessionId: "session", toolCallId: "bad", toolName: "merge_pr", arguments: { number } },
  );
  expect(refused).toMatchObject({ raised: false, reason: expect.stringContaining(reason) });
  expect(host.engine.read(otherThread).cards).toEqual([]);

  saved = original;
  const fresh = await mergePrTool({ cards: host.cards, latest: () => saved }, repo, {
    threadId: otherThread,
    signal: new AbortController().signal,
  }).tool.handler(
    { number },
    { sessionId: "session", toolCallId: "retry", toolName: "merge_pr", arguments: { number } },
  );
  const card = cardId(fresh);
  const result = await host.decideCard({
    threadId: otherThread,
    cardId: card,
    decision: "approve",
  });
  expect(result).toMatchObject({
    decided: true,
    card: {
      state: [
        "head repository",
        "draft",
        "required checks page cut",
        "core held gates",
        "delta JSON cut",
        "sync mode unread",
      ].includes(field)
        ? "waiting"
        : "binding failed",
      outcome: { reason: expect.stringContaining(reason) },
    },
  });
  expect(host.cards.listIntents()).toEqual([]);
  expect(sends()).toEqual([]);
});

it.each(["unread", "moved"] as const)(
  "distinguishes a %s template marker after a lane wait",
  async (variant) => {
    const exec = fixtureExec();
    saved = await validSweep(exec);
    const { host, threadId, raise } = open(exec);
    const id = cardId(await raise());
    const original = saved;
    const linked = need(original.actionEvidence);
    saved = {
      ...original,
      actionEvidence: {
        ...linked,
        facts: {
          ...linked.facts,
          runs: { ...linked.facts.runs, error: "not read" },
        },
      },
    };
    expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
      card: { state: "waiting" },
    });
    saved = original;
    graphPull({
      headRef: { target: { file: { object: variant === "moved" ? { text: other } : null } } },
    });
    await host.reconcileAll(() => false);
    expect(host.cards.get(id)).toMatchObject({
      state: variant === "moved" ? "binding failed" : "waiting",
      outcome: { reason: "Template commit moved or is not read." },
    });
    expect(host.cards.listIntents()).toEqual([]);
    expect(sends()).toEqual([]);
    graphPull({});
    await host.reconcileAll(() => false);
    expect(sends()).toEqual(variant === "unread" ? [mergeArgv] : []);
  },
);

it.each(["peer author", "peer pull", "peer delta"] as const)(
  "uses the latest sweep assessment when the %s cannot prove a shared delta",
  async (gap) => {
    const exec = fixtureExec();
    saved = await validSweep(exec);
    const { host, threadId, raise } = open(exec);
    const id = cardId(await raise());
    const source = need(saved.actionEvidence);
    const proof = need(
      source.facts.template.data?.proofs?.[templateProofKey(peer, need(forks[1]).pr.number)],
    );
    if (gap === "peer author") {
      const pr = need(source.facts.github.data?.lists?.[peer]?.pullRequests.data?.rows[0]);
      pr.authorApp = false;
    } else {
      const objects = gap === "peer pull" ? [proof.reads.pull] : proof.reads.delta;
      const before = new Date(source.context.clock.now().getTime() - 11 * 60_000).toISOString();
      const unread =
        gap === "peer pull" ? { observedAt: before } : { failure: "delta read failed" };
      source.reads.template =
        source.reads.template?.map((record) =>
          objects.includes(record.object) ? { ...record, ...unread } : record,
        ) ?? [];
    }
    expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
      card: {
        state: "waiting",
        outcome: { reason: expect.stringContaining("group's delta is not read") },
      },
    });
    expect(sends()).toEqual([]);
  },
);

it.each([
  ...[400, 401, 403, 404, 422, 429].map(
    (status) => [`GraphQL: HTTP ${status}: rejected (mergePullRequest)`, true] as const,
  ),
  ["GraphQL: Head sha was modified. Review and try the merge again. (mergePullRequest)", true],
  ["GraphQL: HTTP 403: rejected (repository.pullRequest)", false],
  ["HTTP 403: Forbidden (https://api.github.com/graphql)", false],
  ["GraphQL: HTTP 500: unavailable (mergePullRequest)", false],
] as const)("handles only a proved send refusal: %s", async (stderr, refused) => {
  saved = await validSweep();
  const { host, threadId, raise } = open();
  const id = cardId(await raise());
  replies[sendKey] = { exit: 1, stderr: `${stderr}\n` };
  const result = await host.decideCard({ threadId, cardId: id, decision: "approve" });
  expect(result).toMatchObject({ card: { state: refused ? "not applied" : "executing" } });
  expect(host.cards.laneCharges()).toEqual(refused ? [] : [repo.toLowerCase()]);
  expect(sends()).toEqual([mergeArgv]);
});

it("records GitHub's refusal when the head moves between approval and send", async () => {
  saved = await validSweep();
  const { host, threadId, raise } = open();
  const id = cardId(await raise());
  beforeCommand = (argv) => {
    if (argv[0] !== "pr") return;
    graphPull({ headRefOid: other });
    const matched = argv[argv.indexOf("--match-head-commit") + 1];
    replies[sendKey] =
      matched !== other
        ? {
            exit: 1,
            stderr:
              "GraphQL: Head sha was modified. Review and try the merge again. (mergePullRequest)\n",
          }
        : { stderr: `${ack}\n` };
  };
  expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
    card: {
      state: "not applied",
      outcome: { reason: expect.stringContaining("Head sha was modified") },
    },
  });
  expect(host.cards.laneCharges()).toEqual([]);
  expect(sends()).toEqual([mergeArgv]);
});

it.skipIf(process.platform === "win32")(
  "records a killed merge's observed send end without treating it as an acknowledgment",
  async () => {
    saved = await validSweep();
    const { host, threadId, raise } = open();
    const id = cardId(await raise());
    replies[sendKey] = { kill: true };
    await host.decideCard({ threadId, cardId: id, decision: "approve" });
    const { intent } = need(host.cards.listIntents()[0]);
    expect(intent.receipt?.exitCode).toBeNull();
    expect(intent.receipt?.sendEndedAt).toBeGreaterThanOrEqual(intent.intentAt);
    expect(sends()).toEqual([mergeArgv]);
  },
);

function syncReplies() {
  const main = need(captured.github.data?.repos[TEMPLATE_REPO]?.head).sha;
  const old = need(primary.repository.marker);
  replies["auth status --hostname github.com"] = {
    stdout: readFileSync(new URL("../setup/fixtures/gh-status-ok.txt", import.meta.url), "utf8"),
  };
  replies[`repos/${TEMPLATE_REPO}/commits/main`] = { json: { sha: main } };
  replies[`repos/${TEMPLATE_REPO}/compare/${old}...${main}`] = { json: { status: "ahead" } };
  replies[`repos/${peer}`] = { json: { default_branch: "main" } };
  for (const status of ["queued", "in_progress", "waiting", "requested", "pending"]) {
    replies[
      `repos/${peer}/actions/workflows/sync-template.yml/runs?status=${status}&per_page=100&page=1`
    ] = {
      json: { total_count: 0, workflow_runs: [] },
    };
  }
  replies.currentness = {
    json: {
      data: {
        repository: {
          marker: { text: old },
          pullRequests: { nodes: [], totalCount: 0 },
        },
      },
    },
  };
  replies[`workflow run sync-template.yml -R ${peer} --ref main`] = {
    stdout: `https://github.com/${peer}/actions/runs/50184710980\n`,
  };
  return main;
}

it("admits one write when merge and Sync Template race for the last lane", async () => {
  const exec = fixtureExec();
  saved = await validSweep(exec);
  const { host, threadId, raise } = open(exec);
  const mergeId = cardId(await raise());
  const main = syncReplies();
  const sync = host.cards.raise({
    threadId,
    tool: "sync_template",
    tier: "change",
    target: { repo: peer, label: peer },
    args: {},
    bindings: [
      { name: "templateMain", value: main },
      { name: "templateTarget", value: main },
      { name: "workflowRef", value: "main" },
      { name: "laneRoom", value: "checked on approval" },
    ],
  });
  if (!sync.raised) throw new Error("Could not raise fixture Sync Template card.");
  const readWhileSending = vi.fn();
  let sendStarted = false;
  beforeCommand = (argv) => {
    if (argv[0] === "pr") {
      sendStarted = true;
      replies[sendKey] = { ...need(replies[sendKey]), wait: 1200 };
    }
    if (argv[0] === "auth" && sendStarted) readWhileSending();
  };
  const approve = (cardId: string) => host.decideCard({ threadId, cardId, decision: "approve" });
  const [, lost] = await Promise.all([approve(mergeId), approve(sync.card.id)]);
  expect(lost).toMatchObject({
    card: { state: "waiting", outcome: { reason: "lane full (1 of 1)" } },
  });
  expect(readWhileSending).toHaveBeenCalledOnce();
  expect(sends()).toEqual([mergeArgv]);
  expect(host.cards.laneCharges()).toEqual([repo.toLowerCase()]);
});

function killFixtureSend(sentFile: string) {
  if (!existsSync(sentFile)) return;
  try {
    process.kill(Number(readFileSync(sentFile, "utf8")), "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
  }
}

it.each([
  ["approved", 0, "binding failed"],
  ["intent", 0, "unknown"],
  ["executing", 0, "unknown"],
  ["sent", 1, "unknown"],
  ["receipt", 1, "applied"],
  ["closed", 1, "not applied"],
] as const)("never sends again after the host dies at %s", async (point, count, expected) => {
  saved = await validSweep();
  const { threadId, raise } = open();
  const id = cardId(await raise());
  await dispose?.();
  dispose = undefined;
  const source = need(saved.actionEvidence);
  const database = join(directory, "store.sqlite");
  const evidence = join(directory, "evidence.json");
  writeFileSync(
    evidence,
    JSON.stringify({
      facts: source.facts,
      reads: source.reads,
      services,
      at: source.context.clock.now().toISOString(),
      rollout: source.context.rollout,
    }),
  );
  if (point === "closed")
    replies[sendKey] = {
      stderr: "GraphQL: HTTP 422: request refused (mergePullRequest)\n",
      exit: 1,
    };
  writeConfig(point === "sent");
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL("./fixtures/merge-pr-crash.mjs", import.meta.url)),
      database,
      configPath,
      point,
      id,
      evidence,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const ended = once(child, "exit");
  const sentFile = `${configPath}.sent`;
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    errors += chunk;
  });
  try {
    await vi.waitFor(
      () => {
        if (point === "sent") expect(existsSync(sentFile), errors).toBe(true);
        else expect(output, errors).toContain(`checkpoint ${point}`);
      },
      { timeout: 8000 },
    );
  } finally {
    child.kill("SIGKILL");
    await ended;
    killFixtureSend(sentFile);
  }
  if (point === "receipt") setMerged();
  const { host } = open();
  await vi.waitFor(
    () => {
      const card = host.cards.get(id);
      expect(card?.state, JSON.stringify(card?.outcome)).toBe(expected);
    },
    { timeout: 8000 },
  );
  if (expected === "unknown") {
    await vi.waitFor(
      () => expect(host.cards.get(id)?.outcome?.reason).toBe("Merge send end time not recorded."),
      { timeout: 8000 },
    );
  }
  expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
    decided: false,
  });
  expect(sends()).toHaveLength(count);
});

it("admits a proved path-filtered merge without charging a full lane", async () => {
  for (const { name, repository, pr } of forks) {
    Object.assign(replies, fixtureFork(name, repository, pr, "docs/adr.md").routes);
  }
  saved = await collect(fixtureExec());
  const facts = need(saved.actionEvidence).facts;
  const occupied = need(facts.runs.data?.[peer]);
  const recorded = need(captured.runs.data?.[peer]?.main[0]);
  occupied.main = [{ ...recorded, status: "in_progress" }];
  expect(admissionLanes(saved.actionEvidence).load).toMatchObject({
    cap: 1,
    inflight: [expect.objectContaining({ repo: peer })],
  });
  const { host, threadId, raise } = open();
  const id = cardId(await raise());
  await host.decideCard({ threadId, cardId: id, decision: "approve" });
  expect(sends()).toEqual([mergeArgv]);
  expect(host.cards.laneCharges()).toEqual([]);
  expect(host.cards.get(id)?.bindings).toContainEqual({
    name: "laneRoom",
    value: "does not borrow",
  });
});
