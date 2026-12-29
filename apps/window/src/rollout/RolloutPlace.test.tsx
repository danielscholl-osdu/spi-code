// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutPage, RolloutPageCommand, ViewSnapshot } from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import current from "../../../../fixtures/watch/snapshot-1106.json?raw";
import { watchStore } from "../store/watch.js";
import { installSpi } from "../test-utils/harness.js";
import { ROLLOUT_COMMAND_EVENT } from "./command.js";
import RolloutPlace from "./RolloutPlace.js";
import { rolloutRow } from "./row.js";
import { rolloutState, type StateName } from "./states.test-helper.js";

const body: ViewSnapshot = JSON.parse(current);
const previous = watchStore.getState();
let harness: ReturnType<typeof installSpi>;
let container: HTMLElement;
let root: Root;
let sent: RolloutPageCommand[];
const heard = (event: Event) => sent.push((event as CustomEvent<RolloutPageCommand>).detail);

beforeEach(async () => {
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  sent = [];
  window.addEventListener(ROLLOUT_COMMAND_EVENT, heard);
  harness = installSpi();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.className === "rp-slide" ? 236 : 36;
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.removeEventListener(ROLLOUT_COMMAND_EVENT, heard);
  watchStore.setState(previous, true);
  harness.restore();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A read arrives. */
async function read(name: StateName, change: Partial<RolloutPage> = {}) {
  const { now, page } = rolloutState(name);
  vi.setSystemTime(now);
  await act(async () => {
    const rolloutPage = { ...page, ...change };
    watchStore.setState({ snapshot: { cursor: 1, body: { ...body, rolloutPage } } });
    root.render(<RolloutPlace />);
  });
}
const undoFor = (ms: number) => ({
  undo: { label: "Approve and merge 5", until: new Date(Date.now() + ms).toISOString() },
});
const $ = (selector: string) => {
  const found = container.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`Not drawn: ${selector}`);
  return found;
};
const bar = (service: string) => $(`#rollout-bar-${service}`);
const area = () => $(".rp-act").textContent;
const selected = () =>
  [...container.querySelectorAll('.rp-bar[aria-pressed="true"]')].map(({ id }) => id.slice(12));
const click = (element: HTMLElement, detail = 1) =>
  act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
  });
const key = (name: string) =>
  act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
    );
  });
const pointer = (type: string, element: Element, clientX = 0) =>
  act(async () => {
    element.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, button: 0 }));
  });
async function slide(by: number) {
  const handle = $(".rp-slide");
  await pointer("pointerdown", handle, 100);
  await pointer("pointermove", handle, 100 + by);
  await pointer("pointerup", handle, 100 + by);
}

it("approves on a slide most of the way across or on Enter, never on a click", async () => {
  await read("Approve some");
  await slide(0);
  await click($(".rp-slide"));
  await slide(120);
  expect(sent).toEqual([]);
  await slide(190);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ type: "approve", pulls: { length: 5 } });
  await read("Approve all");
  await act(async () => $(".rp-slide").focus());
  await key("Enter");
  expect(sent[1]).toMatchObject({ type: "approve", pulls: { length: 23 } });
});

it("counts down an Undo in the same spot, which sends undo and then goes", async () => {
  await read("Approve some");
  await read("Approve some", undoFor(8000));
  expect(area()).toBe("Approve and merge 5Undo 8");
  await act(async () => vi.advanceTimersByTime(3000));
  expect(area()).toBe("Approve and merge 5Undo 5");
  await click($("[data-rollout-act=undo]"));
  expect(sent).toEqual([{ type: "undo" }]);
  await act(async () => vi.advanceTimersByTime(6000));
  expect(container.querySelector("[data-rollout-act=undo]")).toBeNull();
});

it("keeps the button under the pointer through a read, and follows once the pointer leaves", async () => {
  await read("Auto stopped");
  await pointer("pointerover", $("[data-rollout-act=press]"));
  await read("Approve some");
  expect(area()).toBe("Re-run storage");
  await pointer("pointerover", $(".rp-lead"));
  expect(area()).toBe("Approve and merge 5");
});

it("offers no new button under the pointer after a press, and lets go when it leaves", async () => {
  await read("Auto stopped");
  await pointer("pointerover", $("[data-rollout-act=press]"));
  await click($("[data-rollout-act=press]"));
  expect(sent).toHaveLength(1);
  await read("Approve some");
  expect(area()).toBe("");
  await read("Approve some", undoFor(8000));
  expect(area()).toBe("Approve and merge 5Undo 8");
  await read("Approve some");
  expect(area()).toBe("");
  await pointer("pointerover", document.body);
  expect(area()).toBe("Approve and merge 5");
});

it("moves the keyboard from the slide to Undo, then to the first selected bar", async () => {
  await read("Approve some");
  await act(async () => $(".rp-slide").focus());
  await key("Enter");
  await read("Approve some", undoFor(8000));
  expect(document.activeElement).toBe($("[data-rollout-act=undo]"));
  await read("Approve some");
  expect(document.activeElement).toBe(bar("partition"));
});

it("follows the headline until a person selects, then no read changes it, and Escape goes back", async () => {
  await read("Failed");
  expect(selected()).toEqual(["storage"]);
  await read("Blocked");
  expect(selected()).toEqual(["service-24"]);
  await click(bar("legal"));
  await read("Failed");
  expect(selected()).toEqual(["legal"]);
  expect($(".rp-strip").textContent).toContain("Forklegal");
  await key("Escape");
  expect(selected()).toEqual(["storage"]);
  await click($(".rp-count:nth-child(3)"));
  expect(selected()).toHaveLength(13);
  expect($(".rp-strip").textContent).toContain("Selected13 forks");
});

it("steps through the forks with the arrow keys and names each, as the pointer does", async () => {
  await read("Merging");
  expect(container.querySelectorAll('.rp-bar[tabindex="0"]')).toHaveLength(1);
  await act(async () => bar("partition").focus());
  await key("ArrowRight");
  expect(document.activeElement).toBe(bar("entitlements"));
  expect($(".rp-tip").textContent).toBe("entitlements · Done");
  await key("End");
  expect($(".rp-tip").textContent).toBe("service-24 · Approved");
  await key("ArrowRight");
  expect(document.activeElement).toBe(bar("partition"));
  expect(selected()).toEqual([]);
});

it("turns Auto off, carries a stopped one on, and hides the switch on a page that cannot send", async () => {
  await read("Merging");
  expect($(".rp-auto").getAttribute("aria-checked")).toBe("true");
  await click($(".rp-auto"));
  await read("Auto stopped");
  expect($(".rp-auto").textContent).toBe("Auto stopped");
  await click($(".rp-auto"));
  await read("Resting");
  await click($(".rp-auto"));
  expect(sent.map((command) => command.type === "auto" && command.on)).toEqual([false, true, true]);
  await read("Merging", { sends: false });
  expect(container.querySelector(".rp-auto")).toBeNull();
});

it("lists all activity with nothing selected, and one fork's own when it alone is", async () => {
  await read("Merging");
  const all = rolloutState("Merging").page.activity;
  expect(container.querySelectorAll(".rp-line")).toHaveLength(all.length);
  await click(bar("legal"));
  expect(container.querySelectorAll(".rp-line")).toHaveLength(
    all.filter(({ services }) => services.includes("legal")).length,
  );
  await key("Escape");
  const sentAt = (hours: number, service: string) => ({
    at: new Date(Date.now() - hours * 60 * 60_000).toISOString(),
    kind: "Sent" as const,
    services: [service],
  });
  const activity = [sentAt(0, "legal"), sentAt(50, "file"), sentAt(50, "unit")];
  await read("Merging", { activity });
  expect(container.querySelector(".rp-day")?.textContent).toBe("Today");
  expect(container.querySelectorAll(".rp-day + .rp-line")).toHaveLength(2);
});

it("says nothing it has not read: no count, no states and no times before the first read", async () => {
  await read("Opening");
  expect(container.querySelector(".rp-head p, .rp-count, .rp-time, .rp-activity")).toBeNull();
  await act(async () => watchStore.setState({ snapshot: { cursor: 2, body } }));
  expect(container.textContent).toContain("Rollout not read");
});

it("keeps the sidebar row a day past the end", () => {
  const { now, page } = rolloutState("Done");
  const ended = Date.parse(page.time.finish ?? "");
  const day = 24 * 60 * 60_000;
  expect(rolloutRow(page, now)).toBe("24 of 24 done");
  expect(rolloutRow(page, ended + day)).toBe("24 of 24 done");
  expect(rolloutRow(page, ended + day + 1)).toBeUndefined();
  const failed = rolloutState("Failed");
  expect(rolloutRow(failed.page, failed.now + 9 * day)).toBe("13 of 24 done");
  expect(rolloutRow(rolloutState("Opening").page, now)).toBe("Not read");
  expect(rolloutRow(undefined, now)).toBeUndefined();
});
