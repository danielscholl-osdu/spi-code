// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ReadRecord } from "../evidence/index.js";
import type { DiffFact, UpstreamFact } from "../facts.js";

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

const BRANCH = "repository/branches/master";

/** The queue rests on the branch, and on the compare when the branch moved past what was synced or evaluated. */
export function queueRead(
  records: readonly ReadRecord[] | undefined,
  source: string,
  fact: UpstreamFact | undefined,
): SourceRead {
  const head = fact?.head?.sha ?? "";
  const at = [fact?.synced, fact?.evaluated].some(
    (sha) => sha && (head.startsWith(sha) || sha.startsWith(head)),
  );
  const compare = `repository/compare?from=${fact?.synced}&to=${head}`;
  const read = sourceRead(records, source, at ? [BRANCH] : [BRANCH, compare], head !== "");
  return read === "read" && fact?.lag === undefined ? "not read" : read;
}

/** A diff's own record decides, even when the fact holds paths from it. */
export function diffRead(
  records: readonly ReadRecord[] | undefined,
  source: string,
  object: string,
  fact: Pick<DiffFact, "paths" | "cut"> | undefined,
): SourceRead {
  const read = sourceRead(records, source, [object], !!fact?.paths);
  return read === "read" && fact?.cut ? "partial" : read;
}
