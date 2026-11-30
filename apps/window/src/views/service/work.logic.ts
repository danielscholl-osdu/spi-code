// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceIssue, ServicePull, ServiceRow, ViewSnapshot } from "@spi-code/contracts";
import { countText } from "../today/counts.js";
import type { TabSectionData } from "./TabSection.js";
import type { TabFigures, TabProps } from "./tabs.js";

type WorkPage = {
  /** Absent on a sweep saved before core gave the tab. */
  chip?: NonNullable<NonNullable<TabProps["view"]>["work"]>["chip"];
  sections: readonly TabSectionData[];
};
type ServiceProps = Pick<TabProps, "snapshot" | "id">;

const serviceOf = (snapshot: ViewSnapshot, id: string) =>
  snapshot.services?.find(({ service }) => service === id);
export const serviceWorkOf = (snapshot: ViewSnapshot, id: string) => serviceOf(snapshot, id)?.work;

const UNKNOWN = "what this saved sweep covered";
/** Overview's sections on a view saved before core gave them. */
export const SAVED_AFTER: readonly TabSectionData[] = [
  { id: "can-wait", label: "Backlog", gap: UNKNOWN, rows: [] },
  { id: "history", label: "Activity", gap: UNKNOWN, rows: [] },
];

function savedRow(tab: "pulls" | "issues", row: ServicePull | ServiceIssue): ServiceRow {
  const pull = tab === "pulls";
  const at = row.state === "open" ? row.createdAt : "head" in row ? row.finishedAt : row.closedAt;
  const items = [
    { id: "author", lead: "Author", title: row.author ?? "not read" },
    ...("head" in row
      ? [{ id: "branch", lead: "Branch", title: `${row.head} into ${row.base}` }]
      : row.labels.length
        ? [{ id: "labels", lead: "Labels", title: row.labels.join(", ") }]
        : []),
  ];
  return {
    id: `${tab}:${row.number}`,
    icon: pull ? "pr" : "messageCircle",
    part: pull ? "Pull request" : "Issue",
    what: row.title,
    status: [{ count: { n: 1, atLeast: false }, word: row.state }],
    link: pull
      ? { kind: "pr", label: `PR #${row.number}`, url: row.url }
      : { kind: "issue", label: `Issue #${row.number}`, url: row.url },
    ...(at ? { at } : {}),
    ...(pull && row.state === "open" ? {} : { groups: [{ id: "request", items }] }),
  };
}

/** A fork's PRs and issues, from core's page or a saved sweep's older lists; null when it holds neither. */
export function workPage({ snapshot, id }: ServiceProps): WorkPage | null {
  const service = serviceOf(snapshot, id);
  if (service?.view?.work) return service.view.work;
  const saved = service?.work;
  if (!saved) return null;
  const pulls = new Set(saved.pulls.rows.map(({ url }) => url));
  const riding = saved.issues.rows.filter(({ tracks }) => tracks && pulls.has(tracks.url));
  const rows = [
    ...saved.pulls.rows.map((pull) => {
      const ids = riding.flatMap(({ number, tracks }) =>
        tracks?.url === pull.url ? [`issues:${number}`] : [],
      );
      const row = savedRow("pulls", pull);
      return { open: pull.state === "open", row: ids.length ? { ...row, ids } : row };
    }),
    ...saved.issues.rows
      .filter((row) => !riding.includes(row))
      .map((row) => ({ open: row.state === "open", row: savedRow("issues", row) })),
  ];
  const of = (open: boolean) => rows.filter((entry) => entry.open === open).map(({ row }) => row);
  return {
    sections: [
      { id: "can-wait", label: "Backlog", gap: UNKNOWN, rows: of(true) },
      { id: "history", label: "Activity", gap: UNKNOWN, rows: of(false) },
    ],
  };
}

type Request = { row: ServiceRow; route: { tab: string; row: string } };
/** The open requests the panel draws, each with the route that opens it. */
export function openRequests(props: ServiceProps): Request[] {
  return (workPage(props)?.sections ?? [])
    .filter(({ id }) => id !== "history")
    .flatMap(({ rows, held = [] }) => [...rows, ...held.flatMap((group) => group.rows)])
    .flatMap((row) => {
      const [, tab, number] =
        [row.id, ...(row.ids ?? [])]
          .map((own) => /^(pulls|issues):(\d+)$/.exec(own))
          .find((found) => found) ?? [];
      return tab && number ? [{ row, route: { tab, row: number } }] : [];
    });
}

/** The tab's figures, as the tab bar and Find both print them. */
export function workFigures(props: ServiceProps): TabFigures {
  const chip = workPage(props)?.chip;
  if (!chip) return { chips: [], partial: true };
  const { blocked, todo, open } = chip;
  const acts = [
    { tone: "bad" as const, pair: blocked, word: "blocked" },
    { tone: "warn" as const, pair: todo, word: "to do" },
  ];
  const shown = acts.some(({ pair }) => pair.n) ? acts : [{ pair: open, word: "open" }];
  return {
    chips: shown
      .filter(({ pair }) => pair.n)
      .map(({ pair, ...chip }) => ({ ...chip, figure: countText(pair), bare: true as const })),
    partial: shown.some(({ pair }) => pair.atLeast),
  };
}
