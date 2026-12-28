// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFailed } from "@spi-code/contracts";
import { defaultContext, type CoreContext } from "../context.js";
import { dueAtSync } from "../attention.js";
import type { Fleet } from "../config.js";
import type { ReadRecord } from "../evidence/index.js";
import type { Model } from "../model/index.js";
import { type LineModel, prRed, type Station } from "../model/lines.js";
import { plural, since, timeClause } from "../util.js";
import { type SecurityReadingItem, serviceSecurityItem } from "./security.js";

export { programReading } from "./program.js";

export const READING_ITEMS = 5;

export interface ReadingTile {
  label: string;
  value: string;
  counts: string;
}

// The fields of a briefing item a reading reads; the item itself passes through unchanged.
export interface ReadingItem {
  id: string;
  ids: readonly string[];
  rung: number;
  cls: string;
  scope: string;
  title: string;
  sub: string;
  // When the item bites, once attention has projected it.
  due?: { at: string; before: string } | undefined;
}

type StandardTiles = [ReadingTile, ReadingTile, ReadingTile];
type ReadingTiles = [ReadingTile] | StandardTiles;

export interface PlaceReading<T extends ReadingItem, Tiles extends ReadingTiles = StandardTiles> {
  headline: string;
  qualifier?: string;
  tiles: Tiles;
  items: (T & { group: string })[];
  folded: string | null;
  itemIds?: string[];
}

export interface ReadingGroup<T extends ReadingItem> {
  group: string;
  items: readonly T[];
}

export interface ReadingParts<T extends ReadingItem, Tiles extends ReadingTiles = StandardTiles> {
  headline: string;
  qualifier?: string;
  tiles: Tiles;
  groups: readonly ReadingGroup<T>[];
  // Words for the items past the cap; without it they fold as a list of titles.
  fold?: (rest: readonly T[]) => string;
  // A line folded in whether or not items overflow.
  extra?: string;
  membership?: boolean;
}

// Raw issue and check titles carry emoji; a reading shows their words alone.
const EMOJI = /\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*\uFE0F?/gu;

export function plainText(text: string): string {
  return text.replace(EMOJI, "").replace(/\s{2,}/g, " ").trim();
}

function plainTile(tile: ReadingTile): ReadingTile {
  return { label: plainText(tile.label), value: plainText(tile.value), counts: plainText(tile.counts) };
}

// One shape for every place: groups in order, at most five items, the rest folded into a line.
// Display text loses its emoji; ids, evidence and the other item fields pass through unchanged.
export function placeReading<T extends ReadingItem>(parts: ReadingParts<T>): PlaceReading<T>;
export function placeReading<T extends ReadingItem>(parts: ReadingParts<T, [ReadingTile]>): PlaceReading<T, [ReadingTile]>;
export function placeReading<T extends ReadingItem>(parts: ReadingParts<T, ReadingTiles>): PlaceReading<T, ReadingTiles> {
  const seen = new Set<string>();
  const all: (T & { group: string })[] = [];
  for (const { group, items } of parts.groups) {
    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      all.push({
        ...item,
        scope: plainText(item.scope),
        title: plainText(item.title),
        sub: plainText(item.sub),
        group,
      });
    }
  }
  const rest = all.slice(READING_ITEMS);
  const fold = rest.length > 0 ? (parts.fold ?? foldItems)(rest) : undefined;
  const qualifier = parts.qualifier ? plainText(parts.qualifier) : "";
  const { tiles } = parts;
  return {
    headline: plainText(parts.headline),
    ...(qualifier ? { qualifier } : {}),
    tiles: tiles.length === 1
      ? [plainTile(tiles[0])]
      : [plainTile(tiles[0]), plainTile(tiles[1]), plainTile(tiles[2])],
    items: all.slice(0, READING_ITEMS),
    ...(parts.membership ? { itemIds: [...new Set(all.flatMap((item) => [item.id, ...item.ids]))] } : {}),
    folded: plainText([fold, parts.extra].filter(Boolean).join(" ")) || null,
  };
}

function foldItems(rest: readonly ReadingItem[]): string {
  return `${plural(rest.length, "more item")}: ${rest.map((i) => `${i.scope} ${lower(i.title)}`).join(", ")}.`;
}




function lower(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function cap(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function beforeTime(iso: string | undefined, context = defaultContext): string {
  return timeClause(iso, new Date(iso ?? ""), context, "Before ") || "Before the next sync";
}

export const NOT_READ = "not read yet";

function serviceOf(read: ReadRecord, fleet: Fleet): string {
  return fleet.forks.find((f) => f.upstream === read.source || f.repo === read.source)?.id ?? read.source;
}

function servicesWhere(
  reads: readonly ReadRecord[],
  fleet: Fleet,
  test: (read: ReadRecord) => boolean,
): string[] {
  const services: string[] = [];
  for (const read of reads) {
    if (!test(read)) continue;
    const service = serviceOf(read, fleet);
    if (!services.includes(service)) services.push(service);
  }
  return services;
}

const isCut = (read: ReadRecord): boolean => read.completeness.kind === "cut";
const isFailed = (read: ReadRecord): boolean => read.failure !== undefined;

// The services whose upstream reads GitLab cut, from the radar's own read records.
export function cutServices(reads: readonly ReadRecord[], fleet: Fleet): string[] {
  return servicesWhere(reads, fleet, isCut);
}

// The services with a radar read that failed outright.
export function failedServices(reads: readonly ReadRecord[], fleet: Fleet): string[] {
  return servicesWhere(reads, fleet, isFailed);
}

// A campaign as the host detects it; only toolchain campaigns read on Upstream.
export interface ReadingCampaign {
  id: string;
  kind: string;
  fact: string;
  forks: readonly string[];
  possible?: readonly string[] | undefined;
}



const STATION_NAME: Readonly<Partial<Record<Station["id"], string>>> = Object.freeze({
  sync: "sync PR",
  cascade: "cascade",
  main: "sync to main",
});

const STATE_RANK: Readonly<Record<Station["state"], number>> = Object.freeze({
  stopped: 0,
  waiting: 1,
  moving: 2,
  unknown: 3,
  idle: 4,
});

function stationWords(station: Station): string {
  const pr = /PR #(\d+)/.exec(station.text)?.[1];
  if (station.id === "sync" && station.state === "waiting" && pr) return `PR #${pr} waits for review`;
  if (station.id === "main" && pr)
    return station.state === "stopped" ? `PR #${pr} is red` : `PR #${pr} waits for approval`;
  return station.text;
}

function lineTile(line: LineModel): ReadingTile {
  if (!line.repoRead && !line.runsRead)
    return { label: "Line", value: NOT_READ, counts: "sync PR, cascade and sync to main" };
  const open = line.stations
    .filter((s) => STATION_NAME[s.id] && s.state !== "idle")
    .sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state]);
  const [worst, ...more] = open;
  if (!worst) return { label: "Line", value: "Clear", counts: "sync PR, cascade and sync to main idle" };
  return {
    label: "Line",
    value: cap(worst.state),
    counts: `${STATION_NAME[worst.id]} · ${stationWords(worst)}${
      more.length > 0 ? ` · ${plural(more.length, "more station")} open` : ""
    }`,
  };
}

function upstreamTile(line: LineModel): ReadingTile {
  const lag = line.upstream?.lag;
  const station = line.stations.find((s) => s.id === "upstream");
  if (lag === undefined || !station || station.state === "unknown")
    return { label: "Upstream", value: NOT_READ, counts: "commits behind" };
  const detail = station.text.split(" · ").slice(1).join(" · ");
  return {
    label: "Upstream",
    value: String(lag),
    counts: `commits behind · ${detail || (lag === 0 ? "nothing queued" : "no toolchain move")}`,
  };
}

function releaseTile(line: LineModel, now: Date): ReadingTile {
  const last = line.release?.tag;
  const p = line.releasePr;
  if (!p && !last && !line.repoRead)
    return { label: "Release", value: NOT_READ, counts: "latest release" };
  if (!p)
    return {
      label: "Release",
      value: last ?? "none",
      counts: last ? "latest release · no release review open" : "releases · none yet",
    };
  const failing = p.failures.find((f) => f.cls !== "POLICY");
  return {
    label: "Release review",
    value: `PR #${p.pr.number}`,
    counts: [
      prRed(p) ? (failing ? `fails ${failing.check}` : "checks fail") : "checks pass",
      `open ${since(p.pr.createdAt, now)}`,
      last ? `last release ${last}` : undefined,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

function headlineOf(line: LineModel, radar: ReadingItem | undefined): string {
  const n = (p: { pr: { number: number } } | undefined) => (p ? ` #${p.pr.number}` : "");
  switch (line.pill.label) {
    case "main red":
      return "Main fails validation.";
    case "sync halted":
      return `Sync Upstream halted${line.halt ? ` on ${line.halt.code}` : ""}.`;
    case "template halted":
      return "Template sync stopped.";
    case "cascade blocked":
      return line.conflicts.length > 0 ? "Cascade stopped on a merge conflict." : "Cascade stopped.";
    case "sync blocked":
      return `Sync PR${n(line.syncPr)} fails its checks.`;
    case "template blocked":
      return `Template-sync PR${n(line.templatePr)} fails its checks.`;
    case "template stale":
      return "Template sync has gone stale.";
    case "gate 1 waiting":
      return `Sync PR${n(line.syncPr)} waits for review.`;
    case "gate 2 waiting":
      return `Sync to main PR${n(line.cascadePr)} waits for approval.`;
    case "behind":
      if (radar) return `${radar.title}.`;
      return `${plural(line.upstream?.lag ?? 0, "upstream commit")} wait for the daily sync.`;
    case "template update":
      return `Template update PR${n(line.templatePr)} is open.`;
    case "template behind":
      return "Behind the template.";
    case "lag unmeasured":
      return "Upstream lag not measured.";
    case "template unmeasured":
      return "Template position not measured.";
    default:
      return "Current with upstream and the template.";
  }
}

function templateLine(line: LineModel): string | undefined {
  const behind = line.template.behind;
  if (behind === undefined) return undefined;
  if (behind === 0) return "Template: current with osdu-spi.";
  const pr = line.templatePr ? `; template-sync PR #${line.templatePr.pr.number} open` : "";
  return `Template: ${plural(behind, "commit")} behind osdu-spi${pr}.`;
}

/** "2 reads failed and some reads were put off": a read put off is never called failed. */
export function missedReads(reads: readonly ReadRecord[]): string {
  const failed = reads.filter(readFailed).length;
  return [
    failed === 1 ? "a read failed" : failed > 1 ? `${failed} reads failed` : "",
    reads.some((read) => isFailed(read) && !readFailed(read)) ? "some reads were put off" : "",
  ].filter(Boolean).join(" and ");
}

function serviceQualifier(reads: readonly ReadRecord[]): string | undefined {
  const cut = reads.some(isCut);
  const failure = missedReads(reads);
  if (cut && failure)
    return `GitLab truncated this service's upstream diffs and ${failure}, so this reading could be missing something.`;
  if (cut) return "GitLab truncated this service's upstream diffs, so a toolchain move could be missing.";
  if (failure) return `${cap(failure)} for this service, so this reading could be missing something.`;
  return undefined;
}

// A service place shows only what is scoped to the service; fleet aggregates stay on Today.
function belongs(item: ReadingItem, service: string): boolean {
  return item.scope === service;
}

export interface ServiceReadingInput<T extends ReadingItem> {
  model: Model;
  service: string;
  context?: CoreContext;
  items: readonly T[];
  // Every read record the sweep kept; the reading qualifies itself on this service's failed or cut ones.
  reads: readonly ReadRecord[];
  now: Date;
}

export function serviceReading<T extends ReadingItem>(
  input: ServiceReadingInput<T>,
): PlaceReading<T | SecurityReadingItem> | null {
  const { model, service, items, reads, now, context } = input;
  const line = model.lines.find((l) => l.fork.id === service);
  if (!line) return null;
  const next = model.upstream.schedule.upstream;
  type Item = T | SecurityReadingItem;
  const queued = (i: Item): boolean => {
    if (!i.id.startsWith("radar:")) return false;
    const q = model.queue.items.find((q) => q.id === i.id);
    return q === undefined || dueAtSync(q, model);
  };
  const bite = (i: Item): string | undefined => i.due?.at ?? (queued(i) ? next : undefined);
  const groupOf = (i: Item): string => {
    if (i.rung === 0) return "Stopped";
    const at = bite(i);
    if (at) return beforeTime(at, context);
    return i.rung === 1 ? "Needs a decision" : i.cls === "SECURITY" ? "Security" : "Ready to move";
  };
  const tier = (i: Item): number => (i.rung === 0 ? 0 : bite(i) ? 1 : i.rung === 1 ? 2 : 3);
  const time = (i: Item): number => (tier(i) === 1 ? Date.parse(bite(i) as string) : 0);
  const security = serviceSecurityItem(
    service,
    model.repositories.rows.find((row) => row.repo === line.fork.repo),
  );
  const own = [security, ...items.filter((i) => belongs(i, service))]
    .map((item, index) => ({ item, index }))
    .sort(
      (a, b) =>
        tier(a.item) - tier(b.item) || time(a.item) - time(b.item) || a.index - b.index,
    )
    .map(({ item }) => item);
  const groups: ReadingGroup<Item>[] = [];
  for (const item of own) {
    const group = groupOf(item);
    const found = groups.find((g) => g.group === group);
    if (found) (found.items as Item[]).push(item);
    else groups.push({ group, items: [item] });
  }
  const qualifier = serviceQualifier(
    reads.filter((r) => r.source === line.fork.repo || r.source === line.fork.upstream),
  );
  const radar = own.find((i) => i.id === `radar:${service}`);
  const extra = templateLine(line);
  return placeReading({
    headline: headlineOf(line, radar),
    ...(qualifier ? { qualifier } : {}),
    tiles: [upstreamTile(line), lineTile(line), releaseTile(line, now)],
    groups,
    ...(extra ? { extra } : {}),
  });
}
