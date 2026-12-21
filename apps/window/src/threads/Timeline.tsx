// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "../components/icons/Icon.js";
import { clockTime } from "../time.js";
import { CardResultRow, CardTimelineRow } from "./CardRows.js";
import { elapsed } from "./entries.js";
import { Markdown } from "./Markdown.js";
import { type TimelineRow, timelineRows, workSummary } from "./rows.js";
import type { Activity, Approval, StepStatus, TimelineEntry, ToolCall } from "./types.js";
import { VirtualList } from "./VirtualList.js";

const STATUS_WORDS: Record<StepStatus, string> = {
  running: "Running",
  done: "Done",
  failed: "Failed",
  unknown: "Outcome not known",
};

const TURN_END_WORDS = {
  stopped: "You stopped this turn.",
  cancelled: "Cancelled. Copilot stopped before it finished.",
  failed: "The turn failed.",
  unknown: "This turn's end is not known. The host lost it before it finished.",
} as const;

function StatusMark({ status }: { status: StepStatus }) {
  if (status === "running")
    return (
      <span className="thread-mark thread-mark--running" role="img" aria-label="Running">
        <Icon name="loader" size={12} />
      </span>
    );
  if (status === "failed")
    return (
      <span className="thread-mark thread-mark--failed" role="img" aria-label="Failed">
        ✕
      </span>
    );
  if (status === "unknown")
    return (
      <span className="thread-mark" role="img" aria-label="Outcome not known">
        ?
      </span>
    );
  return (
    <span className="thread-mark" aria-hidden="true">
      ›
    </span>
  );
}

function Call({ call, open, onToggle }: { call: ToolCall; open: boolean; onToggle(): void }) {
  return (
    <li className="thread-call" data-status={call.status}>
      <button type="button" aria-expanded={open} onClick={onToggle} className="thread-call-head">
        <StatusMark status={call.status} />
        <span className="thread-call-label">{call.label}</span>
        {call.status !== "done" && (
          <span className="thread-call-status">{STATUS_WORDS[call.status]}</span>
        )}
      </button>
      {open && (
        <div className="thread-call-body">
          <p className="thread-call-part">Arguments</p>
          <pre>{call.args ?? "None recorded."}</pre>
          <p className="thread-call-part">{call.status === "failed" ? "Error" : "Result"}</p>
          <pre>
            {call.result ?? (call.status === "running" ? "Still running." : "No result recorded.")}
          </pre>
        </div>
      )}
    </li>
  );
}

/** The live line under the newest turn; it ticks on its own so the rows above do not re-render. */
function WorkingLine({ since, phase }: Activity) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <div className="thread-working">
      <span className="thread-mark thread-mark--running" aria-hidden="true">
        <Icon name="loader" size={12} />
      </span>
      <span className="thread-working-time">Working for {elapsed(now - since)}</span>
      {phase && (
        <span className="thread-working-phase" role="status">
          {phase}
        </span>
      )}
    </div>
  );
}

interface WorkingRow extends Activity {
  kind: "working";
  id: string;
}

type Item = TimelineRow | ToolCall | WorkingRow;

interface RowProps {
  row: Item;
  open: ReadonlySet<string>;
  toggle(id: string): void;
  onOpenLink?: (url: string) => void;
  onApprovalDecision?(approval: Approval, approved: boolean): void;
  renderRollout?(target: string): ReactNode;
}

function Row({ row, open, toggle, onOpenLink, onApprovalDecision, renderRollout }: RowProps) {
  switch (row.kind) {
    case "user":
      return (
        <div className="thread-user">
          {row.chips && row.chips.length > 0 && (
            <div className="thread-chips">
              {row.chips.map((chip) => (
                <span key={chip} className="thread-chip">
                  {chip}
                </span>
              ))}
            </div>
          )}
          <p>{row.text}</p>
        </div>
      );
    case "assistant":
      return (
        <article className="thread-assistant" aria-busy={row.streaming || undefined}>
          <p className="thread-who">Copilot</p>
          <Markdown text={row.text} {...(onOpenLink ? { onOpenLink } : {})} />
        </article>
      );
    case "work": {
      const groupOpen = !open.has(`${row.id}:closed`);
      return (
        <section className="thread-work" aria-label="Work log">
          <button
            type="button"
            className="thread-work-head"
            aria-expanded={groupOpen}
            onClick={() => toggle(`${row.id}:closed`)}
          >
            <Icon name={groupOpen ? "chevD" : "chevR"} size={12} />
            {workSummary(row.calls)}
          </button>
        </section>
      );
    }
    case "call":
      return (
        <ul className="thread-work thread-work-call">
          <Call call={row} open={open.has(row.id)} onToggle={() => toggle(row.id)} />
        </ul>
      );
    case "setup":
      return (
        <div className="thread-setup" data-status={row.status}>
          <StatusMark status={row.status} />
          <span>{row.label}</span>
          {row.status !== "done" && row.status !== "running" && (
            <span className="thread-call-status">{STATUS_WORDS[row.status]}</span>
          )}
          {row.detail && <span className="thread-setup-detail">{row.detail}</span>}
        </div>
      );
    case "turn-end":
      if (row.state === "stopped")
        return (
          <p className="thread-turn-end" data-state="stopped">
            <Icon name="square" size={10} stroke={2.5} filled />
            {row.detail ? `You stopped this turn ${row.detail}.` : TURN_END_WORDS.stopped}
          </p>
        );
      return (
        <p className="thread-turn-end" data-state={row.state}>
          {TURN_END_WORDS[row.state]}
          {row.detail ? ` ${row.detail}` : ""}
        </p>
      );
    case "model-switch":
      return <p className="thread-turn-end">Switched to {row.to}</p>;
    case "host":
      return (
        <p className="thread-host-note" data-kind={row.noteKind}>
          <time dateTime={new Date(row.at).toISOString()}>
            {clockTime(row.at, { hint: false })}
          </time>
          <span className="thread-host-note-who">SPI Code</span>
          <span className="thread-host-note-text">{row.text}</span>
        </p>
      );
    case "sandbox":
      return (
        <p className="thread-turn-end" role="status" data-report={row.report}>
          {row.message}
        </p>
      );
    case "approval":
      return (
        <section className="thread-approval" data-status={row.status}>
          <p className="thread-approval-head">
            <span>{row.requestKind === "write" ? "Edit a file" : row.requestKind}</span>
            <span className="thread-approval-status">
              {row.status === "pending"
                ? "Waiting on you"
                : row.status === "approved"
                  ? "Approved once"
                  : row.status === "declined"
                    ? "Declined"
                    : row.status === "refused"
                      ? "Refused"
                      : "Cancelled"}
            </span>
          </p>
          {row.path && <code className="thread-approval-path">{row.path}</code>}
          {row.diff && <pre className="thread-approval-diff">{row.diff}</pre>}
          {!row.path && !row.diff && <code className="thread-approval-path">{row.detail}</code>}
          {row.reason && <p className="thread-approval-reason">{row.reason}</p>}
          {row.status === "declined" && !row.reason && (
            <p className="thread-approval-reason">Declined. No change was made.</p>
          )}
          {row.status === "pending" && (
            <div className="thread-approval-actions">
              <button type="button" onClick={() => onApprovalDecision?.(row, false)}>
                Decline
              </button>
              <button
                type="button"
                className="thread-approval-primary"
                onClick={() => onApprovalDecision?.(row, true)}
              >
                Approve once
              </button>
            </div>
          )}
        </section>
      );
    case "card":
      return <CardTimelineRow card={row.card} />;
    case "card-result":
      return <CardResultRow card={row.card} {...(onOpenLink ? { onOpenLink } : {})} />;
    case "rollout":
      return renderRollout?.(row.target);
    case "working":
      return <WorkingLine since={row.since} {...(row.phase ? { phase: row.phase } : {})} />;
  }
}

const ESTIMATES: Record<Item["kind"], number> = {
  user: 72,
  assistant: 120,
  work: 30,
  call: 26,
  setup: 40,
  "turn-end": 40,
  "model-switch": 40,
  host: 27,
  sandbox: 56,
  approval: 144,
  card: 64,
  "card-result": 64,
  rollout: 400,
  working: 32,
};

export function Timeline({
  entries,
  contextLine,
  running,
  activity,
  onOpenLink,
  onApprovalDecision,
  renderRollout,
}: {
  entries: readonly TimelineEntry[];
  contextLine?: string | undefined;
  running: boolean;
  activity?: Activity | undefined;
  onOpenLink?: ((url: string) => void) | undefined;
  onApprovalDecision?: ((approval: Approval, approved: boolean) => void) | undefined;
  renderRollout?: (target: string) => ReactNode;
}) {
  const rows = useMemo(() => timelineRows(entries), [entries]);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = useCallback(
    (id: string) =>
      setOpen((current) => {
        const next = new Set(current);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [],
  );
  const items = useMemo(() => {
    const list = rows.flatMap((row): Item[] =>
      row.kind === "work" && !open.has(`${row.id}:closed`) ? [row, ...row.calls] : [row],
    );
    if (activity) list.push({ kind: "working", id: "working", ...activity });
    return list;
  }, [rows, open, activity]);
  const itemKey = useCallback((row: Item) => row.id, []);
  const estimate = useCallback((row: Item) => ESTIMATES[row.kind], []);
  return (
    <div className="thread-timeline">
      {contextLine && <p className="thread-context-line">{contextLine}</p>}
      <VirtualList
        items={items}
        itemKey={itemKey}
        estimate={estimate}
        className="thread-scroll"
        label="Thread timeline"
        busy={running || activity !== undefined}
      >
        {(row) => (
          <Row
            row={row}
            open={open}
            toggle={toggle}
            {...(onOpenLink ? { onOpenLink } : {})}
            {...(onApprovalDecision ? { onApprovalDecision } : {})}
            {...(renderRollout ? { renderRollout } : {})}
          />
        )}
      </VirtualList>
    </div>
  );
}
