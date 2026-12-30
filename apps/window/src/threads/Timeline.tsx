// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type StepPlace,
  type ThreadAgent,
  type ThreadWireEvent,
  turnSources,
} from "@spi-code/contracts";
import { type MutableRefObject, useCallback, useEffect, useMemo, useState } from "react";
import { useNow } from "../components/evidence/useNow.js";
import { Icon } from "../components/icons/Icon.js";
import { clockTime, Time, until } from "../time.js";
import { cardDetail } from "./CardRows.js";
import { elapsed } from "./entries.js";
import { JobRow } from "./JobRow.js";
import { Markdown } from "./Markdown.js";
import { CopyButton, RequestPill, Spinner } from "./parts.js";
import { type AnswerRow, type TimelineRow, type TurnRow, timelineRows, turnWords } from "./rows.js";
import type {
  AgentEntry,
  Notice,
  Receipt,
  RowActions,
  TimelineEntry,
  ToolCall,
  UserMessage,
} from "./types.js";
import { VirtualList } from "./VirtualList.js";

const WAITS: Record<NonNullable<UserMessage["waits"]>, string> = {
  step: "Copilot reads this at its next step",
  turn: "Queued for the next turn",
  journal: "Sending",
};

function UserRow({ row, actions }: { row: UserMessage; actions: RowActions }) {
  const { waits, text } = row;
  return (
    <div className="thread-user" data-waits={waits}>
      <div className="thread-user-bubble">
        {row.chips && row.chips.length > 0 && (
          <div className="thread-chips">
            {row.chips.map((chip) => (
              <span key={chip} className="thread-chip">
                {chip}
              </span>
            ))}
          </div>
        )}
        <p>{text}</p>
      </div>
      <p className="thread-user-foot">
        {waits ? (
          <>
            {WAITS[waits]}
            {waits !== "journal" && (
              <>
                <button
                  type="button"
                  className="thread-quiet"
                  onClick={() => actions.onCancel?.(row.id, text)}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className="thread-quiet"
                  onClick={() => actions.onCancel?.(row.id)}
                >
                  Cancel
                </button>
              </>
            )}
          </>
        ) : (
          <>
            <span className="thread-user-acts">
              <CopyButton text={text} />
              <button type="button" className="thread-quiet" onClick={() => actions.onFill?.(text)}>
                Edit and resend
              </button>
            </span>
            {row.model && <span>{row.model}</span>}
          </>
        )}
      </p>
    </div>
  );
}

/** The live line; it ticks on its own so the rows under it do not re-render. */
function LiveLine({ row }: { row: TurnRow }) {
  const paused = row.pausedAt !== undefined;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (paused) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [paused]);
  const time = elapsed((row.pausedAt ?? now) - row.since);
  return (
    <div className="thread-live">
      {!paused && <Spinner />}
      <span className="thread-live-time">
        {paused ? `Paused at ${time}` : `Working for ${time}`}
      </span>
      {row.phase && (
        <>
          <span aria-hidden="true">·</span>
          <span className="thread-live-phase" role="status">
            {row.phase}
          </span>
        </>
      )}
    </div>
  );
}

function FoldLine({ row, toggle }: { row: TurnRow; toggle(id: string): void }) {
  if (!row.folds) return <p className="thread-fold">{turnWords(row)}</p>;
  return (
    <button
      type="button"
      className="thread-fold thread-quiet"
      aria-expanded={row.open}
      onClick={() => toggle(row.id)}
    >
      {turnWords(row)}
      <Icon name="chevR" size={13} className="thread-turns" />
    </button>
  );
}

const PLACE_WORDS: Record<Exclude<StepPlace["kind"], "service">, string> = {
  today: "Open Today",
  template: "Open Template",
  stack: "Open Stack",
  upstream: "Open Upstream",
  releases: "Open Releases",
  security: "Open Security",
  rollout: "Open Rollout",
  changes: "Open Changes",
};
const placeWords = (place: StepPlace) =>
  place.kind === "service" ? `Open ${place.service}` : PLACE_WORDS[place.kind];

function StepRow({
  row,
  open,
  toggle,
  actions,
}: {
  row: ToolCall;
  open: boolean;
  toggle(id: string): void;
  actions: RowActions;
}) {
  const [raw, setRaw] = useState(false);
  const { words, status, said } = row;
  const busy = status === "running";
  const { place } = words;
  return (
    <div className="thread-step" data-status={status}>
      <button
        type="button"
        className="thread-line"
        aria-expanded={open}
        title={busy ? words.busy : words.done}
        onClick={() => toggle(row.id)}
      >
        <span className="thread-slot" aria-hidden="true">
          {busy ? <Spinner /> : <Icon name="chevR" size={12} className="thread-turns" />}
        </span>
        <span className="thread-step-words">{busy ? words.busy : words.done}</span>
        {status === "failed" && <span className="thread-step-state">Failed</span>}
        {status === "blocked" && <span className="thread-step-state">Blocked by sandbox</span>}
        {status === "unknown" && <span className="thread-step-state">Did not finish</span>}
      </button>
      {open && (
        <div className="thread-step-box">
          <p>
            {said ??
              (busy ? "Still running." : status === "failed" ? "It gave no reason." : "Done.")}
          </p>
          <p className="thread-step-ways">
            {place && actions.onPlace && (
              <button type="button" className="thread-way" onClick={() => actions.onPlace?.(place)}>
                {placeWords(place)} ›
              </button>
            )}
            <button
              type="button"
              className="thread-quiet"
              aria-expanded={raw}
              onClick={() => setRaw(!raw)}
            >
              Raw result
            </button>
          </p>
          {raw && (
            <pre>
              {`${row.name} ${row.args ?? ""}\n\n${row.result ?? (busy ? "Still running." : "No result recorded.")}`}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

const AGENT_WORDS: Record<ThreadAgent["state"], string> = {
  running: "Working",
  waiting: "Waiting for you",
  done: "Done",
  failed: "Failed",
};

/** An agent's state as a shape and, for a screen reader, a word. */
export function AgentMark({
  state,
  size = 13,
  done = "check",
}: {
  state: ThreadAgent["state"];
  size?: number;
  done?: "check" | "tick";
}) {
  return (
    <span className="agent-mark" data-state={state} role="img" aria-label={AGENT_WORDS[state]}>
      {state === "running" ? (
        <Spinner size={size} />
      ) : state === "waiting" ? (
        <span className="agent-mark-ask" aria-hidden="true">
          !
        </span>
      ) : (
        <Icon name={state === "done" ? done : "circleX"} size={size + 1} />
      )}
    </span>
  );
}

export const agentTook = ({ startedAt, endedAt }: ThreadAgent, now: number) =>
  elapsed((endedAt ?? now) - startedAt);

function AgentRow({ row, actions }: { row: AgentEntry; actions: RowActions }) {
  const { agent } = row;
  const now = useNow(1000);
  return (
    <button
      type="button"
      className="thread-line thread-agent-row"
      aria-label={`Open agent ${agent.name}`}
      onClick={() => actions.onAgent?.(agent.id)}
    >
      <AgentMark state={agent.state} />
      <b>{agent.name}</b>
      <span className="thread-agent-note">
        {agent.state === "waiting" ? "Waiting for you" : agent.note}
      </span>
      <span className="thread-agent-time">{agentTook(agent, now)}</span>
      <Icon name="chevR" size={12} />
    </button>
  );
}

function NoticeRow({ row, actions }: { row: Notice; actions: RowActions }) {
  const { retry } = row;
  return (
    <div className="thread-notice-row" data-tone={row.tone} role="status">
      <span>{row.text}</span>
      {row.readiness && (
        <button type="button" className="thread-btn" onClick={() => actions.onReadiness?.()}>
          Open Readiness
        </button>
      )}
      {retry && (
        <button type="button" className="thread-btn" onClick={() => actions.onRetry?.(retry)}>
          Try again
        </button>
      )}
    </div>
  );
}

function ReceiptRow({
  row,
  open,
  toggle,
  actions,
}: {
  row: Receipt;
  open: boolean;
  toggle(id: string): void;
  actions: RowActions;
}) {
  const { card, request } = row;
  const end = [row.after, row.at === undefined ? undefined : clockTime(row.at, { hint: false })]
    .filter(Boolean)
    .join(row.after === "Merged" ? " " : " · ");
  return (
    <div className="thread-receipt" data-tone={row.tone} role="status">
      <span className="thread-receipt-mark">
        {row.tone === "work" ? (
          <Spinner size={15} />
        ) : (
          <Icon
            name={row.branch ? "branch" : row.tone === "warning" ? "alert" : "tick"}
            size={15}
          />
        )}
      </span>
      <span className="thread-receipt-text">
        {row.text}
        {row.branch && (
          <>
            {" "}
            <code>{row.branch.name}</code> {row.branch.rest}
          </>
        )}
      </span>
      {request && (
        <RequestPill words={request.words} url={request.url} onOpenLink={actions.onOpenLink} />
      )}
      {card && (
        <button
          type="button"
          className="thread-quiet"
          aria-expanded={open}
          onClick={() => toggle(row.id)}
        >
          Details
        </button>
      )}
      {end && <span className="thread-receipt-end">{end}</span>}
      {card && open && (
        <div className="thread-receipt-detail">{cardDetail(card, actions.onOpenLink)}</div>
      )}
    </div>
  );
}

const STALE_MS = 2 * 60 * 60_000;
const ago = (at: string, now: number) => {
  const ms = now - Date.parse(at);
  return ms < 60_000 ? "just now" : `${until(ms)} ago`;
};
const listed = (words: readonly string[]) =>
  words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

const GAPS_SHOWN = 3;

/** "From the sweep 12 min ago · upstream 40 min ago · Rollout page 1 min ago · not read: legal", amber when old or not all read. */
function SourcesLine({
  events,
  turnId,
  onSources,
}: {
  events: readonly ThreadWireEvent[];
  turnId: string;
  onSources?: (() => void) | undefined;
}) {
  const now = useNow(30_000);
  const read = useMemo(() => {
    const sources = turnSources(events, turnId);
    const end = events.find((event) => event.type === "turn.finished" && event.turnId === turnId);
    return sources && { sources, answeredAt: end?.at };
  }, [events, turnId]);
  if (!read) return null;
  const { sources, answeredAt } = read;
  const groups = new Map<string, string[]>();
  for (const { area, observedAt } of sources.late) {
    const words = ago(observedAt, now);
    groups.set(words, [...(groups.get(words) ?? []), area]);
  }
  const gaps = sources.notRead.map(({ what, since }) =>
    since ? `${what} since ${ago(since, now)}` : what,
  );
  const more = gaps.length - GAPS_SHOWN;
  const shown = more > 0 ? [...gaps.slice(0, GAPS_SHOWN), `${more} more`] : gaps;
  const { sweptAt, rolloutAt } = sources;
  const old = [sweptAt, rolloutAt].some(
    (at) => at && Date.parse(at) < (answeredAt ?? now) - STALE_MS,
  );
  const stale = old || gaps.length > 0 || sources.late.some((area) => area.stale);
  return (
    <button
      type="button"
      className="thread-quiet thread-sources"
      data-stale={stale || undefined}
      title={more > 0 ? `Not read: ${listed(gaps)}` : undefined}
      onClick={onSources}
    >
      {[
        ...(sweptAt ? [`From the sweep ${ago(sweptAt, now)}`] : []),
        ...[...groups].map(([words, areas]) => `${listed(areas)} ${words}`),
        ...(rolloutAt ? [`${sweptAt ? "" : "From the "}Rollout page ${ago(rolloutAt, now)}`] : []),
        ...(shown.length ? [`${sweptAt || rolloutAt ? "n" : "N"}ot read: ${listed(shown)}`] : []),
      ].join(" · ")}
    </button>
  );
}

function AnswerView({
  row,
  events,
  last,
  actions,
}: {
  row: AnswerRow;
  events: readonly ThreadWireEvent[];
  last: boolean;
  actions: RowActions;
}) {
  return (
    <article className="thread-assistant" aria-busy={row.streaming || undefined}>
      <Markdown text={row.text} onOpenLink={actions.onOpenLink} resolve={actions.resolve} />
      {row.ends && last && actions.continueIn}
      {row.ends && (
        <p className="thread-answer-foot">
          <SourcesLine events={events} turnId={row.turnId} onSources={actions.onSources} />
          <CopyButton text={row.text} />
        </p>
      )}
    </article>
  );
}

const ESTIMATES: Record<TimelineRow["kind"], number> = {
  user: 80,
  turn: 40,
  note: 40,
  answer: 160,
  call: 32,
  job: 32,
  agent: 36,
  notice: 64,
  receipt: 56,
  host: 27,
  sandbox: 40,
};
const WORK: ReadonlySet<TimelineRow["kind"]> = new Set(["call", "job", "note", "agent", "host"]);
const estimate = (row: TimelineRow) => ESTIMATES[row.kind];
const itemKey = (row: TimelineRow) => row.id;
/** Steps of one stretch sit close; so do SPI Code's own lines. */
const tight = (row: TimelineRow, next: TimelineRow | undefined) =>
  next !== undefined &&
  WORK.has(next.kind) &&
  (WORK.has(row.kind) || (row.kind === "turn" && next.kind === "job"));

const NO_EVENTS: readonly ThreadWireEvent[] = [];
const NO_ACTIONS: RowActions = {};

export function Timeline({
  entries,
  events = NO_EVENTS,
  running,
  actions = NO_ACTIONS,
  onAway,
  toEnd,
}: {
  entries: readonly TimelineEntry[];
  events?: readonly ThreadWireEvent[] | undefined;
  running: boolean;
  actions?: RowActions | undefined;
  onAway?(away: boolean): void;
  toEnd?: MutableRefObject<(() => void) | null>;
}) {
  /** Turns whose fold was turned over, and steps and receipts that are open. */
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const toggle = useCallback(
    (id: string) =>
      setToggled((current) => {
        const next = new Set(current);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [],
  );
  const rows = useMemo(() => timelineRows(entries, toggled), [entries, toggled]);
  const lastAnswer = rows.filter((row) => row.kind === "answer").at(-1)?.id;
  const draw = (row: TimelineRow) => {
    switch (row.kind) {
      case "user":
        return <UserRow row={row} actions={actions} />;
      case "turn":
        return row.state === "running" || row.pausedAt !== undefined ? (
          <LiveLine row={row} />
        ) : (
          <FoldLine row={row} toggle={toggle} />
        );
      case "note":
        return (
          <div className="thread-note">
            <Markdown text={row.text} onOpenLink={actions.onOpenLink} resolve={actions.resolve} />
          </div>
        );
      case "call":
        return <StepRow row={row} open={toggled.has(row.id)} toggle={toggle} actions={actions} />;
      case "job":
        return <JobRow row={row} working={running} actions={actions} />;
      case "agent":
        return <AgentRow row={row} actions={actions} />;
      case "notice":
        return <NoticeRow row={row} actions={actions} />;
      case "receipt":
        return (
          <ReceiptRow row={row} open={toggled.has(row.id)} toggle={toggle} actions={actions} />
        );
      case "answer":
        return (
          <AnswerView
            row={row}
            events={events}
            last={row.id === lastAnswer && !running}
            actions={actions}
          />
        );
      case "host":
        return (
          <p className="thread-host-note" data-kind={row.noteKind}>
            <Time at={row.at} hint={false} />
            <span className="thread-host-note-who">SPI Code</span>
            <span className="thread-host-note-text">{row.text}</span>
          </p>
        );
      case "sandbox":
        return (
          <p className="thread-sandbox" role="status" data-report={row.report}>
            {row.message}
          </p>
        );
    }
  };
  return (
    <div className="thread-timeline">
      <VirtualList
        items={rows}
        itemKey={itemKey}
        estimate={estimate}
        tight={tight}
        className="thread-scroll"
        label="Thread timeline"
        busy={running}
        {...(onAway ? { onAway } : {})}
        {...(toEnd ? { toEnd } : {})}
      >
        {draw}
      </VirtualList>
    </div>
  );
}
