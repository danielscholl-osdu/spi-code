// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { UpstreamStage, UpstreamStageId } from "@spi-code/contracts";
import { useId, useState } from "react";
import { useStore } from "zustand";
import { PinControl } from "../../../components/pin/PinControl.js";
import { openFreshness } from "../../../components/sweep/reveal.js";
import { placePin } from "../../../store/pins.js";
import { watchStore } from "../../../store/watch.js";
import { CALM_PARTIAL, Calm } from "../../today/calm.js";
import { countWords } from "../../today/counts.js";
import { TodayFrame } from "../../today/Frame.js";
import { todayRead } from "../../today/read.js";
import { Flow } from "./Flow.js";
import { Lens } from "./Rows.js";
import "../../today/today.css";
import "./pane.css";

const LENSES = [
  { id: "fork", label: "By fork" },
  { id: "change", label: "By change" },
] as const;
type LensId = (typeof LENSES)[number]["id"];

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

/** Upstream: its three stages, and the chosen one by fork or by change. */
export default function UpstreamPane({ store = watchStore }: { store?: typeof watchStore }) {
  const snapshot = useStore(store, (state) => state.snapshot?.body ?? null);
  const progress = useStore(store, (state) => state.progress);
  const requested = useStore(store, (state) => state.sweepRequest !== null);
  const requestReadAgain = useStore(store, (state) => state.requestReadAgain);
  const [chosen, setChosen] = useState<UpstreamStageId>();
  const [lens, setLens] = useState<LensId>("fork");
  const panel = useId();
  const place = snapshot?.upstreamPlace;
  const read = { ...todayRead(snapshot, progress, requested), gaps: place?.gaps ?? [] };
  const stage = place?.stages[chosen ?? place.opens];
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
              onStage={(id) => {
                setChosen(id);
                setLens("fork");
              }}
            />
            <Tabs stage={stage} lens={lens} panel={panel} onLens={setLens} />
            <div role="tabpanel" id={panel} aria-labelledby={`${panel}-${lens}`}>
              <Lens
                lens={stage[lens]}
                notes={lens === "fork" ? stage.notes : undefined}
                snapshot={snapshot}
                reading={read.reading}
              />
            </div>
          </>
        ) : read.reading ? (
          <Calm line={{ text: "Reading the fleet." }} />
        ) : (
          snapshot && <Calm line={{ text: CALM_PARTIAL, aside: "partial read", mark: "alert" }} />
        )}
      </TodayFrame>
    </div>
  );
}
