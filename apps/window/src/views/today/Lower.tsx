// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TodayHistory, TodaySummary, ViewSnapshot } from "@spi-code/contracts";
import type { ReactNode } from "react";
import { type Destination, FORKS, navigate } from "../../app/navigation.js";
import { Icon, type IconName } from "../../components/icons/Icon.js";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { clockTime } from "../../time.js";
import { flowCells, forksWord } from "./fleet.js";
import {
  Ago,
  ForkName,
  lengthOf,
  PlaceLink,
  Relative,
  Row,
  Status,
  type StatusPair,
} from "./parts.js";

type Moving = TodaySummary["moving"][number];
type Today = Pick<ViewSnapshot, "briefing">;
type Services = ReadonlySet<string>;

export type LowerPlace = { label: string; destination: Destination };

export const LOWER_PLACES = {
  line: { label: "Forks", destination: FORKS },
  environment: { label: "Environment", destination: { kind: "environment" } },
  engineering: { label: "Template", destination: { kind: "engineering-system" } },
  upstream: { label: "Upstream", destination: { kind: "upstream" } },
  releases: { label: "Releases", destination: { kind: "releases" } },
  security: { label: "Security", destination: { kind: "security" } },
} satisfies Record<string, LowerPlace>;

type PlaceId = keyof typeof LOWER_PLACES;

const Place = ({ id }: { id: PlaceId }) => (
  <PlaceLink label={LOWER_PLACES[id].label} onOpen={() => navigate(LOWER_PLACES[id].destination)} />
);

/** "7", "7+" when some sources were not read, "?" when none was found and not all were read. */
export const figure = (n: number, partial: boolean): number | string =>
  partial ? (n ? `${n}+` : "?") : n;

/** "12 forks", "12+ forks" where the row may hold more. */
export const forksFigure = (n: number, partial: boolean) =>
  partial && n ? `${n}+ forks` : forksWord(n);

export type Job = {
  key: string;
  what: string;
  where: string;
  n: number;
  place: PlaceId;
  detail?: string | undefined;
  link?: Moving["link"] | undefined;
  age?: string | undefined;
  notRead: readonly string[];
};

const ICONS: Readonly<Record<string, IconName>> = {
  "Upstream sync": "upstream",
  "Sync PR": "syncPr",
  "Integration PR": "merge",
  "Template sync": "layers",
  "Environment lane": "server",
  Main: "branch",
};

const STATION_JOBS = {
  upstream: { what: "Upstream sync", place: "upstream" },
  sync: { what: "Sync PR", place: "line" },
  integration: { what: "Integration PR", place: "line" },
  main: { what: "Main", place: "line" },
} as const;

/** Every job the flow shows running, each once, whichever part of core's read names it. */
export function runningJobs({ briefing: { today, environment } }: Today): Job[] {
  const moving = (today?.moving ?? []).filter(({ at }) => at === undefined);
  const jobs: Job[] = [];
  const add = (job: Omit<Job, "n" | "notRead"> & Partial<Pick<Job, "n" | "notRead">>) => {
    if (jobs.some(({ what, where }) => what === job.what && where === job.where)) return;
    jobs.push({ n: 1, notRead: [], ...job });
  };
  for (const row of moving)
    if (row.fork)
      add({
        key: row.id,
        what: row.noun ?? row.what ?? row.label,
        where: row.fork,
        place: row.place,
        detail: row.detail,
        link: row.link,
        age: row.age,
        notRead: row.notRead ?? [],
      });
  const named = new Set(moving.map(({ station, fork }) => `${station}:${fork}`));
  for (const station of today?.fleet?.stations ?? [])
    for (const fork of station.inProgress) {
      const key = `${station.id}:${fork}`;
      if (!named.has(key)) add({ key, where: fork, ...STATION_JOBS[station.id] });
    }
  const lanes = new Set([
    ...(environment.status?.live ?? []).map(({ fork }) => fork),
    ...(moving.find(({ id }) => id === "lanes")?.names ?? []),
  ]);
  for (const fork of lanes)
    add({ key: `lane:${fork}`, what: "Environment lane", where: fork, place: "environment" });
  const unnamed = (today?.fleet?.environment.lanes ?? 0) - lanes.size;
  if (unnamed > 0)
    add({
      key: "lanes",
      what: "Environment lane",
      where: "Environment",
      place: "environment",
      n: unnamed,
    });
  for (const row of moving)
    if (row.id === "environment")
      add({
        key: row.id,
        what: row.noun ?? row.label,
        where: "Environment",
        place: "environment",
        detail: row.detail,
        link: row.link,
        age: row.age,
        notRead: row.notRead ?? [],
      });
  return jobs;
}

function JobRow({ job, services }: { job: Job; services: Services }) {
  const { notRead } = job;
  return (
    <Row
      data={{ "data-row": job.key }}
      icon={ICONS[job.what] ?? (job.place === "environment" ? "server" : "refresh")}
      tone="work"
      strong={services.has(job.where)}
      where={<ForkName fork={job.where} services={services} />}
      what={job.what}
      detail={job.detail}
      status={
        <Status
          pairs={[{ n: figure(job.n, notRead.length > 0), word: "running" }]}
          gap={notRead.length ? notRead.join("; ") : undefined}
          selection={{ kind: "item", id: job.key }}
        />
      }
      open={job.link ? <LinkPill link={job.link} /> : <Place id={job.place} />}
      when={<Ago age={job.age} />}
    />
  );
}

/** What is scheduled, in the flow's own words and with the flow's own gap. */
function ScheduledRow({ row, snapshot }: { row: Moving; snapshot: Today }) {
  const fleet = snapshot.briefing.today?.fleet;
  const sync = row.id === "sync";
  const cells = flowCells(snapshot);
  const cell = sync
    ? cells?.stations.find(({ id }) => id === "upstream")
    : cells?.doors.find(({ id }) => id === "template");
  const n = sync
    ? fleet?.stations.find(({ id }) => id === "upstream")?.behind?.length
    : fleet?.doors.find(({ id }) => id === "template")?.owed?.dispatch;
  const word = sync ? "behind" : "to dispatch";
  const gap =
    cell?.gap?.text ??
    (n === undefined
      ? sync
        ? "how far each fork is behind"
        : "what Template has to dispatch"
      : undefined);
  return (
    <Row
      data={{ "data-row": row.id }}
      icon={sync ? "upstream" : "layers"}
      where={
        fleet ? forksWord(fleet.forks.yours.length + fleet.forks.rest.forks.length) : "All forks"
      }
      what={row.noun ?? row.label}
      detail={row.detail}
      status={
        <Status
          pairs={[{ n: n === undefined ? "?" : figure(n, gap !== undefined), word }]}
          gap={gap}
          selection={cell?.gap?.selection ?? undefined}
        />
      }
      open={<Place id={row.place} />}
      when={row.at ? <Relative at={row.at} /> : null}
    />
  );
}

/** Every running job, then what is scheduled, soonest first. */
export function automationRows(
  snapshot: Today,
  services: Services,
): { rows: ReactNode[]; live: boolean } {
  const jobs = runningJobs(snapshot);
  const scheduled = (snapshot.briefing.today?.moving ?? []).filter(({ at }) => at !== undefined);
  return {
    live: jobs.length > 0,
    rows: [
      ...jobs.map((job) => <JobRow key={job.key} job={job} services={services} />),
      ...scheduled.map((row) => <ScheduledRow key={row.id} row={row} snapshot={snapshot} />),
    ],
  };
}

/** Outcomes of a job that ran; every other kind did not run, runs now or was not read. */
const RAN: Readonly<Record<string, string>> = {
  failed: "failed",
  done: "merged",
  occupied: "new",
  waiting: "to approve",
  empty: "unchanged",
  unknown: "unclear",
};
const RAN_ORDER = Object.keys(RAN);

export type Activity = {
  workflow: TodayHistory["rows"][number]["workflow"];
  where: string;
  pairs: StatusPair[];
  gap: string | undefined;
  selection: { kind: "gap"; id: string } | undefined;
  at: string | undefined;
};

export function activity({ briefing: { today } }: Today): Activity[] {
  return (today?.history.rows ?? []).flatMap((row) => {
    const ran = row.counts
      .filter(({ kind, count }) => kind in RAN && count > 0)
      .sort((a, b) => RAN_ORDER.indexOf(a.kind) - RAN_ORDER.indexOf(b.kind));
    if (!ran.length) return [];
    const unread = row.counts.find(({ kind }) => kind === "not-read")?.names ?? [];
    const partial = unread.length > 0 || row.notRead.length > 0;
    const gap = today?.fleet?.gaps?.find(
      ({ fork, parts }) => unread.includes(fork) && (parts as readonly string[]).includes("runs"),
    );
    return [
      {
        workflow: row.workflow,
        where: forksFigure(
          ran.reduce((sum, { count }) => sum + count, 0),
          partial,
        ),
        pairs: ran.map(({ kind, count, names, tone }) => ({
          n: figure(count, partial),
          word: RAN[kind] ?? kind,
          tone: tone === "ok" || tone === "bad" ? tone : undefined,
          title: names.join(", "),
        })),
        gap: !partial
          ? undefined
          : unread.length > 4
            ? `${row.label} on ${forksWord(unread.length)}`
            : unread.length
              ? `${row.label} on ${unread.join(", ")}`
              : row.notRead.join("; "),
        selection: gap && { kind: "gap", id: gap.id },
        at: row.at,
      },
    ];
  });
}

export function activityRows(snapshot: Today): ReactNode[] {
  return activity(snapshot).map(({ workflow, where, pairs, gap, selection, at }) => {
    const sync = workflow === "sync";
    return (
      <Row
        key={workflow}
        data={{ "data-row": `history:${workflow}` }}
        icon={sync ? "upstream" : "layers"}
        where={where}
        what={sync ? "Upstream sync" : "Template sync"}
        status={<Status pairs={pairs} gap={gap} selection={selection} />}
        open={<Place id={sync ? "upstream" : "engineering"} />}
        when={at ? <Relative at={at} /> : null}
      />
    );
  });
}

/** The read window's length and its words. */
export function windowWords(
  history: TodayHistory,
  readAt: string,
): { length: string; words: string } {
  const at = clockTime(history.from, { hint: false });
  const length = lengthOf(history.from, Date.parse(history.asOf ?? readAt));
  if (history.basis === "seen") return { length, words: `Since you last looked, ${at}` };
  if (history.basis === "history-short")
    return { length, words: `As far back as the runs read, ${at}` };
  if (history.asOf)
    return {
      length: "24h",
      words: `The 24 hours to ${clockTime(history.asOf, { hint: false })}`,
    };
  return { length: "24h", words: "The last 24 hours" };
}

export function ActivityWindow({ history, readAt }: { history: TodayHistory; readAt: string }) {
  const { length, words } = windowWords(history, readAt);
  return (
    <span
      className="yours-window today-tipped"
      role="note"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the window's words show on focus as on hover
      tabIndex={0}
      aria-label={`${length}. ${words}`}
      data-tip={words}
    >
      <Icon name="clock" size={13} />
      {length}
    </span>
  );
}
