// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

/** Record one live sweep of the public Azure fleet:
 *   pnpm build && bun scripts/record-sweep.ts [--out <directory>]
 * The core Sweeper runs over HostExec with RecordingExec, a fixed clock and an empty cache, on
 * the fleet's public forks only: services.json pins them, and the core library joins the fleet's
 * release reads only when it is public. A fence refuses, without running it, any call that names
 * a repository, project or group not verified public, each checked when first named, and any
 * call whose shape the audit's grammar cannot read. A public group does not make its projects
 * public, so a group-scoped read never runs glab: the recorder answers it in process with an
 * anonymous GET to GitLab's API with node:https on an agent of its own (no credential, no
 * cookie, no proxy, no dispatcher, nothing from the environment) and records glab's output for it. Every item it
 * returns must declare `confidential: false` and belong to a project verified public whose
 * issues are open to everyone; one that does not aborts the recording before anything is
 * written. Every repository, project and group a recorded call targets, and every project a
 * group read returned an item of, then has its visibility checked now, and the audit runs last.
 * A recording is private, whatever the audit says (see PRIVATE): it goes to
 * fixtures/exec/local/sweep-<date>/, which git ignores. An output directory that already holds
 * anything is refused, never cleared.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import {
  CORE_LIB_REPO,
  fleetOf,
  KNOWN_SERVICES,
  STACK_REPO,
  TEMPLATE_REPO,
} from "../packages/core/src/config.js";
import { type CoreContext, createContext } from "../packages/core/src/context.js";
import type { ExecOptions, ExecOutput, ExecRunner } from "../packages/core/src/exec/port.js";
import type { ExecLogEntry } from "../packages/core/src/exec/recording.js";
import { RecordingExec } from "../packages/core/src/exec/recording.js";
import { redact } from "../packages/core/src/exec/redact.js";
import { AREAS, type Facts } from "../packages/core/src/facts.js";
import { createSweeper } from "../packages/core/src/sweep/areas.js";
import { HostExec } from "../packages/host/src/exec/host-exec.js";
import {
  auditSweep,
  callTargets,
  confidentiality,
  fenceMessage,
  GITHUB_HOST,
  groupItems,
  LOG_FILE,
  NOT_PUBLIC,
  PRIVATE,
  type References,
  report,
  scrubEmails,
  scrubJwts,
  sweepItemProjects,
  sweepReferences,
  VISIBILITY_FILE,
  type Visibility,
  type VisibilityFile,
} from "./audit-exec-log.js";

export const META_FILE = "meta.json";
export const SERVICES_FILE = "services.json";
const GITLAB = "community.opengroup.org";
const root = fileURLToPath(new URL("../", import.meta.url));

export interface SweepMeta {
  notice: string;
  recordedAt: string;
  bun: string;
  entries: number;
  emailsScrubbed: number;
  jwtsScrubbed: number;
  failures: number;
  fleetFiles: { services: string };
  /** The core library the sweep read releases of; null when it was not public. */
  coreLib: string | null;
  excluded: Record<string, Visibility>;
  /** Calls the fence refused, by the repository, project or command it named. */
  fenced: Record<string, number>;
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export const factsSchema = z.custom<Facts>(
  (value) => !!value && typeof value === "object" && AREAS.every((area) => area in value),
);

async function pool<T>(items: readonly T[], size: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) await work(items[next++] as T);
    }),
  );
}

// What the managed sweep removes from the environment (packages/host/src/env/
// shell-environment.ts), and GITLAB_HOST: visibility is checked on the host and account the
// sweep reads.
const UNMANAGED = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "COPILOT_GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_HOST",
  "GH_CONFIG_DIR",
  "GITLAB_HOST",
]);

/** The environment the recorder started with, proxies included: what gh and glab run with. */
const inherited: NodeJS.ProcessEnv = { ...process.env };

/** Leaves out every debug switch, since a debug log prints request headers: gh reads GH_DEBUG and
 * DEBUG, glab DEBUG, GLAB_DEBUG and GLAB_DEBUG_HTTP, and Go's HTTP client in both reads GODEBUG.
 * GLAB_DEBUG=false also overrides `debug` in glab's config file. */
export function managedEnv(env: NodeJS.ProcessEnv = inherited): NodeJS.ProcessEnv {
  const kept = Object.entries(env).filter(
    ([name]) => !UNMANAGED.has(name.toUpperCase()) && !/DEBUG/i.test(name),
  );
  return { ...Object.fromEntries(kept), GLAB_DEBUG: "false" };
}

/** Runs gh and glab signed in, as the managed sweep does. */
export function signedInRunner(appData: string, env: NodeJS.ProcessEnv = inherited): ExecRunner {
  return new HostExec({
    appData,
    capturedPath: env.PATH ?? "",
    env: managedEnv(env),
    installer: { binDir: async () => undefined },
  }).run;
}

function githubVisibility(name: string): Visibility {
  try {
    const out = execFileSync(
      "gh",
      [
        "api",
        "--hostname",
        GITHUB_HOST,
        `repos/${name}`,
        "--jq",
        '.visibility // (if .private then "private" else "public" end)',
      ],
      {
        encoding: "utf8",
        env: managedEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      },
    ).trim();
    return out === "public" || out === "private" || out === "internal" ? out : "unknown";
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    return /HTTP 404|Not Found/i.test(stderr) ? "missing" : "unknown";
  }
}

/** The visibility of a GitLab project or group from its anonymous read. With issues, a public
 * project counts as public only when its issues are open to everyone: issues limited to members
 * ("private") count as private, and disabled or unreadable ones as unknown. */
export function anonymousVisibility(body: unknown, options: { issues?: boolean } = {}): Visibility {
  const { visibility, issues_access_level: issues } = (body ?? {}) as {
    visibility?: unknown;
    issues_access_level?: unknown;
  };
  if (visibility !== undefined && visibility !== "public") return "unknown";
  if (!options.issues) return "public";
  return issues === "enabled" || issues === "public"
    ? "public"
    : issues === "private"
      ? "private"
      : "unknown";
}

async function gitlabVisibility(
  path: string,
  kind: "projects" | "groups" = "projects",
  options: { issues?: boolean } = {},
): Promise<Visibility> {
  const encoded = encodeURIComponent(path);
  const anonymous = await isolatedGet(
    new URL(`${kind}/${encoded}`, GITLAB_API),
    AbortSignal.timeout(30_000),
  ).catch(() => undefined);
  if (anonymous && anonymous.status >= 200 && anonymous.status < 300) {
    try {
      return anonymousVisibility(JSON.parse(anonymous.body), options);
    } catch {
      return "unknown";
    }
  }
  if (anonymous?.status !== 404) return "unknown";
  try {
    const out = execFileSync("glab", ["api", "--hostname", GITLAB, `${kind}/${encoded}`], {
      encoding: "utf8",
      env: managedEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });
    const visibility = (JSON.parse(out) as { visibility?: string }).visibility;
    return visibility === "private" || visibility === "internal" ? visibility : "unknown";
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    return /404|Not Found/i.test(stderr) ? "missing" : "unknown";
  }
}

/** The visibility now of every repository, project and group a recorded call targets, fenced
 * calls included, and of every project a group read returned an item of. */
async function checkVisibility(out: string, now: Date): Promise<VisibilityFile> {
  const refs = sweepReferences(out);
  const seen = async (names: Set<string>, check: (name: string) => Promise<Visibility>) => {
    const found: Record<string, Visibility> = {};
    await pool([...names].sort(), 6, async (name) => {
      found[name] = await check(name);
    });
    return Object.fromEntries(Object.entries(found).sort(([a], [b]) => a.localeCompare(b)));
  };
  return {
    checkedAt: now.toISOString(),
    github: await seen(refs.github, async (name) => githubVisibility(name)),
    gitlab: await seen(refs.gitlab, (path) => gitlabVisibility(path)),
    gitlabGroups: await seen(refs.gitlabGroups, (path) => gitlabVisibility(path, "groups")),
    gitlabProjectIds: await seen(sweepItemProjects(out), (id) =>
      gitlabVisibility(id, "projects", { issues: true }),
    ),
  };
}

function tokens(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => /TOKEN/.test(entry[0]) && !!entry[1],
    ),
  );
}

export type Forge = keyof References;
const FORGE_NAMES: readonly Forge[] = ["github", "gitlab", "gitlabGroups"];
/** What a visibility check names: a repository, project or group, or a GitLab project by id. */
export type Checked = Forge | "gitlabProjectIds";

/** The visibility now of one GitHub repository, GitLab project (by path or id) or GitLab group. */
export type CheckVisibility = (checked: Checked, name: string) => Promise<Visibility>;

const liveVisibility: CheckVisibility = async (checked, name) =>
  checked === "github"
    ? githubVisibility(name)
    : gitlabVisibility(name, checked === "gitlabGroups" ? "groups" : "projects", {
        issues: checked === "gitlabProjectIds",
      });

/** What one anonymous GET was answered with. */
export interface Answered {
  status: number;
  type: string | undefined;
  body: string;
}

/** Sends one anonymous GET: the isolated transport, or a stand-in for it. */
export type Get = (url: URL, signal: AbortSignal) => Promise<Answered>;

export const GITLAB_API = `https://${GITLAB}/api/v4/`;
const GROUP_API = "/api/v4/groups/";
export const MAX_RESPONSE = 64 * 1024 * 1024;

/** One anonymous GET with Node's own HTTP client, node:https (node:http for http, which only
 * tests use), on an agent of its own that keeps no connection: never the global agent, so
 * neither fetch's dispatcher nor NODE_USE_ENV_PROXY takes part. It sends Accept and User-Agent,
 * with the Host and Connection: close Node adds, and nothing else; Bun adds Host but no
 * Connection header. It follows no redirect; refuses a URL carrying credentials and a
 * compressed body; verifies the certificate whatever NODE_TLS_REJECT_UNAUTHORIZED says; and
 * fails a body cut short, one past MAX_RESPONSE, or no answer by the time the signal fires.
 * Bun 1.3.13's node:http honors proxy variables. Bun 1.4.5's node:http goes direct with those
 * variables set, while fetch still honors them. The recorder runs isolateFromProxies first.
 * Tests alone pass `ca`, the one certificate authority their local HTTPS server is trusted by. */
export function isolatedGet(
  url: URL,
  signal: AbortSignal,
  { ca }: { ca?: string } = {},
): Promise<Answered> {
  return new Promise((resolve, reject) => {
    if (url.username || url.password) return reject(new Error("a URL with credentials"));
    if (url.protocol !== "https:" && url.protocol !== "http:")
      return reject(new Error(`unsupported protocol ${url.protocol}`));
    if (signal.aborted) return reject(new Error("aborted"));
    const secure = url.protocol === "https:";
    const options = {
      method: "GET",
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      headers: { Accept: "application/json", "User-Agent": "spi-code-record" },
    };
    let settled = false;
    const settle = (done: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      request.destroy();
      done();
    };
    const fail = (error: Error) => settle(() => reject(error));
    let responded = false;
    const answer = (response: IncomingMessage) => {
      responded = true;
      const encoding = response.headers["content-encoding"];
      if (encoding && encoding.toLowerCase() !== "identity")
        return fail(new Error(`unexpected content encoding ${encoding}`));
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_RESPONSE) fail(new Error("response too large"));
        else chunks.push(chunk);
      });
      response.on("error", fail);
      response.on("aborted", () => fail(new Error("response cut short")));
      response.on("close", () => {
        if (!response.complete) fail(new Error("response cut short"));
      });
      response.on("end", () => {
        if (!response.complete) return fail(new Error("response cut short"));
        const body = Buffer.concat(chunks).toString("utf8");
        const type = response.headers["content-type"];
        settle(() => resolve({ status: response.statusCode ?? 0, type, body }));
      });
    };
    const request = secure
      ? httpsRequest(
          {
            ...options,
            agent: new HttpsAgent({ keepAlive: false }),
            ...(isIP(url.hostname) ? {} : { servername: url.hostname }),
            rejectUnauthorized: true,
            ...(ca ? { ca } : {}),
          },
          answer,
        )
      : httpRequest({ ...options, agent: new HttpAgent({ keepAlive: false }) }, answer);
    const abort = () => fail(new Error("aborted"));
    signal.addEventListener("abort", abort, { once: true });
    request.on("error", fail);
    request.on("close", () => {
      if (!responded) fail(new Error("connection closed"));
    });
    request.end();
  });
}

/** Proxy variables, in any case. Bun's node:http reads them in 1.3.13 and ignores them in 1.4.5. */
const PROXY = /_proxy$/i;

/** Blanks every proxy variable in this process, and sets NO_PROXY to everything, so no request
 * the recorder makes in process goes through a proxy, under Bun as under Node. Bun 1.3.13
 * honors blank assignments and retains deleted proxy values. Bun 1.4.5's fetch honors both
 * assignments and deletions. gh and glab still get the proxies the recorder started with. */
export function isolateFromProxies(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of Object.keys(env)) if (PROXY.test(name)) env[name] = "";
  env.NO_PROXY = "*";
  env.no_proxy = "*";
}

/** glab's stderr line for a failed response: GitLab's message and the status, or the status.
 * Synthesized from glab's source (internal/commands/api, v1.128.0), not captured. */
function glabError({ status, type, body }: Answered): string {
  if (/[/+]json(;|$)/.test(type ?? "")) {
    try {
      const message = (JSON.parse(body) as { message?: unknown }).message;
      if (typeof message === "string" && message) return `glab: ${message} (HTTP ${status})\n`;
    } catch {}
  }
  return `glab: HTTP ${status}\n`;
}

/** Answers `glab api --hostname <GitLab> groups/...` in process with one anonymous GET on the
 * isolated transport: no glab, no git, no credential, no proxy. What it gives back is glab's: the
 * body on stdout and exit 0 for a 2xx; otherwise, a redirect included, `glab: <message> (HTTP
 * <status>)` or `glab: HTTP <status>` on stderr and exit 1, without the body; HostExec's error
 * for a timeout or an abort. */
export async function anonymousGroupRead(
  get: Get,
  path: string,
  opts: ExecOptions,
): Promise<ExecOutput> {
  const url = new URL(path, GITLAB_API);
  if (
    url.origin !== new URL(GITLAB_API).origin ||
    url.username ||
    url.password ||
    !url.pathname.startsWith(GROUP_API)
  )
    return { stdout: "", stderr: `spi-code record: not a group read: ${path}\n`, exit: 1 };
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  try {
    const answered = await get(url, signal);
    if (answered.status >= 200 && answered.status < 300)
      return { stdout: answered.body, stderr: "", exit: 0 };
    return { stdout: "", stderr: glabError(answered), exit: 1 };
  } catch (failure) {
    const failed = { stdout: "", stderr: "", exit: null };
    if (opts.signal?.aborted) return { ...failed, error: "Command aborted." };
    if (timeout.aborted) return { ...failed, error: `Command timed out after ${timeoutMs}ms.` };
    const message = failure instanceof Error ? failure.message : String(failure);
    return { stdout: "", stderr: `glab: ${message}\n`, exit: 1 };
  }
}

/** Answers every group-scoped read over anonymous HTTP and runs every other call signed in. A
 * group read holding an item not declared `confidential: false`, or an item of a project not
 * verified public with its
 * issues open to everyone, is withheld, and abort is told why, naming the project id and issue
 * iid only. Anonymity keeps such items out already; the checks stand behind it. */
export function groupReadsOverHttp(
  signedIn: ExecRunner,
  get: Get,
  check: CheckVisibility,
  abort: (reason: string) => void,
): ExecRunner {
  return async (cmd, args, opts) => {
    if (!callTargets(cmd, args)?.gitlabGroups.size) return signedIn(cmd, args, opts);
    const withheld = (reason: string): ExecOutput => {
      abort(reason);
      return { stdout: "", stderr: "spi-code record: group read withheld", exit: 1 };
    };
    const [api, flag, host, path, ...rest] = args;
    if (
      cmd !== "glab" ||
      api !== "api" ||
      flag !== "--hostname" ||
      host !== GITLAB ||
      path === undefined ||
      rest.length
    )
      return withheld("a group read of a shape the recorder does not answer");
    const output = await anonymousGroupRead(get, path, opts);
    if (output.exit !== 0) return output;
    const items = groupItems(output.stdout);
    if (!items) return withheld("a group read returned an item without a project");
    for (const item of items) {
      const why = confidentiality(item);
      if (why)
        return withheld(`GitLab project ${item.project} issue ${item.iid} in a group read: ${why}`);
    }
    const ids = [...new Set(items.map((item) => item.project))];
    for (const id of ids.sort((a, b) => Number(a) - Number(b))) {
      if ((await check("gitlabProjectIds", id)) !== "public")
        return withheld(`GitLab project ${id} in a group read is not public`);
    }
    return output;
  };
}

/** Checks each name once, whatever its case; a check that fails leaves the name unknown. */
export function onceEach(check: CheckVisibility): CheckVisibility {
  const seen = new Map<string, Promise<Visibility>>();
  return (checked, name) => {
    const key = `${checked}:${name.toLowerCase()}`;
    let found = seen.get(key);
    if (!found) {
      found = check(checked, name).catch((): Visibility => "unknown");
      seen.set(key, found);
    }
    return found;
  };
}

/** Runs a call only when the audit can read its shape and every repository, project and group
 * it names is verified public; anything else is refused without running. */
export function fence(
  runner: ExecRunner,
  check: CheckVisibility,
  refused: Record<string, number>,
): ExecRunner {
  return async (cmd: string, args: string[], opts: ExecOptions): Promise<ExecOutput> => {
    const targets = callTargets(cmd, args);
    const refuse = (what: string, why: string): ExecOutput => {
      refused[what] = (refused[what] ?? 0) + 1;
      return { stdout: "", stderr: fenceMessage(what, why), exit: 1 };
    };
    if (!targets || opts.stdin) return refuse(cmd, "call of a shape the audit cannot read");
    for (const forge of FORGE_NAMES) {
      for (const name of [...targets[forge]].sort()) {
        if ((await check(forge, name)) !== "public") return refuse(name, NOT_PUBLIC);
      }
    }
    return runner(cmd, args, opts);
  };
}

/** The fleet's services whose fork is public now; the template and stack must be. */
async function publicFleet(check: CheckVisibility): Promise<{
  services: (typeof KNOWN_SERVICES)[number][];
  excluded: Record<string, Visibility>;
}> {
  const repos = [
    TEMPLATE_REPO,
    STACK_REPO,
    ...KNOWN_SERVICES.flatMap((s) => (s.repo ? [s.repo] : [])),
  ];
  const seen: Record<string, Visibility> = {};
  for (const repo of repos) seen[repo] = await check("github", repo);
  const excluded = Object.fromEntries(Object.entries(seen).filter(([, v]) => v !== "public"));
  if (excluded[TEMPLATE_REPO] || excluded[STACK_REPO])
    throw new Error(`the template and stack must be public: ${JSON.stringify(excluded)}`);
  return { services: KNOWN_SERVICES.filter((s) => !s.repo || seen[s.repo] === "public"), excluded };
}

/** `gh api --include` prints every response header, once for each page it reads. Keeps the two
 * lines the sign-in check reads, the status and the scopes, of every header block, and the
 * bodies; without a whole header block first, nothing. */
function signinHeaders(stdout: string): string {
  if (!/^HTTP\/\S+ \d{3}\b[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n/.test(stdout)) return "";
  let headers = false;
  let kept = "";
  for (const line of stdout.split(/(?<=\n)/)) {
    if (headers) {
      headers = !/^\r?\n$/.test(line);
      if (!headers || /^x-oauth-scopes:/i.test(stripVTControlCharacters(line))) kept += line;
      continue;
    }
    // A page's headers can follow the last page's body on its line; JSON text would close a quote.
    headers = /(?:^HTTP\/|HTTP\/[\d.]+ \d{3}\b[^"\r\n]*\r?\n?$)/.test(line);
    kept += line;
  }
  return kept;
}

/** `gh api user` answers with the operator's whole profile; the sweep reads the login alone. */
function loginOnly(stdout: string): string {
  try {
    const { login } = JSON.parse(stdout) as { login?: unknown };
    return JSON.stringify({ login });
  } catch {
    return "";
  }
}

/** Cleans each answer once, so core and the log are given the same text. It passes no onOutput on:
 * streamed text would reach core as it came. */
function cleaned(
  runner: ExecRunner,
  secrets: Record<string, string>,
  scrubbed: { emails: Set<object>; jwts: Set<object> },
): ExecRunner {
  return async (cmd, args, { onOutput: _streamed, ...opts }) => {
    const only = args.includes("--include")
      ? signinHeaders
      : args.join(" ") === "api user"
        ? loginOnly
        : String;
    const clean = (text: string) => {
      const safe = redact(text, secrets);
      const emails = scrubEmails(safe);
      const jwts = scrubJwts(emails);
      if (emails !== safe) scrubbed.emails.add(args);
      if (jwts !== emails) scrubbed.jwts.add(args);
      return jwts;
    };
    try {
      const output = await runner(cmd, args, opts);
      return {
        ...output,
        stdout: clean(only(output.stdout)),
        stderr: clean(output.stderr),
        ...(output.error === undefined ? {} : { error: clean(output.error) }),
      };
    } catch (failure) {
      throw new Error(clean(failure instanceof Error ? failure.message : String(failure)));
    }
  };
}

/** Makes the output directory, refusing one that already holds anything: a recording never
 * deletes what it did not write. */
export function prepareOut(out: string): void {
  if (existsSync(out) && readdirSync(out).length)
    throw new Error(`${out} is not empty; remove it or pass another --out`);
  mkdirSync(out, { recursive: true });
}

export interface RecordOptions {
  out: string;
  /** Runs one call signed in; the fence decides whether it is asked to. Group reads never
   * reach it. */
  runner: ExecRunner;
  /** Sends the anonymous GET of a group read; isolatedGet when not given. */
  get?: Get;
  check: CheckVisibility;
  now: Date;
  /** Values redacted beyond core's own patterns. */
  secrets: Record<string, string>;
  bun: string;
}

/** Records one sweep of the public fleet into an empty directory: services.json, exec.jsonl,
 * core-facts.json and meta.json. The core library is read only when it is public. Nothing is
 * written until the sweep ends, and nothing at all when a group read held an item of a project
 * not verified public. */
export async function recordSweep(options: RecordOptions): Promise<{
  meta: SweepMeta;
  ctx: CoreContext;
  facts: Facts;
}> {
  const { out, now } = options;
  prepareOut(out);
  const clock = { now: () => now };
  const lines: string[] = [];
  const scrubbed = { emails: new Set<object>(), jwts: new Set<object>() };
  const refused: Record<string, number> = {};
  const check = onceEach(options.check);
  const { services, excluded } = await publicFleet(check);
  const library = await check("github", CORE_LIB_REPO);
  const coreLib = library === "public" ? CORE_LIB_REPO : null;
  if (!coreLib) excluded[CORE_LIB_REPO] = library;
  const servicesJson = `${JSON.stringify(services, null, 2)}\n`;
  let aborted: string | undefined;
  const runner = groupReadsOverHttp(options.runner, options.get ?? isolatedGet, check, (reason) => {
    aborted ??= reason;
  });
  const exec = new RecordingExec(
    cleaned(fence(runner, check, refused), options.secrets, scrubbed),
    (line) => void lines.push(line),
    options.secrets,
  );
  const ctx = createContext({ clock, fleet: fleetOf(services, STACK_REPO, coreLib) });
  const sweeper = createSweeper({
    ctx,
    exec,
    persist: { load: async () => undefined, save: async () => {} },
    fleetFiles: { services: SERVICES_FILE },
    readFile: (path) =>
      path === SERVICES_FILE ? servicesJson : readFileSync(join(out, path), "utf8"),
    factsSchema,
  });
  await sweeper.sweep({ force: true });
  if (aborted) throw new Error(`recording aborted, nothing written: ${aborted}`);
  writeFileSync(join(out, SERVICES_FILE), servicesJson);
  writeFileSync(join(out, LOG_FILE), lines.join(""));
  writeJson(join(out, "core-facts.json"), sweeper.facts);
  const entries = lines.map((line) => JSON.parse(line) as ExecLogEntry);
  const meta: SweepMeta = {
    notice: PRIVATE,
    recordedAt: now.toISOString(),
    bun: options.bun,
    entries: entries.length,
    emailsScrubbed: scrubbed.emails.size,
    jwtsScrubbed: scrubbed.jwts.size,
    failures: entries.filter((e) => e.error !== undefined || e.exit !== 0).length,
    fleetFiles: { services: SERVICES_FILE },
    coreLib,
    excluded,
    fenced: refused,
  };
  writeJson(join(out, META_FILE), meta);
  return { meta, ctx, facts: sweeper.facts };
}

async function record(out: string): Promise<void> {
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  const appData = mkdtempSync(join(tmpdir(), "spi-code-record-"));
  try {
    const { meta, facts } = await recordSweep({
      out,
      runner: signedInRunner(appData),
      check: liveVisibility,
      now,
      secrets: tokens(),
      bun: execFileSync("bun", ["--version"], { encoding: "utf8" }).trim(),
    });
    console.log(
      `recorded ${meta.entries} calls (${meta.failures} failed, ${Object.values(meta.fenced).reduce((a, b) => a + b, 0)} fenced; ` +
        `scrubbed ${meta.emailsScrubbed} with emails, ${meta.jwtsScrubbed} with JWTs)` +
        `; core library ${meta.coreLib ? "read" : "left out"}` +
        `; areas with errors: ${AREAS.filter((a) => facts[a].error).join(", ") || "none"}`,
    );
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
  writeJson(join(out, VISIBILITY_FILE), await checkVisibility(out, now));
  const result = auditSweep(out);
  console.log(report(out, result));
  if (result.findings.length) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  isolateFromProxies();
  const date = new Date().toISOString().slice(0, 10);
  await record(resolve(option("--out") ?? join(root, "fixtures/exec/local", `sweep-${date}`)));
}
