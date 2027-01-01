// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Exec, TEMPLATE_REPO } from "@spi-code/core";

export type ProgramAccess =
  | { state: "ready" }
  | { state: "unchecked" }
  | { state: "signed-out"; action: "signin"; reason: string }
  | {
      state: "sso-required";
      action: "authorize";
      reason: string;
      authorizeUrl: string;
      sso: { owner: string; url: string };
    }
  | { state: "no-access"; action: "signin"; reason: string };

const unchecked = { state: "unchecked" } as const;

function authorizeUrl(header: string, ssoUrl: string): string {
  const value = /;\s*url=([^;\s]+)/i.exec(header)?.[1];
  const url = value && URL.parse(value);
  if (url && url.origin === "https://github.com" && !url.username && !url.password) return url.href;
  // partial-results names the organizations but has no authorization URL.
  return ssoUrl;
}

const PROOF_TIMEOUT_MS = 10_000;

async function repository(exec: Exec, repo: string, signal: AbortSignal): Promise<ProgramAccess> {
  const result = await exec.runText("gh", ["api", "-i", `repos/${repo}`], {
    acceptNonZeroExit: true,
    timeoutMs: PROOF_TIMEOUT_MS,
    signal,
  });
  if (!result.ok) return unchecked;
  // Only the leading response headers are evidence. An error body can quote another response.
  const headers = result.data.split(/\r?\n\r?\n/, 1)[0] ?? "";
  const status = /^HTTP\/\d+(?:\.\d+)? (\d{3})\b/.exec(headers)?.[1];
  if (status === "200" && result.exitCode === 0) return { state: "ready" };
  if (status === "401")
    return { state: "signed-out", action: "signin", reason: "gh is not signed in to github.com." };
  // A proxy or captive portal can return a block page instead of GitHub's response.
  if (status !== "403" && status !== "404") return unchecked;
  if (!/^x-github-request-id:[ \t]*\S+/im.test(headers)) return unchecked;
  if (
    /^(?:x-ratelimit-remaining:[ \t]*0\b|retry-after:)/im.test(headers) ||
    /rate limit|abuse detection/i.test(`${result.data}\n${result.stderr ?? ""}`)
  )
    return unchecked;
  const sso = /^x-github-sso:(.*)$/im.exec(headers);
  if (status === "403" && sso) {
    const owner = repo.slice(0, repo.indexOf("/"));
    const url = `https://github.com/orgs/${encodeURIComponent(owner)}/sso`;
    return {
      state: "sso-required",
      action: "authorize",
      reason: `${owner}'s SSO has not authorized this gh sign-in`,
      authorizeUrl: authorizeUrl(sso[1] ?? "", url),
      sso: { owner, url },
    };
  }
  return { state: "no-access", action: "signin", reason: `This account cannot read ${repo}` };
}

/** A definite refusal takes precedence over an unread repository. */
export async function programAccess(exec: Exec, stackRepo: string): Promise<ProgramAccess> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof unchecked>((resolve) => {
    timer = setTimeout(() => {
      abort.abort();
      resolve(unchecked);
    }, PROOF_TIMEOUT_MS);
  });
  // Keep a known refusal even if the other command never returns.
  const reads = await Promise.all(
    [stackRepo, TEMPLATE_REPO].map((repo) =>
      Promise.race([repository(exec, repo, abort.signal), timeout]).catch(() => unchecked),
    ),
  ).finally(() => clearTimeout(timer));
  return (
    reads.find((read) => read.state === "signed-out") ??
    reads.find((read) => read.state === "sso-required") ??
    reads.find((read) => read.state === "no-access") ??
    reads.find((read) => read.state === "unchecked") ?? { state: "ready" }
  );
}
