// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  githubUrl,
  type ReadRecord,
  Sweeper,
  TEMPLATE_REPO,
} from "@spi-code/core";
import { ThreadEngine } from "@spi-code/threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sendCredential, sendToken } from "../../test/send-credential.js";
import { credentialKinds, showsCredential, splitAt } from "../../test/split-tokens.js";
import { repo, syncTemplateFixture } from "../../test/watch/sync-template-fixture.js";
import { HostExec } from "../exec/host-exec.js";
import { type HostOptions, startHost } from "../host.js";
import type { HostConnection } from "../process/connections.js";
import { WatchRoutes } from "../process/routes.js";
import type { SetupServiceOptions } from "../setup/service.js";
import { openStore } from "../store/open.js";
import { SweepService } from "../sweep/service.js";
import { dispatchedTemplateForks } from "../sweep/template-dispatch.js";
import { CardStore } from "./store.js";
import { dispatchSyncTemplate } from "./sync-template-send.js";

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
const forbidden = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_HOST",
  "GH_CONFIG_DIR",
  "SPI_SKIP_GUARD",
  "SPI_DISABLE_DEPLOY_GUARD",
];
const { main, marker: older } = syncTemplateFixture();
const templatePath = `repos/${TEMPLATE_REPO}`;
const argv = ["workflow", "run", "sync-template.yml", "-R", repo, "--ref", "main"];

let directory: string;
let database: string;
let forge: string;
let configFile: string;
let log: string;
let bin: string;
let replies: Record<string, { json: unknown }>;
let dispose: (() => Promise<void>) | undefined;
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
  replies = {};
  createHostSweep = undefined;
});

function writeConfig() {
  writeFileSync(
    configFile,
    JSON.stringify({ cwd: forge, log, replies, dispatch: {}, forbidden, token: sendToken }),
  );
}

const hostRunJSON = HostExec.prototype.runJSON;
const gh = fileURLToPath(new URL("./fixtures/sync-template-gh.mjs", import.meta.url));

function fakeExec(): Exec {
  const host = new HostExec({
    appData: directory,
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
  const command = async (cmd: string, opts?: ExecOptions) => {
    expect(cmd).toBe("gh");
    writeConfig();
    return { ...opts, cwd: opts?.cwd ?? forge };
  };
  return {
    runJSON: async <T>(cmd: string, args: string[], opts?: ExecOptions) =>
      runJSON<T>(process.execPath, [gh, configFile, ...args], await command(cmd, opts)),
    runText: async (cmd, args, opts) =>
      host.runText(process.execPath, [gh, configFile, ...args], await command(cmd, opts)),
  };
}

/** A store whose approved card stands as one an earlier version sent, its receipt on disk. */
function open() {
  const db = openStore(database);
  const engine = new ThreadEngine(db, {
    runtime: { run: async () => {} },
    workspace: { resolve: () => ({ cwd: forge }) },
    context: { prepare: () => ({ instructions: "", attachments: [] }) },
    tools: { offer: () => [] },
  });
  const cards = new CardStore(db, engine);
  const exec = fakeExec();
  cards.register("sync_template", (card, writes) => {
    writes.record({ argv, bindings: card.bindings, accountId: String(accountId) });
    writes.executing();
    writes.attachReceipt({ exitCode: 0, runUrl });
  });
  dispose = async () => {
    await engine.shutdown();
    db.close();
  };
  return {
    db,
    cards,
    exec,
    async sent() {
      const threadId = engine.create({ scope: "service:partition" });
      const raised = cards.raise({
        threadId,
        tool: "sync_template",
        tier: "change",
        target: { repo, label: repo },
        args: {},
        bindings: [{ name: "templateMain", value: main }],
      });
      if (!raised.raised) throw new Error("Expected pending card");
      const { id } = raised.card;
      await cards.decide({ cardId: id, threadId, decision: "approve" });
      expect(cards.get(id)).toMatchObject({ state: "executing", outcome: { runUrl } });
      return id;
    },
  };
}

afterEach(async () => {
  await dispose?.();
  dispose = undefined;
  await rm(directory, { force: true, recursive: true, maxRetries: 20, retryDelay: 250 });
});

const replying = (stdout: string, stderr: string, exitCode: number | null): Exec => ({
  runJSON: () => Promise.reject(new Error("not used")),
  async runText(_cmd, _args, opts) {
    if (stdout) opts?.onOutput?.("stdout", stdout);
    if (stderr) opts?.onOutput?.("stderr", stderr);
    return { ok: true, data: stdout, stderr, exitCode };
  },
});
const dispatched = (stdout: string, stderr = "", exitCode: number | null = 0) =>
  dispatchSyncTemplate(replying(stdout, stderr, exitCode), argv, repo, sendCredential);

it("hands gh the argv and the sign-in, and takes the run it names", async () => {
  const exec = replying(`${runUrl}\n`, "", 0);
  const runText = vi.spyOn(exec, "runText");
  expect(await dispatchSyncTemplate(exec, argv, repo, sendCredential)).toEqual({
    kind: "accepted",
    receipt: { exitCode: 0, runUrl, output: `${runUrl}\n` },
  });
  expect(runText).toHaveBeenCalledExactlyOnceWith("gh", argv, {
    credential: sendCredential,
    acceptNonZeroExit: true,
    timeoutMs: 30_000,
    onOutput: expect.any(Function),
  });
});

it.each([
  ["spawn gh ENOENT", "gh executable not found"],
  ["spawn gh EMFILE", "stopped before sending"],
])("refuses a dispatch that never started: %s", async (error, reason) => {
  const exec: Exec = {
    ...replying("", "", 0),
    runText: async () => ({ ok: false, error, code: null, notStarted: true }),
  };
  expect(await dispatchSyncTemplate(exec, argv, repo, sendCredential)).toEqual({
    kind: "refused",
    reason,
  });
});

it.each(credentialKinds)(
  "keeps no part of a %s where a dispatch's receipt and reason are cut",
  async (kind) => {
    const refused = "could not create workflow dispatch event: HTTP 422: ";
    for (const text of [...splitAt(300, kind, refused), ...splitAt(4000, kind, refused)]) {
      const sent = await dispatched("", text, 1);
      expect(sent).toMatchObject({ kind: "refused", reason: expect.stringContaining(refused) });
      expect(showsCredential(sent)).toBe(false);
    }
  },
);

const postError = (code: number) =>
  `could not create workflow dispatch event: HTTP ${code}: fixture reply (https://api.github.com/repos/${repo}/actions/workflows/923/dispatches)`;
it.each([400, 401, 403, 404, 422, 429])("takes HTTP %d as a refusal", async (code) => {
  expect(await dispatched("", postError(code), 1)).toMatchObject({
    kind: "refused",
    reason: postError(code),
    receipt: { exitCode: 1 },
  });
});

it.each([
  ["empty successful response", "", "", 0],
  ["URL from a different fork", githubUrl(second, `/actions/runs/${runId}`), "", 0],
  ["an unlisted 409", "", postError(409), 1],
  ["a contradictory run URL and HTTP refusal", runUrl, postError(403), 1],
  ["a 503", "", postError(503), 1],
  ["a 404 in workflow discovery", "", "HTTP 404: Not Found (GET workflow)", 1],
  ["unparseable failure", "", "unexpected CLI error", 1],
  ["a warning before the refusal", "", `warning: config unread\n${postError(403)}`, 1],
  ["an exit by signal or time limit", "", postError(403), null],
] as const)("does not know whether GitHub took %s", async (_name, stdout, stderr, exitCode) => {
  const sent = await dispatched(stdout, stderr, exitCode);
  expect(sent).toMatchObject({ kind: "unknown", receipt: { exitCode } });
  expect(sent.receipt?.runUrl).toBeUndefined();
});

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

it("omits an acknowledged dispatch after its lane charge is released", async () => {
  const { cards, sent } = open();
  const id = await sent();
  const { facts, reads } = syncTemplateFixture();
  expect(dispatchedTemplateForks(cards, facts, reads)).toHaveProperty([repo]);
  cards.close(id, { state: "applied", outcome: { runUrl } });
  expect(cards.releaseLane(id, runUrl)).toBe(true);
  expect(cards.listIntents()).toMatchObject([
    { charged: false, intent: { receipt: { exitCode: 0, runUrl } } },
  ]);
  expect(dispatchedTemplateForks(cards, facts, reads)).toEqual({});
});

it("projects an acknowledged dispatch on the next committed sweep and never covers a missing run", async () => {
  const host = open();
  await host.sent();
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
  const id = await open().sent();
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
      .get(id);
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
  const id = await open().sent();
  await dispose?.();
  dispose = undefined;
  completedReceiptRead();
  const fake = fakeExec();
  using lookup = vi.spyOn(HostExec.prototype, "runJSON").mockImplementation(fake.runJSON);
  const runtime = startTestHost();
  const observer = openStore(database);
  try {
    const row = () => observer.prepare("SELECT state FROM act_cards WHERE id = ?").get(id);
    await vi.waitFor(() => expect(row()).toMatchObject({ state: "applied" }), { timeout: 4000 });
    expect(lookup).toHaveBeenCalledExactlyOnceWith(
      "gh",
      ["api", "--hostname", "github.com", `repos/${repo}/actions/runs/${runId}`],
      expect.objectContaining({ cwd: forge }),
    );
  } finally {
    observer.close();
    await runtime.stop();
  }
});
