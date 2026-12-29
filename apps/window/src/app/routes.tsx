// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ReactNode, useEffect, useRef } from "react";
import { useStore } from "zustand";
import { SidebarSweep } from "../components/capsule/SweepSegment.js";
import { EvidencePage } from "../components/evidence/EvidencePage.js";
import { BeforeFirstSweep } from "../components/sweep/BeforeFirstSweep.js";
import RolloutPlace from "../rollout/RolloutPlace.js";
import { OPEN_READINESS_EVENT, openReadiness } from "../settings/readiness.js";
import { watchStore } from "../store/watch.js";
import { ThreadPage } from "../threads/ThreadPage.js";
import ServicePage from "../views/service/index.js";
import { WatchGate } from "../views/setup/WatchGate.js";
import Today from "../views/today/index.js";
import Upstream from "../views/upstream/index.js";
import {
  type EvidenceRoute,
  type Registry,
  type Route,
  renderRoute,
  routeLabel,
  type ThreadRoute,
  useRegistryOr,
} from "./navigation.js";

export * from "./navigation.js";

/**
 * Watch pages wait behind the Watch gate, which names the place while it holds them; a service
 * page opens one line until the first snapshot, and Today draws its own for each tab.
 */
function gated(route: Exclude<Route, EvidenceRoute | ThreadRoute>, page: ReactNode) {
  return (
    <WatchGate label={routeLabel(route)}>
      {route.kind === "today" || route.kind === "upstream" ? (
        page
      ) : (
        <BeforeFirstSweep route={route}>{page}</BeforeFirstSweep>
      )}
    </WatchGate>
  );
}

function Evidence({ route }: { route: EvidenceRoute }) {
  const { snapshot, sweep, progress, completed } = useStore(watchStore);
  return (
    <EvidencePage
      route={route}
      snapshot={snapshot?.body ?? null}
      sweep={sweep}
      progress={progress}
      completed={completed}
      onOpenSettings={openReadiness}
    />
  );
}

/** The window's views by route; the places that moved into Today open through its tabs. */
export const DEFAULT_REGISTRY: Registry = {
  views: {
    today: (route) =>
      gated(
        route,
        <Today
          tab={route.tab}
          station={route.station}
          range={route.range}
          section={route.section}
          month={route.month}
        />,
      ),
    upstream: (route) => gated(route, <Upstream stage={route.stage} />),
    service: (route) => gated(route, <ServicePage id={route.id} tab={route.tab} row={route.row} />),
    rollout: (route) => gated(route, <RolloutPlace />),
    evidence: (route) => <Evidence route={route} />,
    thread: (route) => <ThreadPage key={route.id} id={route.id} />,
  },
  strip: () => <SidebarSweep />,
  fallback: { kind: "today" },
};

/** The registry the shell provides, or the window's own outside a shell. */
export function useRegistry(): Registry {
  return useRegistryOr(DEFAULT_REGISTRY);
}

/**
 * Opens Settings on Readiness once when the host's first setup state says Watch is not ready; a
 * tool that needs attention later opens nothing.
 */
export function useSetupLanding(openReadiness: () => void) {
  const setup = useStore(watchStore, (state) => state.setup);
  const checked = useRef(false);
  useEffect(() => {
    window.addEventListener(OPEN_READINESS_EVENT, openReadiness);
    return () => window.removeEventListener(OPEN_READINESS_EVENT, openReadiness);
  }, [openReadiness]);
  useEffect(() => {
    if (!setup || checked.current) return;
    checked.current = true;
    if (!setup.watchReady) openReadiness();
  }, [setup, openReadiness]);
}

/** The centre's content for a route. */
export function RouteView({ route }: { route: Route }) {
  return renderRoute(route, useRegistry());
}
