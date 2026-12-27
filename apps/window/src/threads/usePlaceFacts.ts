// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  branchOf,
  type PlaceFacts,
  type ThreadWireEvent,
  threadJourney,
  type ViewSnapshot,
} from "@spi-code/contracts";
import { useEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import { codeLink, programRepository, serviceRepository } from "../components/repository/homes.js";
import { changesStore } from "../panels/thread/changes-store.js";
import { publicationStore } from "../panels/thread/publication-store.js";
import { clockTime } from "../time.js";
import { requestInSweep, requestKey } from "./request-ownership.js";
import { PROGRAM } from "./scopes.js";
import type { ThreadSummary } from "./store.js";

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

/** What the newest sweep says of a request; nothing until one read it. */
export function sweptRequest(
  body: Body,
  scope: string,
  request: ThreadSummary["thread"]["request"],
): PlaceFacts["requestState"] {
  if (!body || !request) return undefined;
  const key = requestKey(request.url);
  const row = body.services
    ?.find(({ service }) => service === scope)
    ?.work?.pulls.rows.find(({ url }) => requestKey(url) === key);
  if (row) return row.state !== "open" ? "finished" : row.draft ? "draft" : "open";
  return requestInSweep(body, request.url) ? "open" : undefined;
}

export const placeScope = (scope: string): PlaceFacts["scope"] =>
  scope === PROGRAM
    ? "program"
    : scope === "template" || scope === "environment"
      ? scope
      : "service";

const clock = (at: string | number) => clockTime(at, { hint: false });

/** Reads the branch and where it goes when the thread opens, when it lands, when a turn or a push ends and when a sweep finds its request finished. */
function useBranchReads(
  id: string,
  summary: ThreadSummary | undefined,
  running: boolean,
  finished: boolean,
) {
  const branch = branchOf(summary?.thread.landsIn)?.branch;
  const last = useRef<{
    id: string;
    branch: string | undefined;
    running: boolean;
    finished: boolean;
  }>(undefined);
  useEffect(() => {
    const was = last.current;
    last.current = { id, branch, running, finished };
    const known = changesStore.getState().changes[id];
    if (!branch) {
      if (known && known.state !== "asking") changesStore.getState().refresh(id);
      return;
    }
    const ended = (was?.running && !running) || (finished && !was?.finished);
    if (was?.id === id && was.branch === branch && !ended) return;
    changesStore.getState().refresh(id);
    publicationStore.getState().read(id);
  }, [id, branch, running, finished]);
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
): PlaceFacts | undefined {
  const changes = useStore(changesStore, (state) => state.changes[id]);
  const publication = useStore(publicationStore, (state) => state.publications[id]);
  const ready = publication?.state === "ready" ? publication : undefined;
  const request = ready?.request ?? summary?.thread.request;
  const swept = summary && sweptRequest(body, summary.thread.scope, request);
  useBranchReads(id, summary, running, swept === "finished");
  /** The last whole read, which stands while the host reads again. */
  const held = useRef<{ id: string; changes: typeof changes }>(undefined);
  if (changes && changes.state !== "reading") held.current = { id, changes };
  const read =
    changes?.state === "reading" && held.current?.id === id ? held.current.changes : changes;
  const journey = useMemo(() => threadJourney(events ?? []), [events]);
  return useMemo(() => {
    if (!summary) return undefined;
    const thread = request ? { ...summary.thread, request } : summary.thread;
    const scope = placeScope(thread.scope);
    return {
      scope,
      thread,
      journey,
      changes: read,
      publication,
      ...(scope === "program" ? {} : repositories(thread.scope, body)),
      // The host asks the forge about every request but one the thread started from.
      requestState:
        !request || !ready || thread.landsIn?.target === "request"
          ? swept
          : ready.opens !== "none"
            ? "finished"
            : swept === "finished"
              ? "open"
              : swept,
      live: running ? (branchOf(thread.landsIn) ? "editing" : "reading") : undefined,
      clock,
    };
  }, [summary, journey, read, publication, ready, request, swept, body, running]);
}
