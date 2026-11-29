// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { UpstreamCount, UpstreamFigure, UpstreamGap } from "@spi-code/contracts";
import { and } from "../../../components/evidence/today-gaps.js";
import { countText } from "../../today/counts.js";

/** "12", "12+" when an unread source could raise it, "?" when that leaves nothing found. */
export const shown = (count: UpstreamCount) =>
  count.atLeast && count.n === 0 ? "?" : countText(count);

export const figureText = ({ count, word }: UpstreamFigure) =>
  [shown(count), word].filter(Boolean).join(" ");

export const gapText = (gaps: readonly UpstreamGap[]) => and(gaps.map(({ text }) => text));
