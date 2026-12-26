// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type AreaName, type TodayLine, todayCounts, type ViewSnapshot } from "@spi-code/contracts";
import type { TodayFilter, TodayTab } from "../../app/navigation.js";
import { caveatAreas, tabGaps } from "../../components/evidence/today-gaps.js";
import { type FigureId, filterLines } from "./fleet.js";

type PresentedCount = { n: number; atLeast: boolean };

type CountSection = TodayLine["section"];
type Hides = Readonly<Record<CountSection, readonly (TodayFilter | "elsewhere")[]>>;

// The rows an unread source can hide, by the station that holds them; "elsewhere" is on none.
// Read from MEMBER_STATION in core's brief/lines.ts and the rungs and facts in model/queue.ts.
const AREA_HIDES: Readonly<Record<AreaName, Hides>> = {
  fleet: {
    blocked: ["upstream", "sync", "integration", "main", "template", "elsewhere"],
    waiting: ["upstream", "sync", "integration", "template", "elsewhere"],
  },
  github: {
    blocked: ["upstream", "sync", "integration", "template"],
    waiting: ["sync", "integration", "template", "elsewhere"],
  },
  runs: {
    blocked: ["upstream", "main", "template"],
    waiting: ["integration", "template"],
  },
  approvals: { blocked: [], waiting: ["elsewhere"] },
  lifecycle: {
    blocked: ["sync", "integration", "elsewhere"],
    waiting: ["sync", "integration"],
  },
  details: {
    blocked: ["sync", "integration"],
    waiting: ["integration", "template", "elsewhere"],
  },
  upstream: { blocked: ["upstream"], waiting: ["upstream"] },
  radar: { blocked: [], waiting: ["upstream", "elsewhere"] },
  template: { blocked: ["template"], waiting: ["template", "elsewhere"] },
  auth: { blocked: [], waiting: [] },
  security: { blocked: [], waiting: ["elsewhere"] },
};

const FIGURE_HIDES: Readonly<Record<FigureId, Hides>> = {
  upstream: { blocked: ["upstream"], waiting: ["upstream"] },
  sync: { blocked: ["sync"], waiting: ["sync"] },
  integration: { blocked: ["integration"], waiting: ["integration"] },
  main: { blocked: ["main"], waiting: [] },
  template: { blocked: ["template"], waiting: ["template"] },
  release: { blocked: [], waiting: ["elsewhere"] },
  dependabot: { blocked: [], waiting: ["elsewhere"] },
  other: { blocked: [], waiting: ["elsewhere"] },
  environment: { blocked: [], waiting: ["integration"] },
};

function unreadHides(snapshot: ViewSnapshot): Hides[] {
  const fleet = snapshot.briefing.today?.fleet;
  const figures = [...(fleet?.stations ?? []), ...(fleet?.doors ?? [])].filter(
    (figure) =>
      figure.notRead.length > 0 || (figure.id === "template" && figure.coverage?.read === false),
  );
  return [
    ...caveatAreas(snapshot).map(({ area }) => AREA_HIDES[area]),
    ...figures.map(({ id }) => FIGURE_HIDES[id]),
    ...(fleet?.environment.notRead?.length ? [FIGURE_HIDES.environment] : []),
    ...(fleet?.environment.state === "unread" ? [AREA_HIDES.lifecycle] : []),
  ];
}

export function yoursCounts(snapshot: ViewSnapshot, station?: TodayFilter) {
  const lines = filterLines(snapshot.briefing.lines ?? [], station);
  const counts = todayCounts({ lines });
  const unread = unreadHides(snapshot);
  const shown = (section: CountSection): PresentedCount => ({
    n: counts[section],
    atLeast:
      unread.some((hides) =>
        station ? hides[section].includes(station) : hides[section].length > 0,
      ) ||
      lines.some((line) => line.section === section && line.status?.some(({ atLeast }) => atLeast)),
  });
  return { blocked: shown("blocked"), todo: shown("waiting") };
}

export const countText = ({ n, atLeast }: PresentedCount) => `${n}${atLeast ? "+" : ""}`;

export function countWords({
  blocked,
  todo,
}: ReturnType<typeof yoursCounts>): { tone: "bad" | "warn"; text: string }[] {
  return [
    ...(blocked.n ? [{ tone: "bad" as const, text: `${countText(blocked)} blocked` }] : []),
    ...(todo.n ? [{ tone: "warn" as const, text: `${countText(todo)} to do` }] : []),
  ];
}

const TAB_HOME = {
  template: "engineering",
  stack: "environment",
  security: "security",
} as const satisfies Partial<Record<TodayTab, TodayLine["members"][number]["home"]>>;

type ChipCounts = ReturnType<typeof yoursCounts> & { unknown: boolean };

/** Counts proven line members at one tab's home, without assigning a multi-home line a number. */
export function tabCounts(snapshot: ViewSnapshot, tab: Exclude<TodayTab, "forks">): ChipCounts {
  const home = TAB_HOME[tab as keyof typeof TAB_HOME];
  const matching: TodayLine[] = [];
  const partial = new Set<CountSection>();
  const { security } = snapshot;
  /** Whether an action's own scanner was read, whole or in part, on a fork it is open in. */
  const provedAlert = (line: TodayLine, { id, fork }: TodayLine["members"][number]) => {
    const scanner = /^security:(dependabot|code):/.exec(id)?.[1];
    const forks = line.members.length === 1 ? (line.forks ?? [fork]) : [fork];
    return (
      security?.read === true &&
      forks.some(
        (name) =>
          !security.unread.some(
            ({ repository, list, retained }) =>
              retained && repository === name && (!list || !scanner || list === scanner),
          ),
      )
    );
  };
  if (home) {
    for (const line of snapshot.briefing.lines ?? []) {
      const homes = new Set(line.members.map(({ home: memberHome }) => memberHome));
      if (!homes.has(home)) continue;
      if (homes.size !== 1) {
        partial.add(line.section);
        continue;
      }
      let proved = line;
      if (home === "security") {
        const members = line.members.filter((member) => provedAlert(line, member));
        if (members.length !== line.members.length) partial.add(line.section);
        if (members.length === 0) continue;
        if (members.length !== line.members.length) {
          const operation = line.status
            ? line.what === "Provider changes" ||
              (line.what === "Alert" && (line.forks?.length ?? 0) > 1)
            : line.subject === "Security";
          proved = {
            ...line,
            members,
            ...(line.forks
              ? {
                  forks: line.forks.filter((fork) =>
                    members.some((member) => member.fork === fork),
                  ),
                }
              : {}),
            ...(line.status && !operation
              ? {
                  status: [{ n: members.length, word: line.status[0]?.word ?? "to do" }],
                }
              : {}),
          };
        }
      }
      matching.push(proved);
      if (proved.status?.some(({ atLeast }) => atLeast)) partial.add(proved.section);
      if (proved.members.some(({ evidence }) => evidence.notRead.length > 0))
        partial.add(line.section);
    }
  }
  const counts = todayCounts({ lines: matching });
  const unread = tabGaps(snapshot, tab).length > 0;
  const shown = (section: CountSection): PresentedCount => {
    const n = counts[section];
    return { n, atLeast: n > 0 && (unread || partial.has(section)) };
  };
  return {
    blocked: shown("blocked"),
    todo: shown("waiting"),
    unknown: (unread || partial.size > 0) && (counts.blocked === 0 || counts.waiting === 0),
  };
}
