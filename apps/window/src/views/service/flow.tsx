// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceCell, TodayFleet } from "@spi-code/contracts";
import { navigate, type Route, routeHash } from "../../app/navigation.js";
import { useNow } from "../../components/evidence/useNow.js";
import { FleetFlow } from "../today/FleetFlow.js";
import { environmentGap, FIGURE_ICONS, type FlowCell, gapSelection } from "../today/fleet.js";
import { partTexts } from "./parts.js";

const LABELS: Readonly<Record<ServiceCell["id"], string>> = {
  upstream: "Upstream",
  sync: "Sync PR",
  integration: "Integration",
  template: "Template",
  release: "Release",
  dependabot: "Dependabot",
  other: "Other PRs",
  main: "Main",
  environment: "Environment",
};
const BOXED = new Set<ServiceCell["id"]>([
  "upstream",
  "sync",
  "integration",
  "main",
  "environment",
]);
const OPENS = { overview: "Overview", upstream: "Upstream", pulls: "Pull requests", runs: "Runs" };

/** Today's flow for one fork, its values and second lines from core. */
export function ServiceFlow({
  id,
  cells,
  fleet,
  onRow,
}: {
  id: string;
  cells: readonly ServiceCell[];
  fleet: TodayFleet | undefined;
  /** Asks for the row again, so it takes focus even when it is already open. */
  onRow(): void;
}) {
  const ends = cells.flatMap(({ target }) =>
    target?.kind === "row" && target.until ? Date.parse(target.until.at) : [],
  );
  const now = useNow(60_000, ends[0]);
  const linkOf = ({ target: aim }: ServiceCell, sub: string | undefined): Partial<FlowCell> => {
    if (!aim) return sub ? { title: sub } : {};
    const until = aim.kind === "row" ? aim.until : undefined;
    const target: typeof aim =
      until && Date.parse(until.at) <= now ? { kind: "tab", id: until.tab } : aim;
    const route: Route =
      target.kind === "place"
        ? { kind: "environment" }
        : target.kind === "tab"
          ? { kind: "service", id, tab: target.id }
          : { kind: "service", id, tab: "overview", row: target.id };
    const opens =
      target.kind === "place"
        ? "Environment"
        : OPENS[target.kind === "tab" ? target.id : "overview"];
    return {
      href: routeHash(route),
      title: [sub, `Opens ${opens}`].filter(Boolean).join("\n"),
      open: () => {
        if (target.kind === "row") onRow();
        navigate(route);
      },
    };
  };
  const draw = (cell: ServiceCell): FlowCell => {
    const boxed = BOXED.has(cell.id);
    const parts = boxed && cell.sub?.length ? partTexts(cell.sub, now) : undefined;
    const sub = parts?.join(" · ");
    return {
      id: cell.id,
      label: LABELS[cell.id],
      icon: FIGURE_ICONS[cell.id],
      tone: cell.tone,
      boxed,
      value: cell.value,
      unknown: cell.unread,
      spoken: cell.spoken,
      more: cell.more,
      sub,
      parts,
      ...(cell.gap
        ? {
            gap: {
              text: cell.gap,
              selection: !fleet
                ? null
                : cell.id === "environment"
                  ? (environmentGap(fleet)?.selection ?? null)
                  : gapSelection(fleet, cell.id, [id]),
            },
          }
        : {}),
      ...linkOf(cell, sub),
    };
  };
  const drawn = new Map(cells.map((cell) => [cell.id, draw(cell)]));
  const [main, environment] = [drawn.get("main"), drawn.get("environment")];
  if (!main || !environment) return null;
  const of = (ids: readonly ServiceCell["id"][]) => ids.flatMap((cell) => drawn.get(cell) ?? []);
  return (
    <div className="service-flow">
      <FleetFlow
        cells={{
          label: `How code reaches ${id} main`,
          stations: of(["upstream", "sync", "integration"]),
          doors: of(["template", "release", "dependabot", "other"]),
          main,
          environment,
        }}
      />
    </div>
  );
}
