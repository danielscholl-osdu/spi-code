// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type ChangeCounts,
  type ChecksLine,
  filesWords,
  type PlaceFacts,
  type RailLine,
  type RailPlace,
  type StationAction,
  type StationIcon,
  type ThreadAgent,
  threadRail,
  type ViewSnapshot,
} from "@spi-code/contracts";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { navigate, type Route, routeHash } from "../app/navigation.js";
import { useNow } from "../components/evidence/useNow.js";
import { age } from "../components/evidence/words.js";
import { Icon, type IconName } from "../components/icons/Icon.js";
import { agentsWords, cardAgents } from "./agents.js";
import { NowBlock, type NowBlockProps } from "./NowBlock.js";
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
  push: "arrowUp",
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
  const share = Math.floor((added / (added + removed)) * SQUARES);
  return Math.min(removed ? SQUARES - 1 : SQUARES, Math.max(added ? 1 : 0, share));
}

function DiffBar({ changes, onOpen }: { changes: ChangeCounts; onOpen(): void }) {
  const { files, added, removed } = changes;
  const green = greens(added, removed);
  const words = `${filesWords(files)} changed, ${added} added, ${removed} removed`;
  return (
    <button
      type="button"
      className="thread-quiet rail-diff"
      aria-label={`Changes: ${words}`}
      title={`+${added} −${removed} · ${filesWords(files)}`}
      onClick={onOpen}
    >
      {Array.from({ length: SQUARES }, (_, at) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: five squares, never reordered.
        <i key={at} data-on={at < green ? "added" : added + removed ? "removed" : undefined} />
      ))}
    </button>
  );
}

const CHECK_MARKS: Readonly<Record<Exclude<ChecksLine["mark"], "spin" | undefined>, IconName>> = {
  passed: "tick",
  failed: "circleX",
  unread: "alert",
  waiting: "ring",
};

type OpenLink = (url: string) => void;
function Out({
  url,
  className,
  dim,
  onOpen,
  children,
}: {
  url: string;
  className: string;
  dim?: true | undefined;
  onOpen: OpenLink;
  children: ReactNode;
}) {
  return (
    <a
      className={className}
      data-dim={dim}
      href={url}
      title={url}
      onClick={(event) => {
        event.preventDefault();
        onOpen(url);
      }}
    >
      {children} <span aria-hidden="true">↗</span>
    </a>
  );
}

function Checks({ checks, onOpen }: { checks: ChecksLine; onOpen: OpenLink }) {
  const { tone, mark, lead, rest, failed, more } = checks;
  return (
    <div className="rail-checks" data-tone={tone}>
      <p>
        <span className="rail-check-mark" aria-hidden="true">
          {mark === "spin" ? (
            <Spinner size={12} />
          ) : (
            mark && <Icon name={CHECK_MARKS[mark]} size={12} stroke={2} />
          )}
        </span>
        <span>
          <span className="rail-lead">{lead}</span>
          {rest && ` · ${rest}`}
        </span>
      </p>
      {failed.map(({ name, url }, at) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: two checks may share a name.
        <p key={at}>
          <span className="rail-check-mark" data-failed="">
            <Icon name="circleX" size={12} stroke={2} />
          </span>
          <Out className="rail-check" url={url} onOpen={onOpen}>
            {name}
          </Out>
        </p>
      ))}
      {more && (
        <p>
          <span className="rail-check-mark" />
          <Out className="rail-more" url={more.url} onOpen={onOpen}>
            +{more.count} more
          </Out>
        </p>
      )}
    </div>
  );
}

function Places({ places, onOpen }: { places: readonly RailPlace[]; onOpen: OpenLink }) {
  return (
    <div className="rail-places">
      {places.map(({ id, label, value, url, sub }) => (
        <div key={id}>
          <span className="rail-muted">{label}</span>
          {url ? (
            <Out className="rail-place" url={url} onOpen={onOpen}>
              {value}
            </Out>
          ) : (
            <span className="rail-muted">{value}</span>
          )}
          {sub && <span className="rail-muted">{sub}</span>}
        </div>
      ))}
    </div>
  );
}

function RailTile({ line }: { line: RailLine }) {
  const { icon, tone, mark } = line;
  if (line.opens)
    return (
      <span className="rail-pair" aria-hidden="true">
        <span className="rail-tile" data-tone="upstream">
          <Icon name="gitlab" size={9} />
        </span>
        <span className="rail-tile">
          <Icon name="github" size={9} />
        </span>
      </span>
    );
  return (
    <span className="rail-tile" data-tone={tone} data-mark={mark?.tone}>
      <Icon name={STATION_ICONS[icon]} size={13} />
    </span>
  );
}

function Line({
  line,
  onAction,
  onChanges,
  onOpenLink,
}: {
  line: RailLine;
  onAction(action: StationAction): void;
  onChanges(): void;
  onOpenLink: OpenLink;
}) {
  const [open, setOpen] = useState(false);
  const { value, to, url, dim, note, detail, mark, changes, actions, checks, opens } = line;
  return (
    <div className="rail-entry" data-line={line.id}>
      <RailTile line={line} />
      <div className="rail-body">
        {opens ? (
          <button
            type="button"
            className="thread-quiet rail-line rail-fold"
            aria-expanded={open}
            title={opens.map((place) => place.value).join(" → ")}
            onClick={() => setOpen(!open)}
          >
            <span className="rail-value">{value}</span>
            <span className="rail-muted" aria-hidden="true">
              →
            </span>
            <span className="visually-hidden">into</span>
            <span className="rail-value rail-value--gives">{to}</span>
            {note && <span className="rail-note">· {note}</span>}
            <Icon name="chevD" size={12} />
          </button>
        ) : (
          <div className="rail-line">
            {url ? (
              <Out className="rail-value rail-value--gives" url={url} dim={dim} onOpen={onOpenLink}>
                {value}
              </Out>
            ) : (
              <span
                className="rail-value rail-value--gives"
                data-dim={dim}
                title={line.id === "branch" ? value : undefined}
              >
                {value}
              </span>
            )}
            {mark && (
              <span className="rail-mark" data-tone={mark.tone}>
                {mark.spin && <Spinner size={10} />}
                {mark.words}
              </span>
            )}
            {note && (
              <span className="rail-note" data-long={dim && url ? "" : undefined}>
                · {note}
              </span>
            )}
            {changes && <DiffBar changes={changes} onOpen={onChanges} />}
          </div>
        )}
        {open && opens && <Places places={opens} onOpen={onOpenLink} />}
        {detail && <p className="rail-detail">{detail}</p>}
        {checks && <Checks checks={checks} onOpen={onOpenLink} />}
        {actions && (
          <span className="rail-actions">
            {actions.map((action) => (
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
    </div>
  );
}

function Rail({
  facts,
  ...rest
}: { facts: PlaceFacts } & Omit<Parameters<typeof Line>[0], "line">) {
  const now = useNow();
  return (
    <section
      className="rail"
      aria-label={facts.scope === "program" ? "What this thread can touch" : "Where Copilot works"}
    >
      {threadRail(facts, now).map((line) => (
        <Line key={line.id} line={line} {...rest} />
      ))}
    </section>
  );
}

function AgentLine({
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

interface ThreadCardProps {
  summary: ThreadSummary;
  threads: readonly ThreadSummary[];
  facts: PlaceFacts;
  body: ViewSnapshot | null | undefined;
  agents: readonly ThreadAgent[];
  opened: ReadonlySet<string>;
  /** The agent whose tab shows. */
  activeAgent?: string | undefined;
  docked: boolean;
  now: NowBlockProps;
  /** Changes when something asks for the now block, which then takes focus. */
  toNow: number;
  onClose(): void;
  onAction(action: StationAction): void;
  onChanges(): void;
  onAgent(id: string): void;
  onAgents(): void;
  onOpenLink(url: string): void;
}

/** Where the thread works, as one rail, with its agents under it. */
export function ThreadCard(props: ThreadCardProps) {
  const { summary, facts, agents, docked, toNow, onClose } = props;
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
  useEffect(() => {
    if (toNow)
      root.current?.querySelector<HTMLElement>(".now-block")?.focus({ preventScroll: true });
  }, [toNow]);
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
        </div>
        <Lineage summary={summary} threads={props.threads} />
        <Rail
          facts={facts}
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
        {!docked && (
          <div className="card-strip">
            Thread card
            <button
              type="button"
              className="thread-quiet"
              aria-label="Close thread card"
              title="Close (Esc)"
              onClick={onClose}
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        )}
        <NowBlock {...props.now} />
        {body}
      </aside>
    </>
  );
}
