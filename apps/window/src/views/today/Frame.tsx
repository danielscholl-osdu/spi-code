// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ReactNode } from "react";
import { PaneTitle } from "../../app/title-row.js";
import { Icon } from "../../components/icons/Icon.js";
import { dayLine } from "../../time.js";
import type { TodayRead } from "./read.js";

/** The title row's end: what was not read, and the place's own control. */
function ReadEnd({
  read,
  onOpenEvidence,
  children,
}: {
  read: TodayRead;
  onOpenEvidence: () => void;
  children?: ReactNode;
}) {
  if (read.gaps.length === 0) return children;
  const gaps = `Not read: ${read.gaps.map(({ text }) => text).join(", ")}`;
  return (
    <span className="today-read">
      <button
        type="button"
        className="today-read-gap today-tipped"
        data-tip={gaps}
        aria-label={`${read.gaps.length} not read. ${gaps}. Opens Evidence for the whole sweep`}
        onClick={onOpenEvidence}
      >
        <Icon name="alert" size={14} stroke={2} />
        {read.gaps.length} not read
      </button>
      {children}
    </span>
  );
}

/** A place top to bottom: the title row with the date and what was not read, then its body. */
export function TodayFrame({
  name = "Today",
  end: control,
  read,
  onOpenEvidence,
  children,
}: {
  name?: string;
  /** The title row's last control: the place's pin. */
  end?: ReactNode;
  read: TodayRead;
  onOpenEvidence: () => void;
  children: ReactNode;
}) {
  const end = (
    <ReadEnd read={read} onOpenEvidence={onOpenEvidence}>
      {control}
    </ReadEnd>
  );
  const title = (
    <PaneTitle end={end}>
      <h1 data-place>{name}</h1>
      {read.sweptAt ? (
        <time className="today-date" dateTime={read.sweptAt}>
          {dayLine(read.sweptAt)}
        </time>
      ) : (
        <span className="today-date">{dayLine(Date.now())}</span>
      )}
    </PaneTitle>
  );
  if (!read.sweptAt)
    return (
      <>
        {title}
        {children}
      </>
    );
  return (
    <section className="place" aria-label={name}>
      {title}
      <section className="place-reading today-frame" aria-label={`${name} reading`}>
        {children}
      </section>
    </section>
  );
}
