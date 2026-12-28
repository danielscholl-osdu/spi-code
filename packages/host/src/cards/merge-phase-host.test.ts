// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { join } from "node:path";
import { type Message, PROTOCOL_VERSION, type RolloutNotice } from "@spi-code/contracts";
import { parseGithub, TEMPLATE_REPO, templateProofKey } from "@spi-code/core";
import { ThreadEngine } from "@spi-code/threads";
import { expect, it, vi } from "vitest";
import {
  commands,
  fixtureExec,
  fixtureFork,
  forks,
  graphPull,
  headSha,
  mergeArgv,
  mergeReadySweep,
  mergeSha,
  need,
  number,
  open,
  other,
  repo,
  review,
  reviewsUrl,
  sendKey,
  sends,
  services,
  setMerged,
  snapshot,
  stop,
  useMergeFixture,
  validSweep,
  world,
} from "../../test/merge-pr-fixture.js";
import { attachHostPort } from "../process/port.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { openStore } from "../store/open.js";
import { phaseActions } from "../threads/rollout-phase-view.js";
import { ThreadRoutes } from "../threads/routes.js";
import { rolloutHostFacts } from "../tools/rollout-phases.js";
import { phaseEvidence } from "./phase-evidence.js";

useMergeFixture();

function startMerge(host: ReturnType<typeof open>["host"]) {
  const rollout = need(phaseEvidence(world.saved)?.model?.target.sha);
  const threadId = host.engine.create({ scope: "template", rollout });
  const card = host.raisePhase(threadId, "merge");
  host.decidePhase({
    threadId,
    phaseId: card.id,
    confirmation: `merge ${card.targets.length}`,
    revision: need(host.readPhase({ threadId }).words).revision,
  });
  return card;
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
  const notices: RolloutNotice[] = [];
  const wall = vi.spyOn(Date, "now").mockImplementation(() => t);
  try {
    let { host } = open(exec, true, true, (notice) => notices.push(notice));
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
      await world.dispose?.();
      t = covered;
      ({ host } = open(exec, true, true, (notice) => notices.push(notice)));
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
    world.saved = sweep;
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
    const told = notices.filter(({ body }) => body.startsWith("SPI Code last saw"));
    expect(told.map(({ title }) => title)).toEqual(
      reason ? [`Needs you · Rollout ${commit.sha.slice(0, 7)}`] : [],
    );
    for (const { body } of told)
      expect(body).toMatch(/The rollout is paused until you press Resume\.$/);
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

it("sends each notice once from the host, and tells GitHub unread for 10 minutes on its heartbeat", async () => {
  const exec = fixtureExec();
  world.saved = await mergeReadySweep(exec);
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const notices: RolloutNotice[] = [];
    let { host } = open(exec, true, true, (notice) => notices.push(notice));
    const { id: phaseId, threadId } = startMerge(host);
    host.phases.note(phaseId, "batch:1", "Merged first #21, alone.");
    expect(notices).toEqual([]);
    const stopped = () => host.phases.note(phaseId, "stop:legal", "legal failed.", "stop");
    stopped();
    stopped();
    await world.dispose?.();
    ({ host } = open(exec, true, true, (notice) => notices.push(notice)));
    stopped();
    expect(notices).toEqual([
      {
        type: "rollout-notice",
        id: `${phaseId}:stop:legal`,
        threadId,
        title: expect.stringMatching(/^Needs you · Rollout \w{7}$/),
        body: "legal failed.",
      },
    ]);
    vi.advanceTimersByTime(9 * 60_000);
    expect(notices).toHaveLength(1);
    vi.advanceTimersByTime(20 * 60_000);
    expect(notices.slice(1).map(({ body }) => body)).toEqual([
      "GitHub has not been read for 10 minutes. Nothing is sent until it is read.",
    ]);
    expect(host.engine.list().find(({ id }) => id === threadId)?.unread).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("recomputes the named merge heads from captured single-fork proofs at approval", async () => {
  world.saved = await validSweep();
  const { host } = open(fixtureExec(), true);
  const sha = need(phaseEvidence(world.saved)?.model?.target.sha);
  const id = host.engine.create({ scope: "template", rollout: sha });
  const card = host.raisePhase(id, "merge");
  expect(card.targets).toContainEqual({ repo, service: "legal", number, headSha });
  const source = need(world.saved.actionEvidence);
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
  world.saved = await validSweep();
  const { host } = open(fixtureExec(), true);
  const sha = need(phaseEvidence(world.saved)?.model?.target.sha);
  const id = host.engine.create({ scope: "template", rollout: sha });
  const repos = need(need(world.saved.actionEvidence).facts.github.data?.repos);
  for (const fact of Object.values(repos)) fact.syncCrons = ["0 2 * * 3"];
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-11-20T12:00:00Z") });
  try {
    expect(host.rollouts(id).phase?.plan?.sync).toBe("2026-11-25T02:00:00.000Z");
  } finally {
    vi.useRealTimers();
  }
});

it("reads a start card's words from the live plan and refuses a start once the rollout ended", async () => {
  world.saved = await validSweep();
  const { host } = open(fixtureExec(), true);
  const sha = need(phaseEvidence(world.saved)?.model?.target.sha);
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
  const repos = need(need(world.saved.actionEvidence).facts.github.data?.repos);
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
  world.saved = undefined;
  expect(read()).toMatchObject({ order: "not-read", now: "not-read", sync: "not-read" });
  host.operatePhase("end", { threadId: id, phaseId: card.id, confirmation: "" });
  expect(read()).toBeUndefined();
  expect(() => host.raisePhase(id, "merge")).toThrow(
    "This rollout was ended. Nothing more is sent from this thread. Plan rollout › on the Template tab opens a new thread that plans only what is left.",
  );
});

it("refuses an approval while the words it agrees to are not read and keys them by order and sync", async () => {
  world.saved = await validSweep();
  const { host } = open(fixtureExec(), true);
  const sha = need(phaseEvidence(world.saved)?.model?.target.sha);
  const id = host.engine.create({ scope: "template", rollout: sha });
  const card = host.raisePhase(id, "merge");
  const words = () => need(host.readPhase({ threadId: id }).words);
  const repos = need(need(world.saved.actionEvidence).facts.github.data?.repos);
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
  world.saved = await mergeReadySweep(exec);
  const db = openStore(join(world.directory, "route.sqlite"));
  const engine = new ThreadEngine<never>(db, {
    runtime: { run: async () => {} },
    workspace: { resolve: () => ({ cwd: "." }) },
    context: { prepare: () => ({ instructions: "", attachments: [] }) },
    tools: { offer: () => [] },
  });
  const threadId = engine.create({
    scope: "template",
    rollout: need(phaseEvidence(world.saved)?.model?.target.sha),
  });
  await engine.shutdown();
  const routes = new ThreadRoutes({
    db,
    storePath: join(world.directory, "route.sqlite"),
    scopes: new ScopeRegistry(services),
    savedSweep: () => world.saved,
    env: { SPI_CODE_ROLLOUT_PHASES: "1" },
    git: stop,
    runtime: stop,
    workspaces: stop,
    exec,
    forgeCwd: world.forge,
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
  world.dispose = async () => {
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
    world.saved = await mergeReadySweep(exec);
    const source = need(world.saved.actionEvidence);
    const main = need(source.facts.github.data?.repos[TEMPLATE_REPO]?.head?.sha);
    world.replies[`repos/${TEMPLATE_REPO}/commits/main`] = { json: { sha: main } };
    world.spawnReads = change === "merged" || change === "queued";
    const { host } = open(exec, true);
    const card = startMerge(host);
    if (change === "new approval" || change === "approval in the Start second") {
      const { at } = need(need(host.phases.read(card.id)).authorization);
      world.replies[reviewsUrl] = {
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
      world.replies[reviewsUrl] = { json: [{ ...review(headSha), submitted_at: null }] };
    if (change === "base requires a queue") graphPull({ isMergeQueueEnabled: true });
    if (change === "unread") world.replies.fork = { exit: 1 };
    world.beforeCommand = (args) => {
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
        world.replies.lookup = { json: { data: { repository: row } } };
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

it("sends the merge an admitted read allows when the host's notifier throws", async () => {
  const exec = fixtureExec();
  world.saved = await mergeReadySweep(exec);
  const source = need(world.saved.actionEvidence);
  const at = source.context.clock.now();
  const next = new Date(+at + 90 * 60_000);
  const slot = new Date(+next - 24 * 60 * 60_000);
  slot.setUTCSeconds(0, 0);
  const repos = need(source.facts.github.data?.repos);
  for (const fact of Object.values(repos))
    fact.syncCrons = [`${next.getUTCMinutes()} ${next.getUTCHours()} * * *`];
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
  world.replies[`repos/${TEMPLATE_REPO}/commits/main`] = { json: { sha: main } };
  world.beforeCommand = (args) => {
    if (args.join(" ") === sendKey) setMerged(snapshot.sweptAt);
  };
  const notify = vi.fn((_notice: RolloutNotice) => {
    throw new Error("No banner.");
  });
  const { host } = open(exec, true, true, notify);
  const { threadId } = startMerge(host);
  await host.reconcileAll(undefined, undefined, true);
  expect(notify.mock.calls.map(([{ body }]) => body)).toEqual([
    expect.stringContaining("The scheduled sync runs at"),
  ]);
  expect(sends()).toEqual([mergeArgv]);
  expect(host.engine.list().find(({ id }) => id === threadId)?.unread).toBe(true);
});

it("does not send an active approved Merge reopened with SPI_CODE_ROLLOUT=0", async () => {
  const exec = fixtureExec();
  world.saved = await mergeReadySweep(exec);
  const source = need(world.saved.actionEvidence);
  world.replies[`repos/${TEMPLATE_REPO}/commits/main`] = {
    json: { sha: need(source.facts.github.data?.repos[TEMPLATE_REPO]?.head?.sha) },
  };
  const { host } = open(exec, true);
  const card = startMerge(host);
  await world.dispose?.();
  const reopened = open(exec, true, false).host;
  expect(reopened.phases.read(card.id)?.state).toBe("active");
  await reopened.reconcileAll(() => false);
  expect(sends()).toEqual([]);
  expect(reopened.phases.queued(card.id)).toEqual(card.targets);
});

it("sends on the approved binding even when a full sweep supersedes the scoped read", async () => {
  const exec = fixtureExec();
  world.saved = await mergeReadySweep(exec);
  const previous = world.saved;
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
  world.replies[`repos/${TEMPLATE_REPO}/commits/main`] = { json: { sha: main } };
  const { host } = open(exec, true);
  startMerge(host);
  let fullSweep: Promise<void> | undefined;
  let duringBinding = false;
  let liveReads = 0;
  world.beforeCommand = (args) => {
    if (args.includes(`repos/${TEMPLATE_REPO}/commits/main`)) liveReads++;
    if (!fullSweep && liveReads === 1) {
      const now = new Date(+at + 1000);
      const reads = {
        ...source.reads,
        github: need(source.reads.github).map((row) =>
          row.object === TEMPLATE_REPO ? { ...row, observedAt: now.toISOString() } : row,
        ),
      };
      world.saved = {
        ...previous,
        reads,
        actionEvidence: {
          ...source,
          facts: structuredClone(source.facts),
          reads,
          context: { ...source.context, clock: { now: () => now } },
        },
      };
      expect(phaseEvidence(world.saved)?.schedule.currentReadAt).toBeUndefined();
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
