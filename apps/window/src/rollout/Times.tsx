// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutActivity, RolloutPage } from "@spi-code/contracts";
import { Fragment } from "react";
import { useNow } from "../components/evidence/useNow.js";
import { Icon, type IconName } from "../components/icons/Icon.js";
import { clockTime, dayClock, dayDateClock, dayLine, monthDay } from "../time.js";

const WEEK = 6 * 24 * 60 * 60_000;
const sameDay = (at: string, other: string | number) =>
  monthDay(at, typeof other === "number" ? other : Date.parse(other)) === "today";
const clock = (at: string) => clockTime(at, { now: Date.parse(at) });
const dated = (at: string, now: number) =>
  now - Date.parse(at) > WEEK ? dayDateClock(at) : dayClock(at);

/** Start and Finish, filled to now; a day beside each once the rollout spans two. */
export function TimeBar({ time }: { time: RolloutPage["time"] }) {
  const now = useNow(60_000);
  const { start, finish, kind } = time;
  const done = kind === "done";
  const days = start && !sameDay(start, finish ?? now);
  const word = (at: string) => (days || (done && !sameDay(at, now)) ? dated(at, now) : clock(at));
  const share =
    start && finish
      ? done
        ? 1
        : (now - Date.parse(start)) / Math.max(1, Date.parse(finish) - Date.parse(start))
      : 0;
  return (
    <div className="rp-time" data-done={done || undefined}>
      <div className="rp-track" aria-hidden="true">
        <span
          className="rp-track-fill"
          style={{ width: `${Math.max(0, Math.min(1, share)) * 100}%` }}
        />
        {start && <span className="rp-track-end" data-past="" style={{ left: 0 }} />}
        {finish && (
          <span
            className="rp-track-end"
            data-past={done ? "" : undefined}
            style={{ left: "100%" }}
          />
        )}
      </div>
      {start && (
        <span>
          Start <time dateTime={start}>{word(start)}</time>
        </span>
      )}
      {finish && (
        <span className="rp-finish">
          {kind === "after" ? "Finish after" : "Finish"}{" "}
          <time dateTime={finish}>{word(finish)}</time>
        </span>
      )}
    </div>
  );
}

const KINDS: Record<RolloutActivity["kind"], { icon?: IconName; tone: string }> = {
  Sent: { icon: "arrowR", tone: "work" },
  Ready: { icon: "eye", tone: "warning" },
  Approved: { icon: "thumbsUp", tone: "accent" },
  Merged: { icon: "merge", tone: "work" },
  Done: { tone: "success" },
  Failed: { icon: "alert", tone: "error" },
};

const dayName = (at: string, now: number) => {
  if (sameDay(at, now)) return "Today";
  const line = dayLine(at);
  return now - Date.parse(at) > WEEK ? line : line.split(/[\s,]/u)[0];
};

/** What GitHub shows was done, newest first; one fork's own lines when it alone is selected. */
export function Activity({
  activity,
  only,
}: {
  activity: readonly RolloutActivity[];
  only: string | undefined;
}) {
  const now = useNow(60_000);
  const lines = only ? activity.filter(({ services }) => services.includes(only)) : activity;
  const newest = lines[0];
  const oldest = lines.at(-1);
  const days = newest && oldest && !(sameDay(newest.at, oldest.at) && sameDay(newest.at, now));
  return (
    <section className="rp-activity" aria-label="Activity">
      <h2>Activity {only && <span>{only}</span>}</h2>
      {newest && (
        <ol>
          {lines.map((line, index) => {
            const { at, kind, services, by } = line;
            const before = lines[index - 1];
            const { icon, tone } = KINDS[kind];
            const names = services.join(", ");
            return (
              <Fragment key={`${at} ${kind} ${by ?? ""} ${services[0]}`}>
                {days && !(before && sameDay(before.at, at)) && (
                  <li className="rp-day">{dayName(at, now)}</li>
                )}
                <li className="rp-line" data-tone={tone}>
                  <time dateTime={at}>{clock(at)}</time>
                  {icon ? (
                    <Icon name={icon} size={16} />
                  ) : (
                    <span className="rp-disc" aria-hidden="true">
                      <Icon name="tick" size={10} stroke={4} />
                    </span>
                  )}
                  <b>
                    {kind}
                    {!only && services.length > 1 && ` ${services.length}`}
                  </b>
                  <span className="rp-names" title={only ? undefined : names}>
                    {!only && names}
                  </span>
                  <span className="rp-by">{by}</span>
                </li>
              </Fragment>
            );
          })}
        </ol>
      )}
    </section>
  );
}
