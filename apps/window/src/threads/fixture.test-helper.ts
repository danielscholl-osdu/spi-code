// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ModelOption, PlaceOption, ThreadViewProps, TimelineEntry } from "./types.js";

export const FIXTURE_MODELS: ModelOption[] = [
  {
    id: "claude-sonnet-5.5",
    name: "Claude Sonnet 5.5",
    multiplier: 1,
    policy: "enabled",
    reasoningEfforts: ["low", "medium", "high"],
    defaultReasoningEffort: "medium",
  },
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", multiplier: 1, policy: "enabled" },
  {
    id: "claude-opus-5.5",
    name: "Claude Opus 5.5",
    multiplier: 3,
    policy: "enabled",
    reasoningEfforts: ["low", "medium", "high"],
    defaultReasoningEffort: "high",
  },
  { id: "gpt-6-mini", name: "GPT-6 mini", multiplier: 0, policy: "enabled" },
  { id: "gemini-3-pro", name: "Gemini 3 Pro", multiplier: 1, policy: "disabled" },
];

export const FIXTURE_PLACES: PlaceOption[] = [
  "Today",
  "Environment",
  "Template",
  "Upstream",
  "partition",
  "legal",
  "entitlements",
  "indexer",
  "storage",
  "search",
].map((label) => ({ id: label.toLowerCase(), label, icon: "box" }));

type Call = Extract<TimelineEntry, { kind: "call" }>;

export const fixtureCall = (id: string, done: string, call: Partial<Call> = {}): TimelineEntry => ({
  kind: "call",
  id,
  turnId: "t1",
  name: "workspace.read",
  words: { busy: done, done },
  status: "done",
  ...call,
});

/** A thread in its first turn, one failed step in and answering. */
export const FIXTURE_ENTRIES: TimelineEntry[] = [
  {
    kind: "user",
    id: "u1",
    text: "Build is red on this PR. Find out why and fix it.",
    chips: ["PR #251 · Build failed"],
    model: "Auto",
  },
  { kind: "turn", id: "turn:t1", turnId: "t1", since: 0, state: "running", files: 0, agents: 0 },
  fixtureCall("c1", "Read partition's pull request #251", { name: "spi_inspect" }),
  fixtureCall("c2", "Read the build's log", {
    name: "spi_run_log",
    status: "failed",
    said: "The run's logs have expired",
    args: '{"run":9812}',
    result: "HTTP 410: logs expired",
  }),
  { kind: "assistant", id: "a1", turnId: "t1", text: "The retry test waits a fixed **200 ms**." },
  fixtureCall("c3", "Edited BlobRetryTest.java"),
  {
    kind: "assistant",
    id: "a2",
    turnId: "t1",
    text: "Running the partition-azure tests now. The first module",
    streaming: true,
  },
];

export const noop = () => {};

export function fixtureThread(overrides: Partial<ThreadViewProps> = {}): ThreadViewProps {
  return {
    entries: FIXTURE_ENTRIES,
    scope: { id: "partition", label: "partition" },
    context: [],
    onRemoveContext: noop,
    places: FIXTURE_PLACES,
    models: FIXTURE_MODELS,
    choice: { model: "auto" },
    onChoose: noop,
    account: { login: "operator", usedPercent: 41 },
    running: true,
    draft: false,
    onSend: noop,
    onStop: noop,
    ...overrides,
  };
}

/** A long thread: alternating questions and answers, `count` rows in all. */
export function longThread(count: number): TimelineEntry[] {
  return Array.from({ length: count }, (_, i) =>
    i % 2 === 0
      ? { kind: "user", id: `u${i}`, text: `Question ${i}` }
      : { kind: "assistant", id: `a${i}`, turnId: `t${i}`, text: `Answer ${i}` },
  );
}
