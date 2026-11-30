// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  UpstreamCount,
  UpstreamFigure,
  UpstreamGap,
  UpstreamRow,
  UpstreamStage,
  ViewSnapshot,
} from "@spi-code/contracts";
import { isShortTitle } from "./security.js";
import { NOT_READ, readState, readStateAt } from "./sweep.js";

const AT = "/upstreamPlace";
export const RADAR_TOOL = "spi_radar";
/** Highest priority first. Each list gives up its last row before the next list is touched. */
const LISTS = [
  "blocked",
  "waiting",
  "open.near",
  "queued.moving",
  "queued.history",
  "open.review",
  "synced.history",
  "open.backlog",
  "byChange",
] as const;

const words = (text?: string, fallback?: string) =>
  text === undefined || text === "" || isShortTitle(text) ? text : fallback;
const names = (values: readonly string[] = []) => values.filter(isShortTitle);
const counted = (count: UpstreamCount) => ({
  n: count.n,
  atLeast: count.atLeast,
  text: count.atLeast ? (count.n === 0 ? NOT_READ : `at least ${count.n}`) : undefined,
});
const figure = ({ count, word }: UpstreamFigure) => ({ count: counted(count), word: words(word) });
const source = ({ id }: UpstreamGap) =>
  words((id.split(":").at(-1) ?? "").replaceAll("-", " ")) ?? "other";

function groupedGaps(gaps: readonly UpstreamGap[]) {
  const bySource = new Map<string, number>();
  for (const gap of new Map(gaps.map((gap) => [gap.id, gap])).values()) {
    const name = source(gap);
    bySource.set(name, (bySource.get(name) ?? 0) + 1);
  }
  return [...bySource].map(([name, n]) => `${name}: ${n} ${n === 1 ? "fork" : "forks"}`);
}

function forkRow(row: UpstreamRow, today: ReadonlySet<string>) {
  const {
    id,
    where,
    what,
    detail,
    names: forks,
    split,
    status,
    gaps,
    link,
    age,
    deadline,
    at,
  } = row;
  const label = words(link?.label);
  const url = words(link?.url);
  return {
    id: today.has(id) ? words(id) : undefined,
    where:
      "fork" in where
        ? { fork: words(where.fork) }
        : "figure" in where
          ? { figure: figure(where.figure) }
          : { text: words(where.text) },
    what: typeof what === "string" ? words(what, label) : figure(what),
    detail: words(detail),
    names: forks ? names(forks) : undefined,
    split: words(split),
    status: status.map(figure),
    gaps: gaps?.length ? [...new Set(gaps.map(source))] : undefined,
    link: link && url ? { kind: link.kind, label, url } : undefined,
    age: words(age),
    deadline: deadline && { at: deadline.at, reason: words(deadline.reason) },
    at,
  };
}

function stageGaps({ cell, fork, change }: UpstreamStage) {
  return [
    ...cell.gaps,
    ...[...fork.sections, ...change.sections].flatMap(({ rows }) =>
      rows.flatMap(({ gaps }) => gaps ?? []),
    ),
  ];
}

function stageReading(
  { id, label, cell, chips, notes, fork, change }: UpstreamStage,
  partial: boolean,
) {
  return {
    id,
    label: words(label),
    completeness: partial ? "partial" : "complete",
    value: figure(cell.value),
    more: cell.more && figure(cell.more),
    sub: cell.sub.map((part) =>
      "count" in part ? figure(part) : { text: words(part.text), at: part.at },
    ),
    chips:
      id === "open"
        ? undefined
        : {
            blocked: chips.blocked.n ? counted(chips.blocked) : undefined,
            todo: chips.todo.n ? counted(chips.todo) : undefined,
          },
    notes: notes?.filter(isShortTitle),
    calm: fork.calm,
    changeCalm: change.calm,
    sections: fork.sections.map(({ id, label, window }) => ({ id, label: words(label), window })),
  };
}

/** Read the Upstream pane from a saved sweep when it has one. */
export function upstreamReading(view: ViewSnapshot) {
  if (!view.upstreamPlace) return undefined;
  const stages = Object.values(view.upstreamPlace.stages);
  const today = new Set(view.briefing.lines?.flatMap(({ members }) => members.map(({ id }) => id)));
  const groups = stages.map(stageGaps);
  const notRead = groupedGaps([...view.upstreamPlace.gaps, ...groups.flat()]);
  const rows = Object.fromEntries(LISTS.map((list) => [list, [] as unknown[]]));
  for (const stage of stages) {
    for (const { id, rows: sectionRows } of stage.fork.sections) {
      const list = id === "blocked" || id === "waiting" ? id : `${stage.id}.${id}`;
      rows[list]?.push(...sectionRows.map((row) => ({ stage: stage.id, ...forkRow(row, today) })));
    }
  }
  const byChange = stages.flatMap(({ id: stage, change }) =>
    change.sections.flatMap(({ rows }) =>
      rows.flatMap(({ names: forks, what, status, link, groups }) =>
        forks && new Set(forks).size >= 2 && typeof what === "string"
          ? [
              {
                stage,
                name: words(what, words((link ?? groups?.[0]?.items[0]?.link)?.label)),
                forks: names(forks),
                status: status.map(figure),
              },
            ]
          : [],
      ),
    ),
  );
  return {
    at: AT,
    nextSync: view.briefing.nextSyncAt,
    state: {
      ...(readStateAt(view, AT) ?? readState([])),
      read: notRead.length ? ("partly read" as const) : ("read" as const),
    },
    notRead,
    reading: {
      stages: stages.map((stage, index) => stageReading(stage, !!groups[index]?.length)),
      counts: "+ means at least.",
      ...rows,
      byChange,
    },
    fit: { budget: 6_000, lists: LISTS, tool: RADAR_TOOL },
  };
}
