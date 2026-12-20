// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  RolloutBoard as Board,
  Card,
  RolloutBoardRow,
  ThreadRollouts,
} from "@spi-code/contracts";
import { Fragment, useState } from "react";
import { clockTime } from "../time.js";
import { cardDetail } from "./CardRows.js";
import { CardActions } from "./CardStrip.js";
import { bindingLine, cardStateWords, runLabel } from "./cards.js";
import type { CardDecisionState } from "./store.js";
import "./rollout-board.css";

const GROUPS = {
  "Ready to merge": "ready to merge",
  "Waiting for you": "waiting for you",
  "Merged, verifying": "merged, verifying",
  "Needs your review on GitHub": "need review",
  Running: "running",
  Held: "held",
  "Not started": "not started",
  "Not read": "not read",
  Done: "done",
} satisfies Record<RolloutBoardRow["group"], string>;
const GROUP_ORDER = Object.keys(GROUPS) as (keyof typeof GROUPS)[];

export function rolloutRequest(
  row: RolloutBoardRow,
  offers: Pick<ThreadRollouts, "sync" | "merge" | "fork">,
) {
  if (offers.fork && row.repo.toLowerCase() !== offers.fork.toLowerCase()) return;
  if (row.action === "merge" && offers.merge && row.pr)
    return {
      label: "Merge",
      message: `Merge the template PR on ${row.service} (#${row.pr.number}).`,
    };
  if (row.action === "sync" && offers.sync)
    return { label: "Sync", message: `Sync Template on ${row.service}.` };
}

export function RolloutBoard({
  board,
  offers,
  decisions,
  busy,
  onAsk,
  onDecide,
  onOpenLink,
}: {
  board: Board;
  offers: Pick<ThreadRollouts, "sync" | "merge" | "fork">;
  decisions: Readonly<Record<string, Readonly<Record<string, CardDecisionState>>>>;
  busy: boolean;
  onAsk(message: string): void;
  onDecide(card: Card, decision: "approve" | "decline"): void;
  onOpenLink(url: string): void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const lanes =
    typeof board.laneRoom === "string"
      ? board.laneRoom
      : `${board.laneRoom.available} of ${board.laneRoom.cap}`;
  const groups = GROUP_ORDER.map((group) => ({
    group,
    rows: board.rows.filter((row) => row.group === group),
  }));
  const synced = board.rows.filter(({ sync }) => sync?.synced || sync?.result === "success").length;
  const checksGreen = board.rows.filter(
    ({ checks }) => typeof checks === "object" && checks.total > 0 && checks.total === checks.green,
  ).length;
  const target = board.target === "not read" ? board.target : board.target.slice(0, 7);
  const title = `Rollout · osdu-spi ${target} → ${board.rows.length} forks`;
  return (
    <section className="rollout-board" aria-label={title}>
      <header>
        <h2 title={board.target}>{title}</h2>
        <span>
          lane room {lanes} ·{" "}
          {board.readAt ? `read ${clockTime(board.readAt, { hint: false })}` : "not read"}
        </span>
      </header>
      <div className="rollout-summary">
        {synced > 0 && <span data-group="Done">{synced} synced</span>}
        {checksGreen > 0 && <span data-group="Done">{checksGreen} checks green</span>}
        {board.rows.some(({ group }) => group !== "Not read") &&
          !board.rows.some(({ group }) => group === "Done" || group === "Merged, verifying") && (
            <span data-group="Done">0 merged</span>
          )}
        {groups
          .filter(({ rows }) => rows.length > 0)
          .map(({ group, rows }) => (
            <span key={group} data-group={group}>
              {rows.length} {GROUPS[group]}
            </span>
          ))}
      </div>
      <section className="rollout-table-scroll" aria-label="Rollout forks">
        <table>
          <thead>
            <tr>
              {["Fork", "Sync", "PR", "Required checks", "Review", "Verify", "Next"].map(
                (column) => (
                  <th key={column} scope="col">
                    {column}
                  </th>
                ),
              )}
            </tr>
          </thead>
          {groups.map(
            ({ group, rows }) =>
              rows.length > 0 && (
                <tbody key={group} data-group={group}>
                  <tr className="rollout-group">
                    <th colSpan={7} scope="rowgroup">
                      {group}
                    </th>
                  </tr>
                  {rows.map((row) => {
                    const { card, checks, pr, repo, service, sync } = row;
                    const pending = card?.state === "pending";
                    const waiting = card?.state === "waiting";
                    const open = expanded[repo] ?? (pending && card.tool === "merge_pr");
                    const request = rolloutRequest(row, offers);
                    const button = (url: string, label: string, title?: string) => (
                      <button
                        type="button"
                        className="thread-card-link"
                        title={title}
                        onClick={() => onOpenLink(url)}
                      >
                        {label}
                      </button>
                    );
                    return (
                      <Fragment key={repo}>
                        <tr data-expanded={open || undefined}>
                          <th scope="row">
                            <button
                              type="button"
                              className="rollout-fork"
                              aria-expanded={open}
                              onClick={() =>
                                setExpanded((current) => ({ ...current, [repo]: !open }))
                              }
                            >
                              <span aria-hidden>{open ? "▾" : "▸"}</span> {service}
                            </button>
                          </th>
                          <td>
                            {sync
                              ? sync.url
                                ? button(
                                    sync.url,
                                    sync.result === "success" ? "✓ success" : sync.result,
                                    runLabel(sync.url),
                                  )
                                : sync.result
                              : "—"}
                          </td>
                          <td>{pr ? button(pr.url, `#${pr.number}`) : "—"}</td>
                          <td>
                            {typeof checks === "object"
                              ? `${checks.total > 0 && checks.green === checks.total ? "✓ " : ""}${checks.green} of ${checks.total} green`
                              : (checks ?? "—")}
                          </td>
                          <td>{row.review === "approved" ? "✓ approved" : (row.review ?? "—")}</td>
                          <td>
                            {row.verify?.url
                              ? button(row.verify.url, row.verify.text)
                              : (row.verify?.text ?? "—")}
                          </td>
                          <td>
                            {row.merged && <p>merged {row.merged.slice(0, 7)}</p>}
                            {row.reason ??
                              (card &&
                              (waiting ||
                                row.group === "Running" ||
                                row.group === "Waiting for you")
                                ? cardStateWords(card)
                                : undefined)}
                            {row.reason && waiting && row.reason !== cardStateWords(card) && (
                              <p>{cardStateWords(card)}</p>
                            )}
                            {row.carried && (
                              <p className="rollout-carried">
                                carries {row.carried.slice(0, 7)}, newer than the target
                              </p>
                            )}
                            {row.action === "review" && pr && button(`${pr.url}/files`, "Review ↗")}
                            {request && (
                              <button
                                type="button"
                                className="rollout-request"
                                disabled={busy}
                                onClick={() => onAsk(request.message)}
                              >
                                {request.label}
                              </button>
                            )}
                            {!!row.after?.length && <p>after {row.after.join(", ")}</p>}
                            {(pending || waiting) && card && (
                              <CardActions
                                card={card}
                                decision={decisions[card.threadId]?.[card.id]}
                                onDecide={onDecide}
                              />
                            )}
                          </td>
                        </tr>
                        {open && (
                          <tr className="rollout-details">
                            <td colSpan={7}>
                              {card ? (
                                <>
                                  <p>{bindingLine(card)}</p>
                                  {cardDetail(card, onOpenLink)}
                                </>
                              ) : (
                                <p>{row.reason ?? "No card raised"}</p>
                              )}
                              {!!row.prEvidence?.length && <p>{row.prEvidence.join(" · ")}</p>}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              ),
          )}
        </table>
      </section>
    </section>
  );
}
