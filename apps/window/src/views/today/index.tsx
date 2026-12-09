// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { SweepProgress } from "@spi-code/contracts";
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import type { TodayFilter, TodayTab } from "../../app/navigation.js";
import { useNow } from "../../components/evidence/useNow.js";
import { RepositoryMenu } from "../../components/repository/RepositoryMenu.js";
import { placeLine } from "../../components/sweep/BeforeFirstSweep.js";
import { FirstSweepBody } from "../../components/sweep/FirstSweepBody.js";
import { openFreshness } from "../../components/sweep/reveal.js";
import { failedCount, settled } from "../../components/sweep/words.js";
import { openReadiness } from "../../settings/readiness.js";
import { type createWatchStore, watchStore } from "../../store/watch.js";
import { STACK } from "../environment/opening.js";
import type { ReleasesSection } from "../releases/anchors.js";
import { TEMPLATE_REPOSITORY } from "../template/rline.js";
import { Calm, CalmContext, calmLine } from "./calm.js";
import { TodayFrame } from "./Frame.js";
import { PLACE_TABS, TodayHome, TodayTabs } from "./Home.js";
import { PlaceTab, type PlaceTabProps, placeOfTab } from "./PlaceTab.js";
import { todayRead } from "./read.js";
import "./today.css";

const HAND_OVER_MS = 150;

/** The repository a tab is the home of; before the first sweep its name is plain text. */
const REPOSITORY_OF_TAB: Partial<Record<PlaceTabProps["tab"], string>> = {
  template: TEMPLATE_REPOSITORY,
  stack: STACK,
};

function reducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

function stage(progress: SweepProgress | null): string {
  if (!progress) return "";
  if (progress.outcome === "failed" || progress.outcome === "cancelled")
    return "The first sweep stopped.";
  const failures = failedCount(progress);
  return `${settled(progress)} of ${progress.sources.length} sources done${failures > 0 ? `, ${failures} failed` : ""}.`;
}

function FirstSweep({
  progress,
  nextSweepAt,
  read,
  tabs,
  panel,
  onOpenSettings,
  onRequestSweep,
}: {
  progress: SweepProgress | null;
  nextSweepAt: string | null | undefined;
  read: ReactNode;
  tabs: ReactNode;
  /** The tab panel's id and the selected tab's, which labels it. */
  panel: { id: string; tab: string };
  onOpenSettings: () => void;
  onRequestSweep: () => void | Promise<void>;
}) {
  const now = useNow(progress?.outcome === "running" ? 1000 : 30_000);
  return (
    <section className="today" aria-label="Today">
      {read}
      {tabs}
      <div role="tabpanel" id={panel.id} aria-labelledby={panel.tab}>
        <FirstSweepBody
          progress={progress}
          now={now}
          nextSweepAt={nextSweepAt}
          onOpenSettings={onOpenSettings}
          onRequestSweep={onRequestSweep}
        />
      </div>
      <p className="visually-hidden" role="status">
        {stage(progress)}
      </p>
    </section>
  );
}

/** The list the brief replaced, held for one crossfade unless motion is reduced. */
function useHandOver(brief: boolean, progress: SweepProgress | null) {
  const was = useRef(brief);
  const last = useRef(progress);
  const [leaving, setLeaving] = useState<{ progress: SweepProgress | null; now: number } | null>(
    null,
  );
  useLayoutEffect(() => {
    if (brief && !was.current && !reducedMotion()) {
      setLeaving({ progress: last.current, now: Date.now() });
    }
    was.current = brief;
    if (!brief) last.current = progress;
  }, [brief, progress]);
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setLeaving(null), HAND_OVER_MS + 50);
    return () => clearTimeout(timer);
  }, [leaving]);
  return [leaving, () => setLeaving(null)] as const;
}

export default function Today({
  store = watchStore,
  onOpenSettings = openReadiness,
  onOpenEvidence,
  tab,
  station,
  range,
  section,
  month,
}: {
  store?: ReturnType<typeof createWatchStore>;
  onOpenSettings?: () => void;
  onOpenEvidence?: () => void;
  tab?: TodayTab | undefined;
  station?: TodayFilter | undefined;
  /** Stack's Environment range. */
  range?: string | undefined;
  /** The Releases section to scroll to. */
  section?: ReleasesSection | undefined;
  /** The release month Releases opens whole. */
  month?: string | undefined;
}) {
  const ids = useId();
  const snapshot = useStore(store, (state) => state.snapshot);
  const progress = useStore(store, (state) => state.progress);
  const nextSweepAt = useStore(store, (state) => state.sweep?.nextSweepAt);
  const requestSweep = useStore(store, (state) => state.requestSweep);
  const sweepRequested = useStore(store, (state) => state.sweepRequest !== null);
  const [leaving, settle] = useHandOver(Boolean(snapshot), progress);
  const read = todayRead(snapshot?.body ?? null, progress, sweepRequested, true);
  const calm = calmLine(snapshot?.body, read);
  const place =
    tab && PLACE_TABS.has(tab) ? ({ tab, store, range, section, month } as PlaceTabProps) : null;
  const frame = (children: ReactNode) => (
    <TodayFrame
      read={read}
      onOpenEvidence={onOpenEvidence ?? (() => openFreshness(snapshot?.body ?? null))}
    >
      {children}
    </TodayFrame>
  );
  const tabs = <TodayTabs ids={ids} active={tab ?? "yours"} station={station} />;
  if (!snapshot && place) {
    const repository = REPOSITORY_OF_TAB[place.tab];
    return (
      <section className="today" aria-label="Today" data-tab={tab}>
        {frame(null)}
        {tabs}
        <div
          role="tabpanel"
          id={`${ids}-panel`}
          aria-labelledby={`${ids}-${tab}`}
          data-before-sweep=""
        >
          {repository && (
            <div className="place-tab-actions">
              <RepositoryMenu name={repository} repo={undefined} />
            </div>
          )}
          <p className="place-before-sweep">{placeLine(placeOfTab(place), progress)}</p>
        </div>
      </section>
    );
  }
  if (!snapshot) {
    return (
      <FirstSweep
        progress={progress}
        nextSweepAt={nextSweepAt}
        read={frame(calm && <Calm line={calm} />)}
        tabs={tabs}
        panel={{ id: `${ids}-panel`, tab: `${ids}-${tab ?? "yours"}` }}
        onOpenSettings={onOpenSettings}
        onRequestSweep={requestSweep}
      />
    );
  }
  return (
    <section
      className={leaving && !place ? "today today-handover" : "today"}
      aria-label="Today"
      data-tab={tab ?? "yours"}
    >
      {frame(
        <CalmContext.Provider value={calm}>
          <TodayHome
            snapshot={snapshot.body}
            tab={tab}
            station={station}
            place={place && <PlaceTab {...place} />}
          />
        </CalmContext.Provider>,
      )}
      {leaving && !place && (
        <div className="today-leaving" aria-hidden="true" inert onAnimationEnd={settle}>
          <FirstSweepBody
            progress={leaving.progress}
            now={leaving.now}
            onOpenSettings={onOpenSettings}
            onRequestSweep={requestSweep}
          />
        </div>
      )}
    </section>
  );
}
