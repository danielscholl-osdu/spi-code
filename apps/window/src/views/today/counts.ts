// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type AreaName, type TodayLine, todayCounts, type ViewSnapshot } from "@spi-code/contracts";
import type { TodayFilter } from "../../app/navigation.js";
import { caveatAreas } from "../../components/evidence/today-gaps.js";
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
  const counts = todayCounts({
    lines: filterLines(snapshot.briefing.lines ?? [], station),
  });
  const unread = unreadHides(snapshot);
  const shown = (section: CountSection): PresentedCount => ({
    n: counts[section],
    atLeast: unread.some((hides) =>
      station ? hides[section].includes(station) : hides[section].length > 0,
    ),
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
