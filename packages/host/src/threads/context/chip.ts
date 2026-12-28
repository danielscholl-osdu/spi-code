// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ReadRecord } from "@spi-code/contracts";
import type { JsonValue } from "@spi-code/threads";
import { type PlaceFit, type PlaceRead, type ReadingList, SERVICE_PLACE } from "./places.js";
import { redactSpiValue, type SpiRedactor } from "./redaction.js";
import {
  type CollectorReads,
  type InspectAnswer,
  type ReadState,
  readState,
  withRecords,
} from "./sweep.js";
import { flattenUpstreamWords, isUpstreamFit, RADAR_TOOL } from "./upstream.js";
export const CHIP_BYTE_BUDGET = 6000;

/** PS-14: an over-budget chip keeps only these, in this order, and says so. */
export const TRIMMED_CHIP_KEEPS = [
  "id",
  "kind",
  "title",
  "sweptAt",
  "completeness",
  "notRead",
  "class",
  "cause",
  "next",
  "evidence",
] as const;

export interface PackedChip {
  readonly id: string;
  readonly sweptAt: string;
  readonly trimmed: boolean;
  readonly bytes: number;
  /** The redacted chip as Copilot receives it; a draft previews it and a message snapshots it. */
  readonly chip: { readonly [key: string]: JsonValue };
  readonly content: string;
}

export type Refusal = { readonly ok: false; readonly reason: string };
export type ChipOutcome = { readonly ok: true; readonly chip: PackedChip } | Refusal;

/** The saved sweep a chip is packed from: its time and each collector's records. */
export interface ChipSweep {
  readonly sweptAt: string;
  readonly reads: CollectorReads;
}

function reference({ source, object, failure, retainedFrom, completeness }: ReadRecord): string {
  const cut =
    completeness.kind === "cut" ? ` (cut ${completeness.read}/${completeness.total})` : "";
  const kept = retainedFrom === undefined ? "" : ` (retained from ${retainedFrom})`;
  return `${source} ${object}${failure === undefined ? "" : " (failed)"}${kept}${cut}`;
}

function gapsOf(state: ReadState, notRead: readonly string[] = []) {
  return [
    ...state.notRead,
    ...state.failed.map((area) => `${area} failed this sweep`),
    ...state.putOff.map((area) => `${area} put off this sweep`),
    ...notRead,
  ];
}

function full({ kind, result }: InspectAnswer, { sweptAt, reads }: ChipSweep) {
  const state = readState(result.areas ?? []);
  const notRead = gapsOf(state, result.notRead);
  const gaps = result.evidence.some(
    ({ completeness, failure }) => completeness.kind === "cut" || failure !== undefined,
  );
  return {
    id: result.id,
    kind,
    ...(result.title === undefined ? {} : { title: result.title }),
    sweptAt,
    completeness: notRead.length === 0 && !gaps ? "complete" : "partial",
    notRead,
    class: result.class,
    cause: result.cause,
    effect: result.effect,
    next: result.next,
    why: result.why,
    related: result.related,
    ...(result.approval === null ? {} : { approval: result.approval }),
    areas: withRecords(state.areas, reads),
    evidence: result.evidence,
  };
}

/** A place's chip carries its reading; its evidence is the pointer spi_evidence answers. */
function placeFull(id: string, found: PlaceRead, { sweptAt, reads }: ChipSweep) {
  const notRead = isUpstreamFit(found) ? (found.notRead ?? []) : gapsOf(found.state, found.notRead);
  return {
    id,
    kind: found.kind ?? "place",
    title: found.place,
    sweptAt,
    ...(found.nextSync === undefined ? {} : { nextSync: found.nextSync }),
    completeness: notRead.length === 0 ? "complete" : "partial",
    notRead,
    reading: found.reading,
    areas: withRecords(found.state.areas, reads),
    evidence: found.at === undefined ? [] : [found.at],
  };
}

type Draft = {
  readonly id: string;
  readonly sweptAt: string;
  readonly evidence: readonly (ReadRecord | string)[];
} & PackedChip["chip"];

const PLACE_TOOLS: Readonly<Record<string, string>> = {
  "place:upstream": RADAR_TOOL,
  "place:engineering-system": "spi_template",
  "place:security": "spi_security",
  "place:releases": "spi_release_notes",
  "place:environment": "spi_stack",
  "place:program": "spi_brief",
};

function trim(
  chip: Draft,
  journal: SpiRedactor,
  budget = CHIP_BYTE_BUDGET,
  named?: string,
): PackedChip["chip"] {
  const kept: Record<string, JsonValue> = {};
  const evidence: string[] = [];
  for (const key of TRIMMED_CHIP_KEEPS) {
    if (key === "evidence") kept.evidence = evidence;
    else if (chip[key] !== undefined) kept[key] = chip[key];
  }
  const left = Object.keys(chip).filter((key) => !Object.hasOwn(kept, key));
  const tool =
    named ??
    (chip.kind === "place"
      ? chip.id.startsWith(SERVICE_PLACE)
        ? "spi_line"
        : PLACE_TOOLS[chip.id]
      : "spi_inspect");
  kept.trimmed = `Over ${budget} UTF-8 bytes, so this chip left out ${left.join(", ")}. Read records are kept as references. Use ${tool ?? "spi_inspect"} for the rest.`;

  let used = Buffer.byteLength(JSON.stringify(kept));
  let count = 0;
  for (const entry of chip.evidence) {
    const safe = typeof entry === "string" ? entry : journal.value(reference(entry));
    if (typeof safe !== "string") throw new Error("Invalid evidence reference.");
    used += Buffer.byteLength(JSON.stringify(safe)) + Number(evidence.length > 0);
    if (used > budget) break;
    evidence.push(safe);
    const evidenceLeftOut = chip.evidence.length - evidence.length;
    const countBytes = evidenceLeftOut
      ? Buffer.byteLength(JSON.stringify({ evidenceLeftOut })) - 1
      : 0;
    if (used + countBytes <= budget) count = evidence.length;
  }
  evidence.length = count;
  const evidenceLeftOut = chip.evidence.length - count;
  return evidenceLeftOut ? { ...kept, evidenceLeftOut } : kept;
}

/** Packs one inspect answer within PS-14's budget, keeping whole evidence references. */
export function packChip(
  answer: InspectAnswer,
  sweep: ChipSweep,
  redactor: SpiRedactor,
): ChipOutcome {
  return pack(full(answer, sweep), redactor);
}

export function packPlace(
  id: string,
  found: PlaceRead,
  sweep: ChipSweep,
  redactor: SpiRedactor,
): ChipOutcome {
  return pack(placeFull(id, found, sweep), redactor, found);
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
type ReadingFields = { [key: string]: JsonValue };

function listIn(fields: ReadingFields, path: ReadingList) {
  if (typeof path === "string") return { name: path, parent: fields, key: path };
  const [group, index, key] = path;
  const groups = fields[group];
  if (!Array.isArray(groups)) return undefined;
  const entry = groups[index];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const parent = { ...entry } as ReadingFields;
  const copy = [...groups];
  copy[index] = parent;
  fields[group] = copy;
  return { name: path.join("."), parent, key };
}

/** Drops whole items from the end of the fit's lists, the last list first. */
export function cutReading<T>(
  reading: JsonValue | undefined,
  budget: number,
  lists: readonly ReadingList[],
  build: (reading: JsonValue, named: readonly string[]) => T,
  { omitEmptyGroups = false } = {},
): T | undefined {
  if (reading === null || typeof reading !== "object" || Array.isArray(reading)) return undefined;
  const fields = { ...reading } as ReadingFields;
  const kept = lists.flatMap((path) => {
    const slot = listIn(fields, path);
    if (!slot) return [];
    const { name, parent, key } = slot;
    const items = parent[key];
    if (!Array.isArray(items)) return [];
    const copy = [...items];
    parent[key] = copy;
    return [
      { name, parent, key, items: copy, total: items.length, nested: typeof path !== "string" },
    ];
  });
  const shortened = () => {
    const short = kept.filter(({ items, total }) => items.length < total);
    const existing = fields.leftOut;
    const leftOut = {
      ...(typeof existing === "object" && !Array.isArray(existing) ? existing : {}),
    } as Record<string, JsonValue>;
    for (const { name, items, total } of short)
      leftOut[name] =
        (typeof leftOut[name] === "number" ? leftOut[name] : 0) + total - items.length;
    const named = short.map(
      ({ name, items, total }) => `${total - items.length} of ${total} ${name}`,
    );
    return build({ ...fields, leftOut }, named);
  };
  for (const list of [...kept].reverse()) {
    while (list.items.length > 0) {
      list.items.pop();
      if (omitEmptyGroups && list.nested && list.items.length === 0) delete list.parent[list.key];
      const result = shortened();
      if (size(result) <= budget) return result;
    }
  }
  return undefined;
}

function cut(whole: Draft, { budget, lists, tool }: PlaceFit) {
  return cutReading(
    whole.reading,
    budget,
    lists,
    (reading, named) =>
      ({
        ...whole,
        reading,
        trimmed: `Over ${budget} UTF-8 bytes, so this chip left out ${named.join(" and ")}. Use ${tool} for the rest.`,
      }) as PackedChip["chip"],
    { omitEmptyGroups: true },
  );
}

function pack(
  draft: Record<string, unknown>,
  redactor: SpiRedactor,
  place?: PlaceRead,
): ChipOutcome {
  try {
    const safe = redactSpiValue(draft, redactor);
    const whole = (
      place && isUpstreamFit(place) ? flattenUpstreamWords(safe, redactor) : safe
    ) as Draft;
    const { id, sweptAt } = whole;
    if (typeof id !== "string" || typeof sweptAt !== "string" || !Array.isArray(whole.evidence)) {
      return { ok: false, reason: "Context chip withheld." };
    }
    const fit = place?.fit;
    const budget = fit?.budget ?? CHIP_BYTE_BUDGET;
    const fullContent = JSON.stringify(whole);
    const trimmed = Buffer.byteLength(fullContent) > budget;
    const chip = trimmed
      ? ((fit && cut(whole, fit)) ?? trim(whole, redactor, budget, fit?.tool))
      : whole;
    const content = trimmed ? JSON.stringify(chip) : fullContent;
    const bytes = Buffer.byteLength(content);
    if (bytes <= budget) {
      return { ok: true, chip: { id, sweptAt, trimmed, bytes, chip, content } };
    }
    return {
      ok: false,
      reason: `The context for ${id} is over ${budget} UTF-8 bytes even without evidence references.`,
    };
  } catch {
    return { ok: false, reason: "Context chip withheld." };
  }
}
