// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import {
  type CanWaitCause,
  type ProgramPrGate,
  type TodaySummary,
  todayCounts,
  todayMembers,
  type ViewSnapshot,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import {
  navigate,
  openSelection,
  parseRoute,
  setOpenSelection,
  useOpenSelection,
} from "../../app/navigation.js";
import { fleetFlowGaps } from "../../components/evidence/today-gaps.js";
import { ICONS } from "../../components/icons/Icon.js";
import { OCTICONS } from "../../components/icons/Octicon.js";
import { fixtureLoader, installSpi } from "../../test-utils/harness.js";
import { plainTitle } from "../../text.js";
import { threadStore } from "../../threads/store.js";
import { dayClock } from "../../time.js";
import { OwnWork } from "../template/Own.js";
import { CALM, CalmContext } from "./calm.js";
import { blockedForks, forkPulls } from "./Forks.js";
import { TodayHome } from "./Home.js";
import { rowWhere } from "./parts.js";
import snapshot1116 from "./snapshot-1116.json?raw";
import storeV0201 from "./store-v0.20.1.json?raw";
import { ageInOneUnit, drawnCauses, todayRowOf } from "./Table.js";

const recorded = ViewSnapshotSchema.parse(JSON.parse(snapshot1116)).briefing;
const lines = recorded.lines ?? [];
const items = [...recorded.focus, ...recorded.rest];
const summary1116 = recorded.today;
const loadFixture = fixtureLoader(readFixture);
const load = <T,>(path: string) => import(/* @vite-ignore */ path) as Promise<T>;
const previousZone = process.env.TZ;

/** The 16 Nov lines and summary over a recorded snapshot's forks; the table reads nothing else from it. */
function nov16(): ViewSnapshot {
  const body = loadFixture("snapshot-busy.json");
  body.briefing.lines = structuredClone(lines);
  body.briefing.today = structuredClone(summary1116);
  body.briefing.focus = items.map((item) => ({ ...item, attention: "surface", owned: true }));
  body.briefing.rest = [];
  return body;
}

/** The whole 16 Nov snapshot, whose services and fleet the flow and Can wait read. */
const whole = (): ViewSnapshot => ViewSnapshotSchema.parse(JSON.parse(snapshot1116));

/** Today at the route in the hash, following navigation the way the shell does. */
function Routed({ snapshot }: { snapshot: ViewSnapshot }) {
  useOpenSelection();
  const route = parseRoute(window.location.hash);
  if (route?.kind !== "today") return null;
  return (
    <CalmContext.Provider value={{ text: CALM, mark: "tick" }}>
      <TodayHome
        snapshot={snapshot}
        tab={route.tab}
        station={route.station}
        place={route.tab === "template" ? <OwnWork snapshot={snapshot} /> : undefined}
      />
    </CalmContext.Provider>
  );
}

let harness: ReturnType<typeof installSpi>;
let container: HTMLDivElement;
let unmount: () => Promise<void>;
const initialThreadState = threadStore.getState();
beforeEach(() => {
  harness = installSpi();
  window.location.hash = "#today";
});
afterEach(async () => {
  await unmount();
  container.remove();
  setOpenSelection(null);
  threadStore.setState(initialThreadState, true);
  harness.restore();
  window.location.hash = "";
  vi.useRealTimers();
  if (previousZone === undefined) delete process.env.TZ;
  else process.env.TZ = previousZone;
});

async function render(snapshot: ViewSnapshot = nov16(), hash = "#today") {
  if (container?.isConnected) throw new Error("Unmount the last render before the next");
  window.location.hash = hash;
  container = document.createElement("div");
  container.className = "today";
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Routed snapshot={snapshot} />));
  unmount = () => act(async () => root.unmount());
  return (next: ViewSnapshot) => act(async () => root.render(<Routed snapshot={next} />));
}

const section = (id: string) => container.querySelector(`[data-section=${id}]`);
/** A member's own row, drawn only under a station filter. */
const isMember = (tr: HTMLElement) => !!tr.dataset.pointer?.includes("/members/");
const row = (lineId: string, itemId?: string) => {
  const found = [...container.querySelectorAll<HTMLElement>(".yours-row")].find(
    (tr) =>
      tr.dataset.lineId === lineId &&
      (itemId === undefined ? !isMember(tr) : tr.dataset.itemId === itemId && isMember(tr)),
  );
  if (!found) throw new Error(`Missing row ${lineId} ${itemId ?? ""}`);
  return found;
};
const click = (element: Element | null | undefined) =>
  act(async () => {
    const target = element?.matches(".fleet-cell")
      ? (element.querySelector(".fleet-hit") ?? element)
      : element;
    target?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    (target as HTMLElement).click();
  });
const opened = () => [...container.querySelectorAll(".yours-body, [data-pinned]")];
const card = (tr: Element) => tr.querySelector(".row-card-body");
const cardForks = (tr: Element) =>
  [...tr.querySelectorAll<HTMLElement>(".row-card-line")].map(({ dataset }) => dataset.fork);

const yoursRows = () =>
  [
    ...container.querySelectorAll<HTMLElement>(
      ":is([data-section=blocked], [data-section=waiting]) .yours-row",
    ),
  ].filter((tr) => !isMember(tr));
/** Every member Yours draws, a collapsed group's members by its row's data-member-ids. */
const memberIds = () =>
  [
    ...container.querySelectorAll<HTMLElement>(
      "[data-section] .yours-row:not(.yours-row--sub):is([data-item-id], [data-member-ids])",
    ),
  ].flatMap(({ dataset }) =>
    dataset.itemId ? [dataset.itemId] : (dataset.memberIds?.split(" ") ?? []),
  );
const station = (id: string) =>
  container.querySelector<HTMLElement>(`.fleet-cell[data-station=${id}]`);
const door = (id: string) => container.querySelector<HTMLElement>(`.fleet-cell[data-door=${id}]`);
const tab = (id: string) => container.querySelector<HTMLElement>(`[data-today-tab=${id}]`);
const route = () => parseRoute(window.location.hash);
const chips = (id: string) =>
  [...(tab(id)?.querySelectorAll<HTMLElement>(".today-tab-count") ?? [])].map(
    (chip) => `${chip.dataset.tone} ${chip.textContent}`,
  );
const headCount = (id: string) => section(id)?.querySelector(".yours-head h2")?.textContent;
const scope = () => container.querySelector(".today-tabrow .today-filter-scope")?.textContent;
const value = (id: string) => {
  const visible = (station(id) ?? door(id))?.querySelector(".fleet-value")?.cloneNode(true) as
    | HTMLElement
    | undefined;
  visible?.querySelectorAll(".visually-hidden").forEach((node) => {
    node.remove();
  });
  return visible?.textContent?.replace(/\s+/g, " ").trim();
};
const readout = (id: string) => [value(id), station(id)?.querySelector(".fleet-sub")?.textContent];
const chip = (id: string) =>
  (station(id) ?? door(id))?.querySelector<HTMLAnchorElement>(".today-gap");

it("draws 16 Nov as 3 Blocked and 22 To do in 11 rows, with no verb", async () => {
  await render();
  expect(chips("yours")).toEqual(["bad 3 blocked", "warn 22 to do"]);
  expect(section("blocked")?.querySelector("h2")?.textContent).toBe("Blocked");
  expect(section("waiting")?.querySelector("h2")?.textContent).toBe("To do");
  expect(yoursRows()).toHaveLength(11);
  const verbs = new Set(items.map(({ verb }) => verb).filter(Boolean));
  expect(verbs.size).toBeGreaterThan(3);
  for (const verb of verbs) expect(container.textContent).not.toContain(verb);
});

it("a group's pill card leads with its step and lists each member's fork, PR and age; no row opens", async () => {
  await render();
  const group = lines.find(({ id }) => id.includes("blocker:"));
  if (!group) throw new Error("The red PRs are a group");
  const head = row(group.id);
  const pill = head.querySelector<HTMLButtonElement>(".yours-where .row-card-pill");
  expect(pill?.dataset.tone).toBe(group.section === "blocked" ? "bad" : "warn");
  expect(head.querySelector(".yours-chevron")).toBeNull();
  expect(head.querySelector(".row-card-lead")?.textContent).toBe(group.steps[0]);
  for (const member of group.members)
    expect(head.querySelector(".row-card-lead")?.textContent).not.toContain(member.cause);
  expect(cardForks(head)).toEqual(group.members.map(({ fork }) => fork));
  for (const member of group.members) {
    const line = head.querySelector(`.row-card-line[data-fork="${member.fork}"]`);
    if (member.primary)
      expect(line?.querySelector(".row-card-links a")?.getAttribute("href")).toBe(
        member.primary.url,
      );
  }
  await click(pill);
  expect(pill?.getAttribute("aria-expanded")).toBe("true");
});

it("says what a sync PR brings on its card line, its own row and the Forks tab's card", async () => {
  const snapshot = loadFixture("snapshot-1106.json");
  const group = snapshot.briefing.lines?.find(({ id }) => id === "waiting:sync-review");
  const member = group?.members.find(({ fork }) => fork === "storage");
  if (!group || !member) throw new Error("6 Nov has storage's sync PR");
  const brings = "brings os-core-common 10.1.0";
  member.brings = brings;
  await render(snapshot);
  const line = (fork: string) =>
    row(group.id).querySelector(`.row-card-line[data-fork="${fork}"]`)?.textContent;
  expect(line("storage")).toContain(brings);
  expect(line("indexer-queue")).not.toContain("brings");
  await unmount();
  container.remove();

  await render(snapshot, "#today/yours/sync");
  const own = container.querySelector(`.yours-row[data-item-id="${member.id}"]`);
  expect(own?.querySelector(".yours-what")?.textContent).toContain(brings);

  expect(forkPulls(snapshot, "storage").sync?.map(({ what }) => what)).toEqual([
    `${member.steps[0] ?? group.steps[0]} · ${brings}`,
  ]);
});

it("a fork's name opens its service page and opens no row; a subject that is no fork is words", async () => {
  await render();
  const halt = row("blocked:halt:crs-conversion");
  await click(halt.querySelector(".yours-where button"));
  expect(route()).toEqual({ kind: "service", id: "crs-conversion" });
  await act(async () => navigate({ kind: "today" }));
  const group = row("waiting:blocker:stack:lanes:gate2");
  await click(group.querySelector('.row-card-line[data-fork="legal"] button'));
  expect(route()).toEqual({ kind: "service", id: "legal" });
  await act(async () => navigate({ kind: "today" }));
  for (const id of ["waiting:rollout", "waiting:port:entitlements"]) {
    const fork = row(id).querySelector(".yours-where");
    expect(fork?.querySelector("button")).toBeNull();
    expect(fork?.querySelector("span.today-fork-name")).not.toBeNull();
  }
});

it("keeps the 6 Nov unread rollout PRs on Yours without counting them as to do", async () => {
  const snapshot = loadFixture("snapshot-1106.json");
  const lines = snapshot.briefing.lines ?? [];
  const group = lines.find(({ rollout }) => rollout);
  if (!group) throw new Error("6 Nov has template sync PRs");
  await render(snapshot);
  expect(chips("yours")).toEqual(["bad 1 blocked", "warn 15+ to do"]);
  const status = row(group.id).querySelector(".yours-status");
  expect(status?.textContent).toBe("?not read");
  expect(status?.querySelector(".today-gap")).toBeNull();
  for (const member of group.members) {
    expect(todayRowOf(lines, member.id)).toEqual({ kind: "line", id: group.id });
    expect(
      row(group.id)
        .querySelector(`.row-card-line[data-fork="${member.fork}"] .row-card-links a`)
        ?.getAttribute("href"),
    ).toBe(member.primary?.url);
  }
  await act(async () => navigate({ kind: "today", station: "template" }));
  expect(todayRowOf(lines, "rollout")).toEqual({ kind: "line", id: group.id });
  expect(
    [...container.querySelectorAll<HTMLElement>(`[data-line="${group.id}"] [data-item-id]`)].map(
      ({ dataset }) => dataset.itemId,
    ),
  ).toEqual(group.members.map(({ id }) => id));
  for (const member of group.members)
    expect(row(group.id, member.id).querySelector(".yours-open a")?.getAttribute("href")).toBe(
      member.primary?.url,
    );
});

it("one alert on two forks opens a card of both forks and its step, keeping its count", async () => {
  const body = loadFixture("snapshot-busy.json");
  const alert = body.briefing.lines?.find(
    ({ id }) => id === "waiting:security:dependabot:fixture-library",
  );
  const member = alert?.members[0];
  if (!alert || !member) throw new Error("Busy has its fixture-library alert");
  alert.forks = ["register", "notification"];
  member.fork = "2 forks";
  member.primary = {
    label: "package async-http-client",
    url: "https://github.com/Azure/osdu-spi-register/security/dependabot/4",
    kind: "other",
  };
  await render(body);
  const tr = row(alert.id);
  expect(tr.querySelector(".yours-where .row-card-pill")?.textContent).toBe("2 forks");
  expect(cardForks(tr)).toEqual(["register", "notification"]);
  expect(
    tr.querySelector('.yours-where .row-card-line[data-fork="register"] a')?.getAttribute("href"),
  ).toBe(member.primary.url);
  expect(tr.querySelector('.yours-where .row-card-line[data-fork="notification"] a')).toBeNull();
  expect(tr.querySelector(".yours-where .row-card-lead")?.textContent).toBe(
    plainTitle(alert.steps[0] ?? ""),
  );
  expect(tr.querySelector(".yours-status")?.textContent).toBe("1critical");
  expect(tr.querySelector(".yours-where .row-card-foot > span")?.textContent).toBe(
    plainTitle(member.cause),
  );
  expect(tr.querySelector(".yours-where .ask-about")).not.toBeNull();
  expect(tr.querySelector(".yours-what .row-card-lead")?.textContent).toBe(
    plainTitle(alert.steps[0] ?? ""),
  );
  expect(tr.querySelector(".yours-what .row-card-foot > span")?.textContent).toBe(
    plainTitle(member.cause),
  );
});

it("offers Ask about this on a To do group's card", async () => {
  const body = nov16();
  await render(body);
  const groups = [...container.querySelectorAll<HTMLElement>(".yours-row")].filter(
    (tr) => tr.dataset.memberIds?.includes(" ") && tr.querySelector(".yours-where .row-card-pill"),
  );
  expect(groups.length).toBeGreaterThan(0);
  for (const tr of groups) expect(tr.querySelector(".yours-where .ask-about")).not.toBeNull();
});

it("a marked row is drawn marked, not only focused", async () => {
  await render();
  await act(async () => setOpenSelection(todayRowOf(lines, "blocked:halt:crs-conversion")));
  const style = document.createElement("style");
  style.textContent = readFileSync("apps/window/src/views/today/table.css", "utf8");
  document.head.append(style);
  try {
    const marked = getComputedStyle(row("blocked:halt:crs-conversion"));
    expect(marked.boxShadow).toContain("inset");
    const other = container.querySelector(".yours-row:not([data-open])");
    if (!other) throw new Error("Today draws other rows");
    expect(getComputedStyle(other).boxShadow).not.toContain("inset");
  } finally {
    style.remove();
  }
});

it("a marked row clears on a click elsewhere on Today", async () => {
  await render();
  await act(async () => setOpenSelection(todayRowOf(lines, "blocked:halt:crs-conversion")));
  expect(row("blocked:halt:crs-conversion").hasAttribute("data-open")).toBe(true);
  await act(async () => {
    section("waiting")?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  });
  expect(openSelection()).toBeNull();
  expect(row("blocked:halt:crs-conversion").hasAttribute("data-open")).toBe(false);
});

it("a Maintenance row's card keeps its step and does not repeat that nothing is running", async () => {
  const body = nov16();
  const halt = lines.find(({ id }) => id === "blocked:halt:crs-conversion");
  const [first] = halt?.members ?? [];
  if (!halt || !first) throw new Error("The halt row has its member");
  const { deadline: _, ...member } = first;
  const words = {
    cause: "In maintenance since 07:50 with nothing running to clear it.",
    effect: "Nothing else waits on it.",
    steps: ["Re-dispatch the Refresh, Upgrade or Reset that left it in maintenance."],
  };
  body.briefing.lines = [
    {
      ...halt,
      ...words,
      id: "blocked:stack:maintenance",
      subject: "Environment",
      headline: "Maintenance: nothing is running to clear it",
      what: "Maintenance",
      detail: "nothing is running to clear it",
      members: [
        {
          ...member,
          ...words,
          id: "stack:maintenance",
          ids: ["stack:maintenance"],
          fork: "Environment",
        },
      ],
    },
  ];
  await render(body);
  const tr = row("blocked:stack:maintenance");
  expect(tr.querySelector(".yours-what .row-card-lead")?.textContent).toBe(words.steps[0]);
});

it("keeps a fleet operation's subject as Where instead of saying 0 forks", () => {
  const source = lines[0];
  if (!source) throw new Error("Recorded Today has a line");
  const line = structuredClone(source);
  line.subject = "7 forks";
  line.forks = ["fleet"];
  line.members = line.members.map((member) => ({ ...member, fork: "fleet" }));
  expect(rowWhere(line)).toBe("7 forks");
});

it("one triangle beside When opens Evidence for a row's own source, and a member repeats no group gap", async () => {
  await render();
  const storage = row("waiting:gate2:storage");
  expect(storage.querySelector(".yours-when")?.firstElementChild?.matches(".today-gap")).toBe(true);
  expect(storage.querySelector(".yours-status .today-gap")).toBeNull();
  expect(storage.querySelector(".today-gap")?.getAttribute("aria-label")).toMatch(
    /^Not read: Validation Summary job/,
  );
  expect(storage.querySelector(".today-gap")?.textContent).toBe("");
  await click(storage.querySelector(".today-gap"));
  expect(route()).toMatchObject({
    kind: "evidence",
    from: { kind: "today" },
    selection: { kind: "item", id: "gate2:storage" },
  });

  await act(async () => navigate({ kind: "today" }));
  const group = row("waiting:blocker:stack:lanes:gate2");
  expect(group.querySelector(".today-gap")).not.toBeNull();
  expect(cardForks(group)).toHaveLength(5);
  expect(card(group)?.querySelector(".today-gap")).toBeNull();
  await click(group.querySelector(".today-gap"));
  expect(route()).toMatchObject({
    kind: "evidence",
    selection: { kind: "line", id: "waiting:blocker:stack:lanes:gate2" },
  });
});

it("a member's age refreshes from its object's time, without another sweep", async () => {
  vi.useFakeTimers();
  vi.setSystemTime("2026-11-17T00:02:00.000Z");
  await render();
  const unit = row("waiting:upgrade:os-core-common").querySelector(
    '.row-card-line[data-fork="unit"]',
  );
  expect(unit?.querySelector(".row-card-note")?.textContent).toBe("10d");
  expect(unit?.textContent).not.toContain("59d");
  expect(row("waiting:release-approval").querySelector(".yours-when")?.textContent).toBe("7d ago");
  vi.setSystemTime("2026-11-18T00:02:00.000Z");
  await act(async () => vi.advanceTimersByTime(60_000));
  expect(unit?.querySelector(".row-card-note")?.textContent).toBe("11d");
  for (const [raw, shown] of [
    ["12s", "12s"],
    ["33m", "33m"],
    ["23h", "23h"],
    ["24h", "1d"],
    ["35h", "1d"],
    ["36h", "2d"],
    ["1d", "1d"],
    ["1d 11h", "1d"],
    ["1d 12h", "2d"],
    ["1d 23h", "2d"],
    ["2d", "2d"],
    ["59h", "2d"],
    ["60h", "3d"],
    ["83h", "3d"],
    ["84h", "4d"],
    ["6d 22h", "7d"],
  ]) {
    expect(ageInOneUnit(raw), raw).toBe(shown);
  }
});

it.each([
  ["America/Chicago", "Tue 18:00 · open 6d. Before the next upstream sync, 11-17 18:00"],
  ["UTC", "Wed 00:00 · open 6d. Before the next upstream sync, 11-18 00:00"],
  ["Asia/Kathmandu", "Wed 05:45 · open 6d. Before the next upstream sync, 11-18 05:45"],
  ["Pacific/Kiritimati", "Wed 14:00 · open 6d. Before the next upstream sync, 11-18 14:00"],
])("a deadline is a chip with exact words in controlled TZ=%s", async (zone, expectedTip) => {
  process.env.TZ = zone;
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime("2026-11-17T00:00:00.000Z");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { TodayTable } = await import("./Table.js");
  const body = nov16();
  const waiting = body.briefing.lines?.find(({ id }) => id === "waiting:release-approval");
  const halt = body.briefing.lines?.find(({ id }) => id === "blocked:halt:crs-conversion");
  if (!waiting || !halt?.deadline) throw new Error("16 Nov has a halt with a deadline");
  waiting.deadline = { at: "2026-11-17T02:00:00Z", reason: "Dispatch before the scheduled sync" };
  container = document.createElement("div");
  container.className = "today";
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<TodayTable snapshot={body} />));
  unmount = () => act(async () => root.unmount());
  const chip = row(halt.id).querySelector(".yours-when .yours-due");
  expect(chip?.getAttribute("data-tone")).toBe("bad");
  expect(chip?.getAttribute("aria-label")).toBe(`in 1d. ${expectedTip}`);
  expect(chip?.getAttribute("data-tip")).toBe(expectedTip);
  expect(chip?.getAttribute("tabindex")).toBe("0");
  expect(chip?.textContent).toBe("in 1d");
  const amber = row(waiting.id).querySelector(".yours-due");
  expect(amber?.getAttribute("data-tone")).toBe("warn");
  expect(amber?.getAttribute("aria-label")).toContain("Dispatch before the scheduled sync");
  expect(row("blocked:sync-run:indexer").querySelector(".yours-due")).toBeNull();
});

it("refreshes the deadline age on its countdown tick and says overdue deadlines are due", async () => {
  process.env.TZ = "UTC";
  vi.useFakeTimers();
  vi.setSystemTime("2026-11-17T00:00:00.000Z");
  const body = nov16();
  const halt = body.briefing.lines?.find(({ id }) => id === "blocked:halt:crs-conversion");
  if (!halt) throw new Error("16 Nov has its halt");
  halt.deadline = { at: "2026-11-17T00:01:00.000Z", reason: "Act now" };
  for (const member of halt.members) member.since = "2026-11-16T00:01:00.000Z";
  await render(body);
  const chip = () => row(halt.id).querySelector(".yours-due");
  expect(chip()?.textContent).toBe("in 1m");
  expect(chip()?.getAttribute("data-tip")).toContain("open 23h");
  await act(async () => vi.advanceTimersByTime(60_000));
  expect(chip()?.textContent).toBe("due");
  expect(chip()?.getAttribute("aria-label")).toMatch(/^due\./);
  expect(chip()?.getAttribute("data-tip")).toContain("open 1d");
});

it("a group's What is its noun with no names line, its forks only on the card", async () => {
  await render();
  const group = lines.find(({ id }) => id === "waiting:blocker:stack:lanes:gate2");
  if (!group) throw new Error("16 Nov has the red lanes group");
  const head = row(group.id);
  expect(head.querySelector(".yours-what button")).toBeNull();
  expect(head.querySelector(".yours-what span")?.textContent).toBe(
    plainTitle(group.what ?? group.headline),
  );
  expect(head.querySelector(".yours-what small")?.textContent ?? "").not.toContain(
    [...new Set(group.members.map(({ fork }) => fork))].join(", "),
  );
  expect(container.querySelectorAll(`[data-line="${group.id}"] .yours-row`)).toHaveLength(1);
});

it("core's noun and detail read in What", async () => {
  const body = loadFixture("snapshot-bad.json");
  const line = body.briefing.lines?.find(({ what, detail }) => what && detail);
  if (!line?.what || !line.detail) throw new Error("The bad morning supplies core row words");
  await render(body);
  const what = row(line.id).querySelector(".yours-what");
  const words = what?.querySelector(".row-card-trigger, span[title]");
  expect(words?.textContent).toBe(line.what);
  expect(what?.querySelector("small")?.textContent).toBe(line.detail);
});

describe("a new dot marks a row only against a look on an earlier day", () => {
  const morning = (newFrom: string | undefined, since?: string) => {
    const body = nov16();
    const today = body.briefing.today;
    if (!today) throw new Error("16 Nov has a summary");
    if (newFrom) today.newFrom = newFrom;
    else delete today.newFrom;
    for (const line of body.briefing.lines ?? [])
      for (const member of line.members) {
        delete member.since;
        if (since && line.id === "blocked:halt:crs-conversion") member.since = since;
      }
    return body;
  };
  const LOOK = "2026-11-16T08:00:00Z";
  const dots = () => [...container.querySelectorAll(".yours-new")];

  it("a later since gives the dot, named for the time", async () => {
    await render(morning(LOOK, "2026-11-16T09:00:00Z"));
    expect(dots()).toHaveLength(1);
    expect(row("blocked:halt:crs-conversion").querySelector(".yours-new")).not.toBeNull();
    expect(dots()[0]?.getAttribute("aria-label")).toMatch(/^New since /);
  });

  it("with no earlier look gives none", async () => {
    await render(morning(undefined, "2026-11-16T09:00:00Z"));
    expect(dots()).toHaveLength(0);
  });

  it("an earlier since, or a member with no since, is never new", async () => {
    await render(morning(LOOK, "2026-11-16T07:00:00Z"));
    expect(dots()).toHaveLength(0);
    await unmount();
    container.remove();
    await render(morning(LOOK));
    expect(dots()).toHaveLength(0);
  });
});

describe("a rollout row draws its bar across the forks with the tally beneath", () => {
  const rollout = (
    tally: NonNullable<NonNullable<ViewSnapshot["briefing"]["lines"]>[number]["rollout"]>["tally"],
  ) => {
    const body = loadFixture("snapshot-calm.json");
    const line = body.briefing.lines?.find((l) => l.rollout);
    if (!line?.rollout) throw new Error("The calm morning has a rollout");
    if (tally) line.rollout.tally = tally;
    return { body, line };
  };

  it("draws one segment per fork in track order; its card lists members, then forks with no PR", async () => {
    const { body, line } = rollout([
      { state: "to-dispatch", forks: ["partition"] },
      { state: "not-started", forks: ["unit", "search"] },
      { state: "to-review", forks: ["legal", "file"] },
      { state: "checking", forks: ["schema"] },
      { state: "merged", forks: ["indexer-queue"] },
      { state: "not-read", forks: ["indexer"] },
    ]);
    line.members = line.members
      .slice(0, 2)
      .map((m, i) => ({ ...m, fork: ["legal", "file"][i] ?? m.fork }));
    await render(body);
    const head = row(line.id);
    const bar = head.querySelector(".today-rollout-bar");
    expect(bar?.getAttribute("role")).toBe("img");
    expect(bar?.getAttribute("aria-label")).toBe(
      "Rollout across 8 forks: 1 to dispatch, 2 not started, 2 to review, 1 checking, 1 merged, 1 not read",
    );
    expect(
      [...(bar?.querySelectorAll<HTMLElement>(".today-rollout-seg") ?? [])].map(
        ({ dataset }) => `${dataset.fork}:${dataset.state}`,
      ),
    ).toEqual([
      "partition:to-dispatch",
      "unit:not-started",
      "search:not-started",
      "legal:to-review",
      "file:to-review",
      "schema:checking",
      "indexer-queue:merged",
      "indexer:not-read",
    ]);
    const withoutPr = line.rollout?.withoutPr.filter((fork) => !["legal", "file"].includes(fork));
    expect(cardForks(head)).toEqual(["legal", "file", ...(withoutPr ?? [])]);
  });

  it("keeps an older status-less move readable as to do", async () => {
    const { body, line } = rollout([]);
    delete line.status;
    const n = todayCounts({ lines: [line] }).waiting;
    await render(body);
    expect(row(line.id).querySelector(".yours-status")?.textContent).toBe(`${n}to do`);
  });

  it("each Template row keeps its tally", async () => {
    const { body, line } = rollout([
      { state: "merged", forks: ["partition", "legal"] },
      { state: "to-review", forks: ["file"] },
      { state: "to-dispatch", forks: ["unit", "search"] },
    ]);
    const lines = body.briefing.lines ?? [];
    line.members = line.members.slice(0, 1).map((m) => ({ ...m, fork: "file" }));
    line.subject = "1 fork";
    lines.push({ ...line, id: `${line.id}:template`, subject: "Template", members: [] });
    await render(body);
    expect(row(line.id).querySelectorAll(".today-rollout-seg")).toHaveLength(5);
    const template = row(`${line.id}:template`);
    expect(template.querySelectorAll(".today-rollout-seg")).toHaveLength(5);
  });

  it.each([
    [{ dispatch: 2, review: 1 }, "2 to dispatch"],
    [{ dispatch: 0, review: 3 }, "3 to review"],
    [{ dispatch: 0, review: 0 }, "2"],
  ])(
    "the flow's Template cell reads core's owed stages %o, with no rollout row on Yours",
    async (owed, says) => {
      const { body } = rollout(undefined);
      body.briefing.lines = (body.briefing.lines ?? []).filter((l) => !l.rollout);
      const figure = body.briefing.today?.fleet?.doors.find(({ id }) => id === "template");
      if (!figure) throw new Error("The calm morning has a Template door");
      Object.assign(figure, { count: 2, owed });
      await render(body);
      expect(value("template")).toBe(says);
    },
  );
});

it("a single row's card says its cause, then its step, never its effect", async () => {
  const body = nov16();
  body.briefing.lines = structuredClone(lines).map((line) =>
    line.id === "waiting:upgrade:os-core-common"
      ? { ...line, members: line.members.slice(0, 1) }
      : line,
  );
  const line = body.briefing.lines.find(({ id }) => id === "waiting:upgrade:os-core-common");
  if (!line) throw new Error("16 Nov waits on an upgrade");
  for (const said of [line, ...line.members]) {
    said.cause = "The sync PR carries a change that needs the newer library.";
    said.effect = "Two later syncs queue behind it.";
  }
  await render(body);
  const lead = row(line.id).querySelector(".yours-what .row-card-lead")?.textContent;
  expect(lead).toContain("needs the newer library");
  expect(lead).not.toContain("queue behind it");
});

it("keeps the shared calm line with no actionable rows, then draws lower sections without them", async () => {
  const calm = nov16();
  calm.briefing.lines = [];
  delete calm.briefing.today;
  await render(calm);
  expect(container.querySelector(".today-table")?.textContent).toBe("No action needed");
  expect(chips("yours")).toEqual([]);
  await unmount();
  container.remove();
  const older = nov16();
  delete older.briefing.lines;
  await render(older);
  expect(sections()).toEqual(["moving", "history"]);
  expect(container.querySelector(".today-calm")).toBeNull();
  expect(lowerRow("moving", "lane:partition")).toBeDefined();
  await act(async () => navigate({ kind: "today", station: "integration" }));
  expect(sections()).toEqual([]);
  await unmount();
  container.remove();
  delete older.briefing.today;
  await render(older);
  expect(container.querySelector("[role=tabpanel]")?.textContent).toBe("");
});

it("has six tabs, and Overview holds every section in order", async () => {
  await render();
  expect(
    [...container.querySelectorAll<HTMLElement>("[data-today-tab]")].map((t) => t.textContent),
  ).toEqual([
    "Overview3 blocked22 to do",
    "Forks1 blocked",
    "Template7 to do",
    "Stack",
    "Releases",
    "Security",
  ]);
  expect(sections()).toEqual(["blocked", "waiting", "moving", "can-wait", "history"]);
  expect(
    ["blocked", "waiting", "moving", "can-wait", "history"].map(
      (id) => section(id)?.querySelector("h2")?.textContent,
    ),
  ).toEqual(["Blocked", "To do", "Automation", "Backlog", "Activity"]);
  expect(cells(lowerRow("moving", "lane:partition"))).toEqual([
    "partition",
    "Environment lane",
    "1running",
    "Environment ›",
    "",
  ]);
  expect(cells(lowerRow("history", "history:sync")).slice(0, 4)).toEqual([
    "4+ forks",
    "Upstream sync",
    "3+failed1+new",
    "Upstream ›",
  ]);
  expect(
    lowerRow("history", "history:sync")
      .querySelector(".yours-status [title]")
      ?.getAttribute("title"),
  ).toBe("indexer, search, crs-conversion");
});

it("shows the 6 Nov complete shape as not read on Template with its release PR count", async () => {
  const body = loadFixture("snapshot-1106.json");
  for (const area of body.areas) area.envelope.state = "fresh";
  if (body.security) {
    body.security.read = true;
    body.security.unread = [];
  }
  if (body.releases.next) body.releases.next.groups = [];
  delete body.releases.today;
  await render(body);
  expect(chips("template")).toEqual(["warn 1+ to do", "warn "]);
  expect(tab("template")?.querySelector('[role="img"][aria-label="Not read"]')).not.toBeNull();
  for (const id of ["stack", "releases", "security"])
    expect(tab(id)?.querySelectorAll(".today-tab-count")).toHaveLength(0);
});

it("shows the unread Security source as a triangle, not zero, on the saved snapshot", async () => {
  await render(loadFixture("snapshot-1106.json"));
  const mark = tab("security")?.querySelector('[role="img"][aria-label="Not read"]');
  expect(mark?.getAttribute("aria-label")).toBe("Not read");
  expect(tab("security")?.textContent).not.toContain("0");
});

it("keeps the Template and a calm Environment cell on their places, and names an unread cell without a ?", async () => {
  const body = whole();
  const fleet = body.briefing.today?.fleet;
  const upstream = fleet?.stations.find(({ id }) => id === "upstream");
  if (!fleet || !upstream) throw new Error("16 Nov has its fleet");
  body.briefing.lines = [];
  fleet.environment = { state: "ready", version: "v1.0.0", lanes: 0, notRead: [] };
  Object.assign(upstream, { stopped: [], inProgress: [], behind: undefined, notRead: ["legal"] });
  await render(body, "#today/forks");
  const hit = station("upstream")?.querySelector(".fleet-hit");
  expect(hit?.getAttribute("aria-label")).toContain("Not read");
  expect(hit?.getAttribute("aria-label")).not.toContain("?");
  expect(station("environment")?.querySelector(".fleet-hit")?.getAttribute("href")).toBe(
    "#today/stack",
  );
  await click(door("template"));
  expect(window.location.hash).toBe("#today/template");
});

describe.each(["#today", "#today/forks"] as const)("flow filters from %s", (hash) => {
  it.each([
    ["sync", "warn", "Sync PR"],
    ["sync", "bad", "Sync PR"],
    ["integration", "warn", "Integration"],
    ["integration", "bad", "Integration"],
    ["main", "bad", "Main"],
  ] as const)("opens %s's %s cell in filtered Overview", async (id, tone, label) => {
    const body = whole();
    const fleet = body.briefing.today?.fleet;
    const base = body.briefing.lines?.[0];
    const member = base?.members[0];
    const figure = fleet?.stations.find(({ id: stationId }) => stationId === id);
    if (!fleet || !base || !member || !figure) throw new Error(`The fixture has ${id}`);
    if (id === "main") {
      figure.stopped = ["legal"];
      figure.red = ["legal"];
    } else {
      Object.assign(figure, {
        count: 1,
        forks: ["legal"],
        stopped: tone === "bad" ? ["legal"] : [],
        red: tone === "bad" ? ["legal"] : [],
        inProgress: [],
        waitingOnClock: [],
        waitingOnPerson: [],
      });
      body.briefing.lines = [
        {
          ...base,
          id: `${tone}:${id}`,
          section: tone === "bad" ? "blocked" : "waiting",
          status: [{ n: 1, word: tone === "bad" ? "failing" : "to do" }],
          forks: ["legal"],
          members: [
            {
              ...member,
              id: `${tone}:${id}:legal`,
              ids: [`${tone}:${id}:legal`],
              fork: "legal",
              station: id,
            },
          ],
        },
      ];
    }
    await render(body, hash);
    const hit = station(id)?.querySelector(".fleet-hit");
    expect(station(id)?.getAttribute("data-tone")).toBe(tone);
    expect(hit?.getAttribute("title")).toContain(`Shows ${label} in Overview`);
    await click(station(id));
    expect(route()).toEqual({ kind: "today", station: id });
    await click(station(id));
    expect(route()).toEqual({ kind: "today" });
  });
});

it("counts Yours and each section with the shared count, whole and filtered", async () => {
  const body = whole();
  const group = body.briefing.lines?.find(({ id }) => id === "waiting:upgrade:os-core-common");
  const moved = group?.members[0];
  if (!group || !moved) throw new Error("16 Nov has the os-core-common group");
  moved.station = "integration";
  await render(body);
  expect(chips("yours")).toEqual(["bad 3 blocked", "warn 22 to do"]);
  expect([headCount("blocked"), headCount("waiting")]).toEqual(["Blocked", "To do"]);
  expect(scope()).toBeUndefined();

  await act(async () => navigate({ kind: "today", station: "sync" }));
  expect(chips("yours")).toEqual(["bad 3 blocked", "warn 22 to do"]);
  expect(scope()).toBe("Sync PR · 4 to do");
  expect([headCount("blocked"), headCount("waiting")]).toEqual([undefined, "To do"]);

  await act(async () => navigate({ kind: "today", station: "integration" }));
  expect(scope()).toBe("Integration · 10 to do");
  expect(headCount("waiting")).toBe("To do");

  await act(async () => navigate({ kind: "today", station: "template" }));
  expect(scope()).toBe("Template · 7 to do");
  expect(headCount("waiting")).toBe("To do");

  await act(async () => navigate({ kind: "today", station: "upstream" }));
  expect(scope()).toBe("Upstream · 3 blocked");
  expect([headCount("blocked"), headCount("waiting")]).toEqual(["Blocked", undefined]);
});

it("draws only the split that has a count, and no chip when both have none", async () => {
  const body = nov16();
  body.briefing.lines = lines.filter(({ section }) => section === "waiting");
  await render(body);
  expect(chips("yours")).toEqual(["warn 22 to do"]);
  await unmount();
  container.remove();
  body.briefing.lines = lines.filter(({ section }) => section === "blocked");
  await render(body);
  expect(chips("yours")).toEqual(["bad 3 blocked"]);
});

it.each([
  ["release", "3 blocked", "22+ to do"],
  ["dependabot", "3 blocked", "22+ to do"],
  ["other", "3 blocked", "22+ to do"],
] as const)("maps an unread %s door to its Today sections", async (id, blocked, todo) => {
  const body = whole();
  const door = body.briefing.today?.fleet?.doors.find((entry) => entry.id === id);
  if (!door) throw new Error(`The fleet has ${id}`);
  door.notRead = ["legal"];
  await render(body);
  expect(chips("yours")).toEqual([`bad ${blocked}`, `warn ${todo}`]);
});

it("maps the Environment figure's unread sources to their Today sections", async () => {
  const body = whole();
  const fleet = body.briefing.today?.fleet;
  if (!fleet) throw new Error("16 Nov has its fleet");
  fleet.environment.notRead = ["legal"];
  await render(body);
  expect(chips("yours")).toEqual(["bad 3 blocked", "warn 22+ to do"]);
  await unmount();
  container.remove();

  fleet.environment = { state: "unread", notRead: [] };
  await render(body);
  expect(chips("yours")).toEqual(["bad 3+ blocked", "warn 22+ to do"]);
});

/** One Blocked and one To do row on each of the five filters. */
function everyStation(): ViewSnapshot {
  const body = whole();
  const all = body.briefing.lines ?? [];
  const blocked = all.find(({ id }) => id === "blocked:halt:crs-conversion");
  const waiting = all.find(({ id }) => id === "waiting:gate2:storage");
  if (!blocked || !waiting) throw new Error("16 Nov has a halt and an integration review");
  body.briefing.lines = [blocked, waiting].flatMap((line) =>
    STATIONS.map((station) => {
      const copy = structuredClone(line);
      copy.id = `${line.section}:${station}`;
      for (const member of copy.members) {
        member.id = `${station}:${line.section}`;
        member.ids = [member.id];
        if (station === "main") delete member.station;
        else member.station = station;
      }
      return copy;
    }),
  );
  return body;
}

const STATIONS = ["upstream", "sync", "integration", "main", "template"] as const;
const EXACT = "1 blocked · 1 to do";
const BLOCKED = "1+ blocked · 1 to do";
const TODO = "1 blocked · 1+ to do";
const BOTH = "1+ blocked · 1+ to do";

async function filtered() {
  const texts: string[] = [];
  for (const station of STATIONS) {
    await act(async () => navigate({ kind: "today", station }));
    texts.push(scope()?.split(" · ").slice(1).join(" · ") ?? "");
  }
  return texts;
}

it.each([
  ["upstream", "5+ blocked", "5+ to do", [BOTH, EXACT, EXACT, EXACT, EXACT]],
  ["sync", "5+ blocked", "5+ to do", [EXACT, BOTH, EXACT, EXACT, EXACT]],
  ["integration", "5+ blocked", "5+ to do", [EXACT, EXACT, BOTH, EXACT, EXACT]],
  ["main", "5+ blocked", "5 to do", [EXACT, EXACT, EXACT, BLOCKED, EXACT]],
  ["template", "5+ blocked", "5+ to do", [EXACT, EXACT, EXACT, EXACT, BOTH]],
] as const)(
  "maps an unread %s station to its Today sections, whole and filtered",
  async (id, blocked, todo, scopes) => {
    const body = everyStation();
    const fleet = body.briefing.today?.fleet;
    const figure = [...(fleet?.stations ?? []), ...(fleet?.doors ?? [])].find((f) => f.id === id);
    if (!figure) throw new Error(`The fleet has ${id}`);
    figure.notRead = ["legal"];
    await render(body);
    expect(chips("yours")).toEqual([`bad ${blocked}`, `warn ${todo}`]);
    expect(await filtered()).toEqual(scopes);
  },
);

it("reads unread template coverage as an unread Template station", async () => {
  const body = everyStation();
  const door = body.briefing.today?.fleet?.doors.find(({ id }) => id === "template");
  if (!door) throw new Error("16 Nov has its Template door");
  door.coverage = { target: "", merged: 0, checking: 0, of: 0, read: false, complete: false };
  await render(body);
  const gap = container.querySelector('[data-door="template"] .today-gap');
  expect(gap?.getAttribute("data-tip")).toBe("Not read: Template coverage");
  expect(chips("yours")).toEqual(["bad 5+ blocked", "warn 5+ to do"]);
  expect(await filtered()).toEqual([EXACT, EXACT, EXACT, EXACT, BOTH]);
});

it.each([
  ["fleet", "5+ blocked", "5+ to do", [BOTH, BOTH, BOTH, BLOCKED, BOTH]],
  ["github", "5+ blocked", "5+ to do", [BLOCKED, BOTH, BOTH, EXACT, BOTH]],
  ["runs", "5+ blocked", "5+ to do", [BLOCKED, EXACT, TODO, BLOCKED, BOTH]],
  ["approvals", "5 blocked", "5+ to do", [EXACT, EXACT, EXACT, EXACT, EXACT]],
  ["lifecycle", "5+ blocked", "5+ to do", [EXACT, BOTH, BOTH, EXACT, EXACT]],
  ["details", "5+ blocked", "5+ to do", [EXACT, BLOCKED, BOTH, EXACT, TODO]],
  ["upstream", "5+ blocked", "5+ to do", [BOTH, EXACT, EXACT, EXACT, EXACT]],
  ["radar", "5 blocked", "5+ to do", [TODO, EXACT, EXACT, EXACT, EXACT]],
  ["template", "5+ blocked", "5+ to do", [EXACT, EXACT, EXACT, EXACT, BOTH]],
  ["auth", "5 blocked", "5 to do", [EXACT, EXACT, EXACT, EXACT, EXACT]],
  ["security", "5 blocked", "5+ to do", [EXACT, EXACT, EXACT, EXACT, EXACT]],
] as const)(
  "maps an unread %s source to its Today sections, whole and filtered",
  async (area, blocked, todo, scopes) => {
    const body = everyStation();
    for (const source of body.areas) source.envelope.state = "fresh";
    const source = body.areas.find((entry) => entry.area === area);
    if (!source) throw new Error(`Fixture needs ${area}`);
    source.envelope.state = "unread";
    await render(body);
    expect(chips("yours")).toEqual([`bad ${blocked}`, `warn ${todo}`]);
    expect(await filtered()).toEqual(scopes);
  },
);

it("draws a row's not-read mark before When, and Status keeps its pairs and their +", async () => {
  const body = whole();
  const rollout = body.briefing.lines?.find(({ id }) => id === "waiting:rollout");
  if (!rollout?.members[0]) throw new Error("16 Nov has its rollout");
  rollout.status = [
    { n: 12, word: "to dispatch", atLeast: true },
    { n: 4, word: "to review" },
  ];
  rollout.members[0].evidence.notRead = ["the template read"];
  await render(body);
  const status = container.querySelector('[data-line-id="waiting:rollout"] > .yours-status');
  const when = container.querySelector('[data-line-id="waiting:rollout"] > .yours-when');
  expect([...(status?.children ?? [])].map(({ textContent }) => textContent)).toEqual([
    "12+to dispatch",
    "4to review",
  ]);
  expect(when?.firstElementChild?.getAttribute("aria-label")).toMatch(
    /^Not read: the template read\./,
  );
  expect(when?.querySelector(".today-gap + .yours-due")).not.toBeNull();
});

it("says an Open pill's whole label on hover", async () => {
  await render(whole());
  const pill = container.querySelector('[data-line-id="waiting:gate2:storage"] .kit-link');
  expect(pill?.textContent).toBe("PR #83↗");
  expect(pill?.getAttribute("title")).toBe(
    "PR #83\nhttps://github.com/Azure/osdu-spi-storage/pull/83",
  );
});

it.each([
  [
    "security:dependabot:fixture-library",
    "other",
    "fixture-library",
    "Package↗",
    "fixture-library",
  ],
  ["security:dependabot:fixture-library", "pr", "PR #67", "PR #67↗", null],
  ["security:code:java/unsafe", "other", "package java/unsafe", "package java/unsafe↗", null],
] as const)("the pill of %s (%s) is named from its id", async (id, kind, label, text, name) => {
  const body = loadFixture("snapshot-busy.json");
  const found = body.briefing.lines?.find(({ members }) =>
    members.some((m) => m.id === "security:dependabot:fixture-library"),
  );
  const [member] = found?.members ?? [];
  if (!found || !member?.primary) throw new Error("The busy fixture has its package alert");
  const url = member.primary.url;
  const primary = { ...member.primary, kind, label };
  const held = { ...member, id, ids: [id], fork: "search", primary };
  const other = { ...held, id: "security:code:other", ids: ["security:code:other"], fork: "legal" };
  const pillOf = (root: Element | null | undefined) => {
    const pill = [...(root?.querySelectorAll(`.kit-link[href="${url}"]`) ?? [])].find(
      (link) => !link.closest(".yours-where"),
    );
    return [pill?.textContent, pill?.getAttribute("aria-label"), pill?.getAttribute("title")];
  };
  const drawn = [text, name, `${label}\n${url}`];

  body.briefing.lines = [{ ...found, members: [held] }];
  await render(body);
  expect(pillOf(row(found.id))).toEqual(drawn);
  await unmount();
  container.remove();

  body.briefing.lines = [{ ...found, members: [held, other] }];
  await render(body);
  expect(
    row(found.id).querySelector(`.row-card-line[data-fork="search"] .kit-link[href="${url}"]`),
  ).not.toBeNull();
});

it("leaves a fork whose pull request only fails out of the Forks tab's blocked badge", () => {
  const body = whole();
  const fleet = body.briefing.today?.fleet;
  const found = body.briefing.lines?.find(({ members }) =>
    members.some(({ station }) => station === "sync"),
  );
  const member = found?.members.find(({ station }) => station === "sync");
  if (!fleet || !found || !member) throw new Error("16 Nov has a sync PR to do");
  for (const service of body.services ?? [])
    for (const station of service.home?.stations ?? [])
      if (station.state === "stopped") station.state = "ready";
  const failing = (section: "waiting" | "blocked") => {
    body.briefing.lines = [
      {
        ...found,
        section,
        status: [{ n: 1, word: "failing" }],
        members: [member],
      } as typeof found,
    ];
    return blockedForks(body, fleet);
  };
  expect(failing("waiting")).toEqual([]);
  expect(failing("blocked")).toHaveLength(1);
});

/** The forks whose row on the Forks tab draws a red cell. */
const redForks = () =>
  [...container.querySelectorAll<HTMLElement>("[data-section=forks] tr[data-fork]")]
    .filter((tr) => tr.querySelector('.yours-chip[data-tone="bad"]'))
    .map(({ dataset }) => dataset.fork);

it("names the forks with a red cell on the Forks chip, and draws none when none has one", async () => {
  const body = whole();
  const fleet = body.briefing.today?.fleet;
  if (!fleet) throw new Error("16 Nov has its fleet");
  const blocked = blockedForks(body, fleet);
  expect(blocked.length).toBeGreaterThan(0);
  await render(body);
  const chip = tab("forks")?.querySelector(".today-tab-count");
  expect(chip?.textContent).toBe(`${blocked.length} blocked`);
  expect(chip?.getAttribute("title")).toBe(blocked.join(", "));
  await act(async () => navigate({ kind: "today", tab: "forks" }));
  const badge = () => tab("forks")?.querySelector(".today-tab-count");
  expect(redForks().length).toBeGreaterThan(0);
  expect(badge()?.textContent).toBe(`${redForks().length} blocked`);
  expect(badge()?.getAttribute("title")?.split(", ").sort()).toEqual(redForks().sort());
  await unmount();
  container.remove();

  for (const service of body.services ?? [])
    for (const station of service.home?.stations ?? [])
      if (station.state === "stopped") station.state = "ready";
  body.briefing.lines = (body.briefing.lines ?? []).filter(({ section }) => section !== "blocked");
  await render(body);
  expect(tab("forks")?.querySelector(".today-tab-count")).toBeNull();
  await act(async () => navigate({ kind: "today", tab: "forks" }));
  expect(container.querySelectorAll("[data-section=forks] tr[data-fork]").length).toBeGreaterThan(
    0,
  );
  expect(redForks()).toEqual([]);
  expect(badge()).toBeNull();
});

const sections = () =>
  [...container.querySelectorAll<HTMLElement>("[data-section]")].map(
    ({ dataset }) => dataset.section,
  );
const lowerRow = (section: string, id: string) => {
  const found = container.querySelector(`[data-section=${section}] .yours-row[data-row="${id}"]`);
  if (!found) throw new Error(`Missing ${section} row ${id}`);
  return found;
};
/** A row's Where, What, Status, Open and When. */
const cells = (tr: Element) => [...tr.children].slice(-5).map(({ textContent }) => textContent);

it("a calm morning says nothing is yours, then shows what moves, Can wait and the history", async () => {
  const calm = nov16();
  calm.briefing.lines = [];
  await render(calm);
  expect(container.querySelector(".today-calm")?.textContent).toBe("No action needed");
  expect(sections()).toEqual(["moving", "can-wait", "history"]);
  expect(yoursRows()).toHaveLength(0);
});

it.each([
  ["moving", "lane:partition", { kind: "today", tab: "stack" }],
  ["moving", "template", { kind: "today", tab: "template" }],
  ["moving", "sync", { kind: "upstream" }],
  ["history", "history:sync", { kind: "upstream" }],
  ["history", "history:template", { kind: "today", tab: "template" }],
])("the %s row %s opens its place, %o", async (section, id, place) => {
  await render(nov16());
  await click(lowerRow(section, id).querySelector(".yours-place"));
  expect(route()).toEqual(place);
  expect(opened()).toHaveLength(0);
});

it("an in-flight row names its fork and what runs, with its own link, age and what was not read", async () => {
  const body = nov16();
  const today = body.briefing.today as TodaySummary;
  today.moving.unshift({
    id: "rerun:indexer",
    label: "indexer",
    place: "line",
    time: "Now",
    count: 1,
    names: ["indexer"],
    what: "Main build rerunning",
    noun: "Main build",
    detail: "rerunning",
    fork: "indexer",
    link: { label: "Run", url: "https://github.com/o/indexer/actions/runs/1", kind: "run" },
    age: "3h",
    notRead: ["indexer's main run"],
  });
  await render(body);
  const tr = lowerRow("moving", "rerun:indexer");
  expect(cells(tr)).toEqual(["indexer", "Main buildrerunning", "1+running", "Run↗", "3h ago"]);
  expect(tr.querySelector(".yours-open a")?.getAttribute("href")).toBe(
    "https://github.com/o/indexer/actions/runs/1",
  );
  expect(tr.querySelector(".yours-place")).toBeNull();
  const gap = tr.querySelector(".today-gap");
  expect(gap?.getAttribute("aria-label")).toMatch(/^Not read: indexer's main run\./);
  await click(gap);
  expect(route()?.kind).toBe("evidence");
});

describe("the fleet flow filters Yours", () => {
  const atStation = (body: ViewSnapshot, id: string) =>
    (body.briefing.lines ?? []).flatMap(({ members }) =>
      members.filter((member) => member.station === id).map((member) => member.id),
    );

  it.each(["sync", "integration"])(
    "pressing %s shows exactly its members, Show all restores every row, and pressing again clears it",
    async (id) => {
      const body = whole();
      await render(body);
      const all = memberIds();
      const target = station(id);
      expect(target?.querySelector(".fleet-hit")?.tagName).toBe("BUTTON");
      await click(target);
      expect(route()).toEqual({ kind: "today", station: id });
      expect(target?.querySelector(".fleet-hit")?.getAttribute("aria-pressed")).toBe("true");
      expect(memberIds().sort()).toEqual(atStation(body, id).sort());
      expect(memberIds().length).toBeGreaterThan(0);
      for (const hidden of ["moving", "can-wait", "history"]) expect(section(hidden)).toBeNull();
      expect(scope()).toMatch(/^(Upstream|Sync PR|Integration|Template) · \d+ (blocked|to do)$/);
      expect(container.querySelector(".today-filter button")?.textContent).toBe("Show all");
      await click(container.querySelector(".today-filter button"));
      expect(route()).toEqual({ kind: "today" });
      expect(memberIds()).toEqual(all);
      expect(sections()).toEqual(["blocked", "waiting", "moving", "can-wait", "history"]);
      await click(station(id));
      await click(station(id));
      expect(route()).toEqual({ kind: "today" });
      expect(memberIds()).toEqual(all);
    },
  );

  it("pressing Sync PR keeps only a group's sync members", async () => {
    const body = whole();
    const group = body.briefing.lines?.find(({ id }) => id === "waiting:upgrade:os-core-common");
    const moved = group?.members[0];
    if (!group || !moved) throw new Error("16 Nov has the os-core-common group");
    moved.station = "integration";
    await render(body, "#today/yours/sync");
    const kept = group.members.slice(1).map(({ id }) => id);
    expect(memberIds()).toEqual(expect.arrayContaining(kept));
    expect(memberIds()).not.toContain(moved.id);
    expect(memberIds().sort()).toEqual(atStation(body, "sync").sort());
    expect(
      container.querySelectorAll('.yours-row[data-line-id="waiting:upgrade:os-core-common"]'),
    ).toHaveLength(kept.length);
  });

  it("a group filtered to its members draws each as its own row, named for its fork", async () => {
    const id = "waiting:upgrade:os-core-common";
    const body = whole();
    const group = body.briefing.lines?.find((line) => line.id === id);
    if (!group) throw new Error("16 Nov has the os-core-common group");
    for (const member of group.members.slice(2)) member.station = "integration";
    await render(body, "#today/yours/sync");
    const rows = [...container.querySelectorAll<HTMLElement>(`.yours-row[data-line-id="${id}"]`)];
    expect(rows.map((tr) => tr.querySelector(".today-fork-name")?.textContent)).toEqual(
      group.members.slice(0, 2).map(({ fork }) => fork),
    );
    expect(rows.every((tr) => tr.querySelector(".row-card-pill") === null)).toBe(true);
    expect(rows[0]?.querySelector(".today-fork-name")?.tagName).toBe("BUTTON");
  });

  it("Integration keeps the cascade wait through a partial read and names those forks", async () => {
    const body = whole();
    const integration = body.briefing.today?.fleet?.stations.find(({ id }) => id === "integration");
    if (!integration) throw new Error("16 Nov has its Integration figure");
    Object.assign(integration, {
      count: 0,
      forks: [],
      stopped: [],
      red: [],
      notRead: ["file"],
      waitingOnClock: ["search"],
    });
    await render(body, "#today/yours/integration");
    expect(value("integration")).toBe("1+ waiting");
    expect(chip("integration")?.getAttribute("data-tip")).toBe("Not read: file's integration PRs");
    expect(container.querySelector(".today-filter-note")?.textContent).toBe(
      "Waiting for cascade on search.",
    );
    expect(memberIds().sort()).toEqual(atStation(body, "integration").sort());
  });

  it("Main reads passing, failing and running in precedence order and only completes green", async () => {
    const body = whole();
    const stations = body.briefing.today?.fleet?.stations ?? [];
    const integration = stations.find(({ id }) => id === "integration");
    const main = stations.find(({ id }) => id === "main");
    if (!integration || !main) throw new Error("16 Nov has its Integration and Main figures");
    await render(body);
    expect(readout("main")).toEqual(["13 passing", undefined]);
    expect(station("main")?.dataset.tone).toBe("ok");
    await unmount();
    container.remove();

    Object.assign(main, { count: 11, forks: main.forks.slice(0, 11), notRead: ["file", "unit"] });
    await render(body);
    expect(readout("main")).toEqual(["11+ passing", undefined]);
    expect(station("main")?.dataset.tone).toBeUndefined();
    expect(chip("main")?.getAttribute("data-tip")).toBe("Not read: file and unit's main");
    await unmount();
    container.remove();

    Object.assign(integration, { stopped: ["unit"], red: ["unit"] });
    Object.assign(main, { stopped: ["search"] });
    await render(body);
    expect(value("integration")).toBe("8 · 1 failing");
    expect(readout("main")).toEqual(["1+ failing", "11+ passing"]);
    expect(station("main")?.dataset.tone).toBe("bad");
    await unmount();
    container.remove();

    Object.assign(main, { count: 0, forks: [], stopped: [] });
    await render(body);
    expect(value("main")).toBe("?");
    expect(station("main")?.className).toContain("fleet-cell--unknown");
    expect(station("main")?.textContent).not.toMatch(/passing|failing|·/);
  });

  it("red, value, running and clear resolve in that order for one station", async () => {
    const body = whole();
    body.briefing.lines = [];
    const upstream = body.briefing.today?.fleet?.stations.find(({ id }) => id === "upstream");
    if (!upstream) throw new Error("16 Nov has its Upstream figure");
    Object.assign(upstream, { stopped: ["search"], behind: ["file"], inProgress: ["unit"] });
    await render(body);
    expect(value("upstream")).toBe("1 stopped");
    expect(station("upstream")?.dataset.tone).toBe("bad");
    await unmount();
    container.remove();

    Object.assign(upstream, { stopped: [], count: 0, forks: [], behind: ["file", "unit"] });
    await render(body);
    expect(value("upstream")).toBe("2 behind");
    expect(station("upstream")?.dataset.tone).toBeUndefined();
    await unmount();
    container.remove();

    Object.assign(upstream, { behind: [], count: 0, forks: [], inProgress: ["unit"] });
    await render(body);
    expect(value("upstream")).toBe("1 running");
    expect(station("upstream")?.dataset.tone).toBe("work");
    await unmount();
    container.remove();

    upstream.inProgress = [];
    await render(body);
    expect(value("upstream")).toBe("0 behind");
    expect(station("upstream")?.dataset.tone).toBe("ok");
  });

  it("Integration resolves an open count, then a waiting fork, then another fork's run", async () => {
    const body = whole();
    body.briefing.lines = [];
    const integration = body.briefing.today?.fleet?.stations.find(({ id }) => id === "integration");
    if (!integration) throw new Error("16 Nov has its Integration figure");
    Object.assign(integration, {
      count: 0,
      forks: [],
      stopped: [],
      red: [],
      notRead: [],
      inProgress: ["unit"],
      waitingOnClock: ["search"],
      waitingOnPerson: [],
    });
    await render(body);
    expect(value("integration")).toBe("1 waiting");
    expect(station("integration")?.dataset.tone).toBeUndefined();
    expect(station("integration")?.querySelector(".fleet-hit")).toBeNull();
  });

  it("Integration shows running only when every open PR is running", async () => {
    const body = whole();
    body.briefing.lines = [];
    const integration = body.briefing.today?.fleet?.stations.find(({ id }) => id === "integration");
    if (!integration) throw new Error("16 Nov has its Integration figure");
    Object.assign(integration, {
      count: 1,
      forks: ["search"],
      stopped: [],
      red: [],
      notRead: [],
      inProgress: ["search"],
      waitingOnClock: [],
      waitingOnPerson: [],
    });
    await render(body);
    expect(value("integration")).toBe("1 running");
    expect(station("integration")?.dataset.tone).toBe("work");
  });

  it("a held Integration failure keeps the failing suffix and takes the rows' amber tone", async () => {
    await render(whole());
    expect(value("integration")).toBe("8 · 6 failing");
    expect(station("integration")?.dataset.tone).toBe("warn");
  });

  it.each([
    ["one failing PR", []],
    ["one failing PR ahead of a cascade", ["unit"]],
  ] as const)("always adds a failing count for %s", async (_, waitingOnClock) => {
    const body = whole();
    body.briefing.lines = [];
    const integration = body.briefing.today?.fleet?.stations.find(({ id }) => id === "integration");
    if (!integration) throw new Error("16 Nov has its Integration figure");
    Object.assign(integration, {
      count: 1,
      forks: ["search"],
      stopped: ["search"],
      red: ["search"],
      notRead: [],
      inProgress: [],
      waitingOnClock,
      waitingOnPerson: [],
    });
    await render(body);
    expect(value("integration")).toBe("1 · 1 failing");
    expect(station("integration")?.querySelector(".fleet-hit")?.getAttribute("aria-label")).toBe(
      "Integration, 1 open, 1 failing",
    );
    expect(station("integration")?.dataset.tone).toBeUndefined();
  });

  it("a failing Main always moves from Forks to its Yours filter", async () => {
    const body = whole();
    const figure = body.briefing.today?.fleet?.stations.find(({ id }) => id === "main");
    const line = body.briefing.lines?.[0];
    const member = line?.members[0];
    if (!figure || !line || !member) throw new Error("16 Nov has Main and a line");
    figure.stopped = ["search"];
    line.id = "blocked:main";
    line.section = "blocked";
    line.headline = "Main build failed";
    line.members = [
      {
        ...member,
        id: "main:search",
        ids: ["main:search"],
        fork: "search",
      },
    ];
    await render(body, "#today/forks");
    await click(station("main"));
    expect(route()).toEqual({ kind: "today", station: "main" });
    expect(tab("yours")?.getAttribute("aria-selected")).toBe("true");
    expect(memberIds()).toEqual(["main:search"]);
    expect(scope()).toBe("Main · 1 blocked");
    await click(station("main"));
    expect(route()).toEqual({ kind: "today" });
    await unmount();
    container.remove();
    await render(body, "#today/yours/main");
    await click(tab("forks"));
    expect(route()).toEqual({ kind: "today", tab: "forks" });
  });

  it("a partial twelve is at least twelve and never green or a bare zero", async () => {
    const body = whole();
    body.briefing.lines = [];
    const release = body.briefing.today?.fleet?.doors.find(({ id }) => id === "release");
    const main = body.briefing.today?.fleet?.stations.find(({ id }) => id === "main");
    if (!release || !main) throw new Error("16 Nov has Release and Main figures");
    Object.assign(release, { count: 12, notRead: ["file"] });
    Object.assign(main, { count: 0, forks: [], stopped: [], inProgress: [], notRead: ["file"] });
    await render(body);
    expect(value("release")).toBe("12+");
    expect(door("release")?.dataset.tone).toBeUndefined();
    expect(value("main")).toBe("?");
    expect(station("main")?.dataset.tone).toBeUndefined();
  });

  it("a filter over an unread value draws a triangle and never says its list is empty", async () => {
    const empty = whole();
    const fleet = empty.briefing.today?.fleet;
    const upstream = fleet?.stations.find(({ id }) => id === "upstream");
    if (!fleet || !upstream || !empty.briefing.lines)
      throw new Error("16 Nov has its Upstream figure");
    Object.assign(upstream, { count: 0, forks: [], stopped: [], notRead: ["indexer"] });
    fleet.notRead = ["indexer's upstream"];
    empty.briefing.lines = empty.briefing.lines.filter(
      ({ members }) => !members.some(({ station }) => station === "upstream"),
    );
    await render(empty, "#today/yours/upstream");
    expect(value("upstream")).toBe("?");
    expect(station("upstream")?.className).toContain("fleet-cell--unknown");
    expect(chip("upstream")?.getAttribute("data-tip")).toBe("Not read: indexer's upstream sync");
    expect(container.querySelector(".today-not-read")).toBeNull();
    expect(container.textContent).not.toMatch(/not read on|indexer's upstream/i);
    expect(container.querySelector(".today-calm")).toBeNull();
    expect(container.querySelector("[role=tabpanel]")?.textContent).not.toMatch(
      /\bNone\b|Nothing|fine|\b0\b/,
    );
    expect(memberIds()).toEqual([]);
  });

  it.each(["#today", "#today/yours/upstream", "#today/forks"])(
    "at %s keeps what was not read beside its figure, with no line of its own",
    async (hash) => {
      const body = whole();
      const fleet = body.briefing.today?.fleet;
      const upstream = fleet?.stations.find(({ id }) => id === "upstream");
      if (!fleet || !upstream) throw new Error("16 Nov has its Upstream figure");
      upstream.notRead = ["indexer"];
      fleet.notRead = ["indexer's upstream"];
      await render(body, hash);
      expect(chip("upstream")?.getAttribute("data-tip")).toBe("Not read: indexer's upstream sync");
      expect(container.querySelector(".today-not-read")).toBeNull();
      expect(container.textContent).not.toMatch(/not read on|indexer's upstream/i);
    },
  );

  it("a known empty filter says nothing waits there", async () => {
    const body = whole();
    body.briefing.lines = [];
    await render(body, "#today/yours/sync");
    expect(container.querySelector(".today-calm")?.textContent).toBe("No action here");
  });
});

describe("the fleet flow's read states", () => {
  const IDS = ["upstream", "sync", "integration", "template", "release", "dependabot", "other"];
  const states = () =>
    Object.fromEntries(
      [...IDS, "main", "environment"].map((id) => {
        const cell = station(id) ?? door(id);
        const hit = cell?.querySelector(".fleet-hit");
        const kind = hit
          ? hit.tagName === "BUTTON"
            ? "filter"
            : "link"
          : cell?.classList.contains("fleet-cell--unknown")
            ? "unknown"
            : "plain";
        return [id, `${kind}:${cell?.dataset.tone ?? "grey"}`];
      }),
    );
  type Fleet = NonNullable<NonNullable<ViewSnapshot["briefing"]["today"]>["fleet"]>;
  const figures = (body: ViewSnapshot) => {
    const fleet = body.briefing.today?.fleet as Fleet;
    return [...fleet.stations, ...fleet.doors];
  };
  const clear = (body: ViewSnapshot, notRead: string[]) => {
    for (const figure of figures(body))
      Object.assign(figure, {
        count: 0,
        forks: [],
        notRead,
        ...("stopped" in figure
          ? {
              stopped: [],
              red: [],
              inProgress: [],
              waitingOnClock: [],
              waitingOnPerson: [],
              ...(figure.id === "upstream" ? { behind: [] } : {}),
            }
          : {}),
      });
    body.briefing.lines = [];
  };

  it("the bad morning's first Upstream triangle opens its first pull-request gap", async () => {
    await render(loadFixture("snapshot-bad.json"));
    const triangle = station("upstream")?.querySelector<HTMLAnchorElement>(".today-gap");
    expect(triangle?.getAttribute("href")).toBe("#evidence?sel=gap%7Epartition");
    await click(triangle);
    expect(route()).toEqual({
      kind: "evidence",
      from: { kind: "today" },
      selection: { kind: "gap", id: "partition" },
    });
  });

  it("keeps an unknown Upstream behind triangle off Sync PR and Integration", async () => {
    await render(whole());
    expect(chip("upstream")?.getAttribute("data-tip")).toBe(
      "Not read: how far each fork is behind",
    );
    expect(chip("sync")).toBeNull();
    expect(chip("integration")).toBeNull();
  });

  it.each<[string, (body: ViewSnapshot) => void, Record<string, string>]>([
    [
      "as swept: action rows filter Yours and own the pull-request cells' tone",
      () => {},
      {
        upstream: "link:bad",
        sync: "filter:warn",
        integration: "filter:warn",
        template: "link:warn",
        release: "filter:grey",
        dependabot: "filter:grey",
        other: "filter:grey",
        main: "plain:ok",
        environment: "link:grey",
      },
    ],
    [
      "no rows: stopped Upstream stays red and PR failure figures stay grey",
      (body) => {
        body.briefing.lines = [];
      },
      {
        upstream: "link:bad",
        sync: "link:grey",
        integration: "link:grey",
        template: "link:grey",
        release: "filter:grey",
        dependabot: "filter:grey",
        other: "filter:grey",
        main: "plain:ok",
        environment: "link:grey",
      },
    ],
    [
      "a stopped Upstream stays red even when the held row is amber",
      (body) => {
        for (const line of body.briefing.lines ?? [])
          if (line.members.some(({ station }) => station === "upstream")) line.section = "waiting";
      },
      { upstream: "link:bad" },
    ],
    [
      "doors with no target still filter by their PRs, never link",
      (body) => {
        for (const figure of body.briefing.today?.fleet?.doors ?? []) delete figure.target;
        body.briefing.lines = [];
      },
      {
        template: "link:grey",
        release: "filter:grey",
        dependabot: "filter:grey",
        other: "filter:grey",
      },
    ],
    [
      "nothing open and every fork read: zero values, green where coverage proves them",
      (body) => clear(body, []),
      {
        upstream: "link:ok",
        sync: "plain:ok",
        integration: "plain:ok",
        template: "link:grey",
        release: "plain:ok",
        dependabot: "plain:ok",
        other: "plain:ok",
        main: "plain:grey",
      },
    ],
    [
      "nothing counted, every fork on the target and the template compare capped: no zero, no green",
      (body) => {
        clear(body, []);
        const figure = body.briefing.today?.fleet?.doors.find(({ id }) => id === "template");
        if (!figure) throw new Error("16 Nov has its Template door");
        delete figure.owed;
        figure.coverage = {
          target: "1a4730d",
          merged: 13,
          checking: 0,
          of: 13,
          read: false,
          complete: false,
        };
      },
      { template: "link:grey" },
    ],
    [
      "nothing counted and a fork not read: a question and a triangle, never a bare zero",
      (body) => clear(body, ["file"]),
      Object.fromEntries(
        [...IDS, "main"].map((id) => [
          id,
          id === "upstream" || id === "template" ? "link:grey" : "unknown:grey",
        ]),
      ),
    ],
    [
      "Environment's unread readiness reads Not read",
      (body) => {
        const fleet = body.briefing.today?.fleet as Fleet;
        fleet.environment = { state: "unread", version: "v0.35.5", lanes: 2, notRead: [] };
      },
      { environment: "link:grey" },
    ],
  ])("%s", async (_, change, expected) => {
    const body = whole();
    change(body);
    await render(body);
    expect(states()).toMatchObject(expected);
    for (const id of [...IDS, "main", "environment"]) {
      const cell = station(id) ?? door(id);
      const hit = cell?.querySelector(".fleet-hit");
      if (hit?.tagName === "BUTTON") expect(hit.getAttribute("aria-pressed")).toBe("false");
      if (cell?.classList.contains("fleet-cell--unknown")) expect(chip(id)).not.toBeNull();
    }
    if (body.briefing.today?.fleet?.environment.state === "unread")
      expect(station("environment")?.textContent).not.toMatch(/Ready|✓|lane/);
  });

  it("Template is green only from complete core coverage, and blue only from a running row", async () => {
    const body = whole();
    body.briefing.lines = [];
    const summary = body.briefing.today;
    const template = summary?.fleet?.doors.find(({ id }) => id === "template");
    if (!summary || !template) throw new Error("16 Nov has its Template door");
    delete template.owed;
    Object.assign(template, {
      count: 0,
      forks: [],
      notRead: [],
      coverage: {
        target: "1a4730d",
        merged: 12,
        checking: 1,
        of: 13,
        read: true,
        complete: false,
      },
    });
    await render(body);
    expect(value("template")).toBe("0");
    expect(door("template")?.dataset.tone).toBeUndefined();
    expect(door("template")?.querySelector(".fleet-hit")?.getAttribute("title")).toContain(
      "12 merged, 1 checking of 13 on 1a4730d; coverage read, incomplete",
    );
    await unmount();
    container.remove();

    summary.moving.push({
      id: "template:search",
      label: "Template sync",
      place: "engineering",
      time: "Now",
      count: 1,
      names: ["search"],
      noun: "Template sync",
      fork: "search",
    });
    await render(body);
    expect(value("template")).toBe("1 running");
    expect(door("template")?.dataset.tone).toBe("work");
    await unmount();
    container.remove();

    summary.moving = summary.moving.filter(({ id }) => id !== "template:search");
    if (!template.coverage) throw new Error("Template coverage was set");
    template.coverage = { ...template.coverage, merged: 13, checking: 0, complete: true };
    await render(body);
    expect(value("template")).toBe("0");
    expect(door("template")?.dataset.tone).toBe("ok");
  });

  it("every linked cell opens its place, each PR cell filters, and no flow arrow takes focus", async () => {
    const body = whole();
    body.briefing.lines = [];
    const fleet = body.briefing.today?.fleet as Fleet;
    const upstream = fleet.stations.find(({ id }) => id === "upstream");
    if (!upstream) throw new Error("16 Nov has its Upstream figure");
    Object.assign(upstream, { count: 0, forks: [], stopped: [], behind: ["file"] });
    await render(body);
    const values = [
      ...container.querySelectorAll<HTMLElement>(".fleet-cell:has(> .fleet-hit[href])"),
    ];
    expect(values.map((cell) => cell.dataset.station ?? cell.dataset.door)).toEqual([
      "upstream",
      "sync",
      "integration",
      "template",
      "environment",
    ]);
    const opens = async (id: string) => {
      await act(async () => navigate({ kind: "today" }));
      await click(station(id) ?? door(id));
      return route();
    };
    expect(await opens("upstream")).toEqual({ kind: "upstream", stage: "queued" });
    expect(await opens("sync")).toEqual({ kind: "today", tab: "forks" });
    expect(await opens("environment")).toEqual({ kind: "today", tab: "stack" });
    for (const id of ["release", "dependabot", "other"]) {
      expect(door(id)?.querySelector(".fleet-hit")?.tagName).toBe("BUTTON");
      expect(await opens(id)).toEqual({ kind: "today", station: id });
    }
    const arrows = [...container.querySelectorAll<HTMLElement>(".fleet-flow .fleet-arrow")];
    expect(arrows.length).toBeGreaterThan(0);
    for (const arrow of arrows) {
      expect(arrow.closest("[aria-hidden=true]")).not.toBeNull();
      expect(arrow.closest("a, button, [tabindex]")).toBeNull();
    }
  });

  it("a Sync PR value with forks not read opens Forks, and its triangle opens Evidence", async () => {
    const body = whole();
    body.briefing.lines = [];
    const sync = body.briefing.today?.fleet?.stations.find(({ id }) => id === "sync");
    if (!sync) throw new Error("16 Nov has its Sync PR figure");
    sync.notRead = ["file", "indexer"];
    const fleet = body.briefing.today?.fleet;
    if (!fleet) throw new Error("16 Nov has its fleet");
    fleet.gaps = [
      {
        id: "search",
        fork: "search",
        parts: ["pulls"],
        text: "search's pull requests",
      },
      { id: "file", fork: "file", parts: ["pulls"], text: "file's pull requests" },
      {
        id: "indexer",
        fork: "indexer",
        parts: ["pulls"],
        text: "indexer's pull requests",
      },
    ];
    await render(body);
    expect(station("sync")?.querySelector(".fleet-hit")?.tagName).toBe("A");
    expect(value("sync")).toBe(`${sync.count}+`);
    expect(chip("sync")?.getAttribute("data-tip")).toBe("Not read: file and indexer's sync PRs");
    await click(station("sync"));
    expect(route()).toEqual({ kind: "today", tab: "forks" });
    await act(async () => navigate({ kind: "today" }));
    await click(chip("sync"));
    expect(route()).toEqual({
      kind: "evidence",
      from: { kind: "today" },
      selection: { kind: "gap", id: "file" },
    });
  });

  it("Environment's unread readiness opens its gap in Evidence", async () => {
    const body = whole();
    const fleet = body.briefing.today?.fleet as Fleet;
    fleet.environment = { state: "unread", version: "v0.35.5", lanes: 2, notRead: [] };
    await render(body);
    await click(chip("environment"));
    expect(route()).toEqual({
      kind: "evidence",
      from: { kind: "today" },
      selection: { kind: "gap", id: "environment:readiness" },
    });
  });

  it.each([
    [
      "Upstream behind was not sent",
      (body: ViewSnapshot) => {
        const figure = body.briefing.today?.fleet?.stations.find(({ id }) => id === "upstream");
        if (!figure) throw new Error("16 Nov has Upstream");
        delete figure.behind;
        figure.notRead = [];
      },
      "upstream",
      "upstream:behind",
    ],
    [
      "Template coverage was not read",
      (body: ViewSnapshot) => {
        const figure = body.briefing.today?.fleet?.doors.find(({ id }) => id === "template");
        if (!figure) throw new Error("16 Nov has Template");
        figure.notRead = [];
        figure.coverage = {
          target: "coverage-fix",
          merged: 0,
          checking: 0,
          of: 1,
          read: false,
          complete: false,
        };
      },
      "template",
      "template:coverage",
    ],
    [
      "Environment use was not sent",
      (body: ViewSnapshot) => {
        const fleet = body.briefing.today?.fleet;
        if (!fleet) throw new Error("16 Nov has its fleet");
        delete fleet.environment.lanes;
        delete fleet.environment.notRead;
      },
      "environment",
      "environment:use",
    ],
    [
      "the environment's resets were not read in maintenance",
      (body: ViewSnapshot) => {
        const fleet = body.briefing.today?.fleet;
        if (!fleet) throw new Error("16 Nov has its fleet");
        fleet.environment = {
          state: "maintenance",
          version: "v0.35.5",
          lanes: 0,
          notRead: [],
          resetsNotRead: true,
        };
      },
      "environment",
      "environment:resets",
    ],
    [
      "readiness the unread resets leave unproven",
      (body: ViewSnapshot) => {
        const fleet = body.briefing.today?.fleet;
        if (!fleet) throw new Error("16 Nov has its fleet");
        fleet.environment = {
          state: "unread",
          version: "v0.35.5",
          lanes: 0,
          notRead: [],
          resetsNotRead: true,
        };
        expect(
          fleetFlowGaps(fleet).flatMap((entry) =>
            entry.id?.startsWith("environment:") ? [entry.id] : [],
          ),
        ).toEqual(["environment:resets"]);
      },
      "environment",
      "environment:resets",
    ],
  ] as const)("opens %s as its one Evidence gap", async (_, change, id, gap) => {
    const body = whole();
    const fleet = body.briefing.today?.fleet;
    if (!fleet) throw new Error("16 Nov has its fleet");
    fleet.gaps = [];
    change(body);
    await render(body);
    await click(chip(id));
    expect(route()).toEqual({
      kind: "evidence",
      from: { kind: "today" },
      selection: { kind: "gap", id: gap },
    });
  });

  it("a tinted value with a gap keeps its filter and its chip, and says so when pressed", async () => {
    const body = whole();
    const sync = body.briefing.today?.fleet?.stations.find(({ id }) => id === "sync");
    if (!sync) throw new Error("16 Nov has its Sync PR figure");
    sync.notRead = ["file"];
    await render(body, "#today/yours/sync");
    expect(station("sync")?.querySelector(".fleet-hit")?.getAttribute("aria-pressed")).toBe("true");
    expect(station("sync")?.querySelector(".fleet-hit")?.getAttribute("title")).toMatch(
      /\nPress again to show all$/,
    );
    expect(chip("sync")).not.toBeNull();
    await click(station("sync"));
    expect(route()).toEqual({ kind: "today" });
  });

  it.each([
    [
      { state: "ready", version: "v0.35.5", lanes: 1, notRead: [] },
      ["Ready", "v0.35.5 · 1 busy"],
      null,
    ],
    [
      { state: "ready", version: "v0.35.5", lanes: 0, notRead: ["partition"] },
      ["Ready", "v0.35.5"],
      "partition's deployment",
    ],
    [{ state: "maintenance", notRead: [] }, ["Maintenance", undefined], null],
  ] as const)("Environment %j reads %j", async (environment, words, gap) => {
    const body = whole();
    const fleet = body.briefing.today?.fleet as Fleet;
    fleet.environment = structuredClone(environment) as unknown as Fleet["environment"];
    await render(body);
    expect(readout("environment")).toEqual(words);
    expect(chip("environment")?.getAttribute("data-tip") ?? null).toBe(
      gap ? `Not read: ${gap.replace(/ · opens Evidence$/, "")}` : gap,
    );
    await click(station("environment"));
    expect(route()).toEqual({ kind: "today", tab: "stack" });
  });
});

describe("Forks on the 16 Nov sweep", () => {
  const fork = (name: string) => section("forks")?.querySelector(`tr[data-fork="${name}"]`);
  const rowNames = () =>
    [...(section("forks")?.querySelectorAll<HTMLElement>("tr[data-fork]") ?? [])].map(
      ({ dataset }) => dataset.fork,
    );
  const group = (name: string) =>
    [
      ...(section("forks")?.querySelectorAll<HTMLElement>(
        `tbody[data-fork-group="${name}"] tr[data-fork]`,
      ) ?? []),
    ].map(({ dataset }) => dataset.fork);
  /** A cell's own words, without the card its trigger holds. */
  const words = (cell: Element | null | undefined) => {
    const copy = cell?.cloneNode(true) as Element | undefined;
    for (const body of copy?.querySelectorAll(".row-card-body") ?? []) body.remove();
    return copy?.textContent;
  };
  /** Dependabot and other PRs are groups of the Backlog cell's card. */
  const BACKLOG: Readonly<Record<string, string>> = {
    dependabot: "Dependabot",
    other: "Other PRs",
  };
  const card = (name: string, column: string) =>
    fork(name)?.querySelector(`[data-column="${BACKLOG[column] ? "backlog" : column}"] .row-card`);
  const cardLinks = (name: string, column: string) => {
    const label = BACKLOG[column];
    const scope = label
      ? [...(card(name, column)?.querySelectorAll(".row-card-group") ?? [])].find(
          (group) => group.querySelector(".row-card-label")?.textContent === label,
        )
      : card(name, column);
    return [...(scope?.querySelectorAll<HTMLAnchorElement>(".row-card-line a[href]") ?? [])].map(
      (link) => link.getAttribute("href"),
    );
  };

  it("uses a review move's word on Overview and in the Forks Template column", async () => {
    const body = loadFixture("snapshot-busy.json");
    const rollout = body.briefing.lines?.find(({ rollout }) => rollout);
    const forks = body.services?.slice(0, 8).map(({ service }) => service) ?? [];
    if (!rollout?.rollout || !forks[0]) throw new Error("The busy snapshot has a rollout");
    rollout.forks = forks;
    rollout.status = [{ n: 8, word: "to review" }];
    await render(body);
    expect(row(rollout.id).querySelector(".yours-status")?.textContent).toBe("8to review");
    await act(async () => navigate({ kind: "today", tab: "forks" }));
    expect(
      fork(rollout.forks[0] ?? "")?.querySelector('[data-column="template"]')?.textContent,
    ).toBe("Review");
  });

  it("uses a waiting move's gate without changing the rollout count", async () => {
    const body = loadFixture("snapshot-busy.json");
    const rollout = body.briefing.lines?.find(({ rollout }) => rollout);
    if (!rollout?.rollout || !rollout.steps[0]) throw new Error("The busy snapshot has a rollout");
    const forks = ["search", "workflow", "indexer-queue", "unit", "crs-catalog", "crs-conversion"];
    expect(rollout.forks).toEqual(forks);
    const old = structuredClone(rollout);
    delete old.status;
    expect(todayCounts({ lines: [rollout] })).toEqual(todayCounts({ lines: [old] }));
    expect(todayCounts({ lines: [rollout] }).waiting).toBe(6);
    const member = rollout.members[0];
    if (!member) throw new Error("The busy rollout has members");
    member.evidence.notRead = ["the template read"];

    await render(body);
    const status = row(rollout.id).querySelector(".yours-status");
    const pair = status?.querySelector(".yours-n1");
    expect(status?.textContent).toBe("6waiting");
    expect(pair?.getAttribute("title")).toBe(rollout.steps[0]);
    expect(pair?.getAttribute("aria-label")).toBe(rollout.steps[0]);
    expect(pair?.querySelector('[class^="yours-word"]')).toBeNull();
    expect(status?.querySelector(".today-gap")).toBeNull();
    expect(row(rollout.id).querySelector(".yours-when .today-gap")).not.toBeNull();

    await act(async () => navigate({ kind: "today", tab: "forks" }));
    for (const fork of forks) {
      const cell = section("forks")
        ?.querySelector(`tr[data-fork="${fork}"]`)
        ?.querySelector('[data-column="template"] .yours-chip');
      expect(cell?.textContent).toBe("Waiting");
      expect(cell?.getAttribute("data-tone")).toBeNull();
    }
  });

  it("shows the forks with Yours rows in fleet order, then the quiet rest on rows of their own", async () => {
    const body = whole();
    const owned = new Set(todayMembers(body.briefing).map(({ member }) => member.fork));
    const ordered = body.services?.map(({ service }) => service) ?? [];
    const busy = ordered.filter((name) => owned.has(name));
    const rest = ordered.filter((name) => !owned.has(name));
    await render(body, "#today/forks");
    expect(rowNames()).toEqual([...busy, ...rest]);
    expect(group("quiet")).toEqual(rest);
    expect(words(fork("file")?.querySelector('[data-column="release"]'))).toBe("1.2.2 · 8h");
  });

  it("lists a rest fork whose service mark counts work above the quiet forks with no Yours member", async () => {
    const body = whole();
    const owned = new Set(todayMembers(body.briefing).map(({ member }) => member.fork));
    const quiet = body.services?.find(
      ({ service, home }) => !owned.has(service) && home?.mark.kind !== "count",
    );
    if (!quiet?.home) throw new Error("16 Nov has a quiet rest fork");
    quiet.home.mark = { kind: "count", count: 1, tone: "warning" };
    await render(body, "#today/forks");
    expect(fork(quiet.service)?.closest("tbody")?.getAttribute("data-fork-group")).toBe("holding");
    expect(group("quiet")).not.toContain(quiet.service);
  });

  it.each([
    ["its action's word", true, "Didn't start", undefined, ["Didn't start", "warn", false]],
    ["? where what proves it was not read", true, "?", true, ["?", undefined, true]],
    ["it with no action", false, "Didn't start", undefined, ["Didn't start", "warn", false]],
    ["no word the flow lacks", false, "0", undefined, ["0 open", undefined, false]],
  ] as const)(
    "reads a cascade that never started as %s",
    async (_, acting, value, unread, read) => {
      const body = whole();
      const line = body.briefing.lines?.find(({ section }) => section === "waiting");
      const member = line?.members[0];
      const file = body.services?.find(({ service }) => service === "file");
      if (!line || !member || !file) throw new Error("16 Nov has file and a To do row");
      if (acting) {
        const own = {
          ...member,
          id: "cascade-missed:file",
          fork: "file",
          station: "integration" as const,
        };
        const status = [{ n: 1, word: "didn't start" }];
        body.briefing.lines?.push({ ...line, id: own.id, status, members: [own] });
      }
      file.view = {
        upstream: "osdu/platform/system/file",
        cells: [{ id: "integration", value, ...(unread ? { unread } : {}) }],
        chips: { blocked: { n: 0, atLeast: false }, todo: { n: 0, atLeast: false } },
        gaps: [],
        overview: { sections: [] },
      };
      await render(body, "#today/forks");
      const cell = fork("file")?.querySelector('[data-column="integration"]');
      expect([
        words(cell?.querySelector(".row-card-trigger") ?? cell)?.replace(/ · \d+[mhd]$/, ""),
        cell?.querySelector<HTMLElement>(".yours-chip")?.dataset.tone,
        cell?.querySelector(".today-gap") !== null,
      ]).toEqual(read);
    },
  );

  it("says a release PR's title on its card line when the sweep kept it", async () => {
    const body = loadFixture("snapshot-1106.json");
    const home = body.services?.find(({ service }) => service === "storage")?.home;
    if (!home?.releasePr) throw new Error("6 Nov has storage's release PR");
    home.releasePr.title = "chore(main): release 1.4.0";
    await render(body, "#today/forks");
    const line = card("storage", "release")?.querySelector(".row-card-line");
    expect(line?.querySelector(".row-card-what")?.textContent).toBe("chore(main): release 1.4.0");
  });

  it("lists every PR a door cell counts on its card, a failing one on Today included", async () => {
    const body = loadFixture("snapshot-1106.json");
    const kept = body.services?.find(({ service }) => service === "storage")?.home?.releasePr;
    if (kept) delete kept.title;
    await render(body, "#today/forks");
    for (const { service, home } of body.services ?? [])
      for (const door of home?.doors ?? [])
        if (door.id !== "template" && door.count && door.prs.length)
          for (const { url } of door.prs) expect(cardLinks(service, door.id)).toContain(url);
    const pr89 = "https://github.com/Azure/osdu-spi-entitlements/pull/89";
    expect(words(fork("entitlements")?.querySelector('[data-column="release"]'))).toBe(
      "1.2.2 · 16d",
    );
    expect(cardLinks("entitlements", "release")).toEqual([pr89]);
    const line = card("entitlements", "release")?.querySelector(".row-card-line");
    expect(line?.querySelector(".row-card-what")?.textContent).toBe(
      "chore: release 1.2.2 · fails Code Coverage",
    );
    expect(line?.querySelector(".row-card-note")?.textContent).toBe("16d");
    const storage = card("storage", "release")?.querySelector(".row-card-line");
    expect(storage?.querySelector(".row-card-what")?.textContent).toBe("Release PR");
    expect(storage?.querySelector(".row-card-note")?.textContent).toBe("2d");
  });

  it("lists a fork's PRs in its cells' cards, and opens its service from its name", async () => {
    const body = whole();
    const name = "indexer";
    await render(body, "#today/forks");
    const sync = todayMembers(body.briefing).filter(
      ({ member }) => member.station === "sync" && member.primary,
    );
    expect(sync.length).toBeGreaterThan(0);
    for (const { member } of sync)
      expect(cardLinks(member.fork, "sync")).toEqual(
        sync
          .filter(({ member: m }) => m.fork === member.fork)
          .map(({ member: m }) => m.primary?.url),
      );
    expect(card(name, "sync")).toBeNull();
    const rows = body.briefing.today?.causes?.rows ?? [];
    for (const column of ["release", "dependabot", "other"] as const) {
      const held = rows
        .filter(({ kind, repository }) => kind === column && !repository)
        .flatMap(({ forks }) => forks.filter(({ fork }) => fork === name))
        .flatMap(({ objects }) => objects.map(({ url }) => url));
      expect(cardLinks(name, column)).toEqual(held);
    }
    expect(cardLinks(name, "dependabot")).toHaveLength(3);
    expect(card(name, "release")?.querySelector(".row-card-label")?.textContent).toBe(
      `${name} · release PR`,
    );
    const trigger = card(name, "dependabot")?.querySelector<HTMLButtonElement>(".row-card-trigger");
    await click(trigger);
    expect(route()).toEqual({ kind: "today", tab: "forks" });
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    await click(fork(name)?.querySelector<HTMLButtonElement>("th button"));
    expect(route()).toEqual({ kind: "service", id: name });
  });

  it("draws a request dashed and pending before a sweep holds it, then solid and owned once", async () => {
    const swept = whole();
    const found = todayMembers(swept.briefing).find(
      ({ member }) =>
        member.station === "sync" &&
        (member.primary?.kind === "pr" || member.primary?.kind === "mr"),
    );
    if (!found?.member.primary) throw new Error("Fixture needs a request row");
    const { member } = found;
    const primary = found.member.primary;
    const unswept: ViewSnapshot = JSON.parse(JSON.stringify(swept), (_key, value) =>
      value === primary.url ? primary.url.replace(/\d+\/?$/, "1$&") : value,
    );
    const thread = (id: string, url: string, title: string) => ({
      id,
      thread: {
        scope: member.fork,
        title,
        request: {
          forge: primary.kind === "mr" ? ("gitlab" as const) : ("github" as const),
          repository: "fixture/repository",
          requestNumber: 42,
          url,
        },
      },
      status: "Open" as const,
      sequence: 1,
      updatedAt: 1,
      activeAt: 1,
      settledAt: null,
      unread: false,
    });
    threadStore.setState({
      threads: [
        thread("request-thread", primary.url, "Fix the request"),
        thread("other-thread", "https://github.com/fixture/elsewhere/pull/7", "Elsewhere"),
      ],
    });
    const marks = (scope: ParentNode = container) => ({
      pending: scope.querySelectorAll(`[data-state="pending"][data-request="${primary.url}"]`)
        .length,
      owned: scope.querySelectorAll(`[data-state="owned"][data-request="${primary.url}"]`).length,
    });

    const swap = await render(unswept);
    expect(marks()).toEqual({ pending: 1, owned: 0 });
    const pending = container.querySelector(`[data-request="${primary.url}"]`);
    expect(pending?.textContent).toContain(
      `${member.fork}Pull request #42Fix the request1pendingThread ›`,
    );
    expect(pending?.closest("[data-section]")?.getAttribute("data-section")).toBe("pending");
    expect(pending?.closest("section")?.getAttribute("aria-label")).toBe(
      "Pull requests threads opened, not yet read",
    );
    expect(pending?.querySelector(".yours-where")?.textContent).toBe(member.fork);
    const block = pending?.closest(".yours-section");
    expect(block?.previousElementSibling?.getAttribute("data-section")).toMatch(
      /^(blocked|waiting)$/,
    );
    expect(block?.nextElementSibling?.getAttribute("data-section")).toBe("moving");
    expect(memberIds()).toEqual(todayMembers(unswept.briefing).map(({ member }) => member.id));
    await click(pending?.querySelector("button"));
    expect(window.location.hash).toBe("#thread/request-thread");

    window.location.hash = "#today";
    await swap(swept);
    expect(marks()).toEqual({ pending: 0, owned: 1 });
    expect(
      container.querySelector(`[data-item-id="${member.id}"] [data-state="owned"]`),
    ).not.toBeNull();
    expect(container.querySelectorAll('[data-state="pending"]')).toHaveLength(1);

    window.location.hash = "#today/forks";
    await swap(unswept);
    const sheet = () => fork(member.fork) ?? undefined;
    expect(marks(sheet())).toEqual({ pending: 0, owned: 0 });
    await swap(swept);
    expect(marks(sheet())).toEqual({ pending: 0, owned: 1 });
    expect(
      sheet()?.querySelector(`.row-card-line [data-state="owned"][data-request="${primary.url}"]`),
    ).not.toBeNull();
  });

  it("marks a swept Can wait PR owned on its entry, on Today and the Forks sheet", async () => {
    const swept = whole();
    const url = "https://github.com/Azure/osdu-spi-search/pull/71";
    const cause = swept.briefing.today?.causes?.rows.find(
      ({ kind, forks }) =>
        kind === "other" && forks.some(({ objects }) => objects.some((o) => o.url === url)),
    );
    if (!cause) throw new Error("16 Nov has Search #71 under Other PRs");
    expect(todayMembers(swept.briefing).some(({ member }) => member.primary?.url === url)).toBe(
      false,
    );
    const unswept: ViewSnapshot = JSON.parse(JSON.stringify(swept), (_key, value) =>
      value === url ? `${url.slice(0, -2)}171` : value,
    );
    threadStore.setState({
      threads: [
        {
          id: "governance-thread",
          thread: {
            scope: "search",
            title: "Declare governance inputs",
            request: {
              forge: "github",
              repository: "Azure/osdu-spi-search",
              requestNumber: 71,
              url,
            },
          },
          status: "Open",
          sequence: 1,
          updatedAt: 1,
          activeAt: 1,
          settledAt: null,
          unread: false,
        },
      ],
    });
    const marks = (scope: ParentNode | null | undefined) => ({
      pending: scope?.querySelectorAll(`[data-state="pending"][data-request="${url}"]`).length ?? 0,
      owned: scope?.querySelectorAll(`[data-state="owned"][data-request="${url}"]`).length ?? 0,
    });
    const causeRow = () =>
      container.querySelector(`.yours-row[data-cause][data-row=${JSON.stringify(cause.id)}]`);
    const reading = () => ({
      members: memberIds(),
      count: causeRow()?.querySelector(".yours-status")?.textContent,
    });

    const swap = await render(unswept);
    expect(marks(container)).toEqual({ pending: 1, owned: 0 });
    const before = reading();
    await swap(swept);
    expect(marks(container)).toEqual({ pending: 0, owned: 1 });
    expect(marks(causeRow())).toEqual({ pending: 0, owned: 1 });
    expect(reading()).toEqual(before);

    window.location.hash = "#today/forks";
    await swap(unswept);
    const sheet = () => fork("search");
    expect(marks(sheet())).toEqual({ pending: 1, owned: 0 });
    expect(marks(card("search", "other"))).toEqual({ pending: 1, owned: 0 });
    await swap(swept);
    expect(marks(sheet())).toEqual({ pending: 0, owned: 1 });
    expect(marks(card("search", "other"))).toEqual({ pending: 0, owned: 1 });
  });

  it.each([
    ["nowhere while an Automation job on Today holds it", true, ["search"], 0],
    ["on Today alone where a newer Template thread owns it", false, ["search", "template"], 1],
  ])("draws a Search request dashed %s", async (_, held, scopes, today) => {
    const body = whole();
    const url = "https://github.com/Azure/osdu-spi-search/pull/901";
    const jobs = () => section("moving")?.textContent?.includes("PR #901") ?? false;
    if (held)
      body.briefing.today?.moving.unshift({
        ...{ id: "job", label: "Sync PR", noun: "Sync PR", place: "line", time: "now" },
        ...{ count: 1, names: [], fork: "search", link: { kind: "pr", label: "PR #901", url } },
      });
    threadStore.setState({
      threads: scopes.map((scope, index) => ({
        id: scope,
        thread: {
          scope,
          title: scope,
          request: { forge: "github", repository: "any", requestNumber: 901, url },
        },
        ...{
          status: "Open",
          sequence: 1,
          updatedAt: index + 1,
          activeAt: index + 1,
          settledAt: null,
          unread: false,
        },
      })),
    });
    const pending = () => [...container.querySelectorAll('[data-state="pending"]')];
    await render(body);
    expect(jobs()).toBe(held);
    expect(pending()).toHaveLength(today);
    expect(pending().map((found) => found.querySelector(".yours-where")?.textContent)).toEqual(
      scopes.slice(1),
    );
    expect(container.querySelector('[data-state="owned"]')).toBeNull();
    await act(async () => navigate({ kind: "today", tab: "forks" }));
    expect(fork("search")).not.toBeNull();
    expect(pending()).toEqual([]);
  });

  const FILE = ["0 behind", "0 open", "0 open", "✓ Passing", "✓ Latest", "1.2.2 · 8h", "0 open"];
  const but = (changes: Record<number, string>) => FILE.map((text, at) => changes[at] ?? text);
  it.each([
    { gap: "Main and the service mark", cells: but({ 3: "?" }) },
    { gap: "doors", cells: but({ 6: "? Dependabot PRs, 1+ other PRs?1+" }) },
    { gap: "the release age", cells: but({ 5: "1" }) },
    { gap: "the age of a Release PR outside the door count", cells: but({ 5: "?" }) },
    { gap: "the service mark alone", cells: FILE },
    {
      gap: "the home",
      cells: [...FILE.slice(0, 6).map(() => "?"), "? Dependabot PRs, ? other PRs??"],
    },
  ])("keeps the fork visible and marks each cell missing $gap", async ({ gap, cells }) => {
    const body = whole();
    const fleet = body.briefing.today?.fleet;
    const service = body.services?.find((service) => service.service === "file");
    const home = service?.home;
    const main = fleet?.stations.find(({ id }) => id === "main");
    const other = home?.doors.find(({ id }) => id === "other");
    const template = home?.doors.find(({ id }) => id === "template");
    const dependabot = home?.doors.find(({ id }) => id === "dependabot");
    if (!service || !home?.releasePr || !main || !other || !template || !dependabot)
      throw new Error("Fixture needs file's readings");

    if (gap === "Main and the service mark") {
      main.notRead.push("file");
      home.mark = { kind: "unread" };
      delete home.openPrTotal;
    } else if (gap === "doors") {
      const pr = { number: 67, url: `${home.releasePr.url}/67` };
      Object.assign(other, { count: null, prs: [pr] });
      Object.assign(template, { count: 1, prs: [pr] });
      dependabot.count = null;
      home.mark = { kind: "count", count: 2, tone: "warning" };
    } else if (gap === "the service mark alone") {
      home.mark = { kind: "unread" };
    } else if (gap === "the home") {
      delete service.home;
    } else {
      delete home.releasePr.age;
      const door = home.doors.find(({ id }) => id === "release");
      if (!door) throw new Error("Fixture needs the Release door");
      if (gap !== "the release age") Object.assign(door, { count: 0, prs: [] });
    }
    await render(body, "#today/forks");
    const row = fork("file");
    const columns = [...(row?.querySelectorAll("[data-column]") ?? [])];
    expect(row?.closest('tbody[data-fork-group="unread"]')).not.toBeNull();
    expect(columns.map(words)).toEqual(cells);
    expect(columns.map((cell) => cell.querySelector(".today-gap") !== null)).toEqual(
      cells.map((text, at) => text !== FILE[at]),
    );
    expect(row?.querySelector("th .today-gap") !== null).toBe(gap === "the service mark alone");
    const gaps = [...(row?.querySelectorAll(".today-gap") ?? [])];
    expect(gaps.length).toBeGreaterThan(0);
    for (const mark of gaps) expect(mark.getAttribute("aria-label") ?? "").toMatch(/file/);
  });

  it("draws a fully read fork with no rows quiet and unmarked, its release PR on its card", async () => {
    const body = whole();
    await render(body, "#today/forks");
    const file = fork("file");
    expect(file?.closest("tbody")?.dataset.forkGroup).toBe("quiet");
    expect([...(file?.querySelectorAll("[data-column]") ?? [])].map(words)).toEqual(FILE);
    expect(file?.querySelector(".today-gap")).toBeNull();
    const release = body.services?.find(({ service }) => service === "file")?.home?.releasePr;
    expect(cardLinks("file", "release")).toEqual([release?.url]);
    expect(file?.querySelectorAll(".row-card")).toHaveLength(1);
  });

  it("a fork owed a dispatch it has no member for is held above the quiet forks", async () => {
    const body = whole();
    const rollout = body.briefing.lines?.find(({ id }) => id === "waiting:rollout");
    if (!rollout) throw new Error("16 Nov has its rollout row");
    Object.assign(rollout, {
      rollout: { withoutPr: [], tally: [] },
      headline: "The template is not sent to 1 fork",
      forks: ["file"],
      members: [],
      status: [{ n: 1, word: "to dispatch" }],
    });
    await render(body, "#today/forks");
    const file = fork("file");
    expect(words(file?.querySelector('[data-column="template"]'))).toBe("Dispatch");
    expect(file?.closest("tbody")?.dataset.forkGroup).toBe("holding");
    expect(group("quiet")).not.toContain("file");
  });

  /** A fork outside Yours as read as file: every station quiet, holding one release PR or none. */
  function addQuiet(body: ViewSnapshot, name: string, age?: string) {
    const file = body.services?.find(({ service }) => service === "file");
    const fleet = body.briefing.today?.fleet;
    if (!file?.home || !fleet) throw new Error("Fixture needs file's home and the fleet");
    const home = structuredClone(file.home);
    if (age && home.releasePr) home.releasePr.age = age;
    body.services?.push({ ...structuredClone(file), service: name, home });
    fleet.forks.rest.forks.push(name);
  }
  const fileHome = (body: ViewSnapshot) => {
    const home = body.services?.find(({ service }) => service === "file")?.home;
    if (!home) throw new Error("Fixture needs file's home");
    return home;
  };
  const fileDoor = (body: ViewSnapshot, id: string) => {
    const door = fileHome(body).doors.find((door) => door.id === id);
    if (!door) throw new Error(`Fixture needs file's ${id} door`);
    return door;
  };
  const fileStation = (body: ViewSnapshot, id: string) => {
    const station = fileHome(body).stations.find((station) => station.id === id);
    if (!station) throw new Error(`Fixture needs file's ${id} station`);
    return station;
  };

  it.each<{
    case: string;
    edit: (body: ViewSnapshot) => void;
    group?: string;
  }>([
    {
      case: "a template sync PR",
      edit: (body) => {
        const door = fileDoor(body, "template");
        Object.assign(door, {
          count: 1,
          prs: [{ number: 9, url: "https://github.com/x/y/pull/9" }],
        });
      },
      group: "holding",
    },
    {
      case: "changes to sync",
      edit: (body) =>
        Object.assign(fileStation(body, "upstream"), {
          state: "waiting-on-clock",
          word: "4 behind",
        }),
      group: "holding",
    },
    {
      case: "an open sync PR on a ready station",
      edit: (body) =>
        Object.assign(fileStation(body, "sync"), {
          pr: { number: 3, url: "https://github.com/x/y/pull/3" },
        }),
      group: "holding",
    },
    {
      case: "a stopped Main",
      edit: (body) => Object.assign(fileStation(body, "main"), { state: "stopped", word: "Red" }),
      group: "holding",
    },
    {
      case: "a row in Yours",
      edit: (body) => {
        const forks = body.briefing.today?.fleet?.forks;
        if (!forks) throw new Error("Fixture needs the fleet");
        forks.yours.push("file");
        forks.rest.forks = [];
      },
      group: "yours",
    },
    {
      case: "Yours rows core left in the rest",
      edit: (body) => {
        const forks = body.briefing.today?.fleet?.forks;
        if (!forks) throw new Error("Fixture needs the fleet");
        forks.yours = forks.yours.filter((fork) => fork !== "partition");
        forks.rest.forks.unshift("partition");
        addQuiet(body, "alpha", "2d");
        const partition = body.services?.find(({ service }) => service === "partition");
        const alpha = body.services?.find(({ service }) => service === "alpha");
        if (!partition || !alpha?.home) throw new Error("Fixture needs partition");
        partition.home = structuredClone(alpha.home);
      },
      group: "holding",
    },
    {
      case: "an unread door",
      edit: (body) => Object.assign(fileDoor(body, "dependabot"), { count: null }),
      group: "unread",
    },
  ])("a fork holding $case is quiet or shown", async ({ case: name, edit, group: held }) => {
    const body = whole();
    edit(body);
    await render(body, "#today/forks");
    const release = (name: string) => words(fork(name)?.querySelector('[data-column="release"]'));
    if (name === "Yours rows core left in the rest") {
      expect(fork("partition")?.closest("tbody")?.dataset.forkGroup).toBe("holding");
      expect(group("quiet")).toEqual(["file", "alpha"]);
      expect(release("alpha")).toBe("1.2.2 · 2d");
      return;
    }
    if (held) {
      expect(fork("file")?.closest("tbody")?.dataset.forkGroup).toBe(held);
      expect(group("quiet")).not.toContain("file");
      return;
    }
  });

  it("ages an Integration PR from when it opened and lists the run its stop names", async () => {
    await render(whole(), "#today/forks");
    const legal = fork("legal")?.querySelector('[data-column="integration"]');
    expect(words(legal)).toMatch(/ · 57m$/);
    expect(cardLinks("legal", "integration")).toEqual([
      "https://github.com/Azure/osdu-spi-legal/pull/90",
      expect.stringMatching(/\/43985202145\/job\/133716436041$/),
    ]);
    const partition = fork("partition")?.querySelector('[data-column="integration"]');
    expect(words(partition)).toMatch(/ · 45m$/);
    expect(cardLinks("partition", "integration")[0]).toBe(
      "https://github.com/Azure/osdu-spi-partition/pull/248",
    );
  });

  it("names Backlog's counts on its trigger and counts an older snapshot's sync issue as sync", async () => {
    await render(whole(), "#today/forks");
    const cell = fork("partition")?.querySelector('[data-column="backlog"]');
    expect(cell?.querySelector(".forks-part")?.getAttribute("data-kind")).toBe("sync");
    expect(cell?.querySelector(".row-card-trigger")?.getAttribute("aria-label")).toBe(
      "partition · backlog: 1 upstream sync issue",
    );
  });

  it("draws no chevron and no cell that navigates; a PR cell opens its card in place", async () => {
    await render(whole(), "#today/forks");
    const rows = [...(section("forks")?.querySelectorAll<HTMLElement>("tr[data-fork]") ?? [])];
    expect(rows.length).toBe(13);
    expect(section("forks")?.querySelector(".forks-toggle, [aria-label^='Expand']")).toBeNull();
    const cells = [
      ...(section("forks")?.querySelectorAll<HTMLElement>("tbody [data-column]") ?? []),
    ];
    for (const cell of cells) {
      expect(words(cell)?.endsWith("›")).toBe(false);
      for (const button of cell.querySelectorAll("button"))
        expect(button.matches(".row-card-trigger, .today-gap")).toBe(true);
    }
    const triggers = cells.flatMap((cell) => [
      ...cell.querySelectorAll<HTMLButtonElement>(":scope .row-card-trigger"),
    ]);
    expect(triggers.length).toBeGreaterThan(0);
    for (const trigger of triggers) {
      const name = trigger.closest<HTMLElement>("tr")?.dataset.fork;
      expect(trigger.getAttribute("aria-label")).toMatch(
        new RegExp(`^${name} · (sync PR|integration PR|release PR|backlog): \\S`),
      );
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
    }
    const release = section("forks")?.querySelector<HTMLButtonElement>(
      '[data-column="release"] .row-card-trigger',
    );
    await click(release);
    expect(route()).toEqual({ kind: "today", tab: "forks" });
    expect(release?.getAttribute("aria-expanded")).toBe("true");
  });

  it.each([true, false])("shows the open PR total when one is held (%s)", async (held) => {
    const body = whole();
    const homes = body.services?.map(({ home }) => home).filter((home) => home !== undefined) ?? [];
    const total = homes[0]?.openPrTotal;
    if (total === undefined) throw new Error("Fixture needs a known PR total");
    for (const home of held ? homes.slice(1) : homes) delete home.openPrTotal;
    await render(body, "#today/forks");
    expect(section("forks")?.querySelector(".forks-total")?.textContent).toBe(
      `${held ? `${total}+` : "?"} open pull requests`,
    );
  });
});

describe("Can wait by cause", () => {
  const current = () => loadFixture("snapshot-1106.json");
  const causeRow = (id: string) =>
    container.querySelector<HTMLElement>(`.yours-row[data-cause][data-row=${JSON.stringify(id)}]`);

  it("draws one row per fork cause, its forks in a card on its pill, and no row opens", async () => {
    const snapshot = current();
    await render(snapshot);
    const rows = (snapshot.briefing.today?.causes?.rows ?? []).filter(
      ({ repository }) => !repository,
    );
    expect(
      [...container.querySelectorAll<HTMLElement>(".yours-row[data-cause]")].map(
        (tr) => tr.dataset.row,
      ),
    ).toEqual(rows.map(({ id }) => id));
    const release = rows.find(({ kind }) => kind === "release");
    if (!release) throw new Error("6 Nov has its Release cause");
    const tr = causeRow(release.id);
    expect(tr?.querySelector(".yours-where .row-card-pill")?.textContent).toBe(
      `${release.forkCount} forks`,
    );
    expect(tr?.querySelector(".row-card-pill")?.hasAttribute("data-tone")).toBe(false);
    expect(
      [...(tr?.querySelectorAll<HTMLElement>(".row-card-line") ?? [])].map(
        ({ dataset }) => dataset.fork,
      ),
    ).toEqual(release.forks.map(({ fork }) => fork));
    expect(tr?.querySelector(".yours-what button")).toBeNull();
  });

  const programRelease = (snapshot: ViewSnapshot): CanWaitCause => {
    const causes = snapshot.briefing.today?.causes;
    if (!causes) throw new Error("6 Nov has Today causes");
    const existing = causes.rows.find(({ id }) => id === "release:Azure/osdu-spi");
    if (existing) return existing;
    const line = snapshot.briefing.lines?.find((entry) =>
      entry.members.some(({ id }) => id === "template-pr:263"),
    );
    const member = line?.members.find(({ id }) => id === "template-pr:263");
    if (!line || !member?.primary)
      throw new Error("6 Nov holds osdu-spi's release PR #263 in To do");
    snapshot.briefing.lines = snapshot.briefing.lines?.filter(({ id }) => id !== line.id);
    const cause: CanWaitCause = {
      id: "release:Azure/osdu-spi",
      kind: "release" as const,
      headline: "Release PRs",
      count: 1,
      forkCount: 0,
      age: member.age,
      repository: "Azure/osdu-spi",
      home: "engineering" as const,
      detail: "chore: release 1.5.0",
      forks: [
        {
          fork: "osdu-spi",
          count: 1,
          group: "program" as const,
          objects: [
            {
              id: member.primary.url,
              url: member.primary.url,
              label: member.primary.label,
              age: member.age,
              since: member.since,
              count: 1,
            },
          ],
        },
      ],
    };
    causes.rows.push(cause);
    return cause;
  };

  it.each(["release", "dependabot", "other"] as const)(
    "draws one %s class icon and PR pill for each program repository on its own tab only",
    async (kind) => {
      const snapshot = current();
      const icon = kind === "release" ? "tag" : kind === "dependabot" ? "bot" : "pr";
      const causes = snapshot.briefing.today?.causes;
      if (!causes) throw new Error("6 Nov has Today causes");
      for (const [index, repository] of ["Azure/osdu-spi", "Azure/osdu-spi-stack"].entries()) {
        const name = repository.split("/").at(-1) ?? repository;
        const number = index === 0 ? 901 : 902;
        const url = `https://github.com/${repository}/pull/${number}`;
        causes.rows.push({
          id: `${kind}:${repository}:class-icon`,
          kind,
          headline: `${kind === "other" ? "Other" : kind === "release" ? "Release" : "Dependabot"} PRs`,
          count: 1,
          forkCount: 0,
          repository,
          home: repository === "Azure/osdu-spi" ? "engineering" : "environment",
          detail: kind === "other" && index === 0 ? "Draft: carry a change" : `A ${kind} PR`,
          forks: [
            {
              fork: name,
              count: 1,
              group: "program",
              objects: [{ id: url, url, label: `PR #${number}`, count: 1 }],
            },
          ],
        });
      }
      await render(snapshot);
      expect(container.querySelector(`.yours-row[data-cause][data-repository]`)).toBeNull();
      await unmount();
      container.remove();
      await render(snapshot, "#today/template");
      const row = causeRow(`${kind}:Azure/osdu-spi:class-icon`);
      expect(row?.querySelector(".today-tile path")?.getAttribute("d")).toBe(ICONS[icon]);
      expect(row?.querySelector(".yours-open .kit-link")?.textContent).toContain("#901");
      expect(causeRow(`${kind}:Azure/osdu-spi-stack:class-icon`)).toBeNull();
    },
  );

  const gateDraws: {
    row: string;
    gate: ProgramPrGate;
    icon?: keyof typeof OCTICONS;
    word: string;
  }[] = [
    { row: "R3", gate: { state: "draft", text: "Draft" }, icon: "pause", word: "Draft" },
    {
      row: "R4",
      gate: { state: "failed", text: "Fails Validate" },
      icon: "x",
      word: "Fails Validate",
    },
    {
      row: "R6",
      gate: { state: "failed-unread", text: "Fails Validate" },
      icon: "x",
      word: "Fails Validate",
    },
    {
      row: "R7",
      gate: { state: "approved", text: "Approved" },
      icon: "checkCircle",
      word: "Approved",
    },
    {
      row: "R8",
      gate: { state: "conflicts", text: "Merge conflicts" },
      icon: "pause",
      word: "Merge conflicts",
    },
    {
      row: "R9",
      gate: { state: "behind", text: "Update branch" },
      icon: "pause",
      word: "Update branch",
    },
    {
      row: "R10",
      gate: { state: "changes-requested", text: "Changes requested" },
      icon: "pause",
      word: "Changes requested",
    },
    {
      row: "R11",
      gate: { state: "running", text: "Checks running" },
      icon: "dotFill",
      word: "Checks running",
    },
    {
      row: "R12",
      gate: { state: "no-reviewer", text: "No reviewer" },
      icon: "eye",
      word: "No reviewer",
    },
    {
      row: "R13",
      gate: { state: "review-required", text: "Review required" },
      icon: "eye",
      word: "Review required",
    },
    {
      row: "R15",
      gate: { state: "partial", text: "Gate not all read" },
      word: "Gate not all read",
    },
    { row: "R16", gate: { state: "unread", text: "Gate not read" }, word: "Gate not read" },
  ];

  it.each(gateDraws)(
    "$row draws its exact T17 gate word and mark on Template",
    async ({ gate, icon, word }) => {
      const snapshot = current();
      const cause = programRelease(snapshot);
      const object = cause.forks[0]?.objects[0];
      if (!object) throw new Error("The program row has one PR");
      object.gate = gate;
      await render(snapshot, "#today/template");
      const drawn = causeRow(cause.id);
      const mark = drawn?.querySelector<HTMLElement>(".today-gate-mark");
      if (icon) {
        expect(mark?.getAttribute("title")).toBe(word);
        expect(mark?.getAttribute("aria-label")).toBe(word);
        expect(mark?.querySelector("path")?.getAttribute("d")).toBe(OCTICONS[icon]);
      } else {
        expect(mark).toBeNull();
        expect(drawn?.querySelector(".yours-status")?.textContent).toContain(word);
      }
      if (["failed-unread", "partial", "unread"].includes(gate.state))
        expect(drawn?.querySelector(".yours-when .today-gap")).not.toBeNull();
    },
  );

  it("R1 retains last-known words without a gate and R2 has no PR mark on its empty placeholder", async () => {
    const snapshot = current();
    const cause = programRelease(snapshot);
    const fork = cause.forks[0];
    if (!fork?.objects[0]) throw new Error("The program row has one PR");
    cause.count = 0;
    cause.retainedFrom = "2026-12-08T18:00:00Z";
    fork.notRead = true;
    delete fork.objects[0].gate;
    await render(snapshot, "#today/template");
    expect(causeRow(cause.id)?.querySelector(".today-gate-mark")).toBeNull();
    expect(causeRow(cause.id)?.querySelector(".yours-status")?.textContent).toContain("last known");
    await unmount();
    container.remove();
    fork.objects = [];
    await render(snapshot, "#today/template");
    const empty = causeRow(cause.id);
    expect(empty?.querySelector(".kit-link")).toBeNull();
    expect(empty?.querySelector(".today-gate-mark")).toBeNull();
  });

  it("does not offer one retained PR as a fresh one-PR pill", async () => {
    const snapshot = current();
    const cause = programRelease(snapshot);
    const fork = cause.forks[0];
    if (cause.count !== 1 || fork?.objects.length !== 1)
      throw new Error("The program row holds one PR");
    cause.retainedFrom = "2026-12-08T18:00:00Z";
    await render(snapshot, "#today/template");
    expect(causeRow(cause.id)?.querySelector(".kit-link")).toBeNull();
  });

  it("uses a gate on a single action row on Template but keeps Overview's count and word", async () => {
    const snapshot = current();
    const line = snapshot.briefing.lines?.find(({ members }) =>
      members.some(({ id }) => id === "template-pr:263"),
    );
    const member = line?.members.find(({ id }) => id === "template-pr:263");
    if (!line || !member) throw new Error("6 Nov has the template PR action row");
    member.gate = { state: "review-required", text: "Review required" };
    await render(snapshot, "#today/template");
    const own = container.querySelector(".yours-row[data-item-id='template-pr:263']");
    expect(own?.querySelector(".today-gate-mark")?.getAttribute("aria-label")).toBe(
      "Review required",
    );
    await unmount();
    container.remove();
    await render(snapshot, "#today");
    const overview = row(line.id);
    expect(overview.querySelector(".today-gate-mark")).toBeNull();
    expect(overview.querySelector(".yours-status")?.textContent).toContain("to do");
  });

  it.each([
    ["waiting", "partial"],
    ["blocked", "failed-unread"],
  ] as const)("keeps the %s action row's %s gate visibly not read", async (section, state) => {
    const snapshot = current();
    const line = snapshot.briefing.lines?.find(({ members }) =>
      members.some(({ id }) => id === "template-pr:263"),
    );
    const member = line?.members.find(({ id }) => id === "template-pr:263");
    if (!line || !member) throw new Error("6 Nov has the template PR action row");
    line.section = section;
    member.gate = { state, text: state === "partial" ? "Gate not all read" : "Fails Validate" };
    await render(snapshot, "#today/template");
    expect(
      container.querySelector(".yours-row[data-item-id='template-pr:263'] .yours-when .today-gap"),
    ).not.toBeNull();
  });

  it("keeps a two-PR Backlog row's count and word on Template's own table", async () => {
    const snapshot = current();
    const cause = programRelease(snapshot);
    const fork = cause.forks[0];
    const object = fork?.objects[0];
    if (!fork || !object) throw new Error("The program row has one PR");
    object.gate = { state: "approved", text: "Approved" };
    fork.objects.push({
      ...structuredClone(object),
      id: `${object.id}-second`,
      url: `${object.url}-second`,
      label: "PR #264",
      gate: { state: "running", text: "Checks running" },
    });
    fork.count = cause.count = 2;

    await render(snapshot, "#today/template");

    const drawn = causeRow(cause.id);
    expect(drawn?.querySelector(".yours-status")?.textContent).toBe("2open");
    expect(drawn?.querySelector(".today-gate-mark")).toBeNull();
  });

  it("keeps a two-PR action line's count and word on Template's own table", async () => {
    const snapshot = current();
    const line = snapshot.briefing.lines?.find(({ members }) =>
      members.some(({ id }) => id === "template-pr:263"),
    );
    const member = line?.members.find(({ id }) => id === "template-pr:263");
    if (!line || !member) throw new Error("6 Nov has the template PR action row");
    member.gate = { state: "review-required", text: "Review required" };
    line.members.push({
      ...structuredClone(member),
      id: "template-pr:264",
      ids: ["pr:264"],
      subject: `${member.subject}4`,
      primary: member.primary
        ? { ...member.primary, label: "PR #264", url: `${member.primary.url}4` }
        : undefined,
      gate: { state: "approved", text: "Approved" },
    });
    line.status = [{ n: 2, word: "to do" }];

    await render(snapshot, "#today/template");

    const drawn = row(line.id);
    expect(drawn.querySelector(".yours-status")?.textContent).toBe("2to do");
    expect(drawn.querySelector(".today-gate-mark")).toBeNull();
  });

  it("keeps a stored row's old title and station icon when it has no class icon", async () => {
    const snapshot = current();
    const line = snapshot.briefing.lines?.find(({ members }) =>
      members.some(({ id }) => id === "template-pr:263"),
    );
    if (!line) throw new Error("6 Nov has osdu-spi's release PR");
    const title = "Release PR #263 chore: release 1.5.0";
    delete line.icon;
    line.what = title;
    delete line.detail;
    await render(snapshot);
    const drawn = row(line.id);
    expect(drawn.querySelector(".yours-what button")?.textContent).toContain(title);
    expect(drawn.querySelector(".today-tile path")?.getAttribute("d")).toBe(ICONS.layers);
  });

  it.each([1, 2])(
    "osdu-spi's own row with %i release PRs names the repository and opens its one PR or home",
    async (prs) => {
      const snapshot = current();
      const cause = programRelease(snapshot);
      const [fork] = cause.forks;
      const [pull] = fork?.objects ?? [];
      if (!fork || !pull) throw new Error("osdu-spi's row holds #263");
      if (prs === 2) {
        fork.objects.push({ ...pull, id: "second", url: `${pull.url}0`, label: "PR #2630" });
        fork.count = cause.count = 2;
      }
      await render(snapshot);
      expect(causeRow(cause.id)).toBeNull();
      await unmount();
      container.remove();
      await render(snapshot, "#today/template");
      const row = causeRow(cause.id);
      expect(row?.dataset.repository).toBe("Azure/osdu-spi");
      expect(row?.dataset.forkCount).toBe("0");
      expect(row?.querySelector(".yours-where")?.textContent).toBe("osdu-spi");
      expect(row?.querySelector(".yours-what")?.textContent).toContain(
        `${prs === 1 ? "Release PR" : "Release PRs"}chore: release 1.5.0`,
      );
      expect(row?.querySelector(".yours-gap, .today-gap")).toBeNull();
      if (prs === 1) {
        await click(row?.querySelector(".yours-open .kit-link"));
        expect(harness.spi.openExternal).toHaveBeenCalledExactlyOnceWith(pull.url);
      } else {
        expect(row?.querySelector(".yours-n1")?.textContent).toBe("2open");
        const pills = row?.querySelector(".yours-open .row-card");
        expect(pills?.querySelector(".row-card-trigger")?.textContent).toBe("2 PRs");
        expect(
          [...(pills?.querySelectorAll(".row-card-line a") ?? [])].map((a) =>
            a.getAttribute("href"),
          ),
        ).toEqual([pull.url, `${pull.url}0`]);
      }
    },
  );

  it("the fork rows say nothing of the program repositories, in a new snapshot or an old one", async () => {
    await render(current());
    expect(container.querySelector("[data-section=can-wait]")?.textContent).not.toMatch(
      /Outside the forks| on osdu-spi/,
    );
    await unmount();
    container.remove();
    const old = whole();
    const dependabot = old.briefing.today?.causes?.rows.find(({ kind }) => kind === "dependabot");
    if (!dependabot?.forks.some(({ fork }) => fork === "osdu-spi"))
      throw new Error("16 Nov's Dependabot row holds osdu-spi's PR");
    expect(dependabot.repository).toBeUndefined();
    await render(old);
    const row = causeRow(dependabot.id);
    expect(row?.querySelector(".yours-n1")?.textContent).toBe(`${dependabot.count}open`);
    expect(row?.textContent).not.toMatch(/ on osdu-spi/);
    const body = row && card(row);
    expect(body?.textContent).not.toContain("Outside the forks");
    expect(new Set(row && cardForks(row))).toEqual(
      new Set(dependabot.forks.map(({ fork }) => fork)),
    );
  });

  it.each([
    ["fresh and read", "2026-11-06T12:00:00Z", false, true],
    ["opened before the last look", "2026-11-01T12:00:00Z", false, false],
    ["fresh on a list not read whole", "2026-11-06T12:00:00Z", true, false],
  ])(
    "a program row's release PR %s shows the new dot accordingly",
    async (_, since, partial, dot) => {
      const snapshot = current();
      const today = snapshot.briefing.today;
      if (!today) throw new Error("6 Nov has Today");
      today.newFrom = "2026-11-05T12:00:00Z";
      const cause = programRelease(snapshot);
      const [fork] = cause.forks;
      const [pull] = fork?.objects ?? [];
      if (!fork || !pull) throw new Error("osdu-spi's row holds #263");
      pull.since = since;
      if (partial) fork.notRead = true;
      const forkRelease = today.causes?.rows.find(({ id }) => id === "release");
      for (const object of forkRelease?.forks.flatMap(({ objects }) => objects) ?? [])
        expect(object.since).toBeUndefined();
      await render(snapshot);
      expect(causeRow("release")?.querySelector(".yours-new")).toBeNull();
      expect(door("release")).not.toBeNull();
      expect(door("release")?.hasAttribute("data-new")).toBe(false);
      await unmount();
      container.remove();
      await render(snapshot, "#today/template");
      expect(causeRow(cause.id)?.querySelector(".yours-new") !== null).toBe(dot);
      if (partial)
        expect(causeRow(cause.id)?.querySelector(".yours-n1")?.textContent).toBe("1+open");
    },
  );

  it("a program row core could not read says not read, not 0, and names the repository", async () => {
    const snapshot = current();
    const causes = snapshot.briefing.today?.causes;
    if (!causes) throw new Error("6 Nov has causes");
    causes.rows.push({
      id: "dependabot:Azure/osdu-spi",
      kind: "dependabot",
      headline: "Dependabot PRs",
      count: 0,
      forkCount: 0,
      repository: "Azure/osdu-spi",
      home: "engineering",
      forks: [{ fork: "osdu-spi", group: "program", count: 0, notRead: true, objects: [] }],
    });
    await render(snapshot, "#today/template");
    const row = causeRow("dependabot:Azure/osdu-spi");
    expect(row?.querySelector(".yours-where")?.textContent).toBe("osdu-spi");
    expect(row?.querySelector(".yours-n1")?.textContent).toBe("?open");
    expect(row?.querySelector(".today-gap")?.getAttribute("data-tip")).toBe(
      "Not read: Dependabot PRs on osdu-spi",
    );
    expect(
      [...container.querySelectorAll<HTMLElement>(".today-gap")].filter(({ dataset }) =>
        dataset.tip?.includes("Dependabot PRs"),
      ),
    ).toHaveLength(1);
  });

  it("a program row kept from an earlier read says ? open with what it held as last known and when, never a count now", async () => {
    const snapshot = current();
    const causes = snapshot.briefing.today?.causes;
    if (!causes) throw new Error("6 Nov has causes");
    const kept = "2026-11-06T10:00:00.000Z";
    const object = (n: number) => ({
      id: `https://github.com/Azure/osdu-spi/pull/${n}`,
      url: `https://github.com/Azure/osdu-spi/pull/${n}`,
      label: `PR #${n}`,
      count: 1,
    });
    causes.rows.push({
      id: "dependabot:Azure/osdu-spi",
      kind: "dependabot",
      headline: "Dependabot PRs",
      count: 0,
      forkCount: 0,
      repository: "Azure/osdu-spi",
      home: "engineering",
      retainedFrom: kept,
      forks: [
        {
          fork: "osdu-spi",
          group: "program",
          count: 2,
          notRead: true,
          objects: [object(521), object(522)],
        },
      ],
    });
    await render(snapshot, "#today/template");
    const row = causeRow("dependabot:Azure/osdu-spi");
    expect(row?.querySelector(".yours-n1")?.textContent).toBe("?open");
    const last = row?.querySelector(".yours-n2");
    expect(last?.textContent).toBe("2last known");
    expect(last?.getAttribute("title")).toBe(dayClock(kept));
    expect(row?.querySelector(".yours-when time")?.getAttribute("dateTime")).toBe(kept);
  });

  it("a request a thread opened on osdu-spi is dashed until a sweep holds it, then its row on Template holds its marker", async () => {
    const swept = current();
    const cause = programRelease(swept);
    const url = cause.forks[0]?.objects[0]?.url;
    if (!url) throw new Error("osdu-spi's row holds #263");
    const unswept: ViewSnapshot = JSON.parse(JSON.stringify(swept), (_key, value) =>
      value === url ? `${url.slice(0, -3)}1263` : value,
    );
    threadStore.setState({
      threads: [
        {
          id: "release-thread",
          thread: {
            scope: "template",
            title: "Cut the template release",
            request: { forge: "github", repository: "Azure/osdu-spi", requestNumber: 263, url },
          },
          status: "Open",
          sequence: 1,
          updatedAt: 1,
          activeAt: 1,
          settledAt: null,
          unread: false,
        },
      ],
    });
    const marks = (scope: ParentNode | null | undefined) => ({
      pending: scope?.querySelectorAll(`[data-state="pending"][data-request="${url}"]`).length ?? 0,
      owned: scope?.querySelectorAll(`[data-state="owned"][data-request="${url}"]`).length ?? 0,
    });
    const swap = await render(unswept);
    expect(marks(section("pending"))).toEqual({ pending: 1, owned: 0 });
    unswept.briefing.lines = [];
    await swap(structuredClone(unswept));
    const drawn = [...container.querySelectorAll<HTMLElement>(".yours-section")];
    expect(drawn[0]?.dataset.section).toBe("pending");
    expect(drawn.map((found) => !!found.querySelector(".yours-cols"))).toEqual(
      drawn.map((_, at) => at === 1),
    );
    await swap(swept);
    expect(section("pending")).toBeNull();
    expect(causeRow(cause.id)).toBeNull();
    await unmount();
    container.remove();
    const home = await render(unswept, "#today/template");
    expect(marks(container)).toEqual({ pending: 1, owned: 0 });
    await home(swept);
    expect(section("pending")).toBeNull();
    expect(marks(container)).toEqual({ pending: 0, owned: 1 });
    expect(marks(causeRow(cause.id))).toEqual({ pending: 0, owned: 1 });
  });

  it("a card line names its fork, which opens the service page, beside its exact PR pill", async () => {
    await render(current());
    const line = (fork: string) =>
      causeRow("release")?.querySelector<HTMLElement>(
        `.row-card-line[data-fork=${JSON.stringify(fork)}]`,
      );
    expect(line("search")?.querySelector("a.kit-link")?.getAttribute("href")).toBe(
      "https://github.com/Azure/osdu-spi-search/pull/29",
    );
    expect(line("osdu-spi")).toBeNull();
    await click(line("search")?.querySelector(".today-fork-name"));
    expect(route()).toEqual({ kind: "service", id: "search" });
  });

  it.each(["release", "dependabot", "other"] as const)(
    "the %s door, pressed from Forks, filters Overview to one row per PR of its kind",
    async (id) => {
      const body = whole();
      const figure = body.briefing.today?.fleet?.doors.find((entry) => entry.id === id);
      if (!figure?.count) throw new Error(`16 Nov's ${id} door counts PRs`);
      await render(body, "#today/forks");
      await click(door(id));
      expect(route()).toEqual({ kind: "today", station: id });
      const rows = [...container.querySelectorAll<HTMLElement>(".yours-row[data-cause]")];
      expect(new Set(rows.map(({ dataset }) => dataset.cause))).toEqual(new Set([id]));
      expect(rows.every(({ dataset }) => dataset.object)).toBe(true);
      expect(container.querySelector(".row-card")).toBeNull();
      expect(section("blocked")).toBeNull();
      expect(section("waiting")).toBeNull();
      expect(container.querySelector(".today-calm")).toBeNull();
      expect(container.querySelector(".today-filter-scope")?.textContent).toBe(
        `${{ release: "Release", dependabot: "Dependabot", other: "Other PRs" }[id]} · ${figure.count} open`,
      );
      await click(door(id));
      expect(route()).toEqual({ kind: "today" });
      expect(container.querySelector(".today-filter-scope")).toBeNull();
    },
  );

  it("draws fork rows on Overview, a program repository's rows on its own tab, and a door's kind alone", () => {
    const { briefing } = current();
    const rows = briefing.today?.causes?.rows ?? [];
    const program = programRelease(current());
    const withProgram = {
      ...briefing,
      today: briefing.today && {
        ...briefing.today,
        causes: briefing.today.causes && { ...briefing.today.causes, rows: [...rows, program] },
      },
    };
    const ids = (
      station?: Parameters<typeof drawnCauses>[1],
      home?: Parameters<typeof drawnCauses>[2],
    ) => drawnCauses(withProgram, station, home)?.rows.map(({ id }) => id);
    expect(ids()).toEqual(rows.filter(({ repository }) => !repository).map(({ id }) => id));
    expect(ids()).not.toContain(program.id);
    expect(ids(undefined, "engineering")).toEqual([program.id]);
    expect(ids(undefined, "environment")).toEqual(["issue:Azure/osdu-spi-stack"]);
    expect(ids("release")).toEqual(["release"]);
    expect(drawnCauses(withProgram, "release")?.notRead.alert).toEqual([]);
    expect(ids("upstream")).toBeUndefined();
  });

  it("a Dependabot card groups its PRs under core's package labels, each line its fork", async () => {
    const snapshot = current();
    const causes = snapshot.briefing.today?.causes;
    if (!causes) throw new Error("6 Nov has causes");
    const pull = (fork: string, n: number) => ({
      id: `https://github.com/Azure/osdu-spi-${fork}/pull/${n}`,
      url: `https://github.com/Azure/osdu-spi-${fork}/pull/${n}`,
      label: `PR #${n}`,
      count: 1,
      age: "P3D",
    });
    const [legal, file, lone] = [pull("legal", 70), pull("file", 71), pull("file", 72)];
    causes.rows.push({
      id: "dependabot",
      kind: "dependabot",
      headline: "Dependabot PRs",
      count: 3,
      forkCount: 2,
      forks: [
        { fork: "legal", group: "fork", count: 1, objects: [legal] },
        {
          fork: "file",
          group: "fork",
          count: 2,
          objects: [file, { ...lone, what: "pyyaml 6.0.2" }],
        },
      ],
      groups: [
        { label: "netty → 4.1.142.Final", objects: [legal.id, file.id] },
        { label: "Others", objects: [lone.id] },
      ],
    });
    await render(snapshot);
    const row = causeRow("dependabot");
    expect(row?.querySelector(".yours-where .row-card-trigger")?.textContent).toBe("2 forks");
    const groups = [...(row?.querySelectorAll(".row-card-group") ?? [])].map((group) => ({
      label: group.querySelector(".row-card-label")?.textContent,
      lines: [...group.querySelectorAll<HTMLElement>(".row-card-line")].map((line) => [
        line.dataset.fork,
        [...line.querySelectorAll("a.kit-link")].map((a) => a.getAttribute("href")),
        line.querySelector(".row-card-what")?.textContent,
      ]),
    }));
    expect(groups).toEqual([
      {
        label: "netty → 4.1.142.Final",
        lines: [
          ["legal", [legal.url], ""],
          ["file", [file.url], ""],
        ],
      },
      { label: "Others", lines: [["file", [lone.url], "pyyaml 6.0.2"]] },
    ]);
  });

  it("a fork with several PRs in one Dependabot group keeps each PR's age on its own line", async () => {
    const snapshot = current();
    const causes = snapshot.briefing.today?.causes;
    if (!causes) throw new Error("6 Nov has causes");
    const pull = (n: number, age: string, what: string) => ({
      id: `https://github.com/Azure/osdu-spi-dataset/pull/${n}`,
      url: `https://github.com/Azure/osdu-spi-dataset/pull/${n}`,
      label: `PR #${n}`,
      count: 1,
      age,
      what,
    });
    const held = [
      pull(80, "2d", "pyyaml"),
      pull(81, "14d", "jackson"),
      pull(82, "4d 12h", "guava"),
    ];
    const other = {
      ...pull(83, "1d", "netty"),
      id: "file#83",
      url: "https://github.com/Azure/osdu-spi-file/pull/83",
    };
    causes.rows.push({
      id: "dependabot",
      kind: "dependabot",
      headline: "Dependabot PRs",
      count: 4,
      forkCount: 2,
      forks: [
        { fork: "dataset", group: "fork", count: 3, objects: held },
        { fork: "file", group: "fork", count: 1, objects: [other] },
      ],
      groups: [{ label: "Others", objects: [...held, other].map(({ id }) => id) }],
    });
    await render(snapshot);
    const lines = [
      ...(causeRow("dependabot")?.querySelectorAll<HTMLElement>(".row-card-line") ?? []),
    ]
      .filter(({ dataset }) => dataset.fork === "dataset")
      .map((line) => [
        line.querySelector(".row-card-name")?.textContent,
        line.querySelector("a.kit-link")?.getAttribute("href"),
        line.querySelector(".row-card-what")?.textContent,
        line.querySelector(".row-card-note")?.textContent,
      ]);
    expect(lines).toEqual([
      ["dataset", held[0]?.url, "pyyaml", "2d"],
      ["", held[1]?.url, "jackson", "14d"],
      ["", held[2]?.url, "guava", "5d"],
    ]);
  });

  it("a one-PR Backlog cause opens its exact PR pill and has no place door", async () => {
    const snapshot = current();
    const cause = snapshot.briefing.today?.causes?.rows.find(({ id }) => id === "other");
    const url = cause?.forks[0]?.objects[0]?.url;
    if (!cause || !url) throw new Error("6 Nov has its one-PR NOTICE chore");
    await render(snapshot);
    const open = causeRow(cause.id)?.querySelector(".yours-open");
    const pill = open?.querySelector<HTMLAnchorElement>(".kit-link");
    expect(pill?.getAttribute("href")).toBe(url);
    expect(pill?.textContent).toBe("#218↗");
    expect(open?.querySelector(".yours-place")).toBeNull();
    await click(pill);
    expect(harness.spi.openExternal).toHaveBeenCalledExactlyOnceWith(url);
  });

  it.each(["a gap", "more than one PR"])(
    "a one-fork Backlog cause with %s opens no single PR",
    async (state) => {
      const snapshot = current();
      const causes = snapshot.briefing.today?.causes;
      const cause = causes?.rows.find(({ id }) => id === "other");
      const fork = cause?.forks[0];
      const pull = fork?.objects[0];
      if (!causes || !cause || !fork || !pull) throw new Error("6 Nov has its one-PR NOTICE chore");
      if (state === "a gap") causes.notRead.other = [fork.fork];
      else {
        fork.objects = [
          ...fork.objects,
          { ...pull, id: `${pull.id}-second`, url: `${pull.url}0`, label: "PR #2180" },
        ];
        fork.count = 2;
        cause.count = 2;
        cause.groups?.[0]?.objects.push(`${pull.id}-second`);
      }
      await render(snapshot);
      const open = causeRow(cause.id)?.querySelector(".yours-open");
      expect(open?.querySelector(":scope > .kit-link")).toBeNull();
      expect(open?.querySelector(".yours-place")).toBeNull();
      const trigger = open?.querySelector(".row-card-trigger");
      if (state === "a gap") expect(trigger).toBeNull();
      else {
        expect(trigger?.textContent).toBe("2 PRs");
        expect(
          [...(open?.querySelectorAll(".row-card-line a.kit-link") ?? [])].map((a) =>
            a.getAttribute("href"),
          ),
        ).toEqual([pull.url, `${pull.url}0`]);
      }
    },
  );

  it("a sweep saved before lists had their own reads opens every alert on its card", async () => {
    await render(loadFixture("snapshot-before-list-reads.json"));
    const row = causeRow("alert");
    const trigger = row?.querySelector(".row-card-trigger");
    expect(trigger?.textContent).toBe("13+ forks");
    expect(row?.querySelector(".yours-status")?.textContent).toBe("?open");
    expect(row?.querySelector(".row-card-lead")?.textContent).toBe("26 open, not read this sweep");
    const lines = [...(row?.querySelectorAll(".row-card-line") ?? [])].map((line) => [
      line.getAttribute("data-fork"),
      line.querySelector(".row-card-what")?.textContent,
    ]);
    expect(new Set(lines.map(([fork]) => fork)).size).toBe(13);
    expect(lines).toHaveLength(13);
    for (const [, what] of lines) expect(what).toMatch(/^\d+ open, not read this sweep$/);
    await click(trigger);
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
  });

  type Causes = NonNullable<TodaySummary["causes"]>;
  /** A repository's high alerts: read by this sweep, kept from an earlier one, or one list of each. */
  type Held = "read" | "kept" | "both";
  const HIGH = { file: 1, legal: 2, "osdu-spi": 1, "osdu-spi-stack": 3 } as const;
  type Name = keyof typeof HIGH;

  async function alertCauses(held: Partial<Record<Name, Held>>) {
    const { canWaitCauses } = await load<{
      canWaitCauses(...args: unknown[]): Causes;
    }>("../../../../../packages/core/src/brief/can-wait-causes.js");
    const alerts = Object.entries(held).flatMap(([fork, state]) =>
      (state === "both" ? [false, true] : [state === "kept"]).map((notRead) => ({
        id: `alert:Azure/${fork}:${notRead ? "code" : "dependabot"}`,
        repo: `Azure/${fork}`,
        fork,
        group: fork.startsWith("osdu-spi") ? "program" : "fork",
        title: "Made-up alert",
        name: `${fork}: Made-up alert`,
        label: "Dependabot",
        url: `https://github.com/Azure/${fork}/security`,
        count: HIGH[fork as Name],
        ...(notRead ? { notRead } : {}),
      })),
    );
    const unread = alerts.filter((a) => a.notRead).map(({ fork }) => `${fork}: code scanning`);
    const none = { blocked: 0, waiting: 0 };
    return canWaitCauses(
      { release: [], dependabot: [], other: [], issue: [], alert: alerts },
      { release: [], dependabot: [], other: [], issue: [], alert: unread },
      { release: none, dependabot: none },
      new Date("2026-10-14T00:00:00Z"),
    );
  }

  /** The High alerts row over these causes: its pill, its number and its card's lines. */
  async function alertRow(causes: Causes) {
    const body = loadFixture("snapshot-busy.json");
    if (!body.briefing.today) throw new Error("The sweep has a summary");
    body.briefing.today.causes = causes;
    await render(body);
    const row = causeRow("alert");
    return {
      pill: row?.querySelector(".row-card-trigger, .today-fork-name")?.textContent,
      number: row?.querySelector(".yours-status")?.textContent?.replace("open", " open"),
      card: [...(row?.querySelectorAll(".row-card-line") ?? [])].map(
        (line) =>
          `${line.getAttribute("data-fork")} ${line.querySelector(".row-card-what")?.textContent}`,
      ),
      lead: row?.querySelector(".row-card-lead")?.textContent,
      row,
    };
  }

  // The rows with every list read are main's words before kept alerts had a place on the row.
  it.each<[Partial<Record<Name, Held>>, pill: string, number: string, lines: number]>([
    [{ file: "read" }, "file", "1 open", 0],
    [{ file: "read", "osdu-spi-stack": "read" }, "file", "1 open", 2],
    [{ file: "read", legal: "read", "osdu-spi-stack": "read" }, "2 forks", "3 open", 3],
    [{ "osdu-spi-stack": "read" }, "osdu-spi-stack", "3 open", 0],
    [{ "osdu-spi": "read", "osdu-spi-stack": "read" }, "2 repositories", "4 open", 2],
    [{ file: "kept" }, "file", "? open", 1],
    [{ file: "both" }, "file", "1+ open", 2],
    [{ file: "kept", "osdu-spi-stack": "read" }, "file", "? open", 2],
    [{ file: "kept", "osdu-spi-stack": "kept" }, "file", "? open", 2],
    [{ file: "kept", "osdu-spi-stack": "both" }, "file", "? open", 3],
    [{ file: "both", "osdu-spi-stack": "read" }, "file", "1+ open", 3],
    [{ file: "both", "osdu-spi-stack": "both" }, "file", "1+ open", 4],
    [{ file: "read", "osdu-spi-stack": "kept" }, "file", "1+ open", 2],
    [{ file: "kept", legal: "kept", "osdu-spi-stack": "read" }, "2+ forks", "? open", 3],
    [{ file: "kept", legal: "kept", "osdu-spi-stack": "kept" }, "2+ forks", "? open", 3],
    [{ file: "read", legal: "kept", "osdu-spi-stack": "read" }, "2+ forks", "1+ open", 3],
    [{ file: "both", legal: "both", "osdu-spi-stack": "both" }, "2+ forks", "3+ open", 6],
    [{ "osdu-spi-stack": "kept" }, "osdu-spi-stack", "? open", 1],
    [{ "osdu-spi-stack": "both" }, "osdu-spi-stack", "3+ open", 2],
  ])(
    "High alerts on %j name and count the same repositories",
    async (held, pill, number, lines) => {
      const shown = await alertRow(await alertCauses(held));
      expect(shown).toMatchObject({ pill, number });
      expect(shown.card).toHaveLength(lines);
      if (lines) for (const name of Object.keys(held)) expect(shown.card.join()).toContain(name);
    },
  );

  it("a High alerts card starts with the kept alerts of the forks its pill counts", async () => {
    const lead = async (held: Partial<Record<Name, Held>>) => {
      const shown = await alertRow(await alertCauses(held));
      await unmount();
      container.remove();
      return shown.lead ?? "";
    };
    expect(await lead({ file: "kept", legal: "kept", "osdu-spi-stack": "read" })).toBe(
      "3 open, not read this sweep",
    );
    expect(await lead({ file: "kept", legal: "read" })).not.toContain("not read");
    expect(await lead({ file: "kept", "osdu-spi-stack": "kept" })).not.toContain("not read");
  });

  it("the store v0.20.1 saved still counts every alert after the update", async () => {
    const core = await load<{
      buildModel(facts: unknown, now: Date, opts: unknown, context: unknown): unknown;
      createContext(input: unknown): unknown;
      emptyFacts(): object;
      fleetOf(forks: unknown): unknown;
      todaySummary(input: unknown): { causes: Causes };
    }>("../../../../../packages/core/src/index.js");
    const { facts: saved, reads } = JSON.parse(storeV0201);
    const now = new Date("2026-10-14T00:05:00Z");
    const context = core.createContext({
      clock: { now: () => now },
      fleet: core.fleetOf(
        ["file", "legal"].map((id) => ({
          id,
          repo: `Azure/osdu-spi-${id}`,
          upstream: `osdu/${id}`,
        })),
      ),
    });
    const facts = { ...core.emptyFacts(), ...saved };
    const model = core.buildModel(facts, now, { reads }, context);
    const { causes } = core.todaySummary({
      model,
      facts,
      reads,
      now,
      context,
      items: [],
      lines: [],
    });
    expect(causes.notRead.alert).toEqual([]);
    const { pill, number, card, row } = await alertRow(causes);
    expect({ pill, number, card }).toEqual({
      pill: "2 forks",
      number: "3 open",
      card: ["file 2 open", "legal 1 open"],
    });
    expect(row?.querySelector(".today-gap")).toBeNull();
  });

  it("the alert card gives a fork's held alerts a line of their own", async () => {
    const body = loadFixture("snapshot-busy.json");
    const alert = body.briefing.today?.causes?.rows.find(({ kind }) => kind === "alert");
    const fork = alert?.forks[0];
    if (!alert || !fork) throw new Error("The sweep has high alerts");
    alert.forks.unshift({ ...structuredClone(fork), notRead: true });
    await render(body);
    const lines = causeRow("alert")?.querySelectorAll(
      `.row-card-line[data-fork=${fork.fork}] .row-card-what`,
    );
    expect([...(lines ?? [])].map(({ textContent }) => textContent)).toEqual([
      `${fork.count} open`,
      `${fork.count} open, not read this sweep`,
    ]);
  });

  it("a cause kind core could not read says so, never zero", async () => {
    const body = current();
    const summary = body.briefing.today;
    if (!summary?.causes) throw new Error("16 Nov has its causes");
    summary.causes.rows = summary.causes.rows.filter(({ kind }) => kind !== "dependabot");
    summary.causes.notRead.dependabot = ["indexer", "search"];
    summary.causes.notRead.release = ["legal"];
    const release = summary.causes.rows.find(({ id }) => id === "release");
    const fork = release?.forks.find(({ fork }) => fork === "legal");
    if (!release || !fork) throw new Error("6 Nov has a release PR for legal");
    fork.notRead = true;
    release.count -= fork.count;
    release.forkCount--;
    await render(body);
    const dependabot = container.querySelector("[data-unread=dependabot]");
    expect(dependabot && cells(dependabot)).toEqual(["2 forks", "Dependabot PRs", "?open", "", ""]);
    expect(dependabot?.querySelector(".today-gap")?.getAttribute("aria-label")).toMatch(
      /^Not read: Dependabot PRs on indexer, search\./,
    );
    expect(causeRow("release")?.querySelector(".yours-where .row-card-trigger")?.textContent).toBe(
      "11+ forks",
    );
    expect(causeRow("release")?.querySelector(".yours-n1")?.textContent).toBe("11+open");
    expect(causeRow("release")?.querySelector(".today-gap")?.getAttribute("aria-label")).toMatch(
      /^Not read: Release PRs on legal\./,
    );
    expect(
      causeRow("release")?.querySelector(".row-card-line[data-fork=legal] .row-card-what")
        ?.textContent,
    ).toContain("not read whole");
  });

  it("a Release card counts at least what its row does when a fork was put off", async () => {
    const snapshot = current();
    const today = snapshot.briefing.today;
    const release = today?.causes?.rows.find(({ id }) => id === "release");
    const [first, second] = release?.forks ?? [];
    const ready = today?.canWait
      .find(({ id }) => id === "releases")
      ?.counts.find(({ kind }) => kind === "ready");
    if (!today?.causes || !release || !first || !second || !ready)
      throw new Error("6 Nov has its Release cause and the ready count");
    release.remainder = { blocked: 0, waiting: 1 };
    ready.names = [`${first.fork} #1`];
    const words = () => {
      const row = causeRow("release");
      const line = (fork: string) =>
        row?.querySelector(`.row-card-line[data-fork=${fork}] .row-card-what`)?.textContent ?? "";
      return {
        row: row?.querySelector(".yours-n2")?.textContent,
        lead: row?.querySelector(".row-card-lead")?.textContent,
        foot: row?.querySelector(".row-card-foot")?.textContent,
        marked: [first, second].map(({ fork }) => line(fork).includes("not read whole")),
      };
    };
    await render(snapshot);
    expect(words()).toEqual({
      row: "1ready",
      lead: "1 ready to merge",
      foot: "1 more in To do",
      marked: [false, false],
    });
    await unmount();
    container.remove();
    first.putOff = true;
    today.causes.notRead.release = [`${first.fork}: release PRs`];
    await render(snapshot);
    expect(words()).toEqual({
      row: "1+ready",
      lead: "1+ ready to merge",
      foot: "1+ more in To do",
      marked: [true, false],
    });
  });

  it.each([
    ["put off", { putOff: true as const }, "2+ PRs"],
    ["read, another not", {}, "2 PRs"],
  ])("one fork's pull requests %s open from their count", async (_case, change, pill) => {
    const snapshot = current();
    const causes = snapshot.briefing.today?.causes;
    const row = causes?.rows.find(({ id }) => id === "other");
    const fork = row?.forks[0];
    const pull = fork?.objects[0];
    if (!causes || !fork || !pull) throw new Error("6 Nov has its one-PR NOTICE chore");
    fork.objects = [pull, { ...pull, id: `${pull.id}0`, url: `${pull.url}0` }];
    Object.assign(fork, change);
    causes.notRead.other = ["storage"];
    await render(snapshot);
    expect(causeRow("other")?.querySelector(".yours-open .row-card-trigger")?.textContent).toBe(
      pill,
    );
  });

  it.each([
    [0, 1, "1 more in To do"],
    [2, 0, "2 more in Blocked"],
    [3, 4, "3 more in Blocked · 4 more in To do"],
  ])("shows only the nonzero remainders (%i Blocked, %i To do)", async (blocked, waiting, foot) => {
    const snapshot = current();
    const release = snapshot.briefing.today?.causes?.rows.find(({ id }) => id === "release");
    if (!release) throw new Error("6 Nov has its Release cause");
    release.remainder = { blocked, waiting };
    await render(snapshot);
    expect(causeRow("release")?.querySelector(".row-card-foot")?.textContent).toBe(foot);
  });
});
