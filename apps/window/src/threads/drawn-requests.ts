// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Link, type ServiceRow, todayMembers, type ViewSnapshot } from "@spi-code/contracts";
import { workPage } from "../views/service/work.logic.js";
import { runningJobs } from "../views/today/Lower.js";

type Service = NonNullable<ViewSnapshot["services"]>[number];
type Rows = { rows: readonly ServiceRow[] };
type Section = Rows & { held?: readonly Rows[] | undefined };

const PR_CAUSES: ReadonlySet<string> = new Set(["release", "dependabot", "other"]);

const own = (link: Link | undefined) =>
  link?.kind === "pr" || link?.kind === "mr" ? [link.url] : [];

/** Its Blocked, To do and Automation rows, and what Backlog's rows open to. */
function todayRequests({ briefing }: ViewSnapshot): string[] {
  const { lines, today } = briefing;
  return [
    ...todayMembers({ lines })
      .filter(({ line, member }) => member.fork !== "fleet" || line.members.length === 1)
      .flatMap(({ member }) => own(member.primary)),
    ...runningJobs({ briefing }).flatMap(({ link }) => own(link)),
    ...(today?.causes?.rows ?? [])
      .filter(({ kind }) => PR_CAUSES.has(kind))
      .flatMap(({ forks }) => forks.flatMap(({ objects }) => objects.map(({ url }) => url))),
  ];
}

/** The rows of a tab's sections, those an older read held and those a fold opens to included. */
const sectionRequests = (sections: readonly Section[]) =>
  sections
    .flatMap(({ rows, held = [] }) => [...rows, ...held.flatMap((group) => group.rows)])
    .flatMap((row) => [row, ...(row.fold ?? []).flatMap((group) => group.rows)])
    .flatMap(({ link }) => own(link));

function overviewRequests({ view }: Service): string[] {
  const { sections = [], after = [] } = view?.overview ?? {};
  return sectionRequests([...sections.map(({ rows }) => ({ rows })), ...after]);
}

const workRequests = (snapshot: ViewSnapshot, { service }: Service) =>
  sectionRequests(workPage({ snapshot, id: service })?.sections ?? []);

/** The Upstream tab's rows; a list it only counts holds none. */
const upstreamRequests = ({ upstreamSecurity }: Service): string[] =>
  [
    ...(upstreamSecurity?.upstream.toPort.mrs ?? []),
    ...(upstreamSecurity?.upstream.open.list?.shown ?? []),
  ].map(({ url }) => url);

/** The URL of every PR and MR this sweep draws an addressable row for, on Today or a service page. */
export function drawnRequests(snapshot: ViewSnapshot): string[] {
  return [
    ...todayRequests(snapshot),
    ...(snapshot.services ?? [])
      .filter(({ home }) => home)
      .flatMap((service) => [
        ...overviewRequests(service),
        ...workRequests(snapshot, service),
        ...upstreamRequests(service),
      ]),
  ];
}

/** The URL of every PR this sweep's records say merged or closed, drawn or not. */
export function finishedRequests({ services = [] }: ViewSnapshot): string[] {
  return services.flatMap(({ work }) =>
    (work?.pulls.rows ?? []).filter(({ state }) => state !== "open").map(({ url }) => url),
  );
}
