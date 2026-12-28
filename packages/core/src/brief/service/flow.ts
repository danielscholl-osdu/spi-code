// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Environment } from "../index.js";
import type { PrFact, RunFact } from "../../facts.js";
import { cascadeMonitor } from "../../model/cascade-monitor.js";
import type { ServiceCell, ServicePart, ServiceRow } from "@spi-code/contracts";
import type { ForkMember } from "./members.js";
import type { ViewInput } from "./index.js";

type CellId = ServiceCell["id"];
type Station = ViewInput["home"]["stations"][number];

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
const ageOf = (at: string | undefined, as: ServicePart["as"] = "age"): ServicePart[] => (at ? [{ at, as }] : []);
const merged = (at: string | undefined): ServicePart[] => (at ? [{ text: "merged", at, as: "age" }] : []);
const prPart = (pr: Pick<PrFact, "number"> | undefined): ServicePart[] => (pr ? [{ text: `PR #${pr.number}` }] : []);

/** A member kept from an older read gives its word and no colour. */
const memberTone = ({ held, line, word }: ForkMember): Pick<ServiceCell, "tone"> =>
  held ? {} : { tone: line.section === "blocked" || word === "failing" || word === "failed" ? "bad" : "warn" };

const STANDS_ON = Object.freeze({
  upstream: ["upstream", "pulls", "runs"], sync: ["pulls", "runs"], integration: ["pulls", "runs"], main: ["runs"],
  template: ["pulls", "template", "approvals"], release: ["pulls"], dependabot: ["pulls"], other: ["pulls"],
} as const);

/** What a cell's triangle says was not read: what it stands on, and what its held members were kept from. */
function unreadText(input: ViewInput, id: keyof typeof STANDS_ON, members: readonly ForkMember[]): string {
  return gapOf(input, id, members) ?? (input.evidence.off ? `${input.fork}'s pull requests` : `part of ${input.fork}`);
}

/** What a part of the fork stands on that was not read. */
export function gapOf(
  { fork, evidence, sources }: ViewInput, id: CellId | undefined, members: readonly ForkMember[] = [],
  also: readonly "approvals"[] = [],
): string | undefined {
  if (!id || id === "environment") return undefined;
  const { held, record, pulls, template, approvals } = evidence;
  const read = { ...sources, pulls, template, approvals };
  const words = { upstream: "upstream", pulls: record, runs: "runs", template: "template", approvals: "approvals" };
  const failed = new Set<string>([
    ...[...STANDS_ON[id], ...also].filter((source) => !read[source]).map((source) => words[source]),
    ...members.flatMap((member) => member.held ?? []).map((source) => held[source].word),
  ]);
  return failed.size ? `${fork}'s ${[...failed].join(" and ")}` : undefined;
}

/** The PR a run on main covers: the one its title names, when the merged PRs hold it. */
export function coveredPr({ line }: ViewInput, run: RunFact) {
  const number = Number(/^Merge pull request #(\d+) from /.exec(run.title ?? "")?.[1]);
  return line.past?.find((entry) => entry.number === number);
}

function runPart(input: ViewInput, run: RunFact | undefined): ServicePart[] {
  if (!run) return [];
  return [...prPart(coveredPr(input, run)), { at: run.status === "completed" ? run.updatedAt : run.createdAt, as: "age" }];
}

function mainCell(input: ViewInput, station: Station, held: ForkMember | undefined): Omit<ServiceCell, "id" | "target"> {
  const { line } = input;
  const active = input.runs?.main[0];
  const red = line.mainRed;
  if (held?.held) return { value: capital(held.word), sub: [{ text: red?.run.name || "Validation" }] };
  switch (station.state) {
    case "stopped":
      return { value: "Failing", tone: "bad", sub: [{ text: red?.later ? "re-running" : red?.run.name || "Validation" }] };
    case "in-progress":
      return { value: "Running", tone: "work", sub: runPart(input, active) };
    case "green":
      return { value: "Passing", tone: "ok", sub: runPart(input, line.mainRun) };
    default:
      return { value: "?", unread: true };
  }
}

/** The run a cell that says Running stands on while no pull request is open. */
export const activeRun = ({ runs }: ViewInput, id: "sync" | "cascade") =>
  runs?.[id].find(({ status }) => status !== "completed");

function upstreamCell(input: ViewInput, station: Station, held: ForkMember | undefined): Omit<ServiceCell, "id" | "target"> {
  const { fork, upFork, schedule } = input;
  const next: ServicePart[] = schedule ? [{ text: "sync", at: schedule, as: "in" }] : [];
  if (station.state === "stopped") {
    const halted = input.line.halt && held?.id !== `sync-run:${fork}`;
    const sub: ServicePart[] = halted
      ? ageOf(held?.member?.since ?? input.line.halt?.issue?.createdAt, "ago")
      : schedule ? [{ text: "retry", at: schedule, as: "in" }] : [];
    const read = held ? !held.held : input.line.halt ? input.evidence.issues : input.sources.runs;
    return { value: "Stopped", ...(read ? { tone: "bad" as const } : {}), sub };
  }
  if (station.notRead || station.state === "unread") return { value: "?", unread: true };
  if (station.state === "in-progress")
    return { value: "Running", tone: "work", sub: ageOf(activeRun(input, "sync")?.createdAt) };
  const more = input.at.read.queue === "partial";
  if (upFork.behind === 0 && !more) return { value: "0 behind", tone: "ok", sub: next };
  return { value: `${upFork.behind}${more ? "+" : ""} behind`, ...(held && !held.held ? { tone: "warn" as const } : {}), sub: next };
}

function prCell(input: ViewInput, station: Station, held: ForkMember | undefined): Omit<ServiceCell, "id" | "target"> {
  const { upFork, runs } = input;
  const unread = station.notRead || station.state === "unread";
  const monitor = station.id === "integration" ? cascadeMonitor(upFork, runs, input.now) : undefined;
  const pr = station.pr && !input.requests.finished(station.pr.url) ? station.pr : undefined;
  const open = prPart(pr);
  const missed = (monitor && station.state === "waiting-on-person") || held?.id.startsWith("cascade-missed:");
  if (missed && !station.pr && !(input.evidence.openList && input.sources.runs)) return { value: "?", unread: true };
  if (monitor && !station.pr && station.nextAt) {
    const due: ServicePart[] = [{ text: monitor.overdue ? "due" : "at", at: monitor.at, as: "clock" }];
    if (station.state === "waiting-on-person") return { value: "Didn't start", tone: "warn", sub: due };
    if (!unread && station.state === "waiting-on-clock") return { value: "Waiting", sub: due };
  }
  if (held) {
    const red = held.line.section === "blocked";
    return { value: capital(held.word), ...memberTone(held), sub: red ? ageOf(held.member?.since, "ago") : open };
  }
  if (station.state === "stopped") return { value: "Failing", tone: "bad", sub: open };
  if (!unread && station.state === "in-progress")
    return { value: "Running", tone: "work", sub: open.length ? open : ageOf(activeRun(input, station.id === "sync" ? "sync" : "cascade")?.createdAt) };
  if (unread || input.evidence.off) return pr ? { value: "1+", sub: open } : { value: "?", unread: true };
  if (pr) return { value: "1", spoken: " open", sub: open };
  return { value: "0", tone: "ok", spoken: " open", sub: merged((station.id === "sync" ? upFork.syncMerged : upFork.merged)?.at) };
}

function doorCell(input: ViewInput, id: "template" | "release" | "dependabot" | "other", held: ForkMember | undefined): Omit<ServiceCell, "id" | "target"> {
  const { home } = input;
  const door = home.doors.find((entry) => entry.id === id);
  const { finished, pulls } = input.requests;
  const exact = input.evidence.off ? undefined : door?.count ?? (pulls.whole ? pulls.rows.filter(({ part }) => part === id).length : undefined);
  const count = exact ?? door?.prs.filter(({ url }) => !finished(url)).length ?? 0;
  const release = id === "release" ? home.releasePr : undefined;
  const partial = exact === undefined || (id === "release" && !release?.age && (release !== undefined || count > 0));
  if (held) return { value: capital(held.word), ...memberTone(held) };
  if (id === "template" && !(input.evidence.template && input.evidence.approvals)) return { value: "?", unread: true };
  if (id === "template" && input.templateRunning && !partial) return { value: "Running", tone: "work" };
  if (partial) {
    if (exact !== undefined && count > 0) return { value: String(count), spoken: " open" };
    return count > 0 ? { value: `${count}+`, spoken: " open" } : { value: "?", unread: true };
  }
  if (count === 0) return { value: "0", tone: "ok", spoken: " open" };
  return { value: String(count), spoken: " open", ...(release?.age ? { more: `· ${oneUnit(release.age)}` } : {}) };
}

function oneUnit(age: string): string {
  const days = /^(\d+)d (\d+)h$/.exec(age);
  return days ? `${Math.round((Number(days[1]) * 24 + Number(days[2])) / 24)}d` : age;
}

/** What was not read of the environment itself. */
export function environmentGap({ resetsNotRead, state }: ViewInput["fleet"]["environment"]): string | undefined {
  return resetsNotRead ? "the environment's resets" : state === "unread" ? "the environment's readiness" : undefined;
}

function environmentCell({ fork, fleet, environment }: ViewInput): ServiceCell {
  const { state, version, lanes, notRead } = fleet.environment;
  const base = { id: "environment", target: { kind: "place", id: "environment" } } as const;
  const gap = environmentGap(fleet.environment) ?? (notRead?.length ? `deployments on ${notRead.join(", ")}`
    : state === "ready" && (lanes === undefined || notRead === undefined) ? "the environment's use" : undefined);
  const marked = gap ? { ...base, gap } : base;
  if (state === "unread") return { ...marked, value: "?", unread: true };
  const versions: ServicePart[] = version ? [{ text: version }] : [];
  if (state === "maintenance") return { ...marked, value: "Maintenance", tone: "warn", sub: versions };
  const own = environment.status?.live?.find((lane) => lane.fork === fork);
  if (own) {
    const start = environment.borrows?.find(({ id }) => id === own.id)?.start;
    return { ...marked, value: "In use", tone: "work", sub: ageOf(start) };
  }
  if (lanes) return { ...marked, value: "Ready", ...(gap ? {} : { tone: "work" as const }), sub: [...versions, { text: `${lanes} busy` }] };
  if (!version || gap) return { ...marked, value: "Ready", ...(gap ? {} : { tone: "ok" as const }), sub: versions };
  return { ...marked, value: version, tone: "ok", sub: [{ text: "ready" }] };
}

const TABS = Object.freeze({ upstream: "upstream", sync: "pulls", integration: "pulls", main: "runs" } as const);

/** Today's flow for one fork: the word Forks shows for each cell, then which or when. */
export function serviceFlow(
  input: ViewInput, members: readonly ForkMember[], rows: readonly ServiceRow[],
  targets: ReadonlyMap<string, NonNullable<ServiceCell["target"]>>,
): ServiceCell[] {
  const { fork, home } = input;
  const ids = (row: Pick<ServiceRow, "id" | "ids">) => [row.id, ...(row.ids ?? [])];
  const membersAt = (id: CellId) => members.filter(({ id: own, member, line }) =>
    id === "main" ? own === `main:${fork}`
      : member && !line.rollout ? member.station === id : id === "template" && !!line.rollout);
  const memberAt = (id: CellId) => {
    const at = membersAt(id);
    return at.find(({ held }) => !held) ?? at[0];
  };
  const shown = new Set(rows.flatMap((row) => [...ids(row), ...(row.fold ?? []).flatMap((group) => group.rows.flatMap(ids))]));
  const rowAt = (id: CellId, attached: string | undefined) => {
    const row = [id === "main" ? `main:${fork}` : memberAt(id)?.id, attached].find((entry) => entry && shown.has(entry));
    return row ? { kind: "row" as const, id: row } : undefined;
  };
  const stations = home.stations.map((station): ServiceCell => {
    const { id } = station;
    const held = memberAt(id);
    const { sub, ...cell } = id === "main" ? mainCell(input, station, held)
      : id === "upstream" ? upstreamCell(input, station, held) : prCell(input, station, held);
    const counted = input.evidence.off && (id === "sync" || id === "integration");
    const unread = counted || station.notRead || station.state === "unread" || cell.unread || membersAt(id).some((entry) => entry.held);
    const quiet = cell.value === "0" && !cell.unread;
    const target = rowAt(id, station.row) ?? targets.get(`${id}:${cell.value}`) ??
      (quiet ? undefined : { kind: "tab" as const, id: cell.value === "Waiting" ? "upstream" as const : TABS[id] });
    return {
      id, ...cell, ...(sub?.length ? { sub } : {}),
      ...(unread ? { gap: unreadText(input, id, membersAt(id)) } : {}), ...(target ? { target } : {}),
    };
  });
  const doors = (["template", "release", "dependabot", "other"] as const).map((id): ServiceCell => {
    const door = home.doors.find((entry) => entry.id === id);
    const at = id === "template" ? membersAt(id) : [];
    const cell = doorCell(input, id, id === "template" ? memberAt(id) : undefined);
    const unread = input.evidence.off || door?.count == null || at.some(({ held }) => held) ||
      (id === "template" && !(input.evidence.template && input.evidence.approvals));
    const target = rowAt(id, door?.row) ?? targets.get(`${id}:${cell.value}`) ?? (cell.value === "0" ? undefined : { kind: "tab" as const, id: "pulls" as const });
    return {
      id, ...cell, ...(unread ? { gap: unreadText(input, id, at) } : {}), ...(target ? { target } : {}),
    };
  });
  const [main] = stations.filter(({ id }) => id === "main");
  return [...stations.filter(({ id }) => id !== "main"), ...doors, ...(main ? [main] : []), environmentCell(input)];
}

export type FlowEnvironment = Pick<Environment, "status" | "borrows">;
