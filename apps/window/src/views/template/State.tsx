// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { openEvidence, routeHash } from "../../app/navigation.js";
import { useNow } from "../../components/evidence/useNow.js";
import { dayDateClock } from "../../time.js";
import type { Projection } from "./projection.js";

type Status = NonNullable<Projection["status"]>;

/** The name line says only whether the rollout is moving; a stop or a hold shows in the rows. */
export const stateWord = (state: Status["state"]) =>
  state === "current" ? "Current" : state === "not-read" ? "Not read" : "Rolling out";

const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

/** How long a rollout has run, in its two largest units: `6 days 8 hours`. */
export function lengthWords(since: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  if (minutes < 60) return count(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24)
    return minutes % 60
      ? `${count(hours, "hour")} ${count(minutes % 60, "minute")}`
      : count(hours, "hour");
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${count(days, "day")} ${count(hours % 24, "hour")}` : count(days, "day");
}

/** An age in its largest unit, as a status reads it: `20 min`, `3 hours`, `6 days`. */
export function ageWords(since: string, now: number): string {
  const minutes = Math.max(1, Math.floor((now - Date.parse(since)) / 60_000));
  if (minutes < 60) return `${minutes}\u00a0min`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? count(hours, "hour") : count(Math.floor(hours / 24), "day");
}

/** Rolling out or Current on the right of the name line, with when it began on hover and focus. */
export function RolloutState({ status, unsent = false }: { status: Status; unsent?: boolean }) {
  const now = useNow(60_000);
  const rolling = status.state !== "current" && status.state !== "not-read";
  const word = unsent && rolling ? "Not rolled out" : stateWord(status.state);
  const moving = rolling && !unsent;
  const since = moving ? status.started : status.state === "current" ? status.since : undefined;
  const began = since ? `${moving ? "Started" : "Finished"} ${dayDateClock(since)}` : undefined;
  const length = since && moving ? lengthWords(since, now) : undefined;
  return (
    <span
      className="template-state"
      data-state={unsent && rolling ? "not-rolled-out" : status.state}
    >
      {status.state === "not-read" ? (
        <a
          className="template-state-word"
          href={routeHash({ kind: "evidence" })}
          aria-label="Not read. Opens Evidence for the rollout"
          onClick={(event) => {
            event.preventDefault();
            openEvidence({ kind: "item", id: "rollout" });
          }}
        >
          <i aria-hidden="true" />
          {word}
        </a>
      ) : (
        <button
          type="button"
          className="template-state-word"
          aria-label={[word, began, length].filter(Boolean).join(", ")}
        >
          <i aria-hidden="true" />
          {word}
        </button>
      )}
      {began && (
        <span className="template-state-card" role="note">
          <b>
            {moving ? "Started" : "Finished"}{" "}
            <time dateTime={since}>{since && dayDateClock(since)}</time>
          </b>
          {length && <span>{length}</span>}
        </span>
      )}
    </span>
  );
}
