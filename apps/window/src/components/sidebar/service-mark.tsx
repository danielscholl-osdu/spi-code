// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow, ServiceView, ViewSnapshot } from "@spi-code/contracts";
import { Icon } from "../icons/Icon.js";
import "./sidebar.css";

export type ServiceMarkView =
  | { kind: "count"; tone: "error" | "warning"; count: number; atLeast?: true; label: string }
  | { kind: "alert"; tone: "warning"; label: string }
  | { kind: "refresh"; tone: "work"; label: string }
  | { kind: "check"; tone: "success"; label: string };

const NOT_READ: ServiceMarkView = { kind: "alert", tone: "warning", label: "Not read" };

function countMark(count: number, blocked: boolean, atLeast: boolean): ServiceMarkView {
  const n = `${count}${atLeast ? "+" : ""}`;
  return {
    kind: "count",
    tone: blocked ? "error" : "warning",
    count,
    ...(atLeast ? { atLeast: true as const } : {}),
    label: blocked ? `${n} blocked or waiting on you` : `${n} waiting on you`,
  };
}

const heldRow = (rows: readonly ServiceRow[]) => rows.some((row) => row.held);

/** What the page read only in part: a source not read, rows kept from an older read, or a total that may hide more. */
function partial({ chips, gaps, overview }: ServiceView): boolean {
  return (
    gaps.length > 0 ||
    overview.calm === "partial" ||
    chips.blocked.atLeast ||
    chips.todo.atLeast ||
    overview.sections.some(({ held, rows }) => held !== undefined || heldRow(rows)) ||
    (overview.after ?? []).some(({ held, rows }) => (held?.length ?? 0) > 0 || heldRow(rows))
  );
}

/** Work of the fork's own in flight: a row its Automation proves running this sweep. */
const working = ({ overview }: ServiceView) =>
  overview.sections.some(
    ({ id, rows }) => id === "moving" && rows.some(({ tone, held }) => tone === "work" && !held),
  );

/**
 * A service's one mark: Blocked and To do summed, red when any is proven Blocked; else the
 * triangle when anything was not read; else running; else the check. A service the sweep gave no
 * home draws none, and a home from before the page keeps its own count or triangle and no check.
 */
export function serviceMark(
  snapshot: ViewSnapshot | undefined,
  service: string,
): ServiceMarkView | undefined {
  const found = snapshot?.services?.find((entry) => entry.service === service);
  const home = found?.home;
  const view = found?.view;
  if (!view) {
    if (home?.mark.kind === "count")
      return countMark(home.mark.count, home.mark.tone === "error", false);
    return home?.mark.kind === "unread" ? NOT_READ : undefined;
  }
  const { blocked, todo } = view.chips;
  const count = blocked.n + todo.n;
  if (count) return countMark(count, blocked.n > 0, blocked.atLeast || todo.atLeast);
  if (home?.mark.kind === "unread" || partial(view)) return NOT_READ;
  if (working(view)) return { kind: "refresh", tone: "work", label: "Work is running" };
  return { kind: "check", tone: "success", label: "Nothing waiting on you" };
}

/** The mark as the sidebar's row and Find's result draw it. */
export function ServiceMark({ mark }: { mark: ServiceMarkView | undefined }) {
  if (!mark) return null;
  return (
    <span
      className="sidebar-mark"
      data-mark={mark.kind}
      data-tone={mark.tone}
      data-fill={(mark.kind === "count" && mark.tone === "error") || undefined}
      role="img"
      aria-label={mark.label}
      title={mark.label}
    >
      {mark.kind === "count" ? (
        `${mark.count}${mark.atLeast ? "+" : ""}`
      ) : mark.kind === "check" ? (
        <Icon name="check" size={15} stroke={2} />
      ) : mark.kind === "refresh" ? (
        <Icon name="refresh" size={14} stroke={2} />
      ) : (
        <Icon name="alert" size={15} stroke={2} />
      )}
    </span>
  );
}
