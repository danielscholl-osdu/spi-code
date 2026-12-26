// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow, ServiceView, ViewSnapshot } from "@spi-code/contracts";

export const RED_MAIN = {
  what: "Environment timeout",
  path: "Validation · Deploy and Test · Prove",
  next: "Re-run the failed jobs once.",
};

/** The flow's Main cell of a fork whose Main failed. */
export function redMainCell(view: ServiceView, row: string): ServiceView {
  const cells = view.cells.map((cell) =>
    cell.id === "main"
      ? {
          id: cell.id,
          value: "Failing",
          tone: "bad" as const,
          sub: [{ text: "Validation" }],
          target: { kind: "row" as const, id: row },
        }
      : cell,
  );
  return { ...view, cells };
}

const redMainRow = (id: string, run: string): ServiceRow => ({
  id,
  part: "Main",
  icon: "branch",
  tone: "bad",
  what: RED_MAIN.what,
  notes: [{ text: RED_MAIN.path }],
  next: RED_MAIN.next,
  status: [{ count: { n: 1, atLeast: false }, word: "failing" }],
  states: [{ text: "Failing", tone: "bad", mark: "cross" }],
  hover: {
    lead: RED_MAIN.next,
    groups: [
      { label: "Failed job", lines: [{ text: "Deploy and Test · Prove", note: "Attempt 1" }] },
    ],
  },
  link: { label: "Attempt 1", url: `${run}/attempts/1`, kind: "run" },
  age: "20m",
  item: id,
  tabs: ["runs"],
  groups: [
    {
      id: "jobs",
      label: "Failed job",
      tone: "bad",
      count: { n: 1, atLeast: false },
      items: [{ id: "job", lead: "Deploy and Test", title: "Prove", detail: "Attempt 1" }],
    },
  ],
});

/** A fork whose Main failed on the environment, as the service page draws it: the first Blocked row and a red cell. */
export function withRedMain(snapshot: ViewSnapshot, service: string): ViewSnapshot {
  const entry = snapshot.services?.find((found) => found.service === service);
  const home = entry?.home;
  if (!home) return snapshot;
  const id = `main:${service}`;
  const run = `https://github.com/Azure/osdu-spi-${service}/actions/runs/18842`;
  if (entry.view) {
    const { chips, overview } = entry.view;
    const blocked = overview.sections.find((section) => section.id === "blocked");
    entry.view = {
      ...redMainCell(entry.view, id),
      chips: { ...chips, blocked: { ...chips.blocked, n: chips.blocked.n + 1 } },
      overview: {
        ...overview,
        sections: [
          {
            id: "blocked",
            label: "Blocked",
            ...blocked,
            rows: [redMainRow(id, run), ...(blocked?.rows ?? [])],
          },
          ...overview.sections.filter((section) => section !== blocked),
        ],
      },
    };
  }
  home.stations = home.stations.map((station) =>
    station.id === "main"
      ? { id: "main", state: "stopped", word: "Red", line: "Validation failed 08:46", row: id }
      : station,
  );
  home.overview.unshift({
    id,
    section: "blocked",
    headline: "Main build failed",
    cause: "Validation failed on main.",
    steps: [],
    links: [
      { label: "Attempt 1", url: `${run}/attempts/1`, kind: "run" },
      {
        label: "Deployments",
        url: `https://github.com/Azure/osdu-spi-${service}/deployments`,
        kind: "deploy",
      },
    ],
    failure: {
      path: "Validation › Deploy and Test › Prove",
      reason: "environment timeout",
      verdict: "Environment",
    },
    evidence: "Lane deploy failed 08:44 in attempt 1",
    jobs: "Failed in attempt 1: Deploy and Test (Prove). Validation Summary repeats it.",
    next: "Re-run the failed jobs once. If it fails again, diagnose.",
  });
  return snapshot;
}
