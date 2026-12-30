// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import type { ThreadWireEvent } from "./threads.js";

/** The page a step read, which its box links to. */
export type StepPlace =
  | { kind: "service"; service: string }
  | {
      kind:
        | "today"
        | "template"
        | "stack"
        | "upstream"
        | "releases"
        | "security"
        | "rollout"
        | "changes";
    };

/** One tool call in plain words: while it runs, once it is done, and where it can be seen. */
export interface StepWords {
  busy: string;
  done: string;
  place?: StepPlace;
}

const UPDATE_PLAN = "update_plan";
const LINE = 72;
const line = (text: string) => {
  const first = text.trim().split("\n")[0]?.trim() ?? "";
  return first.length > LINE ? `${first.slice(0, LINE - 1).trimEnd()}…` : first;
};
const own = (value: unknown, key: string): unknown =>
  value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
const text = (value: unknown, key: string) => {
  const found = own(value, key);
  return typeof found === "string" && found.trim() ? found.trim() : undefined;
};
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;
const NAMED_BY_UUID = /\S*[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\S*/giu;
const SESSION_FOLDER = /[\\/]session-state[\\/][^\\/]+[\\/]*(.*)$/u;
/** A path by its last name; a folder named by an id by what it holds. */
function fileName(path: string | undefined): string | undefined {
  const name = path?.split(/[\\/]/u).filter(Boolean).at(-1);
  const inside = path === undefined ? undefined : SESSION_FOLDER.exec(path)?.[1];
  if (inside !== undefined)
    return inside ? `${name} in Copilot's session folder` : "Copilot's session folder";
  return name && UUID.test(name) ? "a folder" : name;
}
const both = (verb: readonly [string, string], rest: string, place?: StepPlace): StepWords => ({
  busy: `${verb[0]} ${rest}`,
  done: `${verb[1]} ${rest}`,
  ...(place ? { place } : {}),
});
const READ = ["Reading", "Read"] as const;
const CHECK = ["Checking", "Checked"] as const;
const SEARCH = ["Searching", "Searched"] as const;
const ASK = ["Asking for", "Asked for"] as const;
const EDIT = ["Editing", "Edited"] as const;
const CREATE = ["Creating", "Created"] as const;

/** A tool's own result, which the journal keeps as JSON or as JSON text and may cut short. */
function resultOf(result: unknown): unknown {
  if (typeof result !== "string") return result;
  try {
    return JSON.parse(result) as unknown;
  } catch {
    return undefined;
  }
}

/** How much of a failed run's logs an answer gave: a refused log is a string, one cut out is null. */
function logsGiven(value: unknown): "all" | "part" | "none" {
  if (text(value, "read") === "not read") return "none";
  const logs = own(value, "logs");
  if (!Array.isArray(logs)) return "all";
  const given = logs.filter((entry) => own(entry, "log") && typeof own(entry, "log") === "object");
  if (given.length === 0) return "none";
  const short = ["partial", "failedJobsNotRead", "otherAttempt"].some((key) => own(value, key));
  return short || given.length < logs.length ? "part" : "all";
}

const STATIONS: Readonly<Record<string, string>> = {
  upstream: "upstream sync",
  sync: "sync pull request",
  cascade: "cascade",
  main: "main",
  release: "release",
  lane: "Stack lane",
};

function inspected(id: string | undefined): StepWords {
  const [kind, service, station] = id?.split(":") ?? [];
  if (kind === "station" && service && station)
    return both(CHECK, `${service}'s ${STATIONS[station] ?? station}`, {
      kind: "service",
      service,
    });
  return both(CHECK, "one item in the sweep");
}

export function stepWords(
  name: string,
  kind: "command" | "tool",
  args: unknown,
  result?: unknown,
): StepWords {
  if (kind === "command") {
    const command = text(args, "command");
    return both(["Running", "Ran"], command ? line(command) : "a command");
  }
  const service = text(args, "service") ?? text(args, "fork");
  const file = fileName(text(args, "path") ?? text(args, "filePath"));
  switch (name) {
    case "spi": {
      const argv = own(args, "argv");
      const words = Array.isArray(argv) ? argv.filter((word) => typeof word === "string") : [];
      return both(
        ["Running", "Ran"],
        words.length ? line(`spi ${words.join(" ")}`) : "an spi command",
      );
    }
    case "shell": {
      const command = text(args, "command");
      return both(["Running", "Ran"], command ? line(command) : "a command");
    }
    case UPDATE_PLAN:
      return { busy: "Updating the plan", done: "Updated the plan" };
    case "spi_line":
      return service
        ? both(READ, `${service}'s service page`, { kind: "service", service })
        : both(READ, "a service page");
    case "spi_template":
      return service
        ? both(READ, `${service}'s template position`, { kind: "template" })
        : both(READ, "Template", { kind: "template" });
    case "spi_brief":
      return both(READ, "Today", { kind: "today" });
    case "spi_stack":
      return both(READ, "the environment", { kind: "stack" });
    case "spi_radar":
      return both(READ, "Upstream", { kind: "upstream" });
    case "spi_release_notes":
      return both(READ, "Releases", { kind: "releases" });
    case "spi_security":
      return both(READ, "Security", { kind: "security" });
    case "spi_evidence":
      return both(READ, `the record ${line(text(args, "path") ?? "of one read")}`);
    case "spi_inspect":
      return inspected(text(args, "id"));
    case "read_run_log": {
      const run = own(args, "run");
      const log = typeof run === "number" ? `run ${run}'s log` : "the failed jobs' logs";
      const given = logsGiven(resultOf(result));
      if (given === "none") return both(ASK, log);
      return both(READ, given === "part" ? `part of ${log}` : log);
    }
    case "rollout_status": {
      const unread = text(resultOf(result), "read") === "not read";
      return both(unread ? ASK : READ, "the Rollout page", { kind: "rollout" });
    }
    case "spi_guide": {
      const title = text(resultOf(result), "title");
      return both(READ, title ? `the guide “${title}”` : "a guide");
    }
    case "merge_pr": {
      const number = own(args, "number");
      const pull = typeof number === "number" ? `PR #${number}` : "a pull request";
      return both(
        CHECK,
        service ? `${service}'s ${pull}` : pull,
        service ? { kind: "service", service } : undefined,
      );
    }
    case "sync_template":
      return both(CHECK, `whether ${service ?? "a fork"} can take the template`, {
        kind: "template",
      });
    case "start_branch": {
      const base = text(args, "base") ?? "main";
      return both(["Starting", "Started"], `a branch from ${base}`, { kind: "changes" });
    }
    case "open_request": {
      const outcome = text(resultOf(result), "outcome");
      const done =
        outcome === "published" || outcome === "pushed" ? "Published" : "Tried to publish";
      return both(["Publishing", done], "the thread's branch", { kind: "changes" });
    }
    case "gh":
      return text(args, "command") === "wait_checks"
        ? both(["Starting", "Started"], "a wait for pull request checks")
        : both(READ, "pull request checks");
    case "view":
    case "read_file":
      return both(READ, file ?? "a file");
    case "rg":
    case "grep": {
      const pattern = text(args, "pattern");
      return both(SEARCH, pattern ? `the code for ${line(pattern)}` : "the code");
    }
    case "glob":
      return { busy: "Looking for files", done: "Looked for files" };
    case "edit":
    case "str_replace":
    case "apply_patch":
      return both(EDIT, file ?? "the code", { kind: "changes" });
    case "create":
      return both(CREATE, file ?? "a file", { kind: "changes" });
    default:
      return both(["Using", "Used"], name.replace(/_/gu, " ").trim() || "a tool");
  }
}

/** How the runtime's refusal starts, for a journal written before the host recorded it. */
const SANDBOX_REFUSAL = "<sandbox is active and blocked this command";

export const sandboxBlocked = ({
  outcome,
  blocked,
  result,
}: Extract<ThreadWireEvent, { type: "tool.finished" }>) =>
  outcome === "failed" &&
  (blocked === "sandbox" || (typeof result === "string" && result.startsWith(SANDBOX_REFUSAL)));

/** A call the sandbox blocked, by the place it asked for; a command's text can hold a session id. */
export function blockedWords(name: string, kind: "command" | "tool", args: unknown): StepWords {
  if (kind === "command") return stepWords(name, kind, {});
  const place = fileName(text(args, "path") ?? text(args, "paths") ?? text(args, "filePath"));
  const search = ["rg", "grep"].includes(name) || (name === "glob" && place);
  const { busy, done } = search ? both(SEARCH, place ?? "the code") : stepWords(name, kind, args);
  const unnamed = (words: string) => words.replace(NAMED_BY_UUID, "a file");
  return { busy: unnamed(busy), done: unnamed(done) };
}

/** What a finished step found, in the tool's own words; nothing when it gave none. */
export function stepSaid(
  name: string,
  outcome: "completed" | "failed",
  result: unknown,
): string | undefined {
  const value = resultOf(result);
  if (outcome === "failed") {
    const said = text(value, "message") ?? text(value, "error") ?? text(value, "reason");
    return line(said ?? (typeof result === "string" ? result : "")) || undefined;
  }
  if (name === "merge_pr" || name === "sync_template") {
    if (own(value, "raised") === true) return "The checks passed, so SPI Code asked you.";
    return text(value, "reason");
  }
  if (name === "read_run_log") {
    if (logsGiven(value) !== "none") return undefined;
    const logs = own(value, "logs");
    const refused = (Array.isArray(logs) ? logs : []).map((entry) => text(entry, "log"));
    return text(value, "reason") ?? refused.find(Boolean);
  }
  if (name === "rollout_status") {
    const [commit, headline, done] = ["commit", "headline", "done"].map((key) => text(value, key));
    if (!commit || !headline || !done) return text(value, "reason");
    const cut = text(value, "read") === "partly read" ? " This page was only partly read." : "";
    return `Rollout ${commit}: ${headline}, ${done} done.${cut}`;
  }
  if (name === "view" || name === "rg" || name === "grep" || name === "glob")
    return "Read from this thread's copy of the code.";
  const notRead = text(value, "read");
  const headline = text(own(value, "reading"), "headline") ?? text(value, "headline");
  if (!headline) return undefined;
  return notRead && notRead !== "read" ? `${headline} This page was only partly read.` : headline;
}

/** One read of the sweep behind an answer. */
export interface SourceRead {
  callId: string;
  /** What was read, as its step says it. */
  words: string;
  place?: StepPlace;
  at: number;
  /** When the sweep it came from started; absent for a file or a read that carries none. */
  sweptAt?: string;
  /** When GitHub was read for the Rollout page, which no sweep dates. */
  rolloutAt?: string;
  /** What the Rollout page said was not read. */
  notRead?: readonly string[];
}

/** An area read well before the sweep it is in; stale once the sweep itself calls it so. */
export interface LateArea {
  area: string;
  observedAt: string;
  stale?: true;
}

/** Something a turn asked the sweep for that was not read, and when it last was. */
export interface NotRead {
  what: string;
  since?: string;
}

export interface TurnSources {
  /** The newest sweep the turn read. */
  sweptAt?: string;
  /** The newest read of GitHub behind the Rollout page the turn read. */
  rolloutAt?: string;
  late: readonly LateArea[];
  notRead: readonly NotRead[];
}

/** The tools that answer from the saved sweep; a sweptAt in any other result is no read of it. */
const SWEEP_TOOLS: ReadonlySet<string> = new Set([
  "spi_brief",
  "spi_evidence",
  "spi_inspect",
  "spi_line",
  "spi_radar",
  "spi_release_notes",
  "spi_security",
  "spi_stack",
  "spi_template",
]);
const SWEPT = /"sweptAt":"([^"]+)"/u;
const READ_AT = /"readAt":"([^"]+)"/u;
const AREAS: Readonly<Record<string, string>> = {
  github: "GitHub",
  runs: "runs",
  approvals: "approvals",
  lifecycle: "the environment",
  upstream: "upstream",
  radar: "upstream",
  template: "template",
  security: "security",
};
/** Areas an answer never dates, named only when they were not read. */
const UNDATED_AREAS: Readonly<Record<string, string>> = {
  fleet: "the fleet",
  auth: "sign-in",
  details: "failed checks' details",
  releases: "Releases",
};
const areaName = (area: string) => AREAS[area] ?? UNDATED_AREAS[area];
const LATE_MS = 5 * 60_000;
const strings = (value: unknown, key: string) => {
  const found = own(value, key);
  return Array.isArray(found) ? found.filter((entry) => typeof entry === "string") : [];
};
/** "sync range: 1 fork", as a tool counts a gap, reads "sync range (1 fork)". */
const gapWords = (gap: string) =>
  gap.replace(/: (\d+ forks?)$/u, " ($1)").replace(/^Whether /u, "whether ");

/** What one read says it did not read; only its page when it does not say what. */
function gapsOf(value: unknown, page: string): NotRead[] {
  if (value === undefined) return [{ what: `part of ${page}` }];
  const read = text(value, "read");
  const listed = own(value, "areas");
  const seen = new Map(
    (Array.isArray(listed) ? listed : []).map((entry) => [
      text(entry, "area"),
      { state: text(entry, "state"), since: text(entry, "observedAt") },
    ]),
  );
  const cut = [...seen].flatMap(([area, { state }]) =>
    area && state === "incomplete" ? [{ what: `part of ${areaName(area) ?? area}` }] : [],
  );
  const named = [
    ...strings(value, "notRead"),
    ...strings(value, "failed"),
    ...strings(value, "putOff"),
    ...strings(value, "listsNotRead"),
    ...strings(own(value, "item"), "notRead"),
  ].map((gap) => {
    const since = seen.get(gap)?.since;
    return { what: areaName(gap) ?? gapWords(gap), ...(since ? { since } : {}) };
  });
  if (named.length || cut.length) return [...named, ...cut];
  const logs = logsGiven(value);
  if (read === "not read" || logs === "none") return [{ what: page }];
  // A lookup that found nothing gives no read state, and leaves nothing unread.
  return (read !== undefined && read !== "read") || logs === "part"
    ? [{ what: `part of ${page}` }]
    : [];
}

function timeOf(result: unknown, key: string, cut: RegExp): string | undefined {
  const found =
    text(resultOf(result), key) ?? (typeof result === "string" ? cut.exec(result)?.[1] : undefined);
  return found && !Number.isNaN(Date.parse(found)) ? found : undefined;
}

export const sweptAtOf = (result: unknown) => timeOf(result, "sweptAt", SWEPT);

const later = (a: string | undefined, b: string) => (a && Date.parse(a) >= Date.parse(b) ? a : b);

/** What one turn read of the sweep and the Rollout page, or nothing when it asked for neither. */
export function turnSources(
  events: readonly ThreadWireEvent[],
  turnId: string,
): TurnSources | undefined {
  let newest: string | undefined;
  let rolloutAt: string | undefined;
  const rollouts = new Set<string>();
  const runLogs = new Set<string>();
  const sweeps = new Set<string>();
  const pages = new Map<string, string>();
  const areas = new Map<string, LateArea>();
  const notRead = new Map<string, NotRead>();
  for (const event of events) {
    if (event.type === "tool.started" && event.turnId === turnId) {
      if (event.name === "rollout_status") rollouts.add(event.callId);
      if (event.name === "read_run_log") runLogs.add(event.callId);
      if (SWEEP_TOOLS.has(event.name)) sweeps.add(event.callId);
      pages.set(
        event.callId,
        stepWords(event.name, event.kind, event.arguments).done.replace(/^\S+ /u, ""),
      );
    }
    if (event.type !== "tool.finished" || event.turnId !== turnId) continue;
    if (event.outcome !== "completed") continue;
    const value = resultOf(event.result);
    const gaps = gapsOf(value, pages.get(event.callId) ?? "one read");
    if (rollouts.has(event.callId)) {
      const readAt = timeOf(event.result, "readAt", READ_AT);
      if (readAt) rolloutAt = later(rolloutAt, readAt);
      if (readAt || text(value, "read") === "not read")
        for (const gap of gaps) notRead.set(gap.what, gap);
      continue;
    }
    const swept = sweeps.has(event.callId);
    if (!swept && !runLogs.has(event.callId)) continue;
    const sweptAt = sweptAtOf(event.result);
    if (!sweptAt) continue;
    // A run's log comes from GitHub; its sweptAt dates only the failure the sweep held.
    if (swept) newest = later(newest, sweptAt);
    for (const gap of gaps) notRead.set(gap.what, gap);
    const listed = own(value, "areas");
    for (const entry of Array.isArray(listed) ? listed : []) {
      const area = AREAS[text(entry, "area") ?? ""];
      const observedAt = text(entry, "observedAt");
      if (!area || !observedAt) continue;
      if (Date.parse(sweptAt) - Date.parse(observedAt) <= LATE_MS) continue;
      const known = areas.get(area);
      if (!known || Date.parse(observedAt) < Date.parse(known.observedAt))
        areas.set(area, {
          area,
          observedAt,
          ...(text(entry, "state") === "stale" ? { stale: true as const } : {}),
        });
    }
  }
  if (!newest && !rolloutAt && notRead.size === 0) return undefined;
  return {
    ...(newest ? { sweptAt: newest } : {}),
    ...(rolloutAt ? { rolloutAt } : {}),
    late: [...areas.values()].filter(({ area }) => !notRead.has(area)),
    notRead: [...notRead.values()],
  };
}

/** Everything the thread's turns read, newest first, for the Sources tab. */
export function threadReads(events: readonly ThreadWireEvent[]): SourceRead[] {
  const started = new Map<string, Extract<ThreadWireEvent, { type: "tool.started" }>>();
  const reads: SourceRead[] = [];
  for (const event of events) {
    if (event.type === "tool.started") started.set(event.callId, event);
    if (event.type !== "tool.finished" || event.outcome !== "completed") continue;
    const call = started.get(event.callId);
    if (!call || call.kind === "command" || hiddenStep(call.name)) continue;
    const words = stepWords(call.name, call.kind, call.arguments, event.result);
    if (!/^(?:Read|Checked|Searched|Looked) /u.test(words.done)) continue;
    const rollout = call.name === "rollout_status";
    const sweptAt = rollout ? undefined : sweptAtOf(event.result);
    const rolloutAt = rollout ? timeOf(event.result, "readAt", READ_AT) : undefined;
    const notRead = rollout
      ? gapsOf(resultOf(event.result), "the Rollout page").map(({ what }) => what)
      : [];
    reads.push({
      callId: event.callId,
      words: words.done,
      ...(words.place ? { place: words.place } : {}),
      at: event.at,
      ...(sweptAt ? { sweptAt } : {}),
      ...(rolloutAt ? { rolloutAt } : {}),
      ...(notRead.length ? { notRead } : {}),
    });
  }
  return reads.reverse();
}

/** Calls the host journals for its own record, which are no step of Copilot's. */
export const hiddenStep = (name: string) => name === "workspace.reading";

export const PLAN_STEP_STATES = ["todo", "doing", "done", "stopped"] as const;
export const PLAN_STEPS = 10;
export const PlanSchema = z.strictObject({
  steps: z
    .array(
      z.strictObject({
        step: z.string().trim().min(1).max(160),
        state: z.enum(PLAN_STEP_STATES),
      }),
    )
    .max(PLAN_STEPS),
});
export type ThreadPlan = z.infer<typeof PlanSchema>;
export type PlanStep = ThreadPlan["steps"][number];

/** Copilot's plan as its latest completed update_plan left it; none when that result cannot be read. */
export function threadPlan(events: readonly ThreadWireEvent[]): readonly PlanStep[] {
  const calls = new Set<string>();
  let steps: readonly PlanStep[] = [];
  for (const event of events) {
    if (event.type === "tool.started" && event.name === UPDATE_PLAN)
      calls.add(`${event.turnId}:${event.callId}`);
    if (event.type !== "tool.finished" || event.outcome !== "completed") continue;
    if (!calls.has(`${event.turnId}:${event.callId}`)) continue;
    const plan = PlanSchema.safeParse(resultOf(event.result));
    steps = plan.success ? plan.data.steps : [];
  }
  return steps;
}
