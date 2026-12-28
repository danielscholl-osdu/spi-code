// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  RolloutBoard as Board,
  Card,
  Link,
  PhaseChip,
  RolloutBoardRow,
  RolloutPhaseView,
  ThreadRollouts,
} from "@spi-code/contracts";
import { Fragment, useState } from "react";
import { LinkPill } from "../components/kit/LinkPill.js";
import { clockTime, dayClock, until } from "../time.js";
import { Mark, Name, StatusWords, type TodoCellRow } from "../views/template/TodoCells.js";
import { CardActions } from "./CardActions.js";
import { cardDetail } from "./CardRows.js";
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

const CHIP_TONE: Record<PhaseChip, string> = {
  "Not started": "kit-chip--plain",
  Delivering: "kit-chip--accent",
  Reviews: "kit-chip--warn",
  Merging: "kit-chip--accent",
  Paused: "kit-chip--warn",
  Held: "kit-chip--bad",
  Done: "kit-chip--ok",
  Ended: "kit-chip--plain",
  Superseded: "kit-chip--plain",
};

function phaseCount(phase: RolloutPhaseView, sha: string | undefined) {
  const { count, closed } = phase;
  if (count === "not recorded") return "Closing count not recorded";
  if (count === "not read") return closed ? "At close · not read" : "Not read";
  const { green, taking, notRead, noRun, at } = count;
  const rest = `${noRun ? ` · CI on main did not run on ${noRun}` : ""}${notRead ? ` · ${notRead} not read` : ""}`;
  if (closed)
    return `At close · ${green} of ${taking} done${rest}${at ? ` · read ${clockTime(at, { hint: false })}` : ""}`;
  return `${green} of ${taking} ${noRun ? "done" : "green"} on ${sha}${rest}`;
}

function nextSyncWords(sync: string) {
  const at = Date.parse(sync);
  if (!Number.isFinite(at)) return sync;
  const ahead = at - Date.now();
  return `${dayClock(at)}${ahead > 0 ? `, in ${until(ahead)}` : ""}. It opens a pull request on every fork that has none, all at once, and rebuilds every open one, which dismisses its approval and runs its checks again.`;
}

/** The parts of a board reason that promise a merge, which only the phase may promise. */
function unpromised(text: string | undefined, by: string) {
  const kept = text?.split(by).filter((part) => !part.startsWith("merges after "));
  return kept?.length ? kept.join(by) : undefined;
}

/** The board's row with what the phase adds: its own status, who approved, a note. */
function withPhase(given: RolloutBoardRow, phase: RolloutPhaseView): RolloutBoardRow {
  const { after: _, reason: said, status: shown, ...rest } = given;
  const reason = unpromised(said, ". ");
  const kept = shown && (unpromised(shown, " · ") ?? "held");
  const row = { ...rest, ...(reason ? { reason } : {}), ...(kept ? { status: kept } : {}) };
  const words = phase.rows[row.service];
  if (!words) return row;
  if (words.sent) {
    const { action: __, ...left } = row;
    return {
      ...left,
      ...(words.status ? { status: words.status } : {}),
      ...(words.pr ? { pr: words.pr } : {}),
    };
  }
  const status =
    words.status ??
    (words.lead && row.lead && row.status?.startsWith(row.lead)
      ? `${words.lead}${row.status.slice(row.lead.length)}`
      : (row.status ?? words.lead));
  return {
    ...row,
    ...(status ? { status } : {}),
    ...(words.lead && !words.status ? { lead: words.lead } : {}),
  };
}

function PlanBlock({ plan }: { plan: NonNullable<RolloutPhaseView["plan"]> }) {
  const facts: [string, string][] = [
    ["Change", plan.change],
    ["Takes it", plan.takes],
    ["Deploys", plan.deploys],
    ["Order", plan.order],
  ];
  if (plan.sync)
    facts.push([
      "Next sync",
      plan.sync === "none"
        ? "none scheduled"
        : plan.sync === "not read"
          ? "not read"
          : nextSyncWords(plan.sync),
    ]);
  return (
    <dl className="rollout-plan" aria-label="Plan">
      {facts.map(([label, words]) => (
        <Fragment key={label}>
          <dt>{label}</dt>
          <dd>{words}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

function rolloutRequest(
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
const REVIEW_FIRST = ORDER.indexOf("Ready to merge") - 0.5;
const rank = (row: RolloutBoardRow, phased: boolean) =>
  red(row)
    ? -1
    : phased && row.group === "Needs your review on GitHub"
      ? REVIEW_FIRST
      : ORDER.indexOf(row.group);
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

function link(row: RolloutBoardRow, run?: string): Link | undefined {
  if (run && red(row)) return { kind: "run", label: "CI run", url: run };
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

function cells(row: RolloutBoardRow, run?: string): TodoCellRow {
  const status =
    row.card?.state === "pending"
      ? cardWords(row, row.card)
      : (row.status ?? row.reason ?? row.group.toLowerCase());
  return {
    kind: "fork",
    verb: verb(row),
    name: row.service,
    tone: tone(row),
    link: link(row, run),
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
  | {
      kind: "fold";
      key: string;
      verb?: string | undefined;
      rows: RolloutBoardRow[];
      status: string;
    };

const FOLD_VERB: Partial<Record<RolloutBoardRow["group"], string>> = {
  "Needs your review on GitHub": "Review",
  "Not started": "Queued",
  "Ready to merge": "Approved",
  Running: "Running",
  Held: "Held",
  "Merged, verifying": "Verifying",
};

/** Rows in the thread's order. Review rows fold by their checks word (T23), or with a phase by the diff the host proved they share, and with a phase every quiet state folds. */
function lines(
  rows: readonly RolloutBoardRow[],
  offers: Parameters<typeof rolloutRequest>[1],
  phase: RolloutPhaseView | undefined,
): Line[] {
  const shown = rows
    .filter(({ group }) => group !== "Done")
    .map((row, at) => ({ row, at }))
    .sort((a, b) => rank(a.row, !!phase) - rank(b.row, !!phase) || a.at - b.at)
    .map(({ row }) => row);
  const foldKey = (row: RolloutBoardRow) => {
    if (
      red(row) ||
      row.group === "Not read" ||
      row.group === "Waiting for you" ||
      row.card?.state === "pending" ||
      row.card?.state === "waiting" ||
      rolloutRequest(row, offers)
    )
      return;
    const words = `${row.group}:${row.status ?? ""}`;
    if (row.group !== "Needs your review on GitHub") return phase && words;
    if (!phase) return words;
    const diff = phase.rows[row.service]?.group;
    return diff && `${words}:${diff}`;
  };
  const folds = new Map<string, RolloutBoardRow[]>();
  for (const row of shown) {
    const key = foldKey(row);
    if (key) folds.set(key, [...(folds.get(key) ?? []), row]);
  }
  const out: Line[] = [];
  const placed = new Set<string>();
  for (const row of shown) {
    const key = foldKey(row);
    const fold = key && folds.get(key);
    if (key && fold && fold.length > 1) {
      if (placed.has(key)) continue;
      placed.add(key);
      out.push({
        kind: "fold",
        key: phase ? `${row.group}:${fold[0]?.repo}` : `review:${row.status ?? ""}`,
        verb: FOLD_VERB[row.group],
        rows: fold,
        status: row.status ?? "",
      });
    } else out.push({ kind: "fork", row });
  }
  return out;
}

function members(rows: readonly RolloutBoardRow[]): string {
  const names = rows.map(({ service }) => service);
  return names.length > 5
    ? `${names.slice(0, 4).join(", ")} and ${names.length - 4} more`
    : names.join(", ");
}

/** A row the chat's short card keeps: one that needs the operator, or one that must never hide. */
function needsYou(row: RolloutBoardRow, offers: Parameters<typeof rolloutRequest>[1]) {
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
  board: given,
  phase,
  offers,
  decisions,
  busy,
  short: brief = false,
  onAsk,
  onDecide,
  onOpenLink,
}: {
  board: Board;
  /** The rollout thread's phase, which the host projects behind the rollout phases flag. */
  phase?: RolloutPhaseView | undefined;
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
  const board = phase ? { ...given, rows: given.rows.map((row) => withPhase(row, phase)) } : given;
  const receipt = phase?.chip === "Ended" || phase?.chip === "Superseded";
  const live = receipt ? { merge: false, sync: false } : offers;
  const sha = board.target === "not read" ? undefined : board.target;
  const title = `Rollout ${short(sha) ?? "not read"}`;
  const state = board.state ?? (board.readAt ? "Rolling out" : "Not read");
  const total = board.rows.length;
  const onTarget = board.onTarget ?? board.rows.filter(({ group }) => group === "Done").length;
  const rows = brief ? board.rows.filter((row) => needsYou(row, live)) : board.rows;
  const drawn = lines(rows, live, phase);
  const lanes =
    given.rows.some(({ after }) => after?.length) && typeof board.laneRoom === "object"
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
    const words = phase?.rows[row.service];
    const view = cells(row, words?.run);
    const isOpen = !!expanded[repo];
    const request = rolloutRequest(row, live);
    const facts = [
      row.action === "review" && row.reason !== shared ? row.reason : undefined,
      member ? undefined : words?.same,
      words?.note,
    ].filter((fact) => !!fact);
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
          {facts.map((fact) => (
            <span key={fact} className="rollout-note">
              {fact}
            </span>
          ))}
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
          {row.action === "review" && row.pr && !receipt && (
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

  const readAt = phase ? phase.read.at : board.readAt;
  return (
    <section className="rollout-board" aria-label={title}>
      <header>
        <h2 title={board.target}>{title}</h2>
        {phase ? (
          <>
            <span className={`kit-chip ${CHIP_TONE[phase.chip]}`}>{phase.chip}</span>
            <span className="rollout-count">{phaseCount(phase, short(sha))}</span>
          </>
        ) : (
          <>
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
          </>
        )}
        <span className="rollout-read">
          {board.compare && <LinkPill link={{ kind: "compare", label: "", url: board.compare }} />}
          {lanes && <span>{lanes}</span>}
          <span>
            {phase?.closed && "table "}
            {readAt ? `read ${clockTime(readAt, { hint: false })}` : "not read"}
            {phase?.read.each &&
              ` · ${phase.read.each === "minute" ? "each minute" : "every 5 min"}`}
          </span>
          {brief && open && (
            <button type="button" className="rollout-open" onClick={open}>
              Open rollout ›
            </button>
          )}
        </span>
      </header>
      {phase?.plan && <PlanBlock plan={phase.plan} />}
      {(phase ? drawn.length : rows.length) > 0 && (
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
            {drawn.map((line) => {
              if (line.kind === "fork") return forkRow(line.row);
              const { key } = line;
              const review = line.verb === "Review";
              const isOpen = !!expanded[key];
              const version = line.rows[0]?.version;
              const prs = line.rows.filter(({ pr }) => pr).length;
              const hold = line.rows[0]?.reason;
              const shared =
                hold && line.rows.every(({ reason }) => reason === hold) ? hold : undefined;
              const same = line.rows.every(({ service }) => phase?.rows[service]?.same)
                ? phase?.rows[line.rows[0]?.service ?? ""]?.same
                : undefined;
              const word =
                line.verb === "Queued" && phase?.chip === "Not started" ? undefined : line.verb;
              const view: TodoCellRow = {
                kind: "group",
                verb: review ? word : undefined,
                name: `${!review && word ? `${word} ` : ""}${line.rows.length} forks`,
                tone: line.rows[0] ? tone(line.rows[0]) : "behind",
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
                        aria-label={`${view.verb ? `${view.verb} ` : ""}${view.name}, one a line`}
                        onClick={() => toggle(key)}
                      >
                        <span className="todo-name">
                          <Mark row={view} />
                          <Name row={view} />
                        </span>
                      </button>
                      {phase && !isOpen && (
                        <span className="rollout-members">{members(line.rows)}</span>
                      )}
                    </th>
                    <td>
                      {version && (!phase || line.rows.every((row) => row.version === version)) && (
                        <code>{version}</code>
                      )}
                    </td>
                    <td className="todo-count">{prs > 0 && `${prs} PRs`}</td>
                    <td>
                      <StatusWords row={view} />
                      {same && <span className="rollout-same">{same}</span>}
                    </td>
                    <td className="rollout-action todo-count">
                      {review && !receipt && "on GitHub"}
                    </td>
                  </tr>
                  {isOpen && line.rows.map((row) => forkRow(row, true, shared))}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
      {phase?.end && (
        <p className="rollout-end">
          {phase.end.words}
          {phase.end.supersededBy && (
            <button
              type="button"
              className="rollout-open"
              onClick={() => phase.end?.supersededBy && openRollout(phase.end.supersededBy)}
            >
              Rollout {short(phase.end.supersededBy)} ›
            </button>
          )}
        </p>
      )}
    </section>
  );
}
