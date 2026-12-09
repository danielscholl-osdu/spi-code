// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readGenerated } from "../../../../../scripts/watch-generated.mjs";

const sixteenth = () =>
  ViewSnapshotSchema.parse(JSON.parse(readGenerated("service/snapshot-1116.json")));
const states = JSON.parse(readGenerated("service/states.json"));

function stateOf(name: string): ViewSnapshot {
  const { fork, service, lines, environment, fleet } = states[name];
  const body = sixteenth();
  Object.assign(body, { provenance: [] });
  Object.assign(body.briefing, { lines, environment });
  Object.assign(body.briefing.today ?? {}, { fleet });
  body.services = (body.services ?? []).map((entry) => (entry.service === fork ? service : entry));
  return ViewSnapshotSchema.parse(body);
}

const SWEPT = "2026-11-17T01:06:12.682Z";
const zone = process.env.TZ;
let container: HTMLElement;
let unmount = async () => {};

async function mount(
  body: ViewSnapshot,
  id: string,
  { row, waiting = 0, reading = false }: { row?: string; waiting?: number; reading?: boolean } = {},
) {
  const { default: ServicePage } = await import("./index.js");
  const { watchStore: watch } = await import("../../store/watch.js");
  const { threadStore } = await import("../../threads/store.js");
  threadStore.setState({
    threads: Array.from({ length: waiting }, (_, n) => ({
      id: `thread-${n}`,
      thread: { scope: id, title: "Fix it" },
      status: "Waiting on you" as const,
      sequence: n,
      updatedAt: 1,
      activeAt: 1,
      settledAt: null,
      unread: false,
    })),
  });
  const request = { id: "r", sweep: null, previousSweep: null, afterCursor: 0, joined: false };
  watch.setState({
    snapshot: { cursor: body.cursor, body },
    sweepRequest: reading ? request : null,
  });
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(<ServicePage id={id} tab="overview" row={row} store={watch} />),
  );
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
    threadStore.setState({ threads: null });
  };
}

const $ = <T extends Element = HTMLElement>(selector: string) =>
  container.querySelector<T>(selector);
const words = (element: Element | null | undefined) =>
  element?.textContent?.replace(/\s+/g, " ").trim();
const text = (selector: string) => words($(selector));
const click = (selector: string) => act(async () => $(selector)?.click());
const cell = (row: string, name: string) => text(`[data-row="${row}"] > .yours-${name}`);
const rows = (section: string) =>
  [...container.querySelectorAll<HTMLElement>(`[data-section="${section}"] [data-row]`)].map(
    ({ dataset }) => dataset.row,
  );

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse(SWEPT));
  window.location.hash = "";
});
afterEach(async () => {
  await unmount();
  unmount = async () => {};
  vi.useRealTimers();
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

it("draws Blocked before To do, red main first, then the deadline, then the oldest", async () => {
  await mount(stateOf("red"), "search");
  expect(
    [...container.querySelectorAll(".yours-head h2")].map((heading) => words(heading)),
  ).toEqual([
    "Blocked",
    "To do",
    expect.stringMatching(/^Backlog/),
    expect.stringMatching(/^Activity/),
  ]);
  expect(rows("blocked")).toEqual(["main:search", "sync-run:search"]);
  expect(rows("waiting")).toEqual(["rollout:search", "gate2:search", "gate1:search"]);
  expect(container.querySelectorAll(".yours-cols")).toHaveLength(1);
});

it.each([
  [
    "red",
    "search",
    "main:search",
    ["Main", "Environment timeout", "1failing", "Attempt 1↗", "20m ago"],
    "Validation · Deploy and Test · Prove→ Re-run the failed jobs once.",
  ],
  [
    "busy",
    "search",
    "sync-run:search",
    ["Upstream sync", "Sync failed", "1failed", "Run↗", "58m ago"],
    "Sync Upstream · retries in 22h→ Open the failed Sync Upstream run and fix what stopped it.",
  ],
  [
    "busy",
    "search",
    "gate1:search",
    ["Sync PR", "10 commits", "1to upgrade", "PR #77↗", "6d ago"],
    "os-core-common 10.0.0→ Upgrade os-core-common 10.0.0 on the fork before merging sync PR #77.",
  ],
  [
    "busy",
    "search",
    "rollout:search",
    ["Template", "Template sync", "1to dispatch", "Template ›", "in 6h"],
    "Template 1a4730d not synced yet",
  ],
  [
    "alert",
    "legal",
    "security:dependabot:org.asynchttpclient:async-http-client",
    ["Critical alert", "async-http-client", "1critical", "Alerts↗", ""],
    "→ No fixed release is published; replace the dependency or record the accepted risk.",
  ],
] as const)("draws a %s fork's %s row %s in Today's columns", async (state, id, row, at, small) => {
  await mount(stateOf(state), id);
  const [where, what, status, open, when] = at;
  expect(text(`[data-row="${row}"] .yours-what > :first-child`)).toBe(what);
  expect(text(`[data-row="${row}"] .yours-what small`)).toBe(small);
  expect(["where", "status", "open", "when"].map((name) => cell(row, name))).toEqual([
    where,
    status,
    open,
    when,
  ]);
});

it.each([
  ["UTC", "00:52"],
  ["Pacific/Kiritimati", "14:52"],
])("puts held rows last under what was not read, and says when, in TZ=%s", async (tz, clock) => {
  process.env.TZ = tz;
  vi.resetModules();
  await mount(stateOf("held"), "search");
  expect(rows("waiting")).toEqual(["rollout:search", "gate2:search", "gate1:search"]);
  const band = $(".service-held");
  expect(words(band)).toBe(`Pull requests not read · Showing the read from ${clock}`);
  expect(band?.previousElementSibling?.getAttribute("data-row")).toBe("rollout:search");
  expect(band?.nextElementSibling?.getAttribute("data-row")).toBe("gate2:search");
  expect($(".today-calm")).toBeNull();
  await click(".service-held .today-gap");
  expect(window.location.hash).toMatch(/^#evidence/);
});

it.each([
  ["clean", {}, "No action needed", null],
  ["clean", { reading: true }, /^No action needed as of \d\d:\d\d$/, null],
  ["clean", { waiting: 1 }, null, "1 thread waiting ›"],
  ["partly", {}, "No action found partial read", null],
  ["partly", { waiting: 2 }, "No action found partial read", "2 threads waiting ›"],
  ["busy", { waiting: 1 }, null, null],
  ["held", {}, null, null],
] as const)("says the calm line of a %s fork with %j", async (state, options, calm, threads) => {
  await mount(stateOf(state), states[state].fork, options);
  if (calm instanceof RegExp) expect(text(".today-calm")).toMatch(calm);
  else expect(text(".today-calm") ?? null).toBe(calm);
  expect(text(".service-waiting") ?? null).toBe(threads);
  if (!threads) return;
  await click(".service-waiting");
  expect(window.location.hash).toBe(`#service/${states[state].fork}/threads`);
});

it("opens a sync PR on what it needs, then its own facts", async () => {
  await mount(stateOf("busy"), "search", { row: "gate1:search" });
  expect(
    [...container.querySelectorAll(".upstream-item")].map((line) =>
      [...line.children].slice(0, 2).map((part) => words(part)),
    ),
  ).toEqual([
    [
      "To upgrade",
      "M28: Spring Boot 4 / Spring 7 on Java 25 (vulnerability remediation)os-core-common 10.0.0",
    ],
    ["Then", "Review the sync PR on GitHub and merge it."],
    ["Author", "osdu-spi-automation"],
    ["Branch", "sync/upstream-20261111-000733 into the upstream branch"],
    ["Reviewers", "not read"],
    ["Checks", "No checks reported"],
    ["Labels", "upstream-sync, human-required"],
    ["Issue #78 ↗", "Tracking issue"],
  ]);
  expect(text(".opened-body-sources")).toBe(
    "Commit 3e8b537↗Checks↗Files↗Upstream ›✦Ask about this",
  );
});

const COMMIT = "https://community.opengroup.org/osdu/platform/system/search-service/-/commit";
it("starts a thread from the fork, with every link the opened row draws", async () => {
  const { threadStore } = await import("../../threads/store.js");
  await mount(stateOf("busy"), "search", { row: "gate1:search" });
  const { target } = threadStore.getState();
  expect(target).toMatchObject({
    subject: "gate1:search",
    scope: "search",
    origin: "Started from search › 10 commits",
  });
  const drawn = [...container.querySelectorAll<HTMLElement>(".upstream-item [title*='/commit/']")];
  expect(drawn).toHaveLength(1);
  expect(target?.urls).toEqual([
    "https://github.com/Azure/osdu-spi-search/pull/77",
    `${COMMIT}/3e8b5376576b6e1404af0f8724a40ee437a58397`,
    "https://github.com/Azure/osdu-spi-search/pull/77/checks",
    "https://github.com/Azure/osdu-spi-search/pull/77/files",
    `${COMMIT}/a6d57bff9a6db7d4d6e81354c73619e47b403875`,
  ]);
});

it("opens a red main on its failed job and its environment, and leads to Runs", async () => {
  await mount(stateOf("red"), "search", { row: "main:search" });
  expect(
    [...($(".upstream-opened")?.children ?? [])].slice(0, -1).map((part) => words(part)),
  ).toEqual([
    "Failed job 1",
    "Deploy and TestProveAttempt 1",
    "Environment",
    "Deploy lanefailed in attempt 1 · 14:44",
    "ThenIf it fails again, diagnose.",
  ]);
  expect($('.upstream-opened h3[data-tone="bad"]')?.textContent).toBe("Failed job 1");
  expect(text(".opened-body-sources")).toBe("Deployments↗Runs ›✦Ask about this");
  await click(".upstream-opened .yours-place");
  expect(window.location.hash).toBe("#service/search/runs");
});

it("opens nothing on a row core has no item for, and leads it to Template", async () => {
  await mount(stateOf("busy"), "search", { row: "rollout:search" });
  expect($('[data-row="rollout:search"] .yours-head-button')).toBeNull();
  expect($('[data-row="rollout:search"] .yours-chevron')).toBeNull();
  expect($(".upstream-opened")).toBeNull();
  await click('[data-row="rollout:search"] .yours-place');
  expect(window.location.hash).toBe("#engineering-system");
});

it("says the rows were not read on a sweep saved before core gave a view", async () => {
  const body = stateOf("busy");
  for (const service of body.services ?? []) delete service.view;
  await mount(body, "search");
  expect(text(".service-quiet")).toBe("⌀ This fork's rows were not read.");
});

it.each(["UTC", "Pacific/Kiritimati"])(
  "withdraws a scheduled row once its time has passed on the viewer's clock in TZ=%s",
  async (tz) => {
    process.env.TZ = tz;
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-11-17T01:59:59.000Z"));
    await mount(stateOf("waiting"), "file");
    const wait = "automation:cascade:2026-11-17T02:00:00.000Z";
    const rest = [
      "automation:template:2026-11-17T08:00:00.000Z",
      "automation:sync:2026-11-18T00:00:00.000Z",
    ];
    const target = () => $('[data-station="integration"] .fleet-hit')?.getAttribute("href");
    expect(rows("moving")).toEqual([wait, ...rest]);
    expect(target()).toBe(`#service/file/overview/${encodeURIComponent(wait)}`);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(rows("moving")).toEqual(rest);
    expect(target()).toBe("#service/file/upstream");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6 * 3_600_000);
    });
    expect(rows("moving")).toEqual(rest.slice(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16 * 3_600_000);
    });
    expect(text('[data-section="moving"]')).toBeUndefined();
  },
);

it.each([
  ["UTC", "daily at 08:00"],
  ["Pacific/Kiritimati", "nightly at 22:00"],
])(
  "draws a daily row at its clock time, and a saved row as it reads, in TZ=%s",
  async (tz, clock) => {
    process.env.TZ = tz;
    vi.resetModules();
    await mount(stateOf("waiting"), "file");
    const template = "automation:template:2026-11-17T08:00:00.000Z";
    expect(cell(template, "what")).toBe(clock);
    expect(cell(template, "when")).toBe("in 6h");
    await unmount();
    const body = stateOf("running");
    const section = body.services
      ?.find(({ service }) => service === "file")
      ?.view?.overview.sections.find(({ id }) => id === "moving");
    const [row] = section?.rows ?? [];
    if (!section || !row) throw new Error("No Automation");
    section.rows = [
      {
        id: "gate2:file",
        icon: row.icon,
        part: "Integration PR",
        what: "Checks",
        status: row.status,
        age: "3h",
      },
    ];
    await mount(ViewSnapshotSchema.parse(body), "file");
    expect([rows("moving"), cell("gate2:file", "what"), cell("gate2:file", "when")]).toEqual([
      ["gate2:file"],
      "Checks",
      "3h ago",
    ]);
  },
);
