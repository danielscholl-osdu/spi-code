// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type Link,
  PROTOCOL_VERSION,
  type ServiceRow,
  type ViewSnapshot,
} from "@spi-code/contracts";
import { expect, it } from "vitest";
import {
  onFork,
  onRepository,
  pendingRequests,
  repositoryPending,
  requestInSweep,
  requestKey,
  threadOwningRequest,
} from "./request-ownership.js";
import { createThreadStore, type ThreadSummary } from "./store.js";

const PR = "https://github.com/Azure/osdu-spi-search/pull/77";
const UPSTREAM = "https://community.opengroup.org/osdu/platform/system/search-service";
const MR = `${UPSTREAM}/-/merge_requests/910`;

const link = (url: string, kind: Link["kind"] = "pr") => ({ kind, label: "it", url });
const bare = { part: "Main", icon: "branch", what: "It", status: [] };
const row = (url: string, more: object = {}) =>
  ({ ...bare, id: url, link: link(url), ...more }) as unknown as ServiceRow;
const fold = (url: string) =>
  row(url, { link: undefined, fold: [{ id: "merged", rows: [row(url)] }] });
const section = (rows: ServiceRow[], held: ServiceRow[] = []) => ({
  id: "history",
  label: "It",
  rows,
  ...(held.length ? { held: [{ text: "not read", rows: held }] } : {}),
});
const member = (url: string, more: object = {}) => ({
  id: url,
  ids: [],
  fork: "search",
  primary: link(url),
  ...more,
});
const cause = (kind: string, url: string) => ({
  kind,
  forks: [{ fork: "search", objects: [{ id: url, url }] }],
});
const job = (url: string, more: object = {}) => ({
  ...{ id: url, label: "It", noun: "Sync PR", place: "line", count: 1, names: [] },
  ...{ time: "now", fork: "search", link: link(url) },
  ...more,
});
const change = (url: string) => row(url, { link: link(url, "mr") });
const folded = (url: string) =>
  row("open:draft", { link: undefined, fold: [{ id: "draft", rows: [change(url)] }] });
const commits = (url: string) =>
  row("sync-run:search", {
    link: undefined,
    groups: [{ id: "queued", items: [{ id: "queued", title: "It", link: link(url) }] }],
  });
const pulls = (rows: object[]) => ({ work: { pulls: { rows }, issues: { rows: [] } } });
const listed = { number: 77, title: "It", url: PR, state: "open", head: "a", base: "main" };
const LONG_AGO = "2026-01-02T00:00:00Z";
const finished = (state: "merged" | "closed", more: object = {}) => ({
  service: pulls([{ ...listed, state, finishedAt: LONG_AGO, ...more }]),
});

type Drawn = {
  lines?: object[];
  causes?: object[];
  moving?: object[];
  overview?: ServiceRow[];
  after?: object[];
  page?: object[];
  sync?: object[];
  service?: object;
  finished?: string[];
};
/** A sweep whose one fork, search, draws what the case gives. */
function sweep(drawn: Drawn = {}): ViewSnapshot {
  const { lines = [], causes = [], moving = [], finished } = drawn;
  const { overview = [], after = [], page = [], sync = [], service = {} } = drawn;
  const view = {
    upstream: UPSTREAM,
    overview: { sections: [{ id: "waiting", label: "To do", rows: overview }], after },
    work: { sections: page },
    sync: { sections: sync },
  };
  return {
    briefing: {
      lines,
      today: { causes: { rows: causes, ...(finished ? { finished } : {}) }, moving },
      environment: {},
    },
    services: [{ service: "search", home: { repo: "Azure/osdu-spi-search" }, view, ...service }],
  } as unknown as ViewSnapshot;
}

type Request = NonNullable<ThreadSummary["thread"]["request"]>;
const request = (url = PR): Request => ({
  forge: url.includes("merge_requests") ? "gitlab" : "github",
  repository: "any",
  requestNumber: Number(/\d+$/.exec(url)?.[0]),
  url,
});
const thread = (id: string, url: string | null = PR, more: object = {}, updatedAt = 1) =>
  ({
    id,
    thread: { scope: "search", title: id, ...(url ? { request: request(url) } : {}), ...more },
    status: "Open",
    sequence: 1,
    updatedAt,
    activeAt: updatedAt,
    settledAt: null,
    unread: false,
  }) as ThreadSummary;

it.each<[string, string, Drawn]>([
  ["a Today member", PR, { lines: [{ members: [member(PR)] }] }],
  ["a member of a Today group", PR, { lines: [{ members: [member(PR), member(MR)] }] }],
  ["a release in Today's Backlog", PR, { causes: [cause("release", PR)] }],
  ["a Dependabot PR in Today's Backlog", PR, { causes: [cause("dependabot", PR)] }],
  ["another PR in Today's Backlog", PR, { causes: [cause("other", PR)] }],
  ["an Automation job on Today", PR, { moving: [job(PR)] }],
  [
    "a merge request's Automation job on Today",
    MR,
    { moving: [job(MR, { link: link(MR, "mr") })] },
  ],
  [
    "the environment's Automation job on Today",
    PR,
    { moving: [job(PR, { id: "environment", place: "environment", fork: undefined })] },
  ],
  ["an Overview row", PR, { overview: [row(PR)] }],
  ["an Overview row kept from an older read", PR, { overview: [row(PR, { held: true })] }],
  ["a merge request's Overview row", MR, { overview: [row(MR, { link: link(MR, "mr") })] }],
  ["Overview's Backlog", PR, { after: [section([row(PR)])] }],
  ["Overview's Backlog under a band", PR, { after: [section([], [row(PR)])] }],
  ["a fold in Overview's Activity", PR, { after: [section([fold(PR)])] }],
  ["a PRs and issues row", PR, { page: [section([row(PR)])] }],
  ["a PRs and issues row under a band", PR, { page: [section([], [row(PR)])] }],
  ["a fold in PRs and issues' Activity", PR, { page: [section([fold(PR)])] }],
  ["a fold under a band", PR, { page: [section([], [fold(PR)])] }],
  [
    "a saved sweep's older list, which its tab draws",
    PR,
    { service: { view: undefined, ...pulls([listed]) } },
  ],
  ["Open upstream", MR, { sync: [section([change(MR)])] }],
  ["Open upstream's kept rows", MR, { sync: [section([], [change(MR)])] }],
  ["a draft in Open upstream's fold", MR, { sync: [section([folded(MR)])] }],
  ["a draft in a kept fold", MR, { sync: [section([], [folded(MR)])] }],
  ["the Upstream tab's sync PR", PR, { sync: [section([row(PR)])] }],
  ["a record of it merged long ago that no row draws", PR, finished("merged")],
  ["a record of it closed that no row draws", PR, finished("closed")],
  [
    "a record of it merged under another spelling",
    PR,
    finished("merged", { url: "https://GitHub.com/azure/OSDU-SPI-search/pull/77/?w=1#top" }),
  ],
  [
    "a finished record on a fork whose page was not read",
    PR,
    { service: { home: undefined, view: undefined, ...finished("merged").service } },
  ],
])("is cleared by %s", (_, url, drawn) => {
  expect(requestInSweep(sweep(drawn), url)).toBe(true);
  expect(pendingRequests([thread("t", url)], sweep(drawn))).toEqual([]);
});

it.each<[string, string, Drawn]>([
  ["no row", PR, {}],
  [
    "an older open record no row draws",
    PR,
    { service: pulls([{ ...listed, createdAt: LONG_AGO }]) },
  ],
  ["a finished record of another PR", PR, finished("merged", { number: 78, url: `${PR}8` })],
  [
    "Open upstream counting it as a draft or an idle one",
    MR,
    { sync: [section([row("open:draft", { link: undefined })])] },
  ],
  ["Open upstream not read", MR, { sync: [{ ...section([]), gap: "search's merge requests" }] }],
  ["Open upstream's rows, all another's", MR, { sync: [section([change(`${MR}8`)])] }],
  [
    "a heading for a list not read",
    PR,
    { page: [{ ...section([]), gap: "search's pull requests" }] },
  ],
  ["the sync PR an Upstream sync row links", PR, { sync: [section([commits(PR)])] }],
  ["a link in an opened row", PR, { overview: [row("x", { link: undefined, also: [link(PR)] })] }],
  [
    "a link in an opened row's group",
    PR,
    {
      overview: [
        row("x", { link: undefined, groups: [{ id: "g", items: [{ id: "i", link: link(PR) }] }] }),
      ],
    },
  ],
  ["a retry's link", PR, { overview: [row("x", { link: link("x", "run"), retry: link(PR) })] }],
  ["a row of another kind", PR, { overview: [row(PR, { link: link(PR, "other") })] }],
  [
    "a Today member with no link out",
    PR,
    { lines: [{ members: [{ ...member(PR), primary: undefined }] }] },
  ],
  ["an alert cause", PR, { causes: [cause("alert", PR)] }],
  ["an issue cause", PR, { causes: [cause("issue", PR)] }],
  ["an Automation job's run", PR, { moving: [job(PR, { link: link(PR, "run") })] }],
  ["a scheduled Automation row", PR, { moving: [job(PR, { at: LONG_AGO })] }],
  ["an Automation job of no fork", PR, { moving: [job(PR, { fork: undefined })] }],
  ["a second read of an Automation job", PR, { moving: [job(`${PR}8`), job(PR)] }],
  [
    "a fleet member its group draws no row for",
    PR,
    { lines: [{ members: [member(PR, { fork: "fleet" }), member(MR)] }] },
  ],
  [
    "a fork whose page was not read",
    PR,
    { service: { home: undefined, view: undefined, ...pulls([listed]) } },
  ],
])("stays pending past %s", (_, url, drawn) => {
  expect(pendingRequests([thread("t", url)], sweep(drawn)).map(({ key }) => key)).toEqual([
    requestKey(url),
  ]);
});

it("is pending again when its row leaves in a later sweep", () => {
  const threads = [thread("t")];
  const states = [sweep(), sweep({ overview: [row(PR)] }), sweep()];
  expect(states.map((state) => pendingRequests(threads, state).length)).toEqual([1, 0, 1]);
});

it.each([
  ["GitHub's repository case", PR, "https://github.com/azure/OSDU-SPI-search/pull/77"],
  ["the host's case", PR, "https://GITHUB.com/Azure/osdu-spi-search/pull/77"],
  ["a trailing slash", PR, `${PR}/`],
  ["a query", PR, `${PR}?w=1`],
  ["a fragment", PR, `${PR}#issuecomment-1`],
  ["all of them", PR, "https://GitHub.com/AZURE/osdu-spi-search/pull/77/?w=1#top"],
  ["GitLab's route without /-/", MR, MR.replace("/-/", "/")],
  ["GitLab's routes with a query and a slash", MR, `${MR.replace("/-/", "/")}/?tab=1#note_2`],
  ["a path that is no request's", "https://example.com/a", "https://example.com/a/?b#c"],
])("spells one request alike through %s", (_, a, b) => {
  expect(requestKey(b)).toBe(requestKey(a));
  expect(requestInSweep(sweep({ overview: [row(a)] }), b)).toBe(true);
});

it.each([
  ["host", PR, PR.replace("github.com", "github.example.com")],
  ["repository", PR, PR.replace("search", "storage")],
  ["number", PR, `${PR}1`],
  ["kind", PR, PR.replace("/pull/", "/issues/")],
  ["kind on one host", PR, PR.replace("/pull/", "/merge_requests/")],
  ["page of the request", PR, `${PR}/files`],
  ["GitLab project", MR, MR.replace("search-service", "storage")],
  ["GitLab project's case", MR, MR.replace("osdu/platform", "OSDU/platform")],
  ["GitLab host", MR, MR.replace("community.opengroup.org", "gitlab.com")],
])("keeps requests of another %s apart", (_, a, b) => {
  expect(requestKey(b)).not.toBe(requestKey(a));
  expect(requestInSweep(sweep({ overview: [row(a)] }), b)).toBe(false);
});

const landed = (url: string) => ({
  landsIn: { target: "request", forge: "github", repository: "any", requestNumber: 77 },
  request: request(url),
});
it.each<[string, ThreadSummary[], string]>([
  ["the newest", [thread("a", PR, {}, 1), thread("b", PR, {}, 2)], "b"],
  ["an id where they are as new", [thread("b"), thread("a")], "a"],
  ["the newest across spellings", [thread("a", `${PR}/`, {}, 3), thread("b", PR, {}, 2)], "a"],
  ["one attached to it", [thread("a", PR, {}, 1), thread("b", null, landed(PR), 2)], "b"],
  ["the one that opened it", [thread("a", PR, {}, 2), thread("b", null, landed(PR), 1)], "a"],
])("gives a request one owner, %s, dashed as solid", (_, threads, owner) => {
  for (const order of [threads, [...threads].reverse()]) {
    const pending = pendingRequests(order, sweep());
    expect(pending.map(({ thread }) => thread.id)).toEqual([owner]);
    expect(threadOwningRequest(order, undefined, [PR])?.id).toBe(owner);
  }
});

const said = (id: string, more: Partial<ThreadSummary> = {}, updatedAt = 1) => ({
  ...thread(id, PR, {}, updatedAt),
  ...more,
});
const done = { status: "Settled", settledAt: 1 } as const;
const marked = { ...done, markedDone: true } as const;
it.each<[string, ThreadSummary[], string | undefined, string]>([
  ["Open", [said("a")], "a", "a"],
  ["Working", [said("a", { status: "Working" })], "a", "a"],
  ["Waiting on you", [said("a", { status: "Waiting on you" })], "a", "a"],
  ["Done by inactivity, or from a host that does not say", [said("a", done)], "a", "a"],
  ["marked done", [said("a", marked)], undefined, "a"],
  ["marked done and sent a message", [said("sent", marked)], "sent", "sent"],
  ["marked done, beside an older Open one", [said("a", marked, 2), said("b")], "b", "a"],
  [
    "marked done, beside an older one Done by inactivity",
    [said("a", marked, 2), said("b", done)],
    "b",
    "a",
  ],
  ["marked done, beside a newer Open one", [said("a", marked), said("b", {}, 2)], "b", "b"],
  ["marked done, both of two", [said("a", marked, 2), said("b", marked)], undefined, "a"],
])(
  "draws a request dashed, and marks the row that holds it, for a thread %s",
  (_, listed, dashed, solid) => {
    const store = createThreadStore(() => {});
    const { receive, send } = store.getState();
    receive({
      ...{ version: PROTOCOL_VERSION, id: "list", kind: "response" },
      ...{ type: "threads.result", payload: { threads: listed } },
    });
    send("sent", "Continue");
    const { threads } = store.getState();
    expect(pendingRequests(threads, sweep()).map((entry) => entry.thread.id)).toEqual(
      dashed ? [dashed] : [],
    );
    expect(threadOwningRequest(threads, undefined, [PR])?.id).toBe(solid);
  },
);

it("keeps a request once when two threads share its title, and two requests apart", () => {
  const twice = [thread("a", PR, { title: "One" }), thread("b", PR, { title: "One" })];
  expect(pendingRequests(twice, sweep())).toHaveLength(1);
  const two = [thread("a", PR, { title: "One" }), thread("b", `${PR}1`, { title: "One" })];
  expect(new Set(pendingRequests(two, sweep()).map(({ key }) => key)).size).toBe(2);
});

it("draws nothing pending until the threads are listed", () => {
  expect(pendingRequests(null, sweep())).toEqual([]);
  expect(pendingRequests([], sweep())).toEqual([]);
  expect(threadOwningRequest(null, undefined, [PR])).toBeUndefined();
});

it("claims nothing cleared without a sweep", () => {
  expect(requestInSweep(null, PR)).toBe(false);
  expect(pendingRequests([thread("t")], null)).toHaveLength(1);
});

it.each<[string, boolean, string, Partial<Request>, object?]>([
  ["its own repository's", true, PR, {}],
  ["its repository in another case", true, PR.replace("Azure", "AZURE"), {}],
  ["its upstream project's", true, MR, {}],
  ["its upstream project's older route", true, MR.replace("/-/", "/"), {}],
  ["another repository's", false, PR.replace("search", "storage"), {}],
  ["another host's", false, PR.replace("github.com", "github.example.com"), {}],
  ["another project's", false, MR.replace("search-service", "storage"), {}],
  ["another forge's", false, PR, { forge: "gitlab" }],
  ["another number's", false, PR, { requestNumber: 78 }],
  ["an upstream project not read", true, MR, {}, { view: undefined }],
])("lands a request on a fork: %s", (_, on, url, more, service = {}) => {
  expect(onFork(sweep({ service }), "search", { ...request(url), ...more })).toBe(on);
});

const programPr = (repository: string, number: number) =>
  `https://github.com/${repository}/pull/${number}`;
const programRow = (repository: string, objects: string[], notRead = false) => ({
  id: `dependabot:${repository}`,
  kind: "dependabot",
  repository,
  forks: [
    {
      fork: repository.split("/")[1],
      group: "program",
      ...(notRead ? { notRead: true } : {}),
      objects: objects.map((url) => ({ id: url, url })),
    },
  ],
});

it.each(["Azure/osdu-spi", "Azure/osdu-spi-stack"])(
  "a request on %s is pending until its own row draws it, then cleared once, whatever scope opened it",
  (repository) => {
    const url = programPr(repository, 522);
    const other = programPr(repository, 521);
    const threads = ["template", "environment", "search"].map((scope, at) =>
      thread(scope, url, { scope, startedOn: "upstream" }, at + 1),
    );
    const before = sweep({ causes: [programRow(repository, [other])] });
    const after = sweep({ causes: [programRow(repository, [other, url])] });
    expect(pendingRequests(threads, before).map(({ key }) => key)).toEqual([requestKey(url)]);
    expect(repositoryPending(threads, before, repository)).toHaveLength(1);
    expect(repositoryPending(threads, before, "Azure/osdu-spi-search")).toEqual([]);
    expect(pendingRequests(threads, after)).toEqual([]);
    expect(repositoryPending(threads, after, repository)).toEqual([]);
    expect(threadOwningRequest(threads, undefined, [url])?.id).toBe("search");
  },
);

it.each([
  ["a row whose list was not read", [programRow("Azure/osdu-spi-stack", [], true)]],
  [
    "a capped row that shows others",
    [programRow("Azure/osdu-spi-stack", [programPr("Azure/osdu-spi-stack", 521)], true)],
  ],
  [
    "the same number on the other program repository",
    [programRow("Azure/osdu-spi", [programPr("Azure/osdu-spi", 522)])],
  ],
])("a program repository's request stays pending past %s", (_, causes) => {
  const url = programPr("Azure/osdu-spi-stack", 522);
  expect(pendingRequests([thread("t", url)], sweep({ causes })).map(({ key }) => key)).toEqual([
    requestKey(url),
  ]);
});

it.each<[string, boolean, Partial<Request>]>([
  ["its repository and number", true, {}],
  ["its repository in another case", true, { url: programPr("AZURE/OSDU-SPI-STACK", 522) }],
  ["another program repository", false, { url: programPr("Azure/osdu-spi", 522) }],
  ["another number", false, { requestNumber: 521 }],
  ["another forge", false, { forge: "gitlab" }],
])("matches a program repository's request by %s", (_, on, more) => {
  const base = request(programPr("Azure/osdu-spi-stack", 522));
  expect(onRepository("Azure/osdu-spi-stack", { ...base, ...more })).toBe(on);
});

it("a program request clears on osdu-spi's merged or closed record with no row; one on the stack only when a row draws it", () => {
  const spi = programPr("Azure/osdu-spi", 301);
  const stack = programPr("Azure/osdu-spi-stack", 301);
  const threads = [thread("spi", spi), thread("stack", stack, {}, 2)];
  const finished = sweep({ finished: [spi] });
  expect(requestInSweep(finished, spi)).toBe(true);
  expect(pendingRequests(threads, finished).map(({ key }) => key)).toEqual([requestKey(stack)]);
  expect(pendingRequests(threads, sweep()).map(({ key }) => key)).toEqual([
    requestKey(stack),
    requestKey(spi),
  ]);
});
