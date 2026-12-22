// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT
// @vitest-environment node

import { fileURLToPath } from "node:url";
// The rollout board drawn from the host's real projection of the 19 December read. The host's
// store needs node:sqlite, which the window's browser environment cannot load, so this file runs
// in node and draws into a happy-dom window of its own.
import type { RolloutBoard as Board, RolloutPhaseView } from "@spi-code/contracts";
import { Window } from "happy-dom";
import { afterAll, beforeAll, expect, it } from "vitest";

type Fixture = { readonly brand: unique symbol };
type Harness = {
  startMerge(): string;
  merged(phaseId: string, service: string, sendEndedAt: number): void;
  threadId: string;
  store: { operate(action: "pause", input: object, by: string): void };
  board(): Board;
  view(): RolloutPhaseView;
  close(): Promise<void>;
};
type Read1219 = {
  readAt: Date;
  rollout77e(): Fixture;
  approve(f: Fixture, service: string): void;
  mergedWithoutRun(f: Fixture, service: string, minutesAgo: number): void;
  legalMergedUnread(f: Fixture, h: Harness): string;
  rolloutHarness(f: Fixture): Harness;
};

const page = new Window({ url: "http://localhost/" });
const globals = {
  window: page,
  document: page.document,
  navigator: page.navigator,
  HTMLElement: page.HTMLElement,
  HTMLIFrameElement: page.HTMLIFrameElement,
  Node: page.Node,
  Event: page.Event,
  IS_REACT_ACT_ENVIRONMENT: true,
};
const saved = Object.keys(globals).map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
);
let r: Read1219;
let draw: (h: Harness) => Promise<HTMLElement>;
const shut: (() => void)[] = [];

beforeAll(async () => {
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const harness = fileURLToPath(
    new URL("../../../../packages/host/test/rollout-1219.ts", import.meta.url),
  );
  r = (await import(/* @vite-ignore */ harness)) as Read1219;
  const [{ act, createElement }, { createRoot }, { RolloutBoard }] = await Promise.all([
    import("react"),
    import("react-dom/client"),
    import("./RolloutBoard.js"),
  ]);
  draw = async (h) => {
    const container = page.document.createElement("div") as unknown as HTMLElement;
    page.document.body.append(container as never);
    const root = createRoot(container);
    await act(async () =>
      root.render(
        createElement(RolloutBoard, {
          board: h.board(),
          phase: h.view(),
          offers: { sync: true, merge: true },
          decisions: {},
          busy: false,
          onAsk() {},
          onDecide() {},
          onOpenLink() {},
        }),
      ),
    );
    shut.push(() => act(() => root.unmount()));
    const closed = () =>
      [...container.querySelectorAll<HTMLButtonElement>(".rollout-toggle")].filter(
        (button) => button.getAttribute("aria-expanded") !== "true",
      );
    for (let left = closed(); left.length; left = closed())
      for (const button of left) await act(async () => button.click());
    return container;
  };
});

afterAll(async () => {
  for (const unmount of shut) unmount();
  await page.happyDOM.close();
  for (const [key, descriptor] of saved)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
});

it("promises no merge on any row while a legal-only merge is paused", async () => {
  const f = r.rollout77e();
  for (const service of ["legal", "schema", "storage", "indexer", "search"]) r.approve(f, service);
  const h = r.rolloutHarness(f);
  try {
    const phaseId = h.startMerge();
    h.merged(phaseId, "legal", +r.readAt - 6 * 60_000);
    r.mergedWithoutRun(f, "legal", 5);
    h.store.operate("pause", { threadId: h.threadId, phaseId, confirmation: "" }, "You");
    expect(h.board().rows.some(({ reason }) => reason?.startsWith("merges after"))).toBe(true);
    const container = await draw(h);
    expect(container.textContent).not.toContain("merges after");
    expect(container.textContent).toContain("not merged · nothing is sent while paused");
  } finally {
    await h.close();
  }
});

it("shows legal merged by the app with its pull request and no Merge, before the read covers it", async () => {
  const f = r.rollout77e();
  r.approve(f, "legal");
  const h = r.rolloutHarness(f);
  try {
    r.legalMergedUnread(f, h);
    const container = await draw(h);
    const legal = container.querySelector('[aria-label$="legal, evidence"]')?.closest("tr");
    expect(legal?.textContent).toContain("merged · not read yet");
    expect(legal?.querySelector("a")?.getAttribute("href")).toBe(
      "https://github.com/Azure/osdu-spi-legal/pull/115",
    );
    expect(container.querySelector('[aria-label^="Merge legal"]')).toBeNull();
    expect(container.textContent).toContain("4 of 17");
    expect(container.textContent).not.toMatch(/of 16|1 not read/u);
  } finally {
    await h.close();
  }
});
