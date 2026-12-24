// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow } from "@spi-code/contracts";
import { useNow } from "../../../components/evidence/useNow.js";
import { dayClock } from "../../../time.js";
import { GapMark } from "../../today/marks.js";
import { relative, StateChip } from "../../today/parts.js";
import { gapSelection, gapText } from "../../upstream/words.js";

const MARKS = { cross: "✕", tick: "✓", run: "◐" } as const;

/** Status as one word, where a count would only say one. */
export function OverviewStatus({
  states,
  gaps,
}: {
  states: NonNullable<ServiceRow["states"]>;
  gaps: ServiceRow["gaps"];
}) {
  return (
    <>
      {states.map(({ text, tone, mark }) => (
        <StateChip key={text} tone={tone}>
          {mark && <span aria-hidden="true">{MARKS[mark]} </span>}
          {text}
        </StateChip>
      ))}
      {!!gaps?.length && <GapMark what={gapText(gaps)} selection={gapSelection(gaps) ?? null} />}
    </>
  );
}

/** How a scheduled job's last run ended: "✓ passed 14h ago". */
export function LastRun({ last }: { last: NonNullable<ServiceRow["last"]> }) {
  const now = useNow(60_000);
  const { text, tone, at, gap } = last;
  return (
    <span className="service-last" {...(at ? { title: dayClock(at) } : {})}>
      {gap && <GapMark what={gap} />}
      {tone && (
        <span data-tone={tone} aria-hidden="true">
          {tone === "ok" ? "✓" : "✕"}{" "}
        </span>
      )}
      <span data-tone={tone === "bad" ? tone : undefined}>{text}</span>
      {at && ` ${relative(at, now)}`}
    </span>
  );
}
