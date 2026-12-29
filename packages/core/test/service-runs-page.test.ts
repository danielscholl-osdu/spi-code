// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow, ServiceSection } from "@spi-code/contracts";
import { expect, test } from "vitest";
import type { ViewInput } from "../src/brief/service/index.js";
import { runsPage } from "../src/brief/service/runs.js";
import type { ServiceRun, ServiceRunsFact } from "../src/service-runs.js";

const run = {
  id: 205,
  attempt: 1,
  name: "Validation",
  status: "completed",
  conclusion: "failure",
  url: "https://github.com/Azure/osdu-spi-search/actions/runs/205",
};
const input = {
  fork: "search",
  now: new Date("2026-11-17T01:00:00Z"),
  queue: [],
  evidence: { held: { runs: {} } },
  line: { mainRed: { run, jobs: [], rerun: {} } },
} as unknown as ViewInput;

test.each<[ServiceSection["id"], object]>([
  ["blocked", { blocked: 1, other: 0, atLeast: true }],
  ["waiting", { blocked: 0, other: 1, atLeast: true }],
])("counts a Main in %s whose workflow is unknown in its own tone", (id, chip) => {
  const row: ServiceRow = {
    id: "main:search",
    icon: "branch",
    part: "Main",
    what: "Validation failed",
    status: [{ count: { n: 1, atLeast: false }, word: "failing" }],
  };
  const page = runsPage(input, undefined, false, [{ id, label: "To do", rows: [row] }]);
  expect(page.chip).toEqual(chip);
  expect(page.sections[0]?.rows[0]?.tone).toBe(id === "blocked" ? "bad" : undefined);
});

const CASCADE = ".github/workflows/cascade.yml";
const at = "2026-11-17T00:52:00Z";
const older = "2026-11-16T22:00:00Z";
const cascade: ServiceRun = {
  id: 301,
  workflowId: 3,
  name: "Cascade Integration",
  path: `${CASCADE}@main`,
  branch: "main",
  event: "workflow_dispatch",
  attempt: 1,
  status: "completed",
  conclusion: "failure",
  createdAt: "2026-11-17T00:10:28Z",
  url: "https://github.com/Azure/osdu-spi-search/actions/runs/301",
};
const issueUrl = (number: number) => `https://github.com/Azure/osdu-spi-search/issues/${number}`;
const CONFLICT = "conflict:search:86";
const STOP = "cascade:search";
const queue = [
  { id: CONFLICT, kind: "conflict", url: issueUrl(86) },
  { id: "conflict:search:85", kind: "conflict", url: issueUrl(85) },
  { id: STOP, kind: "cascade", url: issueUrl(87) },
  { id: "cascade-missed:search", kind: "cascade-missed", url: issueUrl(88) },
  { id: "halt:search", kind: "halt", url: issueUrl(86) },
];
const LABELS: Record<number, string[]> = {
  85: ["conflict"],
  86: ["conflict", "cascade-blocked"],
  87: ["upstream-sync", "cascade-failed"],
  88: ["upstream-sync", "cascade-failed"],
};

type Cascade = {
  blocked?: string[];
  section?: ServiceSection["id"];
  held?: string;
  labels?: Record<number, string[]>;
  issuesUnread?: true;
  run?: Partial<ServiceRun>;
  path?: string;
  passed?: true;
  stale?: true;
  /** The workflow's own list was not read; the recent page may show the failure. */
  unread?: "on page" | "off page";
};

function cascadePage(state: Cascade, withRows = true) {
  const { blocked = [CONFLICT], section = "blocked", held, labels = LABELS } = state;
  const run = { ...cascade, ...state.run };
  const read = { observedAt: at, completeness: { kind: "complete" } };
  const fact = {
    history: {
      cut: false,
      runs: state.unread === "off page" ? [] : [run],
      failures: state.passed
        ? []
        : [{ run, job: "Cascade to Integration", step: "Merge upstream" }],
      workflows: [
        {
          id: 3,
          name: cascade.name,
          path: state.path ?? CASCADE,
          state: "active",
          scope: "main",
          lastReadAt: state.unread ? older : at,
          ...(state.unread ? { unread: true } : {}),
          wholeSince: "2026-11-01T00:00:00Z",
          result: run,
        },
      ],
    },
    read,
    jobs: [],
    workflowReads: [{ ...read, object: "o/actions/workflows?per_page=100" }],
  } as unknown as ServiceRunsFact;
  const own = {
    ...input,
    queue,
    line: {},
    requests: {
      issues: {
        read: !state.issuesUnread,
        rows: Object.entries(labels).map(([number, names]) => ({
          url: issueUrl(Number(number)),
          issue: { labels: names },
        })),
      },
    },
  } as unknown as ViewInput;
  const rows = blocked.map(
    (id): ServiceRow => ({
      id,
      item: id,
      icon: "merge",
      part: "Integration",
      tone: "bad",
      what: `${id} on Overview`,
      status: [{ count: { n: 1, atLeast: false }, word: "failed" }],
      ...(held === id ? { held: true } : {}),
    }),
  );
  return runsPage(own, fact, !!state.stale, withRows ? [{ id: section, label: "", rows }] : []);
}
const drawn = ({ sections }: ReturnType<typeof runsPage>) =>
  sections.flatMap(({ rows, held = [] }) => [...rows, ...held.flatMap((group) => group.rows)]);

test.each<[string, Cascade, string]>([
  ["its conflict", {}, CONFLICT],
  ["the cascade's stop", { blocked: [STOP] }, STOP],
  [
    "the first of two in Blocked's order",
    { blocked: ["conflict:search:85", CONFLICT] },
    "conflict:search:85",
  ],
  ["the second when the first is held", { blocked: [STOP, CONFLICT], held: STOP }, CONFLICT],
  [
    "a stop labelled before a later attempt, its start not read",
    { blocked: [STOP], run: { attempt: 2 } },
    STOP,
  ],
  ["a conflict opened before a later run", { run: { createdAt: at } }, CONFLICT],
])("gives a failed cascade the row of %s", (_, state, id) => {
  const page = cascadePage(state);
  expect(page.chip).toEqual({ blocked: 1, other: 0, atLeast: false });
  expect(page.sections[0]?.id).toBe("blocked");
  const [failed, strip, ...more] = drawn(page);
  expect(more).toEqual([]);
  expect(failed).toMatchObject({
    id,
    item: id,
    tone: "bad",
    what: `${id} on Overview`,
    notes: [{ text: "Cascade to Integration · Merge upstream" }],
    tabs: ["overview"],
    link: { kind: "run", url: `${cascade.url}/attempts/${state.run?.attempt ?? 1}` },
    groups: [{ id: "jobs", tone: "bad" }],
  });
  expect(strip).toMatchObject({ id: "workflow:3", tone: "bad", states: [{ text: "Failed" }] });
  expect(strip?.link?.url).toBe(failed?.link?.url);
});

test.each<[string, Cascade]>([
  ["the Blocked row is held", { held: CONFLICT }],
  ["Today has it in To do", { section: "waiting" }],
  ["the conflict's issue is kept from an older list", { issuesUnread: true }],
  ["the stop's issue is kept from an older list", { blocked: [STOP], issuesUnread: true }],
  ["this sweep's list no longer has the issue", { labels: { 85: ["conflict"] } }],
  ["this sweep's list has the conflict without its label", { labels: { 86: ["human-required"] } }],
  [
    "this sweep's list has the stop without its label",
    { blocked: [STOP], labels: { 87: ["upstream-sync", "validated"] } },
  ],
  ["the cascade has not started", { blocked: ["cascade-missed:search"] }],
  ["the row is a halt", { blocked: ["halt:search"] }],
  ["the run was on another branch", { run: { branch: "fork_integration" } }],
  ["the run was a pull request's", { run: { event: "pull_request" } }],
  ["the workflow is another", { path: ".github/workflows/validate.yml" }],
  ["no failure stands", { passed: true }],
  ["all runs are kept", { stale: true }],
  ["the failure is kept by its own list", { unread: "off page" }],
])("changes nothing when %s", (_, state) => {
  const page = cascadePage(state);
  expect(page).toEqual(cascadePage(state, false));
  expect(drawn(page).filter(({ tone }) => tone === "bad")).toEqual([]);
});

test("gives a held strip no tone beside a failure the recent page proves", () => {
  const [failed, strip] = drawn(cascadePage({ unread: "on page" }));
  expect([failed?.id, failed?.tone]).toEqual([CONFLICT, "bad"]);
  expect([strip?.id, strip?.held, strip?.tone]).toEqual(["workflow:3", true, undefined]);
});
