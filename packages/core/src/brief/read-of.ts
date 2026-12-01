// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ReadRecord } from "../evidence/index.js";
import type { Measured } from "../facts.js";

type Read = { read: boolean; at?: string };

const missed = (record: ReadRecord) =>
  record.failure !== undefined || record.retainedFrom !== undefined || (record.object === "merged MRs" && record.completeness.kind === "cut");

/** Whether one source's rows were read this sweep, and when the rows held were read. */
export function readOf(
  area: Measured<unknown>,
  records: readonly ReadRecord[] | undefined,
  match: (record: ReadRecord) => boolean,
  held: boolean,
): Read {
  if (!held) return { read: false };
  const failed = (records ?? []).filter((record) => match(record) && missed(record));
  if (failed.length > 0) {
    const times = failed.map((record) => record.retainedFrom);
    const at = times.every((time): time is string => time !== undefined)
      ? times.sort()[0]
      : undefined;
    return { read: false, ...(at ? { at } : {}) };
  }
  return { read: !area.error, ...(area.at ? { at: area.at } : {}) };
}
