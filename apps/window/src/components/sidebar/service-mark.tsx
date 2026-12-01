// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceView, ViewSnapshot } from "@spi-code/contracts";
import { Icon } from "../icons/Icon.js";
import "./sidebar.css";

export type ServiceMarkView =
  | { kind: "count"; tone: "error" | "warning"; count: number; label: string }
  | { kind: "refresh"; tone: "work"; label: string }
  | { kind: "check"; tone: "success"; label: string }
  | { kind: "unread"; label: string };

/** Work of the fork's own: what its flow or Automation shows running, less the environment every fork shares. */
const working = ({ cells, overview }: ServiceView) =>
  cells.some(({ id, tone }) => id !== "environment" && tone === "work") ||
  overview.sections.some(
    ({ id, rows }) => id === "moving" && rows.some(({ tone }) => tone === "work"),
  );

/**
 * A service's one mark, read from its home: its Blocked and Waiting rows as a count, filled in the
 * error tone when any is Blocked; not read; what its page shows running; a check when it has none
 * of them. A service the sweep gave no home draws none.
 */
export function serviceMark(
  snapshot: ViewSnapshot | undefined,
  service: string,
): ServiceMarkView | undefined {
  const found = snapshot?.services?.find((entry) => entry.service === service);
  const mark = found?.home?.mark;
  switch (mark?.kind) {
    case "count":
      return {
        kind: "count",
        tone: mark.tone,
        count: mark.count,
        label:
          mark.tone === "error"
            ? `${mark.count} blocked or waiting on you`
            : `${mark.count} waiting on you`,
      };
    case "check":
      if (found?.view && working(found.view))
        return { kind: "refresh", tone: "work", label: "Work is running" };
      return { kind: "check", tone: "success", label: "Nothing waiting on you" };
    case "unread":
      return { kind: "unread", label: "Not read" };
    default:
      return undefined;
  }
}

/** The mark as the sidebar's row and Find's result draw it. */
export function ServiceMark({ mark }: { mark: ServiceMarkView | undefined }) {
  if (!mark) return null;
  return (
    <span
      className="sidebar-mark"
      data-mark={mark.kind}
      data-tone={mark.kind === "unread" ? undefined : mark.tone}
      data-fill={(mark.kind === "count" && mark.tone === "error") || undefined}
      role="img"
      aria-label={mark.label}
      title={mark.label}
    >
      {mark.kind === "count" ? (
        mark.count
      ) : mark.kind === "check" ? (
        <Icon name="check" size={15} stroke={2} />
      ) : mark.kind === "refresh" ? (
        <Icon name="refresh" size={14} stroke={2} />
      ) : (
        "⌀"
      )}
    </span>
  );
}
