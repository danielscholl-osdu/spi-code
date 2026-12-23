// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  filesWords,
  type PlaceFacts,
  type RailStation,
  type StationAction,
  type StationIcon,
  type ThreadAgent,
  threadStations,
  type ViewSnapshot,
} from "@spi-code/contracts";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { navigate, type Route, routeHash } from "../app/navigation.js";
import { useNow } from "../components/evidence/useNow.js";
import { age } from "../components/evidence/words.js";
import { Icon, type IconName } from "../components/icons/Icon.js";
import { agentsWords, cardAgents } from "./agents.js";
import { Spinner } from "./parts.js";
import { ALL_SERVICES, PLACE_SCOPES, PROGRAM, scopeIcon } from "./scopes.js";
import type { ThreadSummary } from "./store.js";
import { AgentMark, agentTook } from "./Timeline.js";
import "./thread-card.css";

const STATION_ICONS: Record<StationIcon, IconName> = {
  upstream: "upstream",
  github: "github",
  gitlab: "gitlab",
  branch: "branch",
  pull: "pr",
  alert: "alert",
  layers: "layers",
  ok: "tick",
  question: "pr",
  folder: "box",
};
const ACTION_WORDS: Record<StationAction, string> = {
  "open-upstream": "Open upstream ↗",
  "check-again": "Check again",
  readiness: "Open Readiness",
};
const SQUARES = 5;

/** How many of five squares are green: the added share, never none of a side that changed. */
function greens(added: number, removed: number): number {
  if (added + removed === 0) return 0;
  const share = Math.round((added / (added + removed)) * SQUARES);
  return Math.min(removed ? SQUARES - 1 : SQUARES, Math.max(added ? 1 : 0, share));
}

function Diff({
  changes: { files, added, removed },
  onOpen,
}: {
  changes: NonNullable<RailStation["changes"]>;
  onOpen(): void;
}) {
  const green = greens(added, removed);
  return (
    <button type="button" className="thread-line rail-diff" onClick={onOpen}>
      <ins>+{added}</ins>
      <del>−{removed}</del>
      <span className="rail-squares" aria-hidden="true">
        {Array.from({ length: SQUARES }, (_, at) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: five squares, never reordered.
          <i key={at} data-on={at < green ? "added" : added + removed ? "removed" : undefined} />
        ))}
      </span>
      <span className="rail-muted">{filesWords(files)} ›</span>
    </button>
  );
}

export function Rail({
  stations,
  label,
  onAction,
  onChanges,
  onOpenLink,
}: {
  stations: readonly RailStation[];
  label: string;
  onAction(action: StationAction): void;
  onChanges(): void;
  onOpenLink(url: string): void;
}) {
  return (
    <section className="rail" aria-label={label}>
      {stations.map((station, at) => {
        const next = stations[at + 1];
        const { url, mark, changes } = station;
        return (
          <Fragment key={station.id}>
            {at > 0 && station.joint && (
              <>
                <span
                  className="rail-line rail-line--joint"
                  data-dashed={station.dashed}
                  aria-hidden="true"
                />
                <span className="rail-joint">{station.joint}</span>
              </>
            )}
            <span className="rail-side">
              <span className="rail-tile" data-tone={station.tone} data-mark={mark?.tone}>
                <Icon name={STATION_ICONS[station.icon]} size={15} />
              </span>
              {next && <span className="rail-line" data-dashed={next.dashed} aria-hidden="true" />}
            </span>
            <div className="rail-station" data-station={station.id}>
              <span className="rail-label">
                {station.label}
                {mark && (
                  <span className="rail-mark" data-tone={mark.tone}>
                    {mark.spin && <Spinner size={11} />}
                    {mark.words}
                  </span>
                )}
              </span>
              {url ? (
                <a
                  className="rail-value"
                  href={url}
                  title={url}
                  onClick={(event) => {
                    event.preventDefault();
                    onOpenLink(url);
                  }}
                >
                  {station.value} <span aria-hidden="true">↗</span>
                </a>
              ) : (
                <span className="rail-value" data-off={station.tone === "off" || undefined}>
                  {station.value}
                </span>
              )}
              {station.sub && <span className="rail-sub">{station.sub}</span>}
              {changes && <Diff changes={changes} onOpen={onChanges} />}
              {station.actions && (
                <span className="rail-actions">
                  {station.actions.map((action) => (
                    <button
                      key={action}
                      type="button"
                      className="thread-btn"
                      onClick={() => onAction(action)}
                    >
                      {ACTION_WORDS[action]}
                    </button>
                  ))}
                </span>
              )}
            </div>
          </Fragment>
        );
      })}
    </section>
  );
}

export function AgentLine({
  agent,
  current,
  onOpen,
}: {
  agent: ThreadAgent;
  current?: boolean | undefined;
  onOpen(id: string): void;
}) {
  const now = useNow(1000);
  const note = agent.state === "waiting" ? "Waiting for you" : agent.note;
  return (
    <button
      type="button"
      className="thread-line card-agent"
      aria-current={current || undefined}
      onClick={() => onOpen(agent.id)}
    >
      <span className="agent-tile">
        <Icon name="bot" size={13} />
      </span>
      <span className="card-agent-words">
        <span>{agent.name}</span>
        {agent.state !== "done" && note && <small>{note}</small>}
      </span>
      <span className="card-agent-end">
        <AgentMark state={agent.state} size={12} done="tick" />
        {agent.endedAt === undefined ? agentTook(agent, now) : age(agent.endedAt, now)}
      </span>
    </button>
  );
}

/** A thread's scope as the card names it, with the page its button opens. */
export function scopeHead(
  scope: string,
  body: ViewSnapshot | null | undefined,
): { name: string; sub: string; route: Route } {
  if (scope === PROGRAM)
    return { name: ALL_SERVICES, sub: "Every fork · opens Today", route: { kind: "today" } };
  const place = PLACE_SCOPES.find(({ id }) => id === scope);
  if (place)
    return {
      name: place.label,
      sub: `${scope === "template" ? "osdu-spi" : "osdu-spi-stack"} · opens ${place.label}`,
      route: place.route,
    };
  const home = body?.services?.find(({ service }) => service === scope)?.home;
  const main = home?.stations.find(({ id }) => id === "main")?.state;
  const release = home?.released;
  return {
    name: scope,
    sub: [
      "Service",
      ...(release ? [release.startsWith("v") ? release : `v${release}`] : []),
      ...(main === "green" ? ["main passing"] : main === "stopped" ? ["main failing"] : []),
    ].join(" · "),
    route: { kind: "service", id: scope },
  };
}

function Lineage({
  summary,
  threads,
}: {
  summary: ThreadSummary;
  threads: readonly ThreadSummary[];
}) {
  const from = threads.find(({ id }) => id === summary.thread.parent);
  const on = threads.filter(({ thread }) => thread.parent === summary.id);
  const link = (lead: string, thread: ThreadSummary) => {
    const route = { kind: "thread", id: thread.id } as const;
    return (
      <a
        key={thread.id}
        className="card-lineage"
        href={routeHash(route)}
        onClick={(event) => {
          event.preventDefault();
          navigate(route);
        }}
      >
        {lead} <span>{thread.thread.title ?? "Untitled thread"}</span>
      </a>
    );
  };
  if (!from && on.length === 0) return null;
  return (
    <p className="card-lineages">
      {from && link("From", from)}
      {on.map((thread) => link("Continued in", thread))}
    </p>
  );
}

export interface ThreadCardProps {
  summary: ThreadSummary;
  threads: readonly ThreadSummary[];
  facts: PlaceFacts;
  body: ViewSnapshot | null | undefined;
  agents: readonly ThreadAgent[];
  opened: ReadonlySet<string>;
  /** The agent whose tab shows. */
  activeAgent?: string | undefined;
  docked: boolean;
  onClose(): void;
  onAction(action: StationAction): void;
  onChanges(): void;
  onAgent(id: string): void;
  onAgents(): void;
  onOpenLink(url: string): void;
}

/** Where the thread works, as one rail, with its agents under it. */
export function ThreadCard(props: ThreadCardProps) {
  const { summary, facts, agents, docked, onClose } = props;
  const [list, setList] = useState(false);
  const root = useRef<HTMLElement>(null);
  const head = scopeHead(summary.thread.scope, props.body);
  const shown = cardAgents(agents, props.opened);
  useEffect(() => {
    if (docked) return;
    root.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [docked, onClose]);
  const row = (agent: ThreadAgent) => (
    <AgentLine
      key={agent.id}
      agent={agent}
      current={agent.id === props.activeAgent}
      onOpen={props.onAgent}
    />
  );
  const inPanel = (
    <button
      type="button"
      className="thread-quiet card-panel"
      aria-label="Open agents in the side panel"
      title="Open in the side panel"
      onClick={props.onAgents}
    >
      <Icon name="panelRight" size={14} />
    </button>
  );
  let body: ReactNode;
  if (list && shown)
    body = (
      <div className="card-body card-body--agents">
        <div className="card-back">
          <button
            type="button"
            className="thread-line"
            aria-label="Back to this thread"
            onClick={() => setList(false)}
          >
            <Icon name="chevR" size={14} />
            Agents
          </button>
          <span className="rail-muted">{agentsWords(agents)}</span>
          {inPanel}
        </div>
        {agents.map(row)}
      </div>
    );
  else
    body = (
      <div className="card-body">
        <div className="card-head">
          <a
            className="thread-line card-scope"
            href={routeHash(head.route)}
            onClick={(event) => {
              event.preventDefault();
              navigate(head.route);
            }}
          >
            <span className="card-tile">
              <Icon name={scopeIcon(summary.thread.scope)} size={17} />
            </span>
            <span className="card-scope-words">
              <b>{head.name}</b>
              <span>{head.sub}</span>
            </span>
            <Icon name="chevR" size={14} />
          </a>
          {!docked && (
            <button
              type="button"
              className="thread-quiet card-close"
              aria-label="Close thread details"
              title="Close (Esc)"
              onClick={onClose}
            >
              <Icon name="x" size={14} />
            </button>
          )}
        </div>
        <Lineage summary={summary} threads={props.threads} />
        <Rail
          stations={threadStations(facts)}
          label={facts.scope === "program" ? "What this thread can touch" : "Where Copilot works"}
          onAction={props.onAction}
          onChanges={props.onChanges}
          onOpenLink={props.onOpenLink}
        />
        {shown && (
          <section className="card-agents" aria-label="Agents">
            <h3>
              Agents{shown.words && <span> · {shown.words}</span>}
              {inPanel}
            </h3>
            {shown.shown.map(row)}
            {shown.rest && (
              <button
                type="button"
                className="thread-line card-agent card-agent--rest"
                onClick={() => setList(true)}
              >
                <span className="agent-tile" data-quiet="">
                  <Icon name="bot" size={13} />
                </span>
                <span className="card-agent-words">
                  <span>{shown.rest.words}</span>
                </span>
                <span className="card-agent-end">
                  {shown.rest.count}
                  <Icon name="chevR" size={13} />
                </span>
              </button>
            )}
          </section>
        )}
      </div>
    );
  return (
    <>
      {!docked && <div className="card-backdrop" aria-hidden="true" onClick={onClose} />}
      <aside
        ref={root}
        id="thread-card"
        className="thread-card-panel"
        aria-label="This thread"
        role={docked ? "complementary" : "dialog"}
        data-docked={docked || undefined}
      >
        {body}
      </aside>
    </>
  );
}
