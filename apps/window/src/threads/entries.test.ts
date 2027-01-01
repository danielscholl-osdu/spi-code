// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type JobSummary,
  partsText,
  type ThreadAgent,
  type ThreadWireEvent,
} from "@spi-code/contracts";
import { expect, it } from "vitest";
import { elapsed, threadEntries } from "./entries.js";
import { ledgerJobs } from "./jobs.js";
import { timelineRows, turnWords } from "./rows.js";
import type { ModelOption } from "./types.js";

const models: ModelOption[] = [
  { id: "opus", name: "Opus", policy: "enabled", reasoningEfforts: ["high"] },
  { id: "sonnet", name: "Sonnet", policy: "enabled" },
];
let sequence = 0;
const at = 1;
const threadId = "t1";
const created: ThreadWireEvent = {
  threadId,
  sequence: ++sequence,
  at,
  type: "thread.created",
  thread: { scope: "indexer" },
};
const sent = (
  messageId: string,
  message: Extract<ThreadWireEvent, { type: "message.sent" }>["message"],
): ThreadWireEvent => ({
  threadId,
  sequence: ++sequence,
  at,
  type: "message.sent",
  messageId,
  message,
});
const turn = (turnId: string) => ({ threadId, sequence: ++sequence, at, turnId });

const event = (turnId: string, body: Record<string, unknown>) =>
  ({ ...turn(turnId), ...body }) as ThreadWireEvent;
const tool = (callId: string, name: string, kind: "command" | "tool", args: unknown) =>
  event("u1", { type: "tool.started", callId, name, kind, arguments: args });
const done = (callId: string) =>
  event("u1", {
    type: "tool.finished",
    callId,
    outcome: "completed",
    result: "",
    resultBytes: 0,
    durationMs: 1,
  });

it("says the model under a message where it changes, and what Auto turned out to be", () => {
  const { entries } = threadEntries(
    [
      created,
      sent("m1", { prompt: "one", model: "sonnet" }),
      { ...turn("u1"), type: "turn.started", messageId: "m1" },
      { ...turn("u1"), type: "turn.model", model: "sonnet" },
      { ...turn("u1"), type: "turn.finished", outcome: "completed" },
      sent("m2", { prompt: "two", model: "sonnet" }),
      { ...turn("u2"), type: "turn.started", messageId: "m2" },
      { ...turn("u2"), type: "turn.finished", outcome: "completed" },
      sent("m3", { prompt: "three", model: "opus", reasoningEffort: "high" }),
      { ...turn("u3"), type: "turn.started", messageId: "m3" },
      { ...turn("u3"), type: "turn.finished", outcome: "completed" },
      sent("m4", { prompt: "four", model: "auto" }),
      { ...turn("u4"), type: "turn.started", messageId: "m4" },
      { ...turn("u4"), type: "turn.model", model: "unlisted" },
      { ...turn("u4"), type: "turn.finished", outcome: "completed" },
      sent("m5", { prompt: "five", model: "auto", fusionTier: "high" }),
      { ...turn("u5"), type: "turn.started", messageId: "m5" },
      { ...turn("u5"), type: "turn.model", model: "opus" },
    ],
    models,
  );
  expect(entries.flatMap((entry) => (entry.kind === "user" ? [entry.model] : []))).toEqual([
    "Sonnet",
    undefined,
    "Opus High",
    "Auto → unlisted",
    "Copilot Fusion High → Opus",
  ]);
});

it("shows a message's chips by subject, and a turn's calls, reply and end as the journal has them", () => {
  const { entries, running } = threadEntries(
    [
      created,
      sent("m1", {
        prompt: "Why?",
        attachments: [{ name: "context:sync-run:indexer", content: "{}" }],
      }),
      { ...turn("u1"), type: "turn.started", messageId: "m1" },
      { ...turn("u1"), type: "assistant.delta", text: "Read" },
      { ...turn("u1"), type: "assistant.delta", text: "ing." },
      {
        ...turn("u1"),
        type: "tool.started",
        callId: "c1",
        name: "spi_inspect",
        kind: "tool",
        arguments: { id: "x" },
      },
      {
        ...turn("u1"),
        type: "tool.finished",
        callId: "c1",
        outcome: "failed",
        result: "denied",
        resultBytes: 6,
        durationMs: 1,
      },
      {
        ...turn("u1"),
        type: "tool.started",
        callId: "c2",
        name: "spi_brief",
        kind: "tool",
        arguments: {},
      },
      { ...turn("u1"), type: "assistant.delta", text: "Done." },
      {
        ...turn("u1"),
        type: "turn.finished",
        outcome: "failed",
        failure: "Copilot stopped answering.",
      },
    ],
    models,
  );
  expect(running).toBe(false);
  expect(entries).toEqual([
    { kind: "user", id: "m1", text: "Why?", chips: ["sync-run:indexer"], model: "Auto" },
    expect.objectContaining({ kind: "turn", state: "failed", since: 1, end: 1 }),
    expect.objectContaining({ kind: "assistant", text: "Reading.", streaming: false }),
    expect.objectContaining({
      kind: "call",
      id: "c1",
      status: "failed",
      args: '{"id":"x"}',
      result: "denied",
    }),
    expect.objectContaining({ kind: "call", id: "c2", status: "unknown" }),
    expect.objectContaining({ kind: "assistant", text: "Done.", streaming: false }),
    {
      kind: "notice",
      id: "end:u1",
      turnId: "u1",
      tone: "warning",
      text: "The turn failed. Copilot stopped answering.",
      retry: "Why?",
    },
  ]);
});

it.each([
  ["GitHub replaced the token while Copilot was working. Send again.", false],
  [
    "GitHub did not say which account the new token belongs to, so nothing was sent. Send again.",
    false,
  ],
  ["gh auth token timed out.", false],
  ["Authorization error. Your credentials may be expired or invalid.", true],
  ["Request session.resume failed with message: 401 Unauthorized: Bad credentials", true],
  ["Auto couldn't pick a model: no model answered (the request was not authorized)", true],
])("points a failed turn to Readiness only when the sign-in failed: %s", (failure, readiness) => {
  const { entries } = threadEntries(
    [
      created,
      sent("m1", { prompt: "Why?" }),
      event("u1", { type: "turn.started", messageId: "m1" }),
      event("u1", { type: "turn.finished", outcome: "failed", failure }),
    ],
    models,
  );
  expect(entries.at(-1)).toEqual({
    kind: "notice",
    id: "end:u1",
    turnId: "u1",
    tone: "warning",
    text: `The turn failed. ${failure}`,
    retry: "Why?",
    ...(readiness ? { readiness } : {}),
  });
});

it("keeps a turn running until the journal ends it, and says a restart cancelled a queued message", () => {
  const started = [
    created,
    sent("m1", { prompt: "Go" }),
    { ...turn("u1"), type: "turn.started", messageId: "m1" },
  ] as ThreadWireEvent[];
  expect(threadEntries(started, models).running).toBe(true);
  const { entries, running } = threadEntries(
    [
      ...started,
      { ...turn("u1"), type: "turn.finished", outcome: "cancelled", reason: "restart" },
      sent("m2", { prompt: "And then?" }),
      {
        threadId,
        sequence: ++sequence,
        at,
        type: "message.cancelled",
        messageId: "m2",
        reason: "restart",
      },
    ],
    models,
  );
  expect(running).toBe(false);
  expect(entries.slice(1)).toEqual([
    expect.objectContaining({ kind: "turn", state: "cancelled" }),
    expect.objectContaining({
      kind: "notice",
      text: "Ended when SPI Code restarted.",
      retry: "Go",
    }),
    expect.objectContaining({ kind: "user", id: "m2" }),
    expect.objectContaining({
      kind: "notice",
      text: "Not run: SPI Code restarted before it started.",
      retry: "And then?",
    }),
  ]);
});

const EDIT = "--- a/src.ts\n+++ b/src.ts\n@@\n-old\n+new";
const asks = (approvalId: string, path: string, more: object = {}) =>
  event("u1", {
    type: "approval.requested",
    approvalId,
    kind: "write",
    detail: path,
    path,
    diff: EDIT,
    ...more,
  });
const answers = (approvalId: string, approved: boolean, reason?: string) =>
  event("u1", {
    type: "approval.resolved",
    approvalId,
    approved,
    ...(reason ? { reason } : {}),
  });
const receipts = (events: ThreadWireEvent[]) =>
  threadEntries(events, models).entries.flatMap((entry) =>
    entry.kind === "receipt" ? [entry.text] : [],
  );
const editing = () => [
  created,
  sent("m1", { prompt: "Edit it" }),
  event("u1", { type: "turn.started", messageId: "m1" }),
];

it("holds an edit the operator has not decided, with its exact diff and the clock stopped", () => {
  const { approvals, entries } = threadEntries(
    [...editing(), { ...asks("a1", "/repo/src.ts"), at: 6001 }],
    models,
  );
  expect(approvals).toEqual([
    expect.objectContaining({
      approvalId: "a1",
      status: "pending",
      path: "/repo/src.ts",
      diff: EDIT,
    }),
  ]);
  expect(entries.find(({ kind }) => kind === "turn")).toMatchObject({
    since: 1,
    pausedAt: 6001,
    phase: "Waiting for you",
  });
});

it.each([
  ["/data/worktrees/thread-1/src/A.java", "src/A.java"],
  ["C:\\data\\worktrees\\thread-1\\src\\A.java", "src\\A.java"],
  ["/data/repos/azure/osdu-spi-partition/checkout/pom.xml", "pom.xml"],
  ["/etc/hosts", "/etc/hosts"],
])("names the file an edit asks for inside its checkout: %s", (path, shown) => {
  const { approvals } = threadEntries([...editing(), asks("a1", path)], models);
  expect(approvals[0]?.path).toBe(shown);
});

it("leaves a receipt for each edit the operator decided, at the time they decided it", () => {
  const events = [
    ...editing(),
    asks("a1", "/repo/A.java"),
    { ...answers("a1", true), at: 7001 },
    asks("a2", "/repo/B.java"),
    { ...answers("a2", true), at: 9001 },
    asks("a3", "/repo/C.java"),
    answers("a3", false),
  ];
  expect(receipts(events)).toEqual([
    "You approved the edit to A.java",
    "You approved the edit to B.java",
    "You declined the edit to C.java",
  ]);
  const kept = threadEntries(events, models).entries.filter(({ kind }) => kind === "receipt");
  expect(kept).toMatchObject([
    { id: "approval:a1", at: 7001 },
    { id: "approval:a2", at: 9001 },
    { id: "approval:a3" },
  ]);
  expect(threadEntries(events, models).approvals).toEqual([]);
});

it("says an edit a restart cut off was not applied", () => {
  const { entries, approvals } = threadEntries(
    [
      ...editing(),
      asks("a1", "/repo/src.ts"),
      event("u1", { type: "approval.cancelled", approvalId: "a1", reason: "restart" }),
      event("u1", { type: "turn.finished", outcome: "cancelled", reason: "restart" }),
    ],
    models,
  );
  expect(approvals).toEqual([]);
  expect(entries).toContainEqual(
    expect.objectContaining({
      kind: "receipt",
      text: "The edit to src.ts was not applied: SPI Code restarted before you decided",
    }),
  );
});

it.each([
  [
    "a service thread",
    created,
    "Auto-accept edits. Edits don't ask. Copilot asks before each command and pull request.",
  ],
  [
    "a program thread",
    { ...created, thread: { scope: "program" } } as const,
    "Supervised. Copilot asks before each command.",
  ],
] as const)("draws access changes after a message in %s", (_name, createdEvent, middle) => {
  const starting = event("u1", { type: "thread.access-changed", accessMode: "ask-except-edits" });
  expect(
    receipts([
      createdEvent,
      starting,
      sent("m1", { prompt: "Check it" }),
      event("u1", { type: "thread.access-changed", accessMode: "auto-accept-edits" }),
      event("u1", { type: "thread.access-changed", accessMode: "ask-except-edits" }),
    ]),
  ).toEqual([
    createdEvent.thread.scope === "program"
      ? "You chose Full access. Copilot runs commands without asking."
      : "You chose Full access. Copilot edits, runs commands and opens pull requests without asking.",
    `You chose ${middle}`,
  ]);
});

it("draws one approval and one receipt when an edit the host passed was asked after all", () => {
  const events = [
    ...editing(),
    asks("passed", "/repo/a.ts", { asked: false }),
    event("u1", { type: "thread.access-changed", accessMode: "supervised" }),
    answers("passed", false, "The edit choice changed before this could run."),
    asks("asked", "/repo/a.ts"),
  ];
  expect(threadEntries(events, models).approvals).toMatchObject([
    { approvalId: "asked", status: "pending" },
  ]);
  expect(receipts([...events, answers("asked", true)])).toEqual([
    "You chose Supervised. Copilot asks before each edit, command and pull request.",
    "You approved the edit to a.ts",
  ]);
});

it("says nothing of an edit the host passed, and why it refused one", () => {
  expect(
    receipts([
      ...editing(),
      asks("pass", "/repo/a.ts", { asked: false }),
      answers("pass", true),
      asks("deny", "/repo/b.ts", { asked: false, reason: "This path is not allowed." }),
      answers("deny", false),
      asks("late", "/repo/c.ts"),
      answers("late", false, "The sandbox policy revision changed."),
    ]),
  ).toEqual([
    "SPI Code refused b.ts: This path is not allowed.",
    "SPI Code refused c.ts: The sandbox policy revision changed.",
  ]);
});

it("keeps a sandbox notice outside a turn as a refusal", () => {
  const { entries } = threadEntries(
    [created, { threadId, at, type: "thread.sandbox", sequence: ++sequence, message: "Refused." }],
    models,
  );
  expect(entries.at(-1)).toMatchObject({ kind: "sandbox", message: "Refused." });
  expect(entries.at(-1)).not.toHaveProperty("report");
});

it("keeps a confined report distinct from a refusal", () => {
  const message = "File names across the drive are visible to Copilot.";
  const { entries } = threadEntries(
    [
      created,
      { threadId, at, type: "thread.sandbox", sequence: ++sequence, message, report: "confined" },
    ],
    models,
  );
  expect(entries.at(-1)).toEqual({
    kind: "sandbox",
    id: `sandbox:${sequence}`,
    message,
    report: "confined",
  });
});

it("keeps host notes in timeline order and distinct from Copilot", () => {
  const { entries } = threadEntries(
    [
      created,
      { ...turn("u1"), type: "assistant.delta", text: "Copilot's first reply." },
      {
        threadId,
        at: Date.parse("2026-12-20T17:10:00Z"),
        type: "thread.note",
        sequence: ++sequence,
        kind: "progress",
        text: "Merged partition #274, alone.",
      },
      { ...turn("u2"), type: "assistant.delta", text: "Copilot's next reply." },
    ],
    models,
  );
  expect(entries.map((entry) => entry.kind)).toEqual(["assistant", "host", "assistant"]);
  expect(entries[1]).toMatchObject({
    kind: "host",
    noteKind: "progress",
    text: "Merged partition #274, alone.",
  });
});

it("keeps a host note outside one running reply and joins deltas around it", () => {
  const note = "The pull request is open.";
  const { entries, running } = threadEntries(
    [
      created,
      sent("m1", { prompt: "Open the PR." }),
      { ...turn("u1"), type: "turn.started", messageId: "m1" },
      { ...turn("u1"), type: "assistant.delta", text: "```sh\ngh pr list" },
      {
        threadId,
        sequence: ++sequence,
        at,
        type: "thread.note",
        kind: "progress",
        text: note,
      },
      { ...turn("u1"), type: "assistant.delta", text: "\n```\nThe first batch\u2026" },
    ],
    models,
  );

  expect(running).toBe(true);
  expect(entries).toEqual([
    expect.objectContaining({ kind: "user", id: "m1", text: "Open the PR." }),
    expect.objectContaining({ kind: "turn", state: "running" }),
    expect.objectContaining({
      kind: "assistant",
      text: "```sh\ngh pr list\n```\nThe first batch\u2026",
      streaming: true,
    }),
    expect.objectContaining({ kind: "host", text: note }),
  ]);
});

const agent = (id: string, state: ThreadAgent["state"], more: Partial<ThreadAgent> = {}) =>
  event("u1", {
    type: "agent.state",
    agent: { id, name: `${id}'s job`, state, startedAt: 1, ...more },
  });

it.each<[string, ThreadWireEvent[], string | undefined]>([
  ["nothing the turn has named", [], undefined],
  [
    "the workspace being prepared",
    [event("u1", { type: "workspace.started", operation: "clone" })],
    "Getting indexer ready",
  ],
  [
    "the Stack's workspace being prepared",
    [
      { ...created, thread: { scope: "environment" } },
      event("u1", { type: "workspace.started", operation: "clone" }),
    ],
    "Getting Stack ready",
  ],
  [
    "a prepared workspace",
    [
      event("u1", { type: "workspace.started", operation: "fetch" }),
      event("u1", { type: "workspace.finished" }),
    ],
    undefined,
  ],
  ["reasoning", [event("u1", { type: "assistant.thinking" })], "Thinking"],
  [
    "a file read",
    [tool("c1", "view", "tool", { path: "/repos/indexer/checkout/README.md" })],
    "Reading README.md",
  ],
  [
    "a command",
    [tool("c1", "bash", "command", { command: "mvn -q test\nmore" })],
    "Running mvn -q test",
  ],
  ["a search", [tool("c1", "grep", "tool", { pattern: "x" })], "Searching the code for x"],
  ["another tool", [tool("c1", "spi_brief", "tool", {})], "Reading Today"],
  ["a finished tool", [tool("c1", "spi_brief", "tool", {}), done("c1")], undefined],
  ["the host's own record", [tool("c1", "workspace.reading", "tool", {})], undefined],
  ["a reply", [event("u1", { type: "assistant.delta", text: "Because" })], "Writing the answer"],
  ["two agents", [agent("a", "running"), agent("b", "running")], "Waiting on 2 agents"],
  ["agents that ended", [agent("a", "done"), agent("b", "failed")], undefined],
  [
    "an approval",
    [
      tool("c1", "bash", "command", { command: "ls" }),
      event("u1", { type: "approval.requested", approvalId: "a1", kind: "shell", detail: "ls" }),
    ],
    "Waiting for you",
  ],
  [
    "a resolved approval",
    [
      event("u1", { type: "approval.requested", approvalId: "a1", kind: "shell", detail: "ls" }),
      event("u1", { type: "approval.resolved", approvalId: "a1", approved: true }),
    ],
    undefined,
  ],
])("names the running turn's phase from %s only", (_, events, phase) => {
  const { entries } = threadEntries(
    [
      created,
      { ...sent("m1", { prompt: "Why?" }), at: 1000 },
      { ...event("u1", { type: "turn.started", messageId: "m1" }), at: 4000 },
      ...events,
    ],
    models,
  );
  const mark = entries.find((entry) => entry.kind === "turn");
  expect(mark).toMatchObject({ since: 1000, state: "running" });
  expect(mark?.phase).toBe(phase);
});

it("waits to start for a sent message the host has not started, and for one the journal lacks", () => {
  const queued = threadEntries([created, { ...sent("m1", { prompt: "Why?" }), at: 2000 }], models);
  const start = { kind: "turn", state: "running", phase: "Waiting to start" };
  expect(queued.entries.at(-1)).toMatchObject({ ...start, since: 2000 });
  expect(queued.busy).toBe(true);
  expect(queued.running).toBe(false);

  const pending = { prompt: "And now?", attachments: ["context:sync-run:indexer"], at: 5000 };
  const journal = [
    created,
    sent("m1", { prompt: "Why?" }),
    event("u1", { type: "turn.started", messageId: "m1" }),
    event("u1", { type: "turn.finished", outcome: "completed" }),
  ];
  const after = journal.at(-1)?.sequence ?? 0;
  const echoed = threadEntries(journal, models, { pending: { ...pending, after } });
  expect(echoed.entries.slice(-2)).toEqual([
    { kind: "user", id: "pending", text: "And now?", chips: ["sync-run:indexer"] },
    expect.objectContaining({ ...start, since: 5000 }),
  ]);

  const held = threadEntries(
    [...journal, { ...sent("m2", { prompt: "And now?" }), at: 5100 }],
    models,
    { pending: { ...pending, after } },
  );
  expect(held.entries.filter((entry) => entry.kind === "user").map(({ id }) => id)).toEqual([
    "m1",
    "m2",
  ]);
  expect(held.entries.at(-1)).toMatchObject({ ...start, since: 5100 });
  expect(threadEntries([], models)).toMatchObject({ entries: [], busy: false });
});

it("keeps what was sent into a running turn waiting under it until Copilot reads it", () => {
  const running = [
    ...editing(),
    event("u1", { type: "assistant.delta", text: "Starting." }),
    { ...sent("m2", { prompt: "Skip the tests" }), steer: true } as ThreadWireEvent,
    sent("m3", { prompt: "Then open it" }),
  ];
  const users = (events: ThreadWireEvent[]) =>
    threadEntries(events, models).entries.map((entry) =>
      entry.kind === "user" ? `${entry.id}:${entry.waits ?? "read"}` : entry.kind,
    );
  expect(users(running)).toEqual(["m1:read", "turn", "assistant", "m2:step", "m3:turn"]);
  const steered = [
    ...running,
    event("u1", { type: "message.steered", messageId: "m2" }),
    event("u1", { type: "assistant.delta", text: "Skipping them." }),
  ];
  expect(users(steered)).toEqual([
    "m1:read",
    "turn",
    "assistant",
    "m2:read",
    "assistant",
    "m3:turn",
  ]);
  const taken = {
    threadId,
    sequence: ++sequence,
    at,
    type: "message.cancelled",
    messageId: "m3",
    reason: "operator",
  } as ThreadWireEvent;
  expect(users([...steered, taken])).not.toContain("m3:turn");
});

it("says the code was not copied, with what fixes it, until a later turn copies it", () => {
  const first = [
    created,
    sent("m1", { prompt: "Report" }),
    event("u1", { type: "turn.started", messageId: "m1" }),
    event("u1", { type: "workspace.started", operation: "clone" }),
    event("u1", { type: "workspace.finished", failure: "git has no sign-in" }),
    event("u1", { type: "turn.finished", outcome: "completed" }),
  ];
  const notices = (events: ThreadWireEvent[]) =>
    threadEntries(events, models).entries.filter(({ kind }) => kind === "notice");
  expect(notices(first)).toEqual([
    {
      kind: "notice",
      id: "copy:u1",
      turnId: "u1",
      tone: "warning",
      text: "SPI Code couldn't copy indexer's code: git has no sign-in. Copilot is answering from the sweep only.",
      readiness: true,
      retry: "Report",
    },
  ]);
  expect(
    notices([
      ...first,
      sent("m2", { prompt: "Report" }),
      event("u2", { type: "turn.started", messageId: "m2" }),
      event("u2", { type: "workspace.finished" }),
    ]),
  ).toEqual([]);
});

it("says the operator stopped a turn and after how long, and says a refused call stopped it", () => {
  const ended = (reason: "operator" | "refused-tool") =>
    threadEntries(
      [
        created,
        { ...sent("m1", { prompt: "Why?" }), at: 1000 },
        event("u1", { type: "turn.started", messageId: "m1" }),
        { ...event("u1", { type: "turn.finished", outcome: "stopped", reason }), at: 66_000 },
      ],
      models,
    );
  const stopped = ended("operator");
  const mark = stopped.entries.at(-1);
  expect(mark).toMatchObject({ kind: "turn", state: "stopped" });
  expect(mark?.kind === "turn" && turnWords(mark)).toBe("Stopped after 1m 05s");
  expect(stopped.busy).toBe(false);
  expect(ended("refused-tool").entries.at(-1)).toMatchObject({
    kind: "notice",
    text: "Copilot stopped after a refused call.",
    retry: "Why?",
  });
});

it.each([
  [0, "0s"],
  [59_999, "59s"],
  [65_000, "1m 05s"],
  [3_600_000 + 3 * 60_000, "1h 03m"],
  [-5, "0s"],
])("reads %i ms as %s", (ms, text) => {
  expect(elapsed(ms)).toBe(text);
});

const rowsOf = (events: ThreadWireEvent[], toggled: readonly string[] = []) =>
  timelineRows(threadEntries(events, models).entries, new Set(toggled)).map((row) =>
    row.kind === "answer" || row.kind === "note" ? `${row.kind}:${row.text}` : row.kind,
  );
const failed = (callId: string) =>
  event("u1", {
    type: "tool.finished",
    callId,
    outcome: "failed",
    result: "No access.",
    resultBytes: 1,
    durationMs: 1,
  });
const work = () => [
  created,
  sent("m1", { prompt: "Why?" }),
  event("u1", { type: "turn.started", messageId: "m1" }),
  event("u1", { type: "assistant.delta", text: "Reading." }),
  tool("c1", "spi_brief", "tool", {}),
];
const finish = () => event("u1", { type: "turn.finished", outcome: "completed" });

it("shows a running turn's steps and folds them once it ends, with only its answer left", () => {
  expect(rowsOf(work())).toEqual(["user", "turn", "note:Reading.", "call"]);
  const ended = [
    ...work(),
    done("c1"),
    event("u1", { type: "assistant.delta", text: "It is clear." }),
    finish(),
  ];
  expect(rowsOf(ended)).toEqual(["user", "turn", "answer:It is clear."]);
  expect(rowsOf(ended, ["turn:u1"])).toEqual([
    "user",
    "turn",
    "note:Reading.",
    "call",
    "answer:It is clear.",
  ]);
});

it("leaves a failed step in sight unless a later one of its kind worked", () => {
  const answer = event("u1", { type: "assistant.delta", text: "Partly." });
  expect(rowsOf([...work(), failed("c1"), answer, finish()])).toEqual([
    "user",
    "turn",
    "call",
    "answer:Partly.",
  ]);
  expect(
    rowsOf([
      ...work(),
      failed("c1"),
      tool("c2", "spi_brief", "tool", {}),
      done("c2"),
      answer,
      finish(),
    ]),
  ).toEqual(["user", "turn", "answer:Partly."]);
});

it("keeps a step the sandbox blocked in sight as blocked, not as a failure", () => {
  const events = [
    ...work(),
    done("c1"),
    tool("c2", "view", "tool", { path: "/etc/hosts" }),
    event("u1", {
      type: "tool.finished",
      callId: "c2",
      outcome: "failed",
      blocked: "sandbox",
      result: "<sandbox is active and blocked this command.>",
      resultBytes: 1,
      durationMs: 1,
    }),
    event("u1", { type: "assistant.delta", text: "Not known." }),
    finish(),
  ];
  expect(rowsOf(events)).toEqual(["user", "turn", "call", "answer:Not known."]);
  const step = threadEntries(events, models).entries.find(({ id }) => id === "c2");
  expect(step).toMatchObject({ status: "blocked", words: { done: "Read hosts" } });
  expect(step?.kind === "call" && step.said).not.toContain("sandbox is active");
});

it("counts a turn's agents and folds them, but keeps a failed one in sight", () => {
  const events = [
    ...work(),
    done("c1"),
    agent("legal", "running"),
    agent("indexer", "running"),
    agent("legal", "done", { answer: "It doesn't build." }),
    agent("indexer", "failed", { note: "No access." }),
    event("u1", { type: "assistant.delta", text: "Two failures." }),
    finish(),
  ];
  expect(rowsOf(events)).toEqual(["user", "turn", "agent", "answer:Two failures."]);
  const mark = threadEntries(events, models).entries.find((entry) => entry.kind === "turn");
  expect(mark && turnWords(mark)).toBe("Worked for 0s · 2 agents");
});

it("keeps the steps open while a finished turn's card waits, and leaves a receipt once it is decided", () => {
  const card = (state: "pending" | "declined") => ({
    id: "merge",
    threadId,
    tool: "merge_pr",
    tier: "change" as const,
    state,
    target: { repo: "Azure/osdu-spi-partition", label: "partition" },
    args: { number: 273 },
    bindings: [],
  });
  const raised = [
    ...work(),
    done("c1"),
    { threadId, sequence: ++sequence, at, type: "card.raised", card: card("pending") },
    finish(),
  ] as ThreadWireEvent[];
  expect(rowsOf(raised)).toEqual(["user", "turn", "note:Reading.", "call"]);
  expect(threadEntries(raised, models).entries[1]).toMatchObject({ phase: "Waiting for you" });
  const declined = [
    ...raised,
    { threadId, sequence: ++sequence, at, type: "card.state", card: card("declined") },
  ] as ThreadWireEvent[];
  expect(rowsOf(declined)).toEqual(["user", "turn", "receipt"]);
  const noted = threadEntries([...declined, sent("m2", { prompt: "Not yet" })], models).entries;
  expect(noted.find((entry) => entry.kind === "receipt")?.text).toBe(
    "You declined merging partition and sent a note",
  );
});

it.each([
  ["another file", "view", { path: "README.md" }, "view", { path: "package.json" }, true],
  ["the same file", "view", { path: "README.md" }, "view", { path: "README.md" }, false],
  [
    "the same file by its full path",
    "view",
    { path: "/data/worktrees/thread-1/README.md" },
    "view",
    { path: "README.md", view_range: [1, 9] },
    false,
  ],
  ["the same file with another tool", "view", { path: "a.ts" }, "edit", { path: "a.ts" }, true],
  [
    "another search there",
    "grep",
    { pattern: "x", path: "." },
    "grep",
    { pattern: "y", path: "." },
    true,
  ],
  [
    "the same command, described anew",
    "bash",
    { command: "mvn -q test", description: "Run the tests" },
    "bash",
    { command: "mvn -q test", description: "Run them again" },
    false,
  ],
  ["the same read", "spi_brief", { a: 1, b: 2 }, "spi_brief", { b: 2, a: 1 }, false],
])(
  "keeps a failed step beside the fold unless the same step later worked: %s",
  (_, name, args, next, then, stays) => {
    const events = [
      ...work().slice(0, -1),
      tool("a", name, "tool", args),
      failed("a"),
      tool("b", next, "tool", then),
      done("b"),
      event("u1", { type: "assistant.delta", text: "Read what I could." }),
      finish(),
    ];
    expect(rowsOf(events).filter((row) => row === "call")).toHaveLength(stays ? 1 : 0);
  },
);

it("draws an spi call that started a job as the job, and keeps a refused or unreadable one a step", () => {
  const finished = (callId: string, outcome: "completed" | "failed", result: unknown) =>
    event("u1", {
      type: "tool.finished",
      callId,
      outcome,
      result,
      resultBytes: 1,
      durationMs: 1,
    });
  const ended = {
    threadId,
    jobId: "j2",
    argv: ["status"],
    startedAt: 10,
    elapsedMs: 5,
    state: "ended",
    endedAt: 15,
    outcome: "failed",
    exitCode: 2,
    result: { kind: "text", stdout: "", stderr: "no stack", truncated: false },
  };
  const { entries } = threadEntries(
    [
      created,
      sent("m1", { prompt: "Reconcile" }),
      { ...turn("u1"), type: "turn.started", messageId: "m1" },
      tool("s1", "spi", "tool", { argv: ["reconcile", "--all"] }),
      finished("s1", "completed", JSON.stringify({ jobId: "j1", state: "running" })),
      tool("s2", "spi", "tool", { argv: ["status"] }),
      finished("s2", "completed", JSON.stringify(ended)),
      tool("s3", "spi", "tool", { argv: ["rm"] }),
      finished("s3", "failed", "spi: arguments refused"),
      tool("s4", "spi", "tool", { argv: ["status"] }),
      finished("s4", "completed", '{"jobId":"j4","sta'),
      { ...turn("u1"), type: "turn.finished", outcome: "completed" },
    ],
    models,
  );
  const work = entries.filter(({ kind }) => kind === "job" || kind === "call");
  expect(work).toEqual([
    {
      kind: "job",
      id: "job:j1",
      turnId: "u1",
      threadId,
      jobId: "j1",
      argv: ["reconcile", "--all"],
    },
    expect.objectContaining({
      kind: "job",
      jobId: "j2",
      ended: expect.objectContaining({ outcome: "failed", exitCode: 2, endedAt: 15 }),
    }),
    expect.objectContaining({ kind: "call", id: "s3", status: "failed" }),
    expect.objectContaining({ kind: "call", id: "s4", status: "done" }),
  ]);
  expect(work[1]).not.toHaveProperty("ended.result");
  const rows = timelineRows(entries, new Set());
  expect(rows.filter(({ kind }) => kind === "command").map(({ id }) => id)).toEqual(["cmd:j2"]);
  const line = rows.find((row) => row.kind === "turn");
  expect(line?.kind === "turn" && partsText(line.commands ?? [])).toBe("2 commands · 1 failed");
});

it("draws a job the host lists that no call drew in the turn it started, beside a running call", () => {
  const timed = (time: number, body: ThreadWireEvent) => ({ ...body, at: time }) as ThreadWireEvent;
  const on = (turnId: string, body: Record<string, unknown>) => event(turnId, body);
  const job = (jobId: string, startedAt: number): JobSummary => ({
    threadId,
    jobId,
    argv: ["reconcile"],
    startedAt,
    elapsedMs: 1,
    state: "running",
  });
  const journal = (third: boolean) => [
    created,
    timed(100, sent("m1", { prompt: "Reconcile" })),
    timed(100, { ...turn("u1"), type: "turn.started", messageId: "m1" } as ThreadWireEvent),
    on("u1", {
      type: "tool.started",
      callId: "s1",
      name: "spi",
      kind: "tool",
      arguments: { argv: ["reconcile"] },
    }),
    on("u1", { type: "tool.cancelled", callId: "s1", reason: "operator", durationMs: 1 }),
    on("u1", { type: "turn.finished", outcome: "completed", reason: "operator" }),
    timed(300, sent("m2", { prompt: "Status" })),
    timed(300, { ...turn("u2"), type: "turn.started", messageId: "m2" } as ThreadWireEvent),
    on("u2", {
      type: "tool.started",
      callId: "s2",
      name: "spi",
      kind: "tool",
      arguments: { argv: ["status"] },
    }),
    on("u2", {
      type: "tool.finished",
      callId: "s2",
      outcome: "completed",
      result: JSON.stringify({ jobId: "j2", state: "running" }),
      resultBytes: 1,
      durationMs: 1,
    }),
    on("u2", { type: "turn.finished", outcome: "completed" }),
    timed(500, sent("m3", { prompt: "Again" })),
    timed(500, { ...turn("u3"), type: "turn.started", messageId: "m3" } as ThreadWireEvent),
    ...(third
      ? [
          on("u3", {
            type: "tool.started",
            callId: "s3",
            name: "spi",
            kind: "tool",
            arguments: { argv: ["reconcile"] },
          }),
        ]
      : []),
  ];
  const listed = [job("j1", 150), job("j2", 310), job("j3", 510)];
  const order = (third: boolean) =>
    ledgerJobs(threadEntries(journal(third), models).entries, threadId, listed).flatMap((entry) =>
      entry.kind === "turn" || entry.kind === "job"
        ? [`${entry.kind}:${entry.turnId}:${"jobId" in entry ? entry.jobId : ""}`]
        : [],
    );
  for (const third of [true, false])
    expect(order(third)).toEqual([
      "turn:u1:",
      "job:u1:j1",
      "turn:u2:",
      "job:u2:j2",
      "turn:u3:",
      "job:u3:j3",
    ]);
  const shown = ledgerJobs(threadEntries(journal(true), models).entries, threadId, listed);
  expect(
    timelineRows(shown, new Set(), { jobs: listed }).find((row) => row.id === "cmd:j1"),
  ).toMatchObject({
    kind: "command",
    place: "line",
    entry: { kind: "job", threadId, jobId: "j1", argv: ["reconcile"] },
  });
});

it("places a job by when its turn started, and draws one a running spi call may have started", () => {
  const timed = (time: number, body: ThreadWireEvent) => ({ ...body, at: time }) as ThreadWireEvent;
  const job = (jobId: string, startedAt: number): JobSummary => ({
    threadId,
    jobId,
    argv: ["reconcile"],
    startedAt,
    elapsedMs: 1,
    state: "running",
  });
  const { entries } = threadEntries(
    [
      created,
      timed(100, sent("m1", { prompt: "Reconcile" })),
      timed(100, { ...turn("u1"), type: "turn.started", messageId: "m1" } as ThreadWireEvent),
      timed(120, sent("m2", { prompt: "Then status" })),
      timed(200, event("u1", { type: "turn.finished", outcome: "completed" })),
      timed(200, { ...turn("u2"), type: "turn.started", messageId: "m2" } as ThreadWireEvent),
      timed(
        210,
        event("u2", {
          type: "tool.started",
          callId: "s9",
          name: "spi",
          kind: "tool",
          arguments: { argv: ["status"] },
        }),
      ),
    ],
    models,
  );
  const order = (listed: JobSummary[]) =>
    ledgerJobs(entries, threadId, listed).flatMap((entry) =>
      entry.kind === "turn" || entry.kind === "job"
        ? [`${entry.kind}:${entry.turnId}:${"jobId" in entry ? entry.jobId : ""}`]
        : [],
    );
  expect(order([job("j1", 150)])).toEqual(["turn:u1:", "job:u1:j1", "turn:u2:"]);
  expect(order([job("j1", 150), job("j2", 220)])).toEqual([
    "turn:u1:",
    "job:u1:j1",
    "turn:u2:",
    "job:u2:j2",
  ]);
  expect(order([{ ...job("j2", 220), queuedAt: 150 }, job("j1", 160)])).toEqual([
    "turn:u1:",
    "job:u1:j2",
    "job:u1:j1",
    "turn:u2:",
  ]);
  expect(
    ledgerJobs(entries, threadId, [job("j2", 220)]).filter(({ kind }) => kind === "call"),
  ).toEqual([expect.objectContaining({ id: "s9", name: "spi", status: "running" })]);
});

it("hands a listed job's row to its step once the step's result carries the job's id", () => {
  const listed: JobSummary[] = [
    { threadId, jobId: "j1", argv: ["status"], startedAt: 2, elapsedMs: 1, state: "running" },
  ];
  const started = event("u1", {
    type: "tool.started",
    callId: "s1",
    name: "spi",
    kind: "tool",
    arguments: { argv: ["status"] },
  });
  const finished = event("u1", {
    type: "tool.finished",
    callId: "s1",
    outcome: "completed",
    result: JSON.stringify({ jobId: "j1", state: "running" }),
    resultBytes: 1,
    durationMs: 1,
  });
  const rows = (journal: ThreadWireEvent[]) =>
    timelineRows(ledgerJobs(threadEntries(journal, models).entries, threadId, listed), new Set())
      .filter((row) => row.kind === "command" || row.id === "s1")
      .map(({ kind, id }) => `${kind}:${id}`);
  const opening = [
    created,
    sent("m1", { prompt: "Status" }),
    event("u1", { type: "turn.started", messageId: "m1" }),
    started,
  ];
  expect(rows(opening)).toEqual(["call:s1", "command:cmd:j1"]);
  expect(rows([...opening, finished])).toEqual(["command:cmd:j1"]);
});

it("keys each job's row by its job, when two turns reuse a call id", () => {
  const started = (turnId: string) =>
    event(turnId, {
      type: "tool.started",
      callId: "s1",
      name: "spi",
      kind: "tool",
      arguments: { argv: ["reconcile"] },
    });
  const finished = (turnId: string, jobId: string) =>
    event(turnId, {
      type: "tool.finished",
      callId: "s1",
      outcome: "completed",
      result: JSON.stringify({ jobId, state: "running" }),
      resultBytes: 1,
      durationMs: 1,
    });
  const { entries } = threadEntries(
    [
      created,
      sent("m1", { prompt: "Reconcile" }),
      { ...turn("u1"), type: "turn.started", messageId: "m1" },
      started("u1"),
      finished("u1", "j1"),
      event("u1", { type: "turn.finished", outcome: "completed" }),
      sent("m2", { prompt: "Again" }),
      { ...turn("u2"), type: "turn.started", messageId: "m2" },
      started("u2"),
      finished("u2", "j2"),
      event("u2", { type: "turn.finished", outcome: "completed" }),
    ],
    models,
  );
  const running = (jobId: string): JobSummary => ({
    threadId,
    jobId,
    argv: ["reconcile"],
    startedAt: 1,
    elapsedMs: 1,
    state: "running",
  });
  const rows = timelineRows(entries, new Set(), { jobs: [running("j1"), running("j2")] });
  expect(rows.filter(({ kind }) => kind === "command").map(({ id }) => id)).toEqual([
    "cmd:j1",
    "cmd:j2",
  ]);
});

it("draws the line of a command that outlasts its turn after the answer, above its footer", () => {
  const { entries } = threadEntries(
    [
      created,
      sent("m1", { prompt: "Reconcile" }),
      event("u1", { type: "turn.started", messageId: "m1" }),
      event("u1", {
        type: "tool.started",
        callId: "s1",
        name: "spi",
        kind: "tool",
        arguments: { argv: ["reconcile"] },
      }),
      event("u1", {
        type: "tool.finished",
        callId: "s1",
        outcome: "completed",
        result: JSON.stringify({ jobId: "j1", state: "running" }),
        resultBytes: 1,
        durationMs: 1,
      }),
      event("u1", { type: "assistant.delta", text: "I'll report here." }),
      event("u1", { type: "turn.finished", outcome: "completed" }),
      sent("m2", { prompt: "Thanks" }),
    ],
    models,
  );
  const listed: JobSummary[] = [
    { threadId, jobId: "j1", argv: ["reconcile"], startedAt: 1, elapsedMs: 1, state: "running" },
  ];
  const rows = timelineRows(entries, new Set(), { jobs: listed });
  expect(rows.map(({ kind }) => kind)).toEqual(["user", "turn", "answer", "user", "turn"]);
  const answer = rows.find((row) => row.kind === "answer");
  expect(answer?.kind === "answer" && answer.after?.map(({ id }) => id)).toEqual(["cmd:j1"]);
});

const landed = (branch: string, target: string) =>
  ({
    threadId,
    sequence: ++sequence,
    at,
    type: "thread.landed",
    landsIn: {
      target,
      branch,
      baseRef: "refs/remotes/origin/main",
      worktree: `/w/${branch}`,
      head: "a".repeat(40),
    },
  }) as ThreadWireEvent;

it("keeps the branch Copilot started in sight after its turn folds, in place of the call", () => {
  const running = [
    ...work(),
    done("c1"),
    tool("c2", "start_branch", "tool", { base: "main", name: "Retry the port" }),
    landed("spi/retry-the-port", "fork-main"),
  ];
  expect(rowsOf(running)).toEqual(["user", "turn", "note:Reading.", "call", "receipt"]);
  const ended = [
    ...running,
    done("c2"),
    event("u1", { type: "assistant.delta", text: "The port retries." }),
    finish(),
  ];
  expect(rowsOf(ended)).toEqual(["user", "turn", "receipt", "answer:The port retries."]);
  expect(threadEntries(ended, models).entries.find(({ kind }) => kind === "receipt")).toMatchObject(
    {
      turnId: "u1",
      text: "Copilot started",
      branch: {
        name: "spi/retry-the-port",
        rest: "from the fork's main, for a pull request into it",
      },
    },
  );
});

it("says where a restart left the branch before it, and forgets one that was discarded", () => {
  const rests = (events: ThreadWireEvent[]) =>
    threadEntries(events, models).entries.flatMap((entry) =>
      entry.kind === "receipt" && entry.branch ? [entry.branch.rest] : [],
    );
  const first = [...work(), landed("spi/one", "fork-main")];
  expect(rests([...first, landed("spi/two", "upstream")])).toEqual([
    "from the fork's main, for a pull request into it",
    "from upstream's default branch, for a merge request there. spi/one was left in /w/spi/one",
  ]);
  const discarded = event("u1", { type: "thread.discarded", branch: "spi/one" });
  expect(rests([...first, discarded, landed("spi/two", "fork-integration")])).toEqual([
    "from the fork's main, for a pull request into it",
    "from fork_integration, for a pull request into it",
  ]);
});

it("names a Template or Stack branch's start as main, with no fork", () => {
  const template = { ...created, thread: { scope: "template" } } as ThreadWireEvent;
  expect(threadEntries([template, landed("spi/one", "fork-main")], models).entries).toMatchObject([
    { text: "You started", branch: { rest: "from main, for a pull request into it" } },
  ]);
});
