// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PhasePlan, RolloutFork } from "@spi-code/core";
import { describe, expect, it } from "vitest";
import {
  type PhaseViewInput,
  phaseViews,
  rolloutPhaseView,
  templateCommit,
} from "./rollout-phase-view.js";

const SHA = "3fa9c21".padEnd(40, "0");
const NEWER = "8be41d0".padEnd(40, "0");
const SYNC = "2026-11-18T02:00:00.000Z";
const t = (service: string) => ({ service, repo: `danielscholl-osdu/${service}` });

const counts = (over: Partial<PhasePlan["counts"]> = {}): PhasePlan["counts"] => ({
  taking: 14,
  notRead: 0,
  green: 0,
  open: 0,
  approved: 0,
  toReview: 0,
  merged: 0,
  named: 14,
  namedOpen: 0,
  namedMerged: 0,
  ...over,
});

const plan = (over: Partial<PhasePlan> = {}): PhasePlan => ({
  send: [],
  waiting: [],
  waits: [],
  finishable: false,
  word: "delivering",
  stops: [],
  finished: false,
  order: {
    deploys: true,
    first: "partition",
    cap: 5,
    after: [{ service: "search", after: ["storage", "indexer"] }],
    outside: [],
  },
  counts: counts(),
  mergeBatch: [],
  mainSettled: [],
  ...over,
});

const pr = (over: Record<string, unknown> = {}) =>
  ({
    number: 318,
    url: "https://github.com/danielscholl-osdu/legal/pull/318",
    headMarker: SHA,
    reviewDecision: "REVIEW_REQUIRED",
    ...over,
  }) as unknown as NonNullable<NonNullable<RolloutFork["phaseEvidence"]>["pr"]>;

const fork = (
  service: string,
  evidence: Partial<NonNullable<RolloutFork["phaseEvidence"]>> = {},
  gateReasons?: Record<string, string>,
) =>
  ({
    service,
    repo: `danielscholl-osdu/${service}`,
    phaseEvidence: { prsRead: true, sync: "idle", autoMerge: false, ...evidence },
    ...(gateReasons ? { gateReasons } : {}),
  }) as unknown as RolloutFork;

const input = (over: Partial<PhaseViewInput> = {}): PhaseViewInput => ({
  commit: { sha: SHA, label: "3fa9c21", at: SYNC },
  phase: { id: "p1", kind: "deliver", state: "active" },
  plan: plan(),
  modelRead: true,
  forks: [],
  template: { history: [SHA] },
  can: new Set(["merge", "pause", "resume", "end", "review"]),
  pending: false,
  sync: { at: SYNC, quietFrom: SYNC },
  readAt: "2026-11-17T11:38:00.000Z",
  fast: true,
  history: {},
  clock: (at) => new Date(at).toISOString().slice(11, 16),
  ...over,
});

describe("the rollout thread's phase, line by line", () => {
  it("plans before a start: Not started, the plan block and Start delivery", () => {
    const view = rolloutPhaseView(
      input({
        phase: undefined,
        can: new Set(["deliver"]),
        draft: { targets: 14, leftOut: 3, current: 3 },
        commit: { sha: SHA, label: "PR #318 Pin setup-java in validate.yml" },
        fast: false,
      }),
    );
    expect(view.chip).toBe("Not started");
    expect(view.sidebar).toBe("Not started");
    expect(view.read.each).toBe("5 min");
    expect(view.count).toEqual({ green: 0, taking: 14, notRead: 0 });
    expect(view.status).toMatchObject({
      word: "Waiting on you",
      working: false,
      text: "nothing is sent until you start.",
      buttons: ["deliver"],
      sync: SYNC,
    });
    expect(view.plan).toEqual({
      change: "PR #318 Pin setup-java in validate.yml",
      takes: "14 forks, 3 more have nothing to take and are not in this rollout",
      deploys: "yes, each pull request's checks and each merge use the shared environment",
      order: "partition first alone, then up to 5 at a time, search after storage and indexer",
      sync: SYNC,
    });
  });

  it("says all at once, and no to the environment, when the order holds nothing back", () => {
    const view = rolloutPhaseView(
      input({
        phase: undefined,
        draft: { targets: 3, leftOut: 2, current: 0 },
        plan: plan({ order: { deploys: false, cap: null, after: [], outside: [] } }),
      }),
    );
    expect(view.plan).toMatchObject({
      takes: "3 forks, 2 more are not in this rollout",
      deploys: "no, nothing uses the shared environment",
      order: "all at once",
    });
  });

  it("watches pull requests this rollout did not open when no phase has started", () => {
    const watching = new Set(["merge", "review"] as const);
    const view = rolloutPhaseView(
      input({
        phase: undefined,
        can: watching,
        scheduled: true,
        draft: { targets: 14, leftOut: 0, current: 0 },
        plan: plan({ counts: counts({ open: 14, toReview: 14 }) }),
        forks: [fork("legal", { pr: pr() })],
      }),
    );
    expect(
      rolloutPhaseView(
        input({
          phase: undefined,
          can: watching,
          scheduled: true,
          plan: plan({
            counts: counts({ open: 14 }),
            waiting: ["a", "b"].map((s) => ({
              target: t(s),
              reason: { code: "checks-running" as const },
            })),
          }),
        }),
      ).status?.text,
    ).toBe("2 in checks · not opened by this rollout.");
    expect(view.status).toMatchObject({
      word: "Watching",
      text: "14 open on GitHub · not opened by this rollout.",
      buttons: ["review", "merge"],
      review: "https://github.com/danielscholl-osdu/legal/pull/318/files",
    });
  });

  it("says Not read and draws no count and no button when the rollout was not read", () => {
    const view = rolloutPhaseView(input({ phase: undefined, plan: undefined, modelRead: false }));
    expect(view.count).toBe("not read");
    expect(view.status).toMatchObject({ word: "Not read", buttons: [] });
    expect(view.status?.sync).toBeUndefined();
  });

  it("steps the status line aside while a card needs the operator", () => {
    const view = rolloutPhaseView(
      input({ phase: { id: "p1", kind: "deliver", state: "not-approved" }, pending: true }),
    );
    expect(view.chip).toBe("Not started");
    expect(view.status).toBeUndefined();
    expect(rolloutPhaseView(input({ pending: true })).status).toBeUndefined();
  });

  it("delivers: Working with a pulse, counts, stage and Pause", () => {
    const view = rolloutPhaseView(
      input({
        plan: plan({
          send: [],
          waiting: [
            ...["legal", "schema", "file", "storage", "indexer"].map((s) => ({
              target: t(s),
              reason: { code: "applied" as const },
            })),
            {
              target: t("search"),
              reason: { code: "order" as const, forks: ["storage", "indexer"] },
            },
          ],
          counts: counts({ open: 6, green: 1 }),
          waits: [
            ...["legal", "schema", "file"].map((service) => ({
              ...t(service),
              step: "sync" as const,
              id: service,
            })),
            ...["storage", "indexer"].map((service) => ({
              ...t(service),
              step: "checks" as const,
              id: service,
            })),
          ],
          waitsOn: ["legal", "schema", "file", "storage", "indexer"].map((service) => ({
            service,
            stage: true,
          })),
        }),
        forks: [
          ...["legal", "schema", "file"].map((s) => fork(s, { sync: "active" })),
          ...["storage", "indexer"].map((s) =>
            fork(s, {
              pr: pr({
                state: "OPEN",
                reviewDecision: "APPROVED",
                checks: [{ id: 1, name: "build", workflow: "Build", status: "IN_PROGRESS" }],
              }),
            }),
          ),
        ],
      }),
    );
    expect(view.chip).toBe("Delivering");
    expect(view.sidebar).toBe("Delivering · 6 of 14 open");
    expect(view.count).toEqual({ green: 1, taking: 14, notRead: 0 });
    expect(view.read.each).toBe("minute");
    expect(view.status).toMatchObject({
      word: "Working",
      working: true,
      text: "5 syncing or in checks · sends the next when they pass.",
      buttons: ["pause"],
    });
    expect(view.rows).toEqual({ search: { status: "after storage, indexer" } });
  });

  it("offers Review next while delivering once a pull request is to review", () => {
    const view = rolloutPhaseView(
      input({
        forks: [fork("legal", { pr: pr() })],
        plan: plan({
          waiting: [{ target: t("file"), reason: { code: "checks-running" } }],
          waits: [{ ...t("file"), step: "checks", id: "file" }],
          waitsOn: [{ service: "file", stage: true }],
        }),
      }),
    );
    expect(view.status?.buttons).toEqual(["review", "pause"]);
    expect(view.status?.review).toBe("https://github.com/danielscholl-osdu/legal/pull/318/files");
  });

  it("is not Working when nothing runs", () => {
    const view = rolloutPhaseView(input({ plan: plan({ waiting: [] }) }));
    expect(view.status).toMatchObject({ word: "Waiting on GitHub", working: false });
  });

  it("waits on the operator in Reviews, with Review next, Start merging and End", () => {
    const fortheReview = rolloutPhaseView(
      input({
        plan: plan({
          word: "reviews",
          counts: counts({ open: 14, toReview: 13, approved: 1 }),
          waiting: [{ target: t("legal"), reason: { code: "changes-requested" } }],
        }),
        forks: [
          fork("legal", {
            pr: pr({
              reviewDecision: "CHANGES_REQUESTED",
              reviewers: {
                requested: [],
                latest: [{ login: "reviewer", state: "CHANGES_REQUESTED" }],
                cut: false,
              },
            }),
          }),
          fork(
            "schema",
            { pr: pr({ number: 9 }) },
            { "own diff": "also re-renders dependabot.yml" },
          ),
          fork("file", {
            pr: pr({
              reviewDecision: "APPROVED",
              reviewers: {
                requested: [],
                latest: [{ login: "maintainer", state: "APPROVED" }],
                cut: false,
              },
            }),
          }),
          fork("storage", {
            pr: pr({
              headMarker: NEWER,
              url: "https://github.com/danielscholl-osdu/storage/pull/2",
            }),
          }),
          fork("wellbore", {
            autoMerge: true,
            pr: pr({ url: "https://github.com/danielscholl-osdu/wellbore/pull/4" }),
          }),
        ],
      }),
    );
    expect(fortheReview.chip).toBe("Reviews");
    expect(fortheReview.sidebar).toBe("Reviews · 13 to do");
    expect(fortheReview.status).toMatchObject({
      word: "Waiting on you",
      working: false,
      text: "13 to review on GitHub · 1 approved · 1 change requested.",
      buttons: ["review", "merge", "end"],
      review: "https://github.com/danielscholl-osdu/schema/pull/9/files",
    });
    expect(fortheReview.rows).toEqual({
      legal: { status: "changes requested by @reviewer" },
      schema: { note: "its own diff: also re-renders dependabot.yml" },
      file: { lead: "approved by @maintainer" },
    });

    const approved = rolloutPhaseView(
      input({ plan: plan({ word: "reviews", counts: counts({ open: 14, approved: 14 }) }) }),
    );
    expect(approved.sidebar).toBe("Reviews · all approved");
    expect(approved.status).toMatchObject({
      text: "every pull request is approved.",
      buttons: ["merge", "end"],
    });
  });

  it("words what GitHub shows on a row, whoever did it", () => {
    const view = rolloutPhaseView(
      input({
        plan: plan({
          word: "reviews",
          waiting: [
            { target: t("a"), reason: { code: "approval-dismissed" } },
            {
              target: t("b"),
              reason: { code: "needs-approval" },
              retire: { code: "other-commit", marker: NEWER },
            },
            { target: t("c"), reason: { code: "auto-merge" } },
            { target: t("d"), reason: { code: "conflicts" } },
            { target: t("e"), reason: { code: "not-read", fact: "prs" } },
            { target: t("f"), reason: { code: "sent" } },
          ],
        }),
      }),
    );
    expect(view.rows).toEqual({
      a: { status: "approval dismissed (new head)" },
      b: { status: "on 8be41d0, not 3fa9c21" },
      c: { status: "auto-merge is on (an approval would merge it at once, outside the pace)" },
      d: { status: "conflicts with main (Sync Template again to rebuild it)" },
      e: { status: "Not read" },
      f: { status: "sent · result not read" },
    });
  });

  it("keeps every fact on a row a merge does not name", () => {
    const view = rolloutPhaseView(
      input({
        phase: {
          id: "p2",
          kind: "merge",
          state: "active",
          targets: [t("a")],
          held: [{ service: "b", stopId: "s1" }],
        },
        plan: plan({ word: "merging" }),
        forks: [fork("b", { pr: pr() }, { "own diff": "extra.yml" })],
      }),
    );
    expect(view.rows.b?.note).toBe("not in this merge · its own diff: extra.yml · held by you");
  });

  it("merges: Working, what is in CI on main, and Pause", () => {
    const view = rolloutPhaseView(
      input({
        phase: { id: "p2", kind: "merge", state: "active" },
        plan: plan({
          word: "merging",
          mergeBatch: ["a", "b", "c", "d", "e"],
          counts: counts({ merged: 11, green: 8 }),
        }),
        forks: ["a", "b", "c", "d", "e"].map((s) =>
          fork(s, {
            latestMerge: { at: SYNC, number: 1, url: "", sha: SHA },
            latestSettlement: { state: "pending", why: "running" },
          }),
        ),
        fast: false,
      }),
    );
    expect(view.chip).toBe("Merging");
    expect(view.sidebar).toBe("Merging · 11 of 14 merged");
    expect(view.read.each).toBe("5 min");
    expect(view.status).toMatchObject({
      word: "Working",
      working: true,
      text: "5 in CI on main · merges the next when they pass.",
      buttons: ["pause"],
      sync: SYNC,
    });
  });

  it("ends the line with the next sync only while the sync would change something", () => {
    const view = rolloutPhaseView(
      input({ plan: plan({ word: "merging", counts: counts({ merged: 14 }) }) }),
    );
    expect(view.status?.sync).toBeUndefined();
  });

  it.each([
    ["deliver", "by you · nothing more is sent · still reading 2 forks."],
    ["merge", "by you · nothing more is sent · still reading 2 forks."],
  ] as const)(
    "pauses by the operator in %s: Resume and End, and what is still read",
    (kind, text) => {
      const view = rolloutPhaseView(
        input({
          phase: { id: "p1", kind, state: "paused" },
          plan: plan({
            word: "paused",
            gate: { code: "paused" },
            waiting: ["a", "b"].map((s) => ({ target: t(s), reason: { code: "sent" as const } })),
            mergeBatch: ["a", "b"],
            waits: ["a", "b"].map((s) => ({ ...t(s), step: "read", id: s })),
            ...(kind === "deliver"
              ? { waitsOn: ["a", "b"].map((service) => ({ service, stage: false })) }
              : {}),
          }),
          history: { pausedBy: "you" },
        }),
      );
      expect(view.chip).toBe("Paused");
      expect(view.sidebar).toBe("Paused · by you");
      expect(view.status).toMatchObject({ word: "Paused", text, buttons: ["resume", "end"] });
    },
  );

  it("pauses when SPI Code was closed", () => {
    const view = rolloutPhaseView(
      input({
        phase: { id: "p1", kind: "deliver", state: "paused" },
        plan: plan({ word: "paused" }),
        history: { pausedBy: "closed" },
      }),
    );
    expect(view.sidebar).toBe("Paused · was closed");
    expect(view.status).toMatchObject({
      text: "SPI Code was closed · nothing was sent while it was closed.",
      buttons: ["resume", "end"],
    });
  });

  it("reads a stop as Paused with its cause, End rollout and no Resume", () => {
    const stop = { ...t("storage"), id: "s1", at: SYNC, code: "main-failed" as const, run: 7 };
    const view = rolloutPhaseView(
      input({
        phase: { id: "p2", kind: "merge", state: "active", stops: [stop] },
        plan: plan({ word: "stopped", gate: { code: "stopped", stops: [stop] }, stops: [stop] }),
      }),
    );
    expect(view.chip).toBe("Paused");
    expect(view.sidebar).toBe("Paused · storage failed");
    expect(view.status).toMatchObject({
      word: "Paused",
      text: "storage failed · nothing more is sent.",
      buttons: ["end"],
    });
  });

  it("holds after a stop: Waiting on the held fork and End rollout", () => {
    const view = rolloutPhaseView(
      input({
        phase: {
          id: "p2",
          kind: "merge",
          state: "active",
          held: [{ service: "storage", stopId: "s1" }],
        },
        plan: plan({
          word: "held",
          waiting: [{ target: t("search"), reason: { code: "held", forks: ["storage"] } }],
        }),
      }),
    );
    expect(view.chip).toBe("Held");
    expect(view.sidebar).toBe("Held · storage");
    expect(view.status).toMatchObject({
      word: "Waiting on storage",
      text: "search waits for it · you are told when storage is green on 3fa9c21.",
      buttons: ["end"],
    });
    expect(view.rows.search).toEqual({ status: "waits for storage" });
    expect(view.rows.storage).toEqual({ note: "held by you" });
  });

  it("offers Start merging once the held fork is green, and no row still waits for it", () => {
    const view = rolloutPhaseView(
      input({
        phase: {
          id: "p2",
          kind: "deliver",
          state: "finished",
          held: [{ service: "storage", stopId: "s1" }],
        },
        plan: plan({
          word: "reviews",
          mainSettled: [{ service: "storage", how: "green" }],
          waiting: [{ target: t("search"), reason: { code: "held", forks: ["storage"] } }],
        }),
        merges: ["search"],
      }),
    );
    expect(view.status).toMatchObject({
      word: "Waiting on you",
      text: "storage is green on 3fa9c21 · search can merge.",
      buttons: ["merge", "end"],
    });
    expect(view.rows.search?.status).toBeUndefined();
  });

  it("pauses on a newer commit with no invented card", () => {
    const view = rolloutPhaseView(
      input({ plan: plan({ word: "stopped", gate: { code: "newer-commit", sha: NEWER } }) }),
    );
    expect(view.sidebar).toBe("Paused · newer commit");
    expect(view.status).toMatchObject({
      text: "newer commit 8be41d0 · nothing more is sent.",
      buttons: ["end"],
    });
  });

  it("waits on the scheduled sync, another rollout and the environment", () => {
    const sync = rolloutPhaseView(
      input({ plan: plan({ gate: { code: "scheduled-sync", at: SYNC, forks: [] } }) }),
    );
    expect(sync.status).toMatchObject({
      word: "Waiting on the 02:00 sync",
      text: "nothing is sent until each fork's run and checks have ended.",
      buttons: ["pause", "end"],
    });
    const other = rolloutPhaseView(
      input({ plan: plan({ gate: { code: "other-rollout", commit: NEWER } }) }),
    );
    expect(other.status).toMatchObject({
      word: "Waiting on rollout 8be41d0",
      buttons: ["pause", "end"],
    });
    const env = rolloutPhaseView(input({ plan: plan({ gate: { code: "environment" } }) }));
    expect(env.status).toMatchObject({
      word: "Waiting on the environment",
      text: "nothing is sent until it is free.",
      buttons: ["pause", "end"],
    });
  });

  it("reconnects when GitHub cannot be read, and counts nothing", () => {
    const view = rolloutPhaseView(
      input({ plan: plan({ gate: { code: "not-read", fact: "prs" } }) }),
    );
    expect(view.count).toBe("not read");
    expect(view.status).toMatchObject({
      word: "Reconnecting",
      text: "sends held · last read 11:38",
      buttons: ["pause"],
    });
  });

  it("leaves a fork not read out of every count", () => {
    const view = rolloutPhaseView(
      input({ plan: plan({ counts: counts({ taking: 13, notRead: 1, green: 8 }) }) }),
    );
    expect(view.count).toEqual({ green: 8, taking: 13, notRead: 1 });
  });

  it("closes: Done, Ended and Superseded hide the line and say how it ended", () => {
    const history = {
      started: Date.parse("2026-11-17T09:12:00Z"),
      finished: Date.parse("2026-11-17T12:02:00Z"),
    };
    const done = rolloutPhaseView(
      input({
        phase: { id: "p2", kind: "merge", state: "finished" },
        plan: plan({ word: "done", counts: counts({ green: 14 }) }),
        history,
      }),
    );
    expect(done.chip).toBe("Done");
    expect(done.sidebar).toBe("Done");
    expect(done.status).toBeUndefined();
    expect(done.end).toEqual({
      words: "All 14 forks are green on 3fa9c21. Started 09:12, finished 12:02.",
    });

    const superseded = rolloutPhaseView(
      input({
        phase: { id: "p2", kind: "merge", state: "superseded", supersededBy: NEWER },
        plan: plan({ word: "superseded", counts: counts({ green: 12 }) }),
        history,
      }),
    );
    expect(superseded.chip).toBe("Superseded");
    expect(superseded.status).toBeUndefined();
    expect(superseded.end).toEqual({
      words:
        "Superseded by 8be41d0 at 12:02. 12 of 14 green on 3fa9c21. The table shows what was left.",
      supersededBy: NEWER,
    });

    const ended = rolloutPhaseView(
      input({ phase: { id: "p2", kind: "merge", state: "ended" }, plan: plan({ word: "ended" }) }),
    );
    expect(ended.chip).toBe("Ended");
    expect(ended.status).toBeUndefined();
    expect(ended.end?.words).toBe(
      "Ended. 0 of 14 green on 3fa9c21. Open pull requests stay open on GitHub. Plan rollout › on the Template tab plans what is left in a new thread.",
    );
  });

  it("writes no dash or semicolon in any words it shows", () => {
    const shown = JSON.stringify(
      [
        rolloutPhaseView(
          input({ phase: undefined, draft: { targets: 14, leftOut: 3, current: 3 } }),
        ),
        rolloutPhaseView(
          input({
            phase: { id: "p1", kind: "deliver", state: "paused" },
            history: { pausedBy: "you" },
          }),
        ),
      ].map(({ status, plan: block, sidebar }) => ({ status, block, sidebar })),
    );
    expect(shown).not.toMatch(/[—–;]/u);
  });
});

describe("the phase source", () => {
  const stored = {
    id: "p1",
    kind: "deliver",
    state: "paused",
    commit: { sha: SHA, at: SYNC, label: "3fa9c21" },
    targets: [],
    ledger: {},
  };
  const source = (
    by: string,
    threads = [{ id: "th1", thread: { scope: "template", rollout: SHA } }],
  ) =>
    phaseViews({
      savedSweep: () => undefined,
      store: {
        latest: () => "p1",
        read: () => stored,
        latestForCommit: () => undefined,
        blocksSettlement: () => true,
        otherRollout: () => false,
      } as never,
      project: () => ({ plan: plan({ word: "paused" }), stops: [], crons: undefined }),
      offer: () => ({ refusal: "no" }),
      singles: () => new Map(),
      needsRead: () => false,
      reservation: () => undefined,
      pendingCard: () => false,
      events: () =>
        [
          {
            type: "phase.changed",
            phaseId: "p1",
            action: "pause",
            by,
            at: 1,
            threadId: "th1",
            sequence: 3,
          },
        ] as never,
      threads: () => threads as never,
    });

  it("reads who paused from the thread's own phase lines", () => {
    expect(source("dscholl").view("th1", SHA)?.sidebar).toBe("Paused · by you");
    expect(source("SPI Code").view("th1", SHA)?.sidebar).toBe("Paused · was closed");
  });

  it("gives the sidebar a row for each rollout thread only", () => {
    const rows = source("dscholl", [
      { id: "th1", thread: { scope: "template", rollout: SHA } },
      { id: "th2", thread: { scope: "template" } },
    ] as never).rows();
    expect(rows).toEqual({ threads: { th1: { chip: "Paused", words: "Paused · by you" } } });
  });
});

describe("the Template tab's commit", () => {
  const model = (forks: RolloutFork[]) =>
    ({ target: { sha: SHA }, forks, phaseEvidence: { history: [SHA] } }) as never;
  it("is not rolled out until a phase was sent or GitHub shows a fork on it", () => {
    expect(templateCommit(model([fork("legal")]), undefined)).toEqual({
      sha: SHA,
      sent: false,
      rolledOut: false,
    });
    expect(templateCommit(model([fork("legal")]), "not-approved")).toMatchObject({
      sent: false,
      rolledOut: false,
    });
    expect(templateCommit(model([fork("legal")]), "paused")).toMatchObject({
      sent: true,
      rolledOut: true,
    });
  });
  it("counts what the scheduled sync carried as rolled out, but not as sent", () => {
    expect(templateCommit(model([fork("legal", { pr: pr() })]), undefined)).toEqual({
      sha: SHA,
      sent: false,
      rolledOut: true,
    });
    expect(templateCommit(model([fork("legal", { mainMarker: SHA })]), undefined)).toMatchObject({
      rolledOut: true,
    });
    expect(
      templateCommit(model([fork("legal", { mainMarker: "3fa9c21" })]), undefined),
    ).toMatchObject({ rolledOut: false });
    expect(
      templateCommit(model([fork("legal", { pr: pr({ headMarker: NEWER }) })]), undefined),
    ).toMatchObject({ rolledOut: false });
  });
});
