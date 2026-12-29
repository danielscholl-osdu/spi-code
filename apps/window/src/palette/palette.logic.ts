// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT
//
// Copyright (c) 2026 T3 Tools Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import type { Briefing, ViewSnapshot } from "@spi-code/contracts";
import { treeServices } from "../app/queue.js";
import {
  DEFAULT_REGISTRY,
  isReachable,
  PLACES,
  programRepositoryTab,
  type Registry,
  type Route,
  routeLabel,
  TODAY_TAB_LABELS,
  type TodayRoute,
} from "../app/routes.js";
import {
  PROGRAM_REPOSITORIES,
  programRepository,
  repositoryName,
  serviceRepository,
} from "../components/repository/homes.js";
import { pinOf } from "../store/pins.js";
import { plainTitle } from "../text.js";
import { knownRollouts } from "../threads/rollout.js";
import { scopeLabel } from "../threads/scopes.js";
import { statusWord } from "../threads/status.js";
import type { RolloutCommit, ThreadSummary } from "../threads/store.js";
import { TABS, type TabFigures } from "../views/service/tabs.js";
import { openRequests } from "../views/service/work.logic.js";
import { causeNotRead, causeRow } from "../views/today/CanWait.js";
import { rowWhere } from "../views/today/parts.js";
import { drawnCauses } from "../views/today/Table.js";
import { foldSearchQuery, rankSearchGroups, scoreSearchTerms } from "./search.js";

export type PaletteTarget =
  | { kind: "route"; route: Route }
  | { kind: "line"; id: string }
  | { kind: "cause"; id: string }
  | { kind: "ask"; text: string }
  | { kind: "link"; url: string }
  | { kind: "rollout"; sha: string }
  | { kind: "settings" };

export type PaletteItem = {
  value: string;
  label: string;
  /** The muted text at the row's right edge. */
  kind: string;
  /** Extra words the query may match besides the label. */
  keywords: readonly string[];
  external?: string;
  count?: number | string | null;
  /** Printed in place of a count, as the tab bar prints them. */
  figures?: TabFigures;
  children?: PaletteGroup;
  target: PaletteTarget;
  /** The service ⌘↩ pins besides opening it; no other result pins anything. */
  pin?: string;
};

export type PaletteGroup = {
  value:
    | "go-to"
    | "services"
    | "repository"
    | "threads"
    | "blocked"
    | "waiting"
    | "can-wait"
    | "ask"
    | `on:${string}`;
  label: string;
  items: PaletteItem[];
};

const TODAY: Route = { kind: "today" };

/** Words besides a tab's name that find it: the place or repository it carries. */
const TAB_KEYWORDS: Readonly<Record<keyof typeof TODAY_TAB_LABELS, readonly string[]>> = {
  yours: ["Yours"],
  forks: [],
  template: ["osdu-spi", "Engineering system"],
  stack: ["Environment", "osdu-spi-stack"],
  releases: ["Release months"],
  security: ["Alerts"],
};

/** Each of Today's tabs, as a Today result with no pin. */
function todayTabItems(): PaletteItem[] {
  return (Object.keys(TODAY_TAB_LABELS) as (keyof typeof TODAY_TAB_LABELS)[]).map((tab) => {
    const route: TodayRoute = { kind: "today", ...(tab === "yours" ? {} : { tab }) };
    return {
      value: `route:today:${tab}`,
      label: TODAY_TAB_LABELS[tab],
      kind: "Today",
      keywords: TAB_KEYWORDS[tab],
      target: { kind: "route", route },
    };
  });
}
/** Settings is a dialog, not a place: Find opens it on Readiness, where Setup now lives. */
const SETTINGS: PaletteItem = {
  value: "settings",
  label: "Settings",
  kind: "Readiness",
  keywords: ["Setup", "Appearance"],
  target: { kind: "settings" },
};

type SnapshotBody = {
  briefing: Pick<Briefing, "lines" | "today">;
  tree?: readonly { id: string }[] | undefined;
};

function routeItem(route: Route, kind: string, keywords: readonly string[] = []): PaletteItem {
  const label = routeLabel(route);
  const id = route.kind === "service" ? route.id : "";
  const pin = pinOf(route);
  return {
    value: `route:${route.kind}${id ? `:${id}` : ""}`,
    label,
    kind,
    keywords,
    target: { kind: "route", route },
    ...(pin ? { pin } : {}),
  };
}

function serviceChildren(
  body: ViewSnapshot,
  id: string,
  threads: readonly ThreadSummary[] | null,
): PaletteGroup | undefined {
  const service = body.services?.find((entry) => entry.service === id);
  if (!service?.home) return undefined;
  const items: PaletteItem[] = [];
  for (const { row, route } of openRequests({ snapshot: body, id })) {
    items.push({
      value: `on:${id}:${route.tab}:${route.row}`,
      label: `${route.tab === "pulls" ? "PR" : "Issue"} #${route.row} · ${row.what}`,
      kind: "",
      keywords: [id],
      ...(row.link ? { external: row.link.url } : {}),
      target: { kind: "route", route: { kind: "service", id, ...route } },
    });
  }
  for (const tab of TABS) {
    const props = { id, home: service.home, view: service.view, snapshot: body, threads };
    const figures = tab.figures?.(props);
    const count = tab.count?.(props);
    if (!figures && count === undefined) continue;
    items.push({
      value: `on:${id}:${tab.id}`,
      label: tab.label,
      kind: "",
      keywords: [id],
      ...(figures ? { figures } : {}),
      ...(count === undefined ? {} : { count }),
      target: { kind: "route", route: { kind: "service", id, tab: tab.id } },
    });
  }
  return { value: `on:${id}`, label: `On ${id}`, items };
}

/**
 * Each repository core read, osdu-spi and osdu-spi-stack then the forks: its Code and Pull
 * requests pages, found by its name or by its service's or tab's.
 */
function repositoryGroup(body: ViewSnapshot, services: readonly string[]): PaletteGroup {
  const homes = [
    ...PROGRAM_REPOSITORIES.map((name) => ({
      targets: programRepository(body, name),
      also: TODAY_TAB_LABELS[programRepositoryTab(name)?.tab ?? "yours"],
    })),
    ...services.map((id) => ({ targets: serviceRepository(body, id), also: id })),
  ];
  const items = homes.flatMap(({ targets, also }) => {
    if (!targets) return [];
    const name = repositoryName(targets);
    const pages = [
      [`Open ${name} on GitHub`, "code"],
      [`${name} pull requests`, "pulls"],
    ] as const;
    return pages.flatMap(([label, page]) => {
      const url = targets.github.find(({ id }) => id === page)?.url;
      if (!url) return [];
      return [
        {
          value: `repository:${targets.repo}:${page}`,
          label,
          kind: "GitHub",
          keywords: [targets.repo, also],
          external: url,
          target: { kind: "link", url } as const,
        },
      ];
    });
  });
  return { value: "repository", label: "Repository", items };
}

/** Every thread the host lists, by title, with its scope muted at the right. */
function threadGroup(threads: readonly ThreadSummary[]): PaletteGroup {
  return {
    value: "threads",
    label: "Threads",
    items: threads
      .filter(({ status }) => status !== "Can't be read")
      .map((item) => {
        const { id, thread } = item;
        const word = statusWord(item);
        return {
          value: `thread:${id}`,
          label: thread.title ?? "Untitled thread",
          kind: scopeLabel(thread.scope),
          keywords: word ? [word] : [],
          target: { kind: "route", route: { kind: "thread", id } },
        };
      }),
  };
}

/** The row ↵ on a sentence asks Copilot with: a draft holding it, in the scope ⌘N would pick. */
export function askGroup(query: string, scope: string): PaletteGroup | undefined {
  const text = query.trim();
  if (!text) return undefined;
  return {
    value: "ask",
    label: "Ask",
    items: [
      {
        value: "ask",
        label: "Ask Copilot",
        kind: scopeLabel(scope),
        keywords: [],
        target: { kind: "ask", text },
      },
    ],
  };
}

/** Today's Blocked, To do and Backlog rows, in Today's order and words. */
function todayGroups(briefing: SnapshotBody["briefing"] | undefined): PaletteGroup[] {
  const lines = briefing?.lines ?? [];
  const sections = [
    { value: "blocked", label: "Blocked" },
    { value: "waiting", label: "To do" },
  ] as const;
  const groups: PaletteGroup[] = sections.map(({ value, label }) => ({
    value,
    label,
    items: lines
      .filter(({ section }) => section === value)
      .map((line) => ({
        value: `line:${line.id}`,
        label: `${rowWhere(line)} · ${plainTitle(line.what ?? line.headline)}`,
        kind: "",
        keywords: [
          ...new Set([
            plainTitle(line.headline),
            ...(line.detail ? [line.detail] : []),
            ...(line.forks ?? line.members.map(({ fork }) => fork)),
          ]),
        ],
        target: { kind: "line", id: line.id },
      })),
  }));
  const causes = briefing && drawnCauses(briefing);
  groups.push({
    value: "can-wait",
    label: "Backlog",
    items: (causes?.rows ?? []).map((cause) => {
      const { where, what, detail } = causeRow(cause, causes ? causeNotRead(causes, cause) : []);
      return {
        value: `cause:${cause.id}`,
        label: [where, what, detail].filter(Boolean).join(" · "),
        kind: "",
        keywords: [
          plainTitle(cause.headline),
          ...cause.forks.map(({ fork }) => fork),
          ...new Set([
            ...(cause.groups ?? []).flatMap(({ label }) => label ?? []),
            ...cause.forks.flatMap(({ objects }) => objects.flatMap(({ what }) => what ?? [])),
          ]),
        ],
        target: { kind: "cause", id: cause.id },
      };
    }),
  });
  return groups;
}

/**
 * Go to, Services, Threads, then Today's Blocked, To do and Backlog, from the registered
 * routes, the snapshot and the host's threads; empty groups and routes with no registered view are
 * left out.
 */
/** The commit prefix a query names, as in "Rollout 0a11" or "0a11f", for the host's rollout search. */
export function rolloutPrefix(query: string): string | undefined {
  const words = query.trim().toLowerCase().split(/\s+/u);
  const named = words[0] === "rollout" ? words.slice(1) : words;
  const [prefix] = named;
  return named.length === 1 && prefix && /^[0-9a-f]{4,40}$/u.test(prefix) ? prefix : undefined;
}

export function buildPaletteGroups(
  body: ViewSnapshot | SnapshotBody | undefined,
  registry: Registry = DEFAULT_REGISTRY,
  threads: readonly ThreadSummary[] | null = null,
  rolloutCommits: readonly RolloutCommit[] = [],
): PaletteGroup[] {
  const reachable = (route: Route) => isReachable(route, registry);
  const swept = body && "sweptAt" in body ? body : undefined;
  const serviceRoutes = treeServices(body?.tree)
    .map((id) => ({ kind: "service", id }) as const)
    .filter(reachable);
  const services = serviceRoutes.map((route) => {
    const item = routeItem(route, "service");
    const children = swept ? serviceChildren(swept, route.id, threads) : undefined;
    return children ? { ...item, children } : item;
  });
  const page = reachable({ kind: "rollout" }) ? swept?.rolloutPage?.target : undefined;
  const rollouts = reachable({ kind: "thread", id: "new" })
    ? knownRollouts(swept, rolloutCommits, threads).filter(({ sha }) => sha !== page?.sha)
    : [];
  const groups: PaletteGroup[] = [
    {
      value: "go-to",
      label: "Go to",
      items: [
        ...(reachable(TODAY) ? [routeItem(TODAY, "page"), ...todayTabItems()] : []),
        ...(page
          ? [
              {
                ...routeItem({ kind: "rollout" }, "page", ["Template", page.sha]),
                label: `Rollout ${page.short}`,
              },
            ]
          : []),
        ...rollouts.map((rollout) => ({
          value: `rollout:${rollout.sha}`,
          label: rollout.title,
          kind: "Thread",
          keywords: ["Template", rollout.sha],
          target: { kind: "rollout" as const, sha: rollout.sha },
        })),
        ...PLACES.filter((route) => route.kind === "upstream" && reachable(route)).map((route) =>
          routeItem(route, "page"),
        ),
        SETTINGS,
      ],
    },
    { value: "services", label: "Services", items: services },
    ...(swept
      ? [
          repositoryGroup(
            swept,
            serviceRoutes.map(({ id }) => id),
          ),
        ]
      : []),
    ...(reachable({ kind: "thread", id: "new" }) ? [threadGroup(threads ?? [])] : []),
    ...(reachable(TODAY) ? todayGroups(body?.briefing) : []),
  ];
  return groups.filter(({ items }) => items.length > 0);
}

/** The groups whose rows match every word of the query, best matches first. */
export function filterPaletteGroups(
  groups: readonly PaletteGroup[],
  query: string,
): PaletteGroup[] {
  const normalized = foldSearchQuery(query);
  if (normalized.length === 0) return groups.filter(({ value }) => value !== "repository");
  const score = (item: PaletteItem) => {
    if (item.external && /^#\d+$/.test(normalized) && !item.label.includes(` ${normalized} ·`))
      return null;
    return scoreSearchTerms(normalized, [item.label, item.kind, ...item.keywords]);
  };
  const ranked = rankSearchGroups(
    groups.map((group) => ({ group, items: group.items })),
    score,
  );
  const children = (groups.find(({ value }) => value === "services")?.items ?? []).flatMap(
    (item) => {
      const group = item.children;
      if (!group) return [];
      const rows = score(item) ? group.items : group.items.filter(score);
      return rows.length ? [{ ...group, items: rows }] : [];
    },
  );
  const results = ranked.map(({ group, items }) => ({ ...group, items: [...items] }));
  const services = results.findIndex(({ value }) => value === "services");
  const exact = foldSearchQuery(results[0]?.items[0]?.label ?? "") === normalized;
  results.splice(services < 0 && exact ? 1 : services + 1, 0, ...children);
  return results;
}
