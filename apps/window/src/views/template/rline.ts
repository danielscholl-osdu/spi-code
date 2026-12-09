// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { FORKS, type OpenSelection, type Route } from "../../app/navigation.js";
import { STACK } from "../environment/opening.js";
import { openForkLinks } from "../today/Forks.js";

export const TEMPLATE_REPOSITORY = "osdu-spi";

/** A line of the retired Repositories table: `<repository>|<kind>:<owner/repo>:<number>`. */
const LINE = /^([^|]+)\|(issue|pr):([^:/]+\/[^:/]+):(\d+)$/;

/** A pull request's URL names its repository and number. */
const pullOf = (url: string) => /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#]|$)/i.exec(url);

/**
 * Where a Repositories-table selection (`rline`) now opens: the fork's Forks row when Forks draws
 * that pull request, else its row on the service page's PRs and issues. A program repository's
 * line, or one this sweep cannot place, opens its place at the top.
 */
export function rlineTarget(
  id: string,
  snapshot: Pick<ViewSnapshot, "briefing" | "services">,
): { route: Route; open?: OpenSelection; pull?: string } {
  const repository = id.slice(0, Math.max(0, id.indexOf("|")));
  if (repository === STACK) return { route: { kind: "environment" } };
  const fork = snapshot.services?.some(({ service }) => service === repository);
  if (repository === TEMPLATE_REPOSITORY || !fork) return { route: { kind: "engineering-system" } };
  const [, , kind, repo, number] = LINE.exec(id) ?? [];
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
