// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  parseMessage,
  type RolloutPage,
  type RolloutPageCommand,
  type ViewSnapshot,
} from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import current from "../../../../fixtures/watch/snapshot-1106.json?raw";
import { watchStore } from "../store/watch.js";
import { installSpi } from "../test-utils/harness.js";
import RolloutPlace from "./RolloutPlace.js";
import { rolloutRow } from "./row.js";
import { rolloutState, type StateName } from "./states.test-helper.js";

const body: ViewSnapshot = JSON.parse(current);
const previous = watchStore.getState();
let harness: ReturnType<typeof installSpi>;
let container: HTMLElement;
let root: Root;
let sent: RolloutPageCommand[];
/** What the host reads of a message the page posts. */
const heard = (input: unknown) => {
  const parsed = parseMessage(input);
  if (!parsed.ok || parsed.message.type !== "rollout.command") throw new Error("Not a press");
  sent.push(parsed.message.payload);
};

beforeEach(async () => {
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  sent = [];
  harness = installSpi({ postMessage: heard });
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
const touch = (type: string, pointerId: number, clientX: number) =>
  act(async () => {
    $(".rp-slide").dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerId,
        pointerType: "touch",
        clientX,
        button: 0,
      }),
    );
  });
const facts = () =>
  [...container.querySelectorAll(".rp-fact")].map((fact) =>
    [...fact.children].map(({ textContent }) => textContent).join(" "),
  );
/** The forks each approval sent so far was for. */
const approved = () =>
  sent.map((command) =>
    command.type === "approve" ? command.pulls.map(({ repo }) => repo.slice(15)) : command.type,
  );
/** Approve some, once indexer's checks have passed too. */
function sixth() {
  const { bars } = rolloutState("Approve some").page;
  const { bars: later } = rolloutState("Approve all").page;
  const ready = bars.map((bar, index) => (index === 5 ? (later[5] ?? bar) : bar));
  const services = ready.flatMap(({ state, service }) => (state === "to-approve" ? service : []));
  const approve = { label: "Approve and merge 6", services };
  return { bars: ready, selected: services, approve };
}
/** Approve some, once storage has failed. */
function storageFailed() {
  const { headline, bars } = rolloutState("Failed").page;
  const failed = bars.find(({ service }) => service === "storage");
  const change = rolloutState("Approve some").page.bars.map((bar) =>
    failed && bar.service === "storage" ? failed : bar,
  );
  return { headline, bars: change, selected: ["storage"] };
}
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

it("says Auto stopped after a click turned it on and the pointer left", async () => {
  await read("Resting");
  const auto = () => $(".rp-auto");
  await pointer("pointerover", auto());
  await act(async () => auto().focus());
  await click(auto());
  await read("Merging");
  await pointer("pointerout", auto());
  await read("Auto stopped");
  expect(auto().textContent).toBe("Auto stopped");
});

const FIVE = ["partition", "entitlements", "legal", "schema", "file"];

it.each([
  ["a sixth fork is ready", sixth],
  ["storage failed", storageFailed],
])("keeps the bars, the facts, the count and the pulls one set when %s", async (_, change) => {
  for (const by of ["pointer", "focus"]) {
    sent = [];
    await read("Approve some");
    if (by === "pointer") await pointer("pointerover", $(".rp-slide"));
    else await act(async () => $(".rp-slide").focus());
    await read("Approve some", change());
    expect(area(), by).toBe("Approve and merge 5");
    expect(selected(), by).toEqual(FIVE);
    expect(facts()[0], by).toBe("Selected 5 forks");
    if (by === "pointer") await slide(190);
    else await key("Enter");
    expect(approved(), by).toEqual([FIVE]);
    await pointer("pointerover", document.body);
    await act(async () => (document.activeElement as HTMLElement).blur());
    expect(selected(), by).toEqual(change().selected);
  }
});

it("sends what was on screen as the slide began, and marks nothing else until it ends", async () => {
  await read("Approve some");
  const { page } = rolloutState("Approve some");
  await pointer("pointerdown", $(".rp-slide"), 100);
  const later = sixth();
  const moved = later.bars.map((bar) => ({
    ...bar,
    ...(bar.pr ? { pr: { ...bar.pr, head: "b".repeat(40) } } : {}),
    ...(bar.change ? { change: { ...bar.change, files: 99 } } : {}),
  }));
  const before = facts();
  await read("Approve some", { ...later, bars: moved });
  await key("Escape");
  expect(selected()).toEqual(FIVE);
  expect(area()).toBe("Approve and merge 5");
  expect(facts()).toEqual(before);
  await pointer("pointermove", $(".rp-slide"), 290);
  await pointer("pointerup", $(".rp-slide"), 290);
  expect(sent).toEqual([
    {
      type: "approve",
      target: page.target.sha,
      pulls: page.bars
        .filter(({ service }) => FIVE.includes(service))
        .map(({ repo, pr }) => ({ repo, number: pr?.number, head: pr?.head })),
    },
  ]);
  await read("Approve some", { ...later, ...undoFor(8000) });
  expect(selected()).toEqual(FIVE);
  await read("Approve some", { ...later, approving: { done: 3, total: 5 } });
  expect(selected()).toEqual(FIVE);
  await read("Approve some", later);
  expect(selected()).toHaveLength(6);
});

it("follows a held fork's new head until the slide begins", async () => {
  await read("Approve some");
  await click(bar("legal"));
  await pointer("pointerover", $(".rp-slide"));
  const head = "b".repeat(40);
  const bars = rolloutState("Approve some").page.bars.map((bar) =>
    bar.pr && bar.service === "legal" ? { ...bar, pr: { ...bar.pr, head } } : bar,
  );
  await read("Approve some", { bars });
  await slide(190);
  expect(sent).toMatchObject([{ type: "approve", pulls: [{ head }] }]);
});

/** Approve some, once legal has a new head that is not exactly the template. */
function legalDifferent() {
  const services = FIVE.filter((service) => service !== "legal");
  const bars = rolloutState("Approve some").page.bars.map((bar) =>
    bar.service === "legal" && bar.pr
      ? {
          ...bar,
          pr: { ...bar.pr, head: "c".repeat(40) },
          state: "different" as const,
          word: "Different",
          press: { verb: "open" as const, url: bar.pr.url, label: "Open PR ↗" },
        }
      : bar,
  );
  return { bars, selected: services, approve: { label: "Approve and merge 4", services } };
}

it.each(["pointer", "focus"])(
  "gives up an approval held by the %s for core's offer now, once a head in it is not to approve",
  async (by) => {
    await read("Approve some");
    if (by === "pointer") await pointer("pointerover", $(".rp-slide"));
    else await act(async () => $(".rp-slide").focus());
    const change = legalDifferent();
    await read("Approve some", change);
    expect(area()).toBe("Approve and merge 4");
    expect(selected()).toEqual(change.selected);
    expect(facts()[0]).toBe("Selected 4 forks");
    if (by === "pointer") await slide(190);
    else await key("Enter");
    expect(approved()).toEqual([change.selected]);
  },
);

it("keeps a slide's own heads when one stops being up for approval before it ends", async () => {
  await read("Approve some");
  await pointer("pointerdown", $(".rp-slide"), 100);
  await read("Approve some", legalDifferent());
  expect(area()).toBe("Approve and merge 5");
  expect(selected()).toEqual(FIVE);
  await pointer("pointermove", $(".rp-slide"), 290);
  await pointer("pointerup", $(".rp-slide"), 290);
  expect(approved()).toEqual([FIVE]);
  expect(JSON.stringify(sent)).not.toContain("c".repeat(40));
});

/** Approve all, once storage's checks have failed. */
function storageFails() {
  const { page } = rolloutState("Approve all");
  const failed = rolloutState("Auto stopped").page.bars.find(
    ({ service }) => service === "storage",
  );
  const services = page.selected.filter((service) => service !== "storage");
  return {
    headline: { text: "storage failed", icon: "failed" as const, tone: "error" as const },
    selected: ["storage"],
    bars: page.bars.map((bar) => (failed && bar.service === "storage" ? failed : bar)),
    approve: { label: "Approve and merge 22", services },
  };
}

it.each([
  ["pointer", "all", "Re-run storage"],
  ["focus", "all", "Re-run storage"],
  ["pointer", "storage", "Re-run"],
  ["focus", "storage", "Re-run"],
])(
  "keeps a Re-run off where an approval was held by the %s for %s, until it has left",
  async (by, forks, words) => {
    await read("Approve all");
    if (forks === "storage") await click(bar("storage"));
    if (by === "pointer") await pointer("pointerover", $(".rp-slide"));
    else await act(async () => $(".rp-slide").focus());
    if (forks === "all") await read("Auto stopped");
    else await read("Approve all", storageFails());
    const rerun = () => $("[data-rollout-act=press]") as HTMLButtonElement;
    expect(area()).toContain(words);
    expect(selected()).toEqual(["storage"]);
    if (by === "pointer") {
      expect(rerun().disabled).toBe(true);
      await click(rerun());
      // Chromium's own answer to a press on a button that is off.
      await act(async () => $(".rp-act").focus());
      await read("Auto stopped");
      await click(rerun());
      await key("Escape");
      await click(rerun());
    } else {
      expect(document.activeElement?.id).toBe("rollout-bar-storage");
      await key("Enter");
    }
    expect(sent).toEqual([]);
    await pointer("pointerover", document.body);
    expect(rerun().disabled).toBe(false);
    if (by === "pointer") await pointer("pointerover", rerun());
    else await act(async () => rerun().focus());
    await click(rerun(), by === "pointer" ? 1 : 0);
    expect(sent).toMatchObject([{ type: "rerun", repo: "Azure/osdu-spi-storage" }]);
  },
);

it("forgets a press from the keyboard whose Undo never came, once the focus leaves", async () => {
  await read("Approve all");
  await act(async () => $(".rp-slide").focus());
  await key("Enter");
  expect(document.activeElement).toBe($(".rp-act"));
  await act(async () => (document.activeElement as HTMLElement).blur());
  await pointer("pointerover", $(".rp-slide"));
  await read("Auto stopped");
  await act(async () => $(".rp-act").focus());
  await pointer("pointerover", document.body);
  expect(($("[data-rollout-act=press]") as HTMLButtonElement).disabled).toBe(false);
});

it("keeps an approval off under the pointer when it takes in a fork the held one had not", async () => {
  await read("Approve some");
  await pointer("pointerover", $(".rp-slide"));
  const { bars, approve } = sixth();
  const { bars: without } = legalDifferent();
  const legal = without.find(({ service }) => service === "legal");
  const services = approve.services.filter((service) => service !== "legal");
  const change = {
    bars: bars.map((bar) => (legal && bar.service === "legal" ? legal : bar)),
    selected: services,
    approve: { label: "Approve and merge 5", services },
  };
  await read("Approve some", change);
  expect(area()).toBe("Approve and merge 5");
  expect(selected()).toEqual(services);
  expect(container.querySelector(".rp-slide")).toBeNull();
  expect(($("[data-rollout-act=press]") as HTMLButtonElement).disabled).toBe(true);
  await pointer("pointerover", document.body);
  await slide(190);
  expect(approved()).toEqual([services]);
});

it("keeps what replaces a slide off when it ends short, until the pointer has left", async () => {
  await read("Approve all");
  await pointer("pointerover", $(".rp-slide"));
  await pointer("pointerdown", $(".rp-slide"), 100);
  await read("Auto stopped");
  expect(area()).toBe("Approve and merge 23");
  await pointer("pointerup", $(".rp-slide"), 100);
  expect(($("[data-rollout-act=press]") as HTMLButtonElement).disabled).toBe(true);
  await pointer("pointerover", document.body);
  expect(($("[data-rollout-act=press]") as HTMLButtonElement).disabled).toBe(false);
});

it.each(["pointer", "focus"])(
  "offers no approval held by the %s once the nightly sync begins",
  async (by) => {
    await read("Taken out");
    if (by === "pointer") await pointer("pointerover", $(".rp-slide"));
    else await act(async () => $(".rp-slide").focus());
    await read("Nightly");
    expect(area()).toBe("");
    expect(selected()).toEqual([]);
    await key("Enter");
    expect(sent).toEqual([]);
  },
);

it.each(["pointer", "focus"])(
  "shows Undo and the approving count at once over a control held by the %s, which goes",
  async (by) => {
    await read("By hand");
    if (by === "pointer") await pointer("pointerover", $(".rp-slide"));
    else await act(async () => $(".rp-slide").focus());
    const undo = { label: "Start Auto", until: new Date(Date.now() + 8000).toISOString() };
    await read("By hand", { undo });
    expect(area()).toBe("Start AutoUndo 8");
    await read("By hand", { auto: { on: true }, undo });
    expect(area()).toBe("Start AutoUndo 8");
    await read("By hand", { approving: { done: 0, total: 5 } });
    expect(area()).toBe("Approving 0 of 5");
  },
);

it("drops a held approval once Auto changes what it does, or nothing can be sent", async () => {
  await read("By hand");
  await pointer("pointerover", $(".rp-slide"));
  await read("Approve some");
  expect(area()).toBe("");
  await pointer("pointerover", document.body);
  expect(area()).toBe("Approve and merge 5");
  await pointer("pointerover", $(".rp-slide"));
  await read("Approve some", { sends: false });
  expect(area()).toBe("");
});

it("keeps the Auto switch's words while the pointer or the focus is on it, and does what they say", async () => {
  await read("Auto stopped");
  const auto = $(".rp-auto");
  await act(async () => auto.focus());
  await pointer("pointerover", auto);
  await read("Merging");
  await pointer("pointerout", auto);
  expect(auto.textContent).toBe("Auto stopped");
  await click(auto, 0);
  expect(sent).toMatchObject([{ type: "auto", on: true }]);
  await act(async () => auto.blur());
  expect(auto.textContent).toBe("Auto");
  await click(auto);
  expect(sent[1]).toMatchObject({ type: "auto", on: false });
});

it("gives a slide to the finger that began it, and none to a cancel or a lost capture", async () => {
  await read("Approve some");
  // Two that hardly move, the second where the first would have to start.
  await touch("pointerdown", 1, 290);
  await touch("pointerdown", 2, 100);
  await touch("pointermove", 1, 289);
  await touch("pointerup", 1, 289);
  await touch("pointerup", 2, 100);
  // A tap while the first is across, which then goes back.
  await touch("pointerdown", 1, 100);
  await touch("pointermove", 1, 290);
  await touch("pointerdown", 2, 285);
  await touch("pointerup", 2, 285);
  await touch("pointermove", 1, 104);
  await touch("pointerup", 1, 104);
  for (const lost of ["pointercancel", "lostpointercapture"]) {
    await touch("pointerdown", 1, 100);
    await touch("pointermove", 1, 290);
    await touch(lost, 1, 290);
    await touch("pointerup", 1, 290);
  }
  expect(sent).toEqual([]);
  await touch("pointerdown", 3, 100);
  await touch("pointerdown", 4, 285);
  await touch("pointermove", 3, 290);
  await touch("pointerup", 3, 290);
  expect(approved()).toEqual([FIVE]);
});

it("approves on a click that no pointer made, as Enter does", async () => {
  await read("Approve some");
  await click($(".rp-slide"), 0);
  expect(approved()).toEqual([FIVE]);
});

it("moves the focus to the control Escape brings, or to a bar when it brings none", async () => {
  await read("Approve some");
  await click(bar("legal"));
  await act(async () => $(".rp-slide").focus());
  await key("Escape");
  expect(area()).toBe("Approve and merge 5");
  expect(document.activeElement).toBe($(".rp-slide"));
  await read("Failed", { bars: storageFailed().bars });
  await act(async () => (document.activeElement as HTMLElement).blur());
  await click(bar("legal"));
  await act(async () => $(".rp-slide").focus());
  await key("Escape");
  expect(area()).toBe("Re-run after indexer");
  expect(document.activeElement).toBe(bar("storage"));
});

it("says each of core's facts once, and shares one only when its words and its link are the same", async () => {
  type World = {
    held: { sends: []; sender?: { sends: boolean } };
    pull(service: string, options?: { number: number }): void;
    page(): RolloutPage;
  };
  const path = "../../../../packages/core/test/rollout-page-world.js";
  const core: { World: new () => World } = await import(/* @vite-ignore */ path);
  const world = new core.World();
  world.held.sender = { sends: true };
  world.pull("legal", { number: 31 });
  world.pull("storage", { number: 31 });
  await read("Approve some", world.page());
  expect(facts()).toEqual(["Selected 2 forks", "Change 1 file −1 +2", "Checks Passed"]);
  await click(bar("legal"));
  expect(facts()).toEqual(["Fork legal", "PR #31↗", "Change 1 file −1 +2", "Checks Passed"]);
  expect($(".rp-fact .kit-link").getAttribute("href")).toBe(
    "https://github.com/Azure/osdu-spi-legal/pull/31",
  );
  await slide(190);
  expect(approved()).toEqual([["legal"]]);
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
