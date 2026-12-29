// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type RolloutPageCommand, RolloutPageSchema } from "@spi-code/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeGithub, MINUTE, rolloutApp } from "../../test/rollout-fixture.js";
import { UNDO_MS } from "./sender.js";

// Fake timers do not wait for the disk.
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  mkdir: async () => undefined,
}));

// By a variable path: core's test helpers belong to no project this one can name.
const helpers = "../../../core/test/";
const { landFix, LIVE_NOW } = await import(`${helpers}live-template.ts`);
const { repoOf, T, World } = await import(`${helpers}rollout-page-world.ts`);

/** The app with core's own rules, over core's fleet of eight forks. */
let world: InstanceType<typeof World>;
let github: FakeGithub;
let app: ReturnType<typeof rolloutApp>;
beforeEach(() => {
  vi.useFakeTimers({ now: LIVE_NOW });
  world = new World();
  github = new FakeGithub();
  Object.assign(github, {
    rules: undefined,
    latest: () => ({
      actionEvidence: { facts: world.facts, context: world.context, reads: world.reads },
    }),
    read(repos?: readonly string[]) {
      github.beforeRead?.();
      world.now = new Date();
      world.readAgo(0);
      for (const [repo, row] of Object.entries<{ readAt: string }>(world.facts.rolloutPage.forks))
        if (!repos || repos.includes(repo)) row.readAt = world.now.toISOString();
    },
  });
  github.answer = () => ({ stdout: "", stderr: "", exit: 0 });
  app = rolloutApp(github);
});
afterEach(() => {
  app.close();
  vi.useRealTimers();
});

function opened() {
  const sender = app.start();
  app.sweep(sender);
  return sender;
}
const undoOver = () => vi.advanceTimersByTimeAsync(UNDO_MS + 50);
/** The press a bar offers, as the window sends it. */
function pressOn(sender: ReturnType<typeof opened>, service: string): RolloutPageCommand {
  const { target, bars } = RolloutPageSchema.parse(sender.page);
  const press = bars.find((bar) => bar.service === service)?.press;
  if (!press || press.verb === "open" || press.verb === "approve")
    throw new Error(`${service} offers ${press?.verb ?? "nothing"}.`);
  return {
    type: press.verb,
    target: target.sha,
    repo: repoOf(service),
    ...(press.on ? { on: press.on } : {}),
  } as RolloutPageCommand;
}

it("merges the head its bar was drawn from, holds the line, and offers it again after 10 minutes", async () => {
  world.done("partition").approved("file");
  const { headSha, number } = world.row("file").pulls[0] ?? {};
  const sender = opened();
  const press = pressOn(sender, "file");
  expect(press).toMatchObject({ type: "merge", on: { head: headSha } });
  sender.command(press);
  await undoOver();
  expect(github.sent).toEqual([
    [
      "pr",
      "merge",
      String(number),
      "-R",
      repoOf("file"),
      "--merge",
      "--match-head-commit",
      headSha,
    ],
  ]);
  const state = () => sender.page?.bars.find(({ service }) => service === "file")?.state;
  expect(state()).toBe("merging");
  expect(sender.command(press)).toMatchObject({ ok: false });
  await vi.advanceTimersByTimeAsync(11 * MINUTE);
  app.sweep(sender);
  expect(state()).toBe("stuck");
  expect(github.sent).toHaveLength(1);
  expect(sender.command(pressOn(sender, "file"))).toEqual({ ok: true });
});

it("re-runs only the run named: another one that failed during Undo is left alone", async () => {
  world.done("partition");
  world.pull("file", { checks: "failed" });
  const sender = opened();
  const press = pressOn(sender, "file");
  const id = world.row("file").validation[0]?.id;
  expect(press).toMatchObject({ type: "rerun", on: { run: { id, attempt: 1 } } });
  sender.command(press);
  github.beforeRead = () => {
    github.beforeRead = undefined;
    const row = world.row("file");
    const [old] = row.validation;
    if (old) row.validation.unshift({ ...old, id: old.id + 1000, createdAt: world.ago(0) });
    for (const check of world.fact("file").prs[0]?.checks ?? []) check.runId = (id ?? 0) + 1000;
  };
  await undoOver();
  expect(github.sent).toEqual([]);
  expect(sender.command(pressOn(sender, "file"))).toEqual({ ok: true });
  await undoOver();
  expect(github.sent).toEqual([
    ["run", "rerun", String((id ?? 0) + 1000), "--failed", "-R", repoOf("file")],
  ]);
});

it("approves what is exactly the template and skips one whose files stopped matching", async () => {
  world.done("partition").toApprove("file", "legal");
  const sender = opened();
  const pulls = (["file", "legal"] as const).map((service) => {
    const { number = 0, headSha: head = "" } = world.row(service).pulls[0] ?? {};
    return { repo: repoOf(service), number, head };
  });
  expect([...(sender.page?.approve?.services ?? [])].sort()).toEqual(["file", "legal"]);
  github.answer = (argv) => ({
    stdout: JSON.stringify({ state: "APPROVED", commit_id: argv.at(-1)?.slice(10) }),
    stderr: "",
    exit: 0,
  });
  sender.command({ type: "approve", target: T, pulls });
  const legal = world.row("legal").pulls[0];
  if (legal?.exact) legal.exact.differs = ["build/extra.txt"];
  await undoOver();
  expect(github.sent.map((argv) => argv[3])).toEqual([
    `repos/${repoOf("file")}/pulls/${pulls[0]?.number}/reviews`,
  ]);
  expect(app.notices.map(({ body }) => body).join()).toContain("legal: legal is different now.");
});

it("Auto sends the first fork alone, then nothing until GitHub shows it", async () => {
  const sender = opened();
  sender.command({ type: "auto", target: T, on: true });
  for (let minute = 0; minute < 5; minute++) {
    await vi.advanceTimersByTimeAsync(MINUTE);
    app.sweep(sender);
  }
  expect(github.sent.map((argv) => argv.join(" "))).toEqual([
    `workflow run sync-template.yml -R ${repoOf("partition")} --ref main`,
  ]);
  expect(app.awake).toEqual([true]);
});

const merged = () => github.sent.length;

it("sends nothing on a press drawn before the fork had a failed sync or a conflict", async () => {
  for (const change of [
    () => world.sync("partition", 5, { conclusion: "failure" }),
    () => world.pull("partition", { mergeState: "DIRTY" }),
  ]) {
    const sender = opened();
    const press = pressOn(sender, "partition");
    expect(press).toEqual({ type: "send", target: T, repo: repoOf("partition") });
    sender.command(press);
    change();
    await undoOver();
    expect(github.sent).toEqual([]);
    world.row("partition").sync.length = 0;
  }
});

it.each([
  ["merge", () => world.approved("file")],
  ["rerun", () => world.pull("file", { checks: "failed" })],
  ["send", () => world.sync("file", 5, { conclusion: "failure" })],
] as const)("refuses a %s that does not say what it was drawn from", (type, put) => {
  world.done("partition");
  put();
  const sender = opened();
  expect(pressOn(sender, "file")).toMatchObject({ type, on: {} });
  const press = { type, target: T, repo: repoOf("file") };
  expect(sender.command(press)).toEqual({
    ok: false,
    reason: "file changed since the button was drawn",
  });
});

it("keeps an older commit's send, and its fork's place, until it has had its time", async () => {
  const TWO = "d".repeat(40);
  world.done("partition").approved("file");
  const sender = opened();
  sender.command(pressOn(sender, "file"));
  await undoOver();
  expect(merged()).toBe(1);

  landFix(world.facts, world.ago(0), TWO);
  Object.assign(world.facts.rolloutPage, { target: TWO, templateMain: TWO });
  app.sweep(sender);
  expect(sender.page?.target.sha).toBe(TWO);
  const file = () => sender.page?.bars.find(({ service }) => service === "file");
  expect(sender.watched()).toContain(repoOf("file"));
  expect(file()).toMatchObject({ state: "merging" });
  expect(file()?.press).toBeUndefined();

  // The app is started again, so only the line on disk can say so.
  app.kill(sender);
  const again = opened();
  expect(again.page?.bars.find(({ service }) => service === "file")?.state).toBe("merging");
  await vi.advanceTimersByTimeAsync(11 * MINUTE);
  app.sweep(again);
  expect(again.watched()).not.toContain(repoOf("file"));
  expect(merged()).toBe(1);
});

it("does not merge while another fork's last good read is over a minute old", async () => {
  world.done("partition").approved("file");
  const sender = opened();
  const press = pressOn(sender, "file");
  await vi.advanceTimersByTimeAsync(80_000);
  const old = world.row("legal").readAt;
  const read = github.read;
  Object.assign(github, {
    read(repos?: readonly string[]) {
      read.call(github, [...(repos ?? [])]);
      for (const [repo, row] of Object.entries<{ readAt: string }>(world.facts.rolloutPage.forks))
        row.readAt = repo === repoOf("legal") ? old : world.now.toISOString();
    },
  });
  sender.command(press);
  await undoOver();
  expect(merged()).toBe(0);
  Object.assign(github, { read });
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(merged()).toBe(1);
});

it("does not approve a pull request that became blocked while it got ready", async () => {
  world.done("partition").toApprove("file");
  const sender = opened();
  const { number = 0, headSha: head = "" } = world.row("file").pulls[0] ?? {};
  github.onSignIn = () => {
    const pull = world.row("file").pulls[0];
    if (pull) pull.openThreads = 1;
    app.sweep(sender);
  };
  sender.command({ type: "approve", target: T, pulls: [{ repo: repoOf("file"), number, head }] });
  await undoOver();
  expect(github.sent).toEqual([]);
  expect(app.notices.map(({ body }) => body).join()).toContain("file: file is blocked now.");
});

it("does not re-run a run whose next attempt began while it got ready", async () => {
  world.done("partition");
  world.pull("file", { checks: "failed" });
  const sender = opened();
  github.onSignIn = () => {
    const [run] = world.row("file").validation;
    if (run) run.attempt = 2;
    app.sweep(sender);
  };
  sender.command(pressOn(sender, "file"));
  await undoOver();
  expect(github.sent).toEqual([]);
});

it("Auto merges a fork whose refused send its bar has moved on from", async () => {
  world.done("partition");
  const refused = "could not create workflow dispatch event: HTTP 422: No (https://x)\n";
  github.answer = () => ({ stdout: "", stderr: refused, exit: 1 });
  const sender = opened();
  sender.command(pressOn(sender, "file"));
  await undoOver();
  expect(sender.page?.bars.find(({ service }) => service === "file")?.state).toBe("stuck");

  world.approved("file");
  github.answer = () => ({ stdout: "", stderr: "", exit: 0 });
  app.sweep(sender);
  sender.command({ type: "auto", target: T, on: true });
  await undoOver();
  expect(github.sent.some((argv) => argv[1] === "merge" && argv[4] === repoOf("file"))).toBe(true);
});

it("Auto never repeats a refused merge whose pull request was blocked and then cleared", async () => {
  world.done("partition").approved("file");
  const sender = opened();
  github.answer = () => ({
    stdout: "",
    stderr: "GraphQL: HTTP 422: No (mergePullRequest)\n",
    exit: 1,
  });
  sender.command(pressOn(sender, "file"));
  await undoOver();
  const merges = () => github.sent.filter((argv) => argv[4] === repoOf("file"));
  expect(merges()).toHaveLength(1);
  github.answer = () => ({ stdout: "", stderr: "", exit: 0 });

  const [pull] = world.row("file").pulls;
  const state = () => sender.page?.bars.find(({ service }) => service === "file")?.state;
  if (pull) pull.openThreads = 1;
  app.sweep(sender);
  expect(state()).toBe("blocked");
  sender.command({ type: "auto", target: T, on: true });
  await vi.advanceTimersByTimeAsync(11 * MINUTE);
  if (pull) pull.openThreads = 0;
  for (let minute = 0; minute < 5; minute++) {
    app.sweep(sender);
    await vi.advanceTimersByTimeAsync(MINUTE);
  }
  expect(state()).toBe("stuck");
  expect(merges()).toHaveLength(1);

  sender.command(pressOn(sender, "file"));
  await undoOver();
  expect(merges()).toHaveLength(2);
});

it("tells of a press the slow turn held, and never of one a read held", () => {
  world.done("partition");
  const run = world.sync("storage", 5, { status: "in_progress", conclusion: undefined });
  const sender = opened();
  const label = () => sender.page?.bars.find(({ service }) => service === "indexer")?.press?.label;
  const { rolloutPage } = world.facts;
  const read = (templateMain: string) => {
    rolloutPage.templateMain = templateMain;
    app.sweep(sender);
  };
  read("d".repeat(40));
  expect(label()).toBe("Send indexer when GitHub is read");
  read(T);
  expect(label()).toBe("Send indexer after storage");
  expect(app.notices).toEqual([]);
  Object.assign(run, { status: "completed", conclusion: "failure" });
  app.sweep(sender);
  expect(label()).toBe("Send indexer");
  expect(app.notices.map(({ body }) => body)).toEqual([
    expect.stringMatching(/storage: Failed\..*Send indexer can go now\.$/u),
  ]);
});

it("shows why GitHub refused a merge, in the app's own words", async () => {
  world.done("partition").approved("file");
  const sender = opened();
  github.answer = () => ({
    stdout: "",
    stderr: "GraphQL: HTTP 403: made-up private words (mergePullRequest)\n",
    exit: 1,
  });
  sender.command(pressOn(sender, "file"));
  await undoOver();
  const file = sender.page?.bars.find(({ service }) => service === "file");
  expect(file).toMatchObject({ state: "stuck", press: { label: "Merge again" } });
  expect(file?.facts).toContainEqual({
    label: "Refused",
    text: "Your account may not do this",
    tone: "bad",
  });
  expect(JSON.stringify(sender.page)).not.toContain("private words");
});

it("Auto merges the head it chose, bound like a press", async () => {
  world.done("partition").approved("file");
  const sender = opened();
  sender.command({ type: "auto", target: T, on: true });
  await undoOver();
  expect(github.sent[0]?.at(-1)).toBe(world.row("file").pulls[0]?.headSha);
});

it.each([
  ["cannot all start in time, which core gives no finish for", 60, 1],
  ["all fit, with a finish", 5, 0],
])("warns before the nightly sync when the merges %s", async (_, minutes, warnings) => {
  world
    .done("partition", "entitlements", "schema")
    .approved("legal", "file", "storage", "indexer", "search");
  const slot = new Date(+LIVE_NOW + 100 * MINUTE);
  for (const { repo } of world.context.fleet.forks) {
    const fact = world.facts.github.data?.repos[repo];
    if (fact) fact.syncCrons = [`${slot.getUTCMinutes()} ${slot.getUTCHours()} * * *`];
    const usual = world.facts.rolloutPage?.usual?.[repo];
    if (usual) usual.main = minutes * MINUTE;
  }
  const sender = opened();
  sender.command({ type: "auto", target: T, on: true });
  github.answer = () => ({ stdout: "", stderr: "", exit: null });
  await undoOver();
  expect(sender.page?.auto.on).toBe(true);
  expect(sender.page?.time.finish === undefined).toBe(warnings === 1);
  const said = app.notices.filter(({ body }) => /may not merge before the nightly/u.test(body));
  expect(said).toHaveLength(warnings);
});
