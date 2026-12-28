// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CanWaitCauses, TodayFleet, TodayGap } from "@spi-code/contracts";
import type { ServiceHome } from "@spi-code/contracts";
import type { ReadRecord } from "../evidence/index.js";
import type { ForkDeployments } from "../model/index.js";
import type { RolloutModel } from "../model/rollout.js";
import { resetsHideReady, type StackModel } from "../model/stack.js";
import type { TemplateModel } from "../model/template.js";
import type { UpFork } from "../model/upstream.js";
import { templateReads } from "../readings/engineering.js";
import type { Environment } from "./index.js";
import type { forkReads } from "./service-home.js";
import type { TodayLine } from "./lines.js";
import { classifyRolloutForks } from "./rollout.js";
import { short } from "../util.js";

type ForkHome = { service: string; home?: ServiceHome | undefined };
export type FleetReads = {
  upstream: readonly Pick<UpFork, "service" | "behind">[];
  deployments: readonly Pick<ForkDeployments, "fork" | "read">[];
  /** Per fork, whether each source its stations stand on was read. */
  sources: readonly ({ service: string } & ReturnType<typeof forkReads>)[];
  rollout?: RolloutModel | undefined;
  template?: Pick<TemplateModel, "head" | "rows"> | undefined;
  /** The template area's records; without a rollout, coverage is read only when they prove it. */
  templateReads?: readonly ReadRecord[] | undefined;
  stack?: Pick<StackModel, "deployable" | "inflight" | "resetsUnread"> | undefined;
};
const STATIONS = Object.freeze(["upstream", "sync", "integration", "main"] as const satisfies readonly TodayFleet["stations"][number]["id"][]);
const DOORS = Object.freeze(["template", "release", "dependabot", "other"] as const satisfies readonly TodayFleet["doors"][number]["id"][]);

function stationFigures(homes: readonly ForkHome[], { upstream, sources }: FleetReads): TodayFleet["stations"] {
  const off = sources.filter((source) => source.off);
  return STATIONS.map((id) => {
    const readings = homes.map(({ service, home }) => ({
      service,
      station: home?.stations.find((station) => station.id === id),
    }));
    const stopped = readings.filter(({ station }) => station?.state === "stopped").map(({ service }) => service);
    const forks = id === "upstream" ? stopped : readings.filter(({ station }) =>
      id === "main" ? station?.state === "green" : station?.pr !== undefined,
    ).map(({ service }) => service);
    const cascadeWait = (state: "waiting-on-person" | "waiting-on-clock") =>
      readings.filter(({ station }) =>
        station?.state === state && !station.pr && station.nextAt,
      ).map(({ service }) => service);
    const notRead = readings.filter(({ service, station }) =>
      !station || station.state === "unread" || station.notRead ||
        (STANDS_ON[id].includes("pulls") && off.some((source) => source.service === service)),
    ).map(({ service }) => service);
    const held = (service: string) => off.some((source) => source.service === service && source.upstream && source.runs);
    const behind = id === "upstream"
      ? readings.filter(({ service }) => (!notRead.includes(service) || held(service)) &&
        (upstream.find((fork) => fork.service === service)?.behind ?? 0) > 0).map(({ service }) => service)
      : undefined;
    return {
      id, count: forks.length, forks, stopped,
      red: readings.filter(({ station }) => station?.state === "stopped" && station.pr).map(({ service }) => service),
      inProgress: readings.filter(({ station }) => station?.state === "in-progress").map(({ service }) => service),
      waitingOnPerson: id === "integration" ? cascadeWait("waiting-on-person") : [],
      waitingOnClock: id === "integration" ? cascadeWait("waiting-on-clock") : [],
      notRead,
      ...(behind ? { behind } : {}),
    };
  });
}

const and = (words: readonly string[]) =>
  words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : (words[0] ?? "");

type Source = "upstream" | "pulls" | "runs";
const SOURCE_NAMES: Readonly<Record<Source, string>> = Object.freeze({ upstream: "upstream", pulls: "pull requests", runs: "runs" });
type FigureId = TodayFleet["stations"][number]["id"] | TodayFleet["doors"][number]["id"];
const FIGURE_NAMES = Object.freeze({
  upstream: "Upstream", sync: "Sync PR", integration: "Integration", main: "Main",
  template: "Template PRs", release: "Release PRs", dependabot: "Dependabot PRs", other: "Other PRs",
} as const satisfies Readonly<Record<FigureId, string>>);
// The sources a station's or door's reading stands on; a gap no failed source explains names the figure.
const STANDS_ON: Readonly<Record<FigureId, readonly Source[]>> = Object.freeze({
  upstream: ["upstream", "pulls", "runs"], sync: ["pulls", "runs"], integration: ["pulls", "runs"], main: ["runs"],
  template: ["pulls"], release: ["pulls"], dependabot: ["pulls"], other: ["pulls"],
});

/** One gap per fork for what the flow did not read, with its name and parts in fleet order. */
function notReadGaps(
  forks: readonly string[],
  stations: TodayFleet["stations"],
  doors: TodayFleet["doors"],
  sources: FleetReads["sources"],
  deployments: readonly string[],
): TodayGap[] {
  return [...new Set([...forks, ...deployments])].flatMap((fork) => {
    const read = sources.find(({ service }) => service === fork);
    const failed = forks.includes(fork) && read
      ? (Object.keys(SOURCE_NAMES) as Source[]).filter((source) => !read[source] || (source === "pulls" && read.off))
      : [];
    const unexplained = [...stations, ...doors]
      .filter(({ id, notRead }) => notRead.includes(fork) && !STANDS_ON[id].some((source) => failed.includes(source)))
      .map(({ id }) => FIGURE_NAMES[id]);
    const gapParts: TodayGap["parts"] = [
      ...failed,
      ...unexplained,
      ...(deployments.includes(fork) ? (["deployment"] as const) : []),
    ];
    const nouns = [
      ...failed.map((source) => SOURCE_NAMES[source]),
      ...unexplained,
      ...(deployments.includes(fork) ? ["deployment"] : []),
    ];
    return nouns.length
      ? [{ id: fork, fork, parts: gapParts, text: `${fork}'s ${and(nouns)}` }]
      : [];
  });
}

function doorFigures(homes: readonly ForkHome[], sources: FleetReads["sources"]): TodayFleet["doors"] {
  return DOORS.map((id) => {
    const readings = homes.map(({ service, home }) => ({
      service,
      door: home?.doors.find((door) => door.id === id),
    }));
    const known = readings.map(({ service, door }) => ({ service, count: door?.count ?? door?.prs.length ?? 0 }));
    return {
      id,
      count: known.reduce((sum, entry) => sum + entry.count, 0),
      forks: known.filter(({ count }) => count > 0).map(({ service }) => service),
      notRead: readings.filter(({ service, door }) =>
        door?.count == null || sources.some((source) => source.service === service && source.off)).map(({ service }) => service),
    };
  });
}

export function todayFleet(
  homes: readonly ForkHome[],
  environment: Environment,
  nextSyncAt: string | undefined,
  causes: CanWaitCauses,
  lines: readonly TodayLine[],
  reads: FleetReads,
): TodayFleet {
  const stations = stationFigures(homes, reads);
  const templateHeld = lines.some(({ members }) => members.some(({ station }) => station === "template"));
  const states = reads.rollout ? classifyRolloutForks(reads.rollout).map(({ state }) => state) : undefined;
  const templateRows = reads.template?.rows ?? [];
  const compared = templateReads("template", reads.templateReads, templateRows);
  const templateRead =
    compared.made && !compared.failed && !compared.cut &&
    templateRows.every((row) => row.behind !== undefined);
  const coverage = states?.length
      ? {
          target: short(reads.rollout?.target.sha ?? ""),
          merged: states.filter((state) => state === "merged").length,
          checking: states.filter((state) => state === "checking").length,
          of: states.length,
          read: states.every((state) => state !== "not-read"),
          complete:
            states.every((state) => state === "merged") &&
            reads.rollout?.forks.every((fork) => !fork.pr) === true,
        }
    : reads.template?.head && templateRows.length
      ? {
          target: short(reads.template.head.sha),
          merged: templateRows.filter((row) => row.behind === 0).length,
          checking: templateRows.filter((row) => row.behind !== 0 && row.pr).length,
          of: templateRows.length,
          read: templateRead,
          complete: templateRead && templateRows.every((row) => row.behind === 0 && !row.pr),
        }
      : undefined;
  const owed = states
    ? {
        dispatch: states.filter((state) => state === "to-dispatch").length,
        review: states.filter((state) => state === "to-review").length,
      }
    : coverage?.read ? { dispatch: 0, review: 0 } : undefined;
  const doors = doorFigures(homes, reads.sources).map((figure) => {
    const door =
      figure.id === "template" && (owed || coverage)
        ? { ...figure, ...(owed ? { owed } : {}), ...(coverage ? { coverage } : {}) }
        : figure;
    if (door.id === "template" && (door.count || templateHeld))
      return { ...door, target: { kind: "station", station: "template" } as const };
    if (!door.count) return door;
    // Causes are already ordered by descending breadth within the cross-fork rows.
    const cause = causes.rows.find(({ kind, forkCount, repository }) =>
      kind === door.id && !repository && (kind !== "other" || forkCount > 0));
    return cause ? { ...door, target: { kind: "cause", row: cause.id } as const } : door;
  });
  const sortedBy = ({ home }: ForkHome) => home?.forks ?? home?.mark.kind;
  const yours = homes.filter((fork) => sortedBy(fork) === "count");
  const rest = homes.filter((fork) => sortedBy(fork) !== "count");
  const stopped = new Set(stations.flatMap((station) => station.stopped));
  const version = environment.facts.find(({ label }) => label === "Running")?.figure;
  const unread = reads.deployments.filter(({ read }) => read === "unread").map(({ fork }) => fork);
  const gaps = notReadGaps(
    homes.map(({ service }) => service),
    stations,
    doors,
    reads.sources,
    unread,
  );
  const status = environment.status;
  const putOff = reads.sources.filter(({ off }) => off).map(({ service }) => service);
  const lanes = status?.state === "in-use" ? status.live?.length
    : status?.state === "idle" ? 0 : undefined;
  return {
    stations, doors, nextSyncAt,
    environment: {
      state: environment.deployable === "yes" ? "ready" :
        environment.deployable === "no" ? "maintenance" : "unread",
      ...(version && version !== "?" ? { version } : {}),
      ...(lanes !== undefined ? { lanes } : {}),
      notRead: unread,
      ...(reads.stack &&
      (resetsHideReady(reads.stack) ||
        (environment.deployable === "no" && reads.stack.resetsUnread && !reads.stack.inflight))
        ? { resetsNotRead: true as const }
        : {}),
    },
    notRead: gaps.map(({ text }) => text),
    gaps,
    ...(putOff.length ? { putOff } : {}),
    forks: {
      yours: yours.map(({ service }) => service),
      stopped: homes.filter(({ service }) => stopped.has(service)).map(({ service }) => service),
      rest: {
        forks: rest.map(({ service }) => service),
        stations: stationFigures(rest, reads),
        doors: doorFigures(rest, reads.sources),
      },
    },
  };
}
