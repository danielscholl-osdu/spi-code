// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { SetupToolSchema } from "@spi-code/contracts";
import { type Exec, Gh, GITLAB_HOST, Glab } from "@spi-code/core";
import type { z } from "zod";

export const GH_HOST = "github.com";
export const GH_REQUIRED_SCOPES = ["repo", "workflow"] as const;
// The sweeps only read GitLab, so either API scope is enough.
const GLAB_ACCEPTED_SCOPES = ["api", "read_api"] as const;

type ToolStatus = Omit<z.infer<typeof SetupToolSchema>, "tool">;

export const CLASSIC_TOKEN_REASON =
  "A classic ghp_ personal access token is configured instead of the gh OAuth sign-in. Remove it and sign in with gh auth login --web so the repo and workflow scopes come from the browser.";
const GH_SIGNED_OUT = "gh is not signed in to github.com.";
const GLAB_SIGNED_OUT = `glab is not signed in to ${GITLAB_HOST}.`;

// glab reads these before its own store, so blank them to make probes check the stored login.
const GLAB_STRAY_TOKENS = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"] as const;

/** Environment for glab calls: stray tokens blanked, and `token` set only when given. */
export function glabEnv(token?: string): Record<string, string> {
  const env = Object.fromEntries(GLAB_STRAY_TOKENS.map((name) => [name, ""]));
  if (token !== undefined) {
    env.GITLAB_TOKEN = token;
    // With an inherited "true", glab would pair the token with the stored refresh token and renew that.
    env.GLAB_IS_OAUTH2 = "";
  }
  return env;
}

/** A row for any check that did not find an account the forge accepts. */
function notAccepted(
  tool: "gh" | "glab",
  check: Exclude<Awaited<ReturnType<Gh["signin"]>>, { state: "accepted" }>,
): ToolStatus {
  switch (check.state) {
    case "signed-out":
      return {
        state: "signed-out",
        action: "signin",
        reason: tool === "gh" ? GH_SIGNED_OUT : GLAB_SIGNED_OUT,
      };
    case "missing":
      return { state: "failed", action: "attention", reason: `${tool} is not installed.` };
    case "unchecked":
      return { state: "failed", action: "attention", reason: check.reason };
  }
}

export async function ghStatus(exec: Exec): Promise<ToolStatus> {
  return (await ghAccountStatus(exec)).status;
}

/** gh's row and, apart from it, the account the check named, which no row may show. */
export async function ghAccountStatus(
  exec: Exec,
): Promise<{ status: ToolStatus; account: string | undefined }> {
  const check = await new Gh(exec).signin();
  return { status: ghRow(check), account: check.account };
}

function ghRow(check: Awaited<ReturnType<Gh["signin"]>>): ToolStatus {
  if (check.state !== "accepted") return notAccepted("gh", check);
  const { scopes } = check;
  if (check.classic) {
    return {
      state: "classic-token",
      action: "attention",
      reason: CLASSIC_TOKEN_REASON,
      ...(scopes ? { scopes } : {}),
    };
  }
  // Fine-grained and app tokens print no scope list, so there is nothing to compare.
  if (!scopes) return { state: "ready", action: null };
  const missingScopes = missingGhScopes(scopes);
  if (missingScopes.length === 0) return { state: "ready", action: null, scopes };
  return {
    state: "scope-missing",
    action: "signin",
    scopes,
    missingScopes,
    reason: ghScopeFix(missingScopes),
  };
}

export function missingGhScopes(scopes: readonly string[]) {
  return GH_REQUIRED_SCOPES.filter((scope) => !scopes.includes(scope));
}

export function ghScopeFix(missing: readonly string[]) {
  return `gh is missing the ${missing.join(" and ")} scope. Sign in again to grant it.`;
}

/** `unread` is why the check gave no answer; without it GitLab refused the token. */
export type GlabScopes =
  | { ok: true; scopes: string[] }
  | { ok: false; unread?: string | undefined };

export interface GlabScopeOptions {
  /** A token to check instead of the stored one, passed only through the environment. */
  token?: string;
  signal?: AbortSignal;
}

/** Asks GitLab which scopes a token holds. Anything but a parseable scope record is not ok. */
export async function glabScopes(exec: Exec, options: GlabScopeOptions = {}): Promise<GlabScopes> {
  const check = await new Glab(exec).scopes({
    env: glabEnv(options.token),
    ...(options.token === undefined ? {} : { mayBeEnded: true }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (check.state === "accepted") return { ok: true, scopes: check.scopes ?? [] };
  if (check.state === "signed-out") return { ok: false };
  return { ok: false, unread: notAccepted("glab", check).reason };
}

export function hasGlabScope(scopes: readonly string[]): boolean {
  return GLAB_ACCEPTED_SCOPES.some((scope) => scopes.includes(scope));
}

export const GLAB_SCOPE_REASON = "The GitLab token needs the api or read_api scope.";

export async function glabStatus(exec: Exec): Promise<ToolStatus> {
  const glab = new Glab(exec);
  const env = glabEnv();
  const account = await glab.signin({ env });
  if (account.state !== "accepted") return notAccepted("glab", account);
  const found = await glab.scopes({ env });
  if (found.state !== "accepted") return notAccepted("glab", found);
  const scopes = found.scopes ?? [];
  if (hasGlabScope(scopes)) {
    return { state: "ready", action: null, scopes };
  }
  return {
    state: "scope-missing",
    action: "signin",
    scopes,
    missingScopes: ["api"],
    reason: `${GLAB_SCOPE_REASON} Sign in again with a token that has one.`,
  };
}
