// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RunFact } from "../../facts.js";
import { failedChecks } from "../../model/checks.js";
import type { FormingEntry } from "../../model/releases.js";
import { SUMMARY_JOB } from "../../model/rerun-rule.js";
import { plainText } from "../../readings/index.js";
import type { ServiceRow, ServiceSection } from "@spi-code/contracts";
import type { ViewInput } from "./index.js";
import type { TabSection } from "./request-rows.js";

type State = NonNullable<ServiceRow["states"]>[number];
type Card = NonNullable<ServiceRow["hover"]>;
type Where = ServiceSection["id"] | "can-wait";

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
/** A reason as a line of its own; a package or a file name keeps its case. */
const sentence = (reason: string) => {
  const text = plainText(reason).replace(/^(the .+ suites?)$/, "$1 failed");
  return /^[a-z]+ /.test(text) ? capital(text) : text;
};
const NOT_READ = "Cause not read";
/** The failed job is known; its log may have been read and held no reason. */
const NO_REASON = "Cause not known";
const LATEST = Object.freeze<State>({ text: "Latest", tone: "ok", mark: "tick" });
/** Counts of none that are good, and the one word that says so. */
const NONE: ReadonlySet<string> = new Set(["behind", "to dispatch"]);
const FAILED: ReadonlySet<string> = new Set(["failing", "failed"]);

function stateOf(word: string, where: Where, held: boolean): State {
  if (FAILED.has(word)) return { text: capital(word), tone: held || where === "can-wait" ? "quiet" : "bad", mark: "cross" };
  if (word === "running") return { text: "Running", tone: held ? "quiet" : "work", mark: "run" };
  const text = capital(word === "to do" ? word : word.replace(/^to /, ""));
  if (held || where === "can-wait" || where === "moving") return { text, tone: "quiet" };
  if (where === "blocked") return { text, tone: "bad" };
  return { text, tone: word.startsWith("to ") ? "line" : "warn" };
}

/** Status in words when every count is one, or none of what is good at none; a count not fully read stays a count. */
function statesOf({ status, held }: ServiceRow, where: Where): State[] | undefined {
  const states = status.flatMap(({ count: { n, atLeast }, word }): State[] => {
    if (atLeast) return [];
    if (n === 0 && NONE.has(word)) return [held ? { ...LATEST, tone: "quiet" } : LATEST];
    return n === 1 && word !== "behind" ? [stateOf(word, where, !!held)] : [];
  });
  return states.length && states.length === status.length ? states : undefined;
}

const said = (row: ServiceRow, where: Where): Pick<ServiceRow, "states"> => {
  const states = statesOf(row, where);
  return states ? { states } : {};
};

/** Why a pull request's checks failed, when a job's own error was read; a posted status says only that it failed. */
function failureOf({ home, line }: ViewInput, row: ServiceRow): Card | undefined {
  const pull = line.prs.find(({ pr }) => pr.url === row.link?.url);
  if (!pull || !row.status.some(({ word }) => FAILED.has(word))) return undefined;
  const read = home.overview.find(({ id }) => id === row.id)?.failure;
  const at = read?.path.replaceAll(" › ", " · ");
  if (read?.reason) return { lead: sentence(read.reason), ...(at ? { note: at } : {}) };
  const posted = new Set(failedChecks(pull.pr).filter((check) => check.posted).map(({ name }) => name));
  const own = pull.failures.find(({ check, reason, hidden }) => reason && !hidden && check !== SUMMARY_JOB && !posted.has(check));
  if (own?.reason) return { lead: sentence(own.reason), note: [own.check, own.step].filter(Boolean).join(" · ") };
  return at ? { lead: NO_REASON, note: at } : { lead: NOT_READ };
}

/** A row's groups without their links: Open holds the one link out. */
const groupsOf = ({ groups = [] }: ServiceRow): NonNullable<Card["groups"]> =>
  groups.map(({ label, items }) => ({
    ...(label ? { label } : {}),
    lines: items.map(({ lead, title, detail }) => ({
      text: [lead, title].filter(Boolean).join(" · "), ...(detail ? { note: detail } : {}),
    })),
  }));

/** A Blocked or To do row: its Status in words, and its next move or its cause on hover. */
export function needRow(input: ViewInput, where: Where, row: ServiceRow): ServiceRow {
  const failure = failureOf(input, row);
  const steps = input.home.overview.find(({ id }) => id === row.id)?.steps ?? [];
  const next = row.next ?? steps[0];
  const generic = failure && failure.lead !== NOT_READ && failure.lead !== NO_REASON && /^Open the failed (job|check)\b/.test(next ?? "");
  const groups = groupsOf(row);
  const card: Card = {
    ...(failure ?? (next ? { lead: plainText(next) } : {})),
    ...(groups.length || (failure && next && !generic)
      ? { groups: [...(failure && next && !generic ? [{ lines: [{ text: plainText(next) }] }] : []), ...groups] } : {}),
  };
  return { ...row, ...said(row, where), ...(card.lead || card.groups ? { hover: card } : {}) };
}

const PASSED: ReadonlySet<string> = new Set(["success"]);
const FAILURES: ReadonlySet<string> = new Set(["failure", "timed_out", "startup_failure"]);

function resultOf({ id, attempt, conclusion }: RunFact, empty: ReadonlySet<string>): Pick<NonNullable<ServiceRow["last"]>, "text" | "tone"> {
  if (FAILURES.has(conclusion ?? "")) return { text: "failed", tone: "bad" };
  if (conclusion === "action_required") return { text: "waiting for approval" };
  if (!PASSED.has(conclusion ?? "")) return { text: "effect unknown" };
  return empty.has(`${id}#${attempt}`) ? { text: "nothing new" } : { text: "passed", tone: "ok" };
}

/** How a scheduled workflow's newest run ended; none while a re-run hides how its first attempt did. */
function lastOf({ fork, runs, sources }: ViewInput, kind: "sync" | "template", empty: ReadonlySet<string>): ServiceRow["last"] {
  if (!sources.runs || !runs) return { text: "last run not read", gap: `${fork}'s runs` };
  const newest = [...runs[kind]].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  if (newest[0] && newest[0].status !== "completed" && newest[0].attempt > 1) return undefined;
  const run = newest.find(({ status }) => status === "completed");
  return run && { ...resultOf(run, empty), ...(run.updatedAt ? { at: run.updatedAt } : {}) };
}

/** An Automation row; a scheduled sync says how its last run ended. */
export function movingRow(input: ViewInput, row: ServiceRow, empty: ReadonlySet<string>): ServiceRow {
  const [, kind] = /^automation:(sync|template):/.exec(row.id) ?? [];
  const last = kind === "sync" || kind === "template" ? lastOf(input, kind, empty) : undefined;
  return { ...row, ...said(row, "moving"), ...(last ? { last } : {}) };
}

const KINDS = Object.freeze({
  breaking: "Breaking changes", security: "Security", new: "Features", fixed: "Fixes", improved: "Improvements", other: "Upkeep",
} satisfies Record<FormingEntry["kind"], string>);
const RELEASE_LINES = 8;

/** What a release PR would release, from its notes; none when they were not read. */
function releaseCard({ forming: all, fork }: ViewInput, row: ServiceRow): Card | undefined {
  const forming = all?.prs.find((entry) =>
    entry.kind === "service" && entry.service === fork && row.link?.label === `PR #${entry.pr.number}`);
  if (forming?.state !== "read" || !forming.entries.length) return undefined;
  const lines = Object.entries(KINDS).flatMap(([kind, label]) => {
    const counts = new Map<string, number>();
    for (const entry of forming.entries) {
      if (entry.kind !== kind) continue;
      const title = capital(plainText(entry.title));
      counts.set(title, (counts.get(title) ?? 0) + 1);
    }
    return [...counts].map(([text, n]) => ({ label, line: { text, ...(n > 1 ? { note: `×${n}` } : {}) } }));
  });
  const shown = lines.slice(0, RELEASE_LINES);
  const groups = [...new Set(shown.map(({ label }) => label))].map((label) => ({
    label, lines: shown.filter((entry) => entry.label === label).map(({ line }) => line),
  }));
  const more = lines.length - shown.length;
  return {
    lead: `What ${row.what} would release`,
    groups: [...groups, ...(more ? [{ lines: [{ text: `and ${more} more` }] }] : [])],
  };
}

/** A Backlog row, or one whose checks run: a lone request's own word, and what a release would hold. */
export function backlogRow(input: ViewInput, row: ServiceRow): ServiceRow {
  const release = row.icon === "tag" ? releaseCard(input, row) : undefined;
  return {
    ...row, ...(row.fold || row.states ? {} : said(row, "can-wait")),
    ...(release ? { hover: release } : {}),
  };
}

/** What a sync would have to do, said whole: "Rule" alone would not say whose. */
const WHOLE: ReadonlySet<string> = new Set(["to rule", "to upgrade", "to adapt"]);
const SECTIONS: ReadonlySet<string> = new Set(["blocked", "waiting", "moving"] satisfies ServiceSection["id"][]);
const isSection = (id: string): id is ServiceSection["id"] => SECTIONS.has(id);

/** A row of another tab with its Status in Overview's words; a fold and a kept sync keep their number. */
function tabRow(row: ServiceRow, where: Where): ServiceRow {
  if (row.fold || row.states || (row.held && row.status.some(({ word }) => word === "synced"))) return row;
  const states = statesOf(row, where)?.map((state, at): State => {
    const { word = "", tone } = row.status[at] ?? {};
    return {
      ...state, ...(WHOLE.has(word) ? { text: capital(word) } : {}), ...(tone === "ok" && !row.held ? { tone } : {}),
    };
  });
  return states ? { ...row, states } : row;
}

/** A tab's section with each row's Status in words. */
export function inWords(section: TabSection): TabSection {
  const say = (row: ServiceRow) => tabRow(row, isSection(section.id) ? section.id : "can-wait");
  return {
    ...section, rows: section.rows.map(say),
    ...(section.held ? { held: section.held.map((group) => ({ ...group, rows: group.rows.map(say) })) } : {}),
  };
}
