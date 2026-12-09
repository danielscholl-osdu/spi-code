// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import { repositoryTargets } from "./targets.js";

const GITLAB = "https://community.opengroup.org/osdu/platform/system/search-service";

it.each([
  ["Azure/osdu-spi-search", GITLAB],
  ["Azure/osdu-spi", undefined],
  ["Azure/osdu-spi-stack", undefined],
])("maps %s to its GitHub pages and clone URL", (repo, upstream) => {
  const base = `https://github.com/${repo}`;
  expect(repositoryTargets(repo, upstream)).toEqual({
    repo,
    github: [
      { id: "code", label: "Code", url: base },
      { id: "pulls", label: "Pull requests", url: `${base}/pulls` },
      { id: "issues", label: "Issues", url: `${base}/issues` },
      { id: "actions", label: "Actions", url: `${base}/actions` },
      { id: "security", label: "Security", url: `${base}/security` },
    ],
    ...(upstream
      ? { upstream: { id: "upstream", label: "search-service on GitLab", url: upstream } }
      : {}),
    clone: `${base}.git`,
  });
});

it.each([
  ["no upstream", undefined],
  ["an empty upstream", ""],
  ["an upstream that is not a URL", "osdu/platform/system/search-service"],
  ["an upstream over http", GITLAB.replace("https:", "http:")],
  ["an upstream with no project", "https://community.opengroup.org/"],
])("adds no GitLab item for a fork with %s", (_, upstream) => {
  const targets = repositoryTargets("Azure/osdu-spi-search", upstream);
  expect(targets?.github).toHaveLength(5);
  expect(targets).not.toHaveProperty("upstream");
});

it.each([
  ["not read", undefined],
  ["empty", ""],
  ["a bare name", "osdu-spi-stack"],
  ["a URL", "https://github.com/Azure/osdu-spi"],
  ["a path past the name", "Azure/osdu-spi/pulls"],
  ["a dot segment", "Azure/.."],
])("has no targets when the repository is %s", (_, repo) => {
  expect(repositoryTargets(repo, GITLAB)).toBeUndefined();
});
