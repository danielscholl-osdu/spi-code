// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stubActEnvironment } from "../test-utils/harness.js";
import { Approvals } from "./Approvals.js";
import { fixtureCall, fixtureThread, longThread } from "./fixture.test-helper.js";
import { RolloutBoard } from "./RolloutBoard.js";
import { ThreadView } from "./ThreadView.js";
import type { ThreadViewProps } from "./types.js";
import { ROW_BUDGET } from "./VirtualList.js";

let root: Root;
let host: HTMLDivElement;
let restoreAct: () => void;

beforeEach(() => {
  restoreAct = stubActEnvironment();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreAct();
});

function render(props: ThreadViewProps) {
  act(() => root.render(<ThreadView {...props} />));
}

const all = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)];
const button = (name: string | RegExp) => {
  const found = all("button").find((b) =>
    typeof name === "string"
      ? (b.getAttribute("aria-label") ?? b.textContent) === name
      : name.test(b.getAttribute("aria-label") ?? b.textContent ?? ""),
  );
  if (!found) throw new Error(`no button ${name}`);
  return found;
};
const click = (element: HTMLElement) => act(() => element.click());

it("renders a waiting merge's shared hold reason once", () => {
  const reason = "merges paused: schema stopped on main";
  const repo = "Azure/osdu-spi-legal";
  act(() =>
    root.render(
      <RolloutBoard
        board={{
          target: "a".repeat(40),
          laneRoom: "no lane cap set",
          rows: [
            {
              service: "legal",
              repo,
              group: "Running",
              reason,
              card: {
                id: "card",
                threadId: "thread",
                tool: "merge_pr",
                tier: "change",
                state: "waiting",
                target: { repo, label: "Merge legal" },
                args: { number: 1 },
                bindings: [],
                outcome: { reason },
              },
            },
          ],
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
  expect(host.querySelector("tbody")?.textContent?.split(reason)).toHaveLength(2);
});

function type(text: string) {
  const area = host.querySelector("textarea");
  if (!area) throw new Error("no composer");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(area, text);
    area.setSelectionRange(text.length, text.length);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("streams an assistant message, then settles it", () => {
  render(fixtureThread());
  const streaming = all("article[aria-busy='true']");
  expect(streaming).toHaveLength(1);
  expect(streaming[0]?.textContent).toContain("The first module");

  const entries = fixtureThread().entries.map((entry) =>
    entry.id === "a2" && entry.kind === "assistant"
      ? { ...entry, text: `${entry.text} passed.`, streaming: false }
      : entry,
  );
  render(fixtureThread({ entries, running: false }));
  expect(all("article[aria-busy='true']")).toHaveLength(0);
  expect(host.textContent).toContain("The first module passed.");
  expect(all("[role='log'][aria-busy='true']")).toHaveLength(0);
});

it("opens a step to what it found, and to the raw call only when asked", () => {
  render(fixtureThread());
  const step = all(".thread-step").find(({ dataset }) => dataset.status === "failed");
  const line = step?.querySelector("button");
  if (!step || !line) throw new Error("no failed step");
  expect(line.textContent).toContain("Failed");
  click(line);
  expect(step.textContent).toContain("The run's logs have expired");
  expect(step.textContent).not.toContain("HTTP 410");
  click(button("Raw result"));
  expect(step.querySelector("pre")?.textContent).toBe(
    'spi_run_log {"run":9812}\n\nHTTP 410: logs expired',
  );
});

it("takes back a message Copilot has not read, with its words to edit or without", () => {
  const onCancel = vi.fn();
  const waiting = { kind: "user", id: "u2", text: "Skip the tests", waits: "step" } as const;
  render(fixtureThread({ entries: [...fixtureThread().entries, waiting], rows: { onCancel } }));
  click(button("Edit"));
  click(button("Cancel"));
  expect(onCancel.mock.calls).toEqual([["u2", "Skip the tests"], ["u2"]]);
});

it("shows an edit's exact path and diff, and passes each decision once", () => {
  const onDecideEdit = vi.fn();
  const approval = {
    kind: "approval",
    id: "a1",
    approvalId: "a1",
    turnId: "u1",
    requestKind: "write",
    status: "pending",
    detail: "/repo/src.ts",
    path: "/repo/src.ts",
    diff: "--- a/src.ts\n+++ b/src.ts\n@@\n-old\n+new",
  } as const;
  act(() =>
    root.render(
      <Approvals
        cards={[]}
        edits={[approval]}
        onDecide={vi.fn()}
        onDecideEdit={onDecideEdit}
        onOpenLink={vi.fn()}
      />,
    ),
  );
  expect(host.textContent).toContain("/repo/src.ts");
  click(button("Show the change"));
  expect(host.querySelector("pre")?.textContent).toBe(approval.diff);
  click(button("Apply edit"));
  click(button("Decline"));
  expect(onDecideEdit.mock.calls).toEqual([
    [approval, true],
    [approval, false],
  ]);
});

it("words a confined report as information on the same status line as a refusal", () => {
  const visible =
    "Copilot is confined. File names, sizes and timestamps across the drive are visible to Copilot; their contents are not.";
  const refusal = "Copilot is unconfined. The sandbox preflight failed.";
  render(
    fixtureThread({
      running: false,
      entries: [
        { kind: "sandbox", id: "s1", message: visible, report: "confined" },
        { kind: "sandbox", id: "s2", message: refusal },
      ],
    }),
  );
  const lines = all(".thread-sandbox[role='status']");
  expect(lines.map((line) => [line.textContent, line.dataset.report])).toEqual([
    [visible, "confined"],
    [refusal, undefined],
  ]);
});

it("draws a timed SPI Code note between Copilot replies", () => {
  const at = Date.parse("2026-12-20T17:10:00Z");
  render(
    fixtureThread({
      entries: [
        { kind: "assistant", id: "a1", turnId: "t1", text: "The first batch is in." },
        {
          kind: "host",
          id: "host-2",
          noteKind: "progress",
          at,
          text: "Merged partition #274, alone.",
        },
        { kind: "assistant", id: "a2", turnId: "t2", text: "I am reading the next run." },
      ],
      running: false,
    }),
  );
  const lines = all(".thread-host-note");
  expect(lines).toHaveLength(1);
  expect(lines[0]?.getAttribute("data-kind")).toBe("progress");
  expect(lines[0]?.querySelector("time")?.textContent).toMatch(/\d{2}:\d{2}/);
  expect(lines[0]?.querySelector("time")?.dateTime).toBe(new Date(at).toISOString());
  expect(lines[0]?.textContent).toContain("SPI Code");
  expect(lines[0]?.textContent).toContain("Merged partition #274, alone.");
  expect(
    all(".thread-row article, .thread-row .thread-host-note").map((row) => row.className),
  ).toEqual(["thread-assistant", "thread-host-note", "thread-assistant"]);
});

it("mounts a 2,000-row thread and a running turn of 2,000 steps under the row budget, at its end", () => {
  render(fixtureThread({ entries: longThread(2000), running: false }));
  const rows = all(".thread-row");
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.length).toBeLessThanOrEqual(ROW_BUDGET);
  expect(host.textContent).toContain("Answer 1999");
  expect(host.textContent).not.toContain("Question 0");

  const steps = Array.from({ length: 2000 }, (_, i) => fixtureCall(`c${i}`, `Step ${i}`));
  const turn = fixtureThread().entries[1];
  if (!turn) throw new Error("no turn");
  render(fixtureThread({ entries: [...longThread(2000), turn, ...steps] }));
  expect(all(".thread-step").length).toBeGreaterThan(0);
  expect(all(".thread-row").length).toBeLessThanOrEqual(ROW_BUDGET);
  expect(host.textContent).toContain("Step 1999");
});

it("renders a heading split by a Unicode line separator", () => {
  render(
    fixtureThread({
      running: false,
      entries: [
        { kind: "assistant", id: "a", turnId: "t1", text: "## Result\u2028All passed.\u2029- one" },
      ],
    }),
  );
  expect(host.querySelector(".thread-md-h")?.textContent).toBe("Result");
  expect(host.querySelector(".thread-md p:not(.thread-md-h)")?.textContent).toBe("All passed.");
  expect(all(".thread-md li").map((li) => li.textContent)).toEqual(["one"]);
});

it("lists pages after @, from + too, and hands the chosen one over without its words", () => {
  const onAddPlace = vi.fn();
  const onSend = vi.fn();
  render(fixtureThread({ onAddPlace, onSend, running: false }));
  const pages = () => all("ul[aria-label='Pages'] button").map((page) => page.textContent);
  type("Compare with @par");
  expect(pages()).toEqual(["partition"]);
  click(button("partition"));
  expect(pages()).toEqual([]);
  expect(host.querySelector("textarea")?.value).toBe("Compare with ");
  expect(onAddPlace).toHaveBeenCalledWith({ id: "partition", label: "partition" });
  click(button("Add context"));
  expect(pages()).toHaveLength(fixtureThread().places.length);
  type("Compare with ");
  click(button("Send"));
  expect(onSend).toHaveBeenCalledWith({
    text: "Compare with",
    words: "Compare with ",
    chipOnly: false,
  });
});

it("steers a running turn on ↵, and holds the message for the next turn on ⌥↵", () => {
  const onSend = vi.fn();
  const enter = (altKey: boolean) =>
    act(() => {
      host
        .querySelector("textarea")
        ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey, bubbles: true }));
    });
  render(fixtureThread({ onSend }));
  type("Skip the tests");
  enter(false);
  type("Then open it");
  enter(true);
  render(fixtureThread({ onSend, asking: true }));
  type("Not yet");
  enter(false);
  expect(onSend.mock.calls.map(([sent]) => [sent.text, sent.mode])).toEqual([
    ["Skip the tests", "steer"],
    ["Then open it", "next"],
    ["Not yet", undefined],
  ]);
});
