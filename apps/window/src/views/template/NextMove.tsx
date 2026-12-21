// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { useEffect, useRef, useState } from "react";
import { useOpenSelection } from "../../app/navigation.js";
import { Icon } from "../../components/icons/Icon.js";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { plainTitle } from "../../text.js";
import { AskAboutThis, useAskAbout } from "../../threads/AskAboutThis.js";
import { openRollout, type Rollout, useRollout } from "../../threads/rollout.js";
import { dayClock } from "../../time.js";
import { GapMark } from "../today/marks.js";
import type { Projection, Todo } from "./projection.js";
import { Mark, Name, StatusWords } from "./TodoCells.js";

type TodoRow = Todo["rows"][number];

/** The rollout's thread, from the card's head and the forks-behind row; it only navigates. */
function RolloutLink({ rollout }: { rollout: Rollout }) {
  return (
    <button type="button" className="template-thread-link" onClick={() => openRollout(rollout.sha)}>
      {rollout.sent === false ? "Plan rollout ›" : `${rollout.title} ›`}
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

const NEXT_MOVE_TARGET = {
  subject: "place:engineering-system",
  label: "Next move",
  scope: "template",
};

/** Every fork not yet green on latest and the release PR, most urgent first; links only. */
export function NextMove({
  todo,
  nextSync,
  snapshot,
}: {
  todo: Todo | undefined;
  nextSync: Projection["nextSync"] | undefined;
  snapshot: Pick<ViewSnapshot, "briefing">;
}) {
  const marked = useOpenSelection();
  const selected = marked?.kind === "item" && marked.id === "rollout";
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (selected) card.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const rows = todo?.rows ?? [];
  const idle = todo?.idle;
  const rollout = useRollout(snapshot)?.rollout;
  const ask = useAskAbout(NEXT_MOVE_TARGET);
  if (rows.length === 0 && !idle && !rollout) return null;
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
          {ask && <AskAboutThis ask={ask} />}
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
