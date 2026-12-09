// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import type { ReactNode } from "react";
import { selectStrip } from "../../store/strip.js";
import { TimedText } from "../../time.js";
import { useNow } from "../evidence/useNow.js";
import { statusRows } from "../sidebar/status-marks.js";
import type { MemberPlace } from "./members.js";
import "./place.css";

const STATUS_ROW = {
  environment: "place:environment",
  engineering: "place:engineering-system",
  upstream: "place:upstream",
} as const;

export function PlaceHead({
  name,
  place,
  snapshot,
  heading,
}: {
  name: string;
  place: MemberPlace;
  snapshot: ViewSnapshot | undefined;
  /** The title row; null draws none, as inside a Today tab. */
  heading?: ReactNode;
}) {
  const now = useNow(30_000);
  const fields = snapshot && selectStrip(snapshot);
  const status =
    place === "security" || place === "line"
      ? undefined
      : statusRows(snapshot, now)[STATUS_ROW[place]];
  const field =
    place === "engineering"
      ? fields?.template
      : place === "environment"
        ? fields?.environment
        : undefined;
  const unread = snapshot?.briefing.places?.some(
    (row) => row.place === place && (row.unread?.areas.length ?? 0) > 0,
  );
  const statusWord = field?.text || status?.sentence || (unread ? "not read yet" : undefined);
  const title = heading === undefined ? <h1 data-place>{name}</h1> : heading;
  if (!snapshot) return title;
  return (
    <>
      {title}
      <div className="place-status" data-place-head={place} title={status?.sentence}>
        {statusWord && (
          <span className="place-status-word" data-tone={field?.tone}>
            <TimedText text={statusWord} hint={false} />
          </span>
        )}
      </div>
    </>
  );
}
