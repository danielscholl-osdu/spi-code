// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ReactNode, useEffect, useState } from "react";
import { Icon } from "../components/icons/Icon.js";
import { clockTime } from "../time.js";
import {
  aboutSays,
  RELEASES,
  restartWords,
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
    <svg className="about-mark" viewBox="0 0 128 128" width="40" height="40" aria-hidden="true">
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

/** The version, which copies itself and its commit; the commit shows only in the hover. */
function Version({ snapshot }: { snapshot: UpdateSnapshot | null }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  if (!snapshot) return <span className="about-version">Not read</span>;
  const version = `${snapshot.version}${snapshot.dev ? " dev" : ""}`;
  const text = `${version} · ${snapshot.commit}`;
  return (
    <button
      type="button"
      className="about-version"
      title={`Copy ${text}`}
      aria-label={copied ? "Copied" : `Copy version ${text}`}
      onClick={async () => {
        try {
          if (await window.spi?.writeClipboard?.(text)) setCopied(true);
        } catch {
          // Nothing copied: the version stays on screen to select by hand.
        }
      }}
    >
      {version}
      <Icon name={copied ? "check" : "copy"} size={12} />
    </button>
  );
}

const DOT: Partial<Record<UpdateSnapshot["status"], string>> = {
  "up-to-date": "ok",
  downloaded: "accent",
  error: "error",
};

/** About's one status line beside the version, and the action on the card's right. */
function useStatus(): { line: ReactNode; action: ReactNode } {
  const { snapshot, settled, answer } = useUpdates();
  const store = updateStore();
  if (!snapshot)
    return {
      line: (
        <span className="about-status" data-tone="muted">
          Not read
        </span>
      ),
      action: null,
    };
  const checking = snapshot.status === "checking";
  const check = showsCheck(snapshot) ? (
    <button
      type="button"
      className="about-button about-check"
      title={
        settled?.status === "up-to-date"
          ? `Last checked ${clockTime(settled.checkedAt, { hint: false })}`
          : undefined
      }
      disabled={checking || snapshot.status === "disabled"}
      onClick={() => store.check()}
    >
      {checking ? "Checking" : "Check for updates"}
    </button>
  ) : null;
  const shown = answer?.place === "about" ? answer.answer : null;
  const ready = snapshot.status === "downloaded" ? snapshot.updateVersion : null;
  if (ready && shown?.kind === "confirm")
    return {
      line: (
        <span
          className="about-status"
          data-tone="warning"
          data-restart-answer="confirm"
          role="alert"
          title={warningWords(shown.count)}
        >
          <span className="about-dot" aria-hidden />
          <span className="about-clip">{restartWords(shown.count)}</span>
        </span>
      ),
      action: (
        <span className="about-actions">
          <button
            type="button"
            className="about-button about-warning"
            onClick={() => void store.confirm()}
          >
            Restart now
          </button>
          <button type="button" className="about-button about-wide" onClick={store.notYet}>
            Not yet
          </button>
        </span>
      ),
    };
  const { said, text, tone } = aboutSays(snapshot, settled);
  const failed = said.status === "error" ? said.updateVersion : undefined;
  const words =
    said.status === "disabled" && said.reason === "switch" ? (
      <>
        Updates off · <code>SPI_CODE_DISABLE_AUTO_UPDATE</code> is set
      </>
    ) : ready && shown?.kind === "refused" ? (
      `Didn't restart · ${ready} is still ready`
    ) : (
      text
    );
  const line = (
    <span
      className="about-status"
      data-update-status={said.status}
      data-tone={ready && shown?.kind === "refused" ? "muted" : tone}
    >
      {said.status !== "available" && said.status !== "downloading" && (
        <span className="about-dot" data-dot={DOT[said.status]} aria-hidden />
      )}
      <span
        className="about-clip"
        role={ready && shown?.kind === "refused" ? "status" : undefined}
        title={typeof words === "string" ? words : undefined}
      >
        {words}
      </span>
      {said.status === "downloading" && (
        <>
          <progress className="about-progress" max={100} value={said.percent} />
          <span className="about-percent">{Math.round(said.percent)}%</span>
        </>
      )}
      {ready && (
        <>
          <span aria-hidden>·</span>
          <button
            type="button"
            className="about-link"
            onClick={() => void window.spi?.openExternal(`${RELEASES}${ready}`)}
          >
            Release notes ↗
          </button>
        </>
      )}
      {failed && (
        <>
          <span aria-hidden>·</span>
          <button
            type="button"
            className="about-link"
            onClick={() => void window.spi?.openExternal(`${RELEASES}${failed}`)}
          >
            Release page ↗
          </button>
        </>
      )}
    </span>
  );
  const action = ready ? (
    <button
      type="button"
      className="about-button about-primary about-wide"
      disabled={shown?.kind === "asking" || shown?.kind === "restarting"}
      onClick={() => store.ask("about")}
    >
      Restart to update
    </button>
  ) : (
    check
  );
  return { line, action };
}

/** About: which copy is running and whether a newer one is ready. It never interrupts. */
export function AboutSection() {
  const { snapshot } = useUpdates();
  const store = updateStore();
  const { line, action } = useStatus();
  return (
    <section className="about-card" aria-label="SPI Code">
      <AppMark />
      <div className="about-name">
        <h2>SPI Code</h2>
        <div className="about-line">
          <Version snapshot={snapshot} />
          <span aria-hidden>·</span>
          {line}
        </div>
        <button type="button" className="about-notices" onClick={store.notices}>
          Third-party notices ↗
        </button>
      </div>
      {action}
    </section>
  );
}
