// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ReadRecord } from "../evidence/index.js";

/** "partial" is a fresh read that was cut: what it holds stands, and there may be more. */
export type SourceRead = "read" | "partial" | "not read";

const unread = ({ failure, retainedFrom, inferred }: ReadRecord) =>
  failure !== undefined || retainedFrom !== undefined || inferred === true;

/**
 * What a source's own records prove about the fact held from it. Each object needs a record, the
 * worst of them decides, and age does not: an area not due keeps its records.
 */
export function sourceRead(
  records: readonly ReadRecord[] | undefined,
  source: string,
  objects: readonly string[],
  held: boolean,
): SourceRead {
  const own = objects.map((object) =>
    (records ?? []).filter((record) => record.source === source && record.object === object),
  );
  if (!held || own.some((found) => found.length === 0 || found.some(unread))) return "not read";
  return own.flat().some(({ completeness }) => completeness.kind === "cut") ? "partial" : "read";
}
