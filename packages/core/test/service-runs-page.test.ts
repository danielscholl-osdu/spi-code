// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, test } from "vitest";
import type { ServiceRow, ServiceSection } from "../src/brief/service/contract.js";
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

const cascade: ServiceRun = {
  id: 301,
  workflowId: 3,
  name: "Cascade Integration",
  path: ".github/workflows/cascade.yml@main",
  branch: "main",
  event: "workflow_dispatch",
  attempt: 1,
  status: "completed",
  conclusion: "failure",
  createdAt: "2026-11-17T00:10:28Z",
  startedAt: "2026-11-17T00:10:28Z",
  updatedAt: "2026-11-17T00:10:58Z",
  url: "https://github.com/Azure/osdu-spi-search/actions/runs/301",
};
const observedAt = "2026-11-17T00:52:00Z";
const CONFLICT = "conflict:search:86";
const inside = "2026-11-17T00:10:41Z";
const label = { labels: ["cascade-failed"], opened: "2026-11-16T00:00:00Z" };

type Stop = {
  id?: string;
  issue?: string;
  labels?: string[];
  opened?: string;
  updated?: string;
  held?: true;
  run?: Partial<ServiceRun>;
  stale?: true;
  section?: ServiceSection["id"];
};
const STOP = "cascade:search";
test.each<[string, Stop, "bad" | undefined]>([
  ["a conflict opened during the run", {}, "bad"],
  ["a conflict opened before the run", { issue: "2026-11-17T00:10:27Z" }, undefined],
  ["a conflict opened after the run", { issue: "2026-11-17T00:10:59Z" }, undefined],
  ["a Blocked row kept from an older read", { held: true }, undefined],
  ["a conflict Today has in To do", { section: "waiting" }, undefined],
  ["another conflict's row", { id: "conflict:search:85" }, undefined],
  ["another workflow", { run: { path: ".github/workflows/validate.yml" } }, undefined],
  ["a run off main", { run: { branch: "fork_integration" } }, undefined],
  ["a run with no end", { run: { updatedAt: undefined } }, undefined],
  ["a later attempt with no start", { run: { attempt: 2, startedAt: undefined } }, undefined],
  ["runs kept from an older read", { stale: true }, undefined],
  ["a stop labelled since the run began", { id: STOP, ...label, updated: inside }, "bad"],
  ["a stop last updated before it", { id: STOP, ...label, updated: label.opened }, undefined],
  [
    "a stop on a sync opened after it",
    { id: STOP, ...label, opened: observedAt, updated: observedAt },
    undefined,
  ],
  [
    "a validation stop",
    { id: STOP, ...label, labels: ["validation-failed"], updated: inside },
    undefined,
  ],
])("tones a failed cascade for %s", (_, stop, tone) => {
  const { id = CONFLICT, issue = inside, labels = [], opened, updated, held } = stop;
  const run = { ...cascade, ...stop.run };
  const read = { observedAt, completeness: { kind: "complete" } };
  const fact = {
    history: {
      cut: false,
      runs: [run],
      failures: [{ run, job: "Cascade to Integration", step: "Merge upstream" }],
      workflows: [
        {
          id: 3,
          name: cascade.name,
          path: ".github/workflows/cascade.yml",
          state: "active",
          scope: "main",
          lastReadAt: observedAt,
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
    queue: [
      { id, kind: id === STOP ? "cascade" : "conflict" },
      { id: "conflict:search:85", kind: "conflict" },
    ],
    line: {
      conflicts: [{ number: 86, createdAt: issue }],
      cascadeLabels: labels,
      tracking: { createdAt: opened, updatedAt: updated },
    },
  } as unknown as ViewInput;
  const row: ServiceRow = {
    id,
    icon: "merge",
    part: "Integration",
    tone: "bad",
    what: "Merge conflict",
    status: [],
    ...(held ? { held } : {}),
  };
  const page = (rows: ServiceRow[]) =>
    runsPage(own, fact, !!stop.stale, [{ id: stop.section ?? "blocked", label: "", rows }]);
  const rows = page([row]).sections.flatMap((section) => [
    ...section.rows,
    ...(section.held ?? []).flatMap((group) => group.rows),
  ]);
  expect(rows.map((shown) => [shown.id, shown.tone])).toEqual([
    [`run:301#${run.attempt}`, tone],
    ["workflow:3", tone],
  ]);
  expect(rows[0]?.groups?.[0]?.tone).toBe(tone);
  const bare = (value: ReturnType<typeof page>) =>
    JSON.parse(JSON.stringify(value, (key, own) => (key === "tone" ? undefined : own)));
  expect(bare(page([row]))).toEqual(bare(page([])));
});
