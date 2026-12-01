// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServicePart } from "@spi-code/contracts";
import { useNow } from "../../components/evidence/useNow.js";
import { plainTitle } from "../../text.js";
import { clockTime, dayClock } from "../../time.js";
import { relative } from "../today/parts.js";

function timeText({ at, as }: ServicePart, now: number): string | undefined {
  if (!at) return undefined;
  if (as === "clock") return clockTime(at, { hint: false });
  if (as === "in") return Date.parse(at) > now ? relative(at, now) : "due";
  const ago = relative(at, now);
  return as === "age" ? ago.replace(/ ago$/, "") : ago;
}

/** Core's parts as they read: "PR #82" and "3h". */
export const partTexts = (parts: readonly ServicePart[], now: number) =>
  parts.map((part) =>
    [part.text && plainTitle(part.text), timeText(part, now)].filter(Boolean).join(" "),
  );

/** Core's parts as one line: "PR #82 · 3h". */
export const partsText = (parts: readonly ServicePart[], now: number) =>
  partTexts(parts, now).join(" · ");

export function Parts({ parts }: { parts: readonly ServicePart[] }) {
  const now = useNow(60_000);
  const at = parts.find((part) => part.at)?.at;
  return <span {...(at ? { title: dayClock(at) } : {})}>{partsText(parts, now)}</span>;
}
