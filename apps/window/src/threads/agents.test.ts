// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ThreadAgent, ThreadWireEvent } from "@spi-code/contracts";
import { expect, it } from "vitest";
import { agentsWords, cardAgents, threadAgents } from "./agents.js";

const agent = (id: string, state: ThreadAgent["state"]): ThreadAgent => ({
  id,
  name: id,
  state,
  startedAt: 1,
});
const none = new Set<string>();

it("has no agents to show for a thread that ran none", () => {
  expect(threadAgents(undefined)).toEqual([]);
  expect(cardAgents([], none)).toBeUndefined();
});

it("keeps each agent's last state, in the order they started", () => {
  const event = (sequence: number, state: ThreadAgent): ThreadWireEvent => ({
    threadId: "t1",
    sequence,
    at: 1,
    type: "agent.state",
    agent: state,
  });
  const agents = threadAgents([
    event(1, agent("legal", "running")),
    event(2, agent("indexer", "running")),
    event(3, agent("legal", "done")),
  ]);
  expect(agents.map(({ id, state }) => [id, state])).toEqual([
    ["legal", "done"],
    ["indexer", "running"],
  ]);
  expect(agentsWords(agents)).toBe("1 running · 1 finished");
});

it("puts what waits on the operator first, and counts what does not fit", () => {
  const running = ["a", "b", "c"].map((id) => agent(id, "running"));
  const many = cardAgents([...running, agent("d", "failed"), agent("e", "waiting")], none);
  expect(many?.words).toBe("3 running");
  expect(many?.shown.map(({ id }) => id)).toEqual(["d", "e", "a"]);
  expect(many?.rest).toEqual({ words: "2 more" });

  const failures = ["a", "b", "c", "d"].map((id) => agent(id, "failed"));
  expect(cardAgents(failures, none)?.rest).toEqual({ words: "1 failed" });
});

it("moves a failure to the previous agents once it was opened, and a done one at once", () => {
  const agents = [agent("a", "failed"), agent("b", "done")];
  expect(cardAgents(agents, none)).toEqual({
    words: "",
    shown: [agents[0]],
    rest: { words: "Previous agents", count: "1" },
  });
  expect(cardAgents(agents, new Set(["a"]))).toEqual({
    words: "",
    shown: [],
    rest: { words: "Previous agents", count: "2" },
  });
});
