// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutBoard as Board, RolloutBoardRow, RolloutPhaseView } from "@spi-code/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { RolloutBoard } from "./RolloutBoard.js";

const cleanups: (() => Promise<void>)[] = [];

async function mount(content: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(content));
  cleanups.push(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  return container;
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const sha = "77e1a05".padEnd(40, "0");
const pr = (repo: string, number: number) => ({
  number,
  url: `https://github.com/${repo}/pull/${number}`,
});
const fork = (service: string, row: Partial<RolloutBoardRow>): RolloutBoardRow => ({
  service,
  repo: `org/${service}`,
  group: "Held",
  ...row,
});

const rows: RolloutBoardRow[] = [
  fork("crs-catalog", { group: "Done", status: "merged 706dcda · CI passed" }),
  fork("storage", {
    group: "Needs your review on GitHub",
    action: "review",
    status: "review required · checks passed",
    pr: pr("org/storage", 117),
  }),
  fork("partition", {
    group: "Ready to merge",
    action: "merge",
    status: "approved · checks passed",
    lead: "approved",
    version: "77e1a05",
    pr: pr("org/partition", 273),
  }),
  fork("search", {
    group: "Needs your review on GitHub",
    action: "review",
    status: "review required · checks passed",
    pr: pr("org/search", 131),
    reason: "merges after storage",
  }),
  fork("legal", {
    group: "Held",
    status: "CI failed on main",
    stop: "CI failed on main",
    tone: "stopped",
  }),
  fork("unit", { group: "Running", status: "sync running" }),
];
const board: Board = {
  target: sha,
  readAt: "2026-12-20T09:55:00.000Z",
  state: "Rolling out",
  onTarget: 1,
  laneRoom: { available: 5, cap: 5 },
  rows,
};
const draw = (props: Partial<Parameters<typeof RolloutBoard>[0]> = {}) =>
  mount(
    <RolloutBoard
      board={board}
      offers={{ merge: true, sync: true }}
      decisions={{}}
      busy={false}
      onAsk={vi.fn()}
      onDecide={vi.fn()}
      onOpenLink={vi.fn()}
      {...props}
    />,
  );
const names = (container: HTMLElement) =>
  [...container.querySelectorAll("tbody > tr > th")].map((th) => th.textContent?.trim());

it("with no phase, a review fold closes when its checks word changes, as before phases", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  cleanups.push(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const show = (status: string) =>
    act(async () =>
      root.render(
        <RolloutBoard
          board={{
            ...board,
            rows: rows
              .filter((row) => row.action === "review")
              .map((row, i) => ({ ...row, status, version: i === 0 ? "77e1a05" : "886eabc" })),
          }}
          offers={{ merge: true, sync: true }}
          decisions={{}}
          busy={false}
          onAsk={vi.fn()}
          onDecide={vi.fn()}
          onOpenLink={vi.fn()}
        />,
      ),
    );
  const fold = () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Review 2 forks, one a line"]');
  await show("review required · checks running");
  expect(container.querySelector("tbody tr")?.children[1]?.textContent).toBe("77e1a05");
  await act(async () => fold()?.click());
  expect(fold()?.getAttribute("aria-expanded")).toBe("true");
  await show("review required · checks passed");
  expect(fold()?.getAttribute("aria-expanded")).toBe("false");
});

it("draws Next move's table: a stop first, no Done row, Merge before Review, no lane room", async () => {
  const container = await draw();
  expect(container.querySelector("header")?.textContent).toContain(
    "osdu-spi → 6 forks · 1 of 6 on 77e1a05",
  );
  expect(container.textContent).not.toContain("lane room");
  expect(names(container)).toEqual(["legal", "Merge partition", "Review 2 forks", "unit"]);
  expect(container.textContent).not.toContain("crs-catalog");
  expect(container.querySelector(".rollout-stop")?.textContent).toBe("stop: CI failed on main");
  expect(container.querySelector('[aria-label="Merge partition"]')?.textContent).toBe("Merge");
  expect(container.querySelector(".todo-lead")?.textContent).toBe("approved");
});

it("opens a fold to one line a fork, each with its own evidence and its hold", async () => {
  const container = await draw();
  const fold = container.querySelector<HTMLButtonElement>(
    '[aria-label="Review 2 forks, one a line"]',
  );
  expect(fold?.getAttribute("aria-expanded")).toBe("false");
  await act(async () => fold?.click());
  expect(fold?.getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector(".rollout-note")?.textContent).toBe("merges after storage");
  const member = container.querySelector<HTMLButtonElement>(
    '[aria-label="Review search, evidence"]',
  );
  await act(async () => member?.click());
  expect(member?.getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector(".rollout-evidence")?.textContent).toContain("no card raised");
  expect(
    container
      .querySelector('[aria-label="Review search PR #131 files on GitHub"]')
      ?.getAttribute("href"),
  ).toBe("https://github.com/org/search/pull/131/files");
});

it("keeps a Template chat's card to the rows that need a move, and says Current in a line", async () => {
  const container = await draw({ short: true });
  expect(names(container)).toEqual(["legal", "Merge partition", "Review 2 forks"]);
  const current = await draw({
    short: true,
    board: { ...board, state: "Current", rows: [rows[0] as RolloutBoardRow] },
  });
  expect(current.textContent).toContain("All 1 fork is on 77e1a05.");
  expect(current.querySelector("table")).toBeNull();
});

it("reads a hold every Review row shares on the fold, and a lone Review row's hold on its line", async () => {
  const hold = "merges after storage";
  const review = (service: string, number: number, reason?: string) =>
    fork(service, {
      group: "Needs your review on GitHub",
      action: "review",
      status: "review required · checks passed",
      pr: pr(`org/${service}`, number),
      ...(reason ? { reason } : {}),
    });
  const shared = await draw({
    board: { ...board, rows: [review("search", 131, hold), review("schema", 130, hold)] },
  });
  expect(shared.querySelector(".todo-status")?.textContent).toContain(hold);
  const fold = shared.querySelector<HTMLButtonElement>('[aria-label="Review 2 forks, one a line"]');
  await act(async () => fold?.click());
  expect(shared.querySelector(".rollout-note")).toBeNull();
  const lone = await draw({ board: { ...board, rows: [review("search", 131, hold)] } });
  expect(lone.querySelector(".rollout-note")?.textContent).toBe(hold);
});

it("draws no card receipt for a merge GitHub has not confirmed in the sweep", async () => {
  const card = {
    id: "merge-273",
    threadId: "thread-1",
    tool: "merge_pr",
    tier: "change",
    target: { repo: "org/partition", label: "org/partition#273" },
    args: { number: 273 },
    bindings: [{ name: "headSha", value: "b".repeat(40) }],
    state: "applied",
    outcome: {
      mergeSha: "c".repeat(40),
      merge: { source: "receipt", mergedBy: { id: 1, login: "someone" } },
    },
  } satisfies RolloutBoardRow["card"];
  const sent = fork("partition", {
    group: "Not read",
    reason: "merge sent by this card · GitHub has not confirmed it yet",
    status: "not read · merge sent by this card · GitHub has not confirmed it yet",
    card,
  });
  const container = await draw({ board: { ...board, rows: [sent] } });
  const toggle = container.querySelector<HTMLButtonElement>('[aria-label="partition, evidence"]');
  await act(async () => toggle?.click());
  const evidence = container.querySelector(".rollout-evidence")?.textContent ?? "";
  expect(evidence).not.toContain("Merged by this card");
  expect(evidence).not.toContain("ccccccc");
  const earlier = await draw({ board: { ...board, rows: [{ ...sent, merged: "d".repeat(40) }] } });
  const again = earlier.querySelector<HTMLButtonElement>('[aria-label="partition, evidence"]');
  await act(async () => again?.click());
  expect(earlier.querySelector(".rollout-evidence")?.textContent).not.toContain(
    "Merged by this card",
  );
});

const phase = (over: Partial<RolloutPhaseView> = {}): RolloutPhaseView => ({
  commit: sha,
  phaseId: "p1",
  chip: "Reviews",
  count: { green: 1, taking: 6, notRead: 0 },
  read: { at: "2026-12-20T09:55:00.000Z", each: "minute" },
  sidebar: "Reviews · 2 to review",
  rows: {},
  ...over,
});

it("heads a rollout thread with the host's chip, the plan's count and the read cadence", async () => {
  const container = await draw({ phase: phase({ count: { green: 1, taking: 6, notRead: 2 } }) });
  const header = container.querySelector("header");
  expect(header?.querySelector(".kit-chip")?.textContent).toBe("Reviews");
  expect(header?.querySelector(".kit-chip")?.className).toContain("kit-chip--warn");
  expect(header?.querySelector(".rollout-count")?.textContent).toBe(
    "1 of 6 green on 77e1a05 · 2 not read",
  );
  expect(header?.textContent).toMatch(/read (\d\d-\d\d )?\d\d:\d\d · each minute/);
  const unread = await draw({ phase: phase({ count: "not read", read: { each: "5 min" } }) });
  expect(unread.querySelector(".rollout-count")?.textContent).toBe("Not read");
  expect(unread.querySelector("header")?.textContent).toContain("not read · every 5 min");
  const quiet = await draw({
    phase: phase({ count: { green: 9, taking: 17, notRead: 0, noRun: 5 } }),
  });
  expect(quiet.querySelector(".rollout-count")?.textContent).toBe(
    "9 of 17 done on 77e1a05 · CI on main did not run on 5",
  );
});

it.each([
  [
    { green: 4, taking: 17, notRead: 0, at: "2026-12-20T09:18:00.000Z" },
    /^At close · 4 of 17 done · read (\d\d-\d\d )?\d\d:18$/u,
  ],
  [
    { green: 3, taking: 17, notRead: 1, noRun: 2, at: "2026-12-20T09:18:00.000Z" },
    /^At close · 3 of 17 done · CI on main did not run on 2 · 1 not read · read (\d\d-\d\d )?\d\d:18$/u,
  ],
  ["not read", /^At close · not read$/u],
  ["not recorded", /^Closing count not recorded$/u],
] satisfies [RolloutPhaseView["count"], RegExp][])(
  "dates a closed rollout's count apart from its table: %j",
  async (count, words) => {
    const container = await draw({
      phase: phase({
        chip: "Ended",
        closed: true,
        count,
        read: { at: "2026-12-20T09:55:00.000Z" },
      }),
    });
    expect(container.querySelector(".rollout-count")?.textContent).toMatch(words);
    expect(container.querySelector(".rollout-read")?.textContent).toMatch(
      /table read (\d\d-\d\d )?\d\d:55$/u,
    );
  },
);

it("draws the plan before a start, fact by fact", async () => {
  const container = await draw({
    phase: phase({
      chip: "Not started",
      plan: {
        change: "Pin actions by SHA",
        takes: "14 forks. 2 do not: legal is current, unit is not read",
        deploys: "nothing. Merging deploys nothing.",
        order: "storage first, then the rest in its order",
        sync: "none",
      },
    }),
  });
  const plan = container.querySelector('[aria-label="Plan"]');
  expect([...(plan?.querySelectorAll("dt") ?? [])].map((dt) => dt.textContent)).toEqual([
    "Change",
    "Takes it",
    "Deploys",
    "Order",
    "Next sync",
  ]);
  expect(plan?.textContent).toContain("14 forks. 2 do not: legal is current, unit is not read");
  expect(plan?.textContent).toContain("none scheduled");
  expect((await draw({ phase: phase() })).querySelector('[aria-label="Plan"]')).toBeNull();
  const { sync: _, ...unread } = {
    change: "77e1a05",
    takes: "17 forks, 4 already have 77e1a05",
    deploys: "not read",
    order: "not read",
    sync: "none" as const,
  };
  const blank = await draw({ phase: phase({ chip: "Not started", plan: unread }) });
  expect([...blank.querySelectorAll('[aria-label="Plan"] dt')].map((dt) => dt.textContent)).toEqual(
    ["Change", "Takes it", "Deploys", "Order"],
  );
});

it("offers no Merge on a pull request the app just merged, until GitHub's read says so", async () => {
  const container = await draw({
    phase: phase({ rows: { partition: { status: "merged · not read yet", sent: true } } }),
  });
  expect(container.textContent).toContain("merged · not read yet");
  expect(container.querySelector('[aria-label^="Merge partition"]')).toBeNull();
  expect([...container.querySelectorAll("button")].map((b) => b.textContent)).not.toContain(
    "Merge",
  );
});

it("adds what the phase reads to each row and keeps the board's own words", async () => {
  const container = await draw({
    phase: phase({
      rows: {
        partition: { lead: "approved by @maintainer" },
        storage: { group: "a" },
        search: { group: "a", note: "its own diff: also re-renders dependabot.yml" },
        unit: { status: "held after a stop" },
      },
    }),
  });
  expect(container.querySelector(".todo-lead")?.textContent).toBe("approved by @maintainer");
  expect(container.textContent).toContain("approved by @maintainer · checks passed");
  expect(container.textContent).toContain("held after a stop");
  expect(container.textContent).not.toContain("sync running");
  const fold = container.querySelector<HTMLButtonElement>(
    '[aria-label="Review 2 forks, one a line"]',
  );
  expect(fold?.closest("tr")?.textContent).toContain("review required · checks passed");
  await act(async () => fold?.click());
  expect(fold?.getAttribute("aria-expanded")).toBe("true");
  expect([...container.querySelectorAll(".rollout-note")].map((note) => note.textContent)).toEqual([
    "its own diff: also re-renders dependabot.yml",
  ]);
  expect(
    container
      .querySelector('[aria-label="Review storage PR #117 files on GitHub"]')
      ?.getAttribute("href"),
  ).toBe("https://github.com/org/storage/pull/117/files");
});

it("ends with the host's words and a link to the rollout that replaced it", async () => {
  const newer = "8be41d0".padEnd(40, "0");
  const container = await draw({
    phase: phase({
      chip: "Superseded",
      read: { at: "2026-12-20T09:55:00.000Z" },
      end: { words: "Superseded by 8be41d0. 4 forks took 77e1a05.", supersededBy: newer },
    }),
  });
  const end = container.querySelector(".rollout-end");
  expect(end?.textContent).toContain("Superseded by 8be41d0. 4 forks took 77e1a05.");
  expect(end?.querySelector("button")?.textContent).toBe("Rollout 8be41d0 ›");
  const read = container.querySelector(".rollout-read > span:last-child")?.textContent;
  expect(read).toMatch(/^read (\d\d-\d\d )?\d\d:\d\d$/);
  const done = await draw({
    board: { ...board, rows: rows.map((row) => ({ ...row, group: "Done" as const })) },
    phase: phase({ chip: "Done", end: { words: "All 6 forks are green on 77e1a05." } }),
  });
  expect(done.querySelector("table")).toBeNull();
  expect(done.querySelector(".rollout-end")?.textContent).toBe("All 6 forks are green on 77e1a05.");
});

it("folds each quiet state into one line with the forks named under it, only in a rollout thread", async () => {
  const queued = ["indexer", "search", "workflow", "unit", "register", "wellbore"].map((service) =>
    fork(service, { group: "Not started", status: "waits its turn" }),
  );
  const verifying = ["legal", "schema"].map((service, at) =>
    fork(service, {
      group: "Merged, verifying",
      status: "CI on main running",
      pr: pr(`org/${service}`, 40 + at),
    }),
  );
  const own = [
    ...queued,
    ...verifying,
    fork("file", { group: "Not started", status: "waits its turn", action: "sync" }),
    fork("storage", {
      group: "Not started",
      status: "waits its turn",
      tone: "stopped",
      stop: "CI failed",
    }),
  ];
  const container = await draw({
    board: { ...board, rows: own },
    phase: phase({ chip: "Delivering" }),
  });
  expect(names(container)).toEqual([
    "storage",
    "Queued 6 forksindexer, search, workflow, unit and 2 more",
    "Sync file",
    "Verifying 2 forkslegal, schema",
  ]);
  const plan = await draw({
    board: { ...board, rows: queued },
    phase: phase({ chip: "Not started" }),
  });
  expect(names(plan)[0]).toBe("6 forksindexer, search, workflow, unit and 2 more");
  const flagOff = await draw({ board: { ...board, rows: own } });
  expect(names(flagOff)).toHaveLength(own.length);
  expect(flagOff.querySelector(".rollout-members")).toBeNull();
});

const review = (service: string, over: Partial<RolloutBoardRow> = {}) =>
  fork(service, {
    group: "Needs your review on GitHub",
    status: "review required · checks passed",
    action: "review",
    version: "77e1a05",
    pr: pr(`org/${service}`, 31),
    ...over,
  });

it("review probe: splits Review rows by proved diff, and a receipt offers no Review", async () => {
  const mixed = { ...board, rows: [review("first"), review("second", { version: "886eabc" })] };
  const phased = await draw({
    board: mixed,
    phase: phase({
      chip: "Superseded",
      rows: {
        first: { group: "3fa9c21:3fa9c21" },
        second: { group: "own:second", note: "its own diff: extra.yml" },
      },
      end: { words: "Superseded." },
    }),
  });
  expect(names(phased)).toEqual(["Review first", "Review second"]);
  expect(phased.querySelectorAll('a[href$="/files"]')).toHaveLength(0);
  expect(phased.textContent).not.toContain("on GitHub");
  expect(phased.querySelector(".rollout-note")?.textContent).toBe("its own diff: extra.yml");
  const ended = await draw({ phase: phase({ chip: "Ended", end: { words: "Ended." } }) });
  expect(ended.querySelector('[aria-label="Merge partition"]')).toBeNull();
  expect((await draw()).querySelector('[aria-label="Merge partition"]')).not.toBeNull();
  const run = "https://github.com/org/first/actions/runs/9";
  const held = await draw({
    board: { ...board, rows: [fork("first", { status: "CI failed on main", tone: "failed" })] },
    phase: phase({ chip: "Held", rows: { first: { note: "held by you", run } } }),
  });
  expect(held.querySelector(".rollout-note")?.textContent).toBe("held by you");
  expect(held.querySelector(`a[href="${run}"]`)?.textContent).toContain("CI run");
});

it("puts Review rows by their diff before the approved ones, with the diff they share", async () => {
  const approved = (service: string, number: number) =>
    fork(service, {
      group: "Ready to merge",
      status: "approved by you · checks passed",
      action: "merge",
      pr: pr(`org/${service}`, number),
    });
  const container = await draw({
    board: {
      ...board,
      rows: [
        approved("partition", 274),
        approved("entitlements", 12),
        review("legal"),
        review("schema"),
        review("secret"),
      ],
    },
    offers: { merge: false, sync: false },
    phase: phase({
      rows: {
        partition: { group: "g" },
        entitlements: { group: "g", same: "same diff as partition #274" },
        legal: { group: "g", same: "same diff as partition #274" },
        schema: { group: "g", same: "same diff as partition #274" },
        secret: { group: "own:secret", note: "its own diff: also re-renders dependabot.yml" },
      },
    }),
  });
  expect(names(container)).toEqual([
    "Review 2 forkslegal, schema",
    "Review secret",
    "Approved 2 forkspartition, entitlements",
  ]);
  expect(
    [...container.querySelectorAll(".rollout-same")].map((same) => [
      same.closest("tr")?.querySelector("th")?.textContent,
      same.textContent,
    ]),
  ).toEqual([["Review 2 forkslegal, schema", "same diff as partition #274"]]);
  expect(container.querySelector(".rollout-note")?.textContent).toBe(
    "its own diff: also re-renders dependabot.yml",
  );
});

it("keeps a fold open and focused when only its words change", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  cleanups.push(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const at = (status: string) =>
    act(async () =>
      root.render(
        <RolloutBoard
          board={{ ...board, rows: [review("legal", { status }), review("schema", { status })] }}
          offers={{ merge: false, sync: false }}
          phase={phase({ rows: { legal: { group: "g" }, schema: { group: "g" } } })}
          decisions={{}}
          busy={false}
          onAsk={vi.fn()}
          onDecide={vi.fn()}
          onOpenLink={vi.fn()}
        />,
      ),
    );
  await at("review required · checks running");
  const fold = container.querySelector<HTMLButtonElement>(
    '[aria-label="Review 2 forks, one a line"]',
  );
  await act(async () => fold?.click());
  fold?.focus();
  await at("review required · checks passed");
  const after = container.querySelector<HTMLButtonElement>(
    '[aria-label="Review 2 forks, one a line"]',
  );
  expect(after).toBe(fold);
  expect(after?.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(fold);
  expect(container.textContent).toContain("checks passed");
});
