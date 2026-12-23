// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useRef, useState } from "react";
import { Composer } from "./Composer.js";
import { Timeline } from "./Timeline.js";
import type { ThreadViewProps } from "./types.js";
import "./threads.css";

/** A thread in the centre: its conversation, what waits on the operator and the composer, or a draft. */
export function ThreadView({
  entries,
  events,
  rows,
  onChangeScope,
  below,
  dock,
  card,
  docked,
  ...composer
}: ThreadViewProps) {
  const [away, setAway] = useState(false);
  const toEnd = useRef<(() => void) | null>(null);
  if (!composer.draft)
    return (
      <section className="thread-view" data-docked={docked || undefined}>
        <Timeline
          entries={entries}
          events={events}
          running={composer.running}
          actions={rows}
          onAway={setAway}
          toEnd={toEnd}
        />
        <div className="thread-dock">
          <div className="thread-dock-column">
            {away && (
              <button
                type="button"
                className="thread-btn thread-latest"
                onClick={() => toEnd.current?.()}
              >
                ↓ Latest
              </button>
            )}
            {dock}
            <Composer {...composer} />
          </div>
        </div>
        {card}
      </section>
    );
  const { scope } = composer;
  return (
    <section className="thread-view thread-view--draft">
      <h2 className="thread-draft-heading">
        What do you want to do in{" "}
        <button
          type="button"
          className="thread-scope"
          aria-haspopup="dialog"
          aria-label={`What do you want to do in ${scope.label}, change`}
          disabled={!onChangeScope}
          onClick={onChangeScope}
        >
          {scope.label} <span aria-hidden="true">▾</span>
        </button>
      </h2>
      <div className="thread-dock-column">
        <Composer {...composer} />
        {below}
      </div>
    </section>
  );
}
