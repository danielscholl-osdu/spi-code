// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow, ServiceView, ViewSnapshot } from "@spi-code/contracts";
import { redMainCell } from "./smoke-red-main.js";

export const RUNS_ROUTE = "service/search/runs";
export const RUNS_FAILURE = ".service-page[aria-label=search] .service-runs [data-section=blocked]";

type Bars = NonNullable<ServiceRow["bars"]>;
type State = Bars[number]["state"];
const RESULTS = { passed: "success", failed: "failure", running: "running", other: "skipped" };
const RUNS = "https://github.com/Azure/osdu-spi-search/actions/runs";

function failed(
  row: Pick<ServiceRow, "id" | "icon" | "part" | "what">,
  notes: string,
  run: number,
) {
  return {
    ...row,
    notes: [{ text: notes }],
    status: [{ count: { n: 1, atLeast: false }, word: "failed" }],
    link: { label: "Run", url: `${RUNS}/${run}/attempts/1`, kind: "run" as const },
    groups: [
      {
        id: "jobs",
        label: "Failed job",
        items: [{ id: "job", title: row.what, detail: "Attempt 1" }],
      },
    ],
  };
}

function runsPage(sweptAt: string): NonNullable<ServiceView["runs"]> {
  const before = (hours: number) => new Date(Date.parse(sweptAt) - hours * 3_600_000).toISOString();
  function workflow(
    id: number,
    icon: ServiceRow["icon"],
    part: string,
    states: readonly State[],
    rest: Partial<ServiceRow>,
  ): ServiceRow {
    const bars: Bars = states.map((state, at) => ({
      id: `${id * 100 + at}#1`,
      state,
      result: RESULTS[state],
      at: before((states.length - at) * 8),
      attempt: 1,
      on: rest.notes?.[0]?.text?.includes("PR #112") ? "PR #112" : "main",
      url: `${RUNS}/${id * 100 + at}/attempts/1`,
    }));
    const live = bars.find(({ state }) => state === "running");
    const named = bars.filter(({ state }) => state === "passed" || state === "failed").at(-1);
    const link = (label: string, url: string) => ({ label, url, kind: "run" as const });
    return {
      ...{ id: `workflow:${id}`, icon, part, what: "", status: [], bars },
      states: [
        ...(named
          ? [{ text: named.state === "failed" ? "Failed" : "Passed", tone: "quiet" as const }]
          : []),
        ...(live ? [{ text: "Running", tone: "work" as const, mark: "run" as const }] : []),
      ],
      ...(named ? { link: link("Run", named.url) } : {}),
      ...(live ? { live: link("Live run", live.url) } : {}),
      ...rest,
    };
  }
  const main = failed(
    { id: "main:search", icon: "branch", part: "Validation", what: "Environment timeout" },
    "Deploy and Test · Prove",
    204,
  );
  const sync = failed(
    { id: "run:103#1", icon: "upstream", part: "Sync Upstream", what: "Update upstream branch" },
    "Sync upstream",
    103,
  );
  const cascade = failed(
    { id: "run:301#1", icon: "merge", part: "Cascade Integration", what: "Merge into main" },
    "Cascade",
    301,
  );
  return {
    chip: { blocked: 1, other: 1, atLeast: true },
    sections: [
      {
        id: "blocked",
        label: "Failed",
        rows: [
          {
            ...main,
            tone: "bad",
            status: [{ count: { n: 1, atLeast: false }, word: "failing" }],
            link: { ...main.link, label: "Attempt 1" },
            tabs: ["overview"],
            item: main.id,
            at: before(16),
          },
          { ...cascade, at: before(8) },
        ],
        held: [
          {
            text: "Runs not read",
            at: before(8),
            rows: [{ ...sync, held: true, at: before(8) }],
          },
        ],
      },
      {
        id: "workflows",
        label: "Workflows",
        window: "13d",
        rows: [
          workflow(
            2,
            "branch",
            "Validation",
            ["passed", "passed", "other", "passed", "failed", "running"],
            {
              tone: "bad",
              notes: [{ text: "running on main for", at: before(8), as: "age" }],
              at: before(16),
            },
          ),
          workflow(3, "merge", "Cascade Integration", ["passed", "failed"], {
            at: before(8),
          }),
          workflow(4, "shield", "CodeQL Analysis", ["running"], {
            tone: "work",
            notes: [{ text: "running on PR #112 for", at: before(8), as: "age" }],
            gaps: [{ id: "4", text: "CodeQL Analysis" }],
          }),
        ],
        held: [
          {
            text: "Runs not read",
            at: before(8),
            rows: [
              workflow(1, "upstream", "Sync Upstream", ["passed", "passed", "passed", "failed"], {
                gaps: [{ id: "1", text: "Sync Upstream" }],
                held: true,
                at: before(8),
              }),
            ],
          },
        ],
      },
    ],
  };
}

export function withSmokeServiceRuns(snapshot: ViewSnapshot): ViewSnapshot {
  return {
    ...snapshot,
    services: snapshot.services?.map((service) =>
      service.service === "search"
        ? {
            ...service,
            ...(service.view
              ? {
                  view: {
                    ...redMainCell(service.view, "main:search"),
                    runs: runsPage(snapshot.sweptAt),
                  },
                }
              : {}),
            ...(service.home
              ? {
                  home: {
                    ...service.home,
                    stations: service.home.stations.map((station) =>
                      station.id === "main"
                        ? { ...station, state: "stopped" as const, word: "Red" }
                        : station,
                    ),
                  },
                }
              : {}),
          }
        : service,
    ),
  };
}
