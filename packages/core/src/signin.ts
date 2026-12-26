// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { GITLAB_HOST } from "./config.js";
import type { Exec, ExecOptions } from "./exec/index.js";

type Tool = "gh" | "glab";

/** What one check of the account in use proved. Only a 401, a rejected refresh token, no account
 * or a gh that holds no token it can read proves a sign-out. A reason is fixed words and a status,
 * never the tool's own output. */
export type SigninCheck =
  | { state: "accepted"; scopes?: string[]; classic?: true }
  | { state: "signed-out" }
  | { state: "missing" }
  | { state: "unchecked"; reason: string };

export type SigninOptions = Pick<ExecOptions, "env" | "signal">;

type Said = { exit: number | null; stdout: string; stderr: string };

const CHECK_TIMEOUT_MS = 15_000;
const HOSTS = Object.freeze({ gh: "github.com", glab: GITLAB_HOST });
const SIGNED_OUT = Object.freeze({ state: "signed-out" });

function unchecked(tool: Tool, why: string): SigninCheck {
  return { state: "unchecked", reason: `${tool} sign-in could not be checked: ${why}.` };
}

async function ask(
  exec: Exec, tool: Tool, args: string[], options: SigninOptions = {},
): Promise<Said | SigninCheck> {
  let stderr = "";
  const result = await exec.runText(tool, args, {
    ...options, acceptNonZeroExit: true, timeoutMs: CHECK_TIMEOUT_MS,
    onOutput: (stream, text) => { if (stream === "stderr") stderr += text; },
  });
  if (result.ok) return { exit: result.exitCode ?? null, stdout: result.data, stderr: result.stderr ?? stderr };
  if (result.code === null && result.error === `spawn ${tool} ENOENT`) return { state: "missing" };
  return unchecked(tool, /timed out/i.test(result.error) ? `${tool} timed out` : `${tool} did not finish`);
}

// A status follows "HTTP " or ": ". A port in a dial error (":443: ") follows neither.
const STATUS = /\bHTTP (\d{3})\b|: ([1-5]\d\d)\b/;

function httpStatus(said: string): number | undefined {
  const found = STATUS.exec(said);
  return found ? Number(found[1] ?? found[2]) : undefined;
}

/** Judges the error a tool gave for a request it made with the account's token. */
function failure(tool: Tool, said: string): SigninCheck {
  const status = httpStatus(said);
  if (status === 401 || /"invalid_grant"/.test(said)) return SIGNED_OUT;
  const host = HOSTS[tool];
  if (status !== undefined) return unchecked(tool, `${host} answered HTTP ${status}`);
  if (/time(?:d )?out|deadline exceeded/i.test(said)) return unchecked(tool, `${host} timed out`);
  if (/dial tcp|no such host|connection re|network is|x509|tls:|\bEOF\b/i.test(said)) {
    return unchecked(tool, `${host} could not be reached`);
  }
  return unchecked(tool, `${tool} did not say why`);
}

/** Settles a status output that names no reason, by the HTTP status of one current-user request. */
async function currentUser(exec: Exec, tool: Tool, options?: SigninOptions): Promise<SigninCheck> {
  const said = await ask(exec, tool, [
    "api", "user", "--hostname", HOSTS[tool], "--silent", ...(tool === "gh" ? ["--include"] : []),
  ], options);
  if ("state" in said) return said;
  if (said.exit === 0) {
    const scopes = /^x-oauth-scopes:(.*)$/im.exec(said.stdout)?.[1]
      ?.split(",").map((scope) => scope.trim()).filter(Boolean);
    return { state: "accepted", ...(scopes?.length ? { scopes } : {}) };
  }
  // gh exits 4 when it has no login to send. Its text will not do: gh also names `gh auth login`
  // in a warning about a token it can read but not renew.
  if (tool === "gh" && said.exit === 4) return SIGNED_OUT;
  return failure(tool, said.stderr);
}

const GH_ACCOUNT =
  /^(?=[ \t]*(?:\S+[ \t]+)?(?:Logged in to|Failed to log in to|Timeout trying to log in to|Refresh token for) )/m;

/** What `gh auth status` says of the active account; undefined when it does not say. */
function readGhStatus(text: string): SigninCheck | undefined {
  if (/not logged into any |not found among authenticated GitHub hosts/.test(text)) return SIGNED_OUT;
  const accounts = text.split(GH_ACCOUNT).filter((block) => GH_ACCOUNT.test(block));
  // gh before 2.40 holds one account and does not mark it active.
  const account = accounts.find((block) => /Active account:\s*true/i.test(block)) ??
    accounts.find((block) => accounts.length === 1 && !/Active account:/i.test(block));
  if (account === undefined) return undefined;
  const head = account.trimStart().split("\n", 1)[0] ?? "";
  if (/Logged in to /.test(head)) {
    const scopes = tokenScopes(account);
    return {
      state: "accepted", ...(scopes ? { scopes } : {}),
      // gh masks the token but keeps its prefix, and a classic personal access token starts ghp_.
      ...(/^\s*-?\s*Token:\s*ghp_/m.test(account) ? { classic: true } : {}),
    };
  }
  if (/Refresh token for /.test(head)) return SIGNED_OUT;
  // Source "default" is no token found, whatever came of the request gh still makes without one.
  if (/\(default\)\s*$/.test(head)) return SIGNED_OUT;
  if (/Timeout trying /.test(head)) return failure("gh", "timeout");
  const error = /^[ \t]*- Error:(.*)$/m.exec(account)?.[1];
  return error === undefined ? undefined : failure("gh", error);
}

export async function checkGhSignin(exec: Exec): Promise<SigninCheck> {
  const status = async () => {
    const said = await ask(exec, "gh", ["auth", "status", "--hostname", HOSTS.gh]);
    return "state" in said ? said : readGhStatus(`${said.stdout}\n${said.stderr}`);
  };
  const first = await status();
  if (first) return first;
  const user = await currentUser(exec, "gh");
  if (user.state !== "accepted") return user;
  // Only the status text shows the kind of token, and it does once the check passes.
  const again = await status();
  return again && again.state !== "unchecked" ? again : user;
}

function readGlabStatus({ exit, stdout, stderr }: Said): SigninCheck | undefined {
  const text = `${stdout}\n${stderr}`;
  // glab wraps its error box, so a phrase can break across lines.
  if (/\bnot (?:been )?authenticated\b|no GitLab instances have been authenticated|No token found/i
    .test(text.replace(/\s+/g, " "))) return SIGNED_OUT;
  if (/could not read the token:/i.test(text)) return unchecked("glab", "glab could not read its stored token");
  const error = /(?:API call failed|failed to initialize api client):(.*)/i.exec(text)?.[1];
  if (error !== undefined) return failure("glab", error);
  return exit === 0 && /Logged in to /i.test(text) ? { state: "accepted" } : undefined;
}

export async function checkGlabSignin(exec: Exec, options?: SigninOptions): Promise<SigninCheck> {
  const said = await ask(exec, "glab", ["auth", "status", "--hostname", HOSTS.glab], options);
  if ("state" in said) return said;
  return readGlabStatus(said) ?? currentUser(exec, "glab", options);
}

const tokenSchema = z.object({ scopes: z.array(z.string()) });

/** The scopes GitLab says the token holds. A refusal other than 429 counts as signed out. */
export async function checkGlabScopes(exec: Exec, options?: SigninOptions): Promise<SigninCheck> {
  const said = await ask(
    exec, "glab", ["api", "personal_access_tokens/self", "--hostname", HOSTS.glab], options,
  );
  if ("state" in said) return said;
  if (said.exit !== 0) {
    const status = httpStatus(said.stderr);
    const refused = status !== undefined && status >= 400 && status < 500 && status !== 429;
    return refused ? SIGNED_OUT : failure("glab", said.stderr);
  }
  try {
    const { scopes } = tokenSchema.parse(JSON.parse(said.stdout.slice(said.stdout.indexOf("{"))));
    return { state: "accepted", scopes };
  } catch {
    return unchecked("glab", `${HOSTS.glab} sent an answer that could not be read`);
  }
}

/** Scopes from the `Token scopes:` line of `gh auth status`. */
export function tokenScopes(statusText: string): string[] | undefined {
  const line = /Token scopes:\s*(.*)$/m.exec(statusText)?.[1];
  if (!line) return undefined;
  const scopes = [...line.matchAll(/'([^']+)'/g)].map((match) => match[1] ?? "").filter(Boolean);
  return scopes.length > 0 ? scopes : undefined;
}
