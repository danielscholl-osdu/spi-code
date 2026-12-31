// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { GITLAB_HOST } from "./config.js";
import { type Exec, type ExecOptions, notStarted } from "./exec/index.js";

type Tool = "gh" | "glab";

/** What one check of the account in use proved. Only a 401, a rejected refresh token, no account
 * or a gh that holds no token it can read proves a sign-out. A reason is fixed words and a status,
 * never the tool's own output. */
export type SigninCheck =
  | { state: "accepted"; scopes?: string[]; classic?: true }
  | { state: "signed-out" }
  | { state: "missing" }
  | { state: "unchecked"; reason: string };

export type SigninOptions = Pick<ExecOptions, "env" | "signal" | "mayBeEnded">;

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
    ...options,
    acceptNonZeroExit: true, timeoutMs: CHECK_TIMEOUT_MS,
    onOutput: (stream, text) => { if (stream === "stderr") stderr += text; },
  });
  if (result.ok) return { exit: result.exitCode ?? null, stdout: result.data, stderr: result.stderr ?? stderr };
  if (result.code === null && result.error === `spawn ${tool} ENOENT`) return { state: "missing" };
  if (result.error.startsWith(notStarted(tool))) {
    return unchecked(tool, result.error.slice(notStarted(tool).length).replace(/\.$/, ""));
  }
  return unchecked(tool, /timed out/i.test(result.error) ? `${tool} timed out` : `${tool} did not finish`);
}

// Where each tool puts a status of its own: gh's first line with --include, the end of glab's error
// line, and the start of an error in auth status output. Any other number is the server's text.
const STATUS =
  /^\s*(?:HTTP(?:\/\S+)?|glab: (?:[\s\S]*\()?HTTP(?= \d{3}\)?$)|GET \S+:|(?:Get "[^"]*": )?oauth2: cannot fetch token:) (\d{3})\b/m;

function statusIn(said: string): number | undefined {
  return Number(STATUS.exec(said)?.[1]) || undefined;
}

/** Judges the error a tool gave for a request it made with the account's token. */
function failure(tool: Tool, said: string): SigninCheck {
  const status = statusIn(said);
  const host = HOSTS[tool];
  if (status === 401) return SIGNED_OUT;
  if (status !== undefined) return unchecked(tool, `${host} answered HTTP ${status}`);
  // With no status, this is glab's own text and not the server's.
  if (tool === "glab" && /oauth2:\s+"invalid_grant"/.test(said)) return SIGNED_OUT;
  if (/time(?:d )?out|deadline exceeded/i.test(said)) return unchecked(tool, `${host} timed out`);
  if (/dial tcp|no such host|connection re|network is|x509|tls:|\bEOF\b/i.test(said)) {
    return unchecked(tool, `${host} could not be reached`);
  }
  return unchecked(tool, `${tool} did not say why`);
}

/** Settles a status output that names no reason, by the HTTP status of one current-user request. */
async function currentUser(exec: Exec, tool: Tool, options?: SigninOptions): Promise<SigninCheck> {
  // glab gets no --include, which prints GitLab's session cookie.
  const args = ["api", "user", "--hostname", HOSTS[tool], "--silent", ...(tool === "gh" ? ["--include"] : [])];
  const said = await ask(exec, tool, args, options);
  if ("state" in said) return said;
  if (said.exit === 0) {
    const scopes = /^x-oauth-scopes:(.*)$/im.exec(said.stdout)?.[1]
      ?.split(",").map((scope) => scope.trim()).filter(Boolean);
    return { state: "accepted", ...(scopes?.length ? { scopes } : {}) };
  }
  // gh exits 4 when it has no login to send. Its text will not do: gh also names `gh auth login`
  // in a warning about a token it can read but not renew.
  if (tool === "gh" && said.exit === 4) return SIGNED_OUT;
  return failure(tool, `${said.stdout}\n${said.stderr}`);
}

const GH_ACCOUNT =
  /^(?=[ \t]*(?:\S+[ \t]+)?(?:Logged in to|Failed to log in to|Timeout trying to log in to|Refresh token for) )/m;
const GH_NO_ACCOUNT =
  /^(?:You are not logged into any |Hostname "github\.com" not found among authenticated GitHub hosts)/m;

/** What `gh auth status` says of the active account; no check when it does not say. */
function readGhStatus(
  { exit, stdout, stderr }: Said,
): { check?: SigninCheck | undefined; account?: string | undefined } {
  const text = `${stdout}\n${stderr}`;
  const accounts = text.split(GH_ACCOUNT).filter((block) => GH_ACCOUNT.test(block));
  if (accounts.length === 0) return GH_NO_ACCOUNT.test(text) ? { check: SIGNED_OUT } : {};
  const active = accounts.find((block) => /^\s*- Active account:\s*true\s*$/im.test(block));
  // gh before 2.40 holds one account and does not mark it active.
  const block = active ??
    accounts.find((one) => accounts.length === 1 && !/^\s*- Active account:/im.test(one));
  if (block === undefined) return {};
  const head = block.trimStart().split("\n", 1)[0] ?? "";
  const account = / account (\S+) (?:\(|was )/.exec(head)?.[1];
  if (/Logged in to /.test(head)) {
    // Before 2.40 this line also follows a check that failed, so only exit 0 proves it.
    if (!active && exit !== 0) return {};
    const scopes = tokenScopes(block);
    return {
      account,
      check: {
        state: "accepted", ...(scopes ? { scopes } : {}),
        // gh masks the token but keeps its prefix, and a classic personal access token starts ghp_.
        ...(/^\s*-?\s*Token:\s*ghp_/m.test(block) ? { classic: true } : {}),
      },
    };
  }
  if (/Refresh token for /.test(head)) return { account, check: SIGNED_OUT };
  // Source "default" is no token found, whatever came of the request gh still makes without one.
  if (/\(default\)\s*$/.test(head)) return { account, check: SIGNED_OUT };
  if (/Timeout trying /.test(head)) return { account, check: failure("gh", "timeout") };
  const error = /^[ \t]*- Error:(.*)$/m.exec(block)?.[1];
  return { account, check: error === undefined ? undefined : failure("gh", error) };
}

/** The check, and the account gh named as active, if it named one. */
export type GhSigninCheck = SigninCheck & { account?: string | undefined };

export async function checkGhSignin(exec: Exec): Promise<GhSigninCheck> {
  const status = async (): Promise<ReturnType<typeof readGhStatus>> => {
    const said = await ask(exec, "gh", ["auth", "status", "--hostname", HOSTS.gh]);
    return "state" in said ? { check: said } : readGhStatus(said);
  };
  const { check, account } = await status();
  if (check) return { ...check, account };
  const user = await currentUser(exec, "gh");
  if (user.state !== "accepted") return { ...user, account };
  // Only the status text shows the kind of token, and it does once the check passes.
  const again = await status();
  if (again.account !== undefined && again.account !== account) {
    return { ...unchecked("gh", "the account changed during the check"), account: again.account };
  }
  return { ...(again.check && again.check.state !== "unchecked" ? again.check : user), account };
}

// glab's own lines, each matched at its place, since a server's text can hold the same words.
const GLAB_ERROR =
  /^[ \t]*\S+ \S+: (?:API call failed|failed to initialize api client|(could not read the token)):(.*)$/im;
const GLAB_NO_TOKEN =
  /^[ \t]*\S+ No token (?:found \(checked .*\)\.|provided(?: in configuration file\.)?)\s*$/m;
const GLAB_NO_ACCOUNT =
  /(?:\S+\.\S+ (?:has not been|not)|No GitLab instances? ha(?:s|ve) been) authenticated with glab\b/i;

function readGlabStatus({ exit, stdout, stderr }: Said): SigninCheck | undefined {
  const text = `${stdout}\n${stderr}`;
  const error = GLAB_ERROR.exec(text);
  if (!error && exit === 0 && /^\W*Logged in to /m.test(text)) return { state: "accepted" };
  if (error?.[1]) return unchecked("glab", "glab could not read its stored token");
  // After an error with a status the text can be the server's. Without one no server answered, as
  // when glab has no token and is offline.
  const said = error?.[2] ?? "";
  if (statusIn(said) === undefined && GLAB_NO_TOKEN.test(text)) return SIGNED_OUT;
  if (error) return failure("glab", said);
  // glab wraps its error box, so a phrase can break across lines.
  return GLAB_NO_ACCOUNT.test(text.replace(/\s+/g, " ")) ? SIGNED_OUT : undefined;
}

export async function checkGlabSignin(exec: Exec, options?: SigninOptions): Promise<SigninCheck> {
  const said = await ask(exec, "glab", ["auth", "status", "--hostname", HOSTS.glab], options);
  if ("state" in said) return said;
  return readGlabStatus(said) ?? currentUser(exec, "glab", options);
}

const tokenSchema = z.object({ scopes: z.array(z.string()) });

const refusalSchema = z.object({ message: z.string().optional(), error: z.string().optional() });

// How this endpoint refuses a token, from GitLab's lib/api: helpers.rb, api.rb, api_guard.rb and
// personal_access_tokens/self_information.rb. The 400 is for a token of another kind.
const REFUSAL =
  /^(?:401 Unauthorized|403 Forbidden(?: - .+)?|404 Not [Ff]ound|400 Bad request - This endpoint requires token type to be a personal access token)$/;
const REFUSAL_CODE = /^(?:invalid_token|insufficient_(?:granular_)?scope|dpop_error)$/;

/** Whether a body is GitLab's own refusal, not a proxy's.
 * glab's error line cannot tell: a revoked token's body has no message, so glab prints only the status. */
function gitlabRefused(status: number, body: string): boolean {
  try {
    const { message, error = "" } = refusalSchema.parse(JSON.parse(body));
    const said = message ?? error;
    return (said.startsWith(`${status} `) && REFUSAL.test(said)) ||
      ([401, 403].includes(status) && REFUSAL_CODE.test(error));
  } catch {
    return false;
  }
}

// glab 1.141 prints no HTTP status for this GraphQL refusal.
const invalidGraphqlToken = z.strictObject({
  errors: z.tuple([z.strictObject({ message: z.literal("Invalid token") })]),
});

/** A project can be missing. Only an access refusal from GitLab itself calls for sign-in. */
export function gitlabReadRefused(stderr: string, body: string, graphql: boolean): boolean {
  if (graphql && stderr.trim() === "glab: Invalid token") {
    try {
      return invalidGraphqlToken.safeParse(JSON.parse(body)).success;
    } catch {
      return false;
    }
  }
  const status = statusIn(stderr);
  return (status === 401 || status === 403) && /^glab: /m.test(stderr) && gitlabRefused(status, body);
}

/** The scopes GitLab says the token holds. Only GitLab's own refusal counts as signed out. */
export async function checkGlabScopes(exec: Exec, options?: SigninOptions): Promise<SigninCheck> {
  const said = await ask(exec, "glab", ["api", "personal_access_tokens/self", "--hostname", HOSTS.glab], options);
  if ("state" in said) return said;
  if (said.exit !== 0) {
    const status = statusIn(said.stderr);
    if (status === undefined || !/^glab: /m.test(said.stderr)) return failure("glab", said.stderr);
    if (gitlabRefused(status, said.stdout)) return SIGNED_OUT;
    return unchecked("glab", `${HOSTS.glab} answered HTTP ${status}`);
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
