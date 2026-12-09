// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

export type RepositoryLinkId = "code" | "pulls" | "issues" | "actions" | "security" | "upstream";

export type RepositoryLink = { id: RepositoryLinkId; label: string; url: string };

export type RepositoryTargets = {
  /** owner/name, as core read it. */
  repo: string;
  /** Code, Pull requests, Issues, Actions and Security on GitHub, in that order. */
  github: readonly RepositoryLink[];
  /** The fork's upstream project on GitLab, only when core read its URL. */
  upstream?: RepositoryLink;
  clone: string;
};

const OWNER_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/(?!\.\.?$)[A-Za-z0-9._-]+$/;

const GITHUB: readonly (readonly [RepositoryLinkId, string, string])[] = [
  ["code", "Code", ""],
  ["pulls", "Pull requests", "/pulls"],
  ["issues", "Issues", "/issues"],
  ["actions", "Actions", "/actions"],
  ["security", "Security", "/security"],
];

function upstreamLink(url: string | undefined): RepositoryLink | undefined {
  if (!url || !URL.canParse(url)) return undefined;
  const { protocol, pathname } = new URL(url);
  const project = pathname.split("/").filter(Boolean).at(-1);
  if (protocol !== "https:" || !project) return undefined;
  return { id: "upstream", label: `${project} on GitLab`, url };
}

/**
 * Where a repository's menu goes. Undefined when core has not read which repository it is, so
 * nothing links to a made-up URL.
 */
export function repositoryTargets(
  repo: string | undefined,
  upstream?: string | undefined,
): RepositoryTargets | undefined {
  if (!repo || !OWNER_NAME.test(repo)) return undefined;
  const base = `https://github.com/${repo}`;
  const gitlab = upstreamLink(upstream);
  return {
    repo,
    github: GITHUB.map(([id, label, path]) => ({ id, label, url: `${base}${path}` })),
    ...(gitlab ? { upstream: gitlab } : {}),
    clone: `${base}.git`,
  };
}
