// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type JobMark, type JobPart, joinsPart } from "@spi-code/contracts";
import { Fragment } from "react";
import { Icon, type IconName } from "../components/icons/Icon.js";
import { Spinner } from "./parts.js";
import "./jobs.css";

const MARKS: Readonly<Record<Exclude<JobMark, "spin">, IconName>> = {
  command: "term",
  wait: "clock",
  passed: "tick",
  failed: "circleX",
  unread: "alert",
  stopped: "stop",
  unknown: "help",
};

export function JobMarkIcon({ mark, size = 14 }: { mark: JobMark; size?: number }) {
  return (
    <span className="job-mark" data-mark={mark} aria-hidden="true">
      {mark === "spin" ? <Spinner size={size} /> : <Icon name={MARKS[mark]} size={size} />}
    </span>
  );
}

/** A job's words, dotted; `dots` is off where the words already carry their own joints. */
export function JobParts({ parts, dots = true }: { parts: readonly JobPart[]; dots?: boolean }) {
  return parts.map(({ text, tone, code }, at) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: a job's words are never reordered.
    <Fragment key={at}>
      {dots && joinsPart(parts, at) && " · "}
      <span
        className={code && "job-code"}
        data-tone={tone}
        data-lines={(code && text.includes("\n")) || undefined}
      >
        {text}
      </span>
    </Fragment>
  ));
}
