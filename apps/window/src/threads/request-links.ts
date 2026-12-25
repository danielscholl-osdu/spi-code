// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ThreadWireEvent } from "@spi-code/contracts";

const REQUEST_URL =
  /https:\/\/(?:github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|[\w.-]+\/[\w./-]+?\/-\/merge_requests\/\d+)/gu;
/** "PR #126", "MR !412", "#126" or "!412" where the text names one. */
export const REQUEST_MENTION = /(?:\b(PR|MR|pull request|merge request)\s+)?([#!])(\d+)\b/giu;
/** How far before a number its fork's name counts. */
const NEARBY = 80;
const NO_SERVICES: readonly string[] = [];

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
const nameIn = (repository: string) => serviceOf(repository.split("/").at(-1) ?? "");
const nameOf = (url: string) => nameIn(repositoryOf(url));

const patterns = new WeakMap<
  RequestLinks,
  { services: readonly string[]; pattern: RegExp | undefined }
>();
/** Matches any fork `services` or `links` name. Held for that pair, which nothing changes in place. */
function namePattern(links: RequestLinks, services: readonly string[]): RegExp | undefined {
  const held = patterns.get(links);
  if (held?.services === services) return held.pattern;
  const names = new Set([...services.map(serviceOf), ...[...links.values()].flat().map(nameOf)]);
  const known = [...names].filter(Boolean).sort((a, b) => b.length - a.length);
  const words = known.map((name) =>
    name
      .split("-")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
      .join("[- ]"),
  );
  const pattern = known.length
    ? new RegExp(`(?<![\\w-])(?:osdu-spi-)?(${words.join("|")})(?:-service)?(?![\\w-])`, "gu")
    : undefined;
  patterns.set(links, { services, pattern });
  return pattern;
}

/** The fork named last in the words just before a number, by its whole name. */
function namedBefore(before: string, whole: RegExp | undefined): string | undefined {
  if (!whole) return undefined;
  const last = [...before.toLowerCase().matchAll(whole)]
    .filter(({ index }) => index >= before.length - NEARBY)
    .at(-1);
  return last?.[1]?.replaceAll(" ", "-");
}

/**
 * The one request a number means where it stands: the one in the thread's own repositories unless
 * the words just before it name another fork. A thread with none takes the fork those words name,
 * else the only one read. Anything less stays plain text.
 * `services` are the other forks those words may name.
 */
export function resolveRequest(
  links: RequestLinks,
  mark: string,
  number: string,
  before: string,
  home?: readonly string[],
  services: readonly string[] = NO_SERVICES,
): string | undefined {
  const urls = links.get(`${mark}${number}`) ?? [];
  if (urls.length === 0) return undefined;
  const name = namedBefore(before, namePattern(links, services));
  const own = name === undefined || home?.some((repository) => nameIn(repository) === name);
  const meant = urls.filter((url) =>
    home ? own && home.includes(repositoryOf(url)) : own || nameOf(url) === name,
  );
  return meant.length === 1 ? meant[0] : undefined;
}
