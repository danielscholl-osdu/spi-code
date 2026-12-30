// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  branchOf,
  failedOnHead,
  type PlaceFacts,
  type RequestFacts,
  requestHead,
  requestStateNow,
  type ThreadWireEvent,
  threadJourney,
  type ViewSnapshot,
} from "@spi-code/contracts";
import { useEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import { codeLink, programRepository, serviceRepository } from "../components/repository/homes.js";
import { changesStore } from "../panels/thread/changes-store.js";
import { type PublicationState, publicationStore } from "../panels/thread/publication-store.js";
import { clockTime } from "../time.js";
import { requestChecksStore, useRequestChecks } from "./request-checks.js";
import { requestInSweep, requestKey } from "./request-ownership.js";
import { PROGRAM } from "./scopes.js";
import { type ThreadSummary, threadStore } from "./store.js";

const HOST_REPOSITORIES: Readonly<Record<string, string>> = {
  template: "osdu-spi",
  environment: "osdu-spi-stack",
};

type Body = ViewSnapshot | null | undefined;

const projectOf = (url: string | undefined) => {
  if (!url || !URL.canParse(url)) return undefined;
  return new URL(url).pathname.split("/").filter(Boolean).join("/") || undefined;
};

function repositories(scope: string, body: Body): Pick<PlaceFacts, "fork" | "upstream"> {
  const host = HOST_REPOSITORIES[scope];
  const targets = host ? programRepository(body, host) : serviceRepository(body, scope);
  const url = targets && codeLink(targets);
  const fork = targets && url ? { repository: targets.repo, url } : undefined;
  if (host) return { fork };
  const view = body?.services?.find(({ service }) => service === scope)?.view;
  const project = projectOf(view?.upstream);
  if (!view || !project) return { fork };
  const cell = view.cells.find(({ id }) => id === "upstream");
  const behind = cell?.unread ? undefined : /^(\d+) behind$/u.exec(cell?.value ?? "")?.[1];
  const read = body?.areas.find(({ area }) => area === "upstream")?.envelope;
  const at = (read && "observedAt" in read ? read.observedAt : undefined) ?? body?.sweptAt;
  return {
    fork,
    upstream: {
      project,
      url: view.upstream,
      ...(behind !== undefined && at ? { behind: Number(behind), at } : {}),
    },
  };
}

/** What the newest sweep says of a request, and when it read the pull request it says it from. */
function sweptAt(body: Body, scope: string, request: ThreadSummary["thread"]["request"]) {
  if (!body || !request) return undefined;
  const key = requestKey(request.url);
  const pulls = body.services?.find(({ service }) => service === scope)?.work?.pulls;
  const row = pulls?.rows.find(({ url }) => requestKey(url) === key);
  if (!row) {
    if (!requestInSweep(body, request.url)) return undefined;
    return { state: "open" as const, at: body.sweptAt };
  }
  const state = row.state !== "open" ? "finished" : row.draft ? "draft" : "open";
  const finished =
    row.state === "open" ? undefined : ({ as: row.state, at: row.finishedAt } as const);
  return { state, at: pulls?.at, finished } as const;
}

/** The thread with its request as the host last read it, and what the newest read says of that request. */
function currentRequest(
  { thread }: ThreadSummary,
  publication: PublicationState | undefined,
  readAt: number,
  body: Body,
) {
  const ready = publication?.state === "ready" ? publication : undefined;
  const request = ready?.request ?? thread.request;
  const swept = sweptAt(body, thread.scope, request);
  const sweptLast = Date.parse(swept?.at ?? "") > readAt;
  return {
    thread: request ? { ...thread, request } : thread,
    // The later read decides; the host asks the forge about no request a thread started from.
    requestState:
      !request || !ready || sweptLast || thread.landsIn?.target === "request"
        ? swept?.state
        : ready.opens !== "none"
          ? ("finished" as const)
          : swept?.state === "finished"
            ? ("open" as const)
            : swept?.state,
    swept,
  };
}

/** The newest push a journal holds of the branch the thread has now. */
function lastPush(events: readonly ThreadWireEvent[] | undefined) {
  if (!events?.length) return "not read";
  for (let at = events.length - 1; at >= 0; at--) {
    const event = events[at];
    if (event?.type === "thread.pushed") return event;
    if (event?.type === "thread.landed" || event?.type === "thread.discarded") return undefined;
  }
  return undefined;
}

/** A thread's request as the rail has it: which one it is, its state and its newest head's failures. */
export function useThreadRequest(
  summary: ThreadSummary,
  body: Body,
): {
  thread: ThreadSummary["thread"];
  /** "not read": nothing says it, not even the thread's own record. */
  state: PlaceFacts["requestState"] | "not read";
  failed: number | undefined;
} {
  const { id } = summary;
  const publication = useStore(publicationStore, (state) => state.publications[id]);
  const readAt = useStore(publicationStore, (state) => state.readAt[id] ?? 0);
  const requestRead = useStore(requestChecksStore, (state) => state.views[id]);
  const { pushedHead } = summary.thread;
  const pushed = useStore(threadStore, (state) =>
    pushedHead ? lastPush(state.events[id]) : undefined,
  );
  return useMemo(() => {
    // Without its journal, the head on record was pushed no later than the last the thread did.
    const push = pushed === "not read" ? { head: pushedHead, at: summary.updatedAt } : pushed;
    const journey = push ? { push } : {};
    const read = currentRequest(summary, publication, readAt, body);
    const head = requestHead({ thread: read.thread, journey, requestRead });
    // A read of the branch at another head says nothing of the request as it is now.
    const current = publication?.state === "ready" && !!head && publication.observedHead === head;
    const recorded = summary.thread.request ? summary : { ...summary, thread: read.thread };
    const { thread, requestState, swept } = current
      ? read
      : currentRequest(recorded, undefined, readAt, body);
    const facts: RequestFacts = {
      thread,
      journey,
      requestState,
      requestSweptAt: swept?.at,
      requestRead,
    };
    const unsaid = current || summary.thread.request ? undefined : "not read";
    return { thread, state: requestStateNow(facts) ?? unsaid, failed: failedOnHead(facts) };
  }, [summary, publication, readAt, body, requestRead, pushed, pushedHead]);
}

export const placeScope = (scope: string): PlaceFacts["scope"] =>
  scope === PROGRAM
    ? "program"
    : scope === "template" || scope === "environment"
      ? scope
      : "service";

const clock = (at: string | number) => clockTime(at, { hint: false });

/** Reads the branch and where it goes when the thread opens, when it lands, when a turn ends and when a push did. */
function useBranchReads(id: string, summary: ThreadSummary | undefined, running: boolean) {
  const branch = branchOf(summary?.thread.landsIn)?.branch;
  const last = useRef<{ id: string; branch: string | undefined; running: boolean }>(undefined);
  useEffect(() => {
    const was = last.current;
    last.current = { id, branch, running };
    const known = changesStore.getState().changes[id];
    if (!branch) {
      if (known && known.state !== "asking") changesStore.getState().refresh(id);
      return;
    }
    if (was?.id === id && was.branch === branch && !(was.running && !running)) return;
    changesStore.getState().refresh(id);
    publicationStore.getState().read(id);
  }, [id, branch, running]);
  const publishing = useStore(
    publicationStore,
    (state) => state.outcomes[id]?.outcome === "publishing",
  );
  const pushing = useRef<string>(undefined);
  useEffect(() => {
    if (!publishing && pushing.current === id) changesStore.getState().refresh(id);
    pushing.current = publishing ? id : undefined;
  }, [id, publishing]);
}

/** Everything the card, the bar and the rail draw a thread's place from. */
export function usePlaceFacts(
  id: string,
  summary: ThreadSummary | undefined,
  events: readonly ThreadWireEvent[] | undefined,
  running: boolean,
  body: Body,
  /** How many turns and waits ended; each new end reads the request again. */
  ends: number,
): PlaceFacts | undefined {
  useBranchReads(id, summary, running);
  const changes = useStore(changesStore, (state) => state.changes[id]);
  const publication = useStore(publicationStore, (state) => state.publications[id]);
  const requestRead = useRequestChecks(id, ends);
  const readAt = useStore(publicationStore, (state) => state.readAt[id] ?? 0);
  /** The last whole read, which stands while the host reads again. */
  const held = useRef<{ id: string; changes: typeof changes }>(undefined);
  if (changes && changes.state !== "reading") held.current = { id, changes };
  const read =
    changes?.state === "reading" && held.current?.id === id ? held.current.changes : changes;
  const journey = useMemo(() => threadJourney(events ?? []), [events]);
  return useMemo(() => {
    if (!summary) return undefined;
    const { thread, requestState, swept } = currentRequest(summary, publication, readAt, body);
    const scope = placeScope(thread.scope);
    return {
      scope,
      thread,
      journey,
      changes: read,
      publication,
      ...(scope === "program" ? {} : repositories(thread.scope, body)),
      requestState,
      requestSweptAt: swept?.at,
      finished: swept?.finished,
      requestRead,
      live:
        summary.status === "Waiting on you"
          ? "waiting"
          : running
            ? branchOf(thread.landsIn)
              ? "editing"
              : "reading"
            : undefined,
      clock,
    };
  }, [summary, journey, read, publication, readAt, requestRead, body, running]);
}
