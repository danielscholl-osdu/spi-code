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
const { LIVE_NOW } = await import(`${helpers}live-template.ts`);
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
