// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { environmentFromEnv } from "./environment.js";

// The service identity map is configuration, never derived from names:
// entitlements builds as entitlements-v2 and schema's upstream is schema-service.
export interface ServiceDef {
  id: string;
  upstream: string;
  prefix?: string;
  repo?: string;
  seeded?: string;
  // SYNC_MODE=mirror (ADR-039): the fork never runs Sync Template. Null when unread.
  mirror?: boolean | null;
}

// Identity for the forks the stack lists, and the fleet until a sweep reads that list.
export const KNOWN_SERVICES: readonly ServiceDef[] = Object.freeze([
  {
    id: "partition",
    repo: "Azure/osdu-spi-partition",
    upstream: "osdu/platform/system/partition",
    prefix: "partition",
    seeded: "2026-08-04",
  },
  {
    id: "entitlements",
    repo: "Azure/osdu-spi-entitlements",
    upstream: "osdu/platform/security-and-compliance/entitlements",
    prefix: "entitlements-v2",
    seeded: "2026-09-14",
  },
  {
    id: "legal",
    repo: "Azure/osdu-spi-legal",
    upstream: "osdu/platform/security-and-compliance/legal",
    prefix: "legal",
    seeded: "2026-09-16",
  },
  {
    id: "schema",
    repo: "Azure/osdu-spi-schema",
    upstream: "osdu/platform/system/schema-service",
    prefix: "schema",
    seeded: "2026-09-24",
  },
  {
    id: "file",
    repo: "Azure/osdu-spi-file",
    upstream: "osdu/platform/system/file",
    prefix: "file",
    seeded: "2026-09-29",
  },
  {
    id: "storage",
    repo: "Azure/osdu-spi-storage",
    upstream: "osdu/platform/system/storage",
    prefix: "storage",
    seeded: "2026-10-13",
  },
  {
    id: "indexer",
    repo: "Azure/osdu-spi-indexer",
    upstream: "osdu/platform/system/indexer-service",
    prefix: "indexer",
    seeded: "2026-10-13",
  },
  {
    id: "search",
    repo: "Azure/osdu-spi-search",
    upstream: "osdu/platform/system/search-service",
    prefix: "search",
    seeded: "2026-10-13",
  },
  {
    id: "workflow",
    repo: "Azure/osdu-spi-workflow",
    upstream: "osdu/platform/data-flow/ingestion/ingestion-workflow",
    prefix: "workflow",
    seeded: "2026-10-13",
  },
  {
    id: "indexer-queue",
    repo: "Azure/osdu-spi-indexer-queue",
    upstream: "osdu/platform/system/indexer-queue",
    seeded: "2026-10-13",
  },
  {
    id: "unit",
    repo: "Azure/osdu-spi-unit",
    upstream: "osdu/platform/system/reference/unit-service",
    prefix: "unit",
    seeded: "2026-10-13",
  },
  {
    id: "crs-catalog",
    repo: "Azure/osdu-spi-crs-catalog",
    upstream: "osdu/platform/system/reference/crs-catalog-service",
    prefix: "crs-catalog",
    seeded: "2026-10-13",
  },
  {
    id: "crs-conversion",
    repo: "Azure/osdu-spi-crs-conversion",
    upstream: "osdu/platform/system/reference/crs-conversion-service",
    prefix: "crs-converter",
    seeded: "2026-10-13",
  },
].map((service) => Object.freeze(service)));

export const DEFAULT_PATHS = environmentFromEnv();

export type ForkDef = ServiceDef & { repo: string };

export const TEMPLATE_REPO = "Azure/osdu-spi";
export const STACK_REPO = "Azure/osdu-spi-stack";
export const CORE_LIB_REPO = "Azure/osdu-spi-core-lib-azure";
// The GitHub App the sync engine and template workflows open PRs and issues as.
export const AUTOMATION_APP = "osdu-spi-automation";
export const GITLAB_HOST = "community.opengroup.org";
export const DECLARATION_PATH = "ops/environments/shared.yaml";
export const MARKER_PATH = ".github/.template-sync-commit";
export const SYNC_TEMPLATE_WORKFLOW = "sync-template.yml";
export const FLEET_RELEASE_WORKFLOW = "fleet-release.yml";
// Sync Upstream runs daily at 00:00 UTC on every fork; the sweep does not read its cron.
export const SYNC_UPSTREAM_CRON = "0 0 * * *";
export const SYNC_UPSTREAM_WORKFLOW = "sync.yml";
export const CASCADE_WORKFLOW = "cascade.yml";
// The fork whose cascade proves an upstream toolchain move before the rest take it.
export const REFERENCE_FORK = "partition";
// M28: the upstream Azure provider removal.
export const AZURE_REMOVAL_DUE = "2026-11-13T00:00:00Z";
export const LANE_ENVIRONMENT = "spi-stack";
export const LANE_DEPLOYMENT_PAGE = 60;

export function plannedRepo(service: ServiceDef): string {
  return `Azure/osdu-spi-${service.id}`;
}

export function forkOf(repo: string, forks: readonly ForkDef[]): ForkDef | undefined {
  return forks.find((f) => f.repo === repo);
}

export function shortRepo(repo: string): string {
  return repo.replace(/^Azure\//, "");
}

export function githubUrl(repo: string, path = ""): string {
  return `https://github.com/${repo}${path}`;
}

export function gitlabUrl(project: string, path = ""): string {
  return `https://${GITLAB_HOST}/${project}${path}`;
}

export const LIFECYCLE_WORKFLOWS = Object.freeze({
  refresh: "env-refresh.yml",
  reset: "env-reset.yml",
  upgrade: "env-upgrade.yml",
  smoke: "smoke.yml",
  sweeper: "sweeper.yml",
} as const);
export type LifecycleKind = keyof typeof LIFECYCLE_WORKFLOWS;
/** Smoke and reset are left out when their read failed with nothing retained: absent is not read. */
export type LifecycleData<T> = {
  refresh: T;
  upgrade: T;
  sweeper: T;
  smoke?: T;
  reset?: T;
  // Kinds a failed listing kept from an earlier one, with when that listing was read (null: unknown).
  retainedFrom?: Partial<Record<LifecycleKind, string | null>>;
  // Kinds this sweep listed whole, with when.
  whole?: Partial<Record<LifecycleKind, string>>;
  // Each run attempt ("id#attempt") whose jobs were read whole, with the run's updatedAt then.
  jobsWhole?: Record<string, string>;
};

export const HISTORY_DAYS = 21;
/** Rows in each repo's merged-or-closed PR read, newest update first. */
export const PAST_PR_PAGE = 100;
/** Labels read on each open issue; an issue holding this many may have more. */
export const ISSUE_LABEL_PAGE = 15;

export interface Fleet {
  readonly services: readonly ServiceDef[];
  readonly forks: readonly ForkDef[];
  readonly planned: readonly ServiceDef[];
  readonly repos: readonly string[];
  readonly releaseRepos: readonly string[];
  readonly projectRepos: readonly string[];
  // The library whose releases are read with the fleet's; null leaves it out of every read.
  readonly coreLib: string | null;
}

export function fleetOf(
  next: readonly ServiceDef[],
  stackRepo: string = STACK_REPO,
  coreLib: string | null = CORE_LIB_REPO,
): Fleet {
  const services = Object.freeze(next.map((s) => Object.freeze({ ...s })));
  const forks = Object.freeze(services.filter((s): s is ForkDef => !!s.repo));
  return Object.freeze({
    services,
    forks,
    planned: Object.freeze(services.filter((s) => !s.repo)),
    repos: Object.freeze([TEMPLATE_REPO, stackRepo, ...forks.map((f) => f.repo)]),
    releaseRepos: Object.freeze([
      TEMPLATE_REPO, stackRepo, ...(coreLib ? [coreLib] : []), ...forks.map((f) => f.repo),
    ]),
    projectRepos: Object.freeze([...forks.map((f) => f.repo), TEMPLATE_REPO]),
    coreLib,
  });
}

export function builtInFleet(file: string | null = DEFAULT_PATHS.servicesFile ?? null): ServiceDef[] {
  return file
    ? (JSON.parse(readFileSync(file, "utf8")) as ServiceDef[])
    : KNOWN_SERVICES.map((s) => ({ ...s }));
}

export const DEFAULT_FLEET = fleetOf(builtInFleet());
export const SERVICES = DEFAULT_FLEET.services;
export const FORKS = DEFAULT_FLEET.forks;
export const PLANNED = DEFAULT_FLEET.planned;
export const REPOS = DEFAULT_FLEET.repos;
export const RELEASE_REPOS = DEFAULT_FLEET.releaseRepos;
export const PROJECT_REPOS = DEFAULT_FLEET.projectRepos;

export const SWEEP_MS = 5 * 60_000;
export const RELEASES_EVERY_MS = 60 * 60_000;
export const GITLAB_EVERY_MS = 30 * 60_000;
export const SECURITY_EVERY_MS = 30 * 60_000;
export const INFLIGHT_POLL_MS = 15_000;
