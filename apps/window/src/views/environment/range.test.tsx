// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import recorded from "../../../../../fixtures/watch/snapshot-1106.json?raw";
import { navigate, parseRoute, setOpenSelection, useOpenSelection } from "../../app/navigation.js";
import { mixedSnapshot } from "../../store/test-snapshot.js";
import { createWatchStore } from "../../store/watch.js";
import Today from "../today/index.js";
import { activityView } from "./activity.js";
import { missedIn, rangeOf, within } from "./range.js";
import { fixed, pctOf, span } from "./timeline.js";

vi.hoisted(() => {
  process.env.TZ = "UTC";
});

const body = mixedSnapshot(recorded);
const env = body.briefing.environment;
const to = Date.parse(env.to);
const DAY = "2026-11-03";
const dayStart = Date.parse(`${DAY}T00:00:00Z`);

function Routed({ store }: { store: ReturnType<typeof createWatchStore> }) {
  useOpenSelection();
  const route = parseRoute(window.location.hash);
  return (
    <Today
      store={store}
      tab="stack"
      range={route?.kind === "today" && route.tab === "stack" ? route.range : undefined}
    />
  );
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let store: ReturnType<typeof createWatchStore>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: to });
  window.location.hash = "#today/stack";
  store = createWatchStore(vi.fn());
  store.setState({ snapshot: { cursor: body.cursor, body } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Routed store={store} />));
});

afterEach(async () => {
  await act(async () => setOpenSelection(null));
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const find = <T extends HTMLElement = HTMLButtonElement>(selector: string) => {
  const element = container.querySelector<T>(selector);
  if (!element) throw new Error(`Missing ${selector}`);
  return element;
};
const click = (selector: string) => act(async () => find(selector).click());
const button = (text: string) =>
  act(async () =>
    [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((element) => element.textContent === text)
      ?.click(),
  );
const title = () => container.querySelector(".env-day h3")?.textContent;

const segment = env.activity?.segments.find(
  ({ kind, start }) =>
    kind === "borrowed" && Date.parse(start) > dayStart + 3_600_000 && start.startsWith(DAY),
);
const width = () => find(`[data-opens="activity~${segment?.start}"]`).style.width;
const share = (from: number, end: number) =>
  `${fixed(pctOf(Date.parse(segment?.end ?? ""), from, end) - pctOf(Date.parse(segment?.start ?? ""), from, end))}%`;

it("switches ranges and opens a day, and the bars follow the range", async () => {
  if (!segment) throw new Error("The recorded week needs a borrow on 3 Nov");
  const from = Date.parse(env.from);
  expect(title()).toBe("Last 24 hours");
  expect(container.querySelector(".env-activity-summary")).toBeNull();
  expect(container.querySelector(`[data-opens="activity~${segment.start}"]`)).toBeNull();

  await button("7 days");
  expect(title()).toBe("Last 7 days");
  expect(width()).toBe(share(from, to));

  await click(`.env-day-heading[data-day="${DAY}"]`);
  expect(title()).toBe("Tuesday 3 Nov");
  expect(width()).toBe(share(dayStart, dayStart + 86_400_000));
  expect(document.activeElement).toBe(find(".env-back"));
  expect(find(".env-range-title").firstElementChild).toBe(find(".env-back"));

  await click(".env-back");
  expect(title()).toBe("Last 7 days");
  expect(document.activeElement).toBe(find(`.env-day-heading[data-day="${DAY}"]`));

  await click(`.env-pill[data-day="2026-11-01"]`);
  expect(title()).toBe("Sunday 1 Nov");
  expect(container.querySelector('[data-lane="refresh"] .env-last')).toBeNull();
});

it("starts at 24 h each time the place opens", async () => {
  await button("7 days");
  await click(`.env-day-heading[data-day="${DAY}"]`);
  await act(async () => navigate({ kind: "today" }));
  await act(async () => navigate({ kind: "environment" }));
  expect(title()).toBe("Last 24 hours");
  expect(find('.env-range button[aria-pressed="true"]').textContent).toBe("24 h");
});

it("draws one Borrows row for the week: each day's borrows and failures, opening the day", async () => {
  await button("7 days");
  expect(container.querySelector(".env-borrows [data-fork]")).toBeNull();
  expect(container.querySelector(".env-more")).toBeNull();
  const row = find(".env-borrow-days");
  expect(row.previousElementSibling?.matches(".env-activity")).toBe(true);
  expect(find(".env-borrow-days .env-lane-label").textContent).toBe(
    env.words?.borrowsRow ?? "Borrows",
  );
  const inDay = (day: string) => {
    const start = Date.parse(env.days?.find(({ day: key }) => key === day)?.from ?? "");
    const next = env.days?.[(env.days?.findIndex(({ day: key }) => key === day) ?? 0) + 1]?.from;
    const end = Date.parse(next ?? env.to);
    return (env.borrows ?? []).filter(({ start: at }) => {
      const t = Date.parse(at);
      return t >= start && t < end;
    });
  };
  const own = inDay(DAY);
  const pill = find(`.env-borrow-days .env-pill[data-day="${DAY}"]`);
  expect(Number(pill.firstChild?.textContent)).toBe(own.length);
  const failed = own.filter(({ result }) => result === "failed").length;
  expect(pill.querySelector("small")?.textContent ?? null).toBe(failed ? `${failed} \u2715` : null);
  expect(pill.title.startsWith(`${new Set(own.map(({ fork }) => fork)).size} forks`)).toBe(true);
  expect(container.querySelectorAll(`.env-pill[data-day="${DAY}"]`)).toHaveLength(1);
  expect(container.querySelector('.env-pill[data-day="2026-11-06"]')).toBeNull();
  expect(container.querySelector(".env-day-heading small")).toBeNull();
  await act(async () => pill.click());
  expect(title()).toBe("Tuesday 3 Nov");
});

it("counts a day's failures in red and names each borrowing and failing fork once, with how often", async () => {
  const failing = structuredClone(env);
  const day = failing.days?.find(({ day: key }) => key === DAY);
  if (!day) throw new Error("The recorded week has 3 Nov");
  const at = (minutes: number) => new Date(Date.parse(day.from) + minutes * 60_000).toISOString();
  failing.borrows = [
    { id: "a", fork: "indexer", result: "failed", start: at(60), end: at(70), links: [] },
    { id: "b", fork: "indexer", result: "failed", start: at(90), end: at(95), links: [] },
    { id: "c", fork: "legal", result: "green", start: at(100), end: at(110), links: [] },
  ];
  const next = mixedSnapshot(recorded);
  next.briefing.environment = failing;
  await act(async () => store.setState({ snapshot: { cursor: body.cursor + 1, body: next } }));
  await button("7 days");
  const pill = find(`.env-borrow-days .env-pill[data-day="${DAY}"]`);
  expect(pill.firstChild?.textContent).toBe("3");
  expect(pill.querySelector("small")?.textContent).toBe("2 \u2715");
  expect(pill.title).toBe("2 forks: indexer \u00d72, legal \u00b7 failed: indexer \u00d72");
});

it("draws and opens the days core projected, whatever the window's own zone", async () => {
  process.env.TZ = "America/Chicago";
  try {
    await button("7 days");
    const headings = [...container.querySelectorAll<HTMLElement>(".env-day-heading")];
    expect(headings.map(({ dataset }) => [dataset.day, dataset.from])).toEqual(
      env.days?.map(({ day, from }) => [day, from]),
    );
    expect(headings.at(-2)?.firstChild?.textContent).toBe("Thu 5");
    await click('.env-day-heading[data-day="2026-11-05"]');
    expect(title()).toBe("Thursday 5 Nov");
    expect(container.querySelector('[data-lane="upgrade"] .env-last')).toBeNull();
  } finally {
    process.env.TZ = "UTC";
  }
});

it("gives a day what starts in it, never what starts at the next midnight", () => {
  const nov5 = rangeOf(env, "2026-11-05");
  const nov6 = rangeOf(env, "2026-11-06");
  const midnight = "2026-11-06T00:00:00.000Z";
  expect(within(nov5, midnight, "2026-11-06T00:30:00.000Z", to)).toBe(false);
  expect(within(nov6, midnight, "2026-11-06T00:30:00.000Z", to)).toBe(true);
  expect(within(nov5, "2026-11-05T23:30:00.000Z", midnight, to)).toBe(true);
  expect(within(nov6, "2026-11-05T23:30:00.000Z", midnight, to)).toBe(false);
  expect(within(nov6, env.to, undefined, to)).toBe(true);

  const missed = structuredClone(env);
  const smoke = missed.lanes.find(({ id }) => id === "smoke");
  if (!smoke) throw new Error("The recorded week needs a smoke lane");
  smoke.missed = [midnight];
  const legend = (range: typeof nov5) =>
    activityView(missed, range.from, range.to)?.legend.some(([mark]) => mark === "missed");
  expect([missedIn(smoke, nov5, to), legend(nov5)]).toEqual([[], false]);
  expect([missedIn(smoke, nov6, to), legend(nov6)]).toEqual([[midnight], true]);
});

it("reads a length as whole minutes, so 10 h 59.6 min is 11 h, never 10 h 60 min", () => {
  const minute = 60_000;
  expect(span(10 * 60 * minute + 59.6 * minute)).toBe("11\u00a0h");
  expect(span(59.6 * minute)).toBe("1\u00a0h");
  expect(span(47 * 60 * minute + 59.7 * minute)).toBe("2\u00a0d");
  expect(span(5 * 60 * minute + 24 * minute)).toBe("5\u00a0h 24\u00a0min");
});

it("labels a 7-day hold of an hour or more beside its band, and leaves shorter narrow holds bare", async () => {
  await button("7 days");
  const label = (id: string) =>
    container.querySelector(`[data-event="holds:${id}"] .env-hold-label`)?.textContent ?? null;
  expect(label("1793678819000")).toBe("9\u00a0h 39\u00a0min");
  expect(label("1793765219000")).toBe("2\u00a0h 31\u00a0min");
  expect(label("1793592432000")).toBeNull();
});
