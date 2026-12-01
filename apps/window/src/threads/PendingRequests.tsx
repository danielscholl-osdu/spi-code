// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { useStore } from "zustand";
import { navigate } from "../app/navigation.js";
import { onFork, type PendingRequest, pendingRequests } from "./request-ownership.js";
import { threadStore } from "./store.js";
import "./request-owner.css";

export function usePendingRequests(
  sweep: ViewSnapshot | null | undefined,
  scope?: string,
): PendingRequest[] {
  const threads = useStore(threadStore, (state) => state.threads);
  return pendingRequests(threads, sweep).filter(
    ({ thread }) => scope === undefined || thread.thread.scope === scope,
  );
}

/** A fork's pending requests on its own forge paths. */
export function useForkPending(
  sweep: ViewSnapshot,
  fork: string,
  forge?: "github" | "gitlab",
): PendingRequest[] {
  return usePendingRequests(sweep, fork).filter(
    ({ request }) =>
      (forge === undefined || request.forge === forge) && onFork(sweep, fork, request),
  );
}

/**
 * Requests threads opened that this sweep has not read: dashed, from the thread store, until a
 * sweep's PR or MR row holds it and its RequestOwner draws it solid, its record says it finished, or
 * its threads are marked done.
 */
export function PendingList({ shown }: { shown: readonly PendingRequest[] }) {
  if (!shown.length) return null;
  return (
    <ul className="request-pending-list" aria-label="Opened by threads">
      {shown.map((entry) => (
        <Pending key={entry.key} entry={entry} />
      ))}
    </ul>
  );
}

export function PendingRequests({
  sweep,
  scope,
}: {
  sweep: ViewSnapshot | null | undefined;
  scope: string;
}) {
  return <PendingList shown={usePendingRequests(sweep, scope)} />;
}

function Pending({ entry: { thread, request } }: { entry: PendingRequest }) {
  const github = request.forge === "github";
  const title = thread.thread.title ?? "Untitled thread";
  return (
    <li className="request-pending" data-state="pending" data-request={request.url}>
      <span className="request-pending-tag">{github ? "pull request" : "merge request"}</span>
      <span>
        <button
          type="button"
          title={request.url}
          onClick={() => navigate({ kind: "thread", id: thread.id })}
        >
          {title} · {github ? "#" : "!"}
          {request.requestNumber}
        </button>
        <span className="request-pending-sub">
          opened by the thread · pending · not yet in a sweep
        </span>
      </span>
    </li>
  );
}
