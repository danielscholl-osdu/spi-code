// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CanWaitCause, Reading, TodayLine, ViewSnapshot } from "@spi-code/contracts";
import type { OpenSelection } from "../../app/navigation.js";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { NotRead } from "../today/CanWait.js";
import { homeLines, TodayTable, usePending } from "../today/Table.js";
import { STACK, stackRepository } from "./opening.js";

const NOTHING_OPEN = "Nothing open: no pull requests or issues.";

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

/** The environment's items no line of core's holds, as To do rows, so the table holds each once. */
function unlined(snapshot: ViewSnapshot, reading: Reading): TodayLine[] {
  const held = new Set(
    (snapshot.briefing.lines ?? []).flatMap(({ members }) =>
      members.flatMap(({ id, ids }) => [id, ...ids]),
    ),
  );
  return (reading.content?.items ?? [])
    .filter(({ id }) => !held.has(id))
    .map(({ id, ids, title, cause, effect, next, evidence, subject }) => {
      const primary =
        evidence.find(({ url }) => url === subject) ??
        evidence.find(({ kind }) => kind !== undefined && kind !== "other");
      return {
        id: `environment:${id}`,
        section: "waiting",
        subject: STACK,
        headline: title,
        detail: next,
        cause,
        effect,
        steps: [next],
        members: [
          {
            id,
            ids,
            fork: STACK,
            home: "environment",
            ...(primary?.kind ? { primary: { ...primary, kind: primary.kind } } : {}),
            cause,
            effect,
            steps: [next],
            evidence: { areas: [], attributed: "item", notRead: [] },
          },
        ],
      } satisfies TodayLine;
    });
}

/**
 * The environment's items and osdu-spi-stack's own rows in Overview's form, each in the section
 * core's line gives it. A source that was not read says so under To do, unless the place's own
 * first line already says the environment was not read.
 */
export function StackTable({
  snapshot,
  reading,
  placeUnread = false,
}: {
  snapshot: ViewSnapshot;
  reading: Reading;
  placeUnread?: boolean;
}) {
  const environmentUnread = reading.content === null && !placeUnread;
  const unread = stackUnread(snapshot);
  const paired = snapshot.briefing.environment.lanes.find(({ id }) => id === "upgrade")?.next;
  const extra = unlined(snapshot, reading);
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
  const pending = usePending(snapshot, "environment").length > 0;
  const { ownEmpty, ownIssues } = snapshot.briefing.environment;
  const quiet =
    snapshot.briefing.lines !== undefined &&
    homeLines(snapshot.briefing.lines, "environment").length === 0 &&
    extra.length === 0 &&
    !pending &&
    stackCauses(snapshot).length === 0 &&
    !notes;
  if (quiet && ownIssues) {
    const issues = `${ownIssues} ${ownIssues === 1 ? "issue" : "issues"}`;
    const repository = stackRepository(snapshot);
    return (
      <p className="env-quiet">
        {"No pull requests \u00b7 "}
        {repository ? (
          <LinkPill
            link={{ kind: "issue", label: issues, url: `${repository}/issues` }}
            label={issues}
          />
        ) : (
          issues
        )}
      </p>
    );
  }
  const calm = quiet && ownEmpty === true ? NOTHING_OPEN : null;
  return (
    <TodayTable
      snapshot={snapshot}
      home="environment"
      hideEmpty
      calm={calm}
      notes={notes || undefined}
      own={{ waits: paired?.waits ? { url: paired.pr.url, text: paired.waits } : undefined }}
      more={extra}
    />
  );
}

/** Every item id the Stack table draws, so the place's fresh list does not draw one twice. */
export function stackRowIds(snapshot: ViewSnapshot, reading: Reading): string[] {
  return [
    ...homeLines(snapshot.briefing.lines ?? [], "environment"),
    ...unlined(snapshot, reading),
  ].flatMap(({ members }) => members.flatMap(({ id, ids }) => [id, ...ids]));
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
