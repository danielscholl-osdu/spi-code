// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { useEffect, useRef, useState } from "react";
import { useOpenSelection } from "../../app/navigation.js";
import { useNow } from "../../components/evidence/useNow.js";
import { Icon } from "../../components/icons/Icon.js";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { plainTitle } from "../../text.js";
import { openRollout, type Rollout, useRollout } from "../../threads/rollout.js";
import { dayClock } from "../../time.js";
import { GapMark } from "../today/marks.js";
import type { Projection, Todo } from "./projection.js";
import { ageWords } from "./State.js";

type TodoRow = Todo["rows"][number];

/** A row's status reads in its tone only when something is wrong or running; a PR in review stays quiet. */
function statusTone(row: TodoRow): "failed" | "verifying" | "warn" | "quiet" {
  if (row.tone === "failed" || row.tone === "verifying") return row.tone;
  if (row.tone === "not-read" || (row.tone === "behind" && !row.link && !row.members))
    return "warn";
  return "quiet";
}

/** The status, with the words that lead it set apart: approved in green, review required plain. */
function Words({ row }: { row: TodoRow }) {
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

function StatusWords({ row }: { row: TodoRow }) {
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

function Mark({ row }: { row: TodoRow }) {
  return row.kind === "release" ? (
    <span className="todo-mark" data-tone="release" aria-hidden="true">
      <Icon name="tag" size={12} stroke={2.2} />
    </span>
  ) : (
    <i className="todo-mark" data-tone={row.tone} aria-hidden="true" />
  );
}

function Name({ row }: { row: TodoRow }) {
  return (
    <>
      {row.verb && <span className="todo-verb">{row.verb} </span>}
      {row.name}
    </>
  );
}

/** The rollout's thread, from the card's head and the forks-behind row; it only navigates. */
function RolloutLink({ rollout }: { rollout: Rollout }) {
  return (
    <button type="button" className="template-thread-link" onClick={() => openRollout(rollout.sha)}>
      {`${rollout.title} ›`}
    </button>
  );
}

function Row({ row, at, rollout }: { row: TodoRow; at: number; rollout: Rollout | undefined }) {
  const [open, setOpen] = useState(false);
  const members = row.kind === "group" ? (row.members ?? []) : [];
  const toggle = (
    <span className="todo-chevron" aria-hidden="true">
      <Icon name="chevR" size={13} stroke={2.25} />
    </span>
  );
  return (
    <>
      <tr
        className="todo-row"
        data-row={at}
        data-kind={row.kind}
        data-tone={row.tone}
        title={row.hover?.split("\n").map(plainTitle).join("\n")}
      >
        <th scope="row">
          <span className="todo-name">
            <Mark row={row} />
            {members.length > 0 && rollout ? (
              <button
                type="button"
                className="todo-rollout"
                title={`Opens ${rollout.title}`}
                onClick={() => openRollout(rollout.sha)}
              >
                <Name row={row} />
                {" ›"}
              </button>
            ) : members.length > 0 ? (
              <button
                type="button"
                className="todo-group"
                aria-expanded={open}
                onClick={() => setOpen(!open)}
              >
                <Name row={row} />
                {toggle}
              </button>
            ) : (
              <Name row={row} />
            )}
          </span>
        </th>
        <td>{row.version && <code>{row.version}</code>}</td>
        <td className="todo-link">
          {row.link ? (
            <LinkPill link={row.link} />
          ) : row.tone === "not-read" ? (
            <GapMark
              what={`${row.name}'s template position`}
              selection={{ kind: "item", id: "rollout" }}
            />
          ) : members.length > 0 && rollout ? (
            <button
              type="button"
              className="todo-group todo-count"
              aria-expanded={open}
              aria-label={`${row.links ?? `${members.length} forks`}, one a line`}
              onClick={() => setOpen(!open)}
            >
              {row.links ?? "Forks"}
              {toggle}
            </button>
          ) : (
            row.links && <span className="todo-count">{row.links}</span>
          )}
        </td>
        <td>
          <StatusWords row={row} />
        </td>
      </tr>
      {open &&
        members.map(({ service, version, link, note }) => (
          <tr className="todo-row todo-row--member" key={service} data-member={service}>
            <th scope="row">
              <span className="todo-name">{service}</span>
            </th>
            <td>{version && <code>{version}</code>}</td>
            <td className="todo-link">{link && <LinkPill link={link} />}</td>
            <td>{note && <span className="todo-status">{plainTitle(note)}</span>}</td>
          </tr>
        ))}
    </>
  );
}

/** When the nightly sync runs next; amber while it would undo work on an open template PR. */
function NextSync({ sync }: { sync: NonNullable<Projection["nextSync"]> }) {
  if (!sync.at) return null;
  const words = `Next sync ${dayClock(sync.at)}`;
  return (
    <span
      className={sync.hot ? "kit-chip kit-chip--warn template-sync" : "kit-chip template-sync"}
      role="note"
      data-hot={sync.hot || undefined}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the chip's reason shows on focus as on hover
      tabIndex={0}
      title={sync.reason}
      aria-label={`${words}. ${sync.reason}`}
    >
      {words}
    </span>
  );
}

/** Every fork not yet green on latest and the release PR, most urgent first; links only. */
export function NextMove({
  todo,
  nextSync,
  snapshot,
}: {
  todo: Todo;
  nextSync: Projection["nextSync"] | undefined;
  snapshot: Pick<ViewSnapshot, "briefing">;
}) {
  const marked = useOpenSelection();
  const selected = marked?.kind === "item" && marked.id === "rollout";
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (selected) card.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const { rows, idle } = todo;
  const found = useRollout(snapshot);
  // A done rollout keeps its link only to the thread it already has.
  const rollout = found && (!found.rollout.done || found.thread) ? found.rollout : undefined;
  if (rows.length === 0 && !idle) return null;
  return (
    <section
      ref={card}
      className="card template-next"
      aria-label="Next move"
      data-item-id="rollout"
      data-selected={selected || undefined}
    >
      <header className="template-card-head">
        <h2 className="template-label">Next move</h2>
        <span className="template-card-acts">
          {nextSync && <NextSync sync={nextSync} />}
          {rollout && <RolloutLink rollout={rollout} />}
        </span>
      </header>
      {rows.length > 0 ? (
        <table className="template-table">
          <thead>
            <tr>
              <th scope="col">To do</th>
              <th scope="col">Version</th>
              <th scope="col">Link</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, at) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a row is its place in core's urgent order
              <Row row={row} at={at} key={at} rollout={rollout} />
            ))}
          </tbody>
        </table>
      ) : (
        idle && (
          <div className="todo-idle">
            <h3>{plainTitle(idle.title)}</h3>
            {idle.note && <p>{plainTitle(idle.note)}</p>}
            {idle.link && <LinkPill link={idle.link} label={idle.link.label} />}
          </div>
        )
      )}
    </section>
  );
}
