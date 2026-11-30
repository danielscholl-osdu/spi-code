// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  UpstreamCount,
  UpstreamFigure,
  UpstreamGap,
  UpstreamRow,
  UpstreamStage,
  UpstreamStageId,
  ViewSnapshot,
} from "@spi-code/contracts";
import type { JsonValue } from "@spi-code/threads";
import type { SpiRedactor } from "./redaction.js";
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
  "open.review",
  "byChange",
  "queued.history",
  "synced.history",
  "open.backlog",
] as const;

const OFF_LINE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const WORD_LIMIT = 500;
const title = (text: string, fallback?: string) =>
  text === "" || isShortTitle(text) ? text : fallback;
const words = (text: string) => ([...text].length <= WORD_LIMIT ? text : "too long");
const WORD_FIELDS = /^(age|detail|gaps|label|name|notRead|notes|reason|split|text|what|word)$/u;

export function flattenUpstreamWords(payload: JsonValue, journal: SpiRedactor): JsonValue {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const fields = payload as Record<string, JsonValue>;
  const flatten = (value: JsonValue) => {
    if (typeof value !== "string") return value;
    const line = value.replace(OFF_LINE, " ");
    const safe = line === value ? line : journal.value(line);
    return typeof safe === "string" && [...safe].length <= WORD_LIMIT ? safe : "too long";
  };
  const format = (key: string, value: JsonValue) => {
    if (!WORD_FIELDS.test(key)) return value;
    if (!Array.isArray(value)) return flatten(value);
    const lines = value.map(flatten);
    return key === "gaps" ? [...new Set(lines)] : lines;
  };
  const text = JSON.stringify({ reading: fields.reading, notRead: fields.notRead }, format);
  return { ...fields, ...JSON.parse(text) };
}

const counted = (count: UpstreamCount) => ({
  n: count.n,
  atLeast: count.atLeast,
  text: count.atLeast ? (count.n === 0 ? NOT_READ : `at least ${count.n}`) : undefined,
});
const figure = ({ count, word }: UpstreamFigure) => ({ count: counted(count), word: words(word) });
const itemFigure = ({ count, word }: UpstreamFigure) => ({
  count: counted(count),
  word: title(word),
});
const FORK_SOURCES = new Set([
  "merge-requests",
  "merge-status",
  "merge-request-diffs",
  "filter",
  "upstream-queue",
  "commit-diffs",
  "commit-parents",
  "pull-requests",
  "issues",
  "runs",
  "deployments",
  "sync-history",
  "sync-range",
]);

function forkSource({ id }: UpstreamGap, forks: ReadonlySet<string>) {
  const [prefix, fork, source, extra] = id.split(":");
  return prefix === "upstream" &&
    fork &&
    forks.has(fork) &&
    source &&
    FORK_SOURCES.has(source) &&
    extra === undefined
    ? source.replaceAll("-", " ")
    : undefined;
}

function groupedGaps(gaps: readonly UpstreamGap[], forks: ReadonlySet<string>) {
  const bySource = new Map<string, number | string>();
  for (const gap of new Map(gaps.map((gap) => [gap.id, gap])).values()) {
    const name = forkSource(gap, forks);
    if (name) bySource.set(name, Number(bySource.get(name) ?? 0) + 1);
    else bySource.set(`gap:${gap.id}`, words(gap.text));
  }
  return [...bySource].map(([name, value]) =>
    typeof value === "number" ? `${name}: ${value} ${value === 1 ? "fork" : "forks"}` : value,
  );
}

const isLinkUrl = (url: string) =>
  /^https:\/\//i.test(url) &&
  [...url].length <= WORD_LIMIT &&
  url === url.replace(OFF_LINE, " ") &&
  URL.canParse(url);

function forkRow(row: UpstreamRow, today: ReadonlySet<string>, forks: ReadonlySet<string>) {
  const {
    id,
    where,
    what,
    detail,
    names: rowNames,
    split,
    status,
    gaps,
    link,
    age,
    deadline,
    at,
  } = row;
  const label = link && words(link.label);
  return {
    id: today.has(id) ? title(id) : undefined,
    where:
      "fork" in where
        ? { fork: title(where.fork) }
        : "figure" in where
          ? { figure: itemFigure(where.figure) }
          : { text: words(where.text) },
    what: typeof what === "string" ? title(what, label) : itemFigure(what),
    detail: detail === undefined ? undefined : words(detail),
    names: rowNames?.filter(isShortTitle),
    split: split === undefined ? undefined : words(split),
    status: status.map(itemFigure),
    gaps: gaps?.length
      ? [...new Set(gaps.map((gap) => forkSource(gap, forks) ?? words(gap.text)))]
      : undefined,
    link: link && isLinkUrl(link.url) ? { kind: link.kind, label, url: link.url } : undefined,
    age: age === undefined ? undefined : words(age),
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
    notes: notes?.map(words),
    calm: fork.calm,
    changeCalm: change.calm,
    sections: fork.sections.map(({ id, label, window }) => ({ id, label: words(label), window })),
  };
}

function changeRow(row: UpstreamRow, stage: UpstreamStageId) {
  const { where, what, names: forks, status, link, groups } = row;
  if (!("figure" in where) || where.figure.word !== "forks" || typeof what !== "string")
    return undefined;
  const label = (link ?? groups?.[0]?.items[0]?.link)?.label;
  return {
    stage,
    name: title(what, label === undefined ? undefined : words(label)),
    forks: [...new Set(forks)].filter(isShortTitle),
    forkCount: counted(where.figure.count),
    status: status.map(itemFigure),
  };
}

/** Read the Upstream pane from a saved sweep when it has one. */
export function upstreamReading(view: ViewSnapshot) {
  if (!view.upstreamPlace) return undefined;
  const stages = Object.values(view.upstreamPlace.stages);
  const today = new Set(view.briefing.lines?.flatMap(({ members }) => members.map(({ id }) => id)));
  const forks = new Set(view.stations.map(({ service }) => service));
  const groups = stages.map(stageGaps);
  const notRead = groupedGaps([...view.upstreamPlace.gaps, ...groups.flat()], forks);
  const rows = new Map<string, unknown[]>(LISTS.map((list) => [list, []]));
  const leftOut: Record<string, number> = {};
  const omit = (list: string, n: number) => {
    if (n > 0) leftOut[list] = (leftOut[list] ?? 0) + n;
  };
  for (const stage of stages) {
    for (const { id, rows: sectionRows } of stage.fork.sections) {
      const common = stage.id !== "open" && (id === "blocked" || id === "waiting");
      const list = common ? id : `${stage.id}.${id}`;
      const kept = rows.get(list);
      if (kept)
        kept.push(
          ...sectionRows.map((row) => ({ stage: stage.id, ...forkRow(row, today, forks) })),
        );
      else omit(list, sectionRows.length);
    }
  }
  const byChange = stages.flatMap(({ id: stage, change }) =>
    change.sections.flatMap(({ rows }) =>
      rows.flatMap((row) => {
        if (!row.id.startsWith(`upstream:${stage}:change:`) || !row.names) return [];
        const entry = changeRow(row, stage);
        if (entry?.name !== undefined) return [entry];
        omit("byChange", 1);
        return [];
      }),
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
      counts: "+ means at least. Ages and at are as of sweptAt.",
      ...Object.fromEntries(rows),
      byChange,
      ...(Object.keys(leftOut).length ? { leftOut } : {}),
    },
    fit: { budget: 6_000, lists: LISTS, tool: RADAR_TOOL },
  };
}
