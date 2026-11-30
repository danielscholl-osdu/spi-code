// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, test } from "vitest";
import type { ServiceRow, ServiceSection } from "../src/brief/service/contract.js";
import type { ViewInput } from "../src/brief/service/index.js";
import { runsPage } from "../src/brief/service/runs.js";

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
