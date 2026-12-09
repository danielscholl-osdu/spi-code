// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { Time } from "../time.js";
import { RELEASES, updateStore, updateWords, useUpdates, warningWords } from "./updates.js";
import "./about.css";

/** Check now sits in the header in every state: Checking while a check runs, disabled while off. */
export function AboutCheck() {
  const { snapshot } = useUpdates();
  const checking = snapshot?.status === "checking";
  return (
    <button
      type="button"
      className="about-check"
      disabled={!snapshot || checking || snapshot.status === "disabled"}
      onClick={() => updateStore().check()}
    >
      {checking ? "Checking" : "Check now"}
    </button>
  );
}

function UpdatesRow() {
  const { snapshot, answer } = useUpdates();
  const store = updateStore();
  if (!snapshot)
    return (
      <div className="settings-row about-row">
        <span className="settings-row-name">Updates</span>
        <span className="settings-row-why">Not read</span>
        <span />
      </div>
    );
  const shown = answer?.place === "about" ? answer.answer : null;
  const failed = snapshot.status === "error" ? snapshot.updateVersion : undefined;
  return (
    <div className="settings-row about-row" data-update-status={snapshot.status}>
      <span className="settings-row-name">Updates</span>
      <span className="settings-row-why">
        {snapshot.status === "disabled" && snapshot.reason === "switch" ? (
          <>
            Off · <code>SPI_CODE_DISABLE_AUTO_UPDATE</code> is set
          </>
        ) : (
          updateWords(snapshot)
        )}
        {snapshot.status === "up-to-date" && (
          <>
            {" · checked "}
            <Time at={snapshot.checkedAt} hint={false} />
          </>
        )}
      </span>
      <span className="about-act">
        {snapshot.status === "downloaded" && (shown === null || shown.kind === "refused") && (
          <button type="button" className="about-primary" onClick={() => store.ask("about")}>
            Restart to update
          </button>
        )}
        {snapshot.status === "downloaded" && shown?.kind === "asking" && (
          <button type="button" className="about-primary" disabled>
            Restart to update
          </button>
        )}
        {failed && (
          <button
            type="button"
            className="about-link"
            onClick={() => void window.spi?.openExternal(`${RELEASES}${failed}`)}
          >
            Release page →
          </button>
        )}
      </span>
      {shown?.kind === "confirm" && (
        <div className="about-more" data-restart-answer="confirm">
          <span>{warningWords(shown.count)}.</span>
          <span className="about-spacer" />
          <button type="button" onClick={() => void store.confirm()}>
            Restart now
          </button>
          <button type="button" onClick={store.notYet}>
            Not yet
          </button>
        </div>
      )}
      {shown?.kind === "refused" && (
        <div className="about-more" data-restart-answer="refused" role="status">
          SPI Code didn't restart. {answer?.version} stays ready.
        </div>
      )}
    </div>
  );
}

/** About: which copy is running and whether a newer one is ready. It never interrupts. */
export function AboutSection() {
  const { snapshot } = useUpdates();
  const store = updateStore();
  return (
    <>
      <div className="settings-group">
        <div className="settings-row about-row">
          <span className="settings-row-name">Version</span>
          <span className="about-version">
            {snapshot
              ? `${snapshot.version}${snapshot.dev ? " dev" : ""} (${snapshot.commit})`
              : "Not read"}
          </span>
          <span />
        </div>
        <UpdatesRow />
      </div>
      <div className="about-links">
        {snapshot && !snapshot.dev && (
          <button
            type="button"
            className="about-link"
            onClick={() => void window.spi?.openExternal(`${RELEASES}${snapshot.version}`)}
          >
            Release notes for {snapshot.version} →
          </button>
        )}
        <button type="button" className="about-link" onClick={store.notices}>
          Third-party notices →
        </button>
      </div>
    </>
  );
}
