// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { drawnRequests, finishedRequests } from "./drawn-requests.js";
import type { ThreadSummary } from "./store.js";

const PULL = /^\/(.+?)\/pull\/(\d+)$/u;
const MERGE = /^\/(.+?)(?:\/-)?\/merge_requests\/(\d+)$/u;

/** One key per PR or MR, whatever spelling of its URL a store or a sweep carries. */
export function requestKey(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const { host } = parsed;
  const path = parsed.pathname.replace(/\/+$/u, "");
  const pull = PULL.exec(path);
  if (pull) return `pr ${host}/${pull[1]?.toLowerCase()}#${pull[2]}`;
  const merge = MERGE.exec(path);
  if (merge) return `mr ${host}/${merge[1]}!${merge[2]}`;
  return `${host}${path}`;
}

const swept = new WeakMap<ViewSnapshot, Set<string>>();

/** Whether a row of this sweep holds the request, on any tab or on Today, or its record says it finished. */
export function requestInSweep(snapshot: ViewSnapshot | null | undefined, url: string): boolean {
  if (!snapshot) return false;
  let keys = swept.get(snapshot);
  if (!keys) {
    keys = new Set([...drawnRequests(snapshot), ...finishedRequests(snapshot)].map(requestKey));
    swept.set(snapshot, keys);
  }
  return keys.has(requestKey(url));
}

const newestFirst = (a: ThreadSummary, b: ThreadSummary) =>
  b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1);

/** The one thread that owns a row or a request: the newest, then by id. */
export function threadOwningRequest(
  threads: readonly ThreadSummary[] | null | undefined,
  subject: string | undefined,
  urls: readonly string[] = [],
): ThreadSummary | undefined {
  const keys = new Set(urls.map(requestKey));
  return threads
    ?.filter(
      ({ thread }) =>
        (subject !== undefined && thread.subject === subject) ||
        (thread.request !== undefined && keys.has(requestKey(thread.request.url))),
    )
    .sort(newestFirst)[0];
}

/** What the thread says of its own request; undefined where another thread owns it. */
export function requestState(
  threads: readonly ThreadSummary[] | null | undefined,
  { id, thread: { request } }: ThreadSummary,
  sweep: ViewSnapshot | null | undefined,
): "owned" | "pending" | undefined {
  if (!request || threadOwningRequest(threads, undefined, [request.url])?.id !== id)
    return undefined;
  return requestInSweep(sweep, request.url) ? "owned" : "pending";
}

export type PendingRequest = {
  key: string;
  /** The newest of its threads not marked done. */
  thread: ThreadSummary;
  request: NonNullable<ThreadSummary["thread"]["request"]>;
};

/** Each request threads not marked done opened not in this sweep, once; none until they are listed. */
export function pendingRequests(
  threads: readonly ThreadSummary[] | null | undefined,
  sweep: ViewSnapshot | null | undefined,
): PendingRequest[] {
  const pending = new Map<string, PendingRequest>();
  for (const thread of [...(threads ?? [])].sort(newestFirst)) {
    const { request } = thread.thread;
    if (!request || thread.markedDone || requestInSweep(sweep, request.url)) continue;
    const key = requestKey(request.url);
    if (!pending.has(key)) pending.set(key, { key, thread, request });
  }
  return [...pending.values()];
}

/** Whether a fork's repository, or its upstream project, holds the request; a project not read could. */
export function onFork(
  sweep: ViewSnapshot,
  fork: string,
  { forge, requestNumber, url }: PendingRequest["request"],
): boolean {
  const { home, view } = sweep.services?.find(({ service }) => service === fork) ?? {};
  const on =
    forge === "github"
      ? home && `https://github.com/${home.repo}/pull/`
      : view && `${view.upstream}/-/merge_requests/`;
  return !on || requestKey(`${on}${requestNumber}`) === requestKey(url);
}

/** Whether a program repository holds the request: its repository and number, whichever thread opened it. */
export function onRepository(
  repository: string,
  { forge, requestNumber, url }: PendingRequest["request"],
): boolean {
  return (
    forge === "github" &&
    requestKey(`https://github.com/${repository}/pull/${requestNumber}`) === requestKey(url)
  );
}

/** A program repository's pending requests, for the tab that homes it; Overview draws them all. */
export const repositoryPending = (
  threads: readonly ThreadSummary[] | null | undefined,
  sweep: ViewSnapshot | null | undefined,
  repository: string,
): PendingRequest[] =>
  pendingRequests(threads, sweep).filter(({ request }) => onRepository(repository, request));
