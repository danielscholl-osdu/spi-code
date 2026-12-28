// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { once } from "node:events";
import {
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
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { type Message, PROTOCOL_VERSION } from "@spi-code/contracts";
import {
  cacheSchema,
  type Exec,
  type ExecOptions,
  emptyCache,
  factsSchema,
  fleetOf,
  githubUrl,
  type ReadRecord,
  SWEEP_MS,
  Sweeper,
  TEMPLATE_REPO,
} from "@spi-code/core";
import { ThreadEngine } from "@spi-code/threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { killSent } from "../../test/kill-sent.js";
import { sendCredential, sendToken } from "../../test/send-credential.js";
import { credentialKinds, showsCredential, splitAt } from "../../test/split-tokens.js";
import { repo, syncTemplateFixture } from "../../test/watch/sync-template-fixture.js";
import { HostExec } from "../exec/host-exec.js";
import { readSendCredential, type SendExec } from "../exec/send-credential.js";
import { type HostOptions, startHost } from "../host.js";
import type { HostConnection } from "../process/connections.js";
import { WatchRoutes, watchFleet } from "../process/routes.js";
import { ScopeRegistry } from "../scopes/registry.js";
import type { SetupServiceOptions } from "../setup/service.js";
import { openStore } from "../store/open.js";
import { SweepService } from "../sweep/service.js";
import {
  type AdmissionLanes,
  admissionLanes,
  dispatchedTemplateForks,
} from "../sweep/template-dispatch.js";
import { openThreadHost } from "../threads/wiring.js";
import { syncTemplateTool } from "../tools/sync-template.js";
import type { Reply } from "./fixtures/fake-forge.mjs";
import { CardStore } from "./store.js";
import { dispatchSyncTemplate, syncTemplateSender } from "./sync-template-send.js";

vi.mock("../env/shell-environment.js", async (original) => ({
  ...(await original<typeof import("../env/shell-environment.js")>()),
  captureLoginShellPath: async () => ({ path: "", captured: true, failures: [] }),
}));

let createHostSweep: SetupServiceOptions["createSweep"] | undefined;
vi.mock("../setup/service.js", async (original) => {
  const actual = await original<typeof import("../setup/service.js")>();
  return {
    ...actual,
    SetupService: class extends actual.SetupService {
      constructor(options: SetupServiceOptions) {
        super(options);
        createHostSweep = options.createSweep;
      }
    },
  };
});

const second = "Azure/osdu-spi-search";
const accountId = 26447046;
const runId = 50184710980;
const runUrl = githubUrl(repo, `/actions/runs/${runId}`);
const liveStatuses = ["queued", "in_progress", "waiting", "requested", "pending"];
const forbidden = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_HOST",
  "GH_CONFIG_DIR",
  "SPI_SKIP_GUARD",
  "SPI_DISABLE_DEPLOY_GUARD",
];
const statusText = (name: string) =>
  readFileSync(new URL(`../setup/fixtures/gh-status-${name}.txt`, import.meta.url), "utf8");
const classic = statusText("classic-token");
const ready = statusText("ok");
const bound = syncTemplateFixture();
const main = bound.main;
const older = bound.marker;
// Public Azure/osdu-spi-partition reads. Unrelated variable names and values are omitted.
type CapturedPull = {
  number: number;
  headRefName: string;
  headRef: { target: { file: { object: { text: string } | null } | null } };
  labels: { totalCount: number; nodes: Array<{ name: string }> };
};
type ForkRead = {
  data: {
    repository: {
      marker: { text: string } | null;
      pullRequests: { totalCount: number; nodes: CapturedPull[] };
    };
  };
};
const captured: {
  fork: ForkRead;
  main: { sha: string };
  active: { total_count: number; workflow_runs: unknown[] };
  vars: { total_count: number; variables: Array<{ name: string; value: string }> };
  compare: { status: string };
  ref: { default_branch: string };
} = JSON.parse(
  readFileSync(new URL("./fixtures/sync-template-reads.json", import.meta.url), "utf8"),
);
const pr = captured.fork.data.repository.pullRequests.nodes.find(({ headRefName }) =>
  headRefName.startsWith("template-sync/"),
);
if (!pr) throw new Error("Missing captured template PR");
const prNumber = pr.number;
const templatePath = `repos/${TEMPLATE_REPO}`;
function gql(marker: string | null = older, prMarker: string | null = older) {
  const response = structuredClone(captured.fork);
  const { repository } = response.data;
  repository.marker = marker === null ? null : { text: `${marker}\n` };
  for (const node of repository.pullRequests.nodes) {
    const text = node.number === prNumber ? prMarker : marker;
    node.headRef.target.file = { object: text === null ? null : { text: `${text}\n` } };
  }
  return response;
}
const activePath = (target: string, status: string, page = 1) =>
  `repos/${target}/actions/workflows/sync-template.yml/runs?status=${status}&per_page=100&page=${page}`;
const refArgs = (target: string) => `api repos/${target}`;
const variablesPath = (target: string) => `repos/${target}/actions/variables?per_page=100&page=1`;
const argvFor = (target: string) => [
  "workflow",
  "run",
  "sync-template.yml",
  "-R",
  target,
  "--ref",
  "main",
];
const draft = (target = repo, templateHead = main) => ({
  tool: "sync_template",
  tier: "change" as const,
  target: { repo: target, label: target },
  args: { repo: "untrusted/ignored", ref: "ignored" },
  bindings: [
    { name: "templateMain", value: templateHead },
    { name: "templateTarget", value: templateHead },
    { name: "workflowRef", value: "main" },
    { name: "noActiveRun", value: true },
    { name: "notMirror", value: true },
    { name: "laneRoom", value: "checked on approval" },
  ],
});

const entitlements = "Azure/osdu-spi-entitlements";
const entitlementsMain = "77e1a059ac7e9e433bc0d97409e54cfb040c0c65";
const entitlementsReply: Reply & {
  json: ForkRead & {
    errors: Array<{ type: string; message: string; path: Array<string | number> }>;
  };
} = JSON.parse(
  readFileSync(
    new URL("./fixtures/sync-template-entitlements-graphql.json", import.meta.url),
    "utf8",
  ),
);
const entitlementsMarker = entitlementsReply.json.data.repository.marker?.text.trim();
if (!entitlementsMarker) throw new Error("Missing entitlements main marker capture");

function entitlementsPage() {
  const reply = structuredClone(entitlementsReply);
  const [error] = reply.json.errors;
  const [missing] = reply.json.data.repository.pullRequests.nodes;
  if (!error || missing?.number !== 179) throw new Error("Missing entitlements PR #179 capture");
  return { reply, error, missing };
}

let directory: string;
let database: string;
let forge: string;
let configFile: string;
let log: string;
let bin: string;
let replies: Record<string, Reply>;
let dispatch: Record<string, Reply>;
let lanes: () => AdmissionLanes;
let dispose: (() => Promise<void>) | undefined;
const execLog: unknown[] = [];
let beforeCommand: ((args: string[]) => void | Promise<void>) | undefined;
let sendTimeout: number | undefined;
let statusTimeout: number | undefined;
let graphqlTimeout: number | undefined;

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "spi-send-")));
  database = join(directory, "store.sqlite");
  forge = join(directory, "forge");
  bin = join(directory, "bin");
  configFile = join(directory, "config.json");
  log = join(directory, "calls.jsonl");
  mkdirSync(bin);
  mkdirSync(forge);
  writeFileSync(log, "");
  replies = {
    "auth status --hostname github.com": { stderr: ready },
    [tokenRead]: { stdout: `${sendToken}\n` },
    user: { json: { id: accountId } },
    [`${templatePath}/commits/main`]: { json: { ...captured.main, sha: main } },
    [`${templatePath}/compare/${older}...${main}`]: { json: captured.compare },
    [`${templatePath}/compare/${entitlementsMarker}...${main}`]: { json: captured.compare },
    graphql: { json: gql() },
  };
  for (const target of [repo, second]) {
    replies[variablesPath(target)] = { json: captured.vars };
    replies[refArgs(target)] = { json: captured.ref };
    for (const status of liveStatuses)
      replies[activePath(target, status)] = { json: captured.active };
  }
  dispatch = Object.fromEntries(
    [repo, second].map((target) => [
      argvFor(target).join(" "),
      { stdout: `${githubUrl(target, `/actions/runs/${runId}`)}\n` },
    ]),
  );
  lanes = () => ({ load: { cap: 2, inflight: [] } });
  beforeCommand = undefined;
  execLog.length = 0;
  sendTimeout = undefined;
  statusTimeout = undefined;
  graphqlTimeout = undefined;
  createHostSweep = undefined;
});

function writeConfig(checkpoint?: string) {
  writeFileSync(
    configFile,
    JSON.stringify({ cwd: forge, log, replies, dispatch, forbidden, token: sendToken, checkpoint }),
  );
}

function calls(): Array<{ argv: string[]; cwd: string }> {
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const tokenRead = "auth token --hostname github.com";
const sends = () => calls().filter(({ argv }) => argv[0] === "workflow");

const hostRunJSON = HostExec.prototype.runJSON;
const gh = fileURLToPath(new URL("./fixtures/sync-template-gh.mjs", import.meta.url));

function fakeExec(): SendExec {
  const host = new HostExec({
    appData: directory,
    log: (entry) => execLog.push(entry),
    capturedPath: bin,
    installer: { binDir: async () => bin },
    env: {
      ...process.env,
      PATH: bin,
      ...Object.fromEntries(
        forbidden.map((key, index) => [
          index % 2 ? key.toLowerCase() : key,
          `fixture-value-${index}`,
        ]),
      ),
    },
  });
  const runJSON: Exec["runJSON"] = hostRunJSON.bind(host);
  const command = async (cmd: string, args: string[], opts?: ExecOptions) => {
    expect(cmd).toBe("gh");
    await beforeCommand?.(args);
    writeConfig();
    if (args[0] === "workflow") expect(opts?.timeoutMs).toBe(30_000);
    return {
      ...opts,
      cwd: opts?.cwd ?? forge,
      ...(args[0] === "workflow" && sendTimeout ? { timeoutMs: sendTimeout } : {}),
      ...(args[0] === "auth" && statusTimeout ? { timeoutMs: statusTimeout } : {}),
      ...(args[3] === "graphql" && graphqlTimeout ? { timeoutMs: graphqlTimeout } : {}),
    };
  };
  const exec: SendExec = {
    runJSON: async <T>(cmd: string, args: string[], opts?: ExecOptions) =>
      runJSON<T>(process.execPath, [gh, configFile, ...args], await command(cmd, args, opts)),
    runText: async (cmd, args, opts) =>
      host.runText(process.execPath, [gh, configFile, ...args], await command(cmd, args, opts)),
    sendCredential: (host, signal) => readSendCredential(exec, host, forge, () => {}, signal),
  };
  return exec;
}

function open(bindingTimeoutMs = 60_000) {
  const db = openStore(database);
  const engine = new ThreadEngine(db, {
    runtime: { run: async () => {} },
    workspace: { resolve: () => ({ cwd: forge }) },
    context: { prepare: () => ({ instructions: "", attachments: [] }) },
    tools: { offer: () => [] },
  });
  const cards = new CardStore(db, engine);
  const reconcile = vi.fn();
  const exec = fakeExec();
  const send = syncTemplateSender({
    cards,
    exec,
    bindingTimeoutMs,
    lanes: () => lanes(),
    reconcile,
    signal: new AbortController().signal,
  });
  cards.register("sync_template", send);
  dispose = async () => {
    await engine.shutdown();
    db.close();
  };
  return {
    db,
    cards,
    engine,
    exec,
    reconcile,
    offer: (target = repo) => offerCard(engine, cards, target),
  };
}

function offerCard(
  engine: Pick<ThreadEngine<unknown>, "create">,
  cards: CardStore,
  target = repo,
  templateHead = main,
) {
  const threadId = engine.create({ scope: "service:partition" });
  const raised = cards.raise({ ...draft(target, templateHead), threadId });
  if (!raised.raised) throw new Error("Expected pending card");
  const id = raised.card.id;
  const input = { cardId: id, threadId, decision: "approve" as const };
  return {
    id,
    input,
    async approve() {
      const decided = await cards.decide(input);
      if (!decided.decided) throw new Error(decided.reason);
      return decided.card;
    },
  };
}

afterEach(async () => {
  await dispose?.();
  dispose = undefined;
  await rm(directory, { force: true, recursive: true, maxRetries: 20, retryDelay: 250 });
});

const bindingCases: Array<[string, () => void, string | RegExp]> = [
  [
    "template main moved",
    () => {
      replies[`${templatePath}/commits/main`] = { json: { sha: older } };
    },
    `template main moved ${main} to ${older}`,
  ],
  [
    "template main unread",
    () => {
      replies[`${templatePath}/commits/main`] = { exit: 1 };
    },
    "template main not read",
  ],
  ...liveStatuses.map((status): [string, () => void, RegExp] => [
    `active ${status} names the run`,
    () => {
      replies[activePath(repo, status)] = {
        json: { total_count: 1, workflow_runs: [{ id: runId, status }] },
      };
    },
    new RegExp(`#${runId} is ${status.replaceAll("_", " ")}`),
  ]),
  [
    "run page failed",
    () => {
      replies[activePath(repo, "queued")] = { exit: 1 };
    },
    "runs not read",
  ],
  [
    "run page capped",
    () => {
      const pages = Array.from({ length: 10 }, (_, page) => ({
        total_count: 1000,
        workflow_runs: Array.from({ length: 100 }, (_, row) => ({
          id: page * 100 + row + 1,
          status: "queued",
        })),
      }));
      pages.forEach((json, page) => {
        replies[activePath(repo, "queued", page + 1)] = { json };
      });
      // Even positive entries on other pages do not turn a capped result into a complete read.
    },
    "runs not read",
  ],
  [
    "mirror change",
    () => {
      replies[variablesPath(repo)] = {
        json: { total_count: 1, variables: [{ name: "SYNC_MODE", value: "mirror" }] },
      };
    },
    "SYNC_MODE changed to mirror",
  ],
  [
    "unread variable list",
    () => {
      replies[variablesPath(repo)] = {
        json: { total_count: 2, variables: [{ name: "SYNC_MODE", value: null }] },
      };
    },
    "SYNC_MODE not read",
  ],
  [
    "changed default branch",
    () => {
      replies[refArgs(repo)] = { json: { default_branch: "trunk" } };
    },
    "default branch moved main to trunk",
  ],
  [
    "unread default branch",
    () => {
      replies[refArgs(repo)] = { json: { default_branch: null } };
    },
    "default branch not read",
  ],
  [
    "current fork marker",
    () => {
      replies.graphql = { json: gql(main) };
    },
    /^already current/u,
  ],
  [
    "unread fork marker",
    () => {
      replies.graphql = { json: gql(null) };
    },
    "fork main marker not read",
  ],
  [
    "diverged fork marker is unread",
    () => {
      replies[`${templatePath}/compare/${older}...${main}`] = { json: { status: "diverged" } };
    },
    "fork main marker not read",
  ],
  [
    "unread PR head marker",
    () => {
      replies.graphql = { json: gql(older, null) };
    },
    `template PR #${prNumber} marker not read`,
  ],
  [
    "missing template PR head file",
    () => {
      const { reply, missing } = entitlementsPage();
      missing.headRefName = "topic";
      missing.labels.nodes.push({ name: "template-sync" });
      missing.labels.totalCount++;
      replies.graphql = reply;
    },
    "template PR #179 marker not read",
  ],
  [
    "another GraphQL error alongside the missing head file",
    () => {
      const { reply, error } = entitlementsPage();
      reply.json.errors.push({ ...error, type: "FORBIDDEN" });
      replies.graphql = reply;
    },
    "fork main marker or open PRs not read",
  ],
  [
    "a missing-path error on fork main",
    () => {
      const { reply, error } = entitlementsPage();
      error.path = ["repository", "marker"];
      replies.graphql = reply;
    },
    "fork main marker or open PRs not read",
  ],
  [
    "a missing-path error on a head with a returned marker",
    () => {
      const { reply, error } = entitlementsPage();
      error.path[3] = 1;
      replies.graphql = reply;
    },
    "fork main marker or open PRs not read",
  ],
  [
    "a different NOT_FOUND error at the head file path",
    () => {
      const { reply, error } = entitlementsPage();
      error.message = "Could not resolve commit.";
      replies.graphql = reply;
    },
    "fork main marker or open PRs not read",
  ],
  [
    "missing GraphQL repository",
    () => {
      replies.graphql = { json: { data: { repository: null } } };
    },
    "fork main marker or open PRs not read",
  ],
  [
    "gh failure with GraphQL data and no GraphQL errors",
    () => {
      replies.graphql = { json: gql(), stderr: "gh: HTTP 403", exit: 1 };
    },
    "fork main marker or open PRs not read",
  ],
  [
    "gh failure with a non-JSON GraphQL response",
    () => {
      replies.graphql = { stdout: "<html>Service unavailable</html>", exit: 1 };
    },
    "fork main marker or open PRs not read",
  ],
  [
    "GraphQL timeout",
    () => {
      replies.graphql = { ...entitlementsReply, wait: 5000 };
      graphqlTimeout = 100;
    },
    "fork main marker or open PRs not read",
  ],
  [
    "GraphQL schema mismatch",
    () => {
      const { nodes } = gql().data.repository.pullRequests;
      replies.graphql = {
        json: {
          data: {
            repository: {
              marker: { text: older },
              pullRequests: { nodes, totalCount: String(nodes.length) },
            },
          },
        },
      };
    },
    "fork main marker or open PRs not read",
  ],
  [
    "PRs capped",
    () => {
      const json = gql();
      json.data.repository.pullRequests.totalCount = 41;
      replies.graphql = { json };
    },
    /^open PRs not read$/u,
  ],
  [
    "labels capped on the PR with a missing head file",
    () => {
      const { reply, missing } = entitlementsPage();
      missing.labels.totalCount = 16;
      replies.graphql = reply;
    },
    /^open PRs not read$/u,
  ],
  [
    "lane unread",
    () => {
      lanes = () => ({});
    },
    "lanes not read since never",
  ],
  [
    "lane full including cascade claims",
    () => {
      const entry = { service: "other", what: "cascade running", repo: second };
      lanes = () => ({
        load: { cap: 2, inflight: [{ ...entry, repo: "Azure/osdu-spi-storage" }], claims: [entry] },
      });
    },
    "lane full (2 of 2)",
  ],
  [
    "missing workflow scope on active account",
    () => {
      const noWorkflow = statusText("no-workflow");
      replies["auth status --hostname github.com"] = {
        stderr: `${ready.replace("true", "false").replace("octocat", "inactive")}\n${noWorkflow}`,
      };
    },
    /workflow scope. Sign in again/u,
  ],
  [
    "classic token missing repo scope",
    () => {
      replies["auth status --hostname github.com"] = { stderr: classic.replace("'repo', ", "") };
    },
    /repo scope. Sign in again/u,
  ],
  [
    "classic token missing workflow scope",
    () => {
      replies["auth status --hostname github.com"] = {
        stderr: classic.replace(", 'workflow'", ""),
      };
    },
    /workflow scope. Sign in again/u,
  ],
  [
    "signed out",
    () => {
      replies["auth status --hostname github.com"] = { stderr: statusText("signed-out"), exit: 1 };
    },
    /not signed in/u,
  ],
  [
    "credential probe failed",
    () => {
      statusTimeout = 800;
      replies["auth status --hostname github.com"] = { wait: 5000, stderr: ready };
    },
    /gh sign-in could not be checked: gh timed out/u,
  ],
  [
    "account id not read",
    () => {
      replies.user = { json: { id: null, login: "octocat" } };
    },
    "GitHub account id not read",
  ],
  [
    "GitHub token not read",
    () => {
      replies[tokenRead] = { exit: 1, stderr: "no oauth token found for github.com" };
    },
    /^GitHub token not read$/u,
  ],
];

it.each(bindingCases)(
  "holds approval for %s before writing the intent",
  async (scenario, perturb, reason) => {
    const host = open();
    const card = host.offer();
    perturb();
    const result = await card.approve();
    const terminal = [
      "template main moved",
      "mirror change",
      "changed default branch",
      "current fork marker",
      "missing workflow scope on active account",
      "classic token missing repo scope",
      "classic token missing workflow scope",
      "signed out",
    ];
    expect(result.state).toBe(
      scenario.startsWith("active ") || terminal.includes(scenario) ? "binding failed" : "waiting",
    );
    expect(result.outcome?.reason ?? "").toMatch(reason);
    expect(host.cards.listIntents()).toEqual([]);
    expect(host.cards.laneCharges()).toEqual([]);
    expect(sends()).toEqual([]);
  },
);

it("starts nothing when the time is up before the token is read", async () => {
  const host = open(1_500);
  replies[tokenRead] = { wait: 60_000 };
  const reads: Promise<unknown>[] = [];
  const run = host.exec.runText;
  host.exec.runText = (...call) => {
    const read = run(...call);
    reads.push(read);
    return read;
  };
  expect(await host.offer().approve()).toMatchObject({
    state: "waiting",
    outcome: { reason: "binding reads timed out" },
  });
  expect(calls().at(-1)?.argv.join(" ")).toBe(tokenRead);
  // Windows cannot remove the folder a process still runs in.
  await Promise.all(reads);
  expect(host.cards.listIntents()).toEqual([]);
  expect(sends()).toEqual([]);
});

it("sends as the account it admitted when the stored sign-in changes before the send", async () => {
  const host = open();
  beforeCommand = (args) => {
    if (!args.includes("user")) return;
    replies[tokenRead] = { stdout: "made-up-other-token\n" };
  };
  expect(await host.offer().approve()).toMatchObject({ state: "executing" });
  expect(host.cards.listIntents()).toMatchObject([
    { intent: { accountId: String(accountId), receipt: { exitCode: 0, runUrl } } },
  ]);
  expect(sends()).toHaveLength(1);
});

it.each([
  ["spawn gh ENOENT", "gh executable not found"],
  ["spawn gh EMFILE", "stopped before sending"],
])("refuses a dispatch that never started: %s", async (error, reason) => {
  const host = open();
  const run = host.exec.runText;
  host.exec.runText = async (cmd, args, opts) =>
    args[0] === "workflow"
      ? { ok: false, error, code: null, notStarted: true }
      : run(cmd, args, opts);
  expect(await host.offer().approve()).toMatchObject({ state: "not applied", outcome: { reason } });
  expect(host.cards.listIntents()).toMatchObject([{ closedAs: "not applied", charged: false }]);
  expect(host.cards.laneCharges()).toEqual([]);
});

it("keeps the token it sends with out of the store, the command line and the log", async () => {
  const host = open();
  const reply = dispatch[argvFor(repo).join(" ")];
  dispatch[argvFor(repo).join(" ")] = {
    stdout: `${sendToken}\n${reply?.stdout}`,
    stderr: `token ${sendToken}\n`,
  };
  expect(await host.offer().approve()).toMatchObject({ state: "executing" });
  expect(host.cards.listIntents()[0]?.intent.receipt?.output).toContain("<redacted>");
  const stored = [database, `${database}-wal`].filter(existsSync).map((path) => readFileSync(path));
  for (const bytes of [...stored, readFileSync(log)]) expect(bytes.includes(sendToken)).toBe(false);
  expect(JSON.stringify(execLog)).not.toContain(sendToken);
  expect(execLog.length).toBeGreaterThan(0);
});

it.each(["complete", "missing the upstream head file"] as const)(
  "dispatches after rechecking entitlements when the PR read is %s",
  async (variant) => {
    const host = open();
    const card = offerCard(host.engine, host.cards, entitlements, entitlementsMain);
    const { repository } = entitlementsReply.json.data;
    const runUrl = githubUrl(entitlements, `/actions/runs/${runId}`);
    replies[`${templatePath}/commits/main`] = { json: { sha: entitlementsMain } };
    replies[`${templatePath}/compare/${entitlementsMarker}...${entitlementsMain}`] = {
      json: captured.compare,
    };
    replies[variablesPath(entitlements)] = { json: captured.vars };
    replies[refArgs(entitlements)] = { json: captured.ref };
    for (const status of liveStatuses)
      replies[activePath(entitlements, status)] = { json: captured.active };
    dispatch[argvFor(entitlements).join(" ")] = { stdout: `${runUrl}\n` };
    const nodes = repository.pullRequests.nodes.filter(({ number }) => number !== 179);
    replies.graphql =
      variant === "complete"
        ? {
            json: {
              data: {
                repository: {
                  ...repository,
                  pullRequests: { totalCount: nodes.length, nodes },
                },
              },
            },
          }
        : entitlementsReply;
    expect(await card.approve()).toMatchObject({ state: "executing", outcome: { runUrl } });
    expect(sends()).toEqual([{ argv: argvFor(entitlements), cwd: forge }]);
  },
);

it("refuses a card once another PR carries its target", async () => {
  const host = open();
  const saved = syncTemplateFixture();
  saved.noPr();
  saved.projection().codeowners = true;
  const threadId = host.engine.create({ scope: "partition" });
  const { tool } = syncTemplateTool(
    { cards: host.cards, exec: host.exec, latest: () => saved.sweep, forgeCwd: forge },
    repo,
    { threadId, signal: new AbortController().signal },
  );
  const offered = (await tool.handler(
    {},
    {
      sessionId: "session",
      toolCallId: "offer",
      toolName: "sync_template",
      arguments: {},
    },
  )) as { raised: boolean; state: string; id: string };
  expect(offered).toMatchObject({ raised: true, state: "pending" });
  const held = host.cards.get(offered.id);
  const target = held?.bindings.find(({ name }) => name === "templateTarget")?.value;
  if (typeof target !== "string") throw new Error("Missing template target");
  replies[`${templatePath}/compare/${older}...${target}`] = { json: captured.compare };
  replies.graphql = { json: gql(older, target) };
  const approved = await host.cards.decide({ threadId, cardId: offered.id, decision: "approve" });
  expect(approved).toMatchObject({
    decided: true,
    card: {
      state: "binding failed",
      outcome: { reason: `template PR #${prNumber} already carries the target` },
    },
  });
  expect(host.cards.listIntents()).toEqual([]);
  expect(sends()).toEqual([]);
});

it("refuses a current template PR from the captured approval responses", async () => {
  const host = open();
  const threadId = host.engine.create({ scope: "partition" });
  const sha = captured.main.sha;
  const marker = captured.fork.data.repository.marker?.text.trim();
  if (!marker) throw new Error("Capture lacks the fork main marker");
  const input = draft();
  const offered = host.cards.raise({
    ...input,
    threadId,
    bindings: input.bindings.map((binding) =>
      ["templateMain", "templateTarget"].includes(binding.name)
        ? { ...binding, value: sha }
        : binding,
    ),
  });
  if (!offered.raised) throw new Error("Expected pending card");
  replies[`${templatePath}/commits/main`] = { json: captured.main };
  replies[`${templatePath}/compare/${marker}...${sha}`] = { json: captured.compare };
  replies.graphql = { json: captured.fork };
  const decided = await host.cards.decide({
    threadId,
    cardId: offered.card.id,
    decision: "approve",
  });
  expect(decided).toMatchObject({
    decided: true,
    card: {
      state: "binding failed",
      outcome: { reason: `template PR #${prNumber} already carries the target` },
    },
  });
  expect(sends()).toEqual([]);
});

it("fails a damaged fork target before invoking gh", async () => {
  const host = open();
  expect(await host.offer("../..").approve()).toMatchObject({
    state: "binding failed",
    outcome: { reason: "fork not read" },
  });
  expect(calls()).toEqual([]);
});

it.each(["ready", "classic token", "no scope list", "inactive classic token", "no lane cap"])(
  "commits the bound argv and numeric account before dispatch with %s",
  async (variant) => {
    const host = open();
    const card = host.offer();
    if (variant === "classic token")
      replies["auth status --hostname github.com"] = { stderr: classic };
    if (variant === "no scope list")
      replies["auth status --hostname github.com"] = {
        stderr: ready.replace(/^.*Token scopes:.*$/mu, ""),
      };
    if (variant === "inactive classic token")
      replies["auth status --hostname github.com"] = {
        stderr: statusText("inactive-classic")
          .replace("'repo', 'workflow'", "'repo'")
          .replace("'gist', 'read:org', 'repo'", "'repo', 'workflow'"),
      };
    if (variant === "no lane cap")
      lanes = () => ({ load: { cap: null, unread: "PR checks", inflight: [] } });
    beforeCommand = (args) => {
      if (args[0] !== "workflow") return;
      expect(host.cards.listIntents()).toMatchObject([
        { charged: true, intent: { argv: argvFor(repo), accountId: String(accountId) } },
      ]);
      expect(host.cards.get(card.id)?.state).toBe("executing");
    };
    const result = await card.approve();
    expect(result).toMatchObject({ state: "executing", outcome: { runUrl } });
    expect(host.cards.listIntents()[0]?.intent.receipt).toMatchObject({ exitCode: 0, runUrl });
    expect(sends()).toEqual([{ argv: argvFor(repo), cwd: forge }]);
    expect(host.reconcile).toHaveBeenCalledExactlyOnceWith(card.id);
    if (variant === "no lane cap")
      expect(result.bindings).toContainEqual({ name: "laneRoom", value: "no lane cap set" });
  },
);

it("stores redacted CLI diagnostics with the receipt", async () => {
  const host = open();
  const card = host.offer();
  const secret = "ghp_fixture_diagnostic_secret";
  dispatch[argvFor(repo).join(" ")] = { stdout: `${runUrl}\n${secret}\n` };
  expect(await card.approve()).toMatchObject({ state: "executing", outcome: { runUrl } });
  const receipt = host.cards.listIntents()[0]?.intent.receipt;
  expect(receipt?.output).toContain("<redacted>");
  expect(receipt?.output).not.toContain(secret);
});

it.each(credentialKinds)(
  "keeps no part of a %s where a dispatch's receipt and reason are cut",
  async (kind) => {
    const refused = "could not create workflow dispatch event: HTTP 422: ";
    const send = (stderr: string) =>
      dispatchSyncTemplate(
        {
          runJSON: () => Promise.reject(new Error("not used")),
          async runText(_cmd, _args, opts) {
            opts?.onOutput?.("stderr", stderr);
            return { ok: true, data: "", stderr, exitCode: 1 };
          },
        },
        argvFor(repo),
        repo,
        sendCredential,
      );
    for (const text of [...splitAt(300, kind, refused), ...splitAt(4000, kind, refused)]) {
      const sent = await send(text);
      expect(sent).toMatchObject({ kind: "refused", reason: expect.stringContaining(refused) });
      expect(showsCredential(sent)).toBe(false);
    }
  },
);

const postError = (code: number) =>
  `could not create workflow dispatch event: HTTP ${code}: fixture reply (https://api.github.com/repos/${repo}/actions/workflows/923/dispatches)`;
it.each([400, 401, 403, 404, 422, 429])(
  "closes and releases only on dispatch POST refusal HTTP %d",
  async (code) => {
    const host = open();
    const card = host.offer();
    dispatch[argvFor(repo).join(" ")] = { stderr: postError(code), exit: 1 };
    const result = await card.approve();
    expect(result).toMatchObject({ state: "not applied", outcome: { reason: postError(code) } });
    expect(host.cards.listIntents()).toMatchObject([
      { closedAs: "not applied", charged: false, intent: { receipt: { exitCode: 1 } } },
    ]);
    expect(host.cards.liveCard(repo)).toBeUndefined();
    expect(host.cards.laneCharges()).toEqual([]);
    expect(sends()).toHaveLength(1);
  },
);

it.each<[string, Reply]>([
  ["empty successful response", {}],
  ["URL from a different fork", { stdout: githubUrl(second, `/actions/runs/${runId}`) }],
  ["an unlisted 409", { stderr: postError(409), exit: 1 }],
  ["a contradictory run URL and HTTP refusal", { stdout: runUrl, stderr: postError(403), exit: 1 }],
  ["a 503", { stderr: postError(503), exit: 1 }],
  ["a 404 in workflow discovery", { stderr: "HTTP 404: Not Found (GET workflow)", exit: 1 }],
  ["unparseable failure", { stderr: "unexpected CLI error", exit: 1 }],
  [
    "a warning before the refusal",
    { stderr: `warning: config unread\n${postError(403)}`, exit: 1 },
  ],
  ["timeout", { wait: 5000, stderr: postError(403), exit: 1 }],
])("keeps the charge and fork hold for %s", async (name, reply) => {
  const host = open();
  const card = host.offer();
  dispatch[argvFor(repo).join(" ")] = reply;
  if (name === "timeout") sendTimeout = 800;
  expect(await card.approve()).toMatchObject({ state: "unknown" });
  expect(host.cards.liveCard(repo)?.id).toBe(card.id);
  expect(host.cards.laneCharges()).toEqual([repo.toLowerCase()]);
  expect(host.cards.listIntents()[0]?.intent.receipt).toMatchObject({
    exitCode: name === "timeout" ? null : (reply.exit ?? 0),
  });
  expect(host.cards.listIntents()[0]?.intent.receipt?.runUrl).toBeUndefined();
  expect(sends()).toHaveLength(1);
});

it.skipIf(process.platform === "win32")(
  "keeps the charge and fork hold when gh exits by signal",
  async () => {
    const host = open();
    const card = host.offer();
    dispatch[argvFor(repo).join(" ")] = { kill: true };
    expect(await card.approve()).toMatchObject({ state: "unknown" });
    expect(host.cards.liveCard(repo)?.id).toBe(card.id);
    expect(host.cards.listIntents()).toMatchObject([
      { charged: true, intent: { receipt: { exitCode: null } } },
    ]);
    expect(sends()).toHaveLength(1);
  },
);

it("serializes final-lane approvals and counts the first committed intent before it can send", async () => {
  const host = open();
  lanes = () => ({ load: { cap: 1, inflight: [] } });
  const first = host.offer();
  const next = host.offer(second);
  let release = () => {};
  let releasePreflight = () => {};
  let preflights = 0;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  const preflight = new Promise<void>((resolve) => {
    releasePreflight = resolve;
  });
  beforeCommand = async (args) => {
    if (args[0] === "auth") {
      preflights++;
      await preflight;
    }
    if (args[0] === "workflow") await paused;
  };
  const trying = first.approve();
  const tryingNext = next.approve();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(preflights).toBe(1);
    releasePreflight();
    const secondCard = await tryingNext;
    expect(secondCard).toMatchObject({
      state: "waiting",
      outcome: { reason: "lane full (1 of 1)" },
    });
    expect(sends()).toHaveLength(0);
  } finally {
    releasePreflight();
    release();
    await Promise.allSettled([trying, tryingNext]);
  }
  expect(sends()).toHaveLength(1);
});

it("deduplicates a repository across observed occupancy and durable reservations", async () => {
  const host = open();
  const first = host.offer(second);
  await first.approve();
  lanes = () => ({
    load: { cap: 2, inflight: [{ repo: second.toUpperCase(), service: "search", what: "active" }] },
  });
  expect(await host.offer().approve()).toMatchObject({ state: "executing" });
  expect(sends()).toHaveLength(2);
});

it("uses a sweep committed during preflight before admitting the approval", async () => {
  const host = open();
  const card = host.offer();
  const { context, facts, reads, runs } = syncTemplateFixture();
  const restricted = {
    ...context,
    fleet: fleetOf(
      context.fleet.services.filter((service) => service.repo === repo),
      context.stackRepo,
    ),
    paths: { ...context.paths, lanesOverride: 1 },
  };
  const completed = runs.template[0];
  if (!completed) throw new Error("Missing captured template run");
  runs.template = [{ ...completed, status: "in_progress" }];
  const sweep = sweepService(host, { ...restricted }, facts, reads);
  const before = { load: { cap: 1, inflight: [] } };
  const watch = new WatchRoutes({
    db: () => host.db,
    fleet: watchFleet(restricted),
    appData: directory,
    ctx: restricted,
    exec: host.exec,
    onError(error) {
      throw error;
    },
  });
  lanes = () => {
    const saved = watch.savedSweep();
    return saved ? admissionLanes(saved.actionEvidence) : before;
  };
  beforeCommand = async (args) => {
    if (args.includes("graphql")) expect(await sweep.start()).toBe(true);
  };
  try {
    expect(await card.approve()).toMatchObject({
      state: "waiting",
      outcome: { reason: "lane full (1 of 1)" },
    });
    expect(sends()).toEqual([]);
  } finally {
    await sweep.stop();
  }
});

it.each(["stale", "retained", "capped", "unread"] as const)(
  "refuses %s lane evidence from the newest sweep",
  async (variant) => {
    const host = open();
    const { facts, context, reads, lists, sweep } = syncTemplateFixture();
    const services = context.fleet.services.filter(
      (service) => "repo" in service && service.repo === repo,
    );
    const restricted = {
      ...context,
      fleet: fleetOf(services, context.stackRepo),
      paths: { ...context.paths, lanesOverride: 2 },
    };
    expect(restricted.fleet.forks.map(({ repo }) => repo)).toEqual([repo]);
    const original = reads.runs[0] as ReadRecord;
    const at = new Date(context.clock.now().getTime() - 2 * SWEEP_MS - 1).toISOString();
    const runRead: ReadRecord =
      variant === "stale"
        ? { ...original, observedAt: at }
        : variant === "retained"
          ? { ...original, retainedFrom: original.observedAt }
          : variant === "capped"
            ? { ...original, completeness: { kind: "cut", reason: "page", read: 1, total: 2 } }
            : { ...original, failure: "not read" };
    expect(lists[repo]?.pullRequests.read).toBeDefined();
    expect(
      admissionLanes({ ...sweep.actionEvidence, context: restricted, facts, reads }).load?.unread,
    ).toBeUndefined();
    lanes = () =>
      admissionLanes({ facts, context: restricted, reads: { ...reads, runs: [runRead] } });
    expect(await host.offer().approve()).toMatchObject({
      state: "waiting",
      outcome: { reason: expect.stringMatching(/^lanes not read since/u) },
    });
    expect(sends()).toEqual([]);
  },
);

it.each(["approved", "intent", "executing", "sent", "receipt", "closed"])(
  "recovers without sending twice after a crash at %s",
  async (step) => {
    if (step === "closed") dispatch[argvFor(repo).join(" ")] = { stderr: postError(403), exit: 1 };
    writeConfig(step);
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./fixtures/sync-template-crash.mjs", import.meta.url)),
        database,
        configFile,
        step,
        JSON.stringify(draft()),
      ],
      { detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] },
    );
    const exit = once(child, "exit");
    const output = createInterface({ input: child.stdout });
    const line = Promise.race([
      once(output, "line"),
      exit.then(() => {
        throw new Error("Crash writer exited early");
      }),
    ]);
    let cardId: string;
    let threadId: string;
    try {
      const [info] = await line;
      ({ cardId, threadId } = JSON.parse(String(info)));
      if (step === "sent")
        await vi.waitFor(() => expect(existsSync(`${configFile}.sent`)).toBe(true), {
          timeout: 5000,
        });
    } finally {
      output.close();
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
        child.kill("SIGKILL");
      }
      await exit;
      await killSent(`${configFile}.sent`);
    }
    const { cards } = open();
    const expected = ["sent", "receipt", "closed"].includes(step) ? 1 : 0;
    expect(sends()).toHaveLength(expected);
    expect(cards.get(cardId)?.state).toBe(
      step === "approved" ? "binding failed" : step === "closed" ? "not applied" : "unknown",
    );
    expect((await cards.decide({ cardId, threadId, decision: "approve" })).decided).toBe(false);
    expect(sends()).toHaveLength(expected);
    expect(cards.laneCharges()).toEqual(
      step === "approved" || step === "closed" ? [] : [repo.toLowerCase()],
    );
  },
);

type SnapshotFixture = ReturnType<typeof syncTemplateFixture>;
function sweepService(
  { db, cards, exec }: Pick<ReturnType<typeof open>, "db" | "cards" | "exec">,
  ctx: SnapshotFixture["context"],
  facts: SnapshotFixture["facts"],
  reads: SnapshotFixture["reads"],
  onCommitted?: ConstructorParameters<typeof SweepService>[0]["onCommitted"],
) {
  return new SweepService({
    db,
    ctx,
    exec,
    factsSchema,
    fleet: ctx.stackRepo,
    appData: directory,
    doctor: () => ({ state: "clear", problems: [] }),
    onError(error) {
      throw error;
    },
    dispatched: (facts, reads) => dispatchedTemplateForks(cards, facts, reads),
    ...(onCommitted ? { onCommitted } : {}),
    createSweeper: (options) =>
      new Sweeper({
        ...options,
        cacheSchema,
        emptyCache,
        areas: [],
        persist: {
          ...options.persist,
          load: async () => ({ facts, reads, cache: emptyCache() }),
        },
      }),
  });
}

/** The card's own thread host, over a store whose sweeps read the given lanes. */
function openWired(lanesOverride: number, status: string) {
  const { context, facts, reads, runs } = syncTemplateFixture();
  const ctx = {
    ...context,
    fleet: fleetOf(
      context.fleet.services.filter((service) => service.repo === repo),
      context.stackRepo,
    ),
    paths: { ...context.paths, lanesOverride },
  };
  const run = runs.template[0];
  if (!run) throw new Error("Missing captured template run");
  runs.template = [{ ...run, status }];
  const db = openStore(database);
  dispose = async () => db.close();
  const exec = fakeExec();
  const watch = new WatchRoutes({
    db: () => db,
    fleet: watchFleet(ctx),
    ctx,
    appData: directory,
    exec,
    onError(error) {
      throw error;
    },
  });
  const unavailable = () => {
    throw new Error("Approval only uses the forge");
  };
  const host = openThreadHost({
    db,
    storePath: database,
    scopes: new ScopeRegistry(context.fleet.services),
    savedSweep: watch.savedSweep,
    git: unavailable,
    runtime: unavailable,
    workspaces: unavailable,
    exec,
    forgeCwd: forge,
    env: {},
  });
  const sweep = sweepService({ db, cards: host.cards, exec }, ctx, facts, reads);
  dispose = async () => {
    await sweep.stop();
    await host.stop();
    db.close();
  };
  return { host, sweep };
}

it("admits against the saved Watch sweep through the thread host", async () => {
  const { host, sweep } = openWired(1, "in_progress");
  const { input } = offerCard(host.engine, host.cards, second);
  expect(await host.decideCard(input)).toMatchObject({
    decided: true,
    card: { state: "waiting", outcome: { reason: "lanes not read since never" } },
  });
  expect(await sweep.start()).toBe(true);
  await host.reconcileAll(() => false);
  expect(host.cards.get(input.cardId)).toMatchObject({
    state: "waiting",
    outcome: { reason: "lane full (1 of 1)" },
  });
  expect(host.cards.listIntents()).toEqual([]);
  expect(sends()).toEqual([]);
  expect(calls().every(({ cwd }) => cwd === forge)).toBe(true);
});

it("sends no dispatch once the host is stopping, however late the stop comes", async () => {
  const { host, sweep } = openWired(2, "completed");
  const { input } = offerCard(host.engine, host.cards);
  expect(await sweep.start()).toBe(true);
  let stopping: Promise<void> | undefined;
  beforeCommand = ([command]) => {
    // Not awaited here: stopping waits for the approval that is asking for this command.
    if (command === "workflow") stopping = host.stop();
  };
  const result = await host.decideCard(input);
  expect(stopping).toBeDefined();
  await stopping;
  expect(sends()).toEqual([]);
  expect(result).toMatchObject({
    card: { state: "not applied", outcome: { reason: "stopped before sending" } },
  });
  expect(host.cards.listIntents()).toMatchObject([{ closedAs: "not applied", charged: false }]);
  expect(host.cards.laneCharges()).toEqual([]);
});

it("omits an acknowledged dispatch after its lane charge is released", async () => {
  const { cards, offer } = open();
  const card = offer();
  await card.approve();
  const { facts, reads } = syncTemplateFixture();
  expect(dispatchedTemplateForks(cards, facts, reads)).toHaveProperty([repo]);
  cards.close(card.id, { state: "applied", outcome: { runUrl } });
  expect(cards.releaseLane(card.id, runUrl)).toBe(true);
  expect(cards.listIntents()).toMatchObject([
    { charged: false, intent: { receipt: { exitCode: 0, runUrl } } },
  ]);
  expect(dispatchedTemplateForks(cards, facts, reads)).toEqual({});
});

it("projects an acknowledged dispatch on the next committed sweep and never covers a missing run", async () => {
  const host = open();
  const card = host.offer();
  await card.approve();
  const { context, facts, reads, noPr } = syncTemplateFixture();
  noPr();
  const observedAt = context.clock.now().toISOString();
  const compared: ReadRecord = {
    source: TEMPLATE_REPO,
    object: `${templatePath}/compare/${older}...${main}`,
    observedAt,
    completeness: { kind: "complete" },
  };
  const afterCommit = vi.fn();
  const sweep = sweepService(
    host,
    context,
    facts,
    {
      ...reads,
      template: [...reads.template, compared],
    },
    afterCommit,
  );
  try {
    expect(await sweep.start()).toBe(true);
    const view = sweep.latest();
    const rollout = view?.briefing.places?.find(({ place }) => place === "engineering")?.visual;
    if (rollout?.kind !== "rollout") throw new Error("Missing rollout projection");
    expect(rollout.projection?.forks.find(({ service }) => service === "partition")?.stage).toBe(
      "dispatching",
    );
    expect(afterCommit).toHaveBeenCalledOnce();
    expect(afterCommit.mock.calls[0]?.[0]({ repo, runId, runUrl })).toBe(false);
  } finally {
    await sweep.stop();
  }
});

it.each(["completed", "in_progress", "retained"] as const)(
  "sweep coverage requires positive evidence for the exact run (%s)",
  async (status) => {
    const host = open();
    const { context, facts, reads, runs } = syncTemplateFixture();
    const actual = runs.template[0];
    if (!actual) throw new Error("Missing captured template run");
    const afterCommit = vi.fn();
    const retained = status === "retained";
    runs.template = [
      { ...actual, id: runId, url: runUrl, status: retained ? "completed" : status },
    ];
    const evidence = retained
      ? {
          ...reads,
          runs: reads.runs.map((read) => ({ ...read, retainedFrom: read.observedAt })),
        }
      : reads;
    const sweep = sweepService(host, context, facts, evidence, afterCommit);
    try {
      expect(await sweep.start()).toBe(true);
      const covered = afterCommit.mock.calls[0]?.[0];
      expect(covered({ repo, runId, runUrl })).toBe(!retained);
      expect(covered({ repo, runId: runId + 1, runUrl })).toBe(false);
    } finally {
      await sweep.stop();
    }
  },
);

function startTestHost(options: Partial<HostOptions> = {}) {
  return startHost({
    storePath: database,
    stub: false,
    smoke: false,
    parentPort: { on() {} },
    env: {},
    platform: process.platform,
    pid: process.pid,
    lifecycle: { once: vi.fn(), exit: vi.fn<() => never>() },
    ...options,
  });
}

function completedReceiptRead() {
  replies[`repos/${repo}/actions/runs/${runId}`] = {
    json: {
      id: runId,
      path: ".github/workflows/sync-template.yml",
      event: "workflow_dispatch",
      status: "completed",
      conclusion: "success",
      created_at: "2026-12-17T23:36:51Z",
      html_url: runUrl,
      run_attempt: 1,
      actor: { id: accountId },
      repository: { full_name: repo },
    },
  };
}

it("counts a dispatch in the host sweep and releases its charge when a committed sweep covers it", async () => {
  const initial = open();
  const card = initial.offer();
  await card.approve();
  await dispose?.();
  dispose = undefined;
  completedReceiptRead();

  const { context, facts, reads, runs, noPr } = syncTemplateFixture();
  noPr();
  const actual = runs.template[0];
  if (!actual) throw new Error("Missing captured template run");
  runs.template = [];
  let core: Sweeper<ReturnType<typeof emptyCache>> | undefined;
  const wrapSweeper = WatchRoutes.prototype.sweeper;
  using _replay = vi.spyOn(WatchRoutes.prototype, "sweeper").mockImplementation(function (
    this: WatchRoutes,
  ) {
    return wrapSweeper.call(this, (options) => {
      core = new Sweeper({
        ...options,
        cacheSchema,
        emptyCache,
        areas: [],
        context: () => context,
        beforeSweep: ({ facts }) => {
          const forkRuns = facts.runs.data?.[repo];
          if (!forkRuns) throw new Error("Missing captured fork runs");
          forkRuns.template = runs.template;
        },
        persist: {
          ...options.persist,
          load: async () => ({ facts, reads, cache: emptyCache() }),
        },
      });
      return core;
    });
  });
  using lookup = vi.spyOn(HostExec.prototype, "runJSON").mockImplementation(fakeExec().runJSON);
  const runtime = startTestHost();
  const observer = openStore(database);
  const sweep = createHostSweep?.();
  const state = () =>
    observer
      .prepare(
        "SELECT c.state, i.charged FROM act_cards c JOIN act_intents i ON i.card_id = c.id WHERE c.id = ?",
      )
      .get(card.id);
  try {
    if (!(sweep instanceof SweepService)) throw new Error("Host did not create its sweep service");
    await vi.waitFor(() => expect(state()).toMatchObject({ state: "applied", charged: 1 }), {
      timeout: 4000,
    });
    expect(await sweep.start()).toBe(true);
    expect(
      core?.model.template.rows.find(({ service }) => service === "partition")?.dispatched,
    ).toBeTypeOf("string");
    expect(state()).toMatchObject({ state: "applied", charged: 1 });
    expect(lookup).toHaveBeenCalledOnce();

    const firstCursor = sweep.latest()?.cursor ?? 0;
    runs.template = [{ ...actual, id: runId, url: runUrl, status: "completed" }];
    expect(await sweep.sweep()).toBe(true);
    expect(sweep.latest()?.cursor).toBeGreaterThan(firstCursor);
    await vi.waitFor(() => expect(state()).toMatchObject({ state: "applied", charged: 0 }));
    expect(sends()).toHaveLength(1);
  } finally {
    await sweep?.stop();
    observer.close();
    await runtime.stop();
  }
});

it("starts with threads locked and retries opening them after the lock clears", async () => {
  using lock = new DatabaseSync(`${database}.threads-lock`);
  lock.exec("BEGIN EXCLUSIVE");
  using logged = vi.spyOn(console, "error").mockImplementation(() => {});
  let connect: ((event: HostConnection) => void) | undefined;
  const runtime = startTestHost({
    stub: true,
    smoke: true,
    parentPort: {
      on: (_event, listener) => {
        connect = listener;
      },
    },
  });
  const { port1, port2 } = new MessageChannel();
  const received = vi.fn();
  port2.on("message", received);
  const request = (id: string, type: "ping" | "threads.list"): Message => ({
    version: PROTOCOL_VERSION,
    id,
    type,
    kind: "request",
    payload: {},
  });
  try {
    expect(logged).toHaveBeenCalledWith("Could not start the thread host.", expect.any(Error));
    connect?.({ data: request("connect", "ping"), ports: [port1] });
    port2.postMessage({ data: request("alive", "ping") });
    port2.postMessage({ data: request("locked", "threads.list") });
    await vi.waitFor(() => {
      expect(received).toHaveBeenCalledWith(expect.objectContaining({ id: "alive", type: "pong" }));
      expect(received).toHaveBeenCalledWith(
        expect.objectContaining({ id: "locked", type: "error" }),
      );
    });
    lock.exec("ROLLBACK");
    port2.postMessage({ data: request("retry", "threads.list") });
    await vi.waitFor(() =>
      expect(received).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "retry",
          type: "threads.result",
          payload: { threads: [] },
        }),
      ),
    );
  } finally {
    port2.close();
    port1.close();
    await runtime.stop();
  }
});

it("starts the reconciler on host restart without any thread request or another dispatch", async () => {
  const initial = open();
  const card = initial.offer();
  expect(await card.approve()).toMatchObject({ state: "executing" });
  await dispose?.();
  dispose = undefined;
  completedReceiptRead();
  const fake = fakeExec();
  using lookup = vi.spyOn(HostExec.prototype, "runJSON").mockImplementation(fake.runJSON);
  const runtime = startTestHost();
  const observer = openStore(database);
  try {
    const row = () => observer.prepare("SELECT state FROM act_cards WHERE id = ?").get(card.id);
    await vi.waitFor(() => expect(row()).toMatchObject({ state: "applied" }), { timeout: 4000 });
    expect(lookup).toHaveBeenCalledExactlyOnceWith(
      "gh",
      ["api", "--hostname", "github.com", `repos/${repo}/actions/runs/${runId}`],
      expect.objectContaining({ cwd: forge }),
    );
    expect(sends()).toHaveLength(1);
  } finally {
    observer.close();
    await runtime.stop();
  }
});
