// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TodayFleet, TodayHistory, TodaySummary, ViewSnapshot } from "@spi-code/contracts";
import type { ReactNode } from "react";
import { type Destination, type EvidenceSelection, FORKS, navigate } from "../../app/navigation.js";
import { gapNames } from "../../components/evidence/today-gaps.js";
import { Icon, type IconName } from "../../components/icons/Icon.js";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { clockTime } from "../../time.js";
import { environmentGap, flowCells, forksWord, gapSelection } from "./fleet.js";
import { Ago, Due, ForkName, PlaceLink, Relative, Row, Status, type StatusPair } from "./parts.js";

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
  gap?: { text: string; selection: EvidenceSelection | null } | undefined;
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

type JobFigure = TodayFleet["stations"][number]["id"] | "template" | "environment";

const JOB_FIGURES: Readonly<Record<string, JobFigure>> = {
  "Upstream sync": "upstream",
  "Sync PR": "sync",
  "Integration PR": "integration",
  Main: "main",
  "Template sync": "template",
  "Environment lane": "environment",
};

const ENVIRONMENT = "Environment";

/** What was not read of a running job: its figure on its fork, or what core could not read of its row. */
function jobGap(
  fleet: TodayFleet | undefined,
  id: JobFigure | undefined,
  where: string,
  notRead: readonly string[],
): Job["gap"] {
  const forkGap = fleet?.gaps?.find(({ fork }) => fork === where);
  const selection: EvidenceSelection | null =
    (fleet && id ? gapSelection(fleet, id, [where]) : null) ??
    (forkGap ? { kind: "gap", id: forkGap.id } : null);
  if (fleet && id === "environment") {
    if (where === ENVIRONMENT) return environmentGap(fleet);
    if (fleet.environment.notRead?.includes(where))
      return { text: `${where}'s deployment`, selection };
  }
  const figure = [...(fleet?.stations ?? []), ...(fleet?.doors ?? [])].find(
    (entry) => entry.id === id,
  );
  if (figure?.notRead.includes(where)) return { text: gapNames(figure.id, [where]), selection };
  return notRead.length ? { text: notRead.join("; "), selection } : undefined;
}

/** Every job the flow shows running, each once, whichever part of core's read names it. */
export function runningJobs({ briefing: { today, environment } }: Today): Job[] {
  const moving = (today?.moving ?? []).filter(({ at }) => at === undefined);
  const jobs: Job[] = [];
  const add = ({
    figure: id,
    notRead = [],
    ...job
  }: Omit<Job, "n" | "gap"> & {
    n?: number;
    figure?: JobFigure | undefined;
    notRead?: readonly string[] | undefined;
  }) => {
    if (jobs.some(({ what, where }) => what === job.what && where === job.where)) return;
    jobs.push({ n: 1, ...job, gap: jobGap(today?.fleet, id, job.where, notRead) });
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
        figure: row.station ?? JOB_FIGURES[row.noun ?? ""],
        notRead: row.notRead,
      });
  const named = new Set(moving.map(({ station, fork }) => `${station}:${fork}`));
  for (const station of today?.fleet?.stations ?? [])
    for (const fork of station.inProgress) {
      const key = `${station.id}:${fork}`;
      if (!named.has(key))
        add({ key, where: fork, figure: station.id, ...STATION_JOBS[station.id] });
    }
  const lanes = new Set([
    ...(environment.status?.live ?? []).map(({ fork }) => fork),
    ...(moving.find(({ id }) => id === "lanes")?.names ?? []),
  ]);
  for (const fork of lanes)
    add({
      key: `lane:${fork}`,
      what: "Environment lane",
      where: fork,
      place: "environment",
      figure: "environment",
    });
  const unnamed = (today?.fleet?.environment.lanes ?? 0) - lanes.size;
  if (unnamed > 0)
    add({
      key: "lanes",
      what: "Environment lane",
      where: ENVIRONMENT,
      place: "environment",
      figure: "environment",
      n: unnamed,
    });
  for (const row of moving)
    if (row.id === "environment")
      add({
        key: row.id,
        what: row.noun ?? row.label,
        where: ENVIRONMENT,
        place: "environment",
        detail: row.detail,
        link: row.link,
        age: row.age,
        notRead: row.notRead,
      });
  return jobs;
}

function JobRow({ job, services }: { job: Job; services: Services }) {
  const { gap } = job;
  return (
    <Row
      data={{ "data-row": job.key }}
      icon={ICONS[job.what] ?? (job.place === "environment" ? "server" : "refresh")}
      tone="work"
      strong={services.has(job.where)}
      where={<ForkName fork={job.where} services={services} />}
      what={job.what}
      detail={job.detail}
      status={<Status pairs={[{ n: figure(job.n, gap !== undefined), word: "running" }]} />}
      gap={gap && { what: gap.text, selection: gap.selection }}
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
  const template = snapshot.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  const nextSync = template?.kind === "rollout" ? template.projection?.nextSync : undefined;
  const proof = !sync && row.at && nextSync?.proof?.at === row.at ? nextSync.proof : undefined;
  const n = sync
    ? fleet?.stations.find(({ id }) => id === "upstream")?.behind?.length
    : proof?.proved;
  const word = sync ? "behind" : "to dispatch";
  const templatePartial = proof?.coverage.state !== "complete";
  const gap = sync
    ? (cell?.gap?.text ?? (n === undefined ? "how far each fork is behind" : undefined))
    : proof && !templatePartial
      ? undefined
      : (proof?.coverage.reason ?? "next sync not read");
  const all = fleet && fleet.forks.yours.length + fleet.forks.rest.forks.length;
  const forks = sync ? row.count : all;
  return (
    <Row
      data={{ "data-row": row.id }}
      icon={sync ? "upstream" : "layers"}
      where={forks === undefined ? "All forks" : forksWord(forks)}
      what={row.noun ?? row.label}
      detail={row.detail}
      status={
        <Status
          pairs={[
            {
              n: n === undefined ? "?" : figure(n, sync ? gap !== undefined : templatePartial),
              word,
            },
          ]}
        />
      }
      gap={
        gap
          ? {
              what: gap,
              selection: sync ? cell?.gap?.selection : null,
              linked: sync,
            }
          : undefined
      }
      open={<Place id={row.place} />}
      when={
        row.at ? (
          proof?.deadline ? (
            <Due at={row.at} tone="warn" reason={proof.deadline} />
          ) : (
            <Relative at={row.at} />
          )
        ) : null
      }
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
    const notRead = row.counts.find(({ kind }) => kind === "not-read");
    const unread = notRead?.names ?? [];
    const count = Math.max(notRead?.count ?? 0, unread.length);
    const partial = count > 0 || row.notRead.length > 0;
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
          : count > 4 || count > unread.length
            ? `${row.label} on ${forksWord(count)}`
            : count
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
        status={<Status pairs={pairs} />}
        gap={gap ? { what: gap, selection } : undefined}
        open={<Place id={sync ? "upstream" : "engineering"} />}
        when={at ? <Relative at={at} /> : null}
      />
    );
  });
}

/** A window's length in one unit; the seconds a sweep takes do not turn 24 hours into 23. */
function windowLength(from: string, to: number): { length: string; words: string } {
  const minutes = Math.max(1, Math.round((to - Date.parse(from)) / 60_000));
  const hours = Math.floor(minutes / 60);
  const [n, unit] =
    minutes < 60
      ? ([minutes, "minute"] as const)
      : hours < 48
        ? ([hours, "hour"] as const)
        : ([Math.floor(hours / 24), "day"] as const);
  return { length: `${n}${unit.charAt(0)}`, words: n === 1 ? unit : `${n} ${unit}s` };
}

/** The read window's length, from its own start to its own end, and its words. */
export function windowWords(
  history: TodayHistory,
  readAt: string,
): { length: string; words: string } {
  const { basis, from, asOf } = history;
  const at = clockTime(from, { hint: false });
  const { length, words } = windowLength(from, Date.parse(asOf ?? readAt));
  const end = asOf ? clockTime(asOf, { hint: false }) : undefined;
  if (basis === "seen")
    return { length, words: `Since you last looked, ${at}${end ? ` to ${end}` : ""}` };
  if (basis === "history-short")
    return { length, words: `As far back as the runs read, ${at}${end ? ` to ${end}` : ""}` };
  return { length, words: end ? `The ${words} to ${end}` : `The last ${words}` };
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
