// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ThreadAgent } from "@spi-code/contracts";
import { type KeyboardEvent, useEffect, useId, useMemo } from "react";
import { useStore } from "zustand";
import { Icon } from "../../components/icons/Icon.js";
import { threadAgents } from "../../threads/agents.js";
import { openPlace } from "../../threads/open-place.js";
import { threadStore } from "../../threads/store.js";
import { type SideTab, sideOf, surfaceStore } from "../../threads/surface-store.js";
import { RightPanelFrame } from "../RightPanelFrame.js";
import { AgentsTab, AgentTab } from "./AgentsTab.js";
import { ChangesTab } from "./ChangesTab.js";
import { SourcesTab } from "./SourcesTab.js";
import "../panels.css";

const NAMES = { changes: "Changes", sources: "Sources", agents: "Agents" } as const;

const agentOf = (tab: SideTab, agents: readonly ThreadAgent[]) =>
  tab.startsWith("agent:") ? agents.find(({ id }) => id === tab.slice("agent:".length)) : undefined;
const nameOf = (tab: SideTab, agents: readonly ThreadAgent[]) =>
  tab in NAMES ? NAMES[tab as keyof typeof NAMES] : (agentOf(tab, agents)?.name ?? "Agent");

const openLink = (url: string) => void window.spi?.openExternal(url);

/** A thread's side panel: the tabs opened in it, each with its own close. */
export function ThreadPanel({
  id,
  presentation,
}: {
  id: string;
  presentation: "inline" | "sheet" | "closed";
}) {
  const base = useId();
  const side = useStore(surfaceStore, (state) => sideOf(state, id));
  const summary = useStore(threadStore, (state) =>
    state.threads?.find((thread) => thread.id === id),
  );
  const events = useStore(threadStore, (state) => state.events[id]);
  const catalog = useStore(threadStore, (state) => state.catalog);
  const agents = useMemo(() => threadAgents(events), [events]);
  const { show, hide, closeTab, widen } = surfaceStore.getState();
  const { tabs, open } = side;
  const active = side.active ?? tabs[0];
  useEffect(() => {
    if (!open || !active) return;
    document
      .getElementById(`${base}-tab-${active}`)
      ?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, [base, active, open]);
  if (!active) return null;
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = tabs[(tabs.indexOf(active) + step + tabs.length) % tabs.length];
    if (!next) return;
    show(id, next);
    document.getElementById(`${base}-tab-${next}`)?.focus();
  };
  const agent = agentOf(active, agents);
  const size = side.wide ? "Restore the side panel" : "Widen the side panel";
  return (
    <RightPanelFrame open={open} presentation={presentation} onClose={() => hide(id)}>
      <aside aria-label="Side panel" className="right-panel">
        <div className="panel-tabs pane-header">
          <div role="tablist" aria-label="Side panel" className="panel-tablist">
            {tabs.map((tab) => {
              const name = nameOf(tab, agents);
              return (
                <span key={tab} className="panel-tab" data-active={tab === active || undefined}>
                  <button
                    id={`${base}-tab-${tab}`}
                    type="button"
                    role="tab"
                    data-tab={tab}
                    title={name}
                    aria-selected={tab === active}
                    aria-controls={`${base}-panel`}
                    tabIndex={tab === active ? 0 : -1}
                    onClick={() => show(id, tab)}
                    onKeyDown={onKeyDown}
                  >
                    {tab.startsWith("agent:") && <Icon name="bot" size={13} />}
                    <span>{name}</span>
                  </button>
                  <button
                    type="button"
                    className="panel-tab-close"
                    aria-label={`Close ${name}`}
                    onClick={() => closeTab(id, tab)}
                  >
                    <Icon name="x" size={12} />
                  </button>
                </span>
              );
            })}
          </div>
          <span className="panel-tools">
            {presentation === "inline" && (
              <button
                type="button"
                aria-label={size}
                title={size}
                onClick={() => widen(id, !side.wide)}
              >
                <Icon name={side.wide ? "shrink" : "expand"} size={14} />
              </button>
            )}
            <button
              type="button"
              aria-label="Close side panel"
              title="Close side panel"
              onClick={() => hide(id)}
            >
              <Icon name="x" size={15} />
            </button>
          </span>
        </div>
        <div
          id={`${base}-panel`}
          role="tabpanel"
          aria-labelledby={`${base}-tab-${active}`}
          className="panel-body"
          data-tab={active.startsWith("agent:") ? "agent" : active}
        >
          {active === "changes" ? (
            <ChangesTab id={id} summary={summary} />
          ) : active === "sources" ? (
            <SourcesTab id={id} summary={summary} onPlace={(place) => openPlace(id, place)} />
          ) : active === "agents" ? (
            <AgentsTab agents={agents} onAgent={(agentId) => show(id, `agent:${agentId}`)} />
          ) : agent ? (
            <AgentTab
              agent={agent}
              modelName={(model) =>
                catalog?.models.find((entry) => entry.id === model)?.name ?? model
              }
              onOpenLink={openLink}
            />
          ) : (
            <p className="panel-empty" data-quiet="not-known">
              This agent is not in the thread.
            </p>
          )}
        </div>
      </aside>
    </RightPanelFrame>
  );
}
