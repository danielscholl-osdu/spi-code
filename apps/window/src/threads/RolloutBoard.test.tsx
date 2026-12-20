// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutBoard as Board, RolloutBoardRow } from "@spi-code/contracts";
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
