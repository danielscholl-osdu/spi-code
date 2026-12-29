// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow } from "@spi-code/contracts";
import { describe, expect, test } from "vitest";
import type { ReadRecord } from "../src/evidence/index";
import type {
  AreaName,
  Facts,
  ForkRuns,
  IssueFact,
  PastPrFact,
  PrFact,
  RepoFact,
  RunFact,
  TemplateFacts,
} from "../src/facts";
import type { SweepReads } from "../src/sweep/index";
import reads1116 from "./fixtures/upstream-1116-reads.json";
import { withAlertSources } from "./harness";
import { servicePages } from "./service-page";
import { SWEEP_1116_NOW, sweep1116Context, sweep1116Facts } from "./sweep-1116";

const complete = { kind: "complete" as const };
const HEAD = "1a4730d327268b5c2a57257fb7289738d4357b0a";
const BEHIND = "d3ddff562b24cf3b259c8a215fd8b7962df1eb97";
const MERGED = "2026-11-17T00:20:00Z";
const MONITOR = "2026-11-17T01:00:00.000Z";
const READ_AT = "2026-11-17T00:59:00Z";
const queues = reads1116.upstream as SweepReads["upstream"];

/** This sweep's read of the template repository, whose head the forks are compared with. */
const templateRepo = (edit: Partial<ReadRecord> = {}): ReadRecord => ({
  source: "github",
  object: "Azure/osdu-spi",
  observedAt: SWEEP_1116_NOW.toISOString(),
  completeness: complete,
  ...edit,
});

interface Entry {
  facts: Facts;
  reads: SweepReads;
  fork: string;
  repo: string;
  url: string;
  github: RepoFact;
  runs: ForkRuns;
  now: Date;
  mirror?: boolean | null;
  dismissed?: string;
}
type Edit = (entry: Entry) => void;

/** One fork's page on the 16 Nov sweep after an edit. */
function page(fork: string, ...edits: Edit[]) {
  const facts = withAlertSources(sweep1116Facts());
  const found = sweep1116Context.fleet.forks.find(({ id }) => id === fork);
  const repo = found?.repo ?? "";
  const github = facts.github.data?.repos[repo];
  const runs = facts.runs.data?.[repo];
  if (!github || !runs || !facts.lifecycle.data) throw new Error(`The 16 Nov sweep lacks ${fork}`);
  facts.lifecycle.data.reset = [];
  const url = `https://github.com/${repo}`;
  const entry: Entry = {
    facts,
    reads: { upstream: queues, github: [templateRepo()] },
    fork,
    repo,
    url,
    github,
    runs,
    now: SWEEP_1116_NOW,
  };
  for (const edit of edits) edit(entry);
  const { reads, now, mirror } = entry;
  const fleet = { ...sweep1116Context.fleet };
  if (mirror !== undefined)
    fleet.forks = fleet.forks.map((known) => (known.id === fork ? { ...known, mirror } : known));
  const context = { ...sweep1116Context, fleet, words: "app" as const, clock: { now: () => now } };
  const { views, fleet: today } = servicePages(facts, reads, now, context, entry.dismissed);
  const view = views.get(fork);
  if (!view) throw new Error(`No page for ${fork}`);
  const rows = view.overview.sections.find(({ id }) => id === "moving")?.rows ?? [];
  const needs = view.overview.sections.filter(({ id }) => id !== "moving");
  return {
    rows,
    said: rows.map(said),
    needs: needs.flatMap((section) => section.rows),
    chips: [view.chips.blocked.n, view.chips.todo.n],
    gaps: view.gaps.map(({ id }) => id),
    cell: (id: string) => view.cells.find((cell) => cell.id === id),
    view,
    views: [...views.values()],
    today: today.doors.find(({ id }) => id === "template")?.owed?.dispatch,
  };
}

/** A row as one line: id, What, notes, Status, its gap, then when. */
function said({ id, what, notes = [], status, gaps = [], at, due }: ServiceRow): string {
  const counts = status.map(
    ({ count, word }) => `${count.atLeast && !count.n ? "?" : count.n} ${word}`,
  );
  return [
    id,
    [what, ...notes.map(({ text }) => text)].join(", "),
    ...counts,
    ...gaps.map(({ text }) => `△ ${text}`),
    ...(at ? [`at ${at}`] : []),
    ...(due ? ["due"] : []),
  ].join(" | ");
}

const SYNC = "automation:sync:2026-11-18T00:00:00.000Z";
const TEMPLATE = "automation:template:2026-11-17T08:00:00.000Z";
const sync0 = `${SYNC} | Sync Upstream | 0 behind | due`;
const template0 = `${TEMPLATE} | Sync Template | 0 to dispatch | due`;
const idle = [template0, sync0];

const run = ({ url }: Entry, id: number, name: string, edit: Partial<RunFact> = {}): RunFact => {
  const createdAt = edit.createdAt ?? "2026-11-17T00:58:00Z";
  const made: RunFact = {
    id,
    name,
    path: `.github/workflows/${name}.yml`,
    event: "schedule",
    status: "in_progress",
    createdAt,
    updatedAt: createdAt,
    branch: "main",
    sha: "abc",
    title: name,
    url: `${url}/actions/runs/${id}`,
    attempt: 1,
    ...edit,
  };
  if (made.status !== "completed") delete made.conclusion;
  return made;
};
const sync =
  (id: number, edit?: Partial<RunFact>): Edit =>
  (entry) =>
    void entry.runs.sync.unshift(run(entry, id, "Sync Upstream", edit));
const cascade =
  (id: number, edit?: Partial<RunFact>): Edit =>
  (entry) =>
    void entry.runs.cascade.unshift(run(entry, id, "Cascade Integration", edit));
const main =
  (id: number, edit?: Partial<RunFact>): Edit =>
  (entry) =>
    void entry.runs.main.unshift(run(entry, id, "Validation", { event: "push", ...edit }));
/** Main failed, and the same run may already have a later attempt. */
const red =
  (edit: Partial<RunFact>): Edit =>
  ({ runs }) => {
    const [head] = runs.main;
    if (!head) throw new Error("No main run");
    Object.assign(head, edit);
    if (head.status !== "completed") delete head.conclusion;
  };

const clear: Edit = ({ github }) =>
  void Object.assign(github, { prs: [], issues: [], openPrs: 0, openIssues: 0 });
const open =
  (edit: Partial<PrFact>): Edit =>
  ({ repo, url, github }) => {
    const number = edit.number ?? 910;
    const createdAt = "2026-11-17T00:30:00Z";
    github.prs.push({
      ...{ repo, number, title: "Sync upstream", url: `${url}/pull/${number}`, createdAt },
      ...{ updatedAt: createdAt, head: "sync/upstream-910", base: "fork_upstream" },
      ...{ headSha: "abc", draft: false, labels: [], checks: [] },
      ...edit,
    });
    github.openPrs = github.prs.length;
  };
const check = (status: string): PrFact["checks"] => [
  {
    id: 1,
    name: "Build",
    workflow: "Validation",
    status,
    ...(status === "COMPLETED" ? { conclusion: "SUCCESS" } : {}),
  },
];
const tracking =
  (...labels: string[]): Edit =>
  ({ github, repo, url }) => {
    const at = "2026-11-17T00:00:01Z";
    const title = "Upstream Sync Ready for Review";
    const issue: IssueFact = {
      ...{ repo, number: 902, url: `${url}/issues/902`, title, comments: 0 },
      ...{ labels: ["upstream-sync", ...labels], createdAt: at, updatedAt: at },
    };
    github.issues = [issue];
    github.openIssues = 1;
  };
/** A sync merged 40 minutes before its monitor, and no cascade has run since. */
const merged: Edit = (entry) => {
  clear(entry);
  tracking("human-required")(entry);
  const number = 901;
  const past: PastPrFact = {
    ...{ number, title: "Sync upstream", url: `${entry.url}/pull/${number}` },
    ...{ head: "sync/upstream-901", base: "fork_upstream" },
    ...{ createdAt: "2026-11-17T00:00:00Z", mergedAt: MERGED, updatedAt: MERGED },
  };
  entry.github.pastPrs = [past];
  Object.assign(entry.runs, { sync: [], cascade: [], cascadeReadAt: READ_AT });
};
const at =
  (now: string): Edit =>
  (entry) =>
    void Object.assign(entry, { now: new Date(now) });
/** One of the fork's sources was not read this sweep; what it held is kept. */
const unread =
  (area: AreaName, object?: string): Edit =>
  ({ reads, repo }) => {
    const observedAt = SWEEP_1116_NOW.toISOString();
    const record = { source: repo, object: object ?? repo, observedAt, completeness: complete };
    const failed = { ...record, retainedFrom: "2026-11-17T00:52:00Z", failure: "HTTP 504" };
    reads[area] = [failed, ...(area === "github" ? [templateRepo()] : [])];
  };
const runsUnread: Edit = (entry) => unread("runs", "fork-runs")(entry);
const crons =
  (...syncCrons: string[]): Edit =>
  ({ github }) =>
    void Object.assign(github, { syncCrons });
const lane =
  (createdAt = "2026-11-17T00:50:00Z"): Edit =>
  ({ github, url }) => {
    const deployment = {
      createdAt,
      ref: "main",
      sha: "abc",
      state: "IN_PROGRESS",
      statusAt: createdAt,
    };
    github.deployments = [{ ...deployment, id: "77", runUrl: `${url}/actions/runs/77` }];
  };
/** The fork's lane deploys the branch these pull requests have. */
const laneOf =
  (...prs: Partial<PrFact>[]): Edit =>
  (entry) => {
    clear(entry);
    lane()(entry);
    Object.assign(entry.github.deployments?.[0] ?? {}, { ref: "chore/timeout" });
    const made = { number: 127, title: "Raise the timeout", base: "main", headRepo: entry.repo };
    for (const pr of prs) open({ ...made, head: "chore/timeout", ...pr })(entry);
  };
const noResets: Edit = ({ facts }) => void delete facts.lifecycle.data?.reset;

/** Attempt 1 of the newest main run failed and attempt 2 runs. */
const redRerunning: Edit = ({ runs }) => {
  const [head] = runs.main;
  const jobs = runs.mainRunJobs?.[head?.id ?? 0];
  if (!head || !jobs) throw new Error("No main run");
  Object.assign(head, { status: "in_progress", attempt: 2 });
  delete head.conclusion;
  const failed = jobs.map((job) =>
    job.name === "Deploy and Test" ? { ...job, conclusion: "failure" } : job,
  );
  runs.mainRunJobs = { ...runs.mainRunJobs, [`${head.id}#1`]: failed };
};
/** The runs wait for a person to approve them. */
const approvalBound =
  (...ids: number[]): Edit =>
  ({ facts, repo, url, runs }) => {
    const known = [...runs.sync, ...runs.cascade, ...runs.main];
    const bound = known.filter(({ id }) => ids.includes(id));
    if (bound.length !== ids.length || !facts.approvals.data) throw new Error(`No run ${ids}`);
    const pr = {
      ...{ number: 914, title: "Change", url: `${url}/pull/914`, author: "someone" },
      ...{ association: "NONE", draft: false, files: [] },
      ...{ changedFiles: 0, additions: 0, deletions: 0 },
    };
    facts.approvals.data[repo] = bound.map((run) => ({ ...run, pr: { ...pr, headSha: run.sha } }));
  };
/** The fork's record is kept from before, beside lists this sweep read, but for the ones named. */
const listsApart =
  (...failed: string[]): Edit =>
  (entry) => {
    const { facts, github, repo, reads } = entry;
    const observedAt = SWEEP_1116_NOW.toISOString();
    const list = <T>(name: string, rows: T[], total = rows.length) => ({
      read: {
        ...{ source: "github-list", object: `${repo}@${name}`, observedAt, completeness: complete },
        ...(failed.includes(name) ? { failure: "HTTP 504" } : {}),
      },
      data: { rows, total },
    });
    if (facts.github.data)
      facts.github.data.lists = {
        [repo]: {
          pullRequests: list("pullRequests", github.prs),
          issues: list("issues", github.issues),
          pastPrs: list("pastPrs", github.pastPrs ?? []),
          closedIssues: list("closedIssues", github.closedIssues ?? []),
        },
      };
    unread("github")({ ...entry, reads });
  };
const later =
  (attempt: number, startedAt: string): Edit =>
  (entry) => {
    const { runs, facts, repo, url } = entry;
    const [head] = runs.main;
    if (!head) throw new Error("No main run");
    const { id, createdAt } = head;
    const made = { id, attempt, startedAt, createdAt, workflowId: 1, name: "Validation" };
    const rest = { event: "push", status: "in_progress", url: `${url}/actions/runs/${id}` };
    const history = { cut: false, runs: [{ ...made, ...rest, branch: "main" }], failures: [] };
    facts.serviceRuns = {
      [repo]: { history, jobs: [], read: { completeness: complete } } as never,
    };
  };

/** A clean Integration PR nothing asks for, in a repository that allows auto-merge. */
const autoMerge: Edit = (entry) => {
  clear(entry);
  Object.assign(entry.github, { autoMergeAllowed: true });
  const pr = { number: 911, head: "release/upstream-1", base: "main", mergeState: "CLEAN" };
  open({ ...pr, checks: check("COMPLETED") })(entry);
  entry.dismissed = "gate2:file";
};

const EARLIER = "2026-11-17T00:10:00Z";
const label = tracking("cascade-active");
const reviewed = open({ checks: check("COMPLETED") });

const PR_ROW = "gate1:file | Sync upstream, Build | 1 running | at 2026-11-17T00:30:00Z";
const RUN = (id: number, what: string, when = " | at 2026-11-17T00:58:00Z") =>
  `automation:run:${id}#1 | ${what} | 1 running${when}`;
const LANE = "automation:lane:file:77 | Deployment, main | 1 running";
const LANE_AT = " | at 2026-11-17T00:50:00.000Z";
const CASCADE = `automation:cascade:${MONITOR}`;
const waits = `${CASCADE} | Cascade Integration, from sync PR #901 | 1 waiting | due`;
const before = at("2026-11-17T00:59:59.999Z");

type Case = [what: string, fork: string, edits: Edit[], rows: string[]];
describe("the lane row names the one open PR its branch is proved to be of", () => {
  const cut: Edit = ({ github }) => void Object.assign(github, { openPrs: 140 });
  test.each<[string, Edit[], string]>([
    ["one PR", [laneOf({})], "Deployment, PR #127, chore/timeout"],
    [
      "a repository named in another case",
      [laneOf({ headRepo: "azure/OSDU-SPI-file" })],
      "Deployment, PR #127, chore/timeout",
    ],
    [
      "beside a PR of another branch",
      [laneOf({}, { number: 128, head: "other" })],
      "Deployment, PR #127, chore/timeout",
    ],
    [
      "beside the same branch name in another repository",
      [laneOf({}, { number: 128, headRepo: "someone/file" })],
      "Deployment, PR #127, chore/timeout",
    ],
    ["no PR", [laneOf()], "Deployment, chore/timeout"],
    ["a list cut", [laneOf({}), cut], "Deployment, chore/timeout"],
    ["two PRs on one branch", [laneOf({}, { number: 128 })], "Deployment, chore/timeout"],
    [
      "a head in another repository",
      [laneOf({ headRepo: "someone/file" })],
      "Deployment, chore/timeout",
    ],
    [
      "a head whose repository was not read",
      [laneOf({ headRepo: undefined })],
      "Deployment, chore/timeout",
    ],
    [
      "another PR on it whose repository was not read",
      [laneOf({}, { number: 128, headRepo: undefined })],
      "Deployment, chore/timeout",
    ],
  ])("%s", (_, edits, expected) => {
    const row = page("file", ...edits).rows.find(({ id }) => id.startsWith("automation:lane:"));
    expect([row?.what, ...(row?.notes ?? []).map(({ text }) => text)].join(", ")).toBe(expected);
  });
});

describe("Automation holds what each state proves", () => {
  test.each<Case>([
    ["nothing but the schedule", "file", [], idle],
    [
      "partition's Integration PR and its lane, its older red lane in To do",
      "partition",
      [],
      [
        "gate2:partition | Upstream Integration to Main 2677230c, Deploy and Test | 1 running | at 2026-11-17T00:20:25Z",
        "automation:lane:partition:2026-11-17T01:01:37Z:44d2d641fb801de10ea49841e61f68871c8950cb:59 | Deployment, release/upstream-20261117-002022 | 1 running | at 2026-11-17T01:01:37.000Z",
        ...idle,
      ],
    ],
    [
      "storage's lane under unread resets, not the pending check under Failing",
      "storage",
      [noResets],
      [
        "automation:lane:storage:2026-11-17T00:23:36Z:fd242b9a738990404434582161c3838f09a7d178:59 | Deployment, fork_integration | 1 running | △ the environment's resets | at 2026-11-17T00:23:36.000Z",
        ...idle,
      ],
    ],
    [
      "search's failed sync says the retry, with the active template move on Today",
      "search",
      [],
      [],
    ],
    [
      "crs-conversion's halt does not say the next sync",
      "crs-conversion",
      [],
      [
        `${TEMPLATE} | Sync Template | 1 to dispatch | due`,
        `${SYNC} | Sync Upstream | 13 behind | due`,
      ],
    ],
    ["a sync before its PR", "file", [clear, sync(500)], [RUN(500, "Sync Upstream"), ...idle]],
    [
      "a sync beside its PR's checks",
      "file",
      [clear, sync(500), open({ checks: check("IN_PROGRESS") })],
      [PR_ROW, RUN(500, "Sync Upstream"), ...idle],
    ],
    [
      "a sync under To upgrade, beside the failed one",
      "search",
      [sync(500)],
      [RUN(500, "Sync Upstream")],
    ],
    [
      "a queued sync",
      "file",
      [sync(500, { status: "queued" })],
      [RUN(500, "Sync Upstream, queued"), ...idle],
    ],
    [
      "the unfinished cascade, not the newest",
      "file",
      [
        clear,
        cascade(500),
        cascade(501, {
          status: "completed",
          conclusion: "success",
          createdAt: "2026-11-17T01:00:00Z",
        }),
      ],
      [RUN(500, "Cascade Integration"), ...idle],
    ],
    [
      "a cascade beside an Integration PR",
      "file",
      [
        clear,
        cascade(500),
        open({
          number: 911,
          head: "release/upstream-1",
          base: "main",
          checks: check("IN_PROGRESS"),
        }),
      ],
      [
        "gate2:file | Sync upstream, Build | 1 running | at 2026-11-17T00:30:00Z",
        RUN(500, "Cascade Integration"),
        ...idle,
      ],
    ],
    [
      "a fresh cascade-active label beside a completed run",
      "file",
      [
        clear,
        tracking("cascade-active"),
        cascade(501, { status: "completed", conclusion: "success" }),
      ],
      ["automation:cascade-active:902 | Cascade marked active | 1 running", ...idle],
    ],
    [
      "the run in place of its label",
      "file",
      [clear, tracking("cascade-active"), cascade(500)],
      [RUN(500, "Cascade Integration"), ...idle],
    ],
    [
      "a retained cascade-active label, only the issues failed",
      "file",
      [clear, tracking("cascade-active"), listsApart("issues")],
      [sync0],
    ],
    [
      "the first main run",
      "file",
      [({ runs }) => void Object.assign(runs, { main: [] }), main(600)],
      [RUN(600, "Validation"), ...idle],
    ],
    [
      "a main run with the PR its title names",
      "file",
      [main(600, { title: "Merge pull request #114 from Azure/release" })],
      [RUN(600, "Validation, PR #114"), ...idle],
    ],
    [
      "a main run whose PR was not read",
      "file",
      [main(600, { title: "Merge pull request #9999 from Azure/release" })],
      [RUN(600, "Validation"), ...idle],
    ],
    [
      "a queued main run",
      "file",
      [main(600, { status: "queued" })],
      [RUN(600, "Validation, queued"), ...idle],
    ],
    ["a waiting main run", "file", [main(600, { status: "waiting" })], idle],
    ["a main run held for action", "file", [main(600, { status: "action_required" })], idle],
    [
      "an approval-bound main run",
      "file",
      [main(600, { status: "queued" }), approvalBound(600)],
      idle,
    ],
    ["an approval-bound sync", "file", [clear, sync(500), approvalBound(500)], idle],
    ...(
      [
        ["the fork's approvals kept from before", unread("approvals")],
        [
          "the approvals failed",
          ({ facts }: Entry) => void Object.assign(facts.approvals, { error: "HTTP 504" }),
        ],
      ] as [string, Edit][]
    ).map(
      ([what, edit]): Case => [
        `${what}, a sync, a cascade and a main run bound by them`,
        "file",
        [
          ...[clear, sync(500), cascade(501, { sha: "b" }), main(600, { sha: "c" })],
          ...[approvalBound(500, 501, 600), edit],
        ],
        [
          RUN(500, "Sync Upstream", " | △ file's approvals | at 2026-11-17T00:58:00Z"),
          RUN(501, "Cascade Integration", " | △ file's approvals | at 2026-11-17T00:58:00Z"),
          RUN(600, "Validation", " | △ file's approvals | at 2026-11-17T00:58:00Z"),
          ...idle,
        ],
      ],
    ),
    [
      "a run beside the pull requests and the approvals not read",
      "file",
      [clear, sync(500), unread("github"), unread("approvals")],
      [
        RUN(
          500,
          "Sync Upstream",
          " | △ file's pull requests and approvals | at 2026-11-17T00:58:00Z",
        ),
        sync0,
      ],
    ],
    ["a red main re-running, under its own row", "file", [redRerunning], idle],
    [
      "a different main run after the red one",
      "file",
      [red({ conclusion: "failure" }), main(600)],
      [RUN(600, "Validation"), ...idle],
    ],
    [
      "a later attempt no row names, its start unread",
      "file",
      [red({ status: "in_progress", attempt: 2 })],
      ["automation:run:43985039761#2 | Validation, PR #114 | 1 running", ...idle],
    ],
    [
      "a later attempt with its own start",
      "file",
      [red({ status: "in_progress", attempt: 2 }), later(2, "2026-11-17T01:02:00Z")],
      [
        "automation:run:43985039761#2 | Validation, PR #114 | 1 running | at 2026-11-17T01:02:00Z",
        ...idle,
      ],
    ],
    ["auto-merge allowed on a clean PR, its cell Running", "file", [autoMerge], idle],
    [
      "a bare Sync Template run",
      "file",
      [(entry) => void entry.runs.template.unshift(run(entry, 700, "Sync Template"))],
      idle,
    ],
    ["this fork's lane", "file", [lane()], [`${LANE}${LANE_AT}`, ...idle]],
    [
      "a lane with resets unread",
      "file",
      [lane(), noResets],
      [`${LANE} | △ the environment's resets${LANE_AT}`, ...idle],
    ],
    [
      "a retained lane beside another fork's fresh one",
      "file",
      [lane(), unread("github")],
      [sync0],
    ],
    [
      "a lane whose deployments were not read",
      "file",
      [lane(), ({ github }) => void Object.assign(github, { deploymentRead: "unread" })],
      idle,
    ],
    [
      "a main run and a lane at once",
      "file",
      [lane(), main(600)],
      [`${LANE}${LANE_AT}`, RUN(600, "Validation"), ...idle],
    ],
    [
      "the runs failed and the checks current",
      "file",
      [clear, sync(500), open({ checks: check("IN_PROGRESS") }), runsUnread],
      [`${PR_ROW.replace(" | at", " | △ file's runs | at")}`, ...idle],
    ],
    [
      "the checks failed and the runs current",
      "file",
      [clear, sync(500), open({ checks: check("IN_PROGRESS") }), unread("github")],
      [RUN(500, "Sync Upstream", " | △ file's pull requests | at 2026-11-17T00:58:00Z"), sync0],
    ],
    [
      "checks held by the open list alone, the record current",
      "file",
      [
        clear,
        open({ checks: check("IN_PROGRESS") }),
        listsApart("pullRequests"),
        ({ reads }) => void Object.assign(reads, { github: [templateRepo()] }),
      ],
      idle,
    ],
    [
      "upstream not read",
      "file",
      [({ facts, fork }) => void delete facts.upstream.data?.[fork]],
      [template0, `${SYNC} | Sync Upstream | ? behind | △ file's upstream | due`],
    ],
    [
      "a live run does not remove the next sync",
      "file",
      [sync(500), cascade(501)],
      [RUN(500, "Sync Upstream"), RUN(501, "Cascade Integration"), ...idle],
    ],
    [
      "an unknown start after the known ones, then ties by id",
      "file",
      [
        cascade(502),
        sync(501),
        main(600, { attempt: 2 }),
        sync(500, { createdAt: "2026-11-17T00:10:00Z" }),
      ],
      [
        RUN(500, "Sync Upstream", " | at 2026-11-17T00:10:00Z"),
        RUN(501, "Sync Upstream"),
        RUN(502, "Cascade Integration"),
        "automation:run:600#2 | Validation | 1 running",
        ...idle,
      ],
    ],
    ["a mirror", "file", [(entry) => void Object.assign(entry, { mirror: true })], [sync0]],
    [
      "a sync mode that was not read",
      "file",
      [(entry) => void Object.assign(entry, { mirror: null })],
      [sync0],
    ],
    [
      "mixed crons, the earliest",
      "file",
      [crons("0 9 * * *", "30 5 * * 2")],
      [`${TEMPLATE.replace("08:00", "05:30")} | Sync Template | 0 to dispatch | due`, sync0],
    ],
    ["crons with one that does not parse", "file", [crons("0 9 * * *", "often")], [sync0]],
    ["crons not read", "file", [({ github }) => void delete github.syncCrons], [sync0]],
    [
      "a template firing at the sweep's own time is the next one",
      "file",
      [at("2026-11-17T08:00:00.000Z")],
      [sync0, `${TEMPLATE.replace("11-17T08", "11-18T08")} | Sync Template | 0 to dispatch | due`],
    ],
    [
      "the template not read",
      "file",
      [({ facts }) => void delete facts.template.data],
      [`${TEMPLATE} | Sync Template | ? to dispatch | △ file's template | due`, sync0],
    ],
    [
      "a merged sync the millisecond before its monitor",
      "file",
      [merged, before],
      [waits, ...idle],
    ],
    ["the monitor's hour", "file", [merged, at(MONITOR)], idle],
    ["its grace period", "file", [merged, at("2026-11-17T01:14:59.999Z")], idle],
    [
      "the end of the grace period",
      "file",
      [
        merged,
        ({ runs }) => void Object.assign(runs, { cascadeReadAt: "2026-11-17T01:15:00Z" }),
        at("2026-11-17T01:15:00Z"),
      ],
      idle,
    ],
    [
      "cascade coverage absent",
      "file",
      [merged, before, ({ runs }) => void delete runs.cascadeReadAt],
      idle,
    ],
    [
      "cascade coverage cut",
      "file",
      [merged, before, ({ runs }) => void Object.assign(runs, { cascadeReadAt: null })],
      idle,
    ],
    ["waiting with the issues not read", "file", [merged, before, listsApart("issues")], [sync0]],
  ])("%s", (_, fork, edits, rows) => {
    expect(page(fork, ...edits).said).toEqual(rows);
  });
});

test.each<
  [what: string, fork: string, edits: Edit[], cell: string, value: string, target: unknown]
>([
  ["a sync", "file", [sync(500)], "sync", "Running", { kind: "row", id: "automation:run:500#1" }],
  [
    "a sync PR's checks",
    "file",
    [clear, open({ checks: check("IN_PROGRESS") })],
    "sync",
    "Running",
    { kind: "row", id: "gate1:file" },
  ],
  [
    "a cascade",
    "file",
    [clear, cascade(500)],
    "integration",
    "Running",
    { kind: "row", id: "automation:run:500#1" },
  ],
  [
    "a label",
    "file",
    [clear, tracking("cascade-active")],
    "integration",
    "Running",
    { kind: "row", id: "automation:cascade-active:902" },
  ],
  [
    "a main run",
    "file",
    [main(600)],
    "main",
    "Running",
    { kind: "row", id: "automation:run:600#1" },
  ],
  [
    "a main run no row holds",
    "file",
    [main(600, { status: "waiting" })],
    "main",
    "Running",
    { kind: "tab", id: "runs" },
  ],
  [
    "a red main re-running",
    "file",
    [redRerunning],
    "main",
    "Failing",
    { kind: "row", id: "main:file" },
  ],
  [
    "two syncs, the one whose start it says",
    "file",
    [clear, sync(500, { createdAt: EARLIER }), sync(501)],
    "sync",
    "Running",
    { kind: "row", id: "automation:run:501#1" },
  ],
  [
    "a sync PR no row holds, a sync run beside it",
    "file",
    [clear, sync(500), reviewed, (entry) => void Object.assign(entry, { dismissed: "gate1:file" })],
    "sync",
    "Running",
    { kind: "tab", id: "pulls" },
  ],
  [
    "two cascades, the one whose start it says",
    "file",
    [clear, cascade(500, { createdAt: EARLIER }), cascade(501)],
    "integration",
    "Running",
    { kind: "row", id: "automation:run:501#1" },
  ],
  [
    "a cascade after the newer sync merge, an older one going",
    "file",
    [merged, cascade(500, { createdAt: EARLIER }), cascade(501)],
    "integration",
    "Running",
    { kind: "row", id: "automation:run:501#1" },
  ],
  [
    "a cascade that waits for a person, an older one going",
    "file",
    [clear, cascade(500, { createdAt: EARLIER }), cascade(501, { status: "waiting" })],
    "integration",
    "Running",
    { kind: "tab", id: "pulls" },
  ],
  [
    "a wait, an older cascade going",
    "file",
    [merged, cascade(500, { createdAt: EARLIER }), before],
    "integration",
    "Waiting",
    { kind: "row", id: CASCADE, until: { at: MONITOR, tab: "upstream" } },
  ],
  [
    "a wait whose row has gone, an older cascade going",
    "file",
    [merged, cascade(500, { createdAt: EARLIER }), at(MONITOR)],
    "integration",
    "Waiting",
    { kind: "tab", id: "upstream" },
  ],
  ["auto-merge", "file", [autoMerge], "integration", "Running", { kind: "tab", id: "pulls" }],
  [
    "a wait",
    "file",
    [merged, before],
    "integration",
    "Waiting",
    { kind: "row", id: CASCADE, until: { at: MONITOR, tab: "upstream" } },
  ],
  [
    "a wait whose row has gone",
    "file",
    [merged, at(MONITOR)],
    "integration",
    "Waiting",
    { kind: "tab", id: "upstream" },
  ],
  ["a lane", "file", [lane()], "environment", "In use", { kind: "place", id: "environment" }],
  [
    "an Action row over a sync",
    "search",
    [sync(500)],
    "upstream",
    "Stopped",
    { kind: "row", id: "sync-run:search" },
  ],
])("%s opens from its cell", (_, fork, edits, cell, value, target) => {
  const found = page(fork, ...edits).cell(cell);
  expect([found?.value, found?.target]).toEqual([value, target]);
});

test.each<[what: string, edits: Edit[], sub: unknown]>([
  [
    "the run still going, not the newest",
    [
      clear,
      cascade(500, { createdAt: EARLIER }),
      cascade(501, { status: "completed", conclusion: "success" }),
    ],
    [{ at: EARLIER, as: "age" }],
  ],
  [
    "no run, for a label alone",
    [clear, label, cascade(501, { status: "completed", conclusion: "success" })],
    undefined,
  ],
])("Integration's Running says the start of %s", (_, edits, sub) => {
  const found = page("file", ...edits).cell("integration");
  expect([found?.value, found?.sub]).toEqual(["Running", sub]);
});

test("a lane's triangle opens the page's own gap", () => {
  const { rows, gaps } = page("file", lane(), noResets);
  const [own] = rows.flatMap((row) => row.gaps ?? []);
  expect(own).toEqual({ id: "file:environment", text: "the environment's resets" });
  expect(gaps).toEqual(["file:environment"]);
});

test("a wait says Upstream in its Open column alone", () => {
  const [row] = page("file", merged, before).rows;
  expect([row?.id, row?.opens, row?.tabs]).toEqual([CASCADE, "upstream", undefined]);
});

test.each<[fork: string, edits: Edit[], blocked: number, todo: number]>([
  ["partition", [], 0, 1],
  ["storage", [noResets], 0, 1],
  ["search", [sync(500)], 1, 3],
  ["crs-conversion", [], 1, 1],
  ["file", [sync(500), cascade(501), main(600), lane()], 0, 0],
  ["file", [merged, before], 0, 0],
])("counts no row of %s's Automation", (fork, edits, blocked, todo) => {
  expect(page(fork, ...edits).chips).toEqual([blocked, todo]);
});

test("a re-run beside its failure is in the failure's row alone", () => {
  const { rows, needs } = page("file", redRerunning);
  expect(needs.map(({ id, status }) => [id, ...status.map(({ word }) => word)])).toEqual([
    ["main:file", "failing", "running"],
  ]);
  expect(rows.map(({ id }) => id)).toEqual([TEMPLATE, SYNC]);
});

test("a template PR's checks are its dispatch under way, and nothing is left to dispatch", () => {
  const pr = { number: 912, head: "template-sync/update", base: "main" };
  const checks = check("IN_PROGRESS");
  const { said: rows, cell } = page("search", open({ ...pr, headMarker: HEAD, checks }));
  expect(rows).toEqual([
    "rollout:search | Template 1a4730d, Build | 1 running | at 2026-11-17T00:30:00Z",
    template0,
  ]);
  expect(cell("template")?.target).toEqual({ kind: "row", id: "rollout:search" });
});

const template =
  (edit: (data: TemplateFacts, entry: Entry) => void): Edit =>
  (entry) => {
    const { data } = entry.facts.template;
    if (!data) throw new Error("No template");
    edit(data, entry);
  };
const templateRead =
  (edit: Partial<ReadRecord> = {}): Edit =>
  ({ reads }) => {
    const read = { source: "Azure/osdu-spi", object: "compare", completeness: complete };
    reads.template = [{ ...read, observedAt: SWEEP_1116_NOW.toISOString(), ...edit }];
  };
const headRead =
  (...github: ReadRecord[]): Edit =>
  ({ reads }) =>
    void Object.assign(reads, { github });
const headFailed = headRead(
  templateRepo({ failure: "HTTP 504", retainedFrom: "2026-11-17T00:52:00Z" }),
);
/** The one change the fleet lacks touches no synced path. */
const unsynced = template(({ files }) => void Object.assign(files ?? {}, { [HEAD]: ["doc/a.md"] }));
const headless: Edit = ({ facts }) => void delete facts.github.data?.repos["Azure/osdu-spi"]?.head;
const putAway: Edit = (entry) => void Object.assign(entry, { dismissed: "rollout" });
const templatePr = open({
  number: 912,
  head: "template-sync/update",
  base: "main",
  headMarker: HEAD,
  reviewDecision: "REVIEW_REQUIRED",
});
const pullsCut: Edit = ({ github }) =>
  void Object.assign(github, { openPrs: github.prs.length + 1 });

const dispatches = ({ overview }: ReturnType<typeof page>["views"][number]) =>
  overview.sections
    .flatMap(({ rows }) => rows)
    .filter(({ id }) => id.startsWith("automation:"))
    .flatMap(({ status, gaps = [] }) =>
      status
        .filter(({ word }) => word === "to dispatch")
        .map(({ count: { n, atLeast } }) => ({
          row: "scheduled",
          n,
          atLeast,
          gaps: gaps.map(({ text }) => ` △ ${text}`).join(""),
        })),
    );
test.each<[what: string, fork: string, edits: Edit[], row: string, cell: string, today: string]>([
  ["reach no fork", "search", [unsynced], "scheduled 0+ △ search's template", "?", "not read"],
  [
    "reach no fork, every fork behind",
    "file",
    [
      unsynced,
      ({ facts }) => {
        for (const repo of Object.values(facts.github.data?.repos ?? {}))
          if (repo.marker) repo.marker = BEHIND;
      },
    ],
    "scheduled 0+ △ file's template",
    "?",
    "not read",
  ],
  [
    "have files not read",
    "search",
    [template((data) => void delete data.files)],
    "scheduled 0+ △ search's template",
    "?",
    "not read",
  ],
  [
    "have files not read, put away",
    "search",
    [template((data) => void delete data.files), putAway],
    "scheduled 0+ △ search's template",
    "?",
    "not read",
  ],
  ["are to dispatch", "search", [], "", "To dispatch", "7"],
  ["are to dispatch, put away", "search", [putAway], "scheduled 1", "0", "7"],
  [
    "are to dispatch, put away beside cut pull requests",
    "search",
    [putAway, pullsCut],
    "scheduled 0+ △ what search has to dispatch",
    "?",
    "6",
  ],
  [
    "are not started",
    "search",
    [(entry) => void entry.runs.template.unshift(run(entry, 700, "Sync Template"))],
    "scheduled 0",
    "0",
    "6",
  ],
  ["are merged", "file", [], "scheduled 0", "0", "7"],
  [
    "are not read on the fork",
    "search",
    [({ github }) => void Object.assign(github, { marker: "abc" })],
    "scheduled 0+ △ search's template",
    "?",
    "6",
  ],
  [
    "have no head to compare with",
    "search",
    [headless, template((data) => void Object.assign(data, { compares: {} }))],
    "scheduled 0+ △ search's template",
    "?",
    "not read",
  ],
  [
    "have no head beside kept compares",
    "search",
    [headless],
    "scheduled 0+ △ search's template",
    "?",
    "not read",
  ],
  [
    "were not read",
    "search",
    [unsynced, templateRead({ failure: "HTTP 504" })],
    "scheduled 0+ △ search's template",
    "?",
    "not read",
  ],
  [
    "were not read, merged before",
    "file",
    [templateRead({ failure: "HTTP 504" })],
    "scheduled 0+ △ file's template",
    "?",
    "not read",
  ],
  ["are in an open pull request", "search", [templatePr], "scheduled 0", "To review", "6"],
  [
    "reach no fork up to a head kept from before",
    "search",
    [unsynced, headFailed],
    "scheduled 0+ △ search's template",
    "?",
    "not read",
  ],
  [
    "reach no fork up to a head kept beside a deferred read",
    "search",
    [unsynced, headRead(templateRepo(), templateRepo({ object: "github", failure: "deferred" }))],
    "scheduled 0+ △ search's template",
    "?",
    "not read",
  ],
  [
    "reach no fork up to a head with no read",
    "search",
    [unsynced, headRead()],
    "scheduled 0+ △ search's template",
    "?",
    "not read",
  ],
  [
    "reach no fork up to a head its whole area read",
    "search",
    [unsynced, headRead(templateRepo({ object: "github" }))],
    "scheduled 0+ △ search's template",
    "?",
    "not read",
  ],
  [
    "are to dispatch, put away, up to a head kept from before",
    "search",
    [putAway, headFailed],
    "scheduled 0+ △ search's template",
    "?",
    "not read",
  ],
  [
    "are merged up to a head kept from before",
    "file",
    [headFailed],
    "scheduled 0+ △ file's template",
    "?",
    "not read",
  ],
  [
    "are not started up to a head kept from before",
    "search",
    [(entry) => void entry.runs.template.unshift(run(entry, 700, "Sync Template")), headFailed],
    "scheduled 0+ △ search's template",
    "?",
    "not read",
  ],
  [
    "are in an open pull request beside a head kept from before",
    "search",
    [templatePr, headFailed],
    "scheduled 0",
    "?",
    "not read",
  ],
  [
    "are nothing new at a head read, its compare cached",
    "file",
    [unsynced, templateRead({ observedAt: "2026-11-16T22:57:55.212Z" })],
    "scheduled 0+ △ file's template",
    "?",
    "not read",
  ],
  [
    "are in a pull request of a cut list",
    "search",
    [templatePr, pullsCut],
    "scheduled 0+ △ what search has to dispatch",
    "To review",
    "6",
  ],
])("a template whose changes %s", (_, fork, edits, row, cell, today) => {
  const found = page(fork, templateRead(), ...edits);
  const said = dispatches(found.view).map(
    ({ row, n, atLeast, gaps }) => `${row} ${n}${atLeast ? "+" : ""}${gaps}`,
  );
  expect([said, found.cell("template")?.value, String(found.today ?? "not read")]).toEqual([
    row ? [row] : [],
    cell,
    today,
  ]);
  const all = found.views.flatMap(dispatches);
  const active = found.views
    .flatMap(({ overview }) => overview.sections.flatMap(({ rows }) => rows))
    .filter(({ id }) => id.startsWith("rollout:"))
    .reduce((sum, { status: [pair] }) => sum + (pair?.count.n ?? 0), 0);
  const proven = all.reduce((sum, { n }) => sum + n, 0);
  const unproven = all.filter(({ atLeast }) => atLeast).length;
  if (found.today === undefined) expect([proven, unproven > 0]).toEqual([0, true]);
  else {
    expect(proven).toBeLessThanOrEqual(found.today);
    expect(proven + unproven + active).toBeGreaterThanOrEqual(found.today);
  }
});

/** The range that merged, its compare read whole unless edited. */
const ranged =
  (edit: Partial<ReadRecord> = {}): Edit =>
  ({ github, facts, fork, repo, reads, url }) => {
    const [latest] = github.pastPrs ?? [];
    const range = { pr: 901, fromSha: "aaaaaaa", toSha: "bbbbbbb" };
    if (!latest || !facts.upstream.data?.[fork]) throw new Error("No merged sync");
    github.pastPrs = [
      { ...latest, title: `Sync with upstream ${range.toSha}` },
      {
        ...{ ...latest, number: 900, url: `${url}/pull/900` },
        ...{ title: `Sync with upstream ${range.fromSha}`, mergedAt: "2026-11-14T00:20:00Z" },
      },
    ];
    github.upstreamSha = { sha: range.toSha, at: MERGED };
    const commits = [1, 2].map((id) => ({ sha: `c${id}`, title: "Fix", at: MERGED, url }));
    facts.upstream.data[fork].syncRange = { ...range, commits };
    const { upstream = "" } = sweep1116Context.fleet.forks.find(({ id }) => id === fork) ?? {};
    const observedAt = SWEEP_1116_NOW.toISOString();
    const record = { observedAt, completeness: complete };
    reads.github = [{ ...record, source: "github", object: repo }, templateRepo()];
    const object = `projects/${encodeURIComponent(upstream)}/repository/compare?from=${range.fromSha}&to=${range.toSha}`;
    reads.upstream = [
      { ...record, source: upstream, object: "repository/branches/master" },
      { ...record, source: "sync-range", object, ...edit },
    ];
  };

test.each<[what: string, edits: Edit[], said: string]>([
  ["read whole", [ranged()], "2 commits"],
  [
    "cut",
    [ranged({ completeness: { kind: "cut", read: 2, total: 9, reason: "cut" } })],
    "Cascade Integration",
  ],
  ["failed", [ranged({ failure: "HTTP 504" })], "Cascade Integration"],
  [
    "of another sync",
    [
      ranged(),
      ({ facts, fork }) =>
        void Object.assign(facts.upstream.data?.[fork]?.syncRange ?? {}, { pr: 899 }),
    ],
    "Cascade Integration",
  ],
  ["not read", [], "Cascade Integration"],
])("a wait whose range was %s", (_, edits, what) => {
  const [row] = page("file", merged, ...edits, before).rows;
  expect([row?.id, row?.what]).toEqual([CASCADE, what]);
});

test("an id of a run and of an issue are two rows, and an Action row's id is never an Automation row's", () => {
  const { rows, needs } = page("file", clear, tracking("cascade-active"), sync(902), redRerunning);
  expect(rows.map(({ id }) => id)).toEqual([
    "automation:run:902#1",
    "automation:cascade-active:902",
    TEMPLATE,
    SYNC,
  ]);
  expect(needs.map(({ id }) => id)).toEqual(["main:file"]);
});
