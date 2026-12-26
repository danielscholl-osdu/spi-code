// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ToolInvocation } from "@microsoft/copilot-sdk";
import { type Exec, emptyCache, RecordingExec } from "@spi-code/core";
import { ThreadEngine } from "@spi-code/threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { syncTemplateFixture as fixture, repo } from "../../test/watch/sync-template-fixture.js";
import { CardStore } from "../cards/store.js";
import { HostExec } from "../exec/host-exec.js";
import { WatchRoutes, watchFleet } from "../process/routes.js";
import { createLeaseStore } from "../store/leases.js";
import { openStore } from "../store/open.js";
import { createSnapshotStore } from "../store/snapshots.js";
import type { SavedSweep } from "../threads/context/sweep.js";
import { syncTemplateTool } from "./sync-template.js";

const oldTime = "2026-11-05T14:00:00Z";
const empty = { total_count: 0, workflow_runs: [] };
const capturedRun = {
  id: 50194053720,
  status: "waiting",
  conclusion: null,
  html_url: "https://github.com/Azure/osdu-spi-partition/actions/runs/50194053720",
};
type Reply = (path: string) => string | undefined;

function fakeGh(reply?: Reply) {
  return new RecordingExec(
    async (cmd, args) => {
      expect(cmd).toBe("gh");
      expect(args[0]).toBe("api");
      const path = args[1] ?? "";
      const overridden = reply?.(path);
      if (overridden !== undefined) return { stdout: overridden, stderr: "", exit: 0 };
      if (path === `repos/${repo}`)
        return { stdout: '{"default_branch":"release/main"}', stderr: "", exit: 0 };
      expect(path.startsWith(`repos/${repo}/actions/workflows/sync-template.yml/runs?`)).toBe(true);
      return { stdout: JSON.stringify(empty), stderr: "", exit: 0 };
    },
    () => {},
  );
}

let directory: string;
let db: DatabaseSync;
let engine: ThreadEngine<never>;
let store: CardStore;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "spi-sync-template-"));
  db = openStore(join(directory, "store.sqlite"));
  engine = new ThreadEngine<never>(db, {
    runtime: { run: async () => {} },
    context: { prepare: () => ({ instructions: "", attachments: [] }) },
    tools: { offer: () => [] },
    workspace: { resolve: () => ({ cwd: directory }) },
  });
  store = new CardStore(db, engine);
});
afterEach(async () => {
  await engine.shutdown();
  db.close();
  await rm(directory, { recursive: true, force: true });
});

const invocation = {
  sessionId: "session",
  toolCallId: "call",
  toolName: "sync_template",
  arguments: {},
};
function offer(
  sweep?: SavedSweep,
  exec: Pick<Exec, "runJSON"> = fakeGh(),
  cards: Pick<CardStore, "raise" | "liveCard"> = store,
) {
  const threadId = engine.create({ scope: "partition" });
  const tool = syncTemplateTool(
    {
      cards,
      exec,
      latest: () => sweep,
      forgeCwd: directory,
    },
    repo,
    { threadId, signal: new AbortController().signal },
  ).tool;
  return {
    threadId,
    call: async (sdkCall: ToolInvocation = invocation) =>
      (await tool.handler({}, sdkCall)) as { raised: boolean; id: string },
    handler: tool.handler,
  };
}

it("requires a saved sweep", async () => {
  await expect(offer().call()).resolves.toEqual({ raised: false, reason: "not read yet" });
});

it.each(["fleet", "github", "runs", "template"] as const)(
  "names the unread %s area and its last read",
  async (area) => {
    const input = fixture();
    const label = { fleet: "fleet", github: "GitHub PRs", runs: "fork runs", template: "template" }[
      area
    ];
    const read = area === "github" ? input.pullRequests.read : input.reads[area][0];
    if (!read) throw new Error(`No recorded ${area} read`);
    const count = { kind: "cut" as const, read: 0, total: 1, reason: "capped" };
    for (const record of [
      { ...read, observedAt: oldTime },
      { ...read, retainedFrom: oldTime },
      { ...read, completeness: count },
    ]) {
      if (area === "github") input.pullRequests.read = record;
      else input.reads[area][0] = record;
      await expect(offer(input.sweep).call()).resolves.toEqual({
        raised: false,
        reason: `${label} not read (last read: ${record.retainedFrom ?? record.observedAt})`,
      });
    }
    if (area === "github") delete input.lists[repo];
    else input.reads[area].length = 0;
    await expect(offer(input.sweep).call()).resolves.toEqual({
      raised: false,
      reason: `${label} not read (last read: never)`,
    });
  },
);

it.each<[string, (input: ReturnType<typeof fixture>) => void]>([
  [
    "fork not read",
    ({ repos }) => {
      delete repos[repo];
    },
  ],
  [
    "mirror: never runs Sync Template",
    ({ variable }) => {
      variable.syncMode = "mirror";
    },
  ],
  [
    "sync mode not read",
    ({ reads }) => {
      const record = reads.fleet[1];
      if (!record) throw new Error("No recorded variable read");
      reads.fleet[1] = { ...record, failure: "GitHub failed", retainedFrom: oldTime };
    },
  ],
  [
    "behind not read",
    ({ fork }) => {
      delete fork.marker;
    },
  ],
  [
    "projection not read",
    ({ noPr }) => {
      noPr();
    },
  ],
  [
    "not projected to stage",
    ({ noPr, projection }) => {
      noPr();
      projection();
    },
  ],
  [
    "already current at",
    ({ fork, main, noPr, projection }) => {
      noPr();
      fork.marker = main;
      projection();
    },
  ],
  [
    "template PR marker not read",
    ({ pr }) => {
      delete pr.headMarker;
    },
  ],
  [
    "template PR marker not read",
    ({ pr }) => {
      pr.headMarker = "f".repeat(40);
    },
  ],
  [
    "template PR #220 already carries the target",
    ({ pr, main }) => {
      pr.headMarker = main;
    },
  ],
])("keeps the fork unchanged when it says %s", async (reason, change) => {
  const input = fixture();
  change(input);
  await expect(offer(input.sweep).call()).resolves.toMatchObject({
    raised: false,
    reason: expect.stringContaining(reason),
  });
});

it("names positive run evidence from the sweep even if the other areas are unread", async () => {
  const input = fixture();
  input.reads.fleet.length = 0;
  const run = input.runs.template[0];
  if (!run) throw new Error("No recorded template run");
  run.status = "queued";
  await expect(offer(input.sweep).call()).resolves.toMatchObject({
    raised: false,
    reason: expect.stringContaining("is queued"),
    runUrl: run.url,
  });
});

it("names an older targeted run outside the saved five-run window, even when the fleet read fails", async () => {
  const input = fixture();
  input.reads.fleet.length = 0;
  expect(input.runs.template.every(({ id }) => id !== capturedRun.id)).toBe(true);
  const oldest = Math.min(...input.runs.template.map(({ createdAt }) => Date.parse(createdAt)));
  const gh = fakeGh((path) =>
    path.includes("status=waiting")
      ? JSON.stringify({
          total_count: 1,
          workflow_runs: [{ ...capturedRun, created_at: new Date(oldest - 1000).toISOString() }],
        })
      : undefined,
  );
  await expect(offer(input.sweep, gh).call()).resolves.toEqual({
    raised: false,
    reason: `Sync Template run #${capturedRun.id} is waiting`,
    runUrl: capturedRun.html_url,
  });
});

it("keeps a projected dispatch held while the run is still unavailable", async () => {
  const input = fixture();
  const visual = input.sweep.view.briefing.places?.find(
    ({ place }) => place === "engineering",
  )?.visual;
  if (visual?.kind !== "rollout" || !visual.projection)
    throw new Error("No recorded rollout projection");
  const row = visual.projection.forks.find(({ service }) => service === "partition");
  if (!row) throw new Error("No recorded partition rollout row");
  row.stage = "dispatching";
  await expect(offer(input.sweep).call()).resolves.toMatchObject({
    raised: false,
    reason: "Sync Template dispatched",
    workflowUrl: `https://github.com/${repo}/actions/workflows/sync-template.yml`,
  });
});

it("blocks when one targeted status is unread although the sweep is fresh", async () => {
  const { sweep } = fixture();
  const gh = fakeGh((path) => (path.includes("status=requested") ? "not JSON" : undefined));
  await expect(offer(sweep, gh).call()).resolves.toMatchObject({
    raised: false,
    reason: expect.stringContaining("fork runs not read"),
  });
});

it.each([false, true])(
  "can raise for a proved stage with no template PR (current marker: %s)",
  async (current) => {
    const input = fixture();
    input.noPr();
    if (current) input.fork.marker = input.main;
    input.projection().codeowners = true;
    await expect(offer(input.sweep).call()).resolves.toMatchObject({
      raised: true,
      state: "pending",
    });
  },
);

it("raises a pending card through WatchRoutes for an eligible fork in a saved sweep", async () => {
  const input = fixture();
  input.noPr();
  input.projection().codeowners = true;
  const now = input.context.clock.now().getTime();
  const fleet = watchFleet(input.context);
  const owner = "fixture-sweeper";
  const fence = createLeaseStore(db).acquire(fleet, owner, 60_000, now);
  if (fence === undefined) throw new Error("No sweep lease");
  createSnapshotStore(db).writeSnapshot(
    { fleet, owner, fence },
    { facts: input.facts, cache: emptyCache(), reads: input.reads },
    input.sweep.view,
    now,
  );
  const watch = new WatchRoutes({
    db: () => db,
    fleet,
    ctx: input.context,
    appData: directory,
    exec: fakeGh(),
    onError: (error) => {
      throw error;
    },
  });

  await expect(offer(watch.savedSweep()).call()).resolves.toMatchObject({
    raised: true,
    state: "pending",
  });
});

it("binds the default ref and template main while reserving a pending card once for concurrent threads", async () => {
  const { sweep, main } = fixture();
  const a = offer(sweep);
  const b = offer(sweep);
  const results = await Promise.all([a.call(), b.call()]);
  const pending = results.find((result) => result.raised);
  expect(pending).toMatchObject({ raised: true, state: "pending", reason: "waiting on you" });
  const id = (pending as { id: string }).id;
  const card = store.get(id);
  expect(card).toMatchObject({
    target: { repo },
    state: "pending",
    bindings: [
      { name: "templateMain", value: main },
      { name: "templateTarget", value: main },
      { name: "workflowRef", value: "release/main" },
      { name: "noActiveRun", value: true },
      { name: "notMirror", value: true },
      { name: "laneRoom", value: "checked on approval" },
    ],
  });
  expect(results.find((result) => !result.raised)).toMatchObject({
    raised: false,
    id,
    state: "pending",
    threadId: card?.threadId,
    count: 1,
    reason: "This fork already has a live card.",
  });
});

it("returns another thread's pending card when the fleet reads are unread", async () => {
  const { sweep, reads } = fixture();
  const threadId = engine.create({ scope: "partition" });
  const existing = store.raise({
    threadId,
    tool: "sync_template",
    tier: "change",
    target: { repo, label: repo },
    args: {},
    bindings: [],
  });
  if (!existing.raised) throw new Error("Expected a pending card");
  reads.fleet.length = 0;

  const runJSON = vi.fn(async () => {
    throw new Error("Unexpected forge read");
  });
  const other = offer(sweep, { runJSON });
  expect(other.threadId).not.toBe(threadId);
  await expect(other.call()).resolves.toMatchObject({
    raised: false,
    id: existing.card.id,
    state: "pending",
    threadId,
    count: 1,
  });
  expect(runJSON).not.toHaveBeenCalled();
  expect(db.prepare("SELECT count(*) AS count FROM act_cards").get()?.count).toBe(1);
});

it("returns the newest live card and the live count when recovery left several cards", async () => {
  const { sweep } = fixture();
  const cards = {
    liveCard: () => undefined,
    raise: vi.fn<CardStore["raise"]>().mockReturnValue({
      raised: false,
      id: "newest",
      state: "unknown",
      threadId: "previous-thread",
      count: 2,
    }),
  };
  const refusal = await offer(sweep, fakeGh(), cards).call();
  expect(refusal).toMatchObject({
    raised: false,
    id: "newest",
    state: "unknown",
    threadId: "previous-thread",
    count: 2,
    reason: "This fork already has a live card.",
  });
  expect(Object.keys(refusal as object)).toEqual([
    "raised",
    "id",
    "state",
    "threadId",
    "count",
    "reason",
  ]);
});

it("raises once on SDK redelivery, even if the original card has since been decided", async () => {
  const offered = offer(fixture().sweep);
  const first = (await offered.call()) as { id: string };
  await store.decide({ threadId: offered.threadId, cardId: first.id, decision: "decline" });
  expect(store.get(first.id)?.state).toBe("declined");
  await expect(offered.call()).resolves.toEqual(first);
  expect(db.prepare("SELECT count(*) AS count FROM act_cards").get()?.count).toBe(1);
});

it("reads the fork ref once through HostExec with scrubbed credentials and refuses an unread ref", async () => {
  const { sweep } = fixture();
  const script = join(directory, "fake-gh.cjs");
  await writeFile(
    script,
    `
    const [path, reply] = process.argv.slice(2);
    if (Object.keys(process.env).some(key => /^(GH_TOKEN|GITHUB_TOKEN|GH_HOST)$/i.test(key)) ||
        path !== ${JSON.stringify(`repos/${repo}`)}) process.exit(14);
    if (reply === "fail") process.exit(1);
    process.stdout.write(reply);
  `,
  );
  const host = new HostExec({
    appData: directory,
    capturedPath: process.env.PATH ?? "",
    installer: { binDir: async () => undefined },
    env: {
      ...process.env,
      GH_TOKEN: "fixture-only-token",
      GITHUB_TOKEN: "fixture-second-token",
      GH_HOST: "fixture-host",
    },
  });
  const source = fakeGh();
  for (const reply of [
    "fail",
    "",
    "{",
    '{"default_branch":null}',
    '{"default_branch":" "}',
    '{"default_branch":"main"}',
  ]) {
    const readRef = vi.fn();
    const exec: Pick<Exec, "runJSON"> = {
      runJSON: <T>(cmd: string, args: string[], options?: Parameters<Exec["runJSON"]>[2]) => {
        if (args[1] !== `repos/${repo}`) return source.runJSON<T>(cmd, args, options);
        readRef(args[1]);
        expect(cmd).toBe("gh");
        expect(args[0]).toBe("api");
        return host.runJSON<T>(process.execPath, [script, args[1], reply], options);
      },
    };
    const result = await offer(sweep, exec).call();
    expect(readRef).toHaveBeenCalledExactlyOnceWith(`repos/${repo}`);
    expect(result).toMatchObject(
      reply.endsWith('"main"}')
        ? { raised: true }
        : { raised: false, reason: "default branch not read" },
    );
  }
});
