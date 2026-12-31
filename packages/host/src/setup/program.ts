// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Exec, TEMPLATE_REPO } from "@spi-code/core";

export type ProgramAccess =
  | { state: "ready" }
  | { state: "unchecked" }
  | { state: "signed-out"; action: "signin"; reason: string }
  | { state: "sso-required"; action: "authorize"; reason: string; authorizeUrl: string }
  | { state: "no-access"; action: "signin"; reason: string };

const unchecked = { state: "unchecked" } as const;

function authorizeUrl(header: string): string {
  const value = /;\s*url=([^;\s]+)/i.exec(header)?.[1];
  const url = value && URL.parse(value);
  if (url && url.origin === "https://github.com" && !url.username && !url.password) return url.href;
  // partial-results names the organizations but has no authorization URL.
  return "https://github.com/orgs/Azure/sso";
}

async function repository(exec: Exec, repo: string): Promise<ProgramAccess> {
  const result = await exec.runText("gh", ["api", "-i", `repos/${repo}`], {
    acceptNonZeroExit: true,
    timeoutMs: 10_000,
  });
  if (!result.ok) return unchecked;
  // Only the leading response headers are evidence. An error body can quote another response.
  const headers = result.data.split(/\r?\n\r?\n/, 1)[0] ?? "";
  const status = /^HTTP\/\d+(?:\.\d+)? (\d{3})\b/.exec(headers)?.[1];
  if (status === "200" && result.exitCode === 0) return { state: "ready" };
  if (status === "401")
    return { state: "signed-out", action: "signin", reason: "gh is not signed in to github.com." };
  if (status === "403") {
    const sso = /^x-github-sso:(.*)$/im.exec(headers);
    if (sso)
      return {
        state: "sso-required",
        action: "authorize",
        reason: "Azure's SSO has not authorized this gh sign-in",
        authorizeUrl: authorizeUrl(sso[1] ?? ""),
      };
    if (
      /^(?:x-ratelimit-remaining:[ \t]*0\b|retry-after:)/im.test(headers) ||
      /rate limit|abuse detection/i.test(`${result.data}\n${result.stderr ?? ""}`)
    )
      return unchecked;
  } else if (status !== "404") return unchecked;
  return { state: "no-access", action: "signin", reason: `This account cannot read ${repo}` };
}

/** A definite refusal takes precedence over an unread repository. */
export async function programAccess(exec: Exec, stackRepo: string): Promise<ProgramAccess> {
  const reads = await Promise.all(
    [stackRepo, TEMPLATE_REPO].map((repo) => repository(exec, repo).catch(() => unchecked)),
  );
  return (
    reads.find((read) => read.state === "signed-out") ??
    reads.find((read) => read.state === "sso-required") ??
    reads.find((read) => read.state === "no-access") ??
    reads.find((read) => read.state === "unchecked") ?? { state: "ready" }
  );
}
