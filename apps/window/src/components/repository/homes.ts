// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { canonicalRoute, programRepositoryTab, type Route } from "../../app/navigation.js";
import { type RepositoryTargets, repositoryTargets } from "./targets.js";

type Body = Pick<ViewSnapshot, "briefing" | "services"> | null | undefined;

/** The program's own repositories, in the order their Today tabs come. */
export const PROGRAM_REPOSITORIES = ["osdu-spi", "osdu-spi-stack"] as const;

/** A fork's repository as its page's menu reads it: its home's owner/name and its upstream. */
export function serviceRepository(body: Body, id: string): RepositoryTargets | undefined {
  const service = body?.services?.find((entry) => entry.service === id);
  return repositoryTargets(service?.home?.repo, service?.view?.upstream);
}

/** One of the program's own repositories, from Today's repository rows. */
export function programRepository(body: Body, name: string): RepositoryTargets | undefined {
  return repositoryTargets(body?.briefing.repositories.rows.find((row) => row.name === name)?.repo);
}

/** The repository the route's page is home to: a service on any tab, Template or Stack. */
export function homeRepository(body: Body, route: Route): RepositoryTargets | undefined {
  const at = canonicalRoute(route);
  if (at.kind === "service") return serviceRepository(body, at.id);
  if (at.kind !== "today" || !at.tab) return undefined;
  const name = PROGRAM_REPOSITORIES.find((repo) => programRepositoryTab(repo)?.tab === at.tab);
  return name && programRepository(body, name);
}

/** The repository's name without its owner. */
export function repositoryName({ repo }: RepositoryTargets): string {
  return repo.slice(repo.indexOf("/") + 1);
}

/** The repository's Code page on GitHub. */
export function codeLink(targets: RepositoryTargets): string | undefined {
  return targets.github.find(({ id }) => id === "code")?.url;
}
