// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type CanWaitCause,
  type ViewSnapshot,
  ViewSnapshotSchema,
  when,
} from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { openSelection, setOpenSelection } from "../../app/navigation.js";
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

async function render(body: ViewSnapshot, tab: "stack" | "overview" = "stack") {
  const store = createWatchStore(vi.fn());
  store.setState({ snapshot: { cursor: body.cursor, body } });
  await act(async () => root.render(<Today store={store} {...(tab === "stack" ? { tab } : {})} />));
  return async (next: ViewSnapshot) =>
    act(async () => store.setState({ snapshot: { cursor: next.cursor, body: next } }));
}

const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const causeRow = (id: string) =>
  container.querySelector<HTMLElement>(`.yours-row[data-cause][data-row=${JSON.stringify(id)}]`);
const click = (element: Element | null | undefined) =>
  act(async () => (element as HTMLElement | null)?.click());
const OWN = ".environment .today-table--own";
/** Blocked and To do on Stack's table: each section's item rows and its not-read lines. */
const table = () =>
  all(`${OWN} .yours-section`)
    .filter(({ dataset }) => dataset.section === "blocked" || dataset.section === "waiting")
    .map((section) => ({
      section: section.dataset.section,
      items: [...section.querySelectorAll<HTMLElement>(".yours-row[data-item-id]")].map(
        ({ dataset }) => dataset.itemId,
      ),
      notRead: [...section.querySelectorAll(".today-not-read")].map((line) =>
        line.textContent?.replace(" Evidence ›", "").trim(),
      ),
    }));

it.each([
  ["the menu renders", true],
  ["the menu is plain text on a sweep saved before repo", false],
])(
  "Stack's first line is the repository's name, its running version and the status group, and no counts line, when %s",
  async (_, menu) => {
    const body = recorded();
    const repository = body.briefing.repositories.rows.find(
      ({ name }) => name === "osdu-spi-stack",
    );
    if (!repository) throw new Error("6 Nov reads the stack repository");
    expect(stackRepository(body)).toBe(`https://github.com/${STACK_REPO}`);
    if (!menu) delete repository.repo;
    await render(body);
    const version = body.briefing.environment.version;
    expect(version).toBe("v0.35.3");
    const actions = container.querySelector(".place-tab-actions");
    const group = actions?.querySelector(".env-status-group");
    expect(actions?.textContent?.trim()).toBe(`osdu-spi-stack${version}${group?.textContent}`);
    expect(group?.textContent).not.toContain(version);
    expect(actions?.querySelector(".env-version")?.textContent).toBe(version);
    expect(container.querySelector(".repository-facts-line")).toBeNull();
    expect(container.querySelector(".place-tab-actions [aria-haspopup='menu']") !== null).toBe(
      menu,
    );
    expect(
      container.querySelector(`.environment a[href="https://github.com/${STACK_REPO}"]`),
    ).toBeNull();
  },
);

it.each([
  ["a paired lane", true, undefined, "v2.2.0 next"],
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
      text: "v2.2.0 next",
    };
  if (day) {
    const store = createWatchStore(vi.fn());
    store.setState({ snapshot: { cursor: body.cursor, body } });
    const key = body.briefing.environment.days?.at(-2)?.day;
    if (!key) throw new Error("6 Nov has its week's days");
    await act(async () => root.render(<Today store={store} tab="stack" range={key} />));
  } else await render(body);
  const next = container.querySelector('[data-lane="upgrade"] .env-lane-label .env-next');
  expect(next?.textContent ?? null).toBe(text);
  expect(container.querySelectorAll(".env-next")).toHaveLength(text ? 1 : 0);
});

it("on the 8 Dec shape draws #529, #522 and #521 in Stack's Backlog once, and none on Overview", async () => {
  const body = recorded();
  const lane = body.briefing.environment.lanes.find(({ id }) => id === "upgrade");
  if (!lane) throw new Error("6 Nov draws the Upgrade lane");
  lane.next = {
    version: "2.2.0",
    pr: { number: 529, url: pull(529) },
    text: "v2.2.0 next",
    waits: "Upgrade to v2.2.0 waits on it",
  };
  const backlog = () =>
    all(".yours-row[data-cause]")
      .filter(({ dataset }) => dataset.repository === STACK_REPO)
      .map((row) => ({
        row: row.dataset.row,
        where: row.querySelector(".yours-where")?.textContent,
        detail: row.querySelector(".yours-what small")?.textContent,
        status: row.querySelector(".yours-status")?.textContent,
        open: (
          row.querySelector(".yours-open .row-card-trigger") ?? row.querySelector(".yours-open")
        )?.textContent?.replace("↗", ""),
        href: row.querySelector(".yours-open > a")?.getAttribute("href") ?? null,
      }));
  const release529 = () =>
    all(".yours-row").filter((row) => row.textContent?.includes("chore: release 2.2.0"));
  await render(body);
  expect(backlog()).toEqual([
    {
      row: `release:${STACK_REPO}`,
      where: "osdu-spi-stack",
      detail: "chore: release 2.2.0 · Upgrade to v2.2.0 waits on it",
      status: "",
      open: "#529",
      href: pull(529),
    },
    {
      row: `dependabot:${STACK_REPO}`,
      where: "osdu-spi-stack",
      detail: "python-minor-patch group · gh-actions group",
      status: "2open",
      open: "2 PRs",
      href: null,
    },
  ]);
  expect(
    [
      ...(causeRow(`dependabot:${STACK_REPO}`)?.querySelectorAll(".row-card-line a.kit-link") ??
        []),
    ].map((a) => a.getAttribute("href")),
  ).toEqual([pull(522), pull(521)]);
  expect(release529()).toHaveLength(1);
  expect(
    container
      .querySelector(".place-in-tab .place-reading")
      ?.firstElementChild?.matches(".today-table--own"),
  ).toBe(true);

  window.location.hash = "#today";
  await render(body, "overview");
  expect(container.querySelector(OWN)).toBeNull();
  expect(backlog()).toEqual([]);
  expect(release529()).toHaveLength(0);
});

it("a paired release PR a failed check moved to To do keeps what the Upgrade waits on", async () => {
  const body = recorded();
  const lane = body.briefing.environment.lanes.find(({ id }) => id === "upgrade");
  const causes = body.briefing.today?.causes;
  if (!lane || !causes) throw new Error("8 Dec draws the Upgrade lane and Backlog");
  lane.next = {
    version: "2.2.0",
    pr: { number: 529, url: pull(529) },
    text: "v2.2.0 next",
    waits: "Upgrade to v2.2.0 waits on it",
  };
  causes.rows = causes.rows.filter(({ id }) => id !== `release:${STACK_REPO}`);
  body.briefing.lines = [
    ...(body.briefing.lines ?? []),
    {
      id: "waiting:pr:529",
      section: "waiting",
      subject: "osdu-spi-stack",
      headline: "Release PR fails Validate",
      detail: "chore: release 2.2.0",
      cause: "",
      effect: "",
      steps: [],
      members: [
        {
          id: "pr:529",
          ids: ["pr:529"],
          fork: "osdu-spi-stack",
          home: "environment",
          subject: pull(529),
          primary: { kind: "pr", label: "PR #529", url: pull(529) },
          cause: "",
          effect: "",
          steps: [],
          evidence: { areas: [], attributed: "item", notRead: [] },
          gate: { state: "failed", text: "Fails Validate" },
        },
      ],
    },
  ];
  await render(body);
  const row = container.querySelector(
    `${OWN} [data-section=waiting] .yours-row[data-item-id="pr:529"]`,
  );
  expect(row?.querySelector(".yours-what small")?.textContent).toBe(
    "chore: release 2.2.0 · Upgrade to v2.2.0 waits on it",
  );
  expect(row?.querySelector(".today-gate-mark")?.getAttribute("aria-label")).toBe("Fails Validate");
  expect(all(".yours-row").filter((r) => r.textContent?.includes("waits on it"))).toHaveLength(1);
});

it("a one-PR Backlog gate draws only on Stack's own table", async () => {
  const body = recorded();
  const release = body.briefing.today?.causes?.rows.find(
    ({ id }) => id === `release:${STACK_REPO}`,
  );
  const object = release?.forks[0]?.objects[0];
  if (!object) throw new Error("Stack has its release PR");
  object.gate = { state: "running", text: "Checks running" };
  await render(body);
  const own = causeRow(`release:${STACK_REPO}`)?.querySelector(".today-gate-mark");
  expect(own?.getAttribute("aria-label")).toBe("Checks running");
  await render(body, "overview");
  expect(causeRow(`release:${STACK_REPO}`)).toBeNull();
  expect(container.querySelector(".today-gate-mark[aria-label='Checks running']")).toBeNull();
});

it("To do holds the environment's line members, then its items on no line, each once", async () => {
  const body = mixed();
  const reading = body.readings.find(({ anchor }) => anchor.kind === "environment")?.content;
  const held = body.briefing.lines?.flatMap(({ members }) =>
    members.filter(({ home }) => home === "environment").map(({ id }) => id),
  );
  expect(held).toEqual(["approvals:Azure/osdu-spi-stack"]);
  expect(reading?.itemIds).toEqual(["stack:38181620856", "approvals:Azure/osdu-spi-stack"]);
  await render(body);
  expect(table()).toEqual([
    {
      section: "waiting",
      items: ["approvals:Azure/osdu-spi-stack", "stack:38181620856"],
      notRead: [],
    },
  ]);
  expect(all(".environment .place-item")).toEqual([]);
  const inFlight = container.querySelector(`${OWN} .yours-row[data-item-id="stack:38181620856"]`);
  expect(inFlight?.querySelector(".yours-open a")?.getAttribute("href")).toBe(
    "https://github.com/Azure/osdu-spi-stack/actions/runs/38312331838",
  );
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

const APPROVALS = "approvals:Azure/osdu-spi-stack";
const IN_FLIGHT = "stack:38181620856";
const ENV_LINE = "Waiting work not read on Environment.";
const STACK_LINE = "Pull requests not read on osdu-spi-stack.";
const NOTHING_OPEN = "Nothing open: no pull requests or issues.";

it.each([
  ["an environment item on no line only", "item", "none", [IN_FLIGHT], []],
  ["a stack row only", "none", "row", [APPROVALS], []],
  ["both", "item", "row", [APPROVALS, IN_FLIGHT], []],
  ["neither", "none", "none", null, []],
  ["the environment not read", "unread", "row", [APPROVALS], [ENV_LINE]],
  ["the stack's PRs not read", "item", "unread", [IN_FLIGHT], [STACK_LINE]],
  ["both not read", "unread", "unread", [], [ENV_LINE, STACK_LINE]],
] as const)("To do with %s", async (_, environment, stack, items, notRead) => {
  await render(sources(environment, stack));
  expect(table()).toEqual(items === null ? [] : [{ section: "waiting", items, notRead }]);
});

function ownEmpty(): ViewSnapshot {
  const body = mixed();
  body.briefing.environment.ownEmpty = true;
  body.briefing.lines = [];
  body.briefing.focus = [];
  body.briefing.rest = [];
  const causes = body.briefing.today?.causes;
  if (!causes) throw new Error("The mixed sweep has Backlog");
  causes.rows = causes.rows.filter(({ home }) => home !== "environment");
  const reading = body.readings.find(({ anchor }) => anchor.kind === "environment");
  if (!reading?.content) throw new Error("The mixed sweep reads the environment");
  reading.content = {
    ...reading.content,
    tiles: [{ label: "Stack repository", value: "0", counts: "open · 0 issues · 0 pull requests" }],
    items: [],
    itemIds: [],
    folded: null,
  };
  return body;
}

function ownItem(body: ViewSnapshot): void {
  const original = mixed();
  const line = original.briefing.lines?.find(({ members }) =>
    members.some(({ home }) => home === "environment"),
  );
  if (!line) throw new Error("The mixed sweep has a Stack action row");
  body.briefing.lines = [structuredClone(line)];
}

function unlinedItem(body: ViewSnapshot): void {
  const original = mixed();
  const reading = original.readings.find(({ anchor }) => anchor.kind === "environment")?.content;
  const item = reading?.items.find(({ id }) => id === IN_FLIGHT);
  const target = body.readings.find(({ anchor }) => anchor.kind === "environment");
  if (!item || !target?.content)
    throw new Error("The mixed sweep has an in-flight environment item");
  target.content.items = [item];
  target.content.itemIds = [...item.ids, item.id];
}

function stackBacklog(body: ViewSnapshot, unread = false, retained = false): void {
  const causes = body.briefing.today?.causes;
  if (!causes) throw new Error("The empty sweep has Backlog");
  const row = structuredClone(STACK_ROWS[0] as CanWaitCause);
  if (unread) {
    row.count = 0;
    row.forks = [
      {
        fork: "osdu-spi-stack",
        group: "program",
        count: 0,
        notRead: true,
        objects: [],
      },
    ];
  }
  if (retained) row.retainedFrom = "2026-12-08T20:36:04Z";
  causes.rows.push(row);
}

function stackIssues(body: ViewSnapshot, ...numbers: number[]): void {
  const causes = body.briefing.today?.causes;
  if (!causes) throw new Error("The empty sweep has Backlog");
  const objects = numbers.map((number) => ({
    id: `issue-${number}`,
    url: `https://github.com/${STACK_REPO}/issues/${number}`,
    label: `Issue #${number}`,
    count: 1,
    what: `Change ${number}`,
  }));
  causes.rows.push({
    id: `issue:${STACK_REPO}`,
    kind: "issue",
    headline: "Issues",
    detail: objects.map(({ what }) => what).join(" \u00b7 "),
    count: numbers.length,
    forkCount: 0,
    repository: STACK_REPO,
    home: "environment",
    forks: [{ fork: "osdu-spi-stack", group: "program", count: numbers.length, objects }],
  });
}

function issueUnread(body: ViewSnapshot): void {
  const causes = body.briefing.today?.causes;
  if (!causes) throw new Error("The empty sweep has Backlog");
  causes.rows.push({
    id: `issue:${STACK_REPO}`,
    kind: "issue",
    headline: "Human-required issues",
    count: 0,
    forkCount: 0,
    repository: STACK_REPO,
    home: "environment",
    forks: [
      {
        fork: "osdu-spi-stack",
        group: "program",
        count: 0,
        notRead: true,
        objects: [],
      },
    ],
  });
}

it.each([
  ["N1", "ownEmpty true; projected lines; no section draws", (body: ViewSnapshot) => body, "calm"],
  [
    "N2",
    "a core line homes an environment member",
    (body: ViewSnapshot) => {
      ownItem(body);
      return body;
    },
    "row",
  ],
  [
    "N3",
    "a pending request arrived after the proved sweep",
    (body: ViewSnapshot) => {
      threadStore.setState({ threads: [thread(pull(1603), 1603)] });
      return body;
    },
    "pending",
  ],
  [
    "N4",
    "an in-flight item is on no line",
    (body: ViewSnapshot) => {
      unlinedItem(body);
      return body;
    },
    "row",
  ],
  [
    "N5",
    "work membership evidence is not proved",
    (body: ViewSnapshot) => {
      delete body.briefing.environment.ownEmpty;
      return body;
    },
    "empty",
  ],
  [
    "N6",
    "an open PR exists in Backlog",
    (body: ViewSnapshot) => {
      stackBacklog(body);
      return body;
    },
    "backlog",
  ],
  [
    "N7",
    "one open issue is in Backlog",
    (body: ViewSnapshot) => {
      delete body.briefing.environment.ownEmpty;
      stackIssues(body, 552);
      return body;
    },
    "backlog",
  ],
  [
    "N8",
    "the PR list is unread",
    (body: ViewSnapshot) => {
      stackBacklog(body, true);
      return body;
    },
    "backlog",
  ],
  [
    "N9",
    "only the issue list is unread",
    (body: ViewSnapshot) => {
      issueUnread(body);
      return body;
    },
    "backlog",
  ],
  [
    "N10",
    "the environment reading is null",
    (body: ViewSnapshot) => {
      const reading = body.readings.find(({ anchor }) => anchor.kind === "environment");
      if (!reading) throw new Error("The empty sweep has an environment reading");
      reading.content = null;
      return body;
    },
    "note",
  ],
  [
    "N11",
    "lines were not projected",
    (body: ViewSnapshot) => {
      delete body.briefing.lines;
      return body;
    },
    "empty",
  ],
  [
    "N14",
    "a failed GitHub read retained an earlier list",
    (body: ViewSnapshot) => {
      stackBacklog(body, true, true);
      return body;
    },
    "backlog",
  ],
] as const)("Stack claim %s: %s", async (_, _state, arrange, drawn) => {
  await render(arrange(ownEmpty()));
  const line = container.querySelector(".today-calm");
  expect(line?.textContent?.trim() ?? null).toBe(drawn === "calm" ? NOTHING_OPEN : null);
  if (drawn === "calm") {
    expect(line?.closest(".place-reading > .today-table--own:first-child")).not.toBeNull();
    expect(line?.querySelector(".today-tile")).toBeNull();
  }
  if (drawn === "row") expect(container.querySelector(`${OWN} .yours-row`)).not.toBeNull();
  if (drawn === "pending") {
    expect(container.querySelector(`${OWN} [data-section="pending"]`)).not.toBeNull();
  }
  if (drawn === "backlog") {
    expect(container.querySelector(`${OWN} [data-section="can-wait"]`)).not.toBeNull();
  }
  if (drawn === "note") {
    expect(container.querySelector(`${OWN} .today-not-read`)?.textContent).toContain(ENV_LINE);
  }
});

it("one open issue is its title, Open and its link; two share a row whose card links each", async () => {
  const one = ownEmpty();
  stackIssues(one, 552);
  await render(one);
  const row = () => container.querySelector(`${OWN} .yours-row[data-cause="issue"]`);
  expect(row()?.querySelector(".yours-what")?.textContent).toBe("Change 552");
  expect(row()?.querySelector(".yours-status")?.textContent).toBe("Open");
  expect(row()?.querySelector(".yours-open a")?.getAttribute("href")).toBe(
    `https://github.com/${STACK_REPO}/issues/552`,
  );

  const two = ownEmpty();
  stackIssues(two, 552, 570);
  await render(two);
  expect(row()?.querySelector(".yours-status")?.textContent).toBe("2open");
  expect(row()?.querySelector(".yours-open .row-card-trigger")?.textContent).toBe("2 issues");
  expect(
    [...(row()?.querySelectorAll(".row-card-line a.kit-link") ?? [])].map((a) =>
      a.getAttribute("href"),
    ),
  ).toEqual([552, 570].map((n) => `https://github.com/${STACK_REPO}/issues/${n}`));
});

it("the Stack own-table claim does not change Overview's calm line", async () => {
  await render(ownEmpty(), "overview");
  expect(container.textContent).not.toContain(NOTHING_OPEN);
});

/** A sweep core projected with a failed Refresh holding the environment in maintenance. */
const held = () =>
  ViewSnapshotSchema.parse(
    JSON.parse(readFixture("fixtures/watch/generated/reset/unread.json")),
  ) as ViewSnapshot;
const HELD = "stack:46298877100";

it("an environment item on a blocked line sits under Blocked, as the tab chip counts it", async () => {
  const body = held();
  expect(body.briefing.lines?.find(({ id }) => id === `blocked:${HELD}`)?.section).toBe("blocked");
  await render(body);
  expect(table()).toEqual([{ section: "blocked", items: [HELD], notRead: [] }]);
  const chip = container.querySelector('[role="tab"][aria-selected="true"]');
  expect(chip?.textContent).toMatch(/1\+? blocked$/);
  expect(chip?.textContent).not.toContain("to do");
});

it("a held environment's row leads with the move and names the failed job, not the state", async () => {
  await render(held());
  const row = container.querySelector<HTMLElement>(`${OWN} .yours-row[data-item-id="${HELD}"]`);
  expect(row?.querySelector(".yours-what .row-card-trigger")?.textContent).toBe(
    "Refresh v0.35.3 failed and holds the environment in maintenance",
  );
  expect(row?.querySelector(".yours-what small")?.textContent).toBe(
    "Fix the cause in Wait for Flux Kustomizations to be Ready, then re-dispatch Refresh.",
  );
  expect(row?.querySelector(".yours-open a")?.getAttribute("href")).toBe(
    "https://github.com/Azure/osdu-spi-stack/actions/runs/46298877100",
  );
  expect(row?.querySelector(".yours-what")?.textContent).not.toMatch(/In maintenance|12 min/);
  await click(row?.querySelector(".yours-what .row-card-trigger"));
  const opened = row?.querySelector(".row-card[data-pinned] .row-card-body");
  expect(opened?.textContent).toContain(
    "First and last attempt env-refresh v0.35.3 failed in Wait for Flux Kustomizations to be Ready. Declared v0.35.3, running v0.35.3.",
  );
  expect(container.querySelector('.environment [role="dialog"]')).toBeNull();
  const ask = opened?.querySelector<HTMLButtonElement>(".ask-about");
  expect(ask?.textContent).toBe("Ask");
  await click(ask);
  expect(threadStore.getState().draft).toMatchObject({
    scope: "environment",
    subject: { id: HELD },
  });
  expect(window.location.hash).toBe("#thread/new");
});

it("a second click on an open timeline bar closes its popover; the table leaves it alone", async () => {
  await render(held());
  const bar = container.querySelector<HTMLElement>(".environment [data-opens]");
  expect(bar).not.toBeNull();
  await click(bar);
  expect(container.querySelector('.environment [role="dialog"]')).not.toBeNull();
  await act(async () => bar?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
  await click(bar);
  expect(container.querySelector('.environment [role="dialog"]')).toBeNull();
});

it("an opened failed-Reset row shows the attempt and the versions under its step", async () => {
  const body = ViewSnapshotSchema.parse(
    JSON.parse(readFixture("fixtures/watch/generated/reset/stuck.json")),
  ) as ViewSnapshot;
  await render(body);
  const row = container.querySelector<HTMLElement>(
    `${OWN} [data-section=blocked] .yours-row[data-item-id="stack:maintenance"]`,
  );
  expect(row?.querySelector(".yours-what .row-card-trigger")?.textContent).toBe(
    "Reset failed and holds the environment in maintenance",
  );
  const opened = row?.querySelector(".row-card-body")?.textContent ?? "";
  expect(opened).toContain("Set by env-reset (dispatched) failed in teardown, step spi down.");
  expect(opened).toContain("Declared v0.35.3, running v0.35.3.");
  expect(opened).toContain("Fix the cause in teardown, step spi down, then re-dispatch Reset.");
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

it.each([
  ["today", 12 * MINUTE, /^\d\d:\d\d$/],
  ["yesterday", DAY, /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d\d:\d\d$/],
  ["8 days ago", 8 * DAY, /^\d{1,2} (Oct|Nov)$/],
])("the state chip's reason reads a cause from %s on the one clock", async (_, before, shape) => {
  const body = held();
  const status = body.briefing.environment.status;
  if (!status) throw new Error("A held environment has a status");
  const now = Date.parse(body.briefing.environment.to);
  const at = new Date(now - before).toISOString();
  const clock = when(at, { now });
  expect(clock).toMatch(shape);
  status.reason = `Refresh v2.2.1 failed ${at}, at Refresh fork-sourced canonicals`;
  delete status.reasonParts;
  await render(body);
  const chip = container.querySelector(".env-state[data-state='maintenance']");
  expect(chip?.textContent).toBe(
    `In maintenance12\u00a0min · Refresh v2.2.1 failed ${clock}, at Refresh fork-sourced canonicals`,
  );
  expect(chip?.querySelector(".env-state-why time")?.getAttribute("datetime")).toBe(at);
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
  const pending = () => container.querySelector(`${OWN} [data-section="pending"]`);
  expect(marks(pending())).toEqual({ pending: 1, owned: 0 });
  const release = `release:${STACK_REPO}`;
  expect(marks(container)).toEqual({ pending: 1, owned: 0 });
  await swap(swept);
  expect(pending()).toBeNull();
  expect(marks(container)).toEqual({ pending: 0, owned: 1 });
  expect(marks(causeRow(release))).toEqual({ pending: 0, owned: 1 });
});

it.each([
  [
    "#529",
    "osdu-spi-stack|pr:Azure/osdu-spi-stack:529",
    `release:${STACK_REPO}`,
    ".yours-open > a",
  ],
  [
    "#521",
    "osdu-spi-stack|pr:Azure/osdu-spi-stack:521",
    `dependabot:${STACK_REPO}`,
    ".yours-open .row-card-trigger",
  ],
])(
  "opens an old Repositories selection for %s at its row, with focus",
  async (_, rline, row, control) => {
    setOpenSelection({ kind: "rline", id: rline });
    await render(recorded());
    expect(openSelection()).toEqual({ kind: "cause", id: row });
    expect(causeRow(row)?.hasAttribute("data-open")).toBe(true);
    expect(document.activeElement).toBe(causeRow(row)?.querySelector(control));
  },
);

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
    container.querySelectorAll(`${OWN} [data-state="pending"][data-request="${url}"]`),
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

it("a pending request swept into To do carries its thread's marker on the row", async () => {
  const url = pull(1531);
  threadStore.setState({ threads: [thread(url, 1531)] });
  const marks = (scope: ParentNode | null | undefined) => ({
    pending: scope?.querySelectorAll(`[data-state="pending"][data-request="${url}"]`).length ?? 0,
    owned: scope?.querySelectorAll(`[data-state="owned"][data-request="${url}"]`).length ?? 0,
  });
  const row = () => container.querySelector(`${OWN} .yours-row[data-item-id="${APPROVALS}"]`);
  const swap = await render(stackPrRow(1531, false));
  expect(marks(container)).toEqual({ pending: 1, owned: 0 });
  await swap(stackPrRow(1531));
  expect(marks(container)).toEqual({ pending: 0, owned: 1 });
  expect(marks(row())).toEqual({ pending: 0, owned: 1 });
});

it("opens an old Repositories selection for a stack action row at that row, with focus", async () => {
  setOpenSelection({ kind: "rline", id: "osdu-spi-stack|pr:Azure/osdu-spi-stack:1532" });
  await render(stackPrRow(1532));
  expect(openSelection()).toEqual({ kind: "item", id: APPROVALS });
  const row = container.querySelector(`${OWN} .yours-row[data-item-id="${APPROVALS}"]`);
  expect(row?.hasAttribute("data-open")).toBe(true);
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(row?.querySelector(".yours-what .row-card-trigger"));
});
