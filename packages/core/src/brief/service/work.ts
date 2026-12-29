// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow, ServiceSection, ServiceView } from "@spi-code/contracts";
import type { ViewInput } from "./index.js";
import type { ForkMember } from "./members.js";
import { inWords } from "./present.js";
import { activity, DAY, gateIn, heldGroups, inOrder, openRow, type Past, type TabSection, within } from "./request-rows.js";
import { LOOKS, type Open, type Requests } from "./requests.js";

type Page = NonNullable<ServiceView["work"]>;
/** The requests' unread sources that hide an action row; approvals hide no Blocked one. */
const HIDES: Readonly<Record<"blocked" | "todo", ReadonlySet<string>>> = Object.freeze({
  blocked: new Set(["pull requests", "issues", "checks", "template"]),
  todo: new Set(["pull requests", "issues", "checks", "template", "approvals"]),
});

const pastLists = ({ past, closed }: Requests): { merges: Past; closes: Past } => ({
  merges: { ...past, source: "merged pull requests", heldAs: "Merged pull requests" },
  closes: { ...closed, source: "closed issues", heldAs: "Closed issues" },
});

/** A Today member's own row under its request's title; its next move stays on Overview. */
function actionRow({ next: _, ...row }: ServiceRow, open: Open | undefined, url: string): ServiceRow {
  const [, kind, number] = /\/(pull|issues)\/(\d+)$/.exec(url) ?? [];
  const route = `${kind === "pull" ? "pulls" : "issues"}:${number}`;
  const look = open && LOOKS[open.part];
  const labels = open?.issue?.labels.join(", ");
  return {
    ...row, ids: [...(row.ids ?? []), route, url],
    ...(open && look ? { what: open.title, part: look.one, icon: look.icon } : {}),
    ...(open?.issue ? { notes: labels ? [{ text: labels }] : [] } : {}),
  };
}

/** PRs and issues: each open request once, in the section its member, its flight or nothing gives it. */
export function workPage(
  input: ViewInput, members: readonly ForkMember[], needs: readonly ServiceSection[], moving: ServiceSection | undefined,
): Page {
  const { fork, now, requests, evidence, line } = input;
  const open = [...requests.pulls.rows, ...requests.issues.rows];
  const byUrl = new Map(open.map((request) => [request.url, request]));
  const held = ({ pr }: Open) => !(pr ? requests.pulls : requests.issues).read;
  const own = new RegExp(`^https://github\\.com/${line.fork.repo}/(pull|issues)/\\d+$`, "i");
  const claimed = new Map<string, Open | undefined>();

  const claim = (section: ServiceSection): TabSection[] => {
    const rows = section.rows.flatMap((row) => {
      const url = members.find(({ id }) => id === row.id)?.member?.primary?.url;
      const request = url ? byUrl.get(url) : undefined;
      const kept = !!row.held && !!url && own.test(url) &&
        members.some(({ id, held: from }) => id === row.id && from?.some((source) => source === "pulls" || source === "issues" || source === "record"));
      if (!url || claimed.has(url) || !(request || kept)) return [];
      claimed.set(url, request);
      return [actionRow(row, request, url)];
    });
    if (!rows.length) return [];
    const keptRows = rows.filter((row) => row.held);
    return [{
      id: section.id, label: section.label, rows: rows.filter((row) => !row.held),
      ...(keptRows.length && section.held ? { held: [{ ...section.held, rows: keptRows }] } : {}),
    }];
  };
  const actions = needs.flatMap(claim);
  const flights = (moving?.rows ?? []).flatMap((row) => {
    const request = row.link?.kind === "pr" ? byUrl.get(row.link.url) : undefined;
    if (!request || claimed.has(request.url)) return [];
    claimed.set(request.url, request);
    return [actionRow(row, request, request.url)];
  });

  const { merges, closes } = pastLists(requests);
  const from = now.getTime() - 14 * DAY;
  const drawn = new Set([...byUrl.keys(), ...claimed.keys(), ...within(merges.rows, from, now.getTime()).map(({ url }) => url)]);
  const riding = new Map(requests.issues.rows.flatMap((issue): [string, Open][] => {
    const pr = claimed.has(issue.url) ? undefined : requests.companions.get(issue.url);
    return pr && drawn.has(pr) ? [[pr, issue]] : [];
  }));
  const rides = new Set([...riding.values()].map(({ url }) => url));
  const ridden = (row: ServiceRow): ServiceRow => {
    const tracker = riding.get(row.link?.url ?? "");
    return tracker ? { ...row, ids: [...(row.ids ?? []), tracker.route, tracker.url, `can:repositories:${tracker.url}`] } : row;
  };
  const rest = open.filter(({ url }) => !claimed.has(url) && !rides.has(url)).sort(inOrder);
  const unread = (["pulls", "issues"] as const).flatMap((kind) => {
    const list = requests[kind];
    const word = kind === "pulls" ? "pull requests" : "issues";
    if (list.read) return list.whole ? [] : [`every one of ${fork}'s ${word}`];
    return rest.some((request) => held(request) && !!request.pr === (kind === "pulls")) ? [] : [`${fork}'s ${word}`];
  });
  const current = rest.filter((request) => !held(request)).map((request) => ({
    runs: gateIn(input, request, false)?.kind === "running", row: openRow(input, request, false),
  }));
  const automated = [...flights, ...current.filter(({ runs }) => runs).map(({ row }) => row)];
  const backlog: TabSection = {
    id: "can-wait", label: "Backlog", ...(unread.length ? { gap: unread.join(" and ") } : {}),
    rows: current.filter(({ runs }) => !runs).map(({ row }) => row),
  };
  const kept = heldGroups(input, rest.filter(held).map((request) => ({
    ...openRow(input, request, true), from: request.pr ? "pulls" as const : "issues" as const,
  })));
  if (kept.length) backlog.held = kept;

  const sections = ([
    ...actions,
    ...(automated.length ? [{ id: "moving" as const, label: "Automation", rows: automated }] : []),
    ...(backlog.rows.length || kept.length || unread.length ? [backlog] : []),
  ] as TabSection[]).map((section): TabSection => ({
    ...section, rows: section.rows.map(ridden),
    ...(section.held ? { held: section.held.map((group) => ({ ...group, rows: group.rows.map(ridden) })) } : {}),
  }));
  const done = activity(input, [merges, closes], riding);

  const shown = sections.flatMap(({ rows }) => rows);
  const sum = (id: TabSection["id"]) => sections.filter((section) => section.id === id)
    .flatMap(({ rows }) => rows).reduce((n, { status: [pair] }) => n + (pair?.count.n ?? 0), 0);
  const hides = (kinds: ReadonlySet<string>) => evidence.gaps.some(({ text }) => kinds.has(text)) ||
    !requests.pulls.whole || !requests.issues.whole;
  const maybe = rest.filter((request) => !held(request) && requests.unpaired(request)).length;
  return {
    chip: {
      blocked: { n: sum("blocked"), atLeast: hides(HIDES.blocked) },
      todo: { n: sum("waiting"), atLeast: hides(HIDES.todo) },
      open: { n: shown.length - maybe, atLeast: !requests.pulls.whole || !requests.issues.whole || maybe > 0 },
    },
    sections: (done ? [...sections, done] : sections).map(inWords),
  };
}
