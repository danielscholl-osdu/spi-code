// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PROTOCOL_VERSION } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import briefing from "../../../../../fixtures/rib-59d6895/oracle/briefing.json?raw";
import consoleHtml from "../../../../../fixtures/rib-59d6895/oracle/console.html?raw";
import placement from "../../../../../fixtures/rib-59d6895/oracle/environment-place.json?raw";
import releases from "../../../../../fixtures/rib-59d6895/oracle/releases.json?raw";
import recorded from "../../../../../fixtures/watch/snapshot-1106.json?raw";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { openSelection, setOpenSelection } from "../../app/navigation.js";
import {
  expectEvidenceMarks,
  expectNoEvidenceMarks,
} from "../../components/evidence/marks.test-helper.js";
import { mixedSnapshot, testSnapshot } from "../../store/test-snapshot.js";
import { createWatchStore } from "../../store/watch.js";
import { watchFixtureText } from "../../test-utils/watch-fixtures.test-helper.js";
import Today from "../today/index.js";
import { eventWhen, hourTicks, place } from "./timeline.js";

const mixed = watchFixtureText("snapshot-mixed-59d6895.json", readFixture);

const recordedSnapshot = mixedSnapshot(recorded);
const snapshot = testSnapshot(briefing, releases);
// The rib's oracle has no app words; the place draws core's, so it borrows the recorded ones.
snapshot.briefing.environment.words = recordedSnapshot.briefing.environment.words;
const environmentStyles = readFileSync(
  resolve("apps/window/src/views/environment/environment.css"),
  "utf8",
);
const environment = snapshot.briefing.environment;
const from = Date.parse(environment.to) - 86_400_000;
const to = Date.parse(environment.to);
const first = environment.lanes[0]?.events[0];
if (!first) throw new Error("Oracle must contain an event");

it("places every frozen event exactly as the rib oracle", () => {
  expect({
    from: new Date(from).toISOString(),
    to: environment.to,
    lanes: environment.lanes.map((lane) => ({
      id: lane.id,
      placed: place(lane.events, from, to),
    })),
  }).toEqual(JSON.parse(placement));
});

it("sorts without mutation, clips open events and bounds overlapping tiers at six", () => {
  const event = first;
  const events = Array.from({ length: 8 }, (_, id) => ({
    ...event,
    id: String(id),
    start: new Date(500).toISOString(),
    end: new Date(500).toISOString(),
    label: "a",
    state: "ok" as const,
  }));
  expect(
    place(events, 0, 1000).map(({ left, width, tier, flip }) => [left, width, tier, flip]),
  ).toEqual([0, 1, 2, 3, 4, 5, 0, 0].map((tier) => [50, 0, tier, false]));
  const early = { ...event, start: new Date(-500).toISOString() };
  const late = { ...event, start: new Date(1500).toISOString() };
  const unsorted = [late, early];
  expect(
    place(unsorted, 0, 1000).map(({ e, left, width, flip }) => [e.start, left, width, flip]),
  ).toEqual([
    [early.start, 0, 100, true],
    [late.start, 100, 0, true],
  ]);
  expect(unsorted).toEqual([late, early]);
});

it("reuses cleared tiers and reserves space for a flipped label", () => {
  const events = [10, 11, 50, 95].map((at, id) => ({
    ...first,
    id: String(id),
    label: "a",
    state: "ok" as const,
    start: new Date(at).toISOString(),
    end: new Date(at + 5).toISOString(),
  }));
  expect(
    place(events, 0, 100).map(({ left, width, tier, flip }) => [left, width, tier, flip]),
  ).toEqual([
    [10, expect.closeTo(5), 0, false],
    [11, expect.closeTo(5), 1, false],
    [50, expect.closeTo(5), 0, false],
    [95, expect.closeTo(5), 0, true],
  ]);
});

const SPAN_WORDS = { to: "to", now: "now" };

it("uses the track clock for event duration", () => {
  expect(
    eventWhen({ ...first, start: new Date(0).toISOString() }, new Date(3_600_000), SPAN_WORDS),
  ).toContain("to now \u00b7 1\u00a0h");
});

it.each([
  [2 * 24, "2\u00a0d"],
  [9 * 24 + 16, "9\u00a0d 16\u00a0h"],
])("keeps day and hour units bound in a %i-hour timeline event", (hours, expected) => {
  const end = new Date(hours * 3_600_000);
  expect(
    eventWhen(
      { ...first, start: new Date(0).toISOString(), end: end.toISOString() },
      end,
      SPAN_WORDS,
    ),
  ).toContain(` \u00b7 ${expected}`);
});

it("ticks at local hours strictly inside the window", () => {
  const start = new Date(2026, 9, 21, 10, 30).getTime();
  const end = new Date(2026, 9, 21, 13).getTime();
  expect(hourTicks(start, end).map(({ text }) => text)).toEqual(["11:00", "12:00"]);
  expect(hourTicks(new Date(2026, 9, 21, 11).getTime(), end).map(({ text }) => text)).toEqual([
    "12:00",
  ]);
});

it("uses the rib's unknown timestamp marker for malformed dates", () => {
  const now = new Date(to);
  expect(eventWhen({ ...first, start: "invalid", end: undefined }, now, SPAN_WORDS)).toBe(
    "? to now",
  );
  expect(eventWhen({ ...first, start: "invalid", end: "invalid" }, now, SPAN_WORDS)).toBe("? to ?");
  expect(eventWhen({ ...first, end: "invalid" }, now, SPAN_WORDS)).toMatch(/ to \?$/);
});

it.each([
  ["flipped", 24 * 60, true],
  ["unflipped", 15, false],
] as const)("clamps only flipped labels at left 0 (%s)", async (_, minutes, flip) => {
  const body = mixedSnapshot(recorded);
  const env = body.briefing.environment;
  const start = Date.parse(env.to) - 86_400_000;
  const edge = {
    id: "edge-refresh",
    start: new Date(start - 60_000).toISOString(),
    end: new Date(start + minutes * 60_000).toISOString(),
    state: "ok" as const,
    label: "v0.35.5",
    detail: "",
  };
  env.lanes = [{ id: "refresh", label: "Refresh", events: [edge] }];
  const view = await renderRecorded(body);
  try {
    const bar = view.page.querySelector<HTMLElement>('[data-event="refresh:edge-refresh"]');
    const label = bar?.querySelector<HTMLElement>(".env-event-label");
    if (!bar || !label) throw new Error("Missing run bar or label");
    expect(bar.style.left).toBe("0%");
    expect(label.classList.contains("flip")).toBe(flip);
    expect(label.style.transform).toEqual(flip ? expect.stringContaining("max(") : "");
  } finally {
    await view.done();
  }
});

it("keeps timeline affordances; an empty lane draws only its label, Upgrade its pending words", async () => {
  const store = createWatchStore(vi.fn());
  store.setState({
    snapshot: {
      cursor: 1,
      body: {
        ...snapshot,
        briefing: {
          ...snapshot.briefing,
          environment: {
            ...environment,
            lanes: [
              {
                id: "upgrade",
                label: "Upgrade",
                events: [first],
                pending: "no release waiting",
              },
              { id: "refresh", label: "Refresh", events: [] },
            ],
          },
        },
      },
    },
  });
  const container = document.createElement("div");
  container.style.color = "rgb(10, 20, 30)";
  container.style.setProperty("--error-text", "rgb(100, 0, 0)");
  container.style.setProperty("--warning-text", "rgb(100, 80, 0)");
  container.style.setProperty("--success-text", "rgb(0, 100, 0)");
  document.body.append(container);
  const root = createRoot(container);
  const style = document.createElement("style");
  style.textContent = environmentStyles;
  document.head.append(style);
  try {
    await act(async () => root.render(<Today store={store} tab="stack" />));
    const bar = container.querySelector(".env-event");
    if (!bar) throw new Error("Missing environment elements");
    expect(container.querySelector(".env-none")).toBeNull();
    expect(container.querySelector('[data-lane="refresh"]')?.textContent).toBe("Refresh");
    expect(container.querySelector('[data-lane="upgrade"] .env-pending')?.textContent).toBe(
      "no release waiting",
    );
    expect(container.querySelector(".env-detail, [aria-label='Event details']")).toBeNull();
    expect(container.querySelector(".env-inspect")).toBeNull();
    expect(getComputedStyle(bar).cursor).toBe("pointer");
    const label = container.querySelector(".env-lane-label");
    const row = container.querySelector(".env-row:not(.env-axis)");
    if (!label || !row) throw new Error("Missing lane row");
    const column = Number.parseFloat(getComputedStyle(row).gridTemplateColumns);
    expect(getComputedStyle(label).position).toBe("sticky");
    expect(getComputedStyle(label).left).toBe("0px");
    expect(column).toBeGreaterThan(0);
  } finally {
    await act(async () => root.unmount());
    style.remove();
    container.remove();
  }
});

it("renders oracle lane order, labels and bars; a bar opens its popover", async () => {
  const store = createWatchStore(vi.fn());
  const receive = (body: typeof snapshot) =>
    store.getState().receive({
      version: PROTOCOL_VERSION,
      id: "snapshot",
      kind: "event",
      type: "view.snapshot",
      payload: body,
    });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Today store={store} tab="stack" />));
    expect(
      container.querySelector('[data-today-tab="stack"][aria-selected="true"]'),
    ).not.toBeNull();
    expect(container.querySelector(".place-before-sweep")?.textContent).toBe(
      "Environment opens after the first sweep.",
    );
    expect(container.querySelector(".place-reading")).toBeNull();
    expect(container.querySelector("details")).toBeNull();
    await act(async () => receive(snapshot));
    const labels = [...consoleHtml.matchAll(/<div class="tl-lab">([^<]+)<\/div>/g)].map(
      (match) => match[1],
    );
    expect(
      [...container.querySelectorAll("[data-lane] .env-lane-label")].map((el) => el.textContent),
    ).toEqual(labels);
    expect(
      [...container.querySelectorAll("[data-lane]")].map((el) => el.getAttribute("data-lane")),
    ).toEqual(JSON.parse(placement).lanes.map((lane: { id: string }) => lane.id));
    expect(container.querySelectorAll(".env-none, .env-last")).toHaveLength(0);
    for (const lane of JSON.parse(placement).lanes) {
      for (const p of lane.placed) {
        const bar = container.querySelector<HTMLButtonElement>(
          `[data-event="${lane.id}:${p.e.id}"]`,
        );
        expect(bar?.style.left).toBe(`${p.left}%`);
        expect(bar?.style.width).toBe(`${p.width}%`);
        expect(bar?.style.top).toBe(`${p.tier * 22 + 10}px`);
        expect(bar?.querySelector(".env-event-label")?.classList.contains("flip")).toBe(p.flip);
      }
    }
    const bars = container.querySelectorAll<HTMLButtonElement>("[data-event]");
    await act(async () => bars[1]?.click());
    expect(bars[1]?.getAttribute("aria-expanded")).toBe("true");
    expect(openSelection()).toEqual({ kind: "event", id: bars[1]?.dataset.event });
    expect(container.querySelector(".popover")).not.toBeNull();
    expect(container.querySelector(".env-detail")).toBeNull();

    const failed = { ...first, id: "failure", state: "failed" as const };
    await act(async () =>
      receive({
        ...snapshot,
        cursor: 2,
        briefing: {
          ...snapshot.briefing,
          environment: {
            ...environment,
            lanes: [{ id: "upgrade", label: "Upgrade", events: [failed] }],
          },
        },
      }),
    );
    expect(container.querySelector("[data-event]")?.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".popover")).toBeNull();
    expect(container.querySelector(".env-detail")).toBeNull();
    await act(async () =>
      receive({
        ...snapshot,
        cursor: 3,
        briefing: {
          ...snapshot.briefing,
          environment: { ...environment, lanes: [], borrows: [], forksNote: undefined },
        },
      }),
    );
    expect(container.querySelector(".env-timeline")).toBeNull();
    expect(container.querySelector(".env-detail")).toBeNull();
  } finally {
    await act(async () => setOpenSelection(null));
    await act(async () => root.unmount());
    container.remove();
  }
});

it.each([
  ["mixed", mixedSnapshot(mixed)],
  ["plain", snapshot],
] as const)(
  "gives the %s fixture's environment sections one evidence line each, never per value",
  async (name, body) => {
    const store = createWatchStore(vi.fn());
    store.setState({ snapshot: { cursor: 1, body } });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Today store={store} tab="stack" />));
      if (name === "plain") {
        expectNoEvidenceMarks(container);
        return;
      }
      await act(async () =>
        container.querySelector<HTMLButtonElement>(".env-repository-name")?.click(),
      );
      expectEvidenceMarks(document.body, body, {
        sections: [
          ...(body.briefing.environment.line ? [["/briefing/environment/line"]] : []),
          ["/briefing/environment/lanes"],
          [
            `/briefing/repositories/rows/${body.briefing.repositories.rows.findIndex((row) => row.name === "osdu-spi-stack")}`,
          ],
        ],
      });
      expect(container.querySelector("[data-pointer] [data-inferred]")).toBeNull();
    } finally {
      await act(async () => setOpenSelection(null));
      await act(async () => root.unmount());
      container.remove();
    }
  },
);

it.each(["identified", "unidentified"])(
  "keys repeated %s repository lines by position",
  async (identity) => {
    const body = mixedSnapshot(mixed);
    const section = body.briefing.repositories.rows.find((row) => row.name === "osdu-spi-stack")
      ?.sections[0];
    const line = section?.lines[0];
    if (!section || !line?.id) throw new Error("Missing recorded stack repository line");
    if (identity === "unidentified") {
      delete line.id;
      delete line.url;
    }
    section.lines = [line, { ...line }];
    const store = createWatchStore(vi.fn());
    store.setState({ snapshot: { cursor: body.cursor, body } });
    const errors = vi.spyOn(console, "error");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Today store={store} tab="stack" />));
      await act(async () =>
        container.querySelector<HTMLButtonElement>(".env-repository-name")?.click(),
      );
      expect(
        [...document.querySelectorAll(".env-repo-line")].filter((element) =>
          element.textContent?.includes(line.text),
        ),
      ).toHaveLength(2);
      expect(
        errors.mock.calls.filter((args) => args.some((arg) => String(arg).includes("same key"))),
      ).toHaveLength(0);
    } finally {
      await act(async () => setOpenSelection(null));
      await act(async () => root.unmount());
      errors.mockRestore();
      container.remove();
    }
  },
);

it("omits absent snapshot parts and leaves unidentifiable lines as text, not fake selections", async () => {
  const body = mixedSnapshot(mixed);
  const store = createWatchStore(vi.fn());
  const repo = body.briefing.repositories.rows.find((row) => row.name === "osdu-spi-stack");
  const line = repo?.sections[0]?.lines[0];
  if (!repo || !line) throw new Error("Missing recorded stack line");
  delete line.id;
  delete line.url;
  repo.note = "Recorded repository note";
  store.setState({ snapshot: { cursor: 1, body } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Today store={store} tab="stack" />));
    await act(async () =>
      container.querySelector<HTMLButtonElement>(".env-repository-name")?.click(),
    );
    const textLine = [...document.querySelectorAll(".env-repo-line")].find((element) =>
      element.textContent?.includes(line.text),
    );
    expect(textLine).toBeDefined();
    expect(textLine?.hasAttribute("data-opens")).toBe(false);
    expect(textLine?.getAttribute("role")).toBeNull();
    expect(document.body.textContent).toContain(repo.note);
    const bare = structuredClone(body);
    bare.briefing.environment.facts = [];
    bare.briefing.environment.lanes = [];
    delete bare.briefing.environment.activity;
    delete bare.briefing.environment.forksNote;
    bare.briefing.environment.borrows = [];
    bare.briefing.repositories.rows = bare.briefing.repositories.rows.filter(
      (row) => row.name !== "osdu-spi-stack",
    );
    await act(async () => store.setState({ snapshot: { cursor: 2, body: bare } }));
    expect(container.querySelector(".env-day")).toBeNull();
    const name = container.querySelector(".env-repository-name");
    expect(name?.textContent).toBe("osdu-spi-stack");
    expect(name?.tagName).toBe("SPAN");
    expect(document.querySelector("[data-repository-menu], .popover")).toBeNull();
    expect(document.body.textContent).not.toContain(repo.note);
  } finally {
    await act(async () => setOpenSelection(null));
    await act(async () => root.unmount());
    container.remove();
  }
});

async function renderRecorded(body = mixedSnapshot(recorded)) {
  const store = createWatchStore(vi.fn());
  store.setState({ snapshot: { cursor: body.cursor, body } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Today store={store} tab="stack" />));
  const page = container.querySelector<HTMLElement>(".environment");
  if (!page) throw new Error("Missing Environment place");
  return {
    body,
    container,
    page,
    done: async () => {
      await act(async () => setOpenSelection(null));
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

it("leaves a snapshot saved before core sent the place's words not read, never with blank words", async () => {
  // The recorded week as the build before core's words saved it.
  const saved = mixedSnapshot(recorded);
  delete saved.briefing.environment.words;
  for (const lane of saved.briefing.environment.lanes)
    for (const e of lane.events) {
      delete e.trigger;
      delete e.meaning;
      delete e.meaningReady;
    }
  const store = createWatchStore(vi.fn());
  store.setState({ snapshot: { cursor: saved.cursor, body: saved } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Today store={store} tab="stack" />));
    expect(
      container.querySelector('[data-today-tab="stack"][aria-selected="true"]'),
    ).not.toBeNull();
    expect(
      container.querySelector(".environment :is(.place-reading, .env-day, [data-opens])"),
    ).toBeNull();
    const current = mixedSnapshot(recorded);
    await act(async () => store.setState({ snapshot: { cursor: current.cursor, body: current } }));
    const words = current.briefing.environment.words;
    expect(container.querySelector(".place-in-tab")?.getAttribute("data-place-name")).toBe(
      words?.place,
    );
    expect(
      [...container.querySelectorAll(".env-range button")].map((button) => button.textContent),
    ).toEqual([words?.daySwitch, words?.weekSwitch]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("draws the status in the title line, the items, then the last 24 hours open, an open hold apart from an ended one", async () => {
  const body = mixedSnapshot(mixed);
  const environment = body.briefing.environment;
  const holds = environment.lanes.find(({ id }) => id === "holds");
  const [open] = holds?.events ?? [];
  if (!holds || !open || open.end) throw new Error("Mixed snapshot needs an open hold");
  const from = Date.parse(environment.to) - 86_400_000;
  const ended = {
    id: String(from + 3_600_000),
    start: new Date(from + 3_600_000).toISOString(),
    end: new Date(from + 7_200_000).toISOString(),
    state: "held" as const,
    label: "1 h",
    detail: "in maintenance for 1 h",
  };
  holds.events.unshift(ended);
  const view = await renderRecorded(body);
  try {
    const day = view.page.querySelector(".place-reading .env-day");
    const status = view.page.querySelector(".place-tab-actions .env-status-group .env-state");
    const groups = view.page.querySelector(".place-reading > .today-table--own:first-child");
    if (!day || !status || !groups)
      throw new Error("Missing the place's status, timeline or items");
    expect(day.closest("details")).toBeNull();
    expect(day.querySelector("h3")?.textContent).toBe("Last 24 hours");
    expect(status.compareDocumentPosition(groups)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(groups.compareDocumentPosition(day)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const holds = [...day.querySelectorAll<HTMLElement>('[data-event^="holds:"]')];
    expect(holds.map((bar) => [bar.dataset.event, bar.classList.contains("open")])).toEqual([
      [`holds:${open.id}`, true],
      [`holds:${ended.id}`, false],
    ]);
    for (const bar of day.querySelectorAll<HTMLElement>("[data-event]")) {
      const [lane, id] = bar.dataset.event?.split(":") ?? [];
      const event = environment.lanes
        .find((other) => other.id === lane)
        ?.events.find((e) => e.id === id);
      expect(bar.classList.contains("open"), bar.dataset.event).toBe(event?.end === undefined);
    }
  } finally {
    await view.done();
  }
});

it.each([
  ["1106", recorded],
  ["mixed", mixed],
] as const)(
  "reads no Lane label and no Stopped about fork deploys on the %s place",
  async (_, raw) => {
    const view = await renderRecorded(mixedSnapshot(raw));
    try {
      const place = view.page.querySelector<HTMLElement>(".place-in-tab");
      if (!place) throw new Error("Missing the Environment place");
      const labels = [
        ...[...place.querySelectorAll("dt, h2, h3, .env-lane-label")].map(
          (element) => element.textContent ?? "",
        ),
        ...[...place.querySelectorAll("[aria-label]")].map(
          (element) => element.getAttribute("aria-label") ?? "",
        ),
      ];
      expect(labels.filter((label) => /\bLanes?\b/.test(label))).toEqual([]);
      expect(place.textContent).not.toMatch(/\bStopped\b/);
    } finally {
      await view.done();
    }
  },
);

it("opens the place with one table, ends it with the timeline, and draws no thread list", async () => {
  const body = mixedSnapshot(mixed);
  const reading = body.readings.find(({ anchor }) => anchor.kind === "environment")?.content;
  expect(reading?.items).toHaveLength(2);
  expect(reading?.folded).toContain("Open in osdu-spi-stack:");
  const view = await renderRecorded(body);
  try {
    expect(view.page.querySelector("details")).toBeNull();
    expect(view.page.querySelector(".env-day")?.nextElementSibling).toBeNull();
    expect(view.page.querySelector(".place-groups, .place-item, .place-folded")).toBeNull();
    const reading = view.page.querySelector(".place-reading");
    expect(reading?.firstElementChild?.className).toBe("today-table today-table--own");
    expect([...view.page.querySelectorAll("h2")].map((h) => h.textContent)).not.toContain(
      "osdu-spi-stack",
    );
    expect(view.page.querySelectorAll(".today-table")).toHaveLength(1);
    expect(view.page.querySelector(".place-in-tab")?.nextElementSibling).toBeNull();
    expect(view.page.querySelector(".scope-threads, [data-thread-row]")).toBeNull();
  } finally {
    await view.done();
  }
});

it("does not draw the stack heading or an empty table", async () => {
  const body = mixedSnapshot(mixed);
  body.briefing.lines = [];
  if (body.briefing.today?.causes) body.briefing.today.causes.rows = [];
  const reading = body.readings.find(({ anchor }) => anchor.kind === "environment")?.content;
  if (!reading) throw new Error("Missing environment reading");
  reading.items = [];
  const view = await renderRecorded(body);
  try {
    expect(view.page.querySelector(".today-table, .today-calm")).toBeNull();
  } finally {
    await view.done();
  }
});

it("draws the chip's reason parts in their tones, old plain strings unchanged, and no old line or last run", async () => {
  const body = mixedSnapshot(mixed);
  const environment = body.briefing.environment;
  environment.status = {
    state: "idle",
    label: "Idle",
    length: "2\u00a0h",
    reason: "last: failed, green 11:30",
    reasonParts: ["last: failed, ", { text: "green", tone: "ok" }, " 11:30"],
  };
  environment.line = "smoke failed today";
  environment.lineParts = ["smoke ", { text: "failed", tone: "bad" }, " today"];
  const lane = environment.lanes[0];
  if (!lane) throw new Error("Missing environment lane");
  lane.events = [];
  lane.last = {
    text: "Refresh running",
    parts: ["Refresh ", { text: "running", tone: "run" }],
  };
  const view = await renderRecorded(body);
  try {
    const chip = view.page.querySelector(".env-state");
    expect(chip?.getAttribute("data-state")).toBe("idle");
    expect(chip?.textContent).toBe("Idle2\u00a0h · last: failed, green 11:30");
    expect(chip?.querySelector(".env-state-why")?.textContent).toBe(" · last: failed, green 11:30");
    expect(chip?.querySelector(".env-result-word")?.getAttribute("data-tone")).toBe("ok");
    expect(view.page.textContent).not.toContain("smoke failed today");
    expect(view.page.textContent).not.toContain("Refresh running");
    expect(view.page.querySelector(".env-line, .env-last, .env-why")).toBeNull();
  } finally {
    await view.done();
  }

  delete environment.status.reasonParts;
  const old = await renderRecorded(body);
  try {
    const why = old.page.querySelector(".env-state-why");
    expect(why?.textContent).toBe(" · last: failed, green 11:30");
    expect(why?.querySelector(".env-result-word")).toBeNull();
  } finally {
    await old.done();
  }
});

it.each([
  ["idle", "Idle"],
  ["in-use", "In use"],
  ["maintenance", "In maintenance"],
  ["unknown", "Usage unknown"],
] as const)("draws the %s chip with its dot, label and length", async (state, label) => {
  const body = mixedSnapshot(mixed);
  body.briefing.environment.status = { state, label, length: "4\u00a0min" };
  const view = await renderRecorded(body);
  try {
    const chip = view.page.querySelector<HTMLElement>(".env-state");
    expect(chip?.dataset.state).toBe(state);
    expect(chip?.querySelector(".env-state-label")?.textContent).toBe(label);
    expect(chip?.querySelector(".env-state-length")?.textContent).toBe("4\u00a0min");
    expect(chip?.querySelector(".env-state-why")).toBeNull();
    expect(chip?.querySelector("i")).not.toBeNull();
  } finally {
    await view.done();
  }
});

it("draws Up and Last reset after the chip, with their titles on hover and their tones", async () => {
  const body = mixedSnapshot(mixed);
  const env = body.briefing.environment;
  const since = "2026-11-06T04:20:16.000Z";
  env.up = { text: "Up 98%", title: `Out of maintenance 98% · up since ${since}` };
  env.lastReset = { text: "Last reset 9 d", title: "Reset green", tone: "late" };
  const view = await renderRecorded(body);
  try {
    const group = view.page.querySelector(".place-tab-actions .env-status-group");
    if (!group) throw new Error("Missing the title line's status group");
    expect([...group.children].map((child) => child.className)).toEqual([
      "env-state",
      "env-up",
      "env-sep",
      "env-last-reset",
    ]);
    const up = group.querySelector<HTMLElement>(".env-up");
    expect(up?.textContent).toBe("Up 98%");
    expect(up?.title).toMatch(/^Out of maintenance 98% · up since /);
    expect(up?.title).not.toContain(since);
    expect(up?.dataset.notRead).toBeUndefined();
    expect(up?.querySelector("svg")).toBeNull();
    const reset = group.querySelector<HTMLElement>(".env-last-reset");
    expect(reset?.textContent).toBe("Last reset 9 d");
    expect(reset?.title).toBe("Reset green");
    expect(reset?.dataset.tone).toBe("late");
  } finally {
    await view.done();
  }

  env.up = { text: "Up", notRead: true };
  env.lastReset = { text: "Last reset failed 4 d", tone: "bad" };
  const unread = await renderRecorded(body);
  try {
    const up = unread.page.querySelector<HTMLElement>(".env-up");
    expect(up?.textContent).toBe("Up");
    expect(up?.hasAttribute("title")).toBe(false);
    expect(up?.dataset.notRead).toBe("true");
    expect(up?.querySelector("svg")).not.toBeNull();
    expect(unread.page.querySelector<HTMLElement>(".env-last-reset")?.dataset.tone).toBe("bad");
  } finally {
    await unread.done();
  }

  delete env.up;
  delete env.lastReset;
  const neither = await renderRecorded(body);
  try {
    expect(neither.page.querySelector(".env-up, .env-sep, .env-last-reset")).toBeNull();
    expect(neither.page.querySelector(".env-status-group .env-state")).not.toBeNull();
  } finally {
    await neither.done();
  }
});

it.each([
  ["ok", undefined],
  ["neutral", undefined],
  ["warn", "warn"],
  ["bad", "bad"],
] as const)("shows a repository pill dot only for actionable tones (%s)", async (tone, dot) => {
  const body = mixedSnapshot(recorded);
  const repository = body.briefing.repositories.rows.find(({ name }) => name === "osdu-spi-stack");
  if (!repository) throw new Error("Missing recorded stack repository");
  repository.tone = tone;
  const view = await renderRecorded(body);
  try {
    const pill = view.page.querySelector(".env-repository-name");
    expect(pill?.textContent).toBe(repository.name);
    expect(pill?.querySelector(".env-repository-dot")?.getAttribute("data-tone")).toBe(dot);
  } finally {
    await view.done();
  }
});

it("draws a fresh item the Stack table holds once, on its row, not again in the place's new list", async () => {
  const body = mixedSnapshot(mixed);
  const id = "approvals:Azure/osdu-spi-stack";
  const place = body.briefing.places?.find((row) => row.place === "environment");
  if (!place) throw new Error("Mixed snapshot needs the environment place");
  place.fresh.itemIds = [id];
  const view = await renderRecorded(body);
  try {
    expect(view.page.querySelector(`.yours-row[data-item-id='${id}']`)).not.toBeNull();
    expect(view.page.querySelector(".place-fresh-items")).toBeNull();
  } finally {
    await view.done();
  }
});

it("shows an environment item's card on its row, never in a popover", async () => {
  const view = await renderRecorded(mixedSnapshot(mixed));
  const id = "approvals:Azure/osdu-spi-stack";
  try {
    const row = () => view.page.querySelector<HTMLElement>(`.yours-row[data-item-id='${id}']`);
    const button = row()?.querySelector<HTMLButtonElement>(".yours-what .row-card-trigger");
    if (!button) throw new Error("Missing the stack's action row");
    await act(async () => button.click());
    expect(row()?.querySelector(".row-card")?.hasAttribute("data-pinned")).toBe(true);
    expect(row()?.querySelector(".row-card-body")?.textContent).not.toBe("");
    expect(view.page.querySelector(".yours-body, .popover")).toBeNull();
    await act(async () => button.click());
    expect(row()?.querySelector(".row-card[data-pinned]")).toBeNull();
  } finally {
    await view.done();
  }
});

it("draws a Reset row only when core sends the Reset lane", async () => {
  const unread = mixedSnapshot(recorded);
  unread.briefing.environment.lanes = unread.briefing.environment.lanes.filter(
    ({ id }) => id !== "reset",
  );
  const without = await renderRecorded(unread);
  try {
    expect(without.page.querySelector('[data-lane="reset"]')).toBeNull();
    expect(without.page.querySelector('[data-lane="refresh"]')).not.toBeNull();
  } finally {
    await without.done();
  }
  const read = mixedSnapshot(recorded);
  expect(read.briefing.environment.lanes).toContainEqual({
    id: "reset",
    label: "Reset",
    events: [],
  });
  const withReset = await renderRecorded(read);
  try {
    expect(withReset.page.querySelector('[data-lane="reset"]')).not.toBeNull();
  } finally {
    await withReset.done();
  }
});

it("draws every borrow segment alike, with no summary, and restores focus to its hold and borrow anchors", async () => {
  const body = mixedSnapshot(recorded);
  const env = body.briefing.environment;
  const activity = env.activity;
  if (!activity) throw new Error("Recorded app activity required");
  const to = Date.parse(env.to);
  const at = (hours: number) => new Date(to + hours * 3_600_000).toISOString();
  activity.segments = [
    { start: at(-25), end: at(-23), kind: "maintenance" },
    { start: at(-23), end: at(-19), kind: "idle" },
    { start: at(-19), end: at(-18), kind: "borrowed", title: "search" },
    { start: at(-18), end: at(-17.5), kind: "overlap", title: "indexer × search" },
    { start: at(-17.5), end: at(-17), kind: "borrowed", title: "search" },
    { start: at(-17), end: at(-14), kind: "idle" },
    { start: at(-14), end: at(-13), kind: "maintenance" },
    { start: at(-13), end: at(0), kind: "idle" },
  ];
  const estimate = {
    id: "3",
    fork: "legal",
    start: at(-18),
    end: at(-17.5),
    result: "unknown" as const,
    estimated: true as const,
    links: [],
  };
  env.borrows = [
    { id: "1", fork: "search", start: at(-19), end: at(-17), result: "green", links: [] },
    { id: "2", fork: "indexer", start: at(-18), end: at(-17.5), result: "failed", links: [] },
    estimate,
  ];
  const hold = (id: string, start: number, end: number) => ({
    id,
    start: at(start),
    end: at(end),
    state: "held" as const,
    label: `${end - start} h`,
    detail: "",
  });
  env.lanes = [
    { id: "holds", label: "Held", events: [hold("past", -25, -23), hold("short", -14, -13)] },
  ];

  activity.segments.splice(5, 0, {
    start: at(-17),
    end: at(-16),
    kind: "estimated",
    title: "legal",
  });
  activity.segments[6] = { start: at(-16), end: at(-14), kind: "idle" };
  const shown = await renderRecorded(body);
  const legend = (page: Element) =>
    [...page.querySelectorAll("[data-legend]")].map((mark) => mark.textContent);
  const anchor = (selector: string) => {
    const element = shown.page.querySelector<HTMLButtonElement>(selector);
    if (!element) throw new Error(`Missing activity button ${selector}`);
    return element;
  };
  try {
    expect(shown.page.querySelector(".env-activity-summary")).toBeNull();
    expect(legend(shown.page)).toEqual(["green", "failed", "borrowed", "maintenance"]);
    const marks = [...shown.page.querySelectorAll<HTMLElement>(".env-activity [data-mark]")];
    expect(marks.map((mark) => mark.dataset.mark)).toEqual([
      "borrowed",
      "borrowed",
      "borrowed",
      "borrowed",
      "maintenance",
      "maintenance",
    ]);
    expect(
      [...shown.page.querySelectorAll(".env-idle-label")].map((label) =>
        label.textContent?.replaceAll("\u00a0", " "),
      ),
    ).toEqual(["idle 4 h", "idle 13 h"]);
    const past = anchor('[data-event="holds:past"]');
    expect(past.textContent).toBe("‹ 2 h");
    await act(async () => past.click());
    expect(shown.page.querySelector(".popover h3")?.textContent).toBe("In maintenance · 2 h");
    const close = anchor('.popover button[aria-label="Close"]');
    await act(async () => close.click());
    expect(document.activeElement).toBe(past);
    const overlap = anchor(`button[data-mark="borrowed"][aria-label^="indexer × search"]`);
    await act(async () => overlap.click());
    expect(shown.page.querySelector(".popover h3")?.textContent).toBe("indexer × search");
    await act(async () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    expect(document.activeElement).toBe(overlap);
    const estimated = shown.page.querySelector<HTMLElement>('[data-borrow="3"]');
    expect(estimated?.getAttributeNames().filter((name) => /estimated|tick/.test(name))).toEqual(
      [],
    );
    expect(estimated?.className).toBe("env-borrow");
    expect(Number.parseFloat(estimated?.style.width ?? "0")).toBeGreaterThan(0);
  } finally {
    await shown.done();
  }

  env.lanes = [];
  env.borrows = [];
  activity.segments = [{ start: at(-24), end: at(0), kind: "idle" }];
  const idle = await renderRecorded(body);
  try {
    expect(idle.page.querySelector(".env-activity [data-mark]")).toBeNull();
    expect(legend(idle.page)).toEqual([]);
  } finally {
    await idle.done();
  }
});
