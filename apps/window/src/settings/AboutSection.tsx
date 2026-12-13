// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react";
import { Icon, type IconName } from "../components/icons/Icon.js";
import { Time } from "../time.js";
import {
  aboutSays,
  RELEASES,
  showsCheck,
  type UpdateSnapshot,
  updateStore,
  useUpdates,
  warningWords,
} from "./updates.js";
import "./about.css";

const COPIED_MS = 1500;

function AppMark() {
  return (
    <svg className="about-mark" viewBox="0 0 128 128" width="48" height="48" aria-hidden="true">
      <rect width="128" height="128" rx="29" fill="#10242F" />
      <g transform="translate(1 1)">
        <rect x="34" y="29" width="14" height="78" rx="7" fill="#009C87" />
        <path
          d="M 41 82 L 86 55 L 86 29"
          fill="none"
          stroke="#009FE3"
          strokeWidth="14"
          strokeLinejoin="bevel"
        />
        <circle cx="41" cy="82" r="10.8" fill="#EBF2F5" />
        <circle cx="41" cy="29" r="10.5" fill="#009C87" />
        <circle cx="86" cy="29" r="10.5" fill="#009FE3" />
      </g>
    </svg>
  );
}

function Version({ snapshot }: { snapshot: UpdateSnapshot | null }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  if (!snapshot) return <span className="about-version">Not read</span>;
  const text = `${snapshot.version}${snapshot.dev ? " dev" : ""} · ${snapshot.commit}`;
  return (
    <button
      type="button"
      className="about-version"
      aria-label={copied ? "Copied" : `Copy version ${text}`}
      onClick={async () => {
        try {
          if (await window.spi?.writeClipboard?.(text)) setCopied(true);
        } catch {
          // Nothing copied: the version stays on screen to select by hand.
        }
      }}
    >
      {copied ? "Copied" : text}
      <Icon name="copy" size={13} />
    </button>
  );
}

const STATUS_ICON: Partial<Record<UpdateSnapshot["status"], IconName>> = {
  "up-to-date": "check",
  available: "download",
  downloading: "download",
  downloaded: "download",
  error: "circleX",
};

/** The bar under the card: one statement about the update, and at most its own action. */
function Status() {
  const { snapshot, settled, answer } = useUpdates();
  const store = updateStore();
  if (!snapshot)
    return (
      <div className="about-status">
        <span className="about-words" data-tone="muted">
          Not read
        </span>
      </div>
    );
  const shown = answer?.place === "about" ? answer.answer : null;
  const ready = snapshot.status === "downloaded" ? snapshot.updateVersion : null;
  if (ready && shown?.kind === "confirm")
    return (
      <div className="about-status" data-update-status="downloaded" data-restart-answer="confirm">
        <span className="about-words" data-tone="warning">
          {warningWords(shown.count)}
        </span>
        <span className="about-spacer" />
        <button type="button" className="about-primary" onClick={() => void store.confirm()}>
          Restart now
        </button>
        <button type="button" onClick={store.notYet}>
          Not yet
        </button>
      </div>
    );
  const { said, text, tone } = aboutSays(snapshot, settled);
  const icon = STATUS_ICON[said.status];
  const failed = said.status === "error" ? said.updateVersion : undefined;
  return (
    <div className="about-status" data-update-status={said.status}>
      {icon && <Icon name={icon} size={15} className="about-status-icon" />}
      {said.status === "disabled" && said.reason === "switch" ? (
        <span className="about-words" data-tone="muted">
          Updates off · <code>SPI_CODE_DISABLE_AUTO_UPDATE</code> is set
        </span>
      ) : ready && shown?.kind === "refused" ? (
        <span className="about-words" data-tone="muted" role="status">
          Didn't restart · {ready} is still ready
        </span>
      ) : (
        <span className="about-words" data-tone={tone}>
          {text}
        </span>
      )}
      {said.status === "up-to-date" && (
        <span className="about-checked">
          · checked <Time at={said.checkedAt} hint={false} />
        </span>
      )}
      {said.status === "downloading" && (
        <>
          <progress className="about-progress" max={100} value={said.percent} />
          <span className="about-checked">{Math.round(said.percent)}%</span>
        </>
      )}
      {failed && (
        <button
          type="button"
          className="about-link"
          onClick={() => void window.spi?.openExternal(`${RELEASES}${failed}`)}
        >
          Release page ↗
        </button>
      )}
      <span className="about-spacer" />
      {ready && (
        <button
          type="button"
          className="about-primary"
          disabled={shown?.kind === "asking" || shown?.kind === "restarting"}
          onClick={() => store.ask("about")}
        >
          Restart to update
        </button>
      )}
    </div>
  );
}

function LinkRow({ icon, label, onClick }: { icon: IconName; label: string; onClick(): void }) {
  return (
    <button type="button" className="about-row" onClick={onClick}>
      <span className="about-tile" aria-hidden>
        <Icon name={icon} size={17} />
      </span>
      <span className="about-row-label">{label}</span>
      <Icon name="external" size={16} className="about-row-out" />
    </button>
  );
}

/** About: which copy is running and whether a newer one is ready. It never interrupts. */
export function AboutSection() {
  const { snapshot } = useUpdates();
  const store = updateStore();
  const checking = snapshot?.status === "checking";
  return (
    <>
      <div className="about-card">
        <div className="about-head">
          <AppMark />
          <div className="about-name">
            <h2>SPI Code</h2>
            <Version snapshot={snapshot} />
          </div>
          {showsCheck(snapshot) && (
            <button
              type="button"
              className="about-check"
              disabled={!snapshot || checking || snapshot.status === "disabled"}
              onClick={() => store.check()}
            >
              {checking ? "Checking" : "Check for updates"}
            </button>
          )}
        </div>
        <Status />
      </div>
      <div className="about-links">
        {snapshot && !snapshot.dev && (
          <LinkRow
            icon="fileText"
            label="Release notes"
            onClick={() => void window.spi?.openExternal(`${RELEASES}${snapshot.version}`)}
          />
        )}
        <LinkRow icon="scale" label="Third-party notices" onClick={store.notices} />
      </div>
    </>
  );
}
