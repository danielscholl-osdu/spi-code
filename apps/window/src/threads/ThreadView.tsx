// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useId, useRef, useState } from "react";
import { Icon } from "../components/icons/Icon.js";
import { Composer } from "./Composer.js";
import { scopeSays } from "./scopes.js";
import { Timeline } from "./Timeline.js";
import type { ThreadViewProps } from "./types.js";
import "./threads.css";

/** A thread in the centre: its conversation, what waits on the operator and the composer, or a draft. */
export function ThreadView({
  entries,
  events,
  rows,
  onChangeScope,
  dock,
  card,
  docked,
  ...composer
}: ThreadViewProps) {
  const [away, setAway] = useState(false);
  const says = useId();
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
      <h2 className="thread-draft-heading">What do you want to do?</h2>
      <button
        type="button"
        className="thread-scope"
        aria-haspopup="dialog"
        aria-label={`Work in ${scope.label}, change`}
        aria-describedby={says}
        disabled={!onChangeScope}
        onClick={onChangeScope}
      >
        {scope.icon && <Icon name={scope.icon} size={16} />}
        {scope.label}
        <Icon name="chevD" size={13} className="thread-scope-open" />
      </button>
      <p id={says} className="thread-scope-says">
        {scopeSays(scope.id)}
      </p>
      <div className="thread-dock-column">
        <Composer {...composer} />
      </div>
    </section>
  );
}
