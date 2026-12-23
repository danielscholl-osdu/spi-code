// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ThreadWireEvent } from "@spi-code/contracts";

const REQUEST_URL =
  /https:\/\/(?:github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|[\w.-]+\/[\w./-]+?\/-\/merge_requests\/\d+)/gu;
/** "PR #126", "MR !412", "#126" or "!412" where the text names one. */
export const REQUEST_MENTION = /(?:\b(PR|MR|pull request|merge request)\s+)?([#!])(\d+)\b/giu;
/** How far before a number its fork's name counts. */
const NEARBY = 80;

export type RequestLinks = ReadonlyMap<string, readonly string[]>;

const found = new WeakMap<ThreadWireEvent, readonly string[]>();
function urlsIn(event: ThreadWireEvent): readonly string[] {
  if (event.type === "thread.pushed") return event.request ? [event.request.url] : [];
  if (event.type !== "tool.finished") return [];
  const known = found.get(event);
  if (known) return known;
  const text = typeof event.result === "string" ? event.result : JSON.stringify(event.result);
  const urls = [...new Set(text.match(REQUEST_URL) ?? [])];
  found.set(event, urls);
  return urls;
}

const markOf = (url: string) => (url.includes("/-/merge_requests/") ? "!" : "#");

/** Every PR and MR the thread's own reads or `known` name, by "#126" or "!412". */
export function requestLinks(
  events: readonly ThreadWireEvent[],
  known: readonly string[] = [],
): RequestLinks {
  const links = new Map<string, string[]>();
  for (const url of [...known, ...events.flatMap(urlsIn)]) {
    const number = /(\d+)$/u.exec(url)?.[1];
    if (!number) continue;
    const key = `${markOf(url)}${number}`;
    const urls = links.get(key) ?? [];
    if (!urls.includes(url)) links.set(key, [...urls, url]);
  }
  return links;
}

const repositoryOf = (url: string) =>
  /github\.com\/([\w.-]+\/[\w.-]+)\/pull/u.exec(url)?.[1] ??
  /^https:\/\/[\w.-]+\/(.+?)\/-\/merge_requests/u.exec(url)?.[1] ??
  "";
const nameOf = (url: string) =>
  (repositoryOf(url).split("/").at(-1) ?? "").replace(/^osdu-spi-/u, "").toLowerCase();

/**
 * The one request a number means where it stands: the thread's own repository, else the only one
 * read, else the one whose fork the words just before it name. Anything less stays plain text.
 */
export function resolveRequest(
  links: RequestLinks,
  mark: string,
  number: string,
  before: string,
  home?: readonly string[],
): string | undefined {
  const urls = links.get(`${mark}${number}`) ?? [];
  const own = urls.filter((url) => home?.includes(repositoryOf(url)));
  if (home) return own.length === 1 ? own[0] : undefined;
  if (urls.length === 1) return urls[0];
  const near = before.slice(-NEARBY).toLowerCase();
  const named = urls
    .map((url) => ({ url, at: nameOf(url) ? near.lastIndexOf(nameOf(url)) : -1 }))
    .filter(({ at }) => at >= 0)
    .sort((a, b) => b.at - a.at);
  return named[0]?.url;
}
