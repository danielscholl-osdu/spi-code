// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ThreadAgent } from "@spi-code/contracts";
import { useNow } from "../../components/evidence/useNow.js";
import { Icon } from "../../components/icons/Icon.js";
import { elapsed } from "../../threads/entries.js";
import { Markdown } from "../../threads/Markdown.js";
import { Spinner } from "../../threads/parts.js";
import { AgentMark, agentTook } from "../../threads/Timeline.js";

/** Every agent the thread ran; a row opens its own tab. */
export function AgentsTab({
  agents,
  onAgent,
}: {
  agents: readonly ThreadAgent[];
  onAgent(id: string): void;
}) {
  const now = useNow(1000);
  if (agents.length === 0)
    return (
      <p className="panel-empty" data-quiet="none">
        This thread ran no agents.
      </p>
    );
  return (
    <ul className="agent-list">
      {agents.map((agent) => (
        <li key={agent.id}>
          <button type="button" className="thread-line" onClick={() => onAgent(agent.id)}>
            <AgentMark state={agent.state} />
            <b>{agent.name}</b>
            <span>{agentTook(agent, now)}</span>
            {agent.note && <small>{agent.note}</small>}
          </button>
        </li>
      ))}
    </ul>
  );
}

const STATE: Record<ThreadAgent["state"], string> = {
  running: "Working",
  waiting: "Waiting for you",
  done: "Done",
  failed: "Failed",
};

/** One agent's own thread, read only. */
export function AgentTab({
  agent,
  modelName,
  onOpenLink,
}: {
  agent: ThreadAgent;
  modelName(id: string): string;
  onOpenLink(url: string): void;
}) {
  const now = useNow(1000);
  const { state, startedAt, endedAt, steps = [] } = agent;
  const running = state === "running";
  return (
    <div className="agent-tab">
      <header>
        <span className="agent-tile">
          <Icon name="bot" size={12} />
        </span>
        <b>{agent.name}</b>
        <span>{`${STATE[state]} · ${elapsed((endedAt ?? now) - startedAt)}`}</span>
      </header>
      <div className="agent-tab-body">
        {agent.brief && (
          <div className="agent-brief">
            <p>Copilot asked</p>
            <p>{agent.brief}</p>
          </div>
        )}
        {steps.length > 0 && (
          <ul>
            {steps.map((step, at) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: steps are only ever added at the end.
              <li key={at}>
                <span className="thread-slot" aria-hidden="true">
                  {running && at === steps.length - 1 ? (
                    <Spinner />
                  ) : (
                    <Icon name="chevR" size={12} />
                  )}
                </span>
                {step}
              </li>
            ))}
          </ul>
        )}
        {(state === "failed" || state === "waiting") && agent.note && <p>{agent.note}</p>}
        {agent.answer && <Markdown text={agent.answer} onOpenLink={onOpenLink} />}
      </div>
      <footer>
        {[
          running ? "Read-only · reply in the thread to steer" : "Done · follow up in the thread",
          ...(agent.model ? [modelName(agent.model)] : []),
        ].join(" · ")}
      </footer>
    </div>
  );
}
