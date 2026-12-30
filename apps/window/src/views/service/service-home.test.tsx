// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readGenerated } from "../../../../../scripts/watch-generated.mjs";
import {
  navigate,
  parseRoute,
  type Registry,
  relaunch,
  type ServiceRoute,
  setOpenSelection,
  useNavigation,
} from "../../app/navigation.js";
import {
  createTitleStore,
  TitleEnd,
  TitleProvider,
  TitleRow,
  type TitleStore,
} from "../../app/title-row.js";
import { PINS_STORAGE_KEY, readPins, SEED_PINS } from "../../store/pins.js";
import { createWatchStore } from "../../store/watch.js";
import { type ThreadSummary, threadStore } from "../../threads/store.js";
import nov16 from "../today/snapshot-1116.json?raw";
import ServicePage from "./index.js";

const sixteenth = () => ViewSnapshotSchema.parse(JSON.parse(nov16));
const current = () =>
  ViewSnapshotSchema.parse(JSON.parse(readGenerated("service/snapshot-1116.json")));

let container: HTMLElement;
let unmount = async () => {};

function Routed({ registry }: { registry: Registry }) {
  const { route } = useNavigation(registry);
  return <div data-route={route.kind}>{registry.views[route.kind]?.(route as never)}</div>;
}

async function mount(body: ViewSnapshot, hash: string, titles?: TitleStore) {
  window.location.hash = hash;
  const watch = createWatchStore(vi.fn());
  watch.setState({ snapshot: { cursor: body.cursor, body } });
  const registry: Registry = {
    views: {
      today: () => <p data-today="">Today</p>,
      evidence: () => <p data-evidence="">Evidence</p>,
      service: (route) => (
        <ServicePage id={route.id} tab={route.tab} row={route.row} store={watch} />
      ),
    },
    fallback: { kind: "today" },
  };
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <TitleProvider value={titles ?? null}>
        {titles && (
          <>
            <div className="centre-title">
              <TitleRow store={titles} fallback="" />
            </div>
            <div className="centre-end">
              <TitleEnd store={titles} />
            </div>
          </>
        )}
        <Routed registry={registry} />
      </TitleProvider>,
    ),
  );
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return (next: ViewSnapshot) =>
    act(async () => watch.setState({ snapshot: { cursor: next.cursor, body: next } }));
}

const $ = <T extends Element = HTMLElement>(selector: string) =>
  container.querySelector<T>(selector);
const click = (selector: string) => act(async () => $(selector)?.click());
const openRow = () => $("[data-row][data-open]")?.getAttribute("data-row");
const openRows = () =>
  [...container.querySelectorAll<HTMLElement>("[data-row][data-open]")].map(
    ({ dataset }) => dataset.row,
  );
const head = (row: string) => $(`[data-row="${row}"] .yours-head-button`);

beforeEach(() => {
  window.location.hash = "";
});

const initialThreadState = threadStore.getState();
afterEach(async () => {
  await unmount();
  threadStore.setState(initialThreadState, true);
  await act(async () => setOpenSelection(null));
  window.location.hash = "";
  localStorage.removeItem(PINS_STORAGE_KEY);
  relaunch();
});

it("opens a station's row and a door's row on Overview with focus on it", async () => {
  await mount(current(), "#service/search");
  expect(openRow()).toBeUndefined();

  await click('[data-station="upstream"] .fleet-hit');
  expect(parseRoute(window.location.hash)).toEqual({
    kind: "service",
    id: "search",
    tab: "overview",
    row: "sync-run:search",
  });
  expect(openRow()).toBe("sync-run:search");
  expect($('[data-row="sync-run:search"]')?.contains(document.activeElement)).toBe(true);
  expect($(".upstream-opened")).toBeNull();

  await click('[data-door="release"] .fleet-hit');
  expect(openRow()).toBe("pulls:29");
  expect($('[data-row="pulls:29"]')?.contains(document.activeElement)).toBe(true);

  const card = () => $('[data-row="backlog:dependabot"] .row-card-trigger');
  await click('[data-door="dependabot"] .fleet-hit');
  expect(openRows()).toEqual(["backlog:dependabot"]);
  expect(document.activeElement).toBe(card());
  expect($('[data-row="backlog:dependabot"] .row-card-body a[href$="/pull/68"]')).not.toBeNull();

  const again = $<HTMLAnchorElement>('[data-door="dependabot"] .fleet-hit');
  again?.focus();
  const scrolled = vi.fn();
  const row = $('[data-row="backlog:dependabot"]');
  if (row) row.scrollIntoView = scrolled;
  await act(async () => again?.click());
  expect(openRows()).toEqual(["backlog:dependabot"]);
  expect(document.activeElement).toBe(card());
  expect(scrolled).toHaveBeenCalled();
});

it("draws a Backlog fold as an n PRs card that opens nothing, one PR pill and age per line", async () => {
  await mount(current(), "#service/search");
  const row = $('[data-row="backlog:dependabot"]');
  expect(row?.querySelector(".yours-head-button")).toBeNull();
  const lines = [...(row?.querySelectorAll(".row-card-line") ?? [])];
  expect(lines.length).toBeGreaterThan(1);
  expect(row?.querySelector(".yours-open .row-card-trigger")?.textContent).toBe(
    `${lines.length} PRs`,
  );
  for (const line of lines) {
    expect(line.querySelector(".row-card-name a.kit-link")?.getAttribute("href")).toMatch(
      /\/pull\/\d+$/,
    );
    expect(line.querySelector(".row-card-note")?.textContent).toMatch(/^\d+[mhdw]$/);
  }
  expect(row?.nextElementSibling?.matches(".yours-body, .opened-body")).not.toBe(true);
});

it("says each folded PR's Status once, and a saved sweep's that one fails", async () => {
  const body = current();
  const fold = body.services
    ?.find(({ service }) => service === "search")
    ?.view?.overview.after?.flatMap(({ rows }) => rows)
    .find(({ id }) => id === "backlog:dependabot")
    ?.fold?.flatMap(({ rows }) => rows);
  const [first, second] = fold ?? [];
  if (!first || !second) throw new Error("16 Nov has two bumps on search");
  const one = { n: 1, atLeast: false };
  const failing = [
    { count: one, word: "open" },
    { count: one, word: "failing" },
  ];
  Object.assign(first, {
    ...{ what: "first", notes: [{ text: "Build" }], status: failing },
    states: [{ text: "Failing", tone: "quiet", mark: "cross" }],
  });
  Object.assign(second, { what: "second", notes: [{ text: "Build" }], status: failing });
  delete second.states;
  await mount(body, "#service/search");
  const said = [...document.querySelectorAll('[data-row="backlog:dependabot"] .row-card-what')];
  expect(said.slice(0, 2).map(({ textContent }) => textContent)).toEqual([
    "first · Failing · Build",
    "second · Build · failing",
  ]);
});

const selected = () => $('[role="tab"][aria-selected="true"]')?.dataset.tab;

it.each([
  ["a request's number", "pulls/71", ["pulls:71"]],
  ["an action's request", "pulls/76", ["gate2:search"]],
  ["a tracker's own number", "issues/78", ["gate1:search"]],
  ["an issue's number", "issues/73", ["issues:73"]],
  ["one a fold holds", "pulls/81", ["activity:dependabot", "pulls:81"]],
  ["a number the sweep does not hold", "pulls/9999", []],
  ["a kind it does not hold it as", "issues/71", []],
  ["no number", "issues", []],
])("opens %s on PRs and issues, with focus on it", async (_, path, open) => {
  await mount(current(), `#service/search/${path}`);
  expect(selected()).toBe("pulls");
  expect(openRows()).toEqual(open);
  const last = open.at(-1);
  if (last) expect(document.activeElement).toBe(head(last));
});

it("starts a fork's rows folded, opens the row its address names, and keeps both through a sweep", async () => {
  const body = current();
  const legal = body.services?.find(({ service }) => service === "legal");
  const search = body.services?.find(({ service }) => service === "search");
  if (!legal || !search?.view) throw new Error("16 Nov has legal and search");
  legal.view = structuredClone(search.view);
  const settled = (scope: string) =>
    ({
      id: `settled-${scope}`,
      thread: { scope, title: scope },
      status: "Settled",
      sequence: 1,
      updatedAt: 1,
      activeAt: 1,
      settledAt: 1,
      unread: false,
    }) satisfies ThreadSummary;
  threadStore.setState({ threads: [settled("search"), settled("legal")] });
  const go = (route: Omit<ServiceRoute, "kind">) =>
    act(async () => navigate({ kind: "service", ...route }));
  const sweep = await mount(body, "#service/search/pulls");
  await click('[data-row="activity:dependabot"] .yours-head-button');
  expect(openRows()).toEqual(["activity:dependabot"]);
  await sweep({ ...structuredClone(body), cursor: body.cursor + 1 });
  expect(openRows()).toEqual(["activity:dependabot"]);
  await go({ id: "legal", tab: "pulls" });
  expect($('[data-row="activity:dependabot"]')).not.toBeNull();
  expect(openRows()).toEqual([]);
  await go({ id: "search", tab: "pulls", row: "81" });
  expect(openRows()).toEqual(["activity:dependabot", "pulls:81"]);

  await go({ id: "search", tab: "threads" });
  await click("[data-thread-fold] .yours-head-button");
  expect($("[data-thread-fold][data-open]")).not.toBeNull();
  await go({ id: "legal", tab: "threads" });
  expect($("[data-thread-fold]")).not.toBeNull();
  expect($("[data-thread-fold][data-open]")).toBeNull();
});

it("keeps the address it was opened at, and Back returns to it", async () => {
  await mount(current(), "#service/search/issues/78");
  expect(window.location.hash).toBe("#service/search/issues/78");
  await click('[data-row="activity:dependabot"] .yours-head-button');
  await act(async () => head("pulls:81")?.click());
  expect(window.location.hash).toBe("#service/search/pulls/81");
  expect(openRows()).toEqual(["activity:dependabot", "pulls:81"]);
  await act(async () => {
    const back = new Promise((done) => window.addEventListener("hashchange", done, { once: true }));
    window.history.back();
    await back;
  });
  expect(window.location.hash).toBe("#service/search/issues/78");
  expect(openRows()).toContain("gate1:search");
  expect(document.activeElement).toBe(head("gate1:search"));
});

it("opens a saved sweep's own rows without saying what it covered", async () => {
  await mount(sixteenth(), "#service/search/pulls/29");
  expect(openRow()).toBe("pulls:29");
  expect($('[data-tab="pulls"] .service-tab-count')).toBeNull();
  expect($('[data-tab="pulls"] .service-tab-gap')).not.toBeNull();
  expect($('[data-section="can-wait"] .today-gap')).not.toBeNull();
});

it("opens a saved tracker's number on the PR the saved sweep pairs it with", async () => {
  const body = sixteenth();
  await mount(body, "#service/search/issues/78");
  expect(openRows()).toEqual(["pulls:77"]);
  expect($('[data-row="issues:78"]')).toBeNull();
  await unmount();

  const work = body.services?.find(({ service }) => service === "search")?.work;
  if (work) work.pulls.rows = work.pulls.rows.filter(({ number }) => number !== 77);
  await mount(body, "#service/search/issues/78");
  expect(openRows()).toEqual(["issues:78"]);
});

it.each([
  "#service/search",
  `#service/search/overview/${encodeURIComponent("can:releases:https://github.com/Azure/osdu-spi-search/pull/29")}`,
])("says Backlog was not read on a view saved without it: %s", async (hash) => {
  const body = current();
  const view = body.services?.find(({ service }) => service === "search")?.view;
  delete view?.overview.after;
  await mount(body, hash);
  expect(selected()).toBe("overview");
  expect(openRows()).toEqual([]);
  expect($('[data-section="can-wait"]')?.textContent).toBe("Backlog not read");
  expect($('[data-section="can-wait"] .today-gap')).not.toBeNull();
});

it("keeps a saved open copy's people and checks out of a request that finished", async () => {
  const body = current();
  const work = body.services?.find(({ service }) => service === "search")?.work;
  const old = work?.pulls.rows.find(({ number }) => number === 81);
  if (!work || !old) throw new Error("No #81");
  const { number, url, title, head: branch, base } = old;
  work.pulls.rows = [
    {
      ...{ number, url, title, head: branch, base, state: "open", author: "kept-author" },
      ...{ draft: false, labels: [], reviewers: ["kept-reviewer"] },
      checks: { state: "failing", passed: 0, skipped: 0, failed: ["kept-check"] },
    } as (typeof work.pulls.rows)[number],
  ];
  await mount(body, "#service/search/pulls/81");
  expect(openRows()).toEqual(["activity:dependabot", "pulls:81"]);
  const opened = $('[role="tabpanel"]')?.textContent;
  expect(opened).toContain("Branch");
  expect(opened).not.toContain("kept-");
});

it.each(["pulls", "overview"])("gives a held row's icon no tone on %s", async (tab) => {
  const body = current();
  const { fork, service } = JSON.parse(readGenerated("service/states.json")).held;
  body.services = body.services?.map((entry) => (entry.service === fork ? service : entry));
  await mount(body, `#service/search/${tab}`);
  const tones = [...container.querySelectorAll<HTMLElement>("[data-row][data-held]")].map((row) => [
    row.dataset.row,
    row.querySelector<HTMLElement>(".today-tile")?.dataset.tone,
  ]);
  expect(tones.length).toBeGreaterThan(1);
  expect(tones.filter(([, tone]) => tone !== undefined)).toEqual([]);
  if (tab === "overview")
    expect($('[data-row="rollout:search"] [data-tone="warn"]')).not.toBeNull();
});

it("says PRs and issues were not read on a sweep saved without them", async () => {
  const body = sixteenth();
  for (const service of body.services ?? []) delete service.work;
  await mount(body, "#service/search/pulls/29");
  expect(selected()).toBe("pulls");
  expect($('[data-section="can-wait"]')?.textContent).toContain("PRs and issues not read");
  expect(openRow()).toBeUndefined();
});

it("opens the tab and the row a route names, and closes the row back to the tab", async () => {
  await mount(current(), "#service/search/pulls/76");
  expect($('[role="tab"][aria-selected="true"]')?.dataset.tab).toBe("pulls");
  expect(openRow()).toBe("gate2:search");

  await click('[data-row="gate2:search"] .yours-head-button');
  expect(openRow()).toBeUndefined();
  expect(parseRoute(window.location.hash)).toEqual({
    kind: "service",
    id: "search",
    tab: "pulls",
  });

  await act(async () => navigate({ kind: "service", id: "search", tab: "unknown", row: "x" }));
  expect($('[role="tab"][aria-selected="true"]')?.dataset.tab).toBe("overview");
  expect(openRow()).toBeUndefined();
});

it("puts the pin control at the top row's end", async () => {
  const titles = createTitleStore();
  await mount(sixteenth(), "#service/search", titles);
  const control = () => $<HTMLButtonElement>(".centre-end > .pin-control");
  expect($(".centre-title h1")?.textContent).toBe("search");
  await act(async () => control()?.click());
  expect(readPins()).toEqual([...SEED_PINS, "search"]);
  await act(async () => control()?.click());
  expect(readPins()).toEqual(SEED_PINS);
});

it("draws a thread's PR dashed on the place before a sweep holds it, then solid and owned once", async () => {
  const swept = sixteenth();
  const pr = swept.services
    ?.find(({ service }) => service === "search")
    ?.work?.pulls.rows.find(({ state }) => state === "open");
  if (!pr) throw new Error("Fixture needs an open PR on search");
  const unswept: ViewSnapshot = JSON.parse(JSON.stringify(swept), (_key, value) =>
    value === pr.url ? pr.url.replace(/\d+\/?$/, "1$&") : value,
  );
  const request = (url: string, forge: "github" | "gitlab") => ({
    id: `thread-${forge}`,
    thread: {
      scope: "search",
      title: "Fix the request",
      request: { forge, repository: "fixture/repository", requestNumber: pr.number, url },
    },
    status: "Open" as const,
    sequence: 1,
    updatedAt: 1,
    activeAt: 1,
    settledAt: null,
    unread: false,
  });
  const mr = "https://gitlab.example.test/fixture/upstream/-/merge_requests/9";
  threadStore.setState({ threads: [request(pr.url, "github"), request(mr, "gitlab")] });
  const marks = (url: string) => ({
    pending: container.querySelectorAll(`[data-state="pending"][data-request="${url}"]`).length,
    owned: container.querySelectorAll(`[data-state="owned"][data-request="${url}"]`).length,
  });

  const swap = await mount(unswept, "#service/search/pulls");
  expect(marks(pr.url)).toEqual({ pending: 1, owned: 0 });
  expect(marks(mr)).toEqual({ pending: 0, owned: 0 });
  expect($(`[data-request="${pr.url}"]`)?.textContent).toContain("from a thread1pendingThread ›");
  await swap(swept);
  expect(marks(pr.url)).toEqual({ pending: 0, owned: 1 });
  expect($(`[data-row="pulls:${pr.number}"] [data-state="owned"]`)).not.toBeNull();

  await act(async () => navigate({ kind: "service", id: "search", tab: "upstream" }));
  expect(marks(mr)).toEqual({ pending: 1, owned: 0 });
});

const requestThread = (
  url: string,
  forge: "github" | "gitlab",
  requestNumber: number,
  more: { id?: string; scope?: string; updatedAt?: number; draft?: boolean } = {},
) => ({
  id: more.id ?? `thread-${forge}`,
  thread: {
    scope: more.scope ?? "search",
    title: "Fix the request",
    request: { forge, repository: "fixture/repository", requestNumber, url, draft: more.draft },
  },
  status: "Open" as const,
  sequence: 1,
  updatedAt: more.updatedAt ?? 1,
  activeAt: more.updatedAt ?? 1,
  settledAt: null,
  unread: false,
});
const requestMarks = (url: string) => ({
  pending: container.querySelectorAll(`[data-state="pending"][data-request="${url}"]`).length,
  owned: container.querySelectorAll(`[data-state="owned"][data-request="${url}"]`).length,
});

it("keeps a thread's PR pending when only another PR's title spells its URL", async () => {
  const snapshot = sixteenth();
  const rows = snapshot.services?.find(({ service }) => service === "search")?.work?.pulls.rows;
  const other = rows?.find(({ state }) => state === "open");
  if (!other) throw new Error("Fixture needs an open PR on search");
  const url = "https://github.com/Azure/osdu-spi-search/pull/171";
  other.title = url;
  threadStore.setState({ threads: [requestThread(url, "github", 171)] });
  await mount(snapshot, "#service/search/pulls");
  expect(requestMarks(url)).toEqual({ pending: 1, owned: 0 });
});

it.each([
  ["a trailing slash", "pulls", "https://github.com/Azure/osdu-spi-search/pull/71/"],
  ["an uppercase host", "pulls", "https://GITHUB.COM/Azure/osdu-spi-search/pull/71"],
  [
    "GitLab's route without /-/",
    "upstream",
    "https://community.opengroup.org/osdu/platform/system/search-service/merge_requests/910",
  ],
] as const)(
  "marks a thread's request owned when the sweep spells its URL with %s",
  async (_, tab, spelled) => {
    const snapshot = tab === "upstream" ? current() : sixteenth();
    const canonical = {
      pulls: "https://github.com/Azure/osdu-spi-search/pull/71",
      upstream:
        "https://community.opengroup.org/osdu/platform/system/search-service/-/merge_requests/910",
    }[tab];
    const respelled: ViewSnapshot = JSON.parse(JSON.stringify(snapshot), (_key, value) =>
      value === canonical ? spelled : value,
    );
    const forge = tab === "pulls" ? "github" : "gitlab";
    threadStore.setState({
      threads: [requestThread(canonical, forge, tab === "pulls" ? 71 : 910)],
    });
    await mount(respelled, `#service/search/${tab}`);
    expect(requestMarks(canonical)).toEqual({ pending: 0, owned: 0 });
    expect(requestMarks(spelled)).toEqual({ pending: 0, owned: 1 });
  },
);

const REPO = "https://github.com/Azure/osdu-spi-search";
const PROJECT = "https://community.opengroup.org/osdu/platform/system/search-service";
const pendingOn = () =>
  [...container.querySelectorAll<HTMLElement>('[data-state="pending"]')].map(
    ({ dataset }) => dataset.request,
  );

it("draws a fork's pending requests after To do on its own tabs, in no count", async () => {
  const pr = `${REPO}/pull/901`;
  const mr = `${PROJECT}/-/merge_requests/9001`;
  const tabs = () =>
    [...container.querySelectorAll('[role="tab"]')].map(({ textContent }) => textContent);
  await mount(current(), "#service/search");
  await act(async () => threadStore.setState({ threads: [] }));
  const bare = tabs();
  await act(async () =>
    threadStore.setState({
      threads: [
        requestThread(pr, "github", 901, { id: "a", draft: false }),
        requestThread(mr, "gitlab", 9001, { id: "b", draft: true }),
        requestThread(`${REPO}/pull/902`, "github", 902, { id: "c", scope: "template" }),
        requestThread(`${REPO}/pull/903`, "github", 903, { id: "d", scope: "environment" }),
        requestThread(`${REPO}/pull/904`, "github", 904, { id: "e", scope: "storage" }),
        requestThread(`${REPO}-other/pull/905`, "github", 905, { id: "f" }),
        requestThread(`${PROJECT}-other/-/merge_requests/906`, "gitlab", 906, { id: "g" }),
      ],
    }),
  );
  expect(pendingOn()).toEqual([pr, mr]);
  const section = $('[data-section="pending"]');
  expect(section?.previousElementSibling?.getAttribute("data-section")).toBe("waiting");
  expect(section?.nextElementSibling?.getAttribute("data-section")).toBe("can-wait");
  expect($(`[data-request="${pr}"]`)?.textContent).toContain("Pull request");
  expect($(`[data-request="${mr}"]`)?.textContent).toContain("Draft MR");
  expect(tabs()).toEqual(bare);

  await act(async () => navigate({ kind: "service", id: "search", tab: "pulls" }));
  expect(pendingOn()).toEqual([pr]);
  const work = $('[data-section="pending"]');
  expect(work?.previousElementSibling?.getAttribute("data-section")).toBe("waiting");
  expect(work?.nextElementSibling?.getAttribute("data-section")).toBe("can-wait");
  await act(async () => navigate({ kind: "service", id: "search", tab: "upstream" }));
  expect(pendingOn()).toEqual([mr]);
  for (const tab of ["runs", "security"]) {
    await act(async () => navigate({ kind: "service", id: "search", tab }));
    expect(pendingOn()).toEqual([]);
  }
  await act(async () => threadStore.setState({ threads: null }));
  await act(async () => navigate({ kind: "service", id: "search" }));
  expect(pendingOn()).toEqual([]);
});

it("keeps a pending request where the tab that would hold it was not read", async () => {
  const body = current();
  const search = body.services?.find(({ service }) => service === "search");
  if (!search) throw new Error("Fixture needs search");
  search.view = undefined;
  search.work = undefined;
  const pr = `${REPO}/pull/901`;
  const mr = `${PROJECT}/-/merge_requests/9001`;
  threadStore.setState({
    threads: [requestThread(pr, "github", 901), requestThread(mr, "gitlab", 9001)],
  });
  await mount(body, "#service/search");
  expect(pendingOn()).toEqual([pr, mr]);
  await act(async () => navigate({ kind: "service", id: "search", tab: "pulls" }));
  expect(pendingOn()).toEqual([pr]);
  await act(async () => navigate({ kind: "service", id: "search", tab: "upstream" }));
  expect(pendingOn()).toEqual([mr]);
});

it.each(["overview", "pulls"])(
  "marks a row kept from an older read on %s, and draws no dashed one",
  async (tab) => {
    const { service } = JSON.parse(readGenerated("service/states.json")).held;
    const body = current();
    body.services = body.services?.map((own) => (own.service === "search" ? service : own));
    const pr = `${REPO}/pull/77`;
    threadStore.setState({ threads: [requestThread(`${pr}/?w=1`, "github", 77)] });
    await mount(body, `#service/search/${tab}`);
    expect(pendingOn()).toEqual([]);
    expect($('[data-row="gate1:search"][data-held] [data-state="owned"]')).not.toBeNull();
  },
);

it.each(["overview", "pulls"])(
  "draws no dashed row and no marker on %s for a finished record no row draws",
  async (tab) => {
    const body = current();
    const work = body.services?.find(({ service }) => service === "search")?.work;
    const url = `${REPO}/pull/901`;
    work?.pulls.rows.push({
      ...{ number: 901, url, title: "It", head: "a", base: "main" },
      ...{ state: "merged", finishedAt: "2026-01-02T00:00:00Z" },
    });
    threadStore.setState({ threads: [requestThread(url, "github", 901)] });
    await mount(body, `#service/search/${tab}`);
    expect(pendingOn()).toEqual([]);
    expect(container.querySelector('[data-state="owned"]')).toBeNull();
  },
);

const running = (url: string) => ({
  ...{ id: "job", label: "Sync PR", noun: "Sync PR", place: "line" as const, time: "now" },
  ...{ count: 1, names: [], fork: "search", link: { kind: "pr" as const, label: "PR #901", url } },
});

it.each(["overview", "pulls"])(
  "draws no dashed row on %s while an Automation job on Today holds the request",
  async (tab) => {
    const pr = `${REPO}/pull/901`;
    const held = current();
    held.briefing.today?.moving.unshift(running(pr));
    threadStore.setState({ threads: [requestThread(pr, "github", 901)] });
    const swap = await mount(held, `#service/search/${tab}`);
    expect(pendingOn()).toEqual([]);
    expect(container.querySelector('[data-state="owned"]')).toBeNull();
    await swap(current());
    expect(pendingOn()).toEqual([pr]);
  },
);

it.each(["overview", "pulls"])(
  "draws no dashed row on %s for a request a newer Template thread owns",
  async (tab) => {
    const pr = `${REPO}/pull/901`;
    const older = requestThread(pr, "github", 901, { id: "older", updatedAt: 1 });
    const newer = { id: "newer", scope: "template", updatedAt: 2 };
    threadStore.setState({ threads: [older, requestThread(pr, "github", 901, newer)] });
    await mount(current(), `#service/search/${tab}`);
    expect(pendingOn()).toEqual([]);
    await act(async () => threadStore.setState({ threads: [older] }));
    expect(pendingOn()).toEqual([pr]);
  },
);

it("marks the row inside a fold that holds a thread's request", async () => {
  threadStore.setState({ threads: [requestThread(`${REPO}/pull/72`, "github", 72)] });
  await mount(current(), "#service/search/pulls/72");
  expect(pendingOn()).toEqual([]);
  expect($('[data-row="pulls:72"] [data-state="owned"]')).not.toBeNull();
  expect(container.querySelectorAll('[data-state="owned"]')).toHaveLength(1);
});

it("gives a request two threads share one row, and the dashed and the solid one owner", async () => {
  const swept = current();
  const pr = `${REPO}/pull/77`;
  const unswept: ViewSnapshot = JSON.parse(
    JSON.stringify(swept).replaceAll(`${pr}"`, `${REPO}/pull/1077"`),
  );
  threadStore.setState({
    threads: [
      requestThread(pr, "github", 77, { id: "older", updatedAt: 1 }),
      requestThread(`${pr}/`, "github", 77, { id: "newer", updatedAt: 2 }),
    ],
  });
  const swap = await mount(unswept, "#service/search/pulls");
  expect(pendingOn()).toEqual([`${pr}/`]);
  await click('[data-section="pending"] button');
  expect(window.location.hash).toBe("#thread/newer");
  await act(async () => navigate({ kind: "service", id: "search", tab: "pulls" }));
  await swap(swept);
  expect(pendingOn()).toEqual([]);
  expect(container.querySelectorAll('[data-state="owned"]')).toHaveLength(1);
  await click('[data-state="owned"]');
  expect(window.location.hash).toBe("#thread/newer");
  await act(async () => navigate({ kind: "service", id: "search", tab: "pulls" }));
  await swap(unswept);
  expect(pendingOn()).toEqual([`${pr}/`]);
});
