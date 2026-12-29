// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SetupToolSchema } from "@spi-code/contracts";
import { type Exec, type ExecOptions, type ExecResult, Gh, Glab } from "@spi-code/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostExec } from "../exec/host-exec.js";
import { ghAccountStatus, glabStatus } from "./status.js";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const ghStatus = async (exec: Exec) => (await ghAccountStatus(exec)).status;

interface Reply {
  stdout?: string;
  stderr?: string;
  exit?: number;
  error?: string;
}

function fakeExec(replies: Record<string, Reply>): Exec {
  const run = async (
    cmd: string,
    args: string[],
    opts: ExecOptions = {},
  ): Promise<ExecResult<string>> => {
    const reply = replies[`${cmd} ${args.slice(0, 2).join(" ")}`] ?? {
      exit: 1,
      error: "unscripted",
    };
    if (reply.error) return { ok: false, error: reply.error, code: null };
    if (reply.stderr) opts.onOutput?.("stderr", reply.stderr);
    const exit = reply.exit ?? 0;
    if (exit !== 0 && !opts.acceptNonZeroExit)
      return { ok: false, error: `exit ${exit}`, code: exit };
    return { ok: true, data: reply.stdout ?? "", exitCode: exit };
  };
  return { runText: run, runJSON: async () => ({ ok: false, error: "unused", code: null }) };
}

const gh = (name: string, exit = 0, stream: "stdout" | "stderr" = "stdout") =>
  fakeExec({
    "gh auth status":
      stream === "stdout" ? { stdout: fixture(name), exit } : { stderr: fixture(name), exit },
  });

it("reports a gh token without the workflow scope as scope-missing", async () => {
  const status = await ghStatus(gh("gh-status-no-workflow.txt"));
  expect(status).toMatchObject({
    state: "scope-missing",
    action: "signin",
    scopes: ["gist", "read:org", "repo"],
    missingScopes: ["workflow"],
  });
  expect(SetupToolSchema.safeParse({ tool: "gh", ...status }).success).toBe(true);
});

it("reports gh as ready when repo and workflow are present, reading stderr too", async () => {
  for (const stream of ["stdout", "stderr"] as const) {
    const status = await ghStatus(gh("gh-status-ok.txt", 0, stream));
    expect(status).toMatchObject({ state: "ready", action: null });
    expect(status.scopes).toContain("workflow");
  }
});

it("explains a classic ghp_ token instead of the OAuth sign-in", async () => {
  const status = await ghStatus(gh("gh-status-classic-token.txt"));
  expect(status.state).toBe("classic-token");
  expect(status.action).toBe("attention");
  expect(status.reason).toMatch(/classic ghp_ personal access token/);
  expect(status.reason).toMatch(/gh auth login --web/);
  expect(SetupToolSchema.safeParse({ tool: "gh", ...status }).success).toBe(true);
});

const glabReplies = (status: Reply, pat: Reply): Record<string, Reply> => ({
  "glab auth status": status,
  "glab api personal_access_tokens/self": pat,
});

it("parses glab status and the token scopes", async () => {
  const ok = await glabStatus(
    fakeExec(
      glabReplies(
        { stdout: fixture("glab-status-ok.txt") },
        { stdout: fixture("glab-pat-self.json") },
      ),
    ),
  );
  expect(ok).toEqual({ state: "ready", action: null, scopes: ["api", "write_repository"] });
  const noApi = await glabStatus(
    fakeExec(
      glabReplies(
        { stdout: fixture("glab-status-ok.txt") },
        { stdout: fixture("glab-pat-self-no-api.json") },
      ),
    ),
  );
  expect(noApi).toMatchObject({
    state: "scope-missing",
    missingScopes: ["api"],
    scopes: ["read_repository"],
  });
  expect(SetupToolSchema.safeParse({ tool: "glab", ...noApi }).success).toBe(true);
});

it("blanks stray GitLab tokens on every glab status call", async () => {
  const envs: (Record<string, string> | undefined)[] = [];
  const base = fakeExec(
    glabReplies(
      { stdout: fixture("glab-status-ok.txt") },
      { stdout: fixture("glab-pat-self.json") },
    ),
  );
  const exec: Exec = {
    ...base,
    runText: (cmd, args, opts) => {
      envs.push(opts?.env);
      return base.runText(cmd, args, opts);
    },
  };
  await glabStatus(exec);
  expect(envs).toHaveLength(2);
  for (const env of envs) {
    expect(env).toEqual({
      GITLAB_TOKEN: "",
      GITLAB_ACCESS_TOKEN: "",
      OAUTH_TOKEN: "",
    });
  }
});

it("says which glab scopes are needed", async () => {
  const status = await glabStatus(
    fakeExec(
      glabReplies(
        { stdout: fixture("glab-status-ok.txt") },
        { stdout: fixture("glab-pat-self-no-api.json") },
      ),
    ),
  );
  expect(status.reason).toMatch(/needs the api or read_api scope/);
});

it("flags a classic ghp_ token only on the active gh account", async () => {
  const status = await ghStatus(gh("gh-status-inactive-classic.txt"));
  expect(status).toMatchObject({
    state: "scope-missing",
    action: "signin",
    scopes: ["gist", "read:org", "repo"],
    missingScopes: ["workflow"],
  });
});

// The lines gh 2.108.0 and glab 1.140.0 print, from pkg/cmd/auth/status and
// internal/commands/auth/status; `error` is absent before gh 2.104.
const failedAccount = (error?: string, { active = true, source = "keyring" } = {}) =>
  `  X Failed to log in to github.com account octocat (${source})
  - Active account: ${active}
  - The token in ${source} is invalid.
  - To re-authenticate, run: gh auth login -h github.com
  - To forget about this account, run: gh auth logout -h github.com -u octocat
${error === undefined ? "" : `  - Error: ${error}\n`}`;
const timedOutAccount = (active: boolean, source = "keyring") =>
  `  X Timeout trying to log in to github.com account octocat (${source})
  - Active account: ${active}
  - Error: Get "https://api.github.com/": context deadline exceeded
`;
const REFRESH_REJECTED = `github.com
  X Refresh token for github.com account octocat was rejected
  - Active account: true
  - The stored expiring credential was removed because its refresh token is no longer valid.
  - To re-authenticate, run: gh auth login -h github.com
  - Error: refresh token for github.com was rejected; the stored credential was removed
`;
const UNAUTHORIZED = "HTTP 401: Bad credentials (https://api.github.com/)";
const NOT_STORED =
  "! Refreshed the token of account octocat on github.com but could not store it: keyring is locked. The stored token can no longer be refreshed, so run `gh auth login -h github.com` to sign in again.\n";
const NO_REASON = `github.com\n${failedAccount()}`;
const gitlab = (error: string, token = "✓ Token found in operating system keyring: ****") =>
  `community.opengroup.org
  x community.opengroup.org: ${error}
  ✓ Git operations for community.opengroup.org configured to use https protocol.
  ✓ REST API Endpoint: https://community.opengroup.org/api/v4/
  ${token}

   ERROR

  X could not authenticate to one or more of the configured GitLab instances.
`;
const called = (error: string) => gitlab(`API call failed: ${error}`);
/** What `gh api --include` prints: pkg/cmd/api/api.go v2.40.0 and v2.108.0. */
const answer = (status: string, stderr = "", body = ""): Said => ({
  stdout: `HTTP/2.0 ${status}\nReport-To: {"group":"401"}\r\n\r\n${body}`,
  ...(stderr ? { stderr: `${stderr}\n`, exit: 1 } : {}),
});
/** What `glab api` prints: commands/api/api.go v1.37.0 to internal/commands/api/api.go v1.140.0. */
const glabError = (line: string): Said => ({ stderr: `glab: ${line}\n`, exit: 1 });
/** gh pkg/cmd/auth/status/status.go v2.39.2: the login line follows a failed check too. */
const oldGh = (failed = "", login = "") => `github.com
${failed}  ✓ Logged in to github.com as ${login} (keyring)
  ✓ Git operations for github.com configured to use https protocol.
  ✓ Token: gho_************************************
  ✓ Token scopes: gist, read:org, repo
`;
const oldGhRefused = (status: number): Said => ({
  stderr: oldGh(
    `  X github.com: api call failed: HTTP ${status}: Request refused (https://api.github.com/graphql)\n`,
  ),
  exit: 1,
});
/** glab commands/auth/status/status.go v1.37.0, which exits 0 whatever the call came to. */
const oldGlab = (line: string, token = "x No token provided"): Said => ({
  stderr: `community.opengroup.org\n  ${line}\n  ${token}\n`,
});
const OFFLINE = "dial tcp: lookup community.opengroup.org: no such host";
const USER_URL = "https://community.opengroup.org/api/v4/user";
const GLAB_OK: Said = { stderr: fixture("glab-status-ok.txt") };

interface Said {
  stdout?: string;
  stderr?: string;
  exit?: number | "killed" | "hung";
}
interface Script {
  status: Said;
  user?: Said;
  scopes?: Said;
  /** What the second `auth status` prints. */
  then?: Said;
}
type Expected = { state: string; why?: string };
const READY = { state: "ready" };
const OUT = { state: "signed-out" };
const failed = (why: string) => ({ state: "failed", why });

const ghRows: [string, Script, Expected][] = [
  ["accepted", { status: { stdout: fixture("gh-status-ok.txt") } }, READY],
  ["a 401", { status: { stderr: `github.com\n${failedAccount(UNAUTHORIZED)}`, exit: 1 } }, OUT],
  ["a rejected refresh token", { status: { stderr: REFRESH_REJECTED, exit: 1 } }, OUT],
  ["no account", { status: { stderr: fixture("gh-status-signed-out.txt"), exit: 1 } }, OUT],
  [
    "no account on this host",
    { status: { stderr: "You are not logged into any accounts on github.com\n", exit: 1 } },
    OUT,
  ],
  [
    "no account on this host, in the words of gh 2.31",
    {
      status: {
        stderr: 'Hostname "github.com" not found among authenticated GitHub hosts\n',
        exit: 1,
      },
    },
    OUT,
  ],
  [
    "a timeout",
    { status: { stderr: `github.com\n${timedOutAccount(true)}`, exit: 1 } },
    failed("github.com timed out"),
  ],
  [
    "no DNS",
    {
      status: {
        stderr: `github.com\n${failedAccount('Get "https://api.github.com/": dial tcp: lookup api.github.com: no such host')}`,
        exit: 1,
      },
    },
    failed("github.com could not be reached"),
  ],
  ...[403, 429, 503].map((status): [string, Script, Expected] => [
    `HTTP ${status}`,
    {
      status: {
        stderr: `github.com\n${failedAccount(`HTTP ${status}: Refused (https://api.github.com/)`)}`,
        exit: 1,
      },
    },
    failed(`github.com answered HTTP ${status}`),
  ]),
  ...[
    failedAccount(UNAUTHORIZED, { source: "default" }),
    failedAccount(undefined, { source: "default" }),
    failedAccount("HTTP 503 (https://api.github.com/)", { source: "default" }),
    timedOutAccount(true, "default"),
  ].map((account, index): [string, Script, Expected] => [
    `no token it can read, after a removed login or a locked keyring (${["a 401", "no reason", "HTTP 503", "a timeout"][index]})`,
    { status: { stderr: `github.com\n${account}`, exit: 1 } },
    OUT,
  ]),
  ["gh killed", { status: { exit: "killed" } }, failed("gh did not finish")],
  ["gh hung", { status: { exit: "hung" } }, failed("gh timed out")],
  [
    "output that cannot be parsed",
    { status: { stderr: "opaque\n", exit: 1 }, user: { stderr: "opaque\n", exit: 1 } },
    failed("gh did not say why"),
  ],
  [
    "accepted beside an account GitHub rejects",
    {
      status: {
        stderr: `${fixture("gh-status-ok.txt")}\n${failedAccount(UNAUTHORIZED, { active: false })}`,
        exit: 1,
      },
    },
    READY,
  ],
  [
    "accepted beside an account that timed out",
    {
      status: { stderr: `${fixture("gh-status-ok.txt")}\n${timedOutAccount(false)}`, exit: 1 },
    },
    READY,
  ],
  [
    "a classic token beside an account GitHub rejects",
    {
      status: {
        stderr: `${fixture("gh-status-classic-token.txt")}\n${failedAccount(UNAUTHORIZED, { active: false })}`,
        exit: 1,
      },
    },
    { state: "classic-token" },
  ],
  [
    "an outage beside an account GitHub rejects",
    {
      status: {
        stderr: `github.com\n${failedAccount("HTTP 503 (https://api.github.com/)")}\n${failedAccount(UNAUTHORIZED, { active: false })}`,
        exit: 1,
      },
    },
    failed("github.com answered HTTP 503"),
  ],
  [
    "no reason given, then a 401",
    {
      status: { stderr: NO_REASON, exit: 1 },
      user: answer("401 Unauthorized", "gh: Bad credentials (HTTP 401)"),
    },
    OUT,
  ],
  [
    "no reason given, then an outage",
    {
      status: { stderr: NO_REASON, exit: 1 },
      user: answer("502 Bad Gateway", "gh: HTTP 502"),
    },
    failed("github.com answered HTTP 502"),
  ],
  [
    "no reason given, then no token to send",
    {
      status: { stderr: NO_REASON, exit: 1 },
      user: { stderr: "To get started with GitHub CLI, please run:  gh auth login\n", exit: 4 },
    },
    OUT,
  ],
  [
    "no reason given, then an outage with a token gh could read but not renew",
    {
      status: { stderr: NO_REASON, exit: 1 },
      user: answer("502 Bad Gateway", `gh: HTTP 502\n${NOT_STORED}`),
    },
    failed("github.com answered HTTP 502"),
  ],
  [
    "no reason given, then accepted with a classic token",
    {
      status: { stderr: NO_REASON, exit: 1 },
      user: { stdout: "HTTP/2.0 200 OK\r\nX-Oauth-Scopes: repo, workflow\r\n\r\n" },
      // biome-ignore lint/suspicious/noThenProperty: a script's second answer, never awaited
      then: { stdout: fixture("gh-status-classic-token.txt") },
    },
    { state: "classic-token" },
  ],
  [
    "an unsupported flag, then accepted",
    {
      status: { stderr: "unknown flag: --hostname\n", exit: 1 },
      user: { stdout: "HTTP/2.0 200 OK\r\nX-Oauth-Scopes: repo, workflow\r\n\r\n" },
    },
    READY,
  ],
  [
    "an unsupported flag, then accepted without the workflow scope",
    {
      status: { stderr: "unknown flag: --hostname\n", exit: 1 },
      user: { stdout: "HTTP/2.0 200 OK\r\nX-Oauth-Scopes: repo\r\n\r\n" },
    },
    { state: "scope-missing" },
  ],
  ...[
    ["timed out for", timedOutAccount(true)],
    ["was accepted for", fixture("gh-status-ok.txt")],
  ].map(([end, text = ""]): [string, Script, Expected] => [
    `no reason given, then a second status that ${end} another account`,
    {
      status: { stderr: NO_REASON, exit: 1 },
      user: answer("200 OK"),
      // biome-ignore lint/suspicious/noThenProperty: a script's second answer, never awaited
      then: { stderr: text.replace("octocat", "hubot"), exit: 1 },
    },
    failed("the account changed during the check"),
  ]),
  ["accepted by gh 2.39", { status: { stdout: oldGh("", "octocat") } }, READY],
  [
    "the login line gh 2.39 prints after a 403",
    {
      status: oldGhRefused(403),
      user: answer("403 Forbidden", "gh: Request refused (HTTP 403)"),
    },
    failed("github.com answered HTTP 403"),
  ],
  [
    "the login line gh 2.39 prints after a 401",
    {
      status: oldGhRefused(401),
      user: answer("401 Unauthorized", "gh: Bad credentials (HTTP 401)"),
    },
    OUT,
  ],
  [
    "the login line gh 2.39 prints after a 403, with no answer to the request",
    { status: oldGhRefused(403), user: { exit: "killed" } },
    failed("gh did not finish"),
  ],
  [
    "the login line gh 2.39 prints after a 403, then accepted",
    { status: oldGhRefused(403), user: answer("200 OK") },
    READY,
  ],
  [
    "a 403 whose message holds a 401",
    {
      status: { stderr: NO_REASON, exit: 1 },
      user: answer("403 Forbidden", "gh: Request ID: 401-abc (HTTP 403)"),
    },
    failed("github.com answered HTTP 403"),
  ],
  [
    "a 401 whose body gh cannot read",
    {
      status: { stderr: NO_REASON, exit: 1 },
      user: answer("401 Unauthorized", "unexpected end of JSON input"),
    },
    OUT,
  ],
  // The error line is HTTPError.Error in go-gh pkg/api/errors.go v2.17.1.
  [
    "a 403 that says it is not logged in",
    {
      status: {
        stderr: `github.com\n${failedAccount("HTTP 403: You are not logged into any accounts on github.com (https://api.github.com/)")}`,
        exit: 1,
      },
    },
    failed("github.com answered HTTP 403"),
  ],
];

const PAT: Said = { stdout: fixture("glab-pat-self.json") };
const glabRows: [string, Script, Expected][] = [
  ["accepted", { status: GLAB_OK, scopes: PAT }, READY],
  ["a 401", { status: { stderr: fixture("glab-status-rejected.txt"), exit: 1 } }, OUT],
  [
    "a rejected refresh token",
    {
      status: {
        stderr: called(
          `Get "${USER_URL}": oauth2: "invalid_grant" "The provided authorization grant is invalid"`,
        ),
        exit: 1,
      },
    },
    OUT,
  ],
  ["no account", { status: { stderr: fixture("glab-status-signed-out.txt"), exit: 1 } }, OUT],
  [
    "no token while offline",
    {
      status: {
        stderr: gitlab(
          `API call failed: Get "${USER_URL}": dial tcp: no such host`,
          "! No token found (checked config file, keyring, and environment variables).",
        ),
        exit: 1,
      },
    },
    OUT,
  ],
  [
    "a timeout on port 443",
    {
      status: {
        stderr: called(`Get "${USER_URL}": dial tcp 10.0.0.1:443: i/o timeout`),
        exit: 1,
      },
    },
    failed("community.opengroup.org timed out"),
  ],
  [
    "a refused connection",
    {
      status: {
        stderr: called(`Get "${USER_URL}": dial tcp 10.0.0.1:443: connect: connection refused`),
        exit: 1,
      },
    },
    failed("community.opengroup.org could not be reached"),
  ],
  ...[403, 429, 503].map((status): [string, Script, Expected] => [
    `HTTP ${status}`,
    { status: { stderr: called(`GET ${USER_URL}: ${status} {message: Refused}`), exit: 1 } },
    failed(`community.opengroup.org answered HTTP ${status}`),
  ]),
  [
    "an outage while refreshing",
    {
      status: {
        stderr: called(`Get "${USER_URL}": oauth2: cannot fetch token: 500 Internal Server Error`),
        exit: 1,
      },
    },
    failed("community.opengroup.org answered HTTP 500"),
  ],
  [
    "a locked keyring",
    { status: { stderr: gitlab("could not read the token: exit status 36", ""), exit: 1 } },
    failed("glab could not read its stored token"),
  ],
  ["glab killed", { status: { exit: "killed" } }, failed("glab did not finish")],
  [
    "output that cannot be parsed",
    { status: { stderr: "opaque\n", exit: 1 }, user: { stderr: "opaque\n", exit: 1 } },
    failed("glab did not say why"),
  ],
  [
    "output that cannot be parsed, then a 401",
    {
      status: { stderr: "opaque\n", exit: 1 },
      user: glabError("401 Unauthorized (HTTP 401)"),
    },
    OUT,
  ],
  [
    "output that cannot be parsed, then a 403 whose message holds a 401",
    {
      status: { stderr: "opaque\n", exit: 1 },
      user: glabError("Request ID: 401-a (HTTP 403)"),
    },
    failed("community.opengroup.org answered HTTP 403"),
  ],
  // client-go v3.63.0 gitlab.go returns the token source's error as it is, with no URL before it.
  [
    "a refresh token glab 1.140 says was rejected",
    {
      status: {
        stderr: called('oauth2: "invalid_grant" "The provided authorization grant is invalid"'),
        exit: 1,
      },
    },
    OUT,
  ],
  // The error line is ErrorResponse.Error in go-gitlab gitlab.go v0.93.0 and client-go v3.63.0.
  ...[
    "{message: User is not authenticated via SAML}",
    "{message: ! No token found}",
    "{message: could not read the token: 401}",
    '{message: oauth2: "invalid_grant"}',
  ].map((message): [string, Script, Expected] => [
    `a 403 that says ${message}`,
    { status: { stderr: called(`GET ${USER_URL}: 403 ${message}`), exit: 1 } },
    failed("community.opengroup.org answered HTTP 403"),
  ]),
  [
    "a 403 page that shows a no-token line",
    {
      status: {
        stderr: called(
          `GET ${USER_URL}: 403 failed to parse unknown error format: <pre>\n  ! No token provided\n</pre>`,
        ),
        exit: 1,
      },
    },
    failed("community.opengroup.org answered HTTP 403"),
  ],
  [
    "a 403 page that shows a login line, from glab 1.37",
    {
      status: oldGlab(
        `x community.opengroup.org: api call failed: GET ${USER_URL}: 403 failed to parse unknown error format: <p>\n  ✓ Logged in to proxy</p>`,
        "✓ Token: **************************",
      ),
    },
    failed("community.opengroup.org answered HTTP 403"),
  ],
  [
    "no account, in the words of glab 1.37",
    {
      status: {
        stderr:
          "No GitLab instance has been authenticated with glab. Run `glab auth login` to authenticate.\n",
        exit: 1,
      },
    },
    OUT,
  ],
  [
    "no account on this host, in the words of glab 1.37",
    {
      status: {
        stderr:
          "x community.opengroup.org not authenticated with glab. Run `glab auth login --hostname community.opengroup.org` to authenticate\n",
        exit: 1,
      },
    },
    OUT,
  ],
  [
    "no token while offline, in the words of glab 1.37",
    {
      status: oldGlab(`x community.opengroup.org: api call failed: Get "${USER_URL}": ${OFFLINE}`),
    },
    OUT,
  ],
  // commands/auth/status/status.go v1.53.0
  [
    "no token while offline, in the words of glab 1.53",
    {
      status: {
        stderr: gitlab(
          `API call failed: Get "${USER_URL}": ${OFFLINE}`,
          "! No token provided in configuration file.",
        ),
        exit: 1,
      },
    },
    OUT,
  ],
  [
    "a token from the environment, which glab 1.37 does not count as provided",
    {
      status: oldGlab("✓ Logged in to community.opengroup.org as octocat ()"),
      scopes: PAT,
    },
    READY,
  ],
];
// glab prints the body to stdout, and only the status when the body holds no message.
const refusal = (line: string, body: string): Said => ({ ...glabError(line), stdout: body });
const scopeRows: [string, Said, Expected][] = [
  ["a 401", refusal("401 Unauthorized (HTTP 401)", '{"message":"401 Unauthorized"}'), OUT],
  [
    "a revoked token",
    refusal(
      "HTTP 401",
      '{"error":"invalid_token","error_description":"Token was revoked. You have to re-authorize from the user."}',
    ),
    OUT,
  ],
  [
    "a blocked account",
    refusal(
      "403 Forbidden - Your account has been blocked. (HTTP 403)",
      '{"message":"403 Forbidden - Your account has been blocked."}',
    ),
    OUT,
  ],
  [
    "a token without the scope",
    refusal(
      "HTTP 403",
      '{"error":"insufficient_scope","error_description":"The request requires higher privileges than provided by the access token.","scope":"api read_api"}',
    ),
    OUT,
  ],
  ["a 404", refusal("404 Not Found (HTTP 404)", '{"message":"404 Not Found"}'), OUT],
  ...[401, 403, 406, 407].map((status): [string, Said, Expected] => [
    `a proxy's ${status} page`,
    refusal(`HTTP ${status}`, "<html>proxy</html>"),
    failed(`community.opengroup.org answered HTTP ${status}`),
  ]),
  [
    "a token of another kind",
    refusal(
      "400 Bad request - This endpoint requires token type to be a personal access token (HTTP 400)",
      '{"message":"400 Bad request - This endpoint requires token type to be a personal access token"}',
    ),
    OUT,
  ],
  ...(
    [
      [403, "Forbidden"],
      [403, "403 Forbidden by corporate web policy"],
      [401, "401 Unauthorized by the web gateway"],
      [401, "403 Forbidden"],
      [400, "400 Bad request - blocked"],
      [407, "407 Proxy Authentication Required"],
    ] as const
  ).map(([status, message]): [string, Said, Expected] => [
    `a proxy's ${status} that says ${message}`,
    refusal(`${message} (HTTP ${status})`, JSON.stringify({ message })),
    failed(`community.opengroup.org answered HTTP ${status}`),
  ]),
  ["a 408", glabError("HTTP 408"), failed("community.opengroup.org answered HTTP 408")],
  ["a 429", glabError("HTTP 429"), failed("community.opengroup.org answered HTTP 429")],
  ["a 502", glabError("HTTP 502"), failed("community.opengroup.org answered HTTP 502")],
  [
    "a 502 whose message holds a 401",
    glabError("Request ID: 401-a (HTTP 502)"),
    failed("community.opengroup.org answered HTTP 502"),
  ],
  [
    "a timeout",
    { stderr: `Get "${USER_URL}": context deadline exceeded\n`, exit: 1 },
    failed("community.opengroup.org timed out"),
  ],
  [
    "no DNS",
    { stderr: `Get "${USER_URL}": dial tcp: no such host\n`, exit: 1 },
    failed("community.opengroup.org could not be reached"),
  ],
  [
    "a proxy's page",
    { stdout: "<html>proxy login</html>" },
    failed("community.opengroup.org sent an answer that could not be read"),
  ],
  ["glab killed", { exit: "killed" }, failed("glab did not finish")],
];

describe.skipIf(process.platform === "win32")("fixture gh and glab through HostExec", () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "spi-signin-"));
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  function tool(name: "gh" | "glab", script: Script): Exec {
    const answer = ({ stdout = "", stderr = "", exit = 0 }: Said, key: string) => {
      writeFileSync(join(directory, `${key}.out`), stdout);
      writeFileSync(join(directory, `${key}.err`), stderr);
      const end = { killed: "kill -9 $$", hung: "exec sleep 30" };
      return `cat "$here/${key}.out"; cat "$here/${key}.err" >&2; ${
        typeof exit === "number" ? `exit ${exit}` : end[exit]
      }`;
    };
    writeFileSync(
      join(directory, name),
      `#!/bin/sh
here="$(dirname "$0")"
echo "$*" >> "$here/calls"
if [ "$GLAB_COLOR" = always ]; then printf '\\033[1;34m'; printf '\\033[1;34m' >&2; fi
case "$1 $2" in
"auth status")
  if [ -f "$here/asked" ]; then ${answer(script.then ?? script.status, "then")}; fi
  ${script.then ? ': > "$here/asked"' : ":"}
  ${answer(script.status, "status")};;
"api user") ${answer(script.user ?? { exit: 99 }, "user")};;
"api personal_access_tokens/self") ${answer(script.scopes ?? { exit: 99 }, "scopes")};;
esac
`,
      { mode: 0o755 },
    );
    const exec = new HostExec({
      appData: directory,
      installer: { binDir: async () => undefined },
      capturedPath: `${directory}:/usr/bin:/bin`,
      // As an operator's shell can have it: glab then colours its output through a pipe.
      env: {
        HOME: directory,
        PATH: "/usr/bin:/bin",
        ...(name === "glab" ? { GLAB_COLOR: "always" } : {}),
      },
    });
    const limit = (opts?: ExecOptions) =>
      script.status.exit === "hung" ? { ...opts, timeoutMs: 300 } : opts;
    return {
      runText: (cmd, args, opts) => exec.runText(cmd, args, limit(opts)),
      runJSON: (cmd, args, opts) => exec.runJSON(cmd, args, limit(opts)),
    };
  }
  const calls = () => readFileSync(join(directory, "calls"), "utf8").trim().split("\n");

  async function reads(name: "gh" | "glab", exec: Exec, { state, why }: Expected) {
    const row = await (name === "gh" ? ghStatus : glabStatus)(exec);
    expect(row).toMatchObject({
      state,
      ...(state === "failed" ? { action: "attention" } : {}),
      ...(state === "signed-out" ? { action: "signin" } : {}),
      ...(why ? { reason: `${name} sign-in could not be checked: ${why}.` } : {}),
    });
    expect(SetupToolSchema.safeParse({ tool: name, ...row }).success).toBe(true);
    expect(JSON.stringify(row)).not.toMatch(/octocat|\*\*|https:/);
    return row;
  }

  it.each([
    ...ghRows.map(([name, script, expected]) => ["gh", name, script, expected] as const),
    ...glabRows.map(([name, script, expected]) => ["glab", name, script, expected] as const),
  ])(
    "reads %s with %s the same in Readiness and the sweep",
    async (name, _case, script, expected) => {
      const exec = tool(name, script);
      const row = await reads(name, exec, expected);

      rmSync(join(directory, "asked"), { force: true });
      const signedOut = vi.fn();
      const swept = await (name === "gh" ? new Gh(exec) : new Glab(exec)).status(signedOut);
      expect(swept.ok).toBe(row.state !== "failed" && row.state !== "signed-out");
      expect(signedOut).toHaveBeenCalledTimes(row.state === "signed-out" ? 1 : 0);
      if (row.state === "failed") expect(swept.detail).toBe(row.reason);
    },
  );

  it.each(scopeRows)(
    "reads glab with %s from the scope lookup",
    async (_case, scopes, expected) => {
      await reads("glab", tool("glab", { status: GLAB_OK, scopes }), expected);
    },
  );

  it("asks nothing more once the status output says", async () => {
    await ghStatus(tool("gh", { status: { stdout: fixture("gh-status-ok.txt") } }));
    await glabStatus(tool("glab", { status: GLAB_OK, scopes: PAT }));
    expect(calls()).toEqual([
      "auth status --hostname github.com",
      "auth status --hostname community.opengroup.org",
      "api personal_access_tokens/self --hostname community.opengroup.org",
    ]);
  });

  it.each<[string, Script, string | undefined]>([
    ["a timeout", { status: { stderr: timedOutAccount(true), exit: 1 } }, "octocat"],
    [
      "no reason, then no answer",
      { status: { stderr: NO_REASON, exit: 1 }, user: { exit: "killed" } },
      "octocat",
    ],
    [
      "a second status for another account",
      {
        status: { stderr: NO_REASON, exit: 1 },
        user: answer("200 OK"),
        // biome-ignore lint/suspicious/noThenProperty: a script's second answer, never awaited
        then: { stderr: timedOutAccount(true).replace("octocat", "hubot"), exit: 1 },
      },
      "hubot",
    ],
    ["gh killed", { status: { exit: "killed" } }, undefined],
    [
      "a token from the environment",
      {
        status: {
          stderr:
            "github.com\n  X Timeout trying to log in to github.com using token (GH_TOKEN)\n  - Active account: true\n",
          exit: 1,
        },
      },
      undefined,
    ],
  ])("knows which account gh could not check after %s", async (_case, script, account) => {
    expect(await ghAccountStatus(tool("gh", script))).toMatchObject({
      status: { state: "failed" },
      account,
    });
  });

  it.each(["gh", "glab"] as const)(
    "says %s is not installed when it cannot start",
    async (name) => {
      const exec = tool(name, { status: {} });
      rmSync(join(directory, name));
      expect(await (name === "gh" ? ghStatus : glabStatus)(exec)).toEqual({
        state: "failed",
        action: "attention",
        reason: `${name} is not installed.`,
      });
      expect(await (name === "gh" ? new Gh(exec) : new Glab(exec)).status()).toEqual({
        ok: false,
        detail: `${name} is not installed`,
      });
    },
  );
});
