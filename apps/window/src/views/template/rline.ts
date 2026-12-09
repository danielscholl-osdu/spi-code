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

/** The row on the Template tab that holds osdu-spi's pull request or issue, if a row draws it. */
function ownRow(
  repo: string,
  kind: string,
  number: string,
  { briefing }: Pick<ViewSnapshot, "briefing">,
): OpenSelection | undefined {
  const url = `https://github.com/${repo}/${kind === "pr" ? "pull" : "issues"}/${number}`;
  const member = homeLines(briefing.lines ?? [], "engineering")
    .flatMap(({ members }) => members)
    .find(({ primary, subject }) =>
      [primary?.url, subject].some((at) => at !== undefined && sameObject(at, url)),
    );
  if (member) return { kind: "item", id: member.id };
  const cause = drawnCauses(briefing, undefined, "engineering")?.rows.find(({ forks }) =>
    forks.some(({ objects }) => objects.some((object) => sameObject(object.url, url))),
  );
  return cause && { kind: "cause", id: cause.id };
}

/**
 * Where a Repositories-table selection (`rline`) now opens: the fork's Forks row when Forks draws
 * that pull request, else its row on the service page's PRs and issues. osdu-spi's line opens the
 * Template tab at the row that holds it (`open`, focused), or at the top when none does; the
 * stack's line opens its Today tab and keeps the selection (`keep`). One this sweep cannot place
 * opens Template at the top.
 */
export function rlineTarget(
  id: string,
  snapshot: Pick<ViewSnapshot, "briefing" | "services">,
): { route: Route; open?: OpenSelection; pull?: string; keep?: true } {
  const repository = id.slice(0, Math.max(0, id.indexOf("|")));
  const [, , kind, repo, number] = LINE.exec(id) ?? [];
  if (repository === TEMPLATE_REPOSITORY) {
    const open = kind && repo && number ? ownRow(repo, kind, number, snapshot) : undefined;
    return { route: { kind: "today", tab: "template" }, ...(open ? { open } : {}) };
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
