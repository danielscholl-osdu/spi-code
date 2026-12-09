// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import {
  FORKS,
  type OpenSelection,
  programRepositoryTab,
  type Route,
} from "../../app/navigation.js";
import { openForkLinks } from "../today/Forks.js";
import { drawnCauses, homeLines } from "../today/Table.js";

export const TEMPLATE_REPOSITORY = "osdu-spi";

/** A line of the retired Repositories table: `<repository>|<kind>:<owner/repo>:<number>`. */
const LINE = /^([^|]+)\|(issue|pr):([^:/]+\/[^:/]+):(\d+)$/;

/** A pull request's URL names its repository and number. */
const pullOf = (url: string) => /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#]|$)/i.exec(url);

const sameObject = (a: string, b: string) =>
  a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();

/** The rows on the Template tab that hold osdu-spi's work, Blocked and To do before Backlog. */
function ownHolders({ briefing }: Pick<ViewSnapshot, "briefing">) {
  const members = homeLines(briefing.lines ?? [], "engineering")
    .flatMap(({ members }) => members)
    .map(({ id, primary, subject }) => ({
      open: { kind: "item", id } as OpenSelection,
      urls: [primary?.url, subject].filter((at): at is string => at !== undefined),
    }));
  const causes = (drawnCauses(briefing, undefined, "engineering")?.rows ?? []).map(
    ({ id, forks }) => ({
      open: { kind: "cause", id } as OpenSelection,
      urls: forks.flatMap(({ objects }) => objects.map(({ url }) => url)),
    }),
  );
  return [...members, ...causes];
}

/** The row on the Template tab that holds osdu-spi's pull request or issue, if a row draws it. */
function ownRow(
  repo: string,
  kind: string,
  number: string,
  snapshot: Pick<ViewSnapshot, "briefing">,
): OpenSelection | undefined {
  const url = `https://github.com/${repo}/${kind === "pr" ? "pull" : "issues"}/${number}`;
  return ownHolders(snapshot).find(({ urls }) => urls.some((at) => sameObject(at, url)))?.open;
}

/** The numbers of osdu-spi's own pull requests that a row on the Template tab holds. */
export function heldOwnPulls(snapshot: Pick<ViewSnapshot, "briefing">): Set<string> {
  return new Set(
    ownHolders(snapshot).flatMap(({ urls }) =>
      urls.flatMap((url) => {
        const [, repo, number] = pullOf(url) ?? [];
        return number && repo?.split("/")[1]?.toLowerCase() === TEMPLATE_REPOSITORY ? [number] : [];
      }),
    ),
  );
}

/**
 * Where a Repositories-table selection (`rline`) now opens: the fork's Forks row when Forks draws
 * that pull request, else its row on the service page's PRs and issues. osdu-spi's line opens the
 * Template tab at the row that holds it (`open`, focused), else at its line in Details (`line`,
 * focused), or at the top when neither draws it; the stack's line opens its Today tab and keeps the
 * selection (`keep`). One this sweep cannot place opens Template at the top.
 */
export function rlineTarget(
  id: string,
  snapshot: Pick<ViewSnapshot, "briefing" | "services">,
): { route: Route; open?: OpenSelection; line?: string; pull?: string; keep?: true } {
  const repository = id.slice(0, Math.max(0, id.indexOf("|")));
  const [, , kind, repo, number] = LINE.exec(id) ?? [];
  if (repository === TEMPLATE_REPOSITORY) {
    const route = { kind: "today", tab: "template" } as const;
    if (!kind || !repo || !number) return { route };
    const open = ownRow(repo, kind, number, snapshot);
    if (open) return { route, open };
    const line = `${kind}:${repo}:${number}`;
    const drawn = snapshot.briefing.repositories.rows
      .find(({ name }) => name === TEMPLATE_REPOSITORY)
      ?.sections.some(({ lines }) => lines.some((candidate) => candidate.id === line));
    return { route, ...(drawn ? { line } : {}) };
  }
  const home = programRepositoryTab(repository);
  if (home) return { route: home, keep: true };
  const fork = snapshot.services?.some(({ service }) => service === repository);
  if (!fork) return { route: { kind: "today", tab: "template" } };
  if (!kind || !repo || !number)
    return { route: { kind: "service", id: repository, tab: "pulls" } };
  const drawn =
    kind === "pr"
      ? openForkLinks(snapshot, repository).find((url) => {
          const pull = pullOf(url);
          return pull?.[1]?.toLowerCase() === repo.toLowerCase() && pull[2] === number;
        })
      : undefined;
  if (drawn) return { route: FORKS, open: { kind: "fork", id: repository }, pull: drawn };
  return {
    route: {
      kind: "service",
      id: repository,
      tab: kind === "pr" ? "pulls" : "issues",
      row: number,
    },
  };
}
