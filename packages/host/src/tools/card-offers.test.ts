// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { STACK_REPO, TEMPLATE_REPO } from "@spi-code/core";
import type { ThreadDefinition, TurnRequest } from "@spi-code/threads";
import { expect, it, vi } from "vitest";
import { ScopeRegistry } from "../scopes/registry.js";
import { registerCardTools } from "./card-offers.js";
import { mergePrDescription, mergePrTool } from "./merge-pr.js";
import { syncTemplateDescription, syncTemplateTool } from "./sync-template.js";

const repo = "Azure/osdu-spi-partition";
const search = "Azure/osdu-spi-search";
const held = { id: "card-1", state: "pending" as const, threadId: "other-thread", count: 1 };
const toolNames = ["sync_template", "merge_pr"];
const landing = {
  branch: "spi/thread",
  baseRef: "main",
  worktree: "fixture",
  head: "a".repeat(40),
};
const requestLanding = {
  ...landing,
  target: "request",
  sourceBranch: "update",
  requestNumber: 42,
} as const;

function offers(disabled?: string) {
  const scopes = new ScopeRegistry([
    { id: "partition", repo, upstream: "osdu/platform/system/partition" },
    { id: "search", repo: search, upstream: "osdu/platform/system/search" },
    { id: "unprovisioned", upstream: "osdu/platform/system/unprovisioned" },
    { id: "declared-template", repo: TEMPLATE_REPO.toLowerCase(), upstream: "upstream/template" },
    { id: "declared-stack", repo: STACK_REPO, upstream: "upstream/stack" },
    { id: "duplicate", repo: "Azure/osdu-spi-duplicate", upstream: "upstream/one" },
    { id: "duplicate", repo: "Azure/osdu-spi-other", upstream: "upstream/two" },
  ]);
  const names = new Set<string>();
  const cards = {
    register: (name: string) => names.add(name),
    hasExecutor: (name: string) => names.has(name),
    liveCard: vi.fn(() => held),
    listCards: () => [],
    raise: vi.fn(() => {
      throw new Error("Unexpected card raise");
    }),
  };
  const latest = () => undefined;
  const runJSON = vi.fn(() => {
    throw new Error("Unexpected forge read");
  });
  const execute = () => {
    throw new Error("Unexpected card execution");
  };
  const offer = registerCardTools(scopes, cards, [
    {
      description: syncTemplateDescription,
      enabled: () => disabled !== "sync_template",
      bind: (request, fork) =>
        syncTemplateTool({ cards, latest, exec: { runJSON }, forgeCwd: "." }, fork, request),
      execute,
    },
    {
      description: mergePrDescription,
      enabled: () => disabled !== "merge_pr",
      bind: (request, fork) => mergePrTool({ cards, latest }, fork, request),
      execute,
    },
  ]);
  return { offer, cards, runJSON };
}

async function callOffers(offer: ReturnType<typeof offers>["offer"], scope: string, fork?: string) {
  const request: TurnRequest = {
    threadId: "current-thread",
    turnId: "turn",
    thread: { scope },
    message: { prompt: "Check the template PR" },
    signal: new AbortController().signal,
  };
  const tools = offer(request.thread).map(({ bind }) => bind(request).tool);
  expect(tools.map(({ name }) => name)).toEqual(toolNames);
  return Promise.all(
    tools.map(({ name, handler }) => {
      const args = {
        ...(fork === undefined ? {} : { fork }),
        ...(name === "merge_pr" ? { number: 42 } : {}),
      };
      return handler(args, {
        sessionId: "session",
        toolCallId: name,
        toolName: name,
        arguments: args,
      });
    }),
  );
}

it.each<{ label: string; thread: ThreadDefinition; expected: string[]; disabled?: string }>([
  { label: "Program", thread: { scope: "program" }, expected: toolNames },
  { label: "Template Asking", thread: { scope: "template" }, expected: toolNames },
  {
    label: "Template main",
    thread: { scope: "template", landsIn: { ...landing, target: "fork-main" } },
    expected: toolNames,
  },
  {
    label: "Template GitHub request",
    thread: {
      scope: "template",
      landsIn: { ...requestLanding, forge: "github", repository: TEMPLATE_REPO },
    },
    expected: toolNames,
  },
  { label: "fleet service", thread: { scope: "partition" }, expected: toolNames },
  {
    label: "Template started on Upstream",
    thread: { scope: "template", startedOn: "upstream" },
    expected: [],
  },
  {
    label: "Template lands in Upstream",
    thread: { scope: "template", landsIn: { ...landing, target: "upstream" } },
    expected: [],
  },
  {
    label: "Template GitLab request",
    thread: {
      scope: "template",
      landsIn: { ...requestLanding, forge: "gitlab", repository: "upstream/template" },
    },
    expected: [],
  },
  { label: "Environment", thread: { scope: "environment" }, expected: [] },
  { label: "unprovisioned service", thread: { scope: "unprovisioned" }, expected: [] },
  {
    label: "Template misdeclared as a service",
    thread: { scope: "declared-template" },
    expected: [],
  },
  { label: "Stack misdeclared as a service", thread: { scope: "declared-stack" }, expected: [] },
  {
    label: "Sync Template disabled",
    thread: { scope: "template" },
    disabled: "sync_template",
    expected: ["merge_pr"],
  },
  {
    label: "Merge PR disabled",
    thread: { scope: "template" },
    disabled: "merge_pr",
    expected: ["sync_template"],
  },
])("selects card tools for $label", ({ thread, expected, disabled }) => {
  expect(
    offers(disabled)
      .offer(thread)
      .map(({ description }) => description.name),
  ).toEqual(expected);
});

it.each([
  { label: "Program by fleet ID", scope: "program", fork: "search", selected: search },
  { label: "Template by fleet ID", scope: "template", fork: "search", selected: search },
  { label: "Template by repo", scope: "template", fork: search.toLowerCase(), selected: search },
  { label: "service bound to own fork", scope: "partition", selected: repo, fork: undefined },
])(
  "resolves $label and names the thread holding a live card",
  async ({ scope, fork, selected }) => {
    const { offer, cards, runJSON } = offers();
    const refusal = { raised: false, reason: "This fork already has a live card.", ...held };
    await expect(callOffers(offer, scope, fork)).resolves.toEqual([refusal, refusal]);
    expect(cards.liveCard.mock.calls).toEqual([[selected], [selected]]);
    expect(cards.raise).not.toHaveBeenCalled();
    expect(runJSON).not.toHaveBeenCalled();
  },
);

it.each([
  { scope: "program", fork: TEMPLATE_REPO },
  { scope: "template", fork: TEMPLATE_REPO.toUpperCase() },
  { scope: "template", fork: "declared-template" },
  { scope: "template", fork: STACK_REPO.toLowerCase() },
  { scope: "template", fork: "declared-stack" },
  { scope: "template", fork: "unprovisioned" },
  { scope: "template", fork: "undiscovered" },
  { scope: "template", fork: "duplicate", ambiguous: true },
])("refuses named fork $fork in $scope", async ({ scope, fork, ambiguous }) => {
  const { offer, cards, runJSON } = offers();
  const results = await callOffers(offer, scope, fork);
  for (const result of results) {
    expect(result).toMatchObject({
      raised: false,
      reason: expect.stringContaining(
        `${ambiguous ? "Ambiguous" : "Unknown"} fleet fork. Known forks: partition (${repo})`,
      ),
    });
    expect(result).not.toMatchObject({
      reason: expect.stringMatching(/declared-template|declared-stack/u),
    });
  }
  expect(cards.liveCard).not.toHaveBeenCalled();
  expect(cards.raise).not.toHaveBeenCalled();
  expect(runJSON).not.toHaveBeenCalled();
});
