// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ThreadWireEvent } from "./threads.js";

/** The page a step read, which its box links to. */
export type StepPlace =
  | { kind: "service"; service: string }
  | { kind: "today" | "template" | "stack" | "upstream" | "releases" | "security" | "changes" };

/** One tool call in plain words: while it runs, once it is done, and where it can be seen. */
export interface StepWords {
  busy: string;
  done: string;
  place?: StepPlace;
}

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
const fileName = (path: string | undefined) => path?.split(/[\\/]/u).filter(Boolean).at(-1);
const both = (verb: readonly [string, string], rest: string, place?: StepPlace): StepWords => ({
  busy: `${verb[0]} ${rest}`,
  done: `${verb[1]} ${rest}`,
  ...(place ? { place } : {}),
});
const READ = ["Reading", "Read"] as const;
const CHECK = ["Checking", "Checked"] as const;
const SEARCH = ["Searching", "Searched"] as const;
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
    case "start_branch":
      return both(CREATE, "a branch from the fork's main", { kind: "changes" });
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
}

/** An area read well before the sweep it is in, or not read this time. */
export interface LateArea {
  area: string;
  observedAt?: string;
  failed?: true;
}

export interface TurnSources {
  /** The newest sweep the turn read. */
  sweptAt: string;
  late: readonly LateArea[];
  /** Some of what it read was incomplete or could not be read. */
  partial: boolean;
}

const SWEPT = /"sweptAt":"([^"]+)"/u;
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
const LATE_MS = 5 * 60_000;

export function sweptAtOf(result: unknown): string | undefined {
  const found =
    text(resultOf(result), "sweptAt") ??
    (typeof result === "string" ? SWEPT.exec(result)?.[1] : undefined);
  return found && !Number.isNaN(Date.parse(found)) ? found : undefined;
}

/** What one turn read of the sweep, or nothing when it read none. */
export function turnSources(
  events: readonly ThreadWireEvent[],
  turnId: string,
): TurnSources | undefined {
  let newest: string | undefined;
  let partial = false;
  const areas = new Map<string, LateArea>();
  for (const event of events) {
    if (event.type !== "tool.finished" || event.turnId !== turnId) continue;
    if (event.outcome !== "completed") continue;
    const sweptAt = sweptAtOf(event.result);
    if (!sweptAt) continue;
    if (!newest || Date.parse(sweptAt) > Date.parse(newest)) newest = sweptAt;
    const value = resultOf(event.result);
    const read = text(value, "read");
    if (read !== "read") partial = true;
    const listed = own(value, "areas");
    for (const entry of Array.isArray(listed) ? listed : []) {
      const area = AREAS[text(entry, "area") ?? ""];
      if (!area) continue;
      const observedAt = text(entry, "observedAt");
      const fresh = text(entry, "state") === "fresh";
      if (!fresh) partial = true;
      const old = observedAt && Date.parse(sweptAt) - Date.parse(observedAt) > LATE_MS;
      if (fresh && !old) continue;
      const known = areas.get(area);
      const at =
        known?.observedAt && (!observedAt || Date.parse(known.observedAt) < Date.parse(observedAt))
          ? known.observedAt
          : observedAt;
      areas.set(area, {
        area,
        ...(at ? { observedAt: at } : {}),
        ...(!fresh || known?.failed ? { failed: true as const } : {}),
      });
    }
  }
  return newest ? { sweptAt: newest, late: [...areas.values()], partial } : undefined;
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
    const sweptAt = sweptAtOf(event.result);
    reads.push({
      callId: event.callId,
      words: words.done,
      ...(words.place ? { place: words.place } : {}),
      at: event.at,
      ...(sweptAt ? { sweptAt } : {}),
    });
  }
  return reads.reverse();
}

/** Calls the host journals for its own record, which are no step of Copilot's. */
export const hiddenStep = (name: string) => name === "workspace.reading";
