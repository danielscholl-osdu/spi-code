// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { updateStore, useUpdates, warningWords } from "../../settings/updates.js";
import "./update-band.css";

/** The update band in the Undo band's slot above the sidebar footer, mounted empty until it offers. */
export function UpdateBand() {
  const { band, answer } = useUpdates();
  const store = updateStore();
  const shown = band && answer?.place === "band" ? answer.answer : null;
  const busy = shown?.kind === "asking" || shown?.kind === "restarting";
  return (
    <div className="update-band" role="status" aria-atomic="true">
      {band &&
        (shown?.kind === "confirm" ? (
          <>
            <span className="update-band-text">{warningWords(shown.count)} ·</span>
            <span className="update-band-acts">
              <button type="button" onClick={() => void store.confirm()}>
                Restart now
              </button>
              <span aria-hidden>·</span>
              <button type="button" onClick={store.notYet}>
                Not yet
              </button>
            </span>
          </>
        ) : (
          <>
            <span className="update-band-text">
              {shown?.kind === "refused"
                ? `SPI Code didn't restart; ${band} stays ready ·`
                : `SPI Code ${band} is ready ·`}
            </span>
            <span className="update-band-acts">
              <button type="button" disabled={busy} onClick={() => void store.ask("band")}>
                Restart
              </button>
              <span aria-hidden>·</span>
              <button type="button" disabled={busy} onClick={store.later}>
                Later
              </button>
            </span>
          </>
        ))}
    </div>
  );
}
