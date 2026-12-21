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
import { fileURLToPath } from "node:url";
import {
  AUTOMATION_APP,
  createContext,
  type Exec,
  type ExecOptions,
  fleetOf,
  Gh,
  type GithubLists,
  githubListKey,
  type PrFact,
  parseGithub,
  type ReadRecord,
  type RepoFact,
  readGithub,
  readTemplateMergeProof,
  TEMPLATE_REPO,
  templateProofKey,
} from "@spi-code/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordedInput, recordedRoot } from "../../test/watch/snapshot-fixture.js";
import { syncTemplateFixture } from "../../test/watch/sync-template-fixture.js";
import { HostExec } from "../exec/host-exec.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { openStore } from "../store/open.js";
import { admissionLanes } from "../sweep/template-dispatch.js";
import type { SavedSweep } from "../threads/context/sweep.js";
import { openThreadHost } from "../threads/wiring.js";
import { mergePrTool } from "../tools/merge-pr.js";
import { phaseEvidence } from "./phase-evidence.js";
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

function open(exec = fixtureExec(), phases = false) {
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
    env: phases ? { SPI_CODE_ROLLOUT_PHASES: "1" } : {},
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
  for (const fact of Object.values(repos)) fact.syncCrons = ["0 2 * * 3"];
  expect(read()).toMatchObject({
    now: 0,
    wait: 2,
    sync: { at: "2026-11-11T02:00:00.000Z", quietFrom: "2026-11-11T01:30:00.000Z" },
  });
  repos[repo] = { ...need(repos[repo]), syncCrons: ["0 1 * * 3"] };
  expect(read()?.sync).toBe("not-read");
  for (const fact of Object.values(repos)) fact.syncCrons = ["not a cron"];
  expect(read()?.sync).toBe("not-read");
  for (const fact of Object.values(repos)) fact.syncCrons = [];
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
  for (const fact of Object.values(repos)) fact.syncCrons = ["0 2 * * 3"];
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
  for (const fact of Object.values(repos)) fact.syncCrons = ["0 3 * * 3"];
  expect(words().revision).not.toBe(drawn.revision);
});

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
