// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  RolloutBoard as Board,
  Card,
  Link,
  RolloutBoardRow,
  ThreadRollouts,
} from "@spi-code/contracts";
import { Fragment, useState } from "react";
import { LinkPill } from "../components/kit/LinkPill.js";
import { clockTime } from "../time.js";
import { Mark, Name, StatusWords, type TodoCellRow } from "../views/template/TodoCells.js";
import { cardDetail } from "./CardRows.js";
import { CardActions } from "./CardStrip.js";
import { bindingLine } from "./cards.js";
import { openRollout } from "./rollout.js";
import type { CardDecisionState } from "./store.js";
import "./rollout-board.css";

const ORDER: readonly RolloutBoardRow["group"][] = [
  "Not read",
  "Waiting for you",
  "Ready to merge",
  "Needs your review on GitHub",
  "Held",
  "Not started",
  "Running",
  "Merged, verifying",
];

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

const red = (row: RolloutBoardRow) => !!row.tone || !!row.stop;
const rank = (row: RolloutBoardRow) => (red(row) ? -1 : ORDER.indexOf(row.group));
const short = (sha: string | undefined) => sha?.slice(0, 7);

function verb(row: RolloutBoardRow): string | undefined {
  if (row.group === "Waiting for you") return "Approve";
  if (row.group === "Needs your review on GitHub") return "Review";
  if (row.action === "merge") return "Merge";
  if (row.action === "sync") return "Sync";
}

function tone(row: RolloutBoardRow): TodoCellRow["tone"] {
  if (red(row)) return "failed";
  if (row.group === "Not read") return "not-read";
  if (row.group === "Merged, verifying") return "verifying";
  if (row.group === "Running") return "running";
  return "behind";
}

function link(row: RolloutBoardRow): Link | undefined {
  if (row.pr && row.group !== "Merged, verifying")
    return { kind: "pr", label: `#${row.pr.number}`, url: row.pr.url };
  if (row.verify?.url) return { kind: "run", label: "CI run", url: row.verify.url };
  if (row.sync?.url) return { kind: "run", label: "Sync Template run", url: row.sync.url };
  if (row.pr) return { kind: "pr", label: `#${row.pr.number}`, url: row.pr.url };
}

/** A pending card's words: what it binds, said the way the row says the rest. */
function cardWords(row: RolloutBoardRow, card: Card): string {
  if (card.tool !== "merge_pr") return `sync card: Sync Template on ${row.service}`;
  const bound = card.bindings.find(({ name }) => name === "headSha")?.value;
  const head = short(typeof bound === "string" ? bound : undefined);
  const checks =
    typeof row.checks === "object" ? `, checks ${row.checks.green} of ${row.checks.total}` : "";
  const review = row.review ? `, ${row.review}` : "";
  return `merge card: PR #${row.pr?.number ?? "?"}${head ? ` at head ${head}` : ""} into main${checks}${review}`;
}

function cells(row: RolloutBoardRow): TodoCellRow {
  const status =
    row.card?.state === "pending"
      ? cardWords(row, row.card)
      : (row.status ?? row.reason ?? row.group.toLowerCase());
  return {
    kind: "fork",
    verb: verb(row),
    name: row.service,
    tone: tone(row),
    link: link(row),
    status,
    lead: row.lead && status.startsWith(row.lead) ? { words: row.lead, tone: "ok" } : undefined,
    since: row.since,
    opens: row.opens,
  };
}

/** What the board read for one fork: the card's binding and receipt, the PR's checks, the runs. */
function Evidence({ row, onOpenLink }: { row: RolloutBoardRow; onOpenLink(url: string): void }) {
  const { card } = row;
  const merged = row.merged && short(row.merged);
  return (
    <div className="rollout-evidence">
      {row.stop && <p className="rollout-stop">stop: {row.stop}</p>}
      {card ? (
        <>
          <p>{bindingLine(card)}</p>
          {(card.tool !== "merge_pr" ||
            card.state !== "applied" ||
            row.merged === card.outcome?.mergeSha) &&
            cardDetail(card, onOpenLink)}
        </>
      ) : (
        <p>no card raised</p>
      )}
      {merged && (
        <p>
          merged {merged}{" "}
          {row.receipt === "card" ? "by a card in this app" : "on GitHub outside the app"}
        </p>
      )}
      {!!row.prEvidence?.length && <p>{row.prEvidence.join(" · ")}</p>}
      {row.verify && <p>on main: {row.verify.text}</p>}
      {!!row.after?.length && <p>merges after {row.after.join(", ")}</p>}
      {row.carried && <p>PR carries {short(row.carried)}, newer than this rollout</p>}
      <p className="rollout-links">
        {row.sync?.url && (
          <LinkPill link={{ kind: "run", label: "Sync Template run", url: row.sync.url }} />
        )}
        {row.verify?.url && (
          <LinkPill link={{ kind: "run", label: "CI run", url: row.verify.url }} />
        )}
      </p>
    </div>
  );
}

type Line =
  | { kind: "fork"; row: RolloutBoardRow }
  | { kind: "review"; rows: RolloutBoardRow[]; status: string };

/** Rows in the thread's order; review rows that share their checks word fold into one (T23). */
function lines(rows: readonly RolloutBoardRow[]): Line[] {
  const shown = rows
    .filter(({ group }) => group !== "Done")
    .map((row, at) => ({ row, at }))
    .sort((a, b) => rank(a.row) - rank(b.row) || a.at - b.at)
    .map(({ row }) => row);
  const folds = new Map<string, RolloutBoardRow[]>();
  for (const row of shown)
    if (row.group === "Needs your review on GitHub" && !red(row)) {
      const key = row.status ?? "";
      folds.set(key, [...(folds.get(key) ?? []), row]);
    }
  const out: Line[] = [];
  const placed = new Set<string>();
  for (const row of shown) {
    const fold =
      row.group === "Needs your review on GitHub" && !red(row) && folds.get(row.status ?? "");
    if (fold && fold.length > 1) {
      if (placed.has(row.status ?? "")) continue;
      placed.add(row.status ?? "");
      out.push({ kind: "review", rows: fold, status: row.status ?? "" });
    } else out.push({ kind: "fork", row });
  }
  return out;
}

/** A row the chat's short card keeps: one that needs the operator, or one that must never hide. */
export function needsYou(row: RolloutBoardRow, offers: Parameters<typeof rolloutRequest>[1]) {
  return (
    red(row) ||
    row.group === "Not read" ||
    row.group === "Waiting for you" ||
    row.group === "Needs your review on GitHub" ||
    row.card?.state === "waiting" ||
    !!rolloutRequest(row, offers)
  );
}

export function RolloutBoard({
  board,
  offers,
  decisions,
  busy,
  short: brief = false,
  onAsk,
  onDecide,
  onOpenLink,
}: {
  board: Board;
  offers: Pick<ThreadRollouts, "sync" | "merge" | "fork">;
  decisions: Readonly<Record<string, Readonly<Record<string, CardDecisionState>>>>;
  busy: boolean;
  /** A Template chat's card: only the rows that need the operator, linking to the rollout. */
  short?: boolean;
  onAsk(message: string): void;
  onDecide(card: Card, decision: "approve" | "decline"): void;
  onOpenLink(url: string): void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const toggle = (key: string) => setExpanded((open) => ({ ...open, [key]: !open[key] }));
  const sha = board.target === "not read" ? undefined : board.target;
  const title = `Rollout ${short(sha) ?? "not read"}`;
  const state = board.state ?? (board.readAt ? "Rolling out" : "Not read");
  const total = board.rows.length;
  const onTarget = board.onTarget ?? board.rows.filter(({ group }) => group === "Done").length;
  const rows = brief ? board.rows.filter((row) => needsYou(row, offers)) : board.rows;
  const lanes =
    board.rows.some(({ after }) => after?.length) && typeof board.laneRoom === "object"
      ? `lane room ${board.laneRoom.available} of ${board.laneRoom.cap}`
      : undefined;
  const open = sha ? () => openRollout(sha) : undefined;

  if (brief && state === "Current")
    return (
      <section className="rollout-board rollout-board--line" aria-label={title}>
        <span className="kit-chip kit-chip--ok">Current</span>
        <span>
          All {total} {total === 1 ? "fork is" : "forks are"} on {short(sha)}.
        </span>
        {open && (
          <button type="button" className="rollout-open" onClick={open}>
            Rollout ›
          </button>
        )}
      </section>
    );

  const forkRow = (row: RolloutBoardRow, member = false, shared?: string) => {
    const { card, repo } = row;
    const view = cells(row);
    const isOpen = !!expanded[repo];
    const request = rolloutRequest(row, offers);
    const decide = card?.state === "pending" || card?.state === "waiting";
    return (
      <tr key={repo} className={member ? "todo-row todo-row--member" : "todo-row"}>
        <th scope="row">
          <button
            type="button"
            className="todo-group rollout-toggle"
            aria-expanded={isOpen}
            aria-label={`${view.verb ? `${view.verb} ` : ""}${row.service}, evidence`}
            onClick={() => toggle(repo)}
          >
            <span className="todo-name">
              {!member && <Mark row={view} />}
              {member ? row.service : <Name row={view} />}
            </span>
          </button>
        </th>
        <td>{row.version && <code>{row.version}</code>}</td>
        <td className="todo-link">{view.link && <LinkPill link={view.link} />}</td>
        <td>
          <StatusWords row={view} />
          {row.stop && !isOpen && <span className="rollout-stop">stop: {row.stop}</span>}
          {row.reason && row.action === "review" && row.reason !== shared && (
            <span className="rollout-note">{row.reason}</span>
          )}
          {isOpen && <Evidence row={row} onOpenLink={onOpenLink} />}
        </td>
        <td className="rollout-action">
          {request && (
            <button
              type="button"
              className="rollout-request"
              disabled={busy}
              aria-label={`${request.label} ${row.service}`}
              onClick={() => onAsk(request.message)}
            >
              {request.label}
            </button>
          )}
          {decide && card && (
            <CardActions
              card={card}
              decision={decisions[card.threadId]?.[card.id]}
              onDecide={onDecide}
            />
          )}
          {row.action === "review" && row.pr && (
            <LinkPill
              link={{ kind: "pr", label: `#${row.pr.number}`, url: `${row.pr.url}/files` }}
              label="Review"
              accessibleName={`Review ${row.service} PR #${row.pr.number} files on GitHub`}
            />
          )}
        </td>
      </tr>
    );
  };

  return (
    <section className="rollout-board" aria-label={title}>
      <header>
        <h2 title={board.target}>{title}</h2>
        <span
          className={
            state === "Current"
              ? "kit-chip kit-chip--ok"
              : state === "Not read"
                ? "kit-chip rollout-chip--unread"
                : "kit-chip kit-chip--warn"
          }
        >
          {state}
        </span>
        <span className="rollout-count">
          osdu-spi → {total} forks · {onTarget} of {total} on {short(sha) ?? "the target"}
        </span>
        <span className="rollout-read">
          {board.compare && <LinkPill link={{ kind: "compare", label: "", url: board.compare }} />}
          {lanes && <span>{lanes}</span>}
          <span>
            {board.readAt ? `read ${clockTime(board.readAt, { hint: false })}` : "not read"}
          </span>
          {brief && open && (
            <button type="button" className="rollout-open" onClick={open}>
              Open rollout ›
            </button>
          )}
        </span>
      </header>
      {rows.length > 0 && (
        <table className="template-table rollout-table">
          <thead>
            <tr>
              <th scope="col">To do</th>
              <th scope="col">Version</th>
              <th scope="col">Link</th>
              <th scope="col">Status</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {lines(rows).map((line) => {
              if (line.kind === "fork") return forkRow(line.row);
              const key = `review:${line.status}`;
              const isOpen = !!expanded[key];
              const hold = line.rows[0]?.reason;
              const shared =
                hold && line.rows.every(({ reason }) => reason === hold) ? hold : undefined;
              const view: TodoCellRow = {
                kind: "group",
                verb: "Review",
                name: `${line.rows.length} forks`,
                tone: "behind",
                members: line.rows,
                status: shared ? `${line.status} · ${shared}` : line.status,
                since: line.rows.flatMap(({ since }) => (since ? [since] : [])).sort()[0],
              };
              return (
                <Fragment key={key}>
                  <tr className="todo-row">
                    <th scope="row">
                      <button
                        type="button"
                        className="todo-group rollout-toggle"
                        aria-expanded={isOpen}
                        aria-label={`Review ${line.rows.length} forks, one a line`}
                        onClick={() => toggle(key)}
                      >
                        <span className="todo-name">
                          <Mark row={view} />
                          <Name row={view} />
                        </span>
                      </button>
                    </th>
                    <td>{line.rows[0]?.version && <code>{line.rows[0].version}</code>}</td>
                    <td className="todo-count">{line.rows.length} PRs</td>
                    <td>
                      <StatusWords row={view} />
                    </td>
                    <td className="rollout-action todo-count">on GitHub</td>
                  </tr>
                  {isOpen && line.rows.map((row) => forkRow(row, true, shared))}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
