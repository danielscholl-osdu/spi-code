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
const serviceOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/^osdu-spi-/u, "")
    .replace(/-service$/u, "");
const nameOf = (url: string) => serviceOf(repositoryOf(url).split("/").at(-1) ?? "");

/** The fork named last in the words just before a number, by its whole name. */
function namedBefore(before: string, names: Iterable<string>): string | undefined {
  const known = [...new Set(names)].filter(Boolean).sort((a, b) => b.length - a.length);
  if (known.length === 0) return undefined;
  const words = known.map((name) =>
    name
      .split("-")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
      .join("[- ]"),
  );
  const whole = new RegExp(
    `(?<![\\w-])(?:osdu-spi-)?(${words.join("|")})(?:-service)?(?![\\w-])`,
    "gu",
  );
  const last = [...before.toLowerCase().matchAll(whole)]
    .filter(({ index }) => index >= before.length - NEARBY)
    .at(-1);
  return last?.[1]?.replaceAll(" ", "-");
}

/**
 * The one request a number means where it stands: the thread's own repository, else the one
 * whose fork the words just before it name, else the only one read. Anything less stays plain text.
 * `services` are the other forks those words may name.
 */
export function resolveRequest(
  links: RequestLinks,
  mark: string,
  number: string,
  before: string,
  home?: readonly string[],
  services: readonly string[] = [],
): string | undefined {
  const urls = links.get(`${mark}${number}`) ?? [];
  const own = urls.filter((url) => home?.includes(repositoryOf(url)));
  if (home) return own.length === 1 ? own[0] : undefined;
  if (urls.length === 0) return undefined;
  const name = namedBefore(before, [
    ...services.map(serviceOf),
    ...[...links.values()].flat().map(nameOf),
  ]);
  const meant = name === undefined ? urls : urls.filter((url) => nameOf(url) === name);
  return meant.length === 1 ? meant[0] : undefined;
}
