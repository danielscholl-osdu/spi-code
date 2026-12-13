// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { blocksWatch, type SweepProgress } from "@spi-code/contracts";
import { useEffect, useId, useState } from "react";
import { useStore } from "zustand";
import { hasSweepSnapshot, watchStore } from "../../store/watch.js";
import { clockTime } from "../../time.js";
import { Icon } from "../icons/Icon.js";
import { settled } from "./words.js";
import "./sweep.css";

const readFailed = (source: SweepProgress["sources"][number]) =>
  source.state === "failed" || (source.state === "cut" && !!source.incomplete.failed);

function useSweepClock(cooldown: number | null | undefined, next: string | null | undefined) {
  const [, setTick] = useState(Date.now);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const now = Date.now();
      setTick(now);
      const future = [cooldown, next ? Date.parse(next) : null].filter(
        (at): at is number => at !== null && at !== undefined && at > now,
      );
      timer = setTimeout(tick, Math.min(30_000, ...future.map((at) => at - now)));
    };
    tick();
    return () => clearTimeout(timer);
  }, [cooldown, next]);
  return Date.now();
}

function useSweepAction(store: typeof watchStore) {
  const state = useStore(store);
  const { sweep, progress, snapshot, sweepRequest, sweepRequestError, setup } = state;
  const now = useSweepClock(sweep?.forceCooldownUntil, sweep?.nextSweepAt);
  const disconnected = sweep === null;
  const notReady = !setup?.watchReady || setup.tools.some(blocksWatch);
  const running = progress?.outcome === "running" ? progress : null;
  const last = sweep?.lastSweep;
  const requested = last?.requested ? last : null;
  const saved =
    requested?.outcome === "committed" &&
    progress?.sweep === requested.sweep &&
    progress.outcome === "committed" &&
    hasSweepSnapshot(snapshot, requested);
  const waitingForSnapshot = requested?.outcome === "committed" && !saved;
  const cooldownUntil = sweep?.forceCooldownUntil ?? 0;
  const cooldown = cooldownUntil > now;
  const disabled =
    disconnected || notReady || !!running || !!sweepRequest || waitingForSnapshot || cooldown;
  const failed =
    progress?.outcome !== "running" ? (progress?.sources.filter(readFailed) ?? []) : [];
  const send = async (readAgain: boolean) => {
    try {
      const request = store.getState();
      await (readAgain ? request.requestReadAgain() : request.requestSweepNow());
    } catch {
      // The store reports send failures without exposing transport details.
    }
  };
  return {
    sweep,
    progress,
    snapshot,
    sweepRequest,
    sweepRequestError,
    setup,
    now,
    disconnected,
    notReady,
    running,
    last,
    requested,
    saved,
    waitingForSnapshot,
    cooldown,
    cooldownUntil,
    disabled,
    failed,
    send,
  };
}

/**
 * Settings' form: the Schedule heading's one action, with a link or a short note beside it. The
 * last sweep's outcome is the Last sweep tile's, so it says no completion sentence of its own.
 */
export function SettingsSweepNow({
  store = watchStore,
  onViewSweep,
  onOpenReadiness,
}: {
  store?: typeof watchStore;
  onViewSweep(): void;
  onOpenReadiness(): void;
}) {
  const action = useSweepAction(store);
  const { disconnected, notReady, running, last, failed, cooldown, now } = action;
  const statusId = useId();
  const known = action.setup !== null && !disconnected;
  const stopped = !!last && last.outcome !== "committed";
  const signin = failed.some((source) => source.state === "failed" && source.code === "signin");
  const readAgain =
    known &&
    !notReady &&
    !running &&
    (stopped || failed.some((source) => !(source.state === "failed" && source.code === "signin")));
  const label = running
    ? action.snapshot === null
      ? "First sweep"
      : "Sweeping"
    : cooldown
      ? `Sweep again at ${clockTime(action.cooldownUntil, { now, hint: false })}`
      : readAgain
        ? "Read again"
        : "Sweep now";
  const link = (text: string, onClick: () => void) => (
    <button type="button" className="sweep-action-link" onClick={onClick}>
      {text}
    </button>
  );
  const note = !known ? action.setup !== null && disconnected && "Reconnecting to the host" : null;
  return (
    <div className="sweep-action" data-primary={(readAgain && !cooldown) || undefined}>
      {known &&
        (running
          ? link("View live sweep →", onViewSweep)
          : !notReady && stopped
            ? !action.sweepRequest && link("View sweep →", onViewSweep)
            : (notReady || signin) && link("Open Readiness →", onOpenReadiness))}
      {note && (
        <span id={statusId} role="status" className="sweep-action-note">
          {note}
        </span>
      )}
      {action.sweepRequestError && (
        <span role="alert" className="sweep-action-note">
          Sweep didn&apos;t send
        </span>
      )}
      <button
        type="button"
        className="sweep-action-button"
        disabled={action.disabled}
        aria-describedby={note ? statusId : undefined}
        onClick={() => action.send(readAgain)}
      >
        {!running && <Icon name="refresh" size={14} />}
        {label}
      </button>
    </div>
  );
}

/**
 * Evidence's form; the caller closes its surface before opening the sweep. Without `onViewSweep`,
 * as on the sweep's own Evidence, it offers no link to the sweep.
 */
export function SweepNow({
  store = watchStore,
  onViewSweep,
  onOpenReadiness,
}: {
  store?: typeof watchStore;
  onViewSweep?: (() => void) | undefined;
  onOpenReadiness(): void;
}) {
  const {
    sweep,
    progress,
    snapshot,
    sweepRequest,
    sweepRequestError,
    setup,
    now,
    disconnected,
    notReady,
    running,
    requested,
    saved,
    waitingForSnapshot,
    cooldown,
    disabled,
    send,
  } = useSweepAction(store);
  const statusId = useId();
  const readAgain = progress?.outcome !== "running" && !!progress?.sources.some(readFailed);
  const label =
    running && !disconnected
      ? `${snapshot === null ? "First sweep running" : "Sweeping"} · ${settled(running)} of ${running.sources.length}`
      : readAgain
        ? "Read again"
        : "Sweep now";
  const next =
    snapshot && sweep?.nextSweepAt && Date.parse(sweep.nextSweepAt) > now
      ? sweep.nextSweepAt
      : null;
  const failures =
    progress && requested && progress.sweep === requested.sweep
      ? progress.sources.filter(readFailed).length
      : 0;
  const view = (live = false) =>
    onViewSweep && (
      <button type="button" className="sweep-now-view" onClick={onViewSweep}>
        {live ? "View live sweep →" : "View sweep →"}
      </button>
    );
  const feedback =
    setup === null ? null : disconnected ? (
      "Reconnecting to the host."
    ) : notReady ? (
      <>
        Watch is not ready.{" "}
        <button type="button" className="sweep-now-readiness" onClick={onOpenReadiness}>
          Open Readiness.
        </button>
      </>
    ) : running ? (
      view(true)
    ) : waitingForSnapshot ? (
      "Waiting for saved sweep."
    ) : sweepRequest ? (
      "Requesting sweep."
    ) : requested && saved ? (
      <>
        Sweep saved at{" "}
        <time dateTime={requested.endedAt}>
          {clockTime(requested.endedAt, { now, hint: false })}
        </time>
        {failures > 0 ? ` · ${failures} ${failures === 1 ? "source" : "sources"} failed. ` : "."}
        {failures > 0 && view()}
      </>
    ) : requested && requested.outcome !== "committed" ? (
      <>
        Sweep stopped.{" "}
        {next && (
          <>
            Next attempt at <time dateTime={next}>{clockTime(next, { now, hint: false })}</time>.{" "}
          </>
        )}
        {view()}
      </>
    ) : null;
  return (
    <div className="sweep-now">
      <button
        type="button"
        disabled={disabled}
        title={cooldown ? "A sweep just ran." : undefined}
        aria-describedby={statusId}
        onClick={() => send(readAgain)}
      >
        {label}
      </button>
      <div id={statusId} role="status" className="sweep-now-status">
        {feedback && <p>{feedback}</p>}
        {setup !== null && !disconnected && sweep?.remaining === null && (
          <p>GitHub budget not reported yet.</p>
        )}
      </div>
      {sweepRequestError && <p role="alert">{sweepRequestError}</p>}
    </div>
  );
}
