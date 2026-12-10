// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

/** @typedef {(file: string, args: string[], timeout?: number) => string} Command */
/** @type {Command} */
export function command(file, args, timeout = 120_000) {
  return execFileSync(file, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
  });
}

/** @param {unknown} value */
export function object(value) {
  assert(value !== null && typeof value === "object" && !Array.isArray(value));
  return /** @type {Record<string, unknown>} */ (value);
}

/** @param {unknown} value */
export function id(value) {
  assert(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
  return value;
}

/** @param {unknown} value */
export function string(value) {
  assert(typeof value === "string" && value.length > 0);
  return value;
}

/** @param {Command} run @param {string} endpoint */
function page(run, endpoint) {
  const output = run("gh", ["api", `repos/{owner}/{repo}/${endpoint}`, "--include"]);
  const separator = /\r?\n\r?\n/u.exec(output);
  assert(separator && /^HTTP\/\S+ 200(?:\s|$)/u.test(output));
  const headers = output.slice(0, separator.index);
  const links = new Map();
  for (const header of headers.matchAll(/^link:\s*([^\r\n]+)/gimu)) {
    for (const part of header[1]?.split(",") ?? []) {
      const link = /^\s*<([^>]+)>;\s*rel="(first|prev|next|last)"\s*$/u.exec(part);
      assert(link?.[1] && link[2] && !links.has(link[2]));
      links.set(link[2], id(Number(new URL(link[1]).searchParams.get("page"))));
    }
  }
  const body = /** @type {unknown} */ (
    JSON.parse(output.slice(separator.index + separator[0].length))
  );
  return { body, next: links.get("next"), last: links.get("last") };
}

/** @param {Command} run @param {string} endpoint @param {string} label */
export function readObject(run, endpoint, label) {
  try {
    return object(page(run, endpoint).body);
  } catch (cause) {
    throw new Error(`Could not read ${label} from GitHub.`, { cause });
  }
}

/**
 * @template T
 * @param {Command} run
 * @param {string} endpoint
 * @param {string} label
 * @param {{key: string, collection?: string}} shape
 * @param {(row: Record<string, unknown>) => T} parse
 */
export function list(run, endpoint, label, { key, collection }, parse) {
  const limit = 100;
  const joiner = endpoint.includes("?") ? "&" : "?";
  const seen = new Set();
  /** @type {T[]} */
  const rows = [];
  /** @type {number | undefined} */
  let total;
  /** @type {number | undefined} */
  let lastPage;
  try {
    for (let index = 1; ; index++) {
      const { body, next, last } = page(run, `${endpoint}${joiner}per_page=${limit}&page=${index}`);
      const count = collection ? object(body).total_count : undefined;
      if (collection) {
        assert(typeof count === "number" && Number.isSafeInteger(count) && count >= 0);
        assert(total === undefined || total === count);
        total = count;
      }
      const entries = collection ? object(body)[collection] : body;
      assert(Array.isArray(entries) && entries.length <= limit);
      for (const value of entries) {
        const entry = object(value);
        assert(!seen.has(entry[key]));
        seen.add(entry[key]);
        rows.push(parse(entry));
      }
      if (last !== undefined) {
        assert(last >= index && (lastPage === undefined || lastPage === last));
        lastPage = last;
      }
      if (next !== undefined) {
        assert(
          next === index + 1 && entries.length > 0 && (lastPage === undefined || next <= lastPage),
        );
        continue;
      }
      assert(lastPage === undefined || lastPage === index, "Missing next page.");
      if (total === undefined && lastPage === undefined && entries.length === limit) continue;
      assert(total === undefined || rows.length === total, "Incomplete listing.");
      return rows;
    }
  } catch (cause) {
    throw new Error(`Could not read all ${label} from GitHub.`, { cause });
  }
}
