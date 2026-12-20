// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Link } from "@spi-code/contracts";
import { useNow } from "../../components/evidence/useNow.js";
import { Icon } from "../../components/icons/Icon.js";
import { plainTitle } from "../../text.js";
import { dayClock } from "../../time.js";
import { ageWords } from "./State.js";
import "./template.css";

/** One Next move row as both its tables draw it: the Template tab's and a rollout's. */
export interface TodoCellRow {
  kind: "fork" | "group" | "release";
  verb?: string | undefined;
  name: string;
  tone: "failed" | "not-read" | "behind" | "verifying" | "release" | "running";
  link?: Link | undefined;
  members?: readonly unknown[] | undefined;
  status: string;
  lead?: { words: string; tone: "ok" | "plain" } | undefined;
  since?: string | undefined;
  opens?: string | undefined;
}

/** A row's status reads in its tone only when something is wrong or running; a PR in review stays quiet. */
function statusTone(row: TodoCellRow): "failed" | "verifying" | "warn" | "quiet" {
  if (row.tone === "failed" || row.tone === "verifying") return row.tone;
  if (row.tone === "not-read" || (row.tone === "behind" && !row.link && !row.members))
    return "warn";
  return "quiet";
}

/** The status, with the words that lead it set apart: approved in green, review required plain. */
function Words({ row }: { row: TodoCellRow }) {
  const status = plainTitle(row.status);
  const lead = row.lead && plainTitle(row.lead.words);
  if (!row.lead || !lead || !status.startsWith(lead)) return <>{status}</>;
  return (
    <>
      <span className="todo-lead" data-tone={row.lead.tone}>
        {lead}
      </span>
      {status.slice(lead.length)}
    </>
  );
}

export function StatusWords({ row }: { row: TodoCellRow }) {
  const now = useNow(60_000);
  return (
    <span className="todo-status" data-tone={statusTone(row)}>
      <Words row={row} />
      {row.since && (
        <>
          {/\s/.test(row.status) ? " · " : " "}
          <time dateTime={row.since} title={dayClock(row.since)}>
            {ageWords(row.since, now)}
          </time>
        </>
      )}
      {row.opens && (
        <>
          {" · opens "}
          <time dateTime={row.opens}>{dayClock(row.opens)}</time>
        </>
      )}
    </span>
  );
}

export function Mark({ row }: { row: TodoCellRow }) {
  return row.kind === "release" ? (
    <span className="todo-mark" data-tone="release" aria-hidden="true">
      <Icon name="tag" size={12} stroke={2.2} />
    </span>
  ) : (
    <i className="todo-mark" data-tone={row.tone} aria-hidden="true" />
  );
}

export function Name({ row }: { row: TodoCellRow }) {
  return (
    <>
      {row.verb && (
        <>
          <span className="todo-verb">{row.verb}</span>{" "}
        </>
      )}
      {row.name}
    </>
  );
}
