// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceIssue, ServicePull, ServiceRow, ViewSnapshot } from "@spi-code/contracts";
import { countText } from "../today/counts.js";
import type { TabSectionData } from "./TabSection.js";
import type { ServiceTab, TabChip, TabProps } from "./tabs.js";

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
  const rows = [
    ...saved.pulls.rows.map((row) => ({ open: row.state === "open", row: savedRow("pulls", row) })),
    ...saved.issues.rows.map((row) => ({
      open: row.state === "open",
      row: savedRow("issues", row),
    })),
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

export function workChips(props: ServiceProps): TabChip[] {
  const chip = workPage(props)?.chip;
  if (!chip) return [];
  const { blocked, todo, open } = chip;
  if (blocked.n || todo.n)
    return [
      { tone: "bad" as const, pair: blocked, word: "blocked" },
      { tone: "warn" as const, pair: todo, word: "to do" },
    ]
      .filter(({ pair }) => pair.n)
      .map(({ pair, ...chip }) => ({ ...chip, figure: countText(pair), bare: true }));
  return open.n ? [{ figure: countText(open), word: "open", bare: true }] : [];
}

/** The tab bar's figure where it stands alone, as in Find; null when nothing proves one. */
export function workCount(props: ServiceProps): number | string | null {
  const chip = workPage(props)?.chip;
  if (!chip) return null;
  const { blocked, todo, open } = chip;
  const acts = blocked.n + todo.n;
  const { n, atLeast } = acts ? { n: acts, atLeast: blocked.atLeast || todo.atLeast } : open;
  if (atLeast) return n ? `${n}+` : null;
  return n;
}

export function workPartial(props: Parameters<NonNullable<ServiceTab["partial"]>>[0]): boolean {
  const chip = workPage(props)?.chip;
  if (!chip) return true;
  const { blocked, todo, open } = chip;
  return blocked.n + todo.n ? blocked.atLeast || todo.atLeast : open.atLeast;
}
