// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CanWaitCause, ViewSnapshot } from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { openSelection, setOpenSelection } from "../../app/navigation.js";
import { createSelectionStore } from "../../panels/selection.js";
import { mixedSnapshot } from "../../store/test-snapshot.js";
import { createWatchStore } from "../../store/watch.js";
import { fixtureLoader, installSpi } from "../../test-utils/harness.js";
import { watchFixtureText } from "../../test-utils/watch-fixtures.test-helper.js";
import { threadStore } from "../../threads/store.js";
import Today from "../today/index.js";
import { stackRepository } from "./opening.js";

const loadFixture = fixtureLoader(readFixture);
const STACK_REPO = "Azure/osdu-spi-stack";
const pull = (n: number) => `https://github.com/${STACK_REPO}/pull/${n}`;
const object = (n: number, since: string, age: string) => ({
  id: pull(n),
  url: pull(n),
  label: `PR #${n}`,
  age,
  count: 1,
  since,
});

/** osdu-spi-stack's own rows as core projects them from its PRs read on 8 Dec. */
const STACK_ROWS: CanWaitCause[] = [
  {
    id: `release:${STACK_REPO}`,
    kind: "release",
    headline: "Release PRs",
    count: 1,
    forkCount: 0,
    age: "23m",
    forks: [
      {
        fork: "osdu-spi-stack",
        group: "program",
        count: 1,
        objects: [object(529, "2026-12-08T20:36:04Z", "23m")],
      },
    ],
    repository: STACK_REPO,
    home: "environment",
    detail: "chore: release 2.2.0",
  },
  {
    id: `dependabot:${STACK_REPO}`,
    kind: "dependabot",
    headline: "Dependabot PRs",
    count: 2,
    forkCount: 0,
    age: "1d 8h",
    forks: [
      {
        fork: "osdu-spi-stack",
        group: "program",
        count: 2,
        objects: [
          object(522, "2026-12-07T12:11:48Z", "1d 8h"),
          object(521, "2026-12-07T12:09:00Z", "1d 8h"),
        ],
      },
    ],
    repository: STACK_REPO,
    home: "environment",
    detail: "python-minor-patch group · gh-actions group",
  },
];

/** A sweep with osdu-spi-stack's 8 Dec rows in Backlog. */
function with1208(body: ViewSnapshot): ViewSnapshot {
  const causes = body.briefing.today?.causes;
  if (!causes) throw new Error("The sweep has Backlog causes");
  causes.rows = [
    ...causes.rows.filter(({ home }) => home !== "environment"),
    ...structuredClone(STACK_ROWS),
  ];
  return body;
}

const recorded = () => with1208(loadFixture("snapshot-1106.json"));
const mixed = () =>
  with1208(mixedSnapshot(watchFixtureText("snapshot-mixed-59d6895.json", readFixture)));

let harness: ReturnType<typeof installSpi>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.location.hash = "#today/stack";
  setOpenSelection(null);
  harness = installSpi();
  threadStore.setState({ threads: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  harness.restore();
  setOpenSelection(null);
  threadStore.setState({ threads: [] });
  vi.restoreAllMocks();
});

async function render(body: ViewSnapshot, tab: "stack" | undefined = "stack") {
  const store = createWatchStore(vi.fn(), createSelectionStore({ postMessage: vi.fn() }));
  store.setState({ snapshot: { cursor: body.cursor, body } });
  await act(async () => root.render(<Today store={store} {...(tab ? { tab } : {})} />));
  return async (next: ViewSnapshot) =>
    act(async () => store.setState({ snapshot: { cursor: next.cursor, body: next } }));
}

const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const causeRow = (id: string) =>
  container.querySelector<HTMLElement>(`.yours-row[data-cause][data-row=${JSON.stringify(id)}]`);
const click = (element: Element | null | undefined) =>
  act(async () => (element as HTMLElement | null)?.click());
const todo = () => ({
  groups: all(".place-group h3").map((heading) => heading.textContent),
  items: all(".place-group .place-item").map(({ dataset }) => dataset.itemId),
  notRead: all(".place-group .today-not-read").map((line) =>
    line.textContent?.replace(" Evidence ›", "").trim(),
  ),
});

it.each([
  ["the menu renders", true],
  ["the menu is plain text on a sweep saved before repo", false],
])(
  "Stack's header line keeps its figures and draws no repository link when %s",
  async (_, menu) => {
    const body = recorded();
    const repository = body.briefing.repositories.rows.find(
      ({ name }) => name === "osdu-spi-stack",
    );
    if (!repository) throw new Error("6 Nov reads the stack repository");
    expect(stackRepository(body)).toBe(`https://github.com/${STACK_REPO}`);
    if (!menu) delete repository.repo;
    await render(body);
    const line = container.querySelector(".place-reading .repository-facts-line");
    expect(line?.querySelector("a, button, [role]")).toBeNull();
    expect(line?.textContent).toBe(
      `osdu-spi-stack · Issues ${repository.cells.issues.text}${repository.cells.issues.rest} · Pull Requests ${repository.cells.changes.text} · Dependabot Bumps ${repository.cells.dependabot.text}`,
    );
    expect(container.querySelector(".env-line")?.nextElementSibling).toBe(line);
    expect(container.querySelector(".place-tab-actions [aria-haspopup='menu']") !== null).toBe(
      menu,
    );
    expect(
      container.querySelector(`.environment a[href="https://github.com/${STACK_REPO}"]`),
    ).toBeNull();
  },
);

it.each([
  ["a paired lane", true, undefined, "v2.2.0 waits on PR #529"],
  ["a lane core did not pair", false, undefined, null],
  ["an opened day", true, "day", null],
] as const)("the Upgrade lane names the next version on %s", async (_, paired, day, text) => {
  const body = recorded();
  const lane = body.briefing.environment.lanes.find(({ id }) => id === "upgrade");
  if (!lane) throw new Error("6 Nov draws the Upgrade lane");
  if (paired)
    lane.next = {
      version: "2.2.0",
      pr: { number: 529, url: pull(529) },
      text: "v2.2.0 waits on PR #529",
    };
  if (day) {
    const store = createWatchStore(vi.fn(), createSelectionStore({ postMessage: vi.fn() }));
    store.setState({ snapshot: { cursor: body.cursor, body } });
    const key = body.briefing.environment.days?.at(-2)?.day;
    if (!key) throw new Error("6 Nov has its week's days");
    await act(async () => root.render(<Today store={store} tab="stack" range={key} />));
  } else await render(body);
  const next = container.querySelector('[data-lane="upgrade"] .env-next a');
  expect(next?.textContent?.replace("↗", "") ?? null).toBe(text);
  if (text) expect(next?.getAttribute("href")).toBe(pull(529));
  expect(container.querySelectorAll(".env-next")).toHaveLength(text ? 1 : 0);
});

it("on the 8 Dec shape draws #529, #522 and #521 in Backlog once, here and on Overview", async () => {
  const body = recorded();
  const backlog = () =>
    all(".yours-row[data-cause]")
      .filter(({ dataset }) => dataset.repository === STACK_REPO)
      .map((row) => ({
        row: row.dataset.row,
        detail: row.querySelector(".yours-what small")?.textContent,
        status: row.querySelector(".yours-status")?.textContent,
      }));
  const expected = [
    { row: `release:${STACK_REPO}`, detail: "chore: release 2.2.0", status: "1open" },
    {
      row: `dependabot:${STACK_REPO}`,
      detail: "python-minor-patch group · gh-actions group",
      status: "2open",
    },
  ];
  const release529 = () =>
    all(".yours-row").filter((row) => row.textContent?.includes("chore: release 2.2.0"));
  await render(body);
  expect(backlog()).toEqual(expected);
  expect(release529()).toHaveLength(1);
  expect(container.querySelector(".place-in-tab")?.nextElementSibling?.matches(".stack-rows")).toBe(
    true,
  );

  await render(body, undefined);
  expect(backlog()).toEqual(expected);
  expect(release529()).toHaveLength(1);
});

it("To do holds the environment's waiting items and nothing twice", async () => {
  const body = mixed();
  const reading = body.readings.find(({ anchor }) => anchor.kind === "environment")?.content;
  const held = body.briefing.lines?.flatMap(({ members }) =>
    members.filter(({ home }) => home === "environment").map(({ id }) => id),
  );
  expect(held).toEqual(["approvals:Azure/osdu-spi-stack"]);
  expect(reading?.itemIds).toContain("approvals:Azure/osdu-spi-stack");
  await render(body);
  expect(todo()).toEqual({
    groups: ["To do"],
    items: reading?.items.map(({ id }) => id),
    notRead: [],
  });
});

/** The mixed sweep with its environment reading holding only these items, and its stack row on a line. */
function sources(environment: "item" | "none" | "unread", stack: "row" | "none" | "unread") {
  const body = mixed();
  const index = body.readings.findIndex(({ anchor }) => anchor.kind === "environment");
  const reading = body.readings[index];
  if (!reading?.content) throw new Error("The mixed sweep reads the environment");
  if (environment === "unread") reading.content = null;
  else {
    const items = environment === "item" ? reading.content.items.slice(0, 1) : [];
    reading.content = { ...reading.content, items, itemIds: items.map(({ id }) => id) };
  }
  const lines = body.briefing.lines ?? [];
  if (stack === "none")
    body.briefing.lines = lines.filter(({ members }) =>
      members.every(({ home }) => home !== "environment"),
    );
  if (stack === "unread") {
    body.briefing.lines = lines.filter(({ members }) =>
      members.every(({ home }) => home !== "environment"),
    );
    const release = body.briefing.today?.causes?.rows.find(
      ({ id }) => id === `release:${STACK_REPO}`,
    );
    if (!release?.forks[0]) throw new Error("The 8 Dec rows hold the release row");
    release.count = 0;
    release.forks[0] = {
      fork: "osdu-spi-stack",
      group: "program",
      count: 0,
      notRead: true,
      objects: [],
    };
  }
  return body;
}

const STOPPED = "stack:38181620856";
const APPROVALS = "approvals:Azure/osdu-spi-stack";
const ENV_LINE = "Waiting work not read on Environment.";
const STACK_LINE = "Pull requests not read on osdu-spi-stack.";

it.each([
  ["an environment item only", "item", "none", [STOPPED], []],
  ["a stack row only", "none", "row", [APPROVALS], []],
  ["both", "item", "row", [STOPPED, APPROVALS], []],
  ["neither", "none", "none", null, []],
  ["the environment not read", "unread", "row", [APPROVALS], [ENV_LINE]],
  ["the stack's PRs not read", "item", "unread", [STOPPED], [STACK_LINE]],
  ["both not read", "unread", "unread", [], [ENV_LINE, STACK_LINE]],
] as const)("To do with %s", async (_, environment, stack, items, notRead) => {
  await render(sources(environment, stack));
  expect(todo()).toEqual(
    items === null ? { groups: [], items: [], notRead: [] } : { groups: ["To do"], items, notRead },
  );
});

it("a request a thread opened on osdu-spi-stack draws dashed here until its row holds it, then the row carries its marker", async () => {
  const swept = recorded();
  const url = pull(529);
  const unswept: ViewSnapshot = JSON.parse(JSON.stringify(swept), (_key, value) =>
    value === url ? pull(1529) : value,
  );
  threadStore.setState({
    threads: [
      {
        id: "stack-thread",
        thread: {
          scope: "environment",
          title: "Cut the stack release",
          request: { forge: "github", repository: STACK_REPO, requestNumber: 529, url },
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
  const pending = () => container.querySelector('.stack-rows [data-section="pending"]');
  expect(marks(pending())).toEqual({ pending: 1, owned: 0 });
  const release = `release:${STACK_REPO}`;
  await click(causeRow(release)?.querySelector(".yours-what button"));
  expect(marks(container)).toEqual({ pending: 1, owned: 0 });
  await swap(swept);
  expect(pending()).toBeNull();
  expect(marks(container)).toEqual({ pending: 0, owned: 1 });
  expect(marks(causeRow(release)?.nextElementSibling)).toEqual({ pending: 0, owned: 1 });
});

it.each([
  ["#529", "osdu-spi-stack|pr:Azure/osdu-spi-stack:529", `release:${STACK_REPO}`],
  ["#521", "osdu-spi-stack|pr:Azure/osdu-spi-stack:521", `dependabot:${STACK_REPO}`],
])("opens an old Repositories selection for %s at its row, with focus", async (_, rline, row) => {
  setOpenSelection({ kind: "rline", id: rline });
  await render(recorded());
  expect(openSelection()).toEqual({ kind: "cause", id: row });
  const head = causeRow(row)?.querySelector(".yours-what button");
  expect(causeRow(row)?.hasAttribute("data-open")).toBe(true);
  expect(document.activeElement).toBe(head);
});

it("opens an old Repositories selection Stack draws no row for at the tab, with nothing open", async () => {
  setOpenSelection({ kind: "rline", id: "osdu-spi-stack|issue:Azure/osdu-spi-stack:409" });
  await render(recorded());
  expect(window.location.hash).toBe("#today/stack");
  expect(openSelection()).toBeNull();
});

const thread = (url: string, requestNumber: number) => ({
  id: "stack-thread",
  thread: {
    scope: "environment",
    title: "Cut the stack release",
    request: { forge: "github" as const, repository: STACK_REPO, requestNumber, url },
  },
  status: "Open" as const,
  sequence: 1,
  updatedAt: 1,
  activeAt: 1,
  settledAt: null,
  unread: false,
});

it("draws a request a thread opened on a quiet, wholly read osdu-spi-stack dashed here", async () => {
  const body = recorded();
  const causes = body.briefing.today?.causes;
  if (!causes) throw new Error("The sweep has Backlog causes");
  causes.rows = causes.rows.filter(({ home }) => home !== "environment");
  for (const row of body.briefing.repositories.rows)
    if (row.name === "osdu-spi-stack") row.sections = [];
  const url = pull(1530);
  threadStore.setState({ threads: [thread(url, 1530)] });
  await render(body);
  expect(
    container.querySelectorAll(`.stack-rows [data-state="pending"][data-request="${url}"]`),
  ).toHaveLength(1);
});

/** The mixed sweep with its stack action row standing for one of osdu-spi-stack's PRs. */
function stackPrRow(number: number, swept = true) {
  const body = mixed();
  const member = body.briefing.lines
    ?.flatMap(({ members }) => members)
    .find(({ id }) => id === APPROVALS);
  if (!member) throw new Error("The mixed sweep has the stack's action row");
  if (swept) member.primary = { kind: "pr", label: `PR #${number}`, url: pull(number) };
  return body;
}

it("a pending request swept into To do carries its thread's marker on the row and its opened body", async () => {
  const url = pull(1531);
  threadStore.setState({ threads: [thread(url, 1531)] });
  const marks = (scope: ParentNode | null | undefined) => ({
    pending: scope?.querySelectorAll(`[data-state="pending"][data-request="${url}"]`).length ?? 0,
    owned: scope?.querySelectorAll(`[data-state="owned"][data-request="${url}"]`).length ?? 0,
  });
  const row = () => container.querySelector(`.place-item[data-item-id="${APPROVALS}"]`);
  const swap = await render(stackPrRow(1531, false));
  expect(marks(container)).toEqual({ pending: 1, owned: 0 });
  await swap(stackPrRow(1531));
  expect(marks(container)).toEqual({ pending: 0, owned: 1 });
  expect(marks(row())).toEqual({ pending: 0, owned: 1 });
  await click(row()?.querySelector("[data-selection-id]"));
  expect(marks(container.querySelector('[role="dialog"]'))).toEqual({ pending: 0, owned: 1 });
});

it("opens an old Repositories selection for a stack action row at that row, with focus", async () => {
  setOpenSelection({ kind: "rline", id: "osdu-spi-stack|pr:Azure/osdu-spi-stack:1532" });
  await render(stackPrRow(1532));
  expect(openSelection()).toEqual({ kind: "item", id: APPROVALS });
  expect(container.querySelector(`[role="dialog"][data-selection="item~${APPROVALS}"]`)).not.toBe(
    null,
  );
  expect(document.activeElement).toBe(
    container.querySelector(`.place-item[data-item-id="${APPROVALS}"] [data-selection-id]`),
  );
});

it.each([
  ["read", "item", "0", "Pull Requests 0 · Dependabot Bumps 0"],
  ["not read", "unread", "0", "Pull Requests not read · Dependabot Bumps not read"],
  ["read in part", "unread", "1+", "Pull Requests 1+ · Dependabot Bumps 1+"],
] as const)("the header line on a pull list %s", async (_, stack, figure, text) => {
  const body = sources("item", stack === "item" ? "row" : "unread");
  const repository = body.briefing.repositories.rows.find(({ name }) => name === "osdu-spi-stack");
  if (!repository) throw new Error("The mixed sweep reads the stack repository");
  repository.cells.changes = { text: figure, tone: "neutral" };
  repository.cells.dependabot = { text: figure, tone: "neutral" };
  await render(body);
  expect(container.querySelector(".place-reading .repository-facts-line")?.textContent).toContain(
    text,
  );
});
