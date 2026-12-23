// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ThreadAgent, ThreadWireEvent } from "@spi-code/contracts";

/** The card shows this many agents before it counts the rest. */
const SHOWN = 3;

/** Every agent the thread ran, as its last entry left it, in the order they started. */
export function threadAgents(events: readonly ThreadWireEvent[] | undefined): ThreadAgent[] {
  const agents = new Map<string, ThreadAgent>();
  for (const event of events ?? [])
    if (event.type === "agent.state") agents.set(event.agent.id, event.agent);
  return [...agents.values()];
}

const waits = ({ state }: ThreadAgent) => state === "failed" || state === "waiting";
/** Whether it still wants the operator: it runs, or it failed or waits and was not opened. */
export const agentAsks = (agent: ThreadAgent, opened: ReadonlySet<string>) =>
  agent.state === "running" || (waits(agent) && !opened.has(agent.id));

export interface CardAgents {
  /** "2 running", or what else counts them; empty when none runs. */
  words: string;
  shown: ThreadAgent[];
  /** The row that opens the whole list. */
  rest?: { words: string; count?: string };
}

/** What the card shows of the agents: those that fail or wait first, then the running ones. */
export function cardAgents(
  agents: readonly ThreadAgent[],
  opened: ReadonlySet<string>,
): CardAgents | undefined {
  if (agents.length === 0) return undefined;
  const asks = agents
    .filter((agent) => agentAsks(agent, opened))
    .sort((a, b) => Number(waits(b)) - Number(waits(a)));
  const shown = asks.slice(0, SHOWN);
  const hidden = asks.slice(SHOWN);
  const running = agents.filter(({ state }) => state === "running").length;
  const failed = hidden.filter(({ state }) => state === "failed").length;
  const past = agents.length - asks.length;
  const rest = failed
    ? { words: `${failed} failed` }
    : hidden.length
      ? { words: `${hidden.length + past} more` }
      : past
        ? { words: "Previous agents", count: String(past) }
        : undefined;
  return { words: running ? `${running} running` : "", shown, ...(rest ? { rest } : {}) };
}

export function agentsWords(agents: readonly ThreadAgent[]): string {
  const count = (state: ThreadAgent["state"]) => agents.filter((a) => a.state === state).length;
  return [
    [count("running"), "running"],
    [count("waiting"), "waiting"],
    [count("failed"), "failed"],
    [count("done"), "finished"],
  ]
    .filter(([n]) => n)
    .map(([n, word]) => `${n} ${word}`)
    .join(" · ");
}
