// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutPhaseView } from "@spi-code/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { RolloutStatusLine } from "./RolloutStatusLine.js";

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

const SHA = "3fa9c21".padEnd(40, "0");
const REVIEW = "https://github.com/danielscholl-osdu/schema/pull/9/files";
const phase = (
  status: RolloutPhaseView["status"],
  over: Partial<RolloutPhaseView> = {},
): RolloutPhaseView => ({
  commit: SHA,
  phaseId: "p1",
  chip: "Delivering",
  count: { green: 0, taking: 14, notRead: 0 },
  read: { each: "minute" },
  sidebar: "Delivering",
  ...(status ? { status } : {}),
  rows: {},
  ...over,
});
const line = (
  word: string,
  buttons: NonNullable<RolloutPhaseView["status"]>["buttons"],
  more: Partial<NonNullable<RolloutPhaseView["status"]>> = {},
) => ({ word, working: false, text: "words.", buttons, ...more });

const draw = (props: Partial<Parameters<typeof RolloutStatusLine>[0]>) => {
  const onStep = vi.fn();
  const onOpenLink = vi.fn();
  return mount(
    <RolloutStatusLine
      phase={undefined}
      covered={false}
      ask={undefined}
      onStep={onStep}
      onOpenLink={onOpenLink}
      {...props}
    />,
  ).then((container) => ({ container, onStep, onOpenLink }));
};
const buttons = (container: HTMLElement) =>
  [...container.querySelectorAll("button")].map((button) => button.textContent);

it.each([
  ["plan", line("Waiting on you", ["deliver"]), ["Start delivery…"]],
  [
    "delivering",
    line("Working", ["review", "pause"], { working: true, review: REVIEW }),
    ["Review next ›", "Pause"],
  ],
  [
    "reviews",
    line("Waiting on you", ["review", "merge", "end"], { review: REVIEW }),
    ["Review next ›", "Start merging…", "End rollout"],
  ],
  ["all approved", line("Waiting on you", ["merge", "end"]), ["Start merging…", "End rollout"]],
  ["merging", line("Working", ["pause"], { working: true }), ["Pause"]],
  ["paused by you", line("Paused", ["resume", "end"]), ["Resume", "End rollout"]],
  ["stopped", line("Paused", ["end"]), ["End rollout"]],
  ["held", line("Waiting on storage", ["end"]), ["End rollout"]],
  ["reconnecting", line("Reconnecting", ["pause"]), ["Pause"]],
  ["not read", line("Not read", []), []],
] as const)("offers the host's buttons and nothing else: %s", async (_, status, labels) => {
  const { container } = await draw({ phase: phase(status) });
  expect(buttons(container)).toEqual(labels);
  const main = labels.find((label) => !["Pause", "End rollout"].includes(label));
  expect(container.querySelector(".rollout-status-main")?.textContent).toBe(
    main === labels[0] ? main : undefined,
  );
  expect(container.querySelector("strong")?.textContent).toBe(status.word);
});

it("pulses its dot only while something is really running", async () => {
  const { container } = await draw({ phase: phase(line("Working", ["pause"], { working: true })) });
  expect(container.querySelector(".rollout-status-dot")?.hasAttribute("data-working")).toBe(true);
  const still = await draw({ phase: phase(line("Working", ["pause"])) });
  expect(still.container.querySelector(".rollout-status-dot")?.hasAttribute("data-working")).toBe(
    false,
  );
});

it("hides while a card needs the operator, and once the rollout is closed", async () => {
  const covered = await draw({ phase: phase(line("Paused", ["end"])), covered: true });
  expect(covered.container.innerHTML).toBe("");
  const done = await draw({ phase: phase(undefined, { chip: "Done" }) });
  expect(done.container.innerHTML).toBe("");
});

it("sends the verb with the phase, and opens GitHub for Review next without sending", async () => {
  const { container, onStep, onOpenLink } = await draw({
    phase: phase(line("Waiting on you", ["review", "merge", "end"], { review: REVIEW })),
  });
  const [review, merge, end] = container.querySelectorAll("button");
  await act(async () => review?.click());
  expect(onOpenLink).toHaveBeenCalledWith(REVIEW);
  expect(onStep).not.toHaveBeenCalled();
  await act(async () => merge?.click());
  await act(async () => end?.click());
  expect(onStep.mock.calls).toEqual([
    ["merge", "p1"],
    ["end", "p1"],
  ]);
});

it("holds its buttons while a verb is in flight, and announces a refusal under them", async () => {
  const status = line("Paused", ["resume", "end"]);
  const props = { phase: phase(status), ask: { state: "deciding", request: "r1" } } as const;
  const { container } = await draw(props);
  expect([...container.querySelectorAll("button")].every((b) => b.disabled)).toBe(true);
  const live = container.querySelector('[role="status"]');
  expect(live?.textContent).toBe("");
  const again = await draw({ ...props, ask: { state: "refused", reason: "A stop remains." } });
  const said = again.container.querySelector('[role="status"]');
  expect(said?.textContent).toBe("A stop remains.");
  const end = [...again.container.querySelectorAll("button")].at(-1);
  expect(
    end && said && end.compareDocumentPosition(said) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it("ends with the next sync's clock time", async () => {
  const at = new Date(2026, 10, 18, 2, 0).toISOString();
  const { container } = await draw({ phase: phase(line("Working", ["pause"], { sync: at })) });
  expect(container.textContent).toContain("words · next sync 02:00.");
  expect(container.querySelector(".rollout-status-sync")?.textContent).toBe("next sync 02:00");
});

it("sets the line's word apart from its words with a dot", async () => {
  const { container } = await draw({ phase: phase(line("Waiting on you", ["merge", "end"])) });
  const parts = [...(container.querySelector(".rollout-status-words")?.children ?? [])];
  expect(parts.map((part) => part.textContent)).toEqual(["", "Waiting on you", "·", "words."]);
});
