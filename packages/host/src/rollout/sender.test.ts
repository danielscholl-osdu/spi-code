// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutPageCommand } from "@spi-code/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  type Death,
  FakeGithub,
  headOf,
  MINUTE,
  repoOf,
  rolloutApp,
  T,
  type Verb,
} from "../../test/rollout-fixture.js";
import { openStore } from "../store/open.js";
import { type RolloutSender, rolloutSends, UNDO_MS } from "./sender.js";
import { RolloutStore } from "./store.js";

// Fake timers do not wait for the disk.
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  mkdir: async () => undefined,
}));

let github: FakeGithub;
let app: ReturnType<typeof rolloutApp>;
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-28T12:00:00Z") });
  github = new FakeGithub();
  app = rolloutApp(github);
});
afterEach(() => {
  app.close();
  vi.useRealTimers();
});

const legal = repoOf("legal");
const run = { id: 800, attempt: 1 };
const ready: Record<Verb, () => RolloutPageCommand> = {
  send: () => {
    github.add("legal");
    return { type: "send", target: T, repo: legal };
  },
  merge: () => {
    const head = headOf("legal");
    github.add("legal", { head, approved: head });
    return { type: "merge", target: T, repo: legal, on: { head } };
  },
  rerun: () => {
    github.add("legal", { merged: true, run: { ...run, state: "failed" } });
    return { type: "rerun", target: T, repo: legal, on: { run } };
  },
  approve: () => {
    const { number } = github.add("legal", { head: headOf("legal") });
    return { type: "approve", target: T, pulls: [{ repo: legal, number, head: headOf("legal") }] };
  },
};
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Undo runs out, and what follows it settles. */
const undoOver = () => pass(UNDO_MS + 50);
function opened(sends = true): RolloutSender {
  const sender = app.start(sends);
  app.sweep(sender);
  return sender;
}
const stateOf = (sender: RolloutSender, service = "legal") =>
  sender.page?.bars.find((bar) => bar.service === service)?.state;
const lines = () => {
  const db = openStore(app.path);
  try {
    return new RolloutStore(db).sends();
  } finally {
    db.close();
  }
};

const VERBS: Verb[] = ["send", "approve", "merge", "rerun"];
const DEATHS: Death[] = [
  "before the line",
  "before the send",
  "before the answer",
  "after the answer",
];
const SHOWN = ["shows it", "never shows it", "shows it late"] as const;

it.each(
  VERBS.flatMap((verb) =>
    DEATHS.flatMap((death) => SHOWN.map((shown) => [verb, death, shown] as const)),
  ),
)("%s, dying %s, GitHub %s: no second send without a person", async (verb, death, shown) => {
  const press = ready[verb]();
  const first = opened();
  github.death = death;
  expect(first.command(press)).toEqual({ ok: true });
  const pressed = structuredClone(github.forks.get(legal));
  await undoOver();
  expect(github.died).toBe(true);
  app.kill(first);

  const reached = github.sent.length;
  expect(reached).toBe(death === "before the line" ? 0 : 1);
  const kept = verb !== "approve" && death !== "before the line";
  expect(lines().map(({ repo, verb: sent }) => [repo, sent])).toEqual(kept ? [[legal, verb]] : []);

  const back = Date.now();
  if (shown === "never shows it") github.forks.set(legal, pressed as never);
  else {
    github.forks.set(legal, pressed as never);
    github.apply(verb, legal);
    const fork = github.forks.get(legal);
    if (shown === "shows it late" && fork) fork.shownAt = back + 3 * MINUTE;
  }
  // Auto left on is the worst case: it sends whatever is allowed without a person.
  const db = openStore(app.path);
  new RolloutStore(db).setAuto({ target: T, since: new Date(back).toISOString() });
  db.close();

  const second = app.start();
  app.sweep(second);
  if (kept && shown !== "shows it") expect(lines()).toHaveLength(1);
  for (let minute = 0; minute < 25; minute++) {
    await pass(MINUTE);
    github.read();
    second.afterRead();
    const held = lines();
    if (kept)
      expect(held).toHaveLength(
        shown === "never shows it" || (shown === "shows it late" && minute < 2) ? 1 : 0,
      );
  }
  // Auto may still make a first send of its own: one never tried, or the merge a review allows.
  const kinds = github.sent.slice(reached).map(([command, sub]) => `${command} ${sub}`);
  const approved = verb === "approve" && shown !== "never shows it";
  const untried = death === "before the line" && shown !== "shows it";
  expect(kinds).toEqual([
    ...(approved || (untried && verb === "merge") ? ["pr merge"] : []),
    ...(untried && verb === "send" ? ["workflow run"] : []),
  ]);

  if (kept && shown === "never shows it") {
    expect(stateOf(second)).toBe("stuck");
    expect(second.command(press)).toEqual({ ok: true });
    await undoOver();
    expect(github.sent).toHaveLength(2);
  }
  expect(app.errors).toEqual([]);
});

it.each(["send", "merge", "rerun"] as const)(
  "%s: another connection reads the line before gh is started",
  async (verb) => {
    const press = ready[verb]();
    const sender = opened();
    const seen: unknown[] = [];
    github.onSend = () => seen.push(lines());
    sender.command(press);
    await undoOver();
    expect(seen).toEqual([
      [
        {
          repo: legal,
          target: T,
          verb,
          at: expect.any(String),
          ...(verb === "merge" ? { head: headOf("legal") } : {}),
          ...(verb === "rerun" ? { run } : {}),
        },
      ],
    ]);
    expect(lines()).toEqual([]);
  },
);

it("sends the commands GitHub binds to the exact head and run", async () => {
  const sent: Record<string, string[] | undefined> = {};
  for (const verb of VERBS) {
    github = new FakeGithub();
    app.close();
    app = rolloutApp(github);
    const press = ready[verb]();
    opened().command(press);
    await undoOver();
    sent[verb] = github.sent[0];
  }
  const head = headOf("legal");
  expect(sent).toEqual({
    send: ["workflow", "run", "sync-template.yml", "-R", legal, "--ref", "main"],
    approve: [
      ...["api", "--method", "POST", `repos/${legal}/pulls/10/reviews`],
      ...["-f", "event=APPROVE", "-f", `commit_id=${head}`],
    ],
    merge: ["pr", "merge", "10", "-R", legal, "--merge", "--match-head-commit", head],
    rerun: ["run", "rerun", "800", "--failed", "-R", legal],
  });
});

it("sends nothing before a full read begun after the app opened", async () => {
  const press = ready.send();
  const sender = app.start();
  github.read();
  sender.afterRead();
  expect(sender.page?.sends).toBe(false);
  expect(sender.command(press)).toMatchObject({ ok: false });
  app.sweep(sender);
  expect(sender.page?.sends).toBe(true);
  expect(sender.command(press)).toEqual({ ok: true });
});

it("waits out Undo, takes one press at a time, and sends nothing once undone", async () => {
  const press = ready.send();
  const sender = opened();
  sender.command(press);
  expect(sender.page?.undo).toEqual({ label: "send legal", until: "2026-12-28T12:00:08.000Z" });
  expect(sender.command(press)).toMatchObject({ ok: false });
  await pass(UNDO_MS - 1);
  expect(github.reads).toHaveLength(1);
  expect(sender.command({ type: "undo" })).toEqual({ ok: true });
  await pass(5 * MINUTE);
  expect(github.sent).toEqual([]);
  expect(sender.page?.undo).toBeUndefined();
  expect(sender.command({ type: "undo" })).toMatchObject({ ok: false });
});

it("shows a press as sent from the end of Undo, and refuses it a second time", async () => {
  const press = ready.merge();
  const sender = opened();
  sender.command(press);
  let during: unknown;
  github.beforeRead = () => {
    during ??= [stateOf(sender), sender.command(press), lines()];
  };
  await undoOver();
  expect(during).toEqual(["merging", { ok: false, reason: "it is merging" }, []]);
  expect(github.sent).toHaveLength(1);
});

it.each([
  ["the fork is not read", () => github.unreadable.add(legal)],
  ["osdu-spi main moved", () => (github.target = "b".repeat(40))],
  [
    "its head changed",
    () => Object.assign(github.forks.get(legal) ?? {}, { head: T, approved: T }),
  ],
  ["it was merged by hand", () => github.apply("merge", legal)],
])("sends nothing when, by the end of Undo, %s", async (_, change) => {
  const press = ready.merge();
  const sender = opened();
  sender.command(press);
  change();
  await undoOver();
  expect(github.sent).toEqual([]);
  expect(lines()).toEqual([]);
});

it.each([
  ["re-ran it", { id: 800, attempt: 2, state: "running" as const }],
  ["re-ran it and it failed again", { id: 800, attempt: 2, state: "failed" as const }],
  ["re-ran it and a different run failed", { id: 850, attempt: 1, state: "failed" as const }],
])("never re-runs another run: during Undo someone %s", async (_, now) => {
  const press = ready.rerun();
  const sender = opened();
  sender.command(press);
  Object.assign(github.forks.get(legal) ?? {}, { run: now });
  await undoOver();
  expect(github.sent).toEqual([]);
});

it("reads the fork again just before a send, and every fork once the places are a minute old", async () => {
  const press = ready.send();
  github.add("file");
  const sender = opened();
  sender.command(press);
  await undoOver();
  expect(github.reads.slice(1)).toEqual([[legal], [legal]]);
  await pass(2 * MINUTE);
  github.reads.length = 0;
  sender.command({ type: "send", target: T, repo: repoOf("file") });
  await undoOver();
  expect(github.reads[0]).toEqual([legal, repoOf("file")]);
});

it("keeps why GitHub refused a send, and Auto leaves it to a person", async () => {
  ready.merge();
  const sender = opened();
  github.answer = () => ({
    stdout: "",
    stderr: "GraphQL: Head sha was modified. Review and try the merge again. (mergePullRequest)",
    exit: 1,
  });
  sender.command({ type: "auto", target: T, on: true });
  await pass(30 * MINUTE);
  expect(github.sent).toHaveLength(1);
  expect(lines()).toMatchObject([{ verb: "merge", refused: "The pull request has new commits" }]);
  expect(stateOf(sender)).toBe("stuck");
});

const failed = (stderr: string) => ({ stdout: "", stderr, exit: 1 });
const REFUSALS: [Verb, ReturnType<typeof failed>, string][] = [
  [
    "send",
    failed(
      "could not create workflow dispatch event: HTTP 422: Workflow is disabled (https://x)\n",
    ),
    "The workflow is disabled",
  ],
  [
    "merge",
    failed("GraphQL: HTTP 403: Forbidden (mergePullRequest)\n"),
    "Your account may not do this",
  ],
  [
    "rerun",
    failed("run 800 cannot be rerun; its workflow file may be broken\n"),
    "The run can no longer be re-run",
  ],
  [
    "rerun",
    failed("failed to rerun: HTTP 429: slow down (https://x)\n"),
    "Too many requests, try later",
  ],
  ["merge", failed("GraphQL: HTTP 422: something new (mergePullRequest)\n"), "GitHub refused it"],
];
it.each(REFUSALS)(
  "%s: a refusal keeps on the line the reason the app knows",
  async (verb, answer, words) => {
    const press = ready[verb]();
    const sender = opened();
    github.answer = () => answer;
    sender.command(press);
    await undoOver();
    expect(lines()).toMatchObject([{ verb, refused: words }]);
    expect(stateOf(sender)).toBe("stuck");
  },
);

const UNSURE: [string, { stdout: string; stderr: string; exit: number | null }][] = [
  ["a server error", failed("gh: Bad gateway (HTTP 502)\n")],
  ["a lost connection", failed("error connecting to api.github.com\n")],
  ["no answer in time", { stdout: "", stderr: "", exit: null }],
];
it.each(VERBS.flatMap((verb) => UNSURE.map(([name, answer]) => [verb, name, answer] as const)))(
  "%s: %s is not taken for a refusal",
  async (verb, _, answer) => {
    const press = ready[verb]();
    const sender = opened();
    github.answer = () => answer;
    sender.command(press);
    await undoOver();
    expect(github.sent).toHaveLength(1);
    if (verb === "approve") {
      expect(lines()).toEqual([]);
      expect(app.notices[0]?.body).toBe("legal: GitHub did not confirm the review.");
      return;
    }
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).not.toHaveProperty("refused");
  },
);

it("says a press could not go when gh has no sign-in, while Auto tries again", async () => {
  const press = ready.send();
  const sender = opened();
  github.signedIn = false;
  sender.command({ type: "auto", target: T, on: true });
  await pass(5 * MINUTE);
  expect(lines()).toEqual([]);
  sender.command({ type: "auto", target: T, on: false });
  sender.command(press);
  await undoOver();
  expect(lines()).toMatchObject([{ refused: "gh gave no GitHub sign-in" }]);
  expect(github.sent).toEqual([]);
});

it("approves exactly the pull requests it was given, and says which it skipped", async () => {
  const pulls = ["legal", "schema", "file", "unit", "search"].map((service) => {
    const head = headOf(service);
    const { number } = github.add(service, { head });
    return { repo: repoOf(service), number, head };
  });
  github.add("late", { head: headOf("late") });
  const sender = opened();
  expect(sender.command({ type: "approve", target: T, pulls })).toEqual({ ok: true });
  expect(sender.page?.undo?.label).toBe("Approve 5");
  Object.assign(github.forks.get(repoOf("schema")) ?? {}, { head: T });
  Object.assign(github.forks.get(repoOf("file")) ?? {}, { checks: "different" });
  github.answer = (argv) =>
    argv.join().includes("unit")
      ? {
          stdout:
            '{"message":"Unprocessable Entity","errors":["Can not approve your own pull request"]}',
          stderr: "gh: Unprocessable Entity (HTTP 422)\n",
          exit: 1,
        }
      : undefined;
  const progress: unknown[] = [];
  github.onSend = () => progress.push(sender.page?.approving);
  await undoOver();
  const commits = github.sent.map((argv) => argv.at(-1));
  expect(commits).toEqual(["legal", "unit", "search"].map((name) => `commit_id=${headOf(name)}`));
  expect(progress).toEqual([0, 3, 4].map((done) => ({ done, total: 5 })));
  expect(app.notices.filter(({ id }) => id.startsWith("Not approved"))).toMatchObject([
    {
      always: true,
      title: "Not approved: 3 of 5",
      body: "schema: its head changed. file: it is different. unit: You opened this pull request.",
    },
  ]);
  expect(["legal", "search", "late"].map((name) => stateOf(sender, name))).toEqual([
    "approved",
    "approved",
    "to-approve",
  ]);
  expect(sender.page?.approving).toBeUndefined();
  expect(lines()).toEqual([]);
});

it("goes on approving when one fork cannot be read", async () => {
  const pulls = ["legal", "schema"].map((service) => {
    const head = headOf(service);
    const { number } = github.add(service, { head });
    return { repo: repoOf(service), number, head };
  });
  const sender = opened();
  sender.command({ type: "approve", target: T, pulls });
  github.unreadable.add(legal);
  await undoOver();
  expect(github.sent).toHaveLength(1);
  expect(app.notices[0]?.body).toBe("legal: not read.");
});

it("Auto merges what is approved and sends what is not, one after the other", async () => {
  ready.merge();
  github.add("file");
  const sender = opened();
  sender.command({ type: "auto", target: T, on: true });
  expect(sender.page?.undo?.label).toBe("Start Auto");
  await pass(UNDO_MS - 1);
  expect(github.sent).toEqual([]);
  await pass(100);
  expect(github.sent.map(([verb]) => verb)).toEqual(["pr", "workflow"]);
  expect(app.awake).toEqual([true]);
  await pass(10 * MINUTE);
  expect(github.sent).toHaveLength(2);
  for (const fork of github.forks.values()) Object.assign(fork, { merged: true, run: undefined });
  app.sweep(sender);
  expect(app.awake).toEqual([true, false]);
});

it("does not ask to stay awake for a press by hand", async () => {
  const press = ready.send();
  opened().command(press);
  await undoOver();
  expect(github.sent).toHaveLength(1);
  expect(app.awake).toEqual([]);
});

it("opens with Auto on: reads, waits out Undo, then sends; Undo turns it off", async () => {
  ready.send();
  const first = opened();
  first.command({ type: "auto", target: T, on: true });
  await undoOver();
  app.kill(first);
  github.sent.length = 0;
  github.forks.clear();
  ready.send();
  const second = app.start();
  await pass(MINUTE);
  expect(second.page?.undo).toBeUndefined();
  app.sweep(second);
  expect(second.page?.undo?.label).toBe("Start Auto");
  second.command({ type: "undo" });
  expect(second.page?.auto.on).toBe(false);
  await pass(5 * MINUTE);
  expect(github.sent).toEqual([]);
  app.kill(second);
  const third = opened();
  await undoOver();
  expect(third.page?.auto.on).toBe(false);
});

it("sends nothing more once Auto is off, even with a move already being checked", async () => {
  ready.send();
  const sender = opened();
  sender.command({ type: "auto", target: T, on: true });
  github.beforeRead = () => {
    sender.command({ type: "auto", target: T, on: false });
  };
  await undoOver();
  await pass(5 * MINUTE);
  expect(github.sent).toEqual([]);
});

it("sends nothing when Auto is turned off while the sign-in is read", async () => {
  ready.send();
  const sender = opened();
  sender.command({ type: "auto", target: T, on: true });
  github.onSignIn = () => {
    sender.command({ type: "auto", target: T, on: false });
  };
  await undoOver();
  await pass(5 * MINUTE);
  expect(github.sent).toEqual([]);
  expect(lines()).toEqual([]);
});

it("never lets Auto send a fork with a line on disk, even when the rules offer it", async () => {
  ready.send();
  github.rules.nextMoves = () => [{ repo: legal, verb: "send" }];
  github.answer = () => ({ stdout: "", stderr: "", exit: null });
  const sender = opened();
  sender.command({ type: "auto", target: T, on: true });
  await pass(30 * MINUTE);
  expect(github.sent).toHaveLength(1);
  expect(lines()).toHaveLength(1);
});

it.each([
  ["another commit", { state: "APPROVED", commit_id: T }],
  ["another verdict", { state: "PENDING", commit_id: headOf("legal") }],
])("does not count a review GitHub took at %s", async (_, review) => {
  const press = ready.approve();
  const sender = opened();
  github.answer = () => ({ stdout: JSON.stringify(review), stderr: "", exit: 0 });
  sender.command(press);
  await undoOver();
  expect(app.notices[0]?.body).toBe("legal: GitHub did not confirm the review.");
});

it("turns Auto off when the template moves", async () => {
  ready.send();
  github.unreadable.add(legal);
  const sender = opened();
  sender.command({ type: "auto", target: T, on: true });
  await undoOver();
  github.unreadable.clear();
  github.target = "b".repeat(40);
  app.sweep(sender);
  await pass(5 * MINUTE);
  expect(sender.page?.auto.on).toBe(false);
  expect(github.sent).toEqual([]);
});

it("counts a line it cannot read as a reason to send nothing", async () => {
  const press = ready.send();
  const sender = opened();
  const db = openStore(app.path);
  db.prepare("INSERT INTO rollout_sends VALUES (?, ?)").run(legal, '{"verb":"fly"}');
  db.close();
  expect(sender.command(press)).toMatchObject({ ok: false });
  sender.command({ type: "auto", target: T, on: true });
  await pass(5 * MINUTE);
  expect(github.sent).toEqual([]);
});

it("draws the page and refuses every press when sending is turned off", () => {
  const press = ready.send();
  const sender = opened(false);
  expect(sender.page?.sends).toBe(false);
  expect(sender.command(press)).toMatchObject({ ok: false });
  expect(sender.command({ type: "auto", target: T, on: true })).toMatchObject({ ok: false });
});

it("asks for a minute's read only of forks with something running, next to merge or unseen", async () => {
  const press = ready.send();
  github.add("file", { head: T, approved: T });
  github.add("unit", { merged: true });
  const sender = opened();
  expect(sender.watched()).toEqual([repoOf("file")]);
  sender.command(press);
  await undoOver();
  expect(sender.watched()).toEqual([legal, repoOf("file")]);
});

const PRIVATE = "project-lantern demo@example.invalid";
it.each(VERBS)("%s: nothing GitHub wrote in a refusal is kept or told", async (verb) => {
  const press = ready[verb]();
  const sender = opened();
  const said: Record<Verb, { stdout: string; stderr: string; exit: number }> = {
    send: failed(`could not create workflow dispatch event: HTTP 422: ${PRIVATE} (https://x)\n`),
    merge: failed(`GraphQL: HTTP 403: ${PRIVATE} (mergePullRequest)\n`),
    rerun: failed(`failed to rerun: HTTP 403: ${PRIVATE} (https://x)\n`),
    approve: {
      stdout: JSON.stringify({ message: PRIVATE, errors: [PRIVATE] }),
      stderr: `gh: ${PRIVATE} (HTTP 403)\n`,
      exit: 1,
    },
  };
  github.answer = () => said[verb];
  sender.command(press);
  await undoOver();
  expect(github.sent).toHaveLength(1);
  const why = verb === "send" ? "GitHub refused it" : "Your account may not do this";
  if (verb === "approve") expect(app.notices[0]?.body).toBe(`legal: ${why}.`);
  else expect(lines()).toMatchObject([{ refused: why }]);
  expect(JSON.stringify([lines(), app.notices, app.errors, sender.page])).not.toMatch(
    /lantern|example/u,
  );
});

const reopened = (sender: RolloutSender) => {
  app.kill(sender);
  return opened();
};

it.each(VERBS)("%s: a window that goes during Undo sends nothing", async (verb) => {
  const press = ready[verb]();
  const sender = opened();
  sender.command(press);
  await pass(UNDO_MS - 1);
  sender.windowGone();
  expect(sender.page?.undo).toBeUndefined();
  await pass(5 * MINUTE);
  expect(github.sent).toEqual([]);
  expect(lines()).toEqual([]);
  sender.windowBack();
  expect(sender.command(press)).toEqual({ ok: true });
});

const NEW: [string, () => RolloutPageCommand][] = [
  ...VERBS.map((verb): [string, () => RolloutPageCommand] => [verb, ready[verb]]),
  [
    "Start Auto",
    () => {
      ready.send();
      return { type: "auto", target: T, on: true };
    },
  ],
];
it.each(NEW)("%s: a press the window's close overtook is not taken", async (_, put) => {
  const press = put();
  const sender = opened();
  sender.windowGone();
  expect(sender.command(press)).toEqual({ ok: false, reason: "The window is closed." });
  expect(sender.page?.undo).toBeUndefined();
  await pass(5 * MINUTE);
  expect(github.sent).toEqual([]);
  sender.windowBack();
  expect(sender.command(press)).toEqual({ ok: true });
});

it("says so when a press ran out its Undo and sent nothing", async () => {
  const press = ready.merge();
  const sender = opened();
  sender.command(press);
  Object.assign(github.forks.get(legal) ?? {}, { head: T, approved: T });
  await undoOver();
  expect(github.sent).toEqual([]);
  expect(app.notices).toMatchObject([
    { always: true, title: "Not sent", body: "legal: its head changed." },
  ]);
});

it("still takes Auto off while the window is away", async () => {
  ready.send();
  github.add("file", { merged: true });
  const sender = opened();
  sender.command({ type: "auto", target: T, on: true });
  await undoOver();
  sender.windowGone();
  expect(sender.command({ type: "auto", target: T, on: false })).toEqual({ ok: true });
  expect(sender.page?.auto.on).toBe(false);
});

it.each([
  [
    "the window goes",
    (sender: RolloutSender) => {
      sender.windowGone();
      return sender;
    },
  ],
  ["the app quits", reopened],
])("leaves Auto as it was when %s during Start Auto's Undo", async (_, go) => {
  ready.send();
  let sender = opened();
  sender.command({ type: "auto", target: T, on: true });
  expect(sender.page?.auto.on).toBe(true);
  await pass(500);
  sender = go(sender);
  await pass(5 * MINUTE);
  expect(sender.page?.auto.on).toBe(false);
  expect(github.sent).toEqual([]);
});

it("keeps Auto on through a window that goes while an open waits, and waits for the window", async () => {
  ready.merge();
  Object.assign(github.forks.get(legal) ?? {}, { approved: undefined });
  const first = opened();
  first.command({ type: "auto", target: T, on: true });
  await undoOver();
  const second = reopened(first);
  expect(second.page?.undo?.label).toBe("Start Auto");
  second.windowGone();
  github.apply("approve", legal);
  app.sweep(second);
  await pass(5 * MINUTE);
  expect([github.sent, second.page?.undo, second.page?.auto.on]).toEqual([[], undefined, true]);
  second.windowBack();
  expect(second.page?.undo?.label).toBe("Start Auto");
  await undoOver();
  expect(github.sent.map(([command]) => command)).toEqual(["pr"]);
});

const PLACED: Exclude<Verb, "approve">[] = ["send", "merge", "rerun"];
it.each(PLACED)(
  "%s: waits while another fork's read fails, and goes a minute later",
  async (verb) => {
    const press = ready[verb]();
    github.add("file");
    const sender = opened();
    await pass(80_000);
    github.unreadable.add(repoOf("file"));
    sender.command(press);
    await undoOver();
    expect(github.sent).toEqual([]);
    expect(lines()).toEqual([]);
    github.unreadable.clear();
    await pass(MINUTE);
    expect(github.sent).toHaveLength(1);
  },
);

it("gives a press up after two more minutes, and Auto keeps looking", async () => {
  const press = ready.send();
  github.add("file", { merged: true });
  const sender = opened();
  await pass(80_000);
  github.unreadable.add(repoOf("file"));
  sender.command(press);
  await pass(5 * MINUTE);
  github.unreadable.clear();
  await pass(5 * MINUTE);
  expect(github.sent).toEqual([]);
  expect(stateOf(sender)).toBe("unsent");
  github.unreadable.add(repoOf("file"));
  sender.command({ type: "auto", target: T, on: true });
  await pass(5 * MINUTE);
  expect(github.sent).toEqual([]);
  github.unreadable.clear();
  await pass(MINUTE);
  expect(github.sent).toHaveLength(1);
});

it.each(PLACED)("%s: waits when a place ages out while it gets ready", async (verb) => {
  const press = ready[verb]();
  github.add("file");
  const sender = opened();
  await pass(17_000);
  sender.command(press);
  github.onSignIn = () => {
    github.onSignIn = undefined;
    vi.setSystemTime(Date.now() + 40_000);
  };
  await undoOver();
  // Read 25 seconds before the press's own read, so 65 by now.
  expect(github.reads.at(-1)).toEqual([legal]);
  expect(github.sent).toEqual([]);
  expect(lines()).toEqual([]);
  await pass(MINUTE);
  expect(github.sent).toHaveLength(1);
});

it.each(VERBS)("%s: sends nothing when T moves while it gets ready", async (verb) => {
  const press = ready[verb]();
  const sender = opened();
  github.onSignIn = () => {
    github.target = "b".repeat(40);
    app.sweep(sender);
  };
  sender.command(press);
  await pass(5 * MINUTE);
  expect(github.sent).toEqual([]);
  expect(lines()).toEqual([]);
});

it("writes nothing for Auto while any Undo runs, and carries on once it ends", async () => {
  ready.send();
  const { number } = github.add("file", { head: headOf("file") });
  const approve: RolloutPageCommand = {
    type: "approve",
    target: T,
    pulls: [{ repo: repoOf("file"), number, head: headOf("file") }],
  };
  const sender = opened();
  sender.command({ type: "auto", target: T, on: true });
  github.onSignIn = () => {
    github.onSignIn = undefined;
    expect(sender.command(approve)).toEqual({ ok: true });
  };
  await undoOver();
  expect(sender.page?.undo).toBeDefined();
  await pass(UNDO_MS - 100);
  expect(github.sent).toEqual([]);
  await pass(200);
  expect(github.sent.map(([command]) => command)).toEqual(["api", "workflow", "pr"]);
});

it("leaves Auto on when it is turned off for an older commit", async () => {
  ready.send();
  const sender = opened();
  const old = "b".repeat(40);
  sender.command({ type: "auto", target: T, on: true });
  expect(sender.command({ type: "auto", target: old, on: false })).toMatchObject({ ok: false });
  await undoOver();
  expect(sender.command({ type: "auto", target: old, on: false })).toMatchObject({ ok: false });
  expect(sender.page?.auto.on).toBe(true);
  expect(sender.command({ type: "auto", target: T, on: false })).toEqual({ ok: true });
  expect(sender.page?.auto.on).toBe(false);
});

it("does not post a confirmed review again while GitHub's reads lag, and says so", async () => {
  const press = ready.approve();
  const sender = opened();
  Object.assign(github.forks.get(legal) ?? {}, { shownAt: Date.now() + 2 * MINUTE });
  sender.command(press);
  await undoOver();
  expect(app.notices).toEqual([]);
  expect(sender.command(press)).toEqual({ ok: true });
  await undoOver();
  expect(github.sent).toHaveLength(1);
  expect(app.notices).toMatchObject([
    {
      always: true,
      title: "Not approved: 1 of 1",
      body: "legal: GitHub does not show its approval from a moment ago yet.",
    },
  ]);
});

it("approves again once a read shows the review dismissed, however soon", async () => {
  const press = ready.approve();
  const sender = opened();
  const fork = github.forks.get(legal);
  Object.assign(fork ?? {}, { shownAt: Date.now() + UNDO_MS + 2000 });
  sender.command(press);
  await undoOver();
  await pass(2000);
  Object.assign(fork ?? {}, {
    approved: undefined,
    review: { ...fork?.review, state: "DISMISSED" },
  });
  app.sweep(sender);
  expect(stateOf(sender)).toBe("to-approve");
  sender.command(press);
  await undoOver();
  expect(github.sent).toHaveLength(2);
  expect(app.notices).toEqual([]);
});

it.each([
  ["a review from before the post does not end the memory", 0, 1],
  ["a good read a minute after the post does, whatever it shows", MINUTE, 2],
])("%s", async (_, later, posts) => {
  const press = ready.approve();
  const old = { headSha: headOf("legal"), at: "2026-12-28T11:00:00.000Z", state: "DISMISSED" };
  const fork = github.forks.get(legal);
  Object.assign(fork ?? {}, { review: old });
  const sender = opened();
  Object.assign(fork ?? {}, { shownAt: Date.now() + 10 * MINUTE });
  sender.command(press);
  await undoOver();
  // The next press reads its fork itself.
  await pass(later);
  sender.command(press);
  await undoOver();
  expect(github.sent).toHaveLength(posts);
});

it("keeps the memory through reads of that fork that fail", async () => {
  const press = ready.approve();
  const sender = opened();
  Object.assign(github.forks.get(legal) ?? {}, { shownAt: Date.now() + 10 * MINUTE });
  sender.command(press);
  await undoOver();
  github.unreadable.add(legal);
  await pass(3 * MINUTE);
  app.sweep(sender);
  sender.command(press);
  await undoOver();
  expect(github.sent).toHaveLength(1);
  expect(app.notices).toHaveLength(1);
});

it("keeps the line of a send GitHub may have taken when the next press finds no sign-in", async () => {
  const press = ready.send();
  const sender = opened();
  github.answer = () => ({ stdout: "", stderr: "", exit: null });
  sender.command(press);
  await pass(11 * MINUTE);
  app.sweep(sender);
  const before = lines();
  github.signedIn = false;
  expect(sender.command(press)).toEqual({ ok: true });
  await undoOver();
  expect(lines()).toEqual(before);
});

it.each([
  ["SPI_CODE_ROLLOUT", { SPI_CODE_ROLLOUT: "0" }],
  ["SPI_CODE_SYNC_TEMPLATE", { SPI_CODE_SYNC_TEMPLATE: "0" }],
])("%s=0 reads and draws the page, and never writes to GitHub", async (_, env) => {
  expect(rolloutSends({})).toBe(true);
  expect(rolloutSends(env)).toBe(false);
  const presses = VERBS.map((verb) => ready[verb]());
  ready.send();
  github.add("file", { head: headOf("file"), approved: headOf("file") });
  const db = openStore(app.path);
  new RolloutStore(db).setAuto({ target: T, since: new Date().toISOString() });
  db.close();
  const signIn = vi.fn();
  github.onSignIn = signIn;
  const sender = opened(rolloutSends(env));
  for (const press of [...presses, { type: "auto", target: T, on: true } as const])
    expect(sender.command(press)).toMatchObject({ ok: false });
  for (let minute = 0; minute < 20; minute++) {
    await pass(MINUTE);
    app.sweep(sender);
  }
  expect(sender.page).toMatchObject({
    sends: false,
    bars: [{ state: "unsent" }, { state: "approved" }],
  });
  expect(sender.page?.undo).toBeUndefined();
  expect(github.sent).toEqual([]);
  expect(signIn).not.toHaveBeenCalled();
});

it("takes only Auto off while reviews are being posted", async () => {
  const pulls = ["legal", "schema"].map((service) => {
    const head = headOf(service);
    const { number } = github.add(service, { head });
    return { repo: repoOf(service), number, head };
  });
  github.add("file");
  const sender = opened();
  const approve: RolloutPageCommand = { type: "approve", target: T, pulls };
  const answers: unknown[] = [];
  github.onSend = () => {
    for (const command of [
      { type: "approve", target: T, pulls: pulls.slice(1) },
      { type: "send", target: T, repo: repoOf("file") },
      { type: "auto", target: T, on: true },
      { type: "undo" },
      { type: "auto", target: T, on: false },
    ] satisfies RolloutPageCommand[])
      answers.push(sender.command(command).ok);
    expect(sender.page?.undo).toBeUndefined();
    expect(sender.page?.approving?.total).toBe(2);
  };
  sender.command(approve);
  await undoOver();
  expect(answers).toEqual([false, false, false, false, true, false, false, false, false, true]);
  expect(github.sent).toHaveLength(2);
});

it("goes on approving while another fork has not been read for minutes", async () => {
  const press = ready.approve();
  github.add("file");
  const sender = opened();
  github.unreadable.add(repoOf("file"));
  await pass(5 * MINUTE);
  sender.command(press);
  await undoOver();
  expect(github.sent.map(([command]) => command)).toEqual(["api"]);
  expect(github.reads.at(-1)).toEqual([legal]);
});
