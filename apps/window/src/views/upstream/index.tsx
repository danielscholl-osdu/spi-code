// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { UpstreamPlace, UpstreamStage, UpstreamStageId } from "@spi-code/contracts";
import { useCallback, useId, useLayoutEffect, useRef } from "react";
import { useStore } from "zustand";
import {
  type OpenSelection,
  openSelection,
  replaceRoute,
  setOpenSelection,
  useOpenSelection,
} from "../../app/navigation.js";
import { PinControl } from "../../components/pin/PinControl.js";
import { placeLine } from "../../components/sweep/BeforeFirstSweep.js";
import { openFreshness } from "../../components/sweep/reveal.js";
import { placePin } from "../../store/pins.js";
import { watchStore } from "../../store/watch.js";
import { CALM_PARTIAL, Calm } from "../today/calm.js";
import { countWords } from "../today/counts.js";
import { TodayFrame } from "../today/Frame.js";
import { todayRead } from "../today/read.js";
import { Flow } from "./Flow.js";
import { Lens } from "./Rows.js";
import { type LensId, rowOf, type Sheet, upstreamSession } from "./session.js";
import "../today/today.css";
import "./upstream.css";

const LENSES = [
  { id: "fork", label: "By fork" },
  { id: "change", label: "By change" },
] as const satisfies readonly { id: LensId; label: string }[];

function Tabs({
  stage,
  lens,
  panel,
  onLens,
}: {
  stage: UpstreamStage;
  lens: LensId;
  panel: string;
  onLens(lens: LensId): void;
}) {
  return (
    <div className="today-tabrow">
      <div className="today-tabs" role="tablist" aria-label={stage.label}>
        {LENSES.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`${panel}-${id}`}
            className="today-tab"
            aria-selected={id === lens}
            aria-controls={panel}
            onClick={() => onLens(id)}
          >
            {label}
            {id === "fork" &&
              countWords(stage.chips).map(({ tone, text }) => (
                <span key={tone} className="today-tab-count" data-tone={tone}>
                  {text}
                </span>
              ))}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The sheet showing. The opening stage is read once, so no sweep moves the reader off it. */
function useSheet(opens: UpstreamStageId | undefined): Sheet | undefined {
  const { stage, lens } = useStore(upstreamSession);
  const opened = useRef<UpstreamStageId>(undefined);
  opened.current ??= opens;
  const shown = stage ?? opened.current;
  return shown && { stage: shown, lens };
}

const choose = (sheet: Partial<Sheet>) => {
  setOpenSelection(null);
  upstreamSession.setState(sheet);
};

/** The row the open selection names; the first time one resolves on another sheet, it brings that sheet. */
function useOpenRow(place: UpstreamPlace | undefined, sheet: Sheet | undefined) {
  const open: OpenSelection | null = useOpenSelection();
  const id = open?.kind === "item" ? open.id : undefined;
  const found = place && sheet && id ? rowOf(place, id, sheet) : undefined;
  const followed = useRef<string>(undefined);
  const away =
    found && (found.sheet.stage !== sheet?.stage || found.sheet.lens !== sheet.lens)
      ? found.sheet
      : undefined;
  useLayoutEffect(() => {
    if (id && (!found || followed.current === id)) return;
    followed.current = id;
    if (away) upstreamSession.setState(away);
  });
  return away ? undefined : found?.row.id;
}

/** Upstream: its three stages, and the chosen one by fork or by change. */
export default function Upstream({
  store = watchStore,
  stage: asked,
}: {
  store?: typeof watchStore;
  /** The stage a link asks for; what is open under the link stays open. */
  stage?: UpstreamStageId | undefined;
}) {
  const snapshot = useStore(store, (state) => state.snapshot?.body ?? null);
  const progress = useStore(store, (state) => state.progress);
  const requested = useStore(store, (state) => state.sweepRequest !== null);
  const requestReadAgain = useStore(store, (state) => state.requestReadAgain);
  const panel = useId();
  useLayoutEffect(() => {
    if (!asked) return;
    if (!openSelection()) setOpenSelection(null);
    upstreamSession.setState({ stage: asked, lens: "fork" });
    replaceRoute({ kind: "upstream" });
  }, [asked]);
  const place = snapshot?.upstreamPlace;
  const read = { ...todayRead(snapshot, progress, requested), gaps: place?.gaps ?? [] };
  const sheet = useSheet(place?.opens);
  const openRow = useOpenRow(place, sheet);
  const toggle = useCallback((selection: OpenSelection | null, member?: string) => {
    setOpenSelection(selection, member ? { kind: "item", id: member } : null);
  }, []);
  const stage = sheet && place?.stages[sheet.stage];
  return (
    <div className="today upstream-pane">
      <TodayFrame
        name="Upstream"
        read={read}
        sweeping={read.reading}
        onReadAgain={() => void Promise.resolve(requestReadAgain()).catch(() => undefined)}
        onOpenEvidence={() => openFreshness(snapshot)}
        end={<PinControl name="Upstream" pin={placePin("upstream")} />}
      >
        {snapshot && place && stage ? (
          <>
            <Flow
              place={place}
              stage={stage.id}
              onStage={(id) => choose({ stage: id, lens: "fork" })}
            />
            <Tabs
              stage={stage}
              lens={sheet.lens}
              panel={panel}
              onLens={(lens) => choose({ stage: stage.id, lens })}
            />
            <div role="tabpanel" id={panel} aria-labelledby={`${panel}-${sheet.lens}`}>
              <Lens
                lens={stage[sheet.lens]}
                notes={sheet.lens === "fork" ? stage.notes : undefined}
                snapshot={snapshot}
                reading={read.reading}
                open={openRow}
                onToggle={toggle}
              />
            </div>
          </>
        ) : snapshot ? (
          <Calm line={{ text: CALM_PARTIAL, aside: "partial read", mark: "alert" }} />
        ) : (
          <Calm
            line={{
              text: read.reading ? "Reading the fleet." : placeLine({ kind: "upstream" }, null),
            }}
          />
        )}
      </TodayFrame>
    </div>
  );
}
