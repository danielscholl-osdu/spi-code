// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http, {
  type ClientRequest,
  createServer,
  type IncomingHttpHeaders,
  type Server,
} from "node:http";
import https, { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CORE_LIB_REPO, TEMPLATE_REPO } from "../packages/core/src/config.js";
import type { ExecOptions, ExecOutput } from "../packages/core/src/exec/port.js";
import { type ExecLogEntry, ReplayExec } from "../packages/core/src/exec/recording.js";
import { BUDGET_KEY, Gh } from "../packages/core/src/forge.js";
import {
  callTargets,
  FENCE_MARK,
  fenceMessage,
  GITLAB_HOST,
  NOT_PUBLIC,
  PRIVATE,
  type Visibility,
} from "./audit-exec-log.js";
import {
  anonymousGroupRead,
  anonymousVisibility,
  type Checked,
  type CheckVisibility,
  fence,
  type Get,
  GITLAB_API,
  isolatedGet,
  MAX_RESPONSE,
  recordSweep,
} from "./record-sweep.js";

const NOW = new Date("2026-11-05T12:00:00Z");
const RECORDER = fileURLToPath(new URL("./record-sweep.ts", import.meta.url));
const BUN = spawnSync("bun", ["--version"], { stdio: "ignore" }).status === 0;
const execFileAsync = promisify(execFile);

/** A self-signed certificate for 127.0.0.1, good to 2126, and its key: the local HTTPS server's,
 * trusted by nothing but the tests that pass it as `ca`. */
const LOCAL_CERT = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBcDCCARWgAwIBAgIUVBnrG4ovRkzYQebvvqxYTcxZveEwCgYIKoZIzj0EAwIw",
  "FDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MTEwNjAxMDgwM1oYDzIxMjYxMDEz",
  "MDEwODAzWjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwWTATBgcqhkjOPQIBBggqhkjO",
  "PQMBBwNCAAQM5yWDz7+2y55ofjeJ2jh9QaOTjkVgKjig34avC2HIAVnmsJs2RpPh",
  "DrNFqZLT3HQLcfGu5dYEjcS1tYsOGE6go0MwQTAdBgNVHQ4EFgQUvRZepPKASyip",
  "oEwO9wV7COGbFjowDwYDVR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMAoG",
  "CCqGSM49BAMCA0kAMEYCIQDbdYSsofiClomqFMh4rnq8ORCsX0clWA93XHRrt3CR",
  "xwIhAP5CaDqN5ZxsZ6Mx6rlCV4QAqY6uJLYlVkfaTr7BmJN6",
  "-----END CERTIFICATE-----",
].join("\n");
const LOCAL_KEY = [
  "-----BEGIN PRIVATE KEY-----",
  "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgZdGrGtrptbhaUgoR",
  "3AwGJOnDdmYr2uB9MGDMj2/nVnahRANCAAQM5yWDz7+2y55ofjeJ2jh9QaOTjkVg",
  "Kjig34avC2HIAVnmsJs2RpPhDrNFqZLT3HQLcfGu5dYEjcS1tYsOGE6g",
  "-----END PRIVATE KEY-----",
].join("\n");
const outs: string[] = [];

afterEach(() => {
  for (const out of outs.splice(0)) rmSync(out, { recursive: true, force: true });
});

type Call = { cmd: string; args: string[]; streamed?: boolean };
type Answer = (call: Call) => ExecOutput | undefined;
/** A URL the group-read transport was given. */
type Sent = { url: URL };

/** Answers GraphQL with a known budget, so the paced release reads run, and refuses the rest. */
function fakeRunner(calls: Call[], answer?: Answer) {
  return async (cmd: string, args: string[], opts: ExecOptions): Promise<ExecOutput> => {
    const call = { cmd, args, streamed: opts.onOutput !== undefined };
    calls.push(call);
    const given = answer?.(call);
    if (given) return given;
    if (cmd === "gh" && args[0] === "api" && args[1] === "graphql") {
      const rate = { cost: 1, remaining: 4900, resetAt: "2026-11-05T13:00:00Z" };
      return { stdout: JSON.stringify({ data: { [BUDGET_KEY]: rate } }), stderr: "", exit: 0 };
    }
    return { stdout: "", stderr: "fake: not answered", exit: 1 };
  };
}

/** A transport that answers as the glab call for the same path would: its stdout as the body,
 * an empty list when nothing is given. */
function fakeGet(sent: Sent[], answer?: Answer): Get {
  return async (url) => {
    sent.push({ url });
    const path = url.href.slice(GITLAB_API.length);
    const given = answer?.({ cmd: "glab", args: ["api", "--hostname", GITLAB_HOST, path] });
    return given && given.exit !== 0
      ? { status: 404, type: "application/json", body: JSON.stringify({ message: given.stderr }) }
      : { status: 200, type: "application/json", body: given?.stdout ?? "[]" };
  };
}

/** The isolated transport, sent to a local server standing in for GitLab. */
const toLocal =
  (port: number): Get =>
  (url, signal) =>
    isolatedGet(new URL(url.href.replace(GITLAB_API, `http://127.0.0.1:${port}/api/v4/`)), signal);

async function listening<T extends { listen: (...args: never[]) => unknown }>(server: T) {
  await new Promise<void>((done) =>
    (server.listen as (port: number, host: string, done: () => void) => void)(0, "127.0.0.1", done),
  );
  return (server as unknown as { address: () => AddressInfo }).address().port;
}

const closing = (server: { close: (done: () => void) => unknown }) =>
  new Promise<void>((done) => server.close(() => done()));

/** Headers a credential could ride in. */
const CREDENTIAL_HEADERS = [
  "authorization",
  "proxy-authorization",
  "private-token",
  "job-token",
  "cookie",
];

function visibility(hidden: Partial<Record<Checked, string[]>> = {}): CheckVisibility {
  return async (forge, name) =>
    hidden[forge]?.some((h) => h.toLowerCase() === name.toLowerCase()) ? "private" : "public";
}

const isGroupRead = (call: Call) =>
  call.cmd === "glab" && call.args.some((arg) => arg.startsWith("groups/"));

/** A group issues page holding one issue of each project id given. */
const issuesOf = (...projects: number[]): ExecOutput => ({
  stdout: JSON.stringify(
    projects.map((id, i) => ({
      id: i + 1,
      iid: i + 1,
      project_id: id,
      confidential: false,
      references: { full: `osdu/platform/p${id}#${i + 1}` },
      description: `ISSUE-BODY-${id}`,
      milestone: null,
    })),
  ),
  stderr: "",
  exit: 0,
});

/** Everything that could name or carry a GitLab credential, set for the recording. */
const SIGNED_IN: Record<string, string> = {
  GITLAB_TOKEN: "glpat-recording-account",
  GLAB_TOKEN: "glpat-glab-account",
  GITLAB_ACCESS_TOKEN: "glpat-access-account",
  OAUTH_TOKEN: "oauth-recording-account",
  CI_JOB_TOKEN: "job-token-recording",
  GLAB_ENABLE_CI_AUTOLOGIN: "true",
  GLAB_CONFIG_DIR: "/Users/someone/.config/glab-cli",
  GITLAB_HOST: "gitlab.example",
  GIT_DIR: "/Users/someone/work/.git",
  GIT_CONFIG_GLOBAL: "/Users/someone/.gitconfig",
};

async function attempt(check: CheckVisibility, answer?: Answer, get?: Get) {
  const out = mkdtempSync(join(tmpdir(), "spi-code-record-test-"));
  outs.push(out);
  const calls: Call[] = [];
  const sent: Sent[] = [];
  const run = recordSweep({
    out,
    runner: fakeRunner(calls, answer),
    get: get ?? fakeGet(sent, answer),
    check,
    now: NOW,
    secrets: {},
    bun: "test",
  });
  return { run, out, calls, sent };
}

async function record(check: CheckVisibility, answer?: Answer, get?: Get) {
  const { run, out, calls, sent } = await attempt(check, answer, get);
  const result = await run;
  const log = readFileSync(join(out, "exec.jsonl"), "utf8");
  const entries = log
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ExecLogEntry);
  return { ...result, out, calls, sent, log, entries };
}

/** Answers `gh api user`, which a sweep asks only while a fork has a template pull request open. */
const openTemplatePull =
  (profile: string, title = "sync"): Answer =>
  ({ args }) => {
    if (args.join(" ") === "api user") return { stdout: profile, stderr: "", exit: 0 };
    const query = args.at(-1) ?? "";
    const alias = /\br_(?:template|fork0)\b/.exec(query)?.[0];
    if (!alias) return undefined;
    const [, owner, name] = new RegExp(`${alias}: repository\\(owner: "(.+?)", name: "(.+?)"`).exec(
      query,
    ) as RegExpExecArray;
    const repo = {
      nameWithOwner: `${owner}/${name}`,
      defaultBranchRef: { target: { oid: "a".repeat(40), committedDate: NOW.toISOString() } },
      pullRequests: {
        nodes: [
          {
            number: 1,
            title,
            headRefName: "template-sync/a",
            commits: { nodes: [{ commit: {} }] },
          },
        ],
      },
    };
    const rate = { cost: 1, remaining: 4900, resetAt: "2026-11-05T13:00:00Z" };
    const data = { [alias]: repo, [BUDGET_KEY]: rate };
    return { stdout: JSON.stringify({ data }), stderr: "", exit: 0 };
  };

const naming = (calls: Call[], name: string) =>
  calls.filter((c) => [c.cmd, ...c.args].join(" ").toLowerCase().includes(name.toLowerCase()));

describe("recordSweep", () => {
  it("leaves a core library that is not public out of every call, and reads it when public", async () => {
    const hidden = await record(visibility({ github: [CORE_LIB_REPO] }));
    expect(hidden.ctx.fleet.coreLib).toBeNull();
    expect(hidden.meta.coreLib).toBeNull();
    expect(hidden.meta.excluded[CORE_LIB_REPO]).toBe("private");
    expect(naming(hidden.calls, CORE_LIB_REPO)).toEqual([]);
    expect(naming(hidden.entries, CORE_LIB_REPO)).toEqual([]);
    expect(hidden.meta.fenced).toEqual({});
    // The release reads ran: the template's releases were asked for.
    expect(naming(hidden.calls, `repos/${TEMPLATE_REPO}/releases`)).not.toEqual([]);

    const open = await record(visibility());
    expect(open.meta.coreLib).toBe(CORE_LIB_REPO);
    expect(open.meta.excluded[CORE_LIB_REPO]).toBeUndefined();
    expect(naming(open.calls, `repos/${CORE_LIB_REPO}/releases`)).toHaveLength(1);
    expect(naming(open.entries, CORE_LIB_REPO).length).toBeGreaterThan(0);
  });

  // gh joins repeated headers with ", " and can color their names (pkg/cmd/api/api.go v2.108.0).
  const HEADERS = [
    'Set-Cookie: lang="planted"; Path=/, _sid=planted; HttpOnly',
    "\u001b[1;34mSet-Cookie\u001b[m: _sid=planted; secure",
    "X-Not-Thought-Of: planted",
    "X-Oauth-Scopes-Not: planted",
    " folded=planted",
    " \t",
    "X-After-A-Blank-Fold: planted",
  ];
  const SCOPES = "X-Oauth-Scopes: repo, workflow";
  const COLORED = "\u001b[1;34mX-Oauth-Scopes\u001b[m: repo, workflow";
  const block = (eol: string, ...lines: string[]) => `${lines.join(eol)}${eol}${eol}`;
  const refused = (status: number) => `gh: Refused (HTTP ${status})\n`;
  const OUTAGE = {
    state: "unchecked",
    reason: "gh sign-in could not be checked: github.com answered HTTP 502.",
  };
  const accepted = { state: "accepted", scopes: ["repo", "workflow"] };
  it.each([
    ["LF", "\n", "200 OK", SCOPES, "", accepted],
    ["CRLF", "\r\n", "200 OK", SCOPES, "", accepted],
    ["colored names", "\r\n", "200 OK", COLORED, "", { state: "accepted" }],
    ["a 401", "\r\n", "401 Unauthorized", SCOPES, refused(401), { state: "signed-out" }],
    ["a 502", "\r\n", "502 Bad Gateway", SCOPES, refused(502), OUTAGE],
    ["no whole header block", "", "200 OK", SCOPES, "", { state: "accepted" }],
  ])(
    "holds only the status and scopes of gh's sign-in answer, and no header of glab's: %s",
    async (_case, eol, status, scopes, stderr, judged) => {
      const line = `HTTP/2.0 ${status}`;
      const { entries, log } = await record(visibility(), ({ args }) =>
        args[0] === "api" && args[1] === "user"
          ? {
              stdout: args.includes("--include")
                ? block(eol, line, ...HEADERS, scopes, ...HEADERS)
                : "",
              stderr,
              exit: stderr ? 1 : 0,
            }
          : undefined,
      );
      const asked = (cmd: string) =>
        entries.filter((e) => e.cmd === cmd && e.args.includes("--silent")).map((e) => e.stdout);
      expect(asked("glab")).toEqual([""]);
      expect(asked("gh")).toEqual([eol && block(eol, line, scopes)]);
      expect(log).not.toMatch(/planted|cookie/i);

      const signin = entries.filter(
        ({ cmd, args }) => cmd === "gh" && (args[1] === "status" || args.includes("--include")),
      );
      const replay = new ReplayExec(signin.map((entry) => JSON.stringify(entry)).join("\n"));
      expect(await new Gh(replay).signin()).toEqual(judged);
    },
  );

  it("holds only the status and scopes of every header block gh printed, and every body", async () => {
    const page = (status: string, body: string) =>
      `${block("\r\n", `HTTP/2.0 ${status}`, ...HEADERS, SCOPES, ...HEADERS)}${body}`;
    const kept = (status: string, body: string) =>
      `${block("\r\n", `HTTP/2.0 ${status}`, SCOPES)}${body}`;
    // The second page's status line follows the first page's body with no line end between them.
    const bodies = ['{"note":"HTTP/1.1 200 OK","login":"a"}', '{\n  "login": "b"\n}\n'] as const;
    const cut = block("\r\n", "HTTP/2.0 502 Bad Gateway", ...HEADERS).trimEnd();
    const { entries, log } = await record(visibility(), ({ args }) =>
      args.includes("--include")
        ? {
            stdout: page("200 OK", bodies[0]) + page("304 Not Modified", bodies[1]) + cut,
            stderr: "",
            exit: 0,
          }
        : undefined,
    );
    expect(entries.filter(({ args }) => args.includes("--include")).map((e) => e.stdout)).toEqual([
      `${kept("200 OK", bodies[0])}${kept("304 Not Modified", bodies[1])}HTTP/2.0 502 Bad Gateway\r\n`,
    ]);
    expect(log).not.toMatch(/planted|cookie/i);
  });

  it.each([
    [
      "a profile",
      JSON.stringify({ login: "octo", email: "planted", plan: "planted" }),
      '{"login":"octo"}',
    ],
    ["an answer cut short", '{"login":"octo","plan":"planted', ""],
  ])("holds only the login of the operator's own profile: %s", async (_case, stdout, kept) => {
    const { entries, log } = await record(visibility(), openTemplatePull(stdout));
    expect(
      entries.filter(({ args }) => args.join(" ") === "api user").map((e) => e.stdout),
    ).toEqual([kept]);
    expect(log).not.toContain("planted");
  });

  it("gives core and the log the same cleaned answer, and says the recording is private", async () => {
    const quoted = '"jane doe"@example.com';
    const secrets = `jane@example.com glpat-${"p".repeat(20)}`;
    const jwt = `eyJ${"a".repeat(10)}.eyJ${"b".repeat(10)}.${"c".repeat(10)}`;
    const open = openTemplatePull('{"login":"octo"}', `sync ${secrets} ${jwt}`);
    const { calls, facts, entries, log, meta, out } = await record(visibility(), (call) => {
      const { cmd, args } = call;
      if (cmd === "glab" && args.includes("--silent"))
        return { stdout: "", stderr: `glab: ${secrets} (HTTP 500)\n`, exit: 1 };
      if (args.some((arg) => arg.includes("/actions/workflows/")))
        throw new Error(`gh broke: ${secrets}`);
      if (cmd === "gh" && args.some((arg) => arg.startsWith("repos/")))
        return { stdout: "", stderr: `gh: ${secrets} (HTTP 500)\n`, exit: 1 };
      if (cmd === "glab")
        return {
          stdout: JSON.stringify([{ commit: { author: { email: quoted } } }]),
          stderr: "",
          exit: null,
          error: `glab stopped: ${secrets}`,
        };
      return open(call);
    });
    expect(calls.filter(({ streamed }) => streamed)).toEqual([]);
    const held = JSON.stringify(facts);
    expect(held).toContain("sync <email> <redacted> <jwt>");
    expect(held).toMatch(/gh: <email> <redacted> \(HTTP 500\)/);
    expect(held).toMatch(/glab stopped: <email> <redacted>/);
    expect(facts.runs.error).toContain("gh broke: <email> <redacted>");
    expect(entries.filter(({ error }) => error === "gh broke: <email> <redacted>")).not.toEqual([]);
    for (const text of [held, log]) expect(text).not.toMatch(/jane|glpat-|eyJ/);
    expect(readFileSync(join(out, "core-facts.json"), "utf8")).not.toMatch(/jane|glpat-|eyJ/);
    expect(entries.some(({ stdout }) => stdout.includes('"email":"<email>"'))).toBe(true);
    expect(meta.emailsScrubbed).toBe(
      entries.filter((e) => /<email>/.test(JSON.stringify(e))).length,
    );
    expect(meta.jwtsScrubbed).toBe(entries.filter((e) => /<jwt>/.test(JSON.stringify(e))).length);
    expect(JSON.parse(readFileSync(join(out, "meta.json"), "utf8")).notice).toBe(PRIVATE);
  });

  it("fences a GitLab project that is not public and records the refusal", async () => {
    const open = await record(visibility({ github: [CORE_LIB_REPO] }));
    const project = open.calls
      .map((c) => callTargets(c.cmd, c.args))
      .flatMap((targets) => (targets ? [...targets.gitlab] : []))[0];
    expect(project).toBeDefined();

    const shut = await record(visibility({ github: [CORE_LIB_REPO], gitlab: [project as string] }));
    expect(shut.meta.fenced[project as string]).toBeGreaterThan(0);
    expect(naming(shut.calls, project as string)).toEqual([]);
    const refused = shut.entries.filter(({ stderr }) => stderr.startsWith(FENCE_MARK));
    expect(refused.length).toBe(shut.meta.fenced[project as string]);
  });

  // An Authorization header broken onto the next line once lost the escape's backslash to the
  // redaction, leaving `\\<redacted>`; the recorder repaired it. Core's redaction now keeps it.
  it("keeps a redacted Authorization line inside JSON valid without repair", async () => {
    const release = {
      tag: "v1",
      at: "2026-01-01T00:00:00Z",
      body: "curl -H Authorization:\nopaque-credential\nnext",
    };
    const { entries } = await record(visibility({ github: [CORE_LIB_REPO] }), (call) =>
      call.args.includes(`repos/${TEMPLATE_REPO}/releases?per_page=100`)
        ? { stdout: `${JSON.stringify(release)}\n`, stderr: "", exit: 0 }
        : undefined,
    );
    const entry = entries.find((e) =>
      e.args.includes(`repos/${TEMPLATE_REPO}/releases?per_page=100`),
    );
    expect(entry?.stdout).not.toContain("opaque-credential");
    expect(JSON.parse(entry?.stdout ?? "")).toEqual({
      ...release,
      body: "curl -H Authorization:\n<redacted>\nnext",
    });
  });
});

/** A server that sends a 200 with the head given and part of its body, then drops the
 * connection. */
async function cutting(headers: Record<string, string>, part: string) {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json", ...headers });
    response.write(part);
    setTimeout(() => response.socket?.destroy(), 20);
  });
  return { server, port: await listening(server) };
}

describe("group-scoped reads", () => {
  // A public group does not make its projects public: a signed-in group read can return issues
  // of private projects the account sees, and of confidential issues in public ones.
  it("never run glab: they are answered by an anonymous GET to GitLab's API", async () => {
    const { calls, sent, entries } = await record(
      visibility({ github: [CORE_LIB_REPO] }),
      (call) => (isGroupRead(call) ? issuesOf(42) : undefined),
    );
    expect(calls.filter(isGroupRead)).toEqual([]);
    expect(sent.length).toBeGreaterThan(0);
    const reads = entries.filter(isGroupRead);
    expect(reads.length).toBe(sent.length);
    for (const [i, { url }] of sent.entries()) {
      expect(url.href.startsWith(`${GITLAB_API}groups/`)).toBe(true);
      // Recorded as the glab call core makes, so replay finds it.
      expect(reads[i]).toMatchObject({
        cmd: "glab",
        args: ["api", "--hostname", GITLAB_HOST, url.href.slice(GITLAB_API.length)],
        stdout: issuesOf(42).stdout,
        exit: 0,
      });
    }
  });

  describe("with every GitLab credential and git discovery variable set", () => {
    beforeEach(() => {
      for (const [name, value] of Object.entries(SIGNED_IN)) vi.stubEnv(name, value);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    // The isolated transport, sent to a local server standing in for GitLab: what goes on the
    // wire, with an authenticated proxy in every proxy variable, in either case.
    it("sends no credential header or cookie, and goes direct past any proxy", async () => {
      let proxied = 0;
      const proxy = createTcpServer((socket) => {
        proxied++;
        socket.destroy();
      });
      const proxyPort = await listening(proxy);
      const via = `http://proxy-user:proxy-pass@127.0.0.1:${proxyPort}`;
      for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"]) {
        vi.stubEnv(name, via);
        vi.stubEnv(name.toLowerCase(), via);
      }
      vi.stubEnv("NO_PROXY", "");
      vi.stubEnv("no_proxy", "");
      vi.stubEnv("NODE_USE_ENV_PROXY", "1");
      const seen: IncomingHttpHeaders[] = [];
      const server = createServer((request, response) => {
        seen.push(request.headers);
        response.setHeader("content-type", "application/json");
        response.end(issuesOf(42).stdout);
      });
      const port = await listening(server);
      try {
        const { calls, log, entries } = await record(
          visibility({ github: [CORE_LIB_REPO] }),
          undefined,
          toLocal(port),
        );
        expect(calls.filter(isGroupRead)).toEqual([]);
        expect(proxied).toBe(0);
        expect(seen.length).toBe(entries.filter(isGroupRead).length);
        expect(seen.length).toBeGreaterThan(0);
        for (const headers of seen) {
          expect(Object.keys(headers).sort()).toEqual([
            "accept",
            "connection",
            "host",
            "user-agent",
          ]);
          expect(headers.host).toBe(`127.0.0.1:${port}`);
          expect(JSON.stringify(headers)).not.toMatch(
            /glpat|oauth-recording|job-token-recording|proxy-pass/,
          );
        }
        for (const [name, value] of Object.entries(SIGNED_IN))
          if (name.includes("TOKEN")) expect(log).not.toContain(value);
        expect(log).not.toContain("proxy-pass");
        for (const read of entries.filter(isGroupRead))
          expect(JSON.stringify(read)).not.toMatch(/authorization|private-token|token|cookie/i);
      } finally {
        await closing(server);
        await closing(proxy);
      }
    });
  });

  // Node's fetch goes through undici's global dispatcher, which anything loaded in the process
  // can replace; the isolated transport never touches it.
  it("sends no header a global fetch dispatcher adds", async () => {
    const undiciMajor = Number(process.versions.undici?.split(".")[0]);
    const key = Symbol.for(`undici.globalDispatcher.${undiciMajor >= 8 ? 2 : 1}`);
    const slot = globalThis as unknown as Record<symbol, unknown>;
    const seen: IncomingHttpHeaders[] = [];
    const server = createServer((request, response) => {
      seen.push(request.headers);
      response.setHeader("content-type", "application/json");
      response.end(issuesOf(42).stdout);
    });
    const port = await listening(server);
    await (await fetch(`http://127.0.0.1:${port}/warm`)).text();
    const original = slot[key] as { dispatch: (opts: unknown, handler: unknown) => boolean };
    expect(original).toBeDefined();
    const injecting = Object.create(original) as typeof original;
    injecting.dispatch = (opts, handler) => {
      const { headers } = opts as { headers?: unknown };
      const added = Array.isArray(headers)
        ? [...headers, "authorization", "Bearer injected-dispatcher"]
        : { ...(headers as object), authorization: "Bearer injected-dispatcher" };
      return original.dispatch({ ...(opts as object), headers: added }, handler);
    };
    slot[key] = injecting;
    try {
      seen.length = 0;
      await (await fetch(`http://127.0.0.1:${port}/sanity`)).text();
      // The dispatcher does inject into a global fetch.
      expect(seen[0]?.authorization).toBe("Bearer injected-dispatcher");
      seen.length = 0;
      const { entries } = await record(
        visibility({ github: [CORE_LIB_REPO] }),
        undefined,
        toLocal(port),
      );
      expect(seen.length).toBe(entries.filter(isGroupRead).length);
      expect(seen.length).toBeGreaterThan(0);
      for (const headers of seen)
        for (const name of CREDENTIAL_HEADERS) expect(headers[name]).toBeUndefined();
    } finally {
      slot[key] = original;
      await closing(server);
    }
  });

  // Node's request() falls back to http.globalAgent and https.globalAgent, which anything loaded
  // in the process can replace or patch; the isolated transport brings its own.
  describe.each([
    ["http", http, (port: number) => toLocal(port)],
    [
      "https",
      https,
      (port: number): Get =>
        (url, signal) =>
          isolatedGet(
            new URL(url.href.replace(GITLAB_API, `https://127.0.0.1:${port}/api/v4/`)),
            signal,
            { ca: LOCAL_CERT },
          ),
    ],
  ] as const)("over %s, with a contaminated global agent", (scheme, module, get) => {
    const holder = module as unknown as { globalAgent: http.Agent };
    let original: http.Agent;
    let server: Server;
    let port: number;
    const seen: IncomingHttpHeaders[] = [];

    beforeEach(async () => {
      seen.length = 0;
      const handler = (request: http.IncomingMessage, response: http.ServerResponse) => {
        seen.push(request.headers);
        response.setHeader("content-type", "application/json");
        response.end(issuesOf(42).stdout);
      };
      server =
        scheme === "https"
          ? createHttpsServer({ cert: LOCAL_CERT, key: LOCAL_KEY }, handler)
          : createServer(handler);
      port = await listening(server);
      // A keep-alive agent that adds a credential and a cookie to every request it carries.
      const agent =
        scheme === "https"
          ? new https.Agent({ keepAlive: true })
          : new http.Agent({ keepAlive: true });
      const inner = agent as unknown as {
        addRequest: (request: ClientRequest, options: object) => void;
      };
      const add = inner.addRequest.bind(agent);
      inner.addRequest = (request, options) => {
        request.setHeader("authorization", "Bearer glpat-global-agent");
        request.setHeader("cookie", "_gitlab_session=global-agent");
        add(request, options);
      };
      original = holder.globalAgent;
      holder.globalAgent = agent;
    });
    afterEach(async () => {
      const agent = holder.globalAgent;
      holder.globalAgent = original;
      agent.destroy();
      server.closeAllConnections();
      await closing(server);
    });

    it("injects into a request that takes the global agent", async () => {
      await new Promise<void>((done, fail) => {
        const request = module.request(
          `${scheme}://127.0.0.1:${port}/sanity`,
          { ca: LOCAL_CERT },
          (response) => response.resume().on("end", done),
        );
        request.on("error", fail).end();
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        authorization: "Bearer glpat-global-agent",
        cookie: "_gitlab_session=global-agent",
        connection: "keep-alive",
      });
    });

    it("sends no credential and keeps no connection alive", async () => {
      const { entries } = await record(
        visibility({ github: [CORE_LIB_REPO] }),
        undefined,
        get(port),
      );
      const reads = entries.filter(isGroupRead);
      expect(reads.length).toBeGreaterThan(0);
      for (const read of reads)
        expect(read).toMatchObject({ stdout: issuesOf(42).stdout, exit: 0 });
      expect(seen).toHaveLength(reads.length);
      for (const headers of seen) {
        for (const name of CREDENTIAL_HEADERS) expect(headers[name]).toBeUndefined();
        expect(headers.connection).toBe("close");
        expect(JSON.stringify(headers)).not.toMatch(/glpat|gitlab_session/);
      }
    });
  });

  it("read a whole body, chunked, and follow no redirect", async () => {
    const server = createServer((request, response) => {
      if (request.url?.includes("moved")) {
        response.writeHead(302, { location: "https://elsewhere.example/" });
        response.end("moved");
        return;
      }
      response.setHeader("content-type", "application/json");
      response.write('[{"id":');
      response.end("1}]");
    });
    const port = await listening(server);
    try {
      const get = toLocal(port);
      expect(await anonymousGroupRead(get, "groups/x/issues", {})).toEqual({
        stdout: '[{"id":1}]',
        stderr: "",
        exit: 0,
      });
      expect(await anonymousGroupRead(get, "groups/moved/issues", {})).toEqual({
        stdout: "",
        stderr: "glab: HTTP 302\n",
        exit: 1,
      });
    } finally {
      await closing(server);
    }
  });

  describe("Node's response handling", () => {
    it.each([
      ["a body shorter than its Content-Length", { "content-length": "10" }],
      ["a chunked body without its last chunk", {}],
    ])("fail a read on %s, the connection closed early", async (_, headers) => {
      const { server, port } = await cutting(headers, '[{"id":');
      try {
        expect(await anonymousGroupRead(toLocal(port), "groups/x/issues", {})).toMatchObject({
          stdout: "",
          exit: 1,
        });
      } finally {
        await closing(server);
      }
    });

    it.each([
      ["no head", (_response: http.ServerResponse) => {}],
      [
        "a head and part of a body",
        (response: http.ServerResponse) => {
          response.writeHead(200, { "content-type": "application/json", "content-length": "10" });
          response.write('[{"id":');
        },
      ],
    ])("time out a read that stalls after %s, at its deadline", async (_, stall) => {
      const server = createServer((_request, response) => stall(response));
      const port = await listening(server);
      try {
        const started = Date.now();
        const read = await anonymousGroupRead(toLocal(port), "groups/x/issues", {
          timeoutMs: 100,
        });
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(read).toEqual({
          stdout: "",
          stderr: "",
          exit: null,
          error: "Command timed out after 100ms.",
        });
      } finally {
        server.closeAllConnections();
        await closing(server);
      }
    });

    it("read a body of exactly 64 MiB and fail one a byte longer", async () => {
      expect(MAX_RESPONSE).toBe(64 * 1024 * 1024);
      const server = createServer((request, response) => {
        const size = MAX_RESPONSE + (request.url?.endsWith("over") ? 1 : 0);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(Buffer.alloc(size, 0x20));
      });
      const port = await listening(server);
      try {
        const at = await isolatedGet(
          new URL(`http://127.0.0.1:${port}/at`),
          AbortSignal.timeout(30_000),
        );
        expect(at.status).toBe(200);
        expect(at.body.length).toBe(MAX_RESPONSE);
        const over = await isolatedGet(
          new URL(`http://127.0.0.1:${port}/over`),
          AbortSignal.timeout(30_000),
        ).then(
          ({ body }) => `read ${body.length} bytes`,
          (error: Error) => error.message,
        );
        expect(over).toBe("response too large");
      } finally {
        server.closeAllConnections();
        await closing(server);
      }
    });

    it("fail a read on a status that is not 2xx, without its body", async () => {
      const server = createServer((_request, response) => {
        response.writeHead(500, { "content-type": "text/plain" });
        response.end("ISSUE-BODY in an error page");
      });
      const port = await listening(server);
      try {
        expect(await anonymousGroupRead(toLocal(port), "groups/x/issues", {})).toEqual({
          stdout: "",
          stderr: "glab: HTTP 500\n",
          exit: 1,
        });
      } finally {
        await closing(server);
      }
    });

    it("never records a cut-short body as a successful read", async () => {
      const { server, port } = await cutting({ "content-length": "10" }, "[]");
      try {
        const { entries } = await record(
          visibility({ github: [CORE_LIB_REPO] }),
          undefined,
          toLocal(port),
        );
        const reads = entries.filter(isGroupRead);
        expect(reads.length).toBeGreaterThan(0);
        for (const read of reads) expect(read).toMatchObject({ stdout: "", exit: 1 });
      } finally {
        await closing(server);
      }
    });
  });

  it.skipIf(!BUN)("go direct under Bun once the recorder blanks every proxy variable", async () => {
    let proxied = 0;
    const proxy = createTcpServer((socket) => {
      proxied++;
      socket.destroy();
    });
    const proxyPort = await listening(proxy);
    const seen: IncomingHttpHeaders[] = [];
    const server = createServer((request, response) => {
      seen.push(request.headers);
      response.setHeader("content-type", "application/json");
      response.end("[]");
    });
    const port = await listening(server);
    const dir = mkdtempSync(join(tmpdir(), "spi-code-record-bun-"));
    outs.push(dir);
    const script = join(dir, "get.ts");
    const proxyNames = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"].flatMap((name) => [
      name,
      name.toLowerCase(),
    ]);
    writeFileSync(
      script,
      [
        `import { isolatedGet, isolateFromProxies } from ${JSON.stringify(RECORDER)};`,
        "const [mode, target, transport] = process.argv.slice(2);",
        'if (mode === "isolate") isolateFromProxies();',
        "const url = new URL(target);",
        "const signal = AbortSignal.timeout(10_000);",
        'const answer = transport === "fetch"',
        "  ? await fetch(url, { signal }).then(async (response) => ({",
        "      status: response.status,",
        '      type: response.headers.get("content-type"),',
        "      body: await response.text(),",
        '    })).catch(() => "rejected")',
        "  : await isolatedGet(url, signal).catch(String);",
        `const proxyEnv = Object.fromEntries(${JSON.stringify([
          ...proxyNames,
          "NO_PROXY",
          "no_proxy",
        ])}.map((name) => [name, process.env[name]]));`,
        "console.log(JSON.stringify({ version: Bun.version, answer, proxyEnv }));",
      ].join("\n"),
    );
    const via = `http://proxy-user:proxy-pass@127.0.0.1:${proxyPort}`;
    const proxyEnv = Object.fromEntries(proxyNames.map((name) => [name, via]));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...SIGNED_IN,
      ...proxyEnv,
      NO_PROXY: "",
      no_proxy: "",
    };
    const issues = `http://127.0.0.1:${port}/api/v4/groups/x/issues`;
    const run = async (mode: "plain" | "isolate", url = issues, transport = "node:http") =>
      JSON.parse(
        (await execFileAsync("bun", [script, mode, url, transport], { env, cwd: dir })).stdout,
      ) as {
        version: string;
        answer: Awaited<ReturnType<Get>> | string;
        proxyEnv: Record<string, string>;
      };
    const viaProxy = { reachedProxy: true, originRequests: 0, answer: "rejected" };
    const direct = {
      reachedProxy: false,
      originRequests: 1,
      answer: { status: 200, type: "application/json", body: "[]" },
    };
    try {
      const plainFetch = await run("plain", issues, "fetch");
      expect(
        { reachedProxy: proxied > 0, originRequests: seen.length, answer: plainFetch.answer },
        `Bun ${plainFetch.version}: unisolated fetch routing`,
      ).toEqual(viaProxy);
      expect(
        plainFetch.proxyEnv,
        `Bun ${plainFetch.version}: unisolated proxy environment`,
      ).toEqual({ ...proxyEnv, NO_PROXY: "", no_proxy: "" });
      seen.length = 0;
      proxied = 0;

      const isolatedFetch = await run("isolate", issues, "fetch");
      expect(
        { reachedProxy: proxied > 0, originRequests: seen.length, answer: isolatedFetch.answer },
        `Bun ${isolatedFetch.version}: isolated fetch routing`,
      ).toEqual(direct);
      expect(
        isolatedFetch.proxyEnv,
        `Bun ${isolatedFetch.version}: isolated proxy environment`,
      ).toEqual({
        ...Object.fromEntries(proxyNames.map((name) => [name, ""])),
        NO_PROXY: "*",
        no_proxy: "*",
      });
      seen.length = 0;
      proxied = 0;

      const { version, answer } = await run("plain");
      const control = {
        reachedProxy: proxied > 0,
        originRequests: seen.length,
        answer: typeof answer === "string" && answer.startsWith("Error: ") ? "rejected" : answer,
      };
      let expected = [viaProxy, direct];
      if (version === "1.3.13") expected = [viaProxy];
      if (version === "1.4.5") expected = [direct];
      expect(expected, `Bun ${version}: unisolated node:http request`).toContainEqual(control);
      seen.length = 0;
      proxied = 0;
      expect((await run("isolate")).answer).toEqual({
        status: 200,
        type: "application/json",
        body: "[]",
      });
      expect(proxied).toBe(0);
      expect(seen).toHaveLength(1);
      for (const name of CREDENTIAL_HEADERS) expect(seen[0]?.[name]).toBeUndefined();
      // Bun sends no Connection header on a connection it will not reuse.
      expect(seen[0]?.connection ?? "close").toBe("close");
      expect(JSON.stringify(seen)).not.toMatch(/glpat|oauth-recording|job-token|proxy-pass/);
      // Bun's node:http fails a body cut short too.
      const cut = await cutting({ "content-length": "10" }, "[]");
      try {
        const url = `http://127.0.0.1:${cut.port}/api/v4/groups/x/issues`;
        expect((await run("isolate", url)).answer).toBe("Error: response cut short");
      } finally {
        await closing(cut.server);
      }
    } finally {
      await closing(server);
      await closing(proxy);
    }
  });

  it("refuse a URL that carries credentials", async () => {
    await expect(
      isolatedGet(new URL("http://user:pass@127.0.0.1:9/"), new AbortController().signal),
    ).rejects.toThrow(/credentials/);
  });

  it("record glab's failure for a failed response, without its body", async () => {
    const answer =
      (status: number, body: string, type = "application/json"): Get =>
      async () => ({ status, type, body });
    expect(
      await anonymousGroupRead(
        answer(404, '{"message":"404 Group Not Found"}'),
        "groups/x/issues",
        {},
      ),
    ).toEqual({ stdout: "", stderr: "glab: 404 Group Not Found (HTTP 404)\n", exit: 1 });
    expect(
      await anonymousGroupRead(answer(502, "<html>bad</html>", "text/html"), "groups/x/issues", {}),
    ).toEqual({
      stdout: "",
      stderr: "glab: HTTP 502\n",
      exit: 1,
    });
    const refused = async () => {
      throw new Error("fetch failed");
    };
    expect(await anonymousGroupRead(refused, "groups/x/issues", {})).toEqual({
      stdout: "",
      stderr: "glab: fetch failed\n",
      exit: 1,
    });
    // Only group reads, and only on GitLab's API.
    let asked = 0;
    const counted: Get = async () => {
      asked++;
      return { status: 200, type: "application/json", body: "[]" };
    };
    for (const path of [
      "projects/1/issues",
      "groups/../projects/1",
      "//evil.example/groups/x",
      `//user:pass@${GITLAB_HOST}/api/v4/groups/x/issues`,
    ])
      expect(await anonymousGroupRead(counted, path, {})).toMatchObject({ exit: 1 });
    expect(asked).toBe(0);
  });

  it("aborts the recording before writing anything when an item's project is not public", async () => {
    const { run, out } = await attempt(
      visibility({ github: [CORE_LIB_REPO], gitlabProjectIds: ["7777"] }),
      (call) => (isGroupRead(call) ? issuesOf(42, 7777) : undefined),
    );
    const failure = await run.then(
      () => undefined,
      (error: unknown) => String(error),
    );
    expect(failure).toMatch(/GitLab project 7777 .*not public/);
    expect(failure).not.toMatch(/ISSUE-BODY|p7777|osdu\/platform/);
    expect(readdirSync(out)).toEqual([]);
  });

  it("aborts before writing anything on a confidential issue, even of a public project", async () => {
    const { run, out } = await attempt(visibility({ github: [CORE_LIB_REPO] }), (call) =>
      isGroupRead(call)
        ? {
            stdout: JSON.stringify([
              { id: 1, iid: 3, project_id: 42, confidential: false, description: "fine" },
              { id: 2, iid: 7, project_id: 42, confidential: true, description: "SECRET-BODY" },
            ]),
            stderr: "",
            exit: 0,
          }
        : undefined,
    );
    const failure = await run.then(
      () => undefined,
      (error: unknown) => String(error),
    );
    expect(failure).toMatch(/GitLab project 42 issue 7 .*confidential/);
    expect(failure).not.toMatch(/SECRET-BODY/);
    expect(readdirSync(out)).toEqual([]);
  });

  it("aborts before writing anything on an issue that does not declare itself non-confidential", async () => {
    for (const declared of [{}, { confidential: null }, { confidential: "false" }]) {
      const { run, out } = await attempt(visibility({ github: [CORE_LIB_REPO] }), (call) =>
        isGroupRead(call)
          ? {
              stdout: JSON.stringify([
                { id: 2, iid: 7, project_id: 42, description: "UNDECLARED-BODY", ...declared },
              ]),
              stderr: "",
              exit: 0,
            }
          : undefined,
      );
      const failure = await run.then(
        () => undefined,
        (error: unknown) => String(error),
      );
      expect(failure).toMatch(/GitLab project 42 issue 7 .*confidentiality not declared/);
      expect(failure).not.toMatch(/UNDECLARED-BODY/);
      expect(readdirSync(out)).toEqual([]);
    }
  });

  it("count a project public only when its issues are open to everyone", () => {
    const project = (issues?: string) => ({
      visibility: "public",
      ...(issues ? { issues_access_level: issues } : {}),
    });
    expect(anonymousVisibility(project("enabled"), { issues: true })).toBe("public");
    // Members-only issues of a public project are private content.
    expect(anonymousVisibility(project("private"), { issues: true })).toBe("private");
    expect(anonymousVisibility(project("disabled"), { issues: true })).toBe("unknown");
    expect(anonymousVisibility(project(), { issues: true })).toBe("unknown");
    expect(anonymousVisibility({ visibility: "internal" }, { issues: true })).toBe("unknown");
    expect(anonymousVisibility(project())).toBe("public");
  });

  it("aborts when a group read returns an item without a project", async () => {
    const { run, out } = await attempt(visibility({ github: [CORE_LIB_REPO] }), (call) =>
      isGroupRead(call) ? { stdout: '[{"id":1}]', stderr: "", exit: 0 } : undefined,
    );
    await expect(run).rejects.toThrow(/group read/);
    expect(readdirSync(out)).toEqual([]);
  });
});

describe("fence", () => {
  const ok: ExecOutput = { stdout: "{}", stderr: "", exit: 0 };

  it("refuses a name not verified public, checked when first named, without running it", async () => {
    const ran: Call[] = [];
    const checked: string[] = [];
    const refused: Record<string, number> = {};
    const check: CheckVisibility = async (forge, name) => {
      checked.push(`${forge}:${name}`);
      const shut: Record<string, Visibility> = {
        "github:acme/secret": "private",
        "gitlab:group/hidden": "internal",
      };
      return shut[`${forge}:${name}`] ?? "public";
    };
    const run = fence(
      async (cmd, args) => {
        ran.push({ cmd, args });
        return ok;
      },
      check,
      refused,
    );
    const head = (repo: string) => [
      "api",
      `repos/${repo}/commits/fork_integration`,
      "--jq",
      "{sha: .sha, at: .commit.committer.date}",
    ];
    const github = await run("gh", head("acme/secret"), {});
    expect(github.exit).toBe(1);
    expect(github.stderr).toBe(fenceMessage("acme/secret", NOT_PUBLIC));
    const gitlab = await run(
      "glab",
      [
        "api",
        "--hostname",
        "community.opengroup.org",
        "projects/group%2Fhidden/repository/branches/master",
      ],
      {},
    );
    expect(gitlab.exit).toBe(1);
    expect(refused).toEqual({ "acme/secret": 1, "group/hidden": 1 });
    expect(checked).toEqual(["github:acme/secret", "gitlab:group/hidden"]);
    expect(ran).toEqual([]);

    expect(await run("gh", head("acme/open"), {})).toEqual(ok);
    expect(ran).toHaveLength(1);
    expect(await run("gh", ["api", "graphql", "-f", "query=x"], { stdin: "y" })).toMatchObject({
      exit: 1,
    });
    expect(ran).toHaveLength(1);
  });
});
