// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CanWaitCause, CanWaitCauses, Reading, ViewSnapshot } from "@spi-code/contracts";
import { useStore } from "zustand";
import type { OpenSelection } from "../../app/navigation.js";
import type { PlaceGroup, PlaceGroupItem, PlaceItem } from "../../components/place/Place.js";
import { repositoryPending } from "../../threads/request-ownership.js";
import { threadStore } from "../../threads/store.js";
import { CanWait, NotRead } from "../today/CanWait.js";
import { PendingRows } from "../today/Table.js";
import { STACK, stackRepository } from "./opening.js";
import "../today/table.css";

const NO_CAUSES: CanWaitCauses["notRead"] = {
  release: [],
  dependabot: [],
  other: [],
  issue: [],
  alert: [],
};

/** osdu-spi-stack's own Backlog rows, as core homes them on the environment. */
const stackCauses = (snapshot: ViewSnapshot): CanWaitCause[] =>
  snapshot.briefing.today?.causes?.rows.filter(({ home }) => home === "environment") ?? [];

/** osdu-spi-stack's PR list was not read whole this sweep. */
export const stackPullsUnread = (snapshot: ViewSnapshot): boolean =>
  stackCauses(snapshot).some(
    ({ kind, retainedFrom, forks }) =>
      kind !== "issue" && (retainedFrom !== undefined || forks.some(({ notRead }) => notRead)),
  );

/** Today's lines could not prove osdu-spi-stack's action rows: none were projected, or its PR list was not read. */
const stackUnread = (snapshot: ViewSnapshot): boolean =>
  !snapshot.briefing.lines || stackPullsUnread(snapshot);

/**
 * The environment's waiting items and osdu-spi-stack's own action rows as one To do, each once:
 * a stack row the environment's reading already holds is not drawn again. A stack row on a blocked
 * line goes to Blocked. A source that was not read says so in To do, unless the place's own first
 * line already says the environment was not read.
 */
export function stackGroups(
  snapshot: ViewSnapshot,
  reading: Reading,
  placeUnread = false,
): PlaceGroup[] {
  const own = reading.content?.items ?? [];
  const held = new Set([
    ...(reading.content?.itemIds ?? []),
    ...own.flatMap(({ id, ids }) => [id, ...ids]),
  ]);
  const items = [...snapshot.briefing.focus, ...snapshot.briefing.rest];
  const members = (snapshot.briefing.lines ?? []).flatMap((line) =>
    line.members
      .filter(({ home }) => home === "environment")
      .map((member) => ({ line, member, ids: [member.id, ...member.ids] })),
  );
  const withRequest = (item: Omit<PlaceItem, "group">, group: string): PlaceGroupItem => {
    const primary = members.find(({ ids }) => ids.includes(item.id))?.member.primary;
    const request = primary?.kind === "pr" || primary?.kind === "mr" ? primary.url : undefined;
    return { ...item, group, ...(request ? { request } : {}) };
  };
  const blocked: PlaceGroupItem[] = [];
  const todo = own.map((item) => withRequest(item, "To do"));
  for (const { line, ids } of members) {
    if (ids.some((id) => held.has(id))) continue;
    const item = items.find(({ id }) => ids.includes(id));
    if (!item) continue;
    for (const id of [...ids, item.id]) held.add(id);
    if (line.section === "blocked") blocked.push(withRequest(item, "Blocked"));
    else todo.push(withRequest(item, "To do"));
  }
  const environmentUnread = reading.content === null && !placeUnread;
  const unread = stackUnread(snapshot);
  const notes = (environmentUnread || unread) && (
    <>
      {environmentUnread && (
        <NotRead
          what="Waiting work"
          forks={[snapshot.briefing.environment.words?.place ?? "Environment"]}
        />
      )}
      {unread && <NotRead what="Pull requests" forks={[STACK]} />}
    </>
  );
  return [
    ...(blocked.length ? [{ label: "Blocked", items: blocked }] : []),
    ...(todo.length || notes ? [{ label: "To do", items: todo, notes }] : []),
  ];
}

/** Where an old Repositories selection on osdu-spi-stack opens on Stack: the row that draws it, else nothing. */
export function stackRowOf(snapshot: ViewSnapshot, rline: string): OpenSelection | null {
  const [, repository, kind, repo, number] =
    /^([^|]+)\|(issue|pr):([^:/]+\/[^:/]+):(\d+)$/.exec(rline) ?? [];
  if (repository !== STACK || !repo || !number) return null;
  const url =
    `https://github.com/${repo}/${kind === "pr" ? "pull" : "issues"}/${number}`.toLowerCase();
  const same = (other: string | undefined) => other?.toLowerCase() === url;
  for (const line of snapshot.briefing.lines ?? [])
    for (const member of line.members)
      if (member.home === "environment" && (same(member.subject) || same(member.primary?.url)))
        return { kind: "item", id: member.id };
  const cause = stackCauses(snapshot).find(({ forks }) =>
    forks.some(({ objects }) => objects.some((object) => same(object.url))),
  );
  return cause ? { kind: "cause", id: cause.id } : null;
}

/** The repository's slug: the configured program repository, else its own rows or a line the sweep read on it. */
function stackSlug(snapshot: ViewSnapshot): string | undefined {
  const configured = snapshot.security?.repositories.find(
    ({ name, program }) => program && name === STACK,
  )?.url;
  if (configured && URL.canParse(configured)) return new URL(configured).pathname.slice(1);
  const own = stackCauses(snapshot).find(({ repository }) => repository)?.repository;
  if (own) return own;
  const url = stackRepository(snapshot);
  return url ? new URL(url).pathname.slice(1) : undefined;
}

/** osdu-spi-stack's pending requests, then its Backlog rows. */
export function StackRows({ snapshot }: { snapshot: ViewSnapshot }) {
  const threads = useStore(threadStore, (state) => state.threads);
  const slug = stackSlug(snapshot);
  const pending = slug ? repositoryPending(threads, snapshot, slug) : [];
  const rows = stackCauses(snapshot);
  if (!pending.length && !rows.length) return null;
  const services = new Set(snapshot.stations.map(({ service }) => service));
  return (
    <div className="today-table stack-rows">
      <PendingRows shown={pending} head={pending.length > 0} />
      {rows.length > 0 && (
        <CanWait
          causes={{ rows, notRead: NO_CAUSES }}
          snapshot={snapshot}
          services={services}
          head={!pending.length}
        />
      )}
    </div>
  );
}
