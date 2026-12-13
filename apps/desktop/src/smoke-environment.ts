// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ProgramPrGate, type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";

export const SMOKE_TIME_ZONE = "America/Chicago";

export const ENVIRONMENT_LIVE = '.environment .env-status[data-state="in-use"] button';
export const ENVIRONMENT_BORROW = '.environment .popover[data-selection^="borrow~"]';
export const ENVIRONMENT_LINK = `${ENVIRONMENT_BORROW} [data-kind="deploy"]`;
export const ENVIRONMENT_ACTIVITY = ".environment .env-activity";
export const ENVIRONMENT_OVERLAP = `${ENVIRONMENT_ACTIVITY} button[data-mark="overlap"]`;
export const ENVIRONMENT_HOLD = `${ENVIRONMENT_ACTIVITY} button[data-mark="maintenance"]`;
export const ENVIRONMENT_RUN = ".environment .env-event[data-by-hand]";
export const ENVIRONMENT_WEEK = ".environment .env-range button:last-child";
export const ENVIRONMENT_YESTERDAY =
  '[...document.querySelectorAll(".environment .env-day-heading")].at(-2)';
export const ENVIRONMENT_BACK = ".environment .env-back";
export const ENVIRONMENT_REPOSITORY = ".today .place-tab-actions .env-repository-name";
export const ENVIRONMENT_VERSION = ".today .place-tab-actions .env-version";
export const ENVIRONMENT_NEXT = '.environment [data-lane="upgrade"] .env-next a';
const STACK_REPO = "Azure/osdu-spi-stack";
const STACK_ROWS = [`release:${STACK_REPO}`, `dependabot:${STACK_REPO}`];
export const ENVIRONMENT_HEAD = `(() => {
  const pill = document.querySelector(${JSON.stringify(ENVIRONMENT_REPOSITORY)});
  const version = document.querySelector(${JSON.stringify(ENVIRONMENT_VERSION)});
  const rows = [...document.querySelectorAll(".environment .today-table--own .yours-row[data-cause]")]
    .map((row) => row.dataset.row);
  return pill?.offsetWidth > 0 && pill.textContent.trim() === "osdu-spi-stack" &&
    version?.offsetWidth > 0 && /^v\\d/.test(version.textContent) &&
    JSON.stringify(rows) === ${JSON.stringify(JSON.stringify(STACK_ROWS))} &&
    !document.querySelector(".environment :is(details, .place-folded, .repository-facts-line, .scope-threads)");
})()`;
/** At 24 hours and 7 days the Upgrade lane names the next version and the release PR it waits on. */
export const ENVIRONMENT_UPGRADE_NEXT = `(() => {
  const next = document.querySelector(${JSON.stringify(ENVIRONMENT_NEXT)});
  return next?.offsetWidth > 0 && next.textContent.includes("v2.2.0 waits on PR #529") &&
    next.getAttribute("href") === "https://github.com/${STACK_REPO}/pull/529";
})()`;

/** Every day heading and fork pill ends at or before the now line. */
export const ENVIRONMENT_INSIDE_NOW = `(() => {
  const now = document.querySelector(".environment .env-now")?.getBoundingClientRect().right;
  const marks = [...document.querySelectorAll(".environment :is(.env-day-heading, .env-pill)")];
  return now !== undefined && marks.length > 0 &&
    marks.every((mark) => mark.getBoundingClientRect().right <= now + 0.5);
})()`;

const UPGRADE_LAST = '.environment [data-lane="upgrade"] .env-last';

/** The opened day before today reads Upgrade's last run as core sent it for that day. */
export function environmentYesterdayUpgrade(source: ViewSnapshot): string {
  const env = source.briefing.environment;
  const day = env.days?.at(-2)?.from;
  const last = env.lanes
    .find(({ id }) => id === "upgrade")
    ?.lasts?.find(({ from }) => from === day)?.text;
  if (!last) throw new Error("The Environment smoke scene needs an Upgrade run before yesterday");
  return `(() => {
  const text = document.querySelector(${JSON.stringify(UPGRADE_LAST)})?.textContent;
  return text === ${JSON.stringify(`\u2039 ${last}`)} || text;
})()`;
}

export function recordedChicagoSnapshot(fixturePath: string): ViewSnapshot {
  return ViewSnapshotSchema.parse(
    JSON.parse(
      readFileSync(join(dirname(fixturePath), "generated", "snapshot-1106-chicago.json"), "utf8"),
    ),
  );
}

export function smokeEnvironment(source: ViewSnapshot): ViewSnapshot {
  const body = structuredClone(source);
  const env = body.briefing.environment;
  const id = "indexer:smoke";
  const at = (minutesAgo: number) =>
    new Date(Date.parse(env.to) - minutesAgo * 60_000).toISOString();
  const start = at(81);
  const search = { start: at(105), end: at(45) };
  env.status = {
    state: "in-use",
    label: "In use",
    length: "1\u00a0h 21\u00a0min",
    live: [{ id, fork: "indexer" }],
  };
  env.borrows = [
    {
      id,
      fork: "indexer",
      branch: "release/upstream",
      result: "running",
      detail: `running · ${start} to now · 1\u00a0h 21\u00a0min`,
      homeLabel: "indexer home",
      start,
      links: [
        { kind: "run", label: "Run", url: "https://github.com/example/indexer/actions/runs/7" },
        {
          kind: "deploy",
          label: "Deployment",
          url: "https://github.com/example/indexer/deployments/spi-stack",
        },
      ],
    },
    {
      id: "search:smoke",
      fork: "search",
      ...search,
      result: "green",
      detail: `green · ${search.start} to ${search.end} · 1\u00a0h`,
      homeLabel: "search home",
      links: [],
    },
    ...(env.borrows ?? []),
  ];
  const result = env.lineParts?.findIndex((part) => typeof part !== "string") ?? -1;
  if (result < 0 || !env.lineParts)
    throw new Error("The Environment smoke scene needs a toned smoke result");
  env.lineParts = [...env.lineParts.slice(0, result), { text: "running", tone: "run" }];
  env.line = env.lineParts.map((part) => (typeof part === "string" ? part : part.text)).join("");
  // The recorded range ends in idle time. Put the synthetic borrows into that gap.
  const segments = env.activity?.segments;
  const last = segments?.at(-1);
  if (!segments || last?.kind !== "idle" || Date.parse(last.start) >= Date.parse(search.start))
    throw new Error("The Environment smoke scene needs an idle gap for the live borrows");
  last.end = search.start;
  segments.push(
    { kind: "borrowed", start: search.start, end: start, title: "search" },
    { kind: "overlap", start, end: search.end, title: "indexer × search" },
    { kind: "borrowed", start: search.end, end: env.to, title: "indexer" },
  );
  stackLanes(env);
  stackRows(body);
  return body;
}

/** osdu-spi-stack's own PRs as core homed them on 8 Dec: release PR #529, Dependabot #522 and #521. */
function stackRows(body: ViewSnapshot) {
  const causes = body.briefing.today?.causes;
  if (!causes) throw new Error("The Environment smoke scene needs Today's Backlog causes");
  const pull = (number: number, since: string, age: string, gate?: ProgramPrGate) => ({
    id: `https://github.com/${STACK_REPO}/pull/${number}`,
    url: `https://github.com/${STACK_REPO}/pull/${number}`,
    label: `PR #${number}`,
    age,
    count: 1,
    since,
    ...(gate ? { gate } : {}),
  });
  const own = { repository: STACK_REPO, home: "environment" as const, forkCount: 0 };
  causes.rows = [
    ...causes.rows.filter(({ home }) => home !== "environment"),
    {
      ...own,
      id: `release:${STACK_REPO}`,
      kind: "release",
      headline: "Release PRs",
      count: 1,
      age: "23m",
      detail: "chore: release 2.2.0",
      forks: [
        {
          fork: "osdu-spi-stack",
          group: "program",
          count: 1,
          objects: [
            pull(529, "2026-12-08T20:36:04Z", "23m", {
              state: "approved",
              text: "Approved",
            }),
          ],
        },
      ],
    },
    {
      ...own,
      id: `dependabot:${STACK_REPO}`,
      kind: "dependabot",
      headline: "Dependabot PRs",
      count: 2,
      age: "1d 8h",
      detail: "python-minor-patch group · gh-actions group",
      forks: [
        {
          fork: "osdu-spi-stack",
          group: "program",
          count: 2,
          objects: [
            pull(522, "2026-12-07T12:11:48Z", "1d 8h"),
            pull(521, "2026-12-07T12:09:00Z", "1d 8h"),
          ],
        },
      ],
    },
  ];
}

export const ENVIRONMENT_STACK = '.environment [data-lane="reset"] .env-last';

/** An overdue Reset, a waiting Upgrade and a by-hand smoke after a missed nightly. */
function stackLanes(env: ViewSnapshot["briefing"]["environment"]) {
  const to = Date.parse(env.to);
  const at = (hours: number) => new Date(to - hours * 3_600_000).toISOString();
  const refresh = env.lanes.findIndex(({ id }) => id === "refresh");
  const text = "Thu 22 Oct \u00b7 cancelled";
  const late = {
    text,
    parts: ["Thu 22 Oct \u00b7 ", { text: "cancelled", tone: "neutral" as const }],
    note: "15 days ago",
    late: true as const,
  };
  const days = (env.days ?? []).map(({ from }, index, all) => ({
    from,
    to: all[index + 1]?.from ?? env.to,
    text,
  }));
  const reset = {
    id: "reset",
    label: "Reset",
    events: [],
    cadence: "by hand, weekly",
    last: late,
    lasts: [
      { from: env.from, to: env.to, ...late },
      ...days.map((day) => (day.to === env.to ? { ...day, ...late } : day)),
    ],
  } satisfies ViewSnapshot["briefing"]["environment"]["lanes"][number];
  const existing = env.lanes.findIndex(({ id }) => id === "reset");
  if (existing >= 0) env.lanes.splice(existing, 1, reset);
  else env.lanes.splice(refresh + 1, 0, reset);
  const upgrade = env.lanes.find(({ id }) => id === "upgrade");
  if (!upgrade?.last) throw new Error("The Environment smoke scene needs an empty Upgrade lane");
  const note = "v0.35.4 not adopted";
  upgrade.last.note = note;
  for (const last of upgrade.lasts ?? []) if (last.to === env.to) last.note = note;
  upgrade.next = {
    version: "2.2.0",
    pr: { number: 529, url: `https://github.com/${STACK_REPO}/pull/529` },
    text: "v2.2.0 waits on PR #529",
  };
  const smoke = env.lanes.find(({ id }) => id === "smoke");
  if (!smoke) return;
  smoke.missed = [at(20)];
  smoke.events.push({
    id: "smoke-by-hand",
    start: at(3),
    end: at(2.5),
    state: "ok",
    label: "smoke",
    detail: "green in 30 min",
    byHand: true,
    trigger: "by hand",
    meaning: "A smoke run on a fresh cluster went green.",
  });
}
