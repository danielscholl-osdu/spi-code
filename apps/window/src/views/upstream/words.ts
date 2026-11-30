// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  Link,
  UpstreamCount,
  UpstreamFigure,
  UpstreamGap,
  UpstreamRow,
} from "@spi-code/contracts";
import { and } from "../../components/evidence/today-gaps.js";
import { linkPillText } from "../../components/kit/LinkPill.js";
import { countText } from "../today/counts.js";

/** "12", "12+" when an unread source could raise it, "?" when that leaves nothing found. */
export const shown = (count: UpstreamCount) =>
  count.atLeast && count.n === 0 ? "?" : countText(count);

export const figureText = ({ count, word }: UpstreamFigure) =>
  [shown(count), word].filter(Boolean).join(" ");

export const gapText = (gaps: readonly UpstreamGap[]) => and(gaps.map(({ text }) => text));

/** Evidence at the first of a mark's sources. */
export const gapSelection = ([first]: readonly UpstreamGap[] = []) =>
  first && ({ kind: "gap", id: first.id } as const);

/** A commit's hash is on hover. */
export const itemLinkText = (link: Link) =>
  link.kind === "commit" ? "Commit" : linkPillText(link);

/** A row opens when core sent something to show under it. */
export const opens = ({ groups, rest, also }: UpstreamRow) =>
  !!groups?.length || rest !== undefined || !!also?.length;
