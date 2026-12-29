// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow, ServiceView } from "@spi-code/contracts";
import { todayFleet } from "../src/brief/fleet";
import { buildBriefing, serviceViews } from "../src/brief/index";
import { type TodayLine, todayLines } from "../src/brief/lines";
import { forkReads, serviceHome } from "../src/brief/service-home";
import { todaySummary } from "../src/brief/today-summary";
import type { CoreContext } from "../src/context";
import type { Facts } from "../src/facts";
import { buildModel } from "../src/model/index";
import type { SweepReads } from "../src/sweep/index";

/** Every fork's page of one sweep, projected as the host does. */
export function servicePages(
  facts: Facts,
  reads: SweepReads,
  now: Date,
  context: CoreContext,
  put?: string,
  amend: (lines: TodayLine[]) => TodayLine[] = (lines) => lines,
) {
  const all = buildModel(facts, now, { dismissed: [], reads }, context);
  const items = all.queue.items.filter(({ id }) => id === put);
  const dismissed = items.map((item) => ({ id: item.id, fingerprint: item.fingerprint ?? "" }));
  const model = items.length ? buildModel(facts, now, { dismissed, reads }, context) : all;
  const briefing = buildBriefing(model, { state: "clear", problems: [] }, now, context);
  const focus = [...briefing.focus, ...briefing.rest];
  const lines = amend(todayLines(model, focus, now, context, { facts, reads }));
  const summary = { model, facts, reads, items: focus, lines, since: undefined, now, context };
  const { canWait, causes } = todaySummary(summary);
  const versions: [] = [];
  const homes = serviceHome({ ...summary, canWait, versions });
  const services = [...homes].map(([service, home]) => ({ service, home }));
  const { environment, nextSyncAt } = briefing;
  const fleet = todayFleet(services, environment, nextSyncAt, causes, lines, {
    upstream: model.upstream.forks,
    deployments: model.forkDeployments,
    sources: model.lines.map((line) => ({
      service: line.fork.id,
      ...forkReads(facts, reads, line),
    })),
    rollout: model.rollout,
    template: model.template,
    templateReads: reads.template,
    stack: model.stack,
  });
  const { moving } = todaySummary({ ...summary, fleet });
  const views = serviceViews({ ...summary, homes, fleet, environment, moving, causes });
  return { views, causes, homes, lines, fleet };
}

export type PageSection = NonNullable<ServiceView["work"]>["sections"][number];
const n = ({ n: count, atLeast }: { n: number; atLeast: boolean }) =>
  `${count}${atLeast ? "+" : ""}`;
const pairs = (row: ServiceRow) =>
  row.status.map(({ count, word }) => `${n(count)} ${word}`).join(", ");
/** A row as one line: id, notes, Status, then what it folds. */
function said(row: ServiceRow): string[] {
  const notes = (row.notes ?? []).map(({ text }) => text).join(" · ");
  const gaps = (row.gaps ?? []).map(({ text }) => `△ ${text}`).join(" ");
  const line = [`${row.held ? "~" : ""}${row.id}`, notes, pairs(row), gaps]
    .filter(Boolean)
    .join(" | ");
  return [
    line,
    ...(row.fold ?? []).map(
      ({ label, rows }) =>
        `  ${label ? `${label}: ` : ""}${rows.length > 12 ? `${rows.length} rows` : rows.map(({ id }) => id.split(":")[1]).join(" ")}`,
    ),
  ];
}
export const sectionLines = ({ label, window, gap, rows, held = [] }: PageSection) => [
  `${label}${window ? ` ${window}` : ""}${gap ? ` △ ${gap}` : ""}`,
  ...rows.flatMap(said).map((line) => `  ${line}`),
  ...held.flatMap((band) => [
    `  ${band.text} ${band.at?.slice(11, 16)}`,
    ...band.rows.flatMap(said).map((line) => `  ${line}`),
  ]),
];
/** PRs and issues as the window prints it: its figures, then its sections. */
export function tabLines(view: ServiceView, ...only: string[]): string[] {
  if (!view.work) throw new Error("No work");
  const { chip, sections } = view.work;
  return [
    `${n(chip.blocked)} blocked, ${n(chip.todo)} to do, ${n(chip.open)} open`,
    ...sections.filter(({ label }) => !only.length || only.includes(label)).flatMap(sectionLines),
  ];
}

const MARKS = { cross: "✕ ", tick: "✓ ", run: "◐ " };
/** Status and the grey line as the window prints them: words where a row has them, a colour other than grey in brackets. */
function worded({ id, held, states, notes = [], ...row }: ServiceRow): string {
  const status = states
    ?.map(({ text, tone, mark }) =>
      [`${mark ? MARKS[mark] : ""}${text}`, ...(tone === "quiet" ? [] : [`(${tone})`])].join(" "),
    )
    .join(", ");
  return [
    `${held ? "~" : ""}${id}`,
    status ?? pairs({ id, ...row }),
    ...notes.map(({ text, at }) => text ?? at),
    ...(row.gaps ?? []).map(({ text }) => `△ ${text}`),
  ].join(" | ");
}
/** A tab's sections in words, a fold's members under their row. */
export const wordLines = (
  sections: readonly (Pick<PageSection, "label" | "rows"> & { held?: unknown })[] = [],
): string[] =>
  sections.flatMap(({ label, rows, held }) => [
    label,
    ...[
      ...rows,
      ...(Array.isArray(held)
        ? (held as { rows: ServiceRow[] }[]).flatMap((band) => band.rows)
        : []),
    ].flatMap((row) => [
      `  ${worded(row)}`,
      ...(row.fold ?? []).flatMap((group) => group.rows.map((child) => `    ${worded(child)}`)),
    ]),
  ]);
