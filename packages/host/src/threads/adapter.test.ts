// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { MessageChannel } from "node:worker_threads";
import { CopilotClient, type SessionEvent } from "@microsoft/copilot-sdk";
import {
  type FusionTiers,
  type JobStatus,
  type Message,
  PROTOCOL_VERSION,
  type ThreadWireEvent,
  todayMembers,
} from "@spi-code/contracts";
import { type ExecOptions, emptyCache, RecordingExec } from "@spi-code/core";
import { type AccessMode, journalOutputRedactor, ThreadEngine } from "@spi-code/threads";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installedSdkVersion, readTrace } from "../../test/traces/trace.js";
import { appStyle, mixedFixtureInput } from "../../test/watch/snapshot-fixture.js";
import { CopilotRuntime, type ThreadCopilotSession } from "../copilot/runtime.js";
import { sandboxToolList } from "../copilot/sandbox.js";
import { remember } from "../exec/live-redactor.js";
import { NOT_KEPT } from "../jobs/job-output.js";
import { JobLedger } from "../jobs/ledger.js";
import { SpiJobs } from "../jobs/spi-jobs.js";
import * as spiProcess from "../jobs/spi-process.js";
import { attachHostPort } from "../process/port.js";
import { WatchRoutes, watchFleet } from "../process/routes.js";
import { PrivilegedGit } from "../scopes/git.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { ScopeWorkspaces } from "../scopes/workspace.js";
import { createLeaseStore } from "../store/leases.js";
import { openStore } from "../store/open.js";
import { createSnapshotStore } from "../store/snapshots.js";
import { spiReadTools } from "../tools/spi-reads.js";
import { projectWatch } from "../watch/project.js";
import { CopilotThreadAdapter, DRIVE_VISIBLE } from "./adapter.js";
import { SPI_GUIDE } from "./context/knowledge.js";
import type { LatestSweep } from "./context/sweep.js";
import { trackTurn } from "./events.js";
import { askingPermission } from "./permissions.js";
import { ThreadRoutes } from "./routes.js";
import { openThreadHost } from "./wiring.js";

const OFFERED_INSTRUCTION_BYTES = 12_000;
const spiReads = new Set([
  SPI_GUIDE,
  ...spiReadTools(() => undefined, journalOutputRedactor).map(({ name }) => name),
]);
const isSpiReadTool = (name: string) => spiReads.has(name);

const sandbox = { kind: "confined", backend: "seatbelt" } as const;
const WAIT_TIMEOUT_MS = 10_000;
const synthetic =
  "Tool execution was interrupted before a result was recorded. Its effects may be absent, partial, or already complete.";

class RecordedSession {
  connected = true;
  sandboxState: ThreadCopilotSession["sandbox"] = sandbox;
  sandboxRecovery: ThreadCopilotSession["sandboxRecovery"];
  sandboxFailure: ThreadCopilotSession["sandboxFailure"];
  history: SessionEvent[] = [];
  private listener?: (event: SessionEvent) => void;
  private readonly sendWaiters: Array<() => void> = [];
  private readonly releaseWaiters: Array<() => void> = [];

  constructor(
    readonly id: string,
    readonly order: string[],
  ) {}

  readonly send = vi.fn<ThreadCopilotSession["send"]>(async () => ({
    messageId: this.messageId,
    sandbox,
  }));
  readonly steer = vi.fn(async (_prompt: string) => {});
  readonly tokenReplaced = vi.fn(async () => false);
  readonly abort = vi.fn(async () => {});
  readonly release = vi.fn(async () => {
    await Promise.resolve();
    this.connected = false;
    this.order.push(`released ${this.id}`);
  });
  readonly setModel = vi.fn<ThreadCopilotSession["setModel"]>(async () => "confirmed");

  get session(): ThreadCopilotSession {
    const recording = this;
    return {
      sessionId: this.id,
      get sandbox() {
        return recording.sandboxState;
      },
      sandboxRecovery: this.sandboxRecovery,
      get sandboxFailure() {
        return recording.sandboxFailure;
      },
      get connected() {
        return recording.connected;
      },
      getEvents: async () => [...this.history],
      on: ((listener: (event: SessionEvent) => void) => {
        this.listener = listener;
        return () => {
          delete this.listener;
        };
      }) as ThreadCopilotSession["on"],
      steer: this.steer,
      tokenReplaced: this.tokenReplaced,
      send: (input) => {
        const pending = this.send(input);
        for (const wake of this.sendWaiters.splice(0)) wake();
        return pending;
      },
      abort: this.abort,
      release: () => {
        const pending = this.release();
        for (const wake of this.releaseWaiters.splice(0)) wake();
        return pending;
      },
      setModel: this.setModel,
    };
  }

  async waitForSend(count = 1, signal?: AbortSignal) {
    while (this.send.mock.calls.length < count) {
      if (signal?.aborted) return;
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          const index = this.sendWaiters.indexOf(wake);
          if (index !== -1) this.sendWaiters.splice(index, 1);
          resolve();
        };
        this.sendWaiters.push(wake);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  async waitForRelease(count = 1, timeoutMs = WAIT_TIMEOUT_MS) {
    while (this.release.mock.calls.length < count) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = globalThis.setTimeout(() => {
          const index = this.releaseWaiters.indexOf(wake);
          if (index !== -1) this.releaseWaiters.splice(index, 1);
          resolve();
        }, timeoutMs);
        this.releaseWaiters.push(wake);
      });
      if (this.release.mock.calls.length < count)
        throw new Error(`Timed out after ${timeoutMs}ms waiting for session ${this.id}.release`);
    }
  }

  get messageId(): string {
    return `${this.id}-${this.send.mock.calls.length}`;
  }

  event<T extends SessionEvent["type"]>(
    type: T,
    data: Partial<Extract<SessionEvent, { type: T }>["data"]>,
  ) {
    const event = {
      type,
      data,
      id: String(this.history.length),
      parentId: null,
      timestamp: new Date().toISOString(),
    } as SessionEvent;
    this.emit(event);
  }

  emit(event: SessionEvent) {
    this.history.push(event);
    this.listener?.(event);
  }

  begin(turnId: string) {
    this.event("user.message", { messageId: this.messageId, turnId, content: "Question" });
    this.event("assistant.turn_start", { turnId });
  }

  finish(turnId: string) {
    this.event("assistant.turn_end", { turnId });
    this.event("session.idle", {});
  }
}

function fusionRecording(name: string) {
  const [id, ...events] = readFileSync(
    new URL(`../../test/traces/fusion/${name}.jsonl`, import.meta.url),
    "utf8",
  )
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line)) as [string, ...SessionEvent[]];
  return { id, events };
}

it.each(["approved", "rejected"])(
  "shows the Fusion %s draft's committed text and actual tool calls",
  async (name) => {
    const { id, events } = fusionRecording(name);
    const {
      runtime,
      sessions: [session],
    } = recordedRuntime(name);
    if (!session) throw new Error("Missing session");
    session.send.mockResolvedValue({ messageId: id, sandbox });
    const port = await connect(runtime);
    const send = port.send({ prompt: "Replay Fusion" });
    await port.waitForSend(session, send);
    const commit = events.findIndex(
      (event) => event.type === "assistant.message" && event.data.fusion?.commitId,
    );
    expect(commit).toBeGreaterThan(0);
    const phase = name === "approved" ? "reviewing" : "revising";
    for (const event of events.slice(0, commit)) session.emit(event);
    await port.waitForEvent(
      (event) => event.type === "assistant.thinking" && "phase" in event && event.phase === phase,
      phase,
    );
    const expectedCalls = events
      .slice(0, commit)
      .flatMap((event) => (event.type === "tool.execution_start" ? [event.data.toolCallId] : []));
    const calls = () =>
      port.events().flatMap((event) => (event.type === "tool.started" ? [event.callId] : []));
    expect(calls()).toEqual(expectedCalls);
    expect(port.events().some(({ type }) => type === "assistant.delta")).toBe(false);
    expect(
      port
        .events()
        .flatMap((event) =>
          event.type === "assistant.thinking" && "phase" in event ? [event.phase] : [],
        ),
    ).toEqual(
      name === "approved" ? ["drafting", "reviewing"] : ["drafting", "reviewing", "revising"],
    );
    for (const event of events.slice(commit)) session.emit(event);
    await expect(port.response(send)).resolves.toMatchObject({ payload: { outcome: "completed" } });
    expect(calls()).toEqual(expectedCalls);
    expect(port.events().filter(({ type }) => type === "tool.finished")).toHaveLength(
      expectedCalls.length,
    );
    const text = port
      .events()
      .flatMap((event) => (event.type === "assistant.delta" ? [event.text] : []))
      .join("");
    const committed = events
      .slice(commit)
      .flatMap((event) =>
        event.type === "assistant.message" && event.data.content ? [event.data] : [],
      );
    expect(text).toBe(committed.map(({ content }) => content).join("\n\n"));
    expect(
      port.events().flatMap((event) => (event.type === "turn.model" ? [event.model] : [])),
    ).toEqual([...new Set(committed.map(({ model }) => model))]);
  },
);

type EventOf<Type extends SessionEvent["type"]> = Extract<SessionEvent, { type: Type }>;

function fusionEvent<Type extends SessionEvent["type"]>(
  events: readonly SessionEvent[],
  type: Type,
  match: (event: EventOf<Type>) => boolean = () => true,
) {
  const event = events.find(
    (event): event is EventOf<Type> => event.type === type && match(event as EventOf<Type>),
  );
  if (!event) throw new Error(`Missing recorded ${type}`);
  return event;
}

function refused(event: EventOf<"tool.execution_complete">) {
  const { result: _, ...data } = event.data;
  return {
    ...event,
    data: {
      ...data,
      success: false,
      error: { code: "rejected", message: "The user rejected this tool call." },
    },
  } satisfies SessionEvent;
}

function fusionProbeRows() {
  const approved = fusionRecording("approved");
  const rejected = fusionRecording("rejected");
  const cascade = fusionRecording("cascade-prefix");
  const stopped = fusionRecording("stopped");
  const abort = fusionEvent(stopped.events, "abort");
  const idle = fusionEvent(approved.events, "session.idle");
  const abortedIdle = { ...idle, data: { ...idle.data, aborted: true } };
  const stoppedFailure = fusionEvent(stopped.events, "assistant.fusion_phase_failed");
  function failedPhase(
    event: EventOf<"assistant.fusion_phase_started">,
    errorMessage?: string,
    status: "failed" | "cancelled" = "failed",
  ) {
    const { fusionId, phaseId, phaseKind, conversationScope, model, role } = event.data;
    return {
      ...event,
      id: `failed-${event.id}`,
      type: "assistant.fusion_phase_failed",
      data: {
        fusionId,
        phaseId,
        phaseKind,
        conversationScope,
        model,
        role,
        durationMs: 1,
        usage: stoppedFailure.data.usage,
        reason: status === "failed" ? "provider_error" : "cancelled",
        status,
        ...(errorMessage ? { errorMessage } : {}),
      },
    } satisfies SessionEvent;
  }
  const stoppedIdle = fusionEvent(stopped.events, "session.idle");
  const stoppedAt = stopped.events.indexOf(abort);
  const draft = stopped.events.slice(0, stoppedAt);
  const stoppedTail = stopped.events.slice(stoppedAt + 1, -1);
  const draftStart = fusionEvent(draft, "assistant.fusion_phase_started");
  const startPhase = (events: SessionEvent[], kind: string) =>
    fusionEvent(events, "assistant.fusion_phase_started", (e) => e.data.phaseKind === kind);
  const turnStart = (events: SessionEvent[]) =>
    events.indexOf(fusionEvent(events, "assistant.turn_start"));
  const approvedCommit = approved.events.slice(turnStart(approved.events), -1);
  const critic = startPhase(approved.events, "critic");
  const beforeCommit = approved.events.slice(0, turnStart(approved.events));
  const revision = startPhase(rejected.events, "revision");
  const revisionTool = fusionEvent(
    rejected.events,
    "tool.execution_complete",
    (e) => e.data.fusion?.phaseKind === "revision",
  );
  const firstDraftTool = fusionEvent(rejected.events, "tool.execution_complete");
  const rejectedCommit = rejected.events.slice(turnStart(rejected.events), -1);
  const withRefusal = (events: SessionEvent[], tool: SessionEvent) =>
    events.map((event) =>
      event === tool && event.type === "tool.execution_complete" ? refused(event) : event,
    );
  const textOf = (events: SessionEvent[]) =>
    events
      .flatMap((event) =>
        event.type === "assistant.message" && event.data.content ? [event.data.content] : [],
      )
      .join("\n\n");
  const completed = ["completed"];
  const interrupted = ["error:Copilot interrupted the turn."];
  const denied = ["stopped:refused-tool"];
  const approvedText = textOf(approvedCommit);
  const rejectedText = textOf(rejectedCommit);
  const criticFailure = failedPhase(critic, "Critic failed.");
  const failure = failedPhase(draftStart, "The phase model failed.");
  const message = fusionEvent(
    approvedCommit,
    "assistant.message",
    (e) => !e.data.toolRequests?.length,
  );
  const draftMessage = fusionEvent(
    beforeCommit,
    "assistant.message",
    (e) => !e.data.toolRequests?.length,
  );
  const stream = (event: EventOf<"assistant.message">, content: string, attributed = true) => {
    const { id, parentId, timestamp } = event;
    const fusion = attributed && event.data.fusion ? { fusion: event.data.fusion } : {};
    const data = { messageId: event.data.messageId, ...fusion };
    return [
      {
        id: `start-${id}`,
        parentId,
        timestamp,
        ephemeral: true,
        type: "assistant.message_start",
        data,
      },
      {
        id: `delta-${id}`,
        parentId,
        timestamp,
        type: "assistant.message_delta",
        ephemeral: true,
        data: { ...data, deltaContent: content },
      },
    ] satisfies SessionEvent[];
  };
  const insert = (events: SessionEvent[], before: SessionEvent, extra: SessionEvent[]) => {
    const index = events.indexOf(before);
    return [...events.slice(0, index), ...extra, ...events.slice(index)];
  };
  type Probe = {
    name: string;
    id: string;
    events: SessionEvent[];
    finish: string[];
    text?: string;
    tools?: number;
    progress?: string[];
    steering?: boolean[];
    history?: SessionEvent[];
    interrupt?: "stop" | "shutdown";
    tail?: SessionEvent[];
  };

  // Replay the original draft under a commit id, as in the critic-approved recording.
  const commitDraft = (events: SessionEvent[], phase: "draft" | "primary") => {
    const template = fusionEvent(approvedCommit, "assistant.turn_start");
    const end = fusionEvent(approvedCommit, "assistant.turn_end");
    return events.flatMap((event): SessionEvent[] => {
      if (event.type !== "assistant.message" || event.data.fusion?.phaseKind !== phase) return [];
      const turnId = event.data.turnId ?? "0";
      return [
        { ...template, id: `start-${event.id}`, data: { turnId } },
        {
          ...event,
          id: `commit-${event.id}`,
          data: { ...event.data, fusion: { ...event.data.fusion, commitId: "altered" } },
        },
        { ...end, id: `end-${event.id}`, data: { turnId } },
      ];
    });
  };
  const draftCommit = commitDraft(
    rejected.events.filter((event) => !("fusion" in event.data && event.data.fusion?.commitId)),
    "draft",
  );
  const primaryCommit = commitDraft(cascade.events, "primary");
  const phaseCases = [
    {
      name: "draft",
      id: stopped.id,
      prefix: draft,
      tool: fusionEvent(draft, "tool.execution_complete"),
      replay: stoppedTail,
      phase: draftStart,
    },
    {
      name: "critic-approved draft",
      id: approved.id,
      prefix: beforeCommit,
      tool: fusionEvent(beforeCommit, "tool.execution_complete"),
      replay: approvedCommit,
      phase: critic,
    },
    {
      name: "revision",
      id: rejected.id,
      prefix: rejected.events.slice(0, rejected.events.indexOf(revisionTool) + 1),
      tool: revisionTool,
      replay: draftCommit,
      phase: revision,
    },
    {
      name: "repair",
      id: cascade.id,
      prefix: cascade.events,
      tool: fusionEvent(
        cascade.events,
        "tool.execution_complete",
        (e) => e.data.fusion?.phaseKind === "repair",
      ),
      replay: primaryCommit,
      phase: startPhase(cascade.events, "repair"),
    },
  ];
  const routeFailure = {
    id: "route-failed",
    parentId: null,
    timestamp: idle.timestamp,
    type: "session.fusion_route_failed",
    data: {
      attemptId: "altered-attempt",
      reason: "provider_error",
      policy: "standard",
      fallbackModel: "fixture",
      syntheticModel: "hydrafusion",
    },
  } satisfies SessionEvent;
  const sdk = installedSdkVersion();
  const shutdown = fusionEvent(
    readTrace(sdk, "stop-mid-stream").flatMap((step) => (step.op === "event" ? [step.event] : [])),
    "session.shutdown",
  );
  const single = readTrace(sdk, "denied-read");
  const singleSent = single.find((step) => step.op === "sent");
  if (!singleSent) throw new Error("Missing single-route send");
  const singleEvents = single.flatMap((step) =>
    step.op === "event" && step.sessionId === singleSent.sessionId ? [step.event] : [],
  );
  const singleTurn = singleEvents.slice(
    singleEvents.indexOf(
      fusionEvent(singleEvents, "user.message", (e) => e.data.messageId === singleSent.messageId),
    ),
  );
  const singleTool = fusionEvent(
    singleTurn,
    "tool.execution_complete",
    (e) => e.data.error?.code === "rejected",
  );
  const { fusion: _fusion, ...answerData } = message.data;
  const { error: _error, ...toolData } = singleTool.data;
  const fallbackAnswer = {
    ...message,
    data: { ...answerData, originatingMessageId: singleSent.messageId },
  };
  const singleStart = fusionEvent(singleTurn, "assistant.turn_start");
  const singleEnd = {
    ...fusionEvent(approvedCommit, "assistant.turn_end"),
    data: { turnId: singleStart.data.turnId },
  };
  const singleSuccess = [
    routeFailure,
    ...singleTurn.slice(0, singleTurn.indexOf(singleTool)),
    { ...singleTool, data: { ...toolData, success: true } },
    fallbackAnswer,
    singleEnd,
    idle,
  ] satisfies SessionEvent[];

  const rows: Probe[] = [
    ...phaseCases.flatMap(({ name, id, prefix, tool, replay, phase }): Probe[] => [
      ...[false, true].map(
        (idleFirst): Probe => ({
          name: `operator stop in ${name}, ${idleFirst ? "idle first" : "abort first"}`,
          id,
          events: prefix,
          interrupt: "stop",
          tail: idleFirst
            ? [stoppedIdle, abort, ...replay]
            : [
                abort,
                ...(name === "draft"
                  ? replay
                  : [failedPhase(phase, undefined, "cancelled"), ...replay]),
                stoppedIdle,
              ],
          finish: ["stopped:operator"],
        }),
      ),
      ...[false, true].map(
        (commit): Probe => ({
          name: `refusal in ${name}${commit ? " with committed replay after the abort" : ""}`,
          id,
          events: [...withRefusal(prefix, tool), abort, ...(commit ? replay : []), abortedIdle],
          finish: denied,
        }),
      ),
    ]),
    {
      name: "operator stop before the user message",
      ...stopped,
      events: draft.slice(0, 1),
      interrupt: "stop",
      tail: [abort, abortedIdle, ...draft.slice(1)],
      finish: ["stopped:operator"],
    },
    {
      name: "abort and idle before the user message",
      ...stopped,
      events: [draftStart, abort, abortedIdle, ...draft.slice(1)],
      finish: [],
      tools: 1,
    },
    {
      name: "host shutdown during draft",
      ...stopped,
      events: draft,
      interrupt: "shutdown",
      tail: [abort, ...stoppedTail, abortedIdle],
      finish: ["cancelled:shutdown"],
    },
    ...(["user_initiated", "remote_command", "user_abort", "autopilot_credit_limit"] as const).map(
      (reason): Probe => ({
        name: `unrequested draft abort with reason ${reason}`,
        id: stopped.id,
        events: [...draft, { ...abort, data: { reason } }, abortedIdle],
        finish: interrupted,
      }),
    ),
    {
      name: "aborted idle without an abort event",
      ...stopped,
      events: [...draft, abortedIdle],
      finish: interrupted,
    },
    {
      name: "draft refusal with an answering revision",
      ...rejected,
      events: withRefusal(rejected.events, firstDraftTool),
      finish: completed,
      text: rejectedText,
      tools: 6,
    },
    {
      name: "phase failed without an answer",
      ...stopped,
      events: [...draft, failure, idle],
      finish: ["error:The phase model failed."],
    },
    {
      name: "phase failure without a message",
      ...stopped,
      events: [...draft, failedPhase(draftStart), idle],
      finish: ["error:A Copilot Fusion phase failed."],
    },
    {
      name: "phase failure without a terminal event",
      ...stopped,
      events: [...draft, failure],
      finish: [],
    },
    {
      name: "cancelled phase and an idle without a turn end",
      ...stopped,
      events: [...draft, failedPhase(draftStart, undefined, "cancelled"), idle],
      finish: [],
    },
    ...[undefined, stopped.id].map((originatingMessageId): Probe => {
      const error: SessionEvent = {
        id: "provider-error",
        parentId: null,
        timestamp: idle.timestamp,
        type: "session.error",
        data: {
          errorType: "model_call",
          message: "Synthetic provider failure.",
          ...(originatingMessageId ? { originatingMessageId } : {}),
        },
      };
      return {
        name: originatingMessageId
          ? "phase failure followed by a matching session error and idle"
          : "session error without an originating message",
        id: stopped.id,
        events: originatingMessageId ? [...draft, failure, error, idle] : [...draft, error],
        finish: originatingMessageId
          ? ["error:Synthetic provider failure.", "error:The phase model failed."]
          : ["error:Synthetic provider failure."],
      };
    }),
    {
      name: "matching session error during a draft",
      ...stopped,
      events: [
        ...draft,
        {
          id: "provider-error",
          parentId: null,
          timestamp: idle.timestamp,
          type: "session.error",
          data: {
            errorType: "model_call",
            message: "Synthetic provider failure.",
            originatingMessageId: stopped.id,
          },
        },
      ],
      finish: ["error:Synthetic provider failure."],
    },
    {
      name: "Copilot session shutdown during draft",
      ...stopped,
      events: [...draft, shutdown],
      finish: ["error:Copilot disconnected during the turn."],
    },
    {
      name: "failed critic recovers with the recorded commit",
      ...approved,
      events: [...beforeCommit, criticFailure, ...approvedCommit, idle],
      finish: completed,
      text: approvedText,
      tools: 1,
    },
    {
      name: "failed revision recovers by committing the draft",
      ...rejected,
      events: [
        ...rejected.events.slice(0, rejected.events.indexOf(revisionTool) + 1),
        failedPhase(revision, "Revision failed."),
        ...draftCommit,
        idle,
      ],
      finish: completed,
      text: textOf(draftCommit),
      tools: 4,
    },
    {
      name: "failed critic replays only a tool request",
      ...approved,
      events: [
        ...beforeCommit,
        criticFailure,
        ...approvedCommit.filter((e) => e !== message),
        idle,
      ],
      finish: ["error:Critic failed."],
      text: textOf(approvedCommit.filter((e) => e !== message)),
      tools: 1,
    },
    {
      name: "phase-free route fallback",
      id: singleSent.messageId,
      events: singleSuccess,
      finish: completed,
      text: message.data.content,
      tools: 1,
      steering: [true],
    },
    {
      name: "second staged turn with different recorded tool ids",
      ...rejected,
      history: approved.events.filter((e) => !e.ephemeral),
      finish: completed,
      text: rejectedText,
      tools: 6,
    },
    {
      name: "second staged turn with tool ids already in history",
      ...rejected,
      history: rejectedCommit,
      finish: completed,
      text: rejectedText,
      tools: 3,
    },
    {
      name: "stale idle before the user message",
      ...approved,
      events: [idle, ...approved.events],
      finish: completed,
      text: approvedText,
    },
    {
      name: "stale abort and idle after the user message",
      ...approved,
      events: [...approved.events.slice(0, 2), abort, abortedIdle, ...approved.events.slice(2)],
      finish: [...interrupted, ...interrupted],
      text: approvedText,
    },
    {
      name: "commit replay delivered twice",
      ...approved,
      events: [...beforeCommit, ...approvedCommit, ...approvedCommit, idle],
      finish: completed,
      text: approvedText,
      tools: 1,
    },
    {
      name: "attributed provisional deltas",
      ...approved,
      events: insert(approved.events, draftMessage, [
        ...stream(draftMessage, "PROVISIONAL-DELTA"),
        {
          id: "draft-reasoning",
          parentId: null,
          timestamp: idle.timestamp,
          type: "assistant.reasoning_delta",
          ephemeral: true,
          data: {
            reasoningId: "draft",
            deltaContent: "draft reasoning",
            ...("fusion" in draftMessage.data && draftMessage.data.fusion
              ? { fusion: draftMessage.data.fusion }
              : {}),
          },
        },
      ]),
      finish: completed,
      text: approvedText,
      progress: ["drafting", "reviewing"],
    },
    {
      name: "unattributed deltas",
      ...approved,
      events: insert(
        approved.events,
        draftMessage,
        stream(draftMessage, "UNATTRIBUTED-DELTA", false),
      ),
      finish: completed,
      text: `UNATTRIBUTED-DELTA\n\n${textOf(approvedCommit.filter((e) => e !== message))}`,
    },
    {
      name: "committed deltas followed by the same whole message",
      ...approved,
      events: insert(approved.events, message, stream(message, message.data.content)),
      finish: completed,
      text: approvedText,
    },
    {
      name: "cascade cut off mid-repair",
      ...cascade,
      finish: [],
      tools: 4,
      progress: ["drafting", "reviewing", "revising"],
    },
    {
      name: "cascade judge accepts the primary",
      ...cascade,
      events: [
        ...cascade.events.slice(0, cascade.events.indexOf(startPhase(cascade.events, "repair"))),
        ...primaryCommit,
        idle,
      ],
      finish: completed,
      text: textOf(primaryCommit),
      tools: 3,
    },
  ];
  return rows;
}

it.each(fusionProbeRows())("replays Fusion probe $name", async (row) => {
  if (row.interrupt || row.finish[0] === "stopped:refused-tool") {
    const {
      runtime,
      sessions: [session],
    } = recordedRuntime(row.name);
    if (!session) throw new Error("Missing session");
    session.send.mockResolvedValue({ messageId: row.id, sandbox });
    let port = await connect(runtime);
    const send = port.send({ prompt: "Replay Fusion" });
    await port.waitForSend(session, send);
    for (const event of row.events) session.emit(event);
    if (row.interrupt) {
      session.abort.mockImplementationOnce(async () => {
        for (const event of row.tail ?? []) session.emit(event);
      });
      if (row.interrupt === "stop") {
        await expect(port.response(port.stop())).resolves.toMatchObject({ type: "thread.stopped" });
      } else {
        await port.host.stop();
        port = await connect(runtime, port.threadId);
        await port.waitForEvent((event) => event.type === "turn.finished");
      }
      expect(session.abort).toHaveBeenCalledOnce();
    } else {
      expect(session.abort).not.toHaveBeenCalled();
    }
    if (row.interrupt !== "shutdown")
      await expect(port.response(send)).resolves.toMatchObject({ payload: { outcome: "stopped" } });
    expect(
      port
        .events()
        .flatMap((event) =>
          event.type === "turn.finished"
            ? [`${event.outcome}:${"reason" in event ? event.reason : ""}`]
            : [],
        ),
    ).toEqual(row.finish);
    expect(port.events().some((event) => event.type === "assistant.delta")).toBe(false);
    return;
  }
  const text: string[] = [];
  const finish = vi.fn();
  const started = vi.fn();
  const finished = vi.fn();
  const thinking = vi.fn();
  const step = vi.fn();
  const tracker = trackTurn(
    row.history ?? [],
    {
      delta: (chunk) => text.push(chunk),
      thinking,
      toolStarted: started,
      toolFinished: finished,
      requestApproval: async () => false,
    },
    finish,
    step,
  );
  tracker.sent(row.id);
  for (const event of row.events) tracker.observe(event);
  expect(
    finish.mock.calls.map(([result]) =>
      result instanceof Error ? `error:${result.message}` : "completed",
    ),
  ).toEqual(row.finish);
  expect(text.join("")).toBe(row.text ?? "");
  if (row.tools !== undefined) {
    expect(started).toHaveBeenCalledTimes(row.tools);
    expect(finished).toHaveBeenCalledTimes(row.tools);
  }
  if (row.progress) expect(thinking.mock.calls.map(([phase]) => phase)).toEqual(row.progress);
  if (row.steering) expect(step.mock.calls.map(([canSteer]) => canSteer)).toEqual(row.steering);
});

it("reports each actual Fusion tool step once and leaves steering for the next turn", () => {
  const { id, events } = fusionRecording("rejected");
  const step = vi.fn();
  const finish = vi.fn();
  const tracker = trackTurn(
    [],
    {
      delta() {},
      thinking() {},
      toolStarted() {},
      toolFinished() {},
      requestApproval: async () => false,
    },
    finish,
    step,
  );
  for (const event of events) tracker.observe(event);
  tracker.sent(id);
  const completions = events.filter(
    (event) => event.type === "tool.execution_complete" && !event.data.fusion?.commitId,
  );
  expect(step.mock.calls).toEqual(completions.map(() => [false]));
  expect(finish).toHaveBeenCalledOnce();
});

it.each(["route fallback", "finished cascade"])(
  "plays an altered %s through to its answer",
  async (scenario) => {
    const fallback = scenario === "route fallback";
    const { id, events } = fusionRecording(fallback ? "approved" : "cascade-prefix");
    const {
      runtime,
      sessions: [session],
    } = recordedRuntime(scenario);
    if (!session) throw new Error("Missing session");
    session.send.mockResolvedValue({ messageId: id, sandbox });
    const port = await connect(runtime);
    const send = port.send({ prompt: scenario });
    await port.waitForSend(session, send);
    const first = events.find((e) => e.type === "assistant.fusion_phase_started");
    const repair = events.filter((e) => e.type === "assistant.message").at(-1);
    if (
      first?.type !== "assistant.fusion_phase_started" ||
      repair?.type !== "assistant.message" ||
      !repair.data.fusion
    )
      throw new Error("Missing Fusion replay events");
    let expected: string;
    if (fallback) {
      session.emit({
        id: "route-failure",
        parentId: first.parentId,
        timestamp: first.timestamp,
        type: "session.fusion_route_failed",
        data: {
          attemptId: "altered-attempt",
          fusionId: first.data.fusionId,
          reason: "provider_error",
          policy: "standard",
          fallbackModel: first.data.model,
          syntheticModel: "hydrafusion",
        },
      } satisfies SessionEvent);
      for (const event of events) {
        if (event.type !== "assistant.fusion_phase_started" || event.data.phaseKind !== "critic")
          session.emit(event);
      }
      expected = repair.data.content;
    } else {
      for (const event of events) session.emit(event);
      const meta = { parentId: repair.parentId, timestamp: repair.timestamp };
      const turnId = repair.data.turnId ?? "0";
      expected = "The repair is the committed cascade answer.";
      session.emit({
        ...meta,
        id: "repair-start",
        type: "assistant.turn_start",
        data: { turnId },
      } satisfies SessionEvent);
      session.emit({
        ...repair,
        id: "repair-answer",
        data: {
          ...repair.data,
          messageId: "committed-repair",
          content: expected,
          toolRequests: [],
          fusion: { ...repair.data.fusion, commitId: "repair-commit" },
        },
      } satisfies SessionEvent);
      session.emit({
        ...meta,
        id: "repair-end",
        type: "assistant.turn_end",
        data: { turnId },
      } satisfies SessionEvent);
      session.emit({
        ...meta,
        id: "repair-idle",
        type: "session.idle",
        ephemeral: true,
        data: {},
      } satisfies SessionEvent);
    }
    await expect(port.response(send)).resolves.toMatchObject({ payload: { outcome: "completed" } });
    const text = port
      .events()
      .flatMap((event) => (event.type === "assistant.delta" ? [event.text] : []))
      .join("");
    expect(text.split(expected)).toHaveLength(2);
    if (!fallback) expect(text).toBe(expected);
  },
);

it.each([true, false])(
  "asks once for an altered Fusion draft edit when approved is %s",
  async (approved) => {
    const { id, events } = fusionRecording("approved");
    const {
      runtime,
      sessions: [session],
      open,
    } = recordedRuntime("fusion-edit");
    if (!session) throw new Error("Missing session");
    session.send.mockResolvedValue({ messageId: id, sandbox });
    const port = await connect(runtime, undefined, undefined, undefined, true, true, "supervised");
    const send = port.send({ prompt: "Edit during the draft" });
    await port.waitForSend(session, send);
    const config = open.mock.calls[0]?.[1];
    if (!config) throw new Error("Missing thread config");
    for (const event of events) {
      if (event.type === "tool.execution_start") {
        session.emit({
          ...event,
          data: { ...event.data, toolName: "edit", arguments: { path: "src.ts" } },
        } satisfies SessionEvent);
        if (event.data.fusion?.commitId) continue;
        const permission = config.onPermissionRequest(
          {
            kind: "write",
            toolCallId: event.data.toolCallId,
            canOfferSessionApproval: false,
            fileName: join(root, "worktree", "src.ts"),
            diff: "--- a/src.ts\n+++ b/src.ts\n@@\n-old\n+new",
            intention: "Edit",
          },
          { sessionId: session.id },
        );
        const request = await port.waitForEvent(
          (entry) => entry.type === "approval.requested" && entry.asked === true,
          "draft edit approval",
        );
        if (request.type !== "approval.requested") throw new Error("Missing approval");
        await port.response(
          port.dispatch("thread.approval", {
            threadId: port.threadId,
            turnId: request.turnId,
            approvalId: request.approvalId,
            approved,
          }),
        );
        await expect(permission).resolves.toEqual({ kind: approved ? "approve-once" : "reject" });
      } else if (event.type === "tool.execution_complete" && !approved) {
        const { result: _, ...data } = event.data;
        session.emit({
          ...event,
          data: { ...data, success: false, error: { code: "rejected", message: "Edit denied." } },
        } satisfies SessionEvent);
      } else {
        session.emit(event);
      }
    }
    await expect(port.response(send)).resolves.toMatchObject({ payload: { outcome: "completed" } });
    expect(port.events().filter(({ type }) => type === "approval.requested")).toHaveLength(1);
    const edits = port
      .events()
      .filter((event) => event.type === "tool.started" && event.name === "edit");
    expect(edits).toHaveLength(1);
    const edit = edits[0];
    expect(
      port
        .events()
        .filter(
          (event) =>
            event.type === "tool.finished" &&
            edit?.type === "tool.started" &&
            event.callId === edit.callId,
        ),
    ).toMatchObject([{ outcome: approved ? "completed" : "failed" }]);
  },
);

let root: string;
let database: DatabaseSync;
let storePath: string;
let emptyStore: Uint8Array;
beforeAll(async () => {
  const made = mkdtempSync(join(tmpdir(), "spi-thread-store-"));
  openStore(join(made, "runs.sqlite")).close();
  emptyStore = readFileSync(join(made, "runs.sqlite"));
  await rm(made, { recursive: true, force: true });
});
const hosts: ThreadRoutes[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "spi-thread-adapter-")));
  storePath = join(root, "runs.sqlite");
  writeFileSync(storePath, emptyStore);
  database = openStore(storePath);
});
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
  database.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

function recordedRuntime(...ids: string[]) {
  const order: string[] = [];
  const sessions = ids.map((id) => new RecordedSession(id, order));
  const runtime = new CopilotRuntime({ appDataDir: root, capturedPath: "" });
  const restart = vi.spyOn(runtime, "restartThreadClient").mockImplementation(async () => {
    order.push("restart");
  });
  vi.spyOn(runtime, "stop").mockResolvedValue();
  const open = vi
    .spyOn(runtime, "openThreadSession")
    .mockImplementation(async (_workspace, options) => {
      order.push(options.resumeId ? `resume ${options.resumeId}` : "create");
      const next = sessions[open.mock.calls.length - 1];
      if (!next) throw new Error("No recorded session");
      return next.session;
    });
  return { runtime, sessions, open, restart, order };
}

/** The size of a thread's instructions with the longer of the shell's two names. */
function longestSize(instructions: string): number {
  const longest = instructions.replace(" in bash,", " in Windows PowerShell,");
  expect(longest).toContain(" in Windows PowerShell,");
  return Buffer.byteLength(longest);
}

/** A job tool's answer as Copilot reads it, which its runtime must not write to a file. */
function answer(result: unknown): unknown {
  const { textResultForLlm, ...rest } = result as { textResultForLlm: string };
  expect(rest).toEqual({ resultType: "success", skipLargeOutputProcessing: true });
  return JSON.parse(textResultForLlm);
}

/** The job once it ends. A shell call returns it unended when the command outlasts the call. */
async function ending(job: unknown, read: (jobId: string) => unknown): Promise<JobStatus> {
  let latest = job as JobStatus;
  for (let reads = 0; latest.state !== "ended" && reads < 12; reads++)
    latest = answer(await read(latest.jobId)) as JobStatus;
  return latest;
}

function dependencies(
  runtime: CopilotRuntime,
  savedSweep: LatestSweep = () => undefined,
  writable = false,
) {
  const git = new PrivilegedGit({ appData: root, capturedPath: "" });
  const workspaces = new ScopeWorkspaces(git);
  if (writable) {
    const clone = join(root, "clone");
    const worktree = join(root, "worktree");
    mkdirSync(clone, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    vi.spyOn(workspaces, "prepareThread").mockResolvedValue({
      ok: true,
      workspace: {
        kind: "worktree",
        cwd: worktree,
        gitDirectory: join(clone, ".git"),
        readOnly: false,
        clonePath: clone,
        worktreeId: "fixture-worktree",
      },
    });
    vi.spyOn(git, "head").mockResolvedValue({
      ok: true,
      data: "b915dad14d64d8c00f99cb9c975695c8bf26ad70",
    });
  }
  return {
    db: database,
    storePath,
    scopes: new ScopeRegistry(),
    savedSweep,
    git: async () => git,
    workspaces: () => workspaces,
    runtime: async (remember: (value: string) => void) => {
      remember("fixture-copilot-value");
      return runtime;
    },
    env: { GITLAB_TOKEN: "fixture-glab-value" },
  };
}

function storeWorktree(threadId: string, deletedAt: number | null = null) {
  database
    .prepare(
      `INSERT INTO thread_workspaces
       VALUES (?, 'owner/repository', '/clone', '/worktree', 'worktree', 'spi/delete',
               'refs/remotes/origin/main', ?, 'fork-main', NULL, NULL, 1, ?, ?)`,
    )
    .run(
      threadId,
      "a".repeat(40),
      deletedAt,
      deletedAt === null ? null : "The thread was already marked deleted.",
    );
}

async function connect(
  runtime: CopilotRuntime,
  existing?: string,
  savedSweep?: LatestSweep,
  env?: NodeJS.ProcessEnv,
  subscribe = true,
  writable = false,
  accessMode?: AccessMode,
  fusionTiers?: () => FusionTiers | undefined,
) {
  const options = dependencies(runtime, savedSweep, writable);
  const host = new ThreadRoutes({
    ...options,
    commandWaitMs: 1500,
    env: { ...options.env, ...env },
    fusionTiers,
  });
  hosts.push(host);
  const output: Message[] = [];
  const outputWaiters = new Set<() => void>();
  let receive: (event: { data: unknown }) => void = () => {};
  attachHostPort(
    {
      on: (_event, listener) => {
        receive = listener;
      },
      postMessage: (data) => {
        output.push(data as Message);
        for (const wake of outputWaiters) wake();
      },
      start() {},
    },
    1,
    host.routes,
  );
  const requestTypes = new Map<string, string>();
  let index = 0;
  function dispatch<T extends Extract<Message, { kind: "request" }>>(
    type: T["type"],
    payload: T["payload"],
  ) {
    const id = String(++index);
    requestTypes.set(id, type);
    receive({ data: { version: PROTOCOL_VERSION, id, kind: "request", type, payload } });
    return id;
  }
  function waitForOutput<T>(
    check: () => T | undefined,
    what = "host output",
    timeoutMs = WAIT_TIMEOUT_MS,
  ): Promise<T> {
    const existing = check();
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise<T>((resolve, reject) => {
      const timer = globalThis.setTimeout(() => {
        outputWaiters.delete(wake);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`));
      }, timeoutMs);
      const wake = () => {
        const match = check();
        if (match === undefined) return;
        globalThis.clearTimeout(timer);
        outputWaiters.delete(wake);
        resolve(match);
      };
      outputWaiters.add(wake);
    });
  }
  function response(id: string, timeoutMs = WAIT_TIMEOUT_MS) {
    const type = requestTypes.get(id);
    const what = type ? `response to ${type} request ${id}` : `response to request ${id}`;
    return waitForOutput(
      () => output.find((entry) => entry.id === id && entry.kind === "response"),
      what,
      timeoutMs,
    );
  }
  const events = () =>
    output.flatMap((entry): ThreadWireEvent[] =>
      entry.type === "thread.events" ? entry.payload.events : [],
    );
  function waitForEvent(
    match: (event: ThreadWireEvent) => boolean,
    what = "matching thread event",
    timeoutMs = WAIT_TIMEOUT_MS,
  ) {
    return waitForOutput(() => events().find(match), what, timeoutMs);
  }
  async function waitForSend(
    session: RecordedSession | undefined,
    requestId: string,
    count = 1,
    timeoutMs = WAIT_TIMEOUT_MS,
  ) {
    if (!session) throw new Error("Missing recorded session");
    let settled = false;
    let wakeOutput: (() => void) | undefined;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    const cancelSend = new AbortController();
    const what = `session ${session.id}.send call ${count} (request ${requestId})`;
    const earlyResponse = new Promise<never>((_resolve, reject) => {
      const check = () => {
        if (settled) return;
        const reply = output.find((entry) => entry.id === requestId && entry.kind === "response");
        if (!reply) return;
        if (wakeOutput) outputWaiters.delete(wakeOutput);
        if (session.send.mock.calls.length >= count) return;
        const detail =
          reply.type === "error"
            ? reply.payload.message
            : `${reply.type} (${JSON.stringify(reply.payload)})`;
        reject(new Error(`Turn finished before session.send was called (${count}x): ${detail}`));
      };
      wakeOutput = check;
      outputWaiters.add(check);
      check();
    });
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = globalThis.setTimeout(() => {
        if (settled) return;
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`));
      }, timeoutMs);
    });
    earlyResponse.catch(() => {});
    deadline.catch(() => {});
    try {
      await Promise.race([session.waitForSend(count, cancelSend.signal), earlyResponse, deadline]);
    } finally {
      settled = true;
      cancelSend.abort();
      if (timer !== undefined) globalThis.clearTimeout(timer);
      if (wakeOutput) outputWaiters.delete(wakeOutput);
    }
  }
  const threadId =
    existing ??
    (await response(
      dispatch("thread.start", {
        scope: "program",
        ...(accessMode ? { accessMode } : {}),
      }),
    ).then((result) => {
      if (result.type !== "thread.started") throw new Error("Thread did not start");
      return result.payload.threadId;
    }));
  if (!threadId) throw new Error("Missing thread ID");
  if (subscribe) dispatch("thread.subscribe", { threadId, fromSequence: 0 });
  return {
    host,
    threadId,
    dispatch,
    response,
    send: (message: Extract<Message, { type: "thread.send" }>["payload"]["message"]) =>
      dispatch("thread.send", { threadId, message }),
    stop: () => dispatch("thread.stop", { threadId }),
    events,
    waitForOutput,
    waitForEvent,
    waitForSend,
    output,
  };
}

it.each([undefined, "supervised", "ask-except-edits", "auto-accept-edits"] as const)(
  "starts at %s with the chosen level in the reply, journals it, and replays it after restart",
  async (accessMode) => {
    const { runtime } = recordedRuntime();
    const port = await connect(runtime);
    const started = await port.response(
      port.dispatch("thread.start", {
        scope: "partition",
        ...(accessMode === undefined ? {} : { accessMode }),
      }),
    );
    if (started.type !== "thread.started") throw new Error("Missing thread");
    const { threadId, thread } = started.payload;
    const twoRows = accessMode === "ask-except-edits";
    expect(thread.thread.accessMode).toBe(accessMode);
    expect(thread).toMatchObject({ sequence: twoRows ? 2 : 1, unread: false, status: "Open" });
    const rows = database
      .prepare(
        "SELECT sequence, payload FROM thread_engine_journal WHERE thread_id = ? ORDER BY sequence",
      )
      .all(threadId)
      .map(({ sequence, payload }) => ({ sequence, event: JSON.parse(String(payload)) }));
    expect(rows).toEqual([
      {
        sequence: 1,
        event: {
          type: "thread.created",
          thread: {
            scope: "partition",
            ...(accessMode === undefined || twoRows ? {} : { accessMode }),
          },
        },
      },
      ...(twoRows ? [{ sequence: 2, event: { type: "thread.access-changed", accessMode } }] : []),
    ]);
    await port.host.stop();
    const reopened = await connect(
      recordedRuntime().runtime,
      threadId,
      undefined,
      undefined,
      false,
    );
    expect(await reopened.response(reopened.dispatch("threads.list", {}))).toMatchObject({
      type: "threads.result",
      payload: { threads: expect.arrayContaining([thread]) },
    });
    reopened.dispatch("thread.subscribe", { threadId, fromSequence: 0 });
    const events = await reopened.waitForOutput(() =>
      reopened.events().length === rows.length ? reopened.events() : undefined,
    );
    expect(events.map(({ sequence, type }) => ({ sequence, type }))).toEqual(
      rows.map(({ sequence, event }) => ({ sequence, type: event.type })),
    );
  },
);

it("reads and keeps updating a thread whose title redaction lengthened, from an older journal too", async () => {
  const { runtime } = recordedRuntime();
  const first = await connect(runtime);
  const { threadId } = first;
  const title = `${"a".repeat(189)} sig=a`;
  const renamed = await first.response(first.dispatch("thread.rename", { threadId, title }));
  const shown = `${"a".repeat(189)} sig=[redac`;
  expect(renamed).toMatchObject({ type: "thread.renamed", payload: { title: shown } });
  first.dispatch("thread.access", { threadId, accessMode: "supervised" });
  await first.waitForEvent(({ type }) => type === "thread.access-changed");
  expect(first.events()).toContainEqual(
    expect.objectContaining({ type: "thread.renamed", title: shown }),
  );
  await first.host.stop();

  const stored = () =>
    database
      .prepare(
        "SELECT payload FROM thread_engine_journal WHERE json_extract(payload, '$.type') = 'thread.renamed'",
      )
      .all();
  const older = JSON.stringify({
    type: "thread.renamed",
    title: `${title.slice(0, -1)}[redacted]`,
  });
  database
    .prepare(
      "UPDATE thread_engine_journal SET payload = ? WHERE json_extract(payload, '$.type') = 'thread.renamed'",
    )
    .run(older);
  const next = await connect(runtime, threadId);
  next.dispatch("thread.access", { threadId, accessMode: "auto-accept-edits" });
  await next.waitForEvent(
    (event) => event.type === "thread.access-changed" && event.accessMode === "auto-accept-edits",
  );
  expect(next.events()).toMatchObject([
    { type: "thread.created" },
    { type: "thread.renamed", title: shown },
    { type: "thread.access-changed" },
    { type: "thread.access-changed" },
  ]);
  expect(stored()).toEqual([{ payload: older }]);
});

describe("a send whose host died, read back from the next host", () => {
  const channel = () => {
    const { port1, port2 } = new MessageChannel();
    const received: Message[] = [];
    port1.on("message", (reply: Message) => received.push(reply));
    return {
      post: (id: string, type: string, payload: unknown) =>
        port1.postMessage({
          data: { version: PROTOCOL_VERSION, id, kind: "request", type, payload },
        }),
      attach: (host: ThreadRoutes) => attachHostPort(port2, 1, host.routes),
      answer: (id: string) => received.find((reply) => reply.id === id),
      close: () => port1.close(),
    };
  };
  const send = "3f0c5a52-7a0e-4a55-9a3a-0b6b8a6d1c11";
  const sends = (db: DatabaseSync) =>
    db
      .prepare("SELECT payload FROM thread_engine_journal")
      .all()
      .filter(({ payload }) => String(payload).includes('"message.sent"')).length;

  it.each([
    ["holds it when that host recorded it", "recorded"],
    ["does not hold it when that host never took it", "never taken"],
    ["holds it when it was posted while the next host started", "posted early"],
    ["says so when the journal cannot be read", "unreadable"],
  ] as const)("%s", async (_, when) => {
    const { runtime } = recordedRuntime("s1", "s2");
    const options = dependencies(runtime);
    const setup = openThreadHost(options);
    const threadId = setup.engine.create({ scope: "program" });
    await setup.stop();
    const first = new ThreadRoutes(options);
    hosts.push(first);
    const [dead, next] = [channel(), channel()];
    const request = ["thread.send", { threadId, message: { prompt: "Look again." } }] as const;
    if (when === "recorded") dead.attach(first);
    (when === "posted early" ? next : dead).post(send, ...request);
    if (when === "recorded") await vi.waitFor(() => expect(sends(database)).toBe(1));

    // What a dead process leaves is its database as it stood.
    const left = join(root, "left.sqlite");
    database.prepare("VACUUM INTO ?").run(left);
    const db = openStore(left);
    const second = new ThreadRoutes({ ...options, db, storePath: left });
    try {
      second.start();
      if (when === "unreadable") db.exec("ALTER TABLE thread_engine_journal RENAME TO gone");
      next.attach(second);
      next.post("read", "thread.subscribe", { threadId, fromSequence: 1 });
      const answer = await vi.waitFor(() => {
        const found = next.answer("read");
        if (!found) throw new Error("No answer");
        return found;
      });
      if (answer.type !== "thread.events") {
        expect(when).toBe("unreadable");
        expect(answer).toMatchObject({ type: "error", payload: { code: "host_failed" } });
        return;
      }
      const held = answer.payload.events.flatMap((event) =>
        event.type === "message.sent" ? [event.messageId] : [],
      );
      expect(held).toEqual(when === "never taken" ? [] : [send]);
    } finally {
      await second.stop();
      db.close();
      dead.close();
      next.close();
    }
  });
});

it("counts unopened threads without opening the journal for recovery", async () => {
  const { runtime } = recordedRuntime();
  const port = await connect(runtime, "unused", undefined, undefined, false);
  const tables = () => database.prepare("SELECT name FROM sqlite_master ORDER BY name").all();
  const before = tables();
  await expect(port.response(port.dispatch("threads.active-count", {}))).resolves.toMatchObject({
    type: "threads.active-count.result",
    payload: { count: 0 },
  });
  expect(tables()).toEqual(before);
});

it("stops the SDK stream, records partial text as not known and releases before resuming the ID", async () => {
  const {
    runtime,
    sessions: [first, second],
    open,
    order,
  } = recordedRuntime("sdk-old", "sdk-old");
  if (!first || !second) throw new Error("Incomplete recording");
  const port = await connect(runtime);
  const firstSend = port.send({
    prompt: "Count slowly",
    model: "selected",
    reasoningEffort: "medium",
  });

  await port.waitForSend(first, firstSend);
  await expect(port.response(port.dispatch("threads.active-count", {}))).resolves.toMatchObject({
    type: "threads.active-count.result",
    payload: { count: 1 },
  });
  expect(first.send).toHaveBeenCalledOnce();
  first.begin("first");
  first.event("assistant.message_start", { messageId: "partial" });
  first.event("assistant.message_delta", {
    messageId: "partial",
    deltaContent: "Visible partial\n",
  });
  await port.waitForEvent(
    (event) => event.type === "assistant.delta" && event.text === "Visible partial\n",
    "assistant.delta event",
  );
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const originalRelease = first.release.getMockImplementation();
  first.release.mockImplementationOnce(async () => {
    await held;
    await originalRelease?.();
  });
  const stopping = port.stop();
  await first.waitForRelease();
  expect(first.release).toHaveBeenCalledOnce();
  const next = port.send({ prompt: "Continue" });
  try {
    await port.waitForEvent(
      (event) => event.type === "message.sent" && event.message.prompt === "Continue",
      "message.sent event",
    );
    await setTimeout(1550);
    expect(open).toHaveBeenCalledOnce();
  } finally {
    release();
  }
  expect(await port.response(stopping)).toMatchObject({ type: "thread.stopped" });
  expect(await port.response(firstSend)).toMatchObject({ payload: { outcome: "stopped" } });
  expect(first.abort).toHaveBeenCalledOnce();
  expect(port.events()).toContainEqual(
    expect.objectContaining({
      type: "turn.finished",
      outcome: "stopped",
      partialTextSeen: "not known",
    }),
  );
  await port.waitForSend(second, next);
  expect(second.send).toHaveBeenCalledOnce();
  expect(
    open.mock.calls.map(([, options]) => ({
      model: options.model,
      effort: options.reasoningEffort,
      resume: options.resumeId,
    })),
  ).toEqual([
    { model: "selected", effort: "medium", resume: undefined },
    { model: "selected", effort: "medium", resume: "sdk-old" },
  ]);
  expect(order).toEqual(["create", "released sdk-old", "resume sdk-old"]);
  second.begin("second");
  second.finish("second");
  expect(await port.response(next)).toMatchObject({ payload: { outcome: "completed" } });
});

it.each(["resolves", "rejects", "stalls"] as const)(
  "stops a turn when SDK abort %s",
  async (result) => {
    const {
      runtime,
      sessions: [session],
    } = recordedRuntime("abort-session");
    if (!session) throw new Error("Incomplete recording");
    if (result === "rejects") session.abort.mockRejectedValueOnce(new Error("abort failed"));
    if (result === "stalls") session.abort.mockImplementationOnce(() => new Promise(() => {}));
    const port = await connect(runtime);
    const sending = port.send({ prompt: "Stop this turn" });
    await port.waitForSend(session, sending);
    session.begin("aborted-turn");
    const stopping = port.stop();
    await session.waitForRelease();
    expect(await port.response(stopping)).toMatchObject({ type: "thread.stopped" });
    expect(await port.response(sending)).toMatchObject({ payload: { outcome: "stopped" } });
    expect(session.abort).toHaveBeenCalledOnce();
  },
);

it("reopens a moved thread in its worktree while resuming the same history", async () => {
  const { runtime, sessions, open, order } = recordedRuntime("asking-session", "worktree-session");
  const landsIn = {
    target: "fork-main" as const,
    branch: "spi/fixture",
    baseRef: "refs/remotes/origin/main",
    worktree: join(root, "thread-worktree"),
    head: "a".repeat(40),
  };
  const prepare = vi
    .spyOn(ScopeWorkspaces.prototype, "prepareThread")
    .mockImplementation(async (_db, _scope, _threadId, landing) =>
      landing?.target === "asking" || landing === undefined
        ? { ok: true, workspace: { kind: "program" } }
        : {
            ok: true,
            workspace: {
              kind: "worktree",
              cwd: landsIn.worktree,
              gitDirectory: join(root, "clone", ".git"),
              clonePath: join(root, "clone"),
              worktreeId: "fixture",
              readOnly: false,
            },
          },
    );
  const land = vi.spyOn(ScopeWorkspaces.prototype, "land").mockResolvedValue({ ok: true, landsIn });
  const head = vi
    .spyOn(PrivilegedGit.prototype, "head")
    .mockResolvedValue({ ok: true, data: landsIn.head });
  try {
    const port = await connect(runtime);
    const first = port.send({ prompt: "Read it" });
    await port.waitForSend(sessions[0], first);
    expect(sessions[0]?.send).toHaveBeenCalledOnce();
    sessions[0]?.begin("asking");
    sessions[0]?.finish("asking");
    await port.response(first);
    expect(
      await port.response(
        port.dispatch("thread.land", { threadId: port.threadId, landsIn: { target: "fork-main" } }),
      ),
    ).toMatchObject({ type: "thread.landed" });
    const second = port.send({ prompt: "Change it" });
    await port.waitForSend(sessions[1], second);
    expect(sessions[1]?.send).toHaveBeenCalledOnce();
    sessions[1]?.begin("worktree");
    sessions[1]?.finish("worktree");
    await port.response(second);
    expect(open.mock.calls.map(([workspace]) => workspace)).toEqual([
      { tempPath: expect.any(String) },
      {
        clonePath: join(root, "clone"),
        worktreePath: landsIn.worktree,
        tempPath: expect.any(String),
      },
    ]);
    expect(order).toContain("released asking-session");
    expect(order).toContain("resume asking-session");
    expect(prepare).toHaveBeenCalledWith(
      database,
      expect.anything(),
      port.threadId,
      landsIn,
      expect.anything(),
    );
  } finally {
    prepare.mockRestore();
    land.mockRestore();
    head.mockRestore();
  }
});

it("waits for a slow worktree reopen past one second and surfaces an early reopen failure", async () => {
  const { runtime, sessions, order } = recordedRuntime("asking-slow", "worktree-slow");
  const landsIn = {
    target: "fork-main" as const,
    branch: "spi/slow-reopen",
    baseRef: "refs/remotes/origin/main",
    worktree: join(root, "slow-reopen-worktree"),
    head: "a".repeat(40),
  };
  let calls = 0;
  const prepare = vi
    .spyOn(ScopeWorkspaces.prototype, "prepareThread")
    .mockImplementation(async (_db, _scope, _threadId, landing) => {
      calls++;
      if (landing?.target === "asking" || landing === undefined)
        return { ok: true, workspace: { kind: "program" } };
      if (calls === 2) {
        await setTimeout(1150);
        return {
          ok: true,
          workspace: {
            kind: "worktree",
            cwd: landsIn.worktree,
            gitDirectory: join(root, "clone", ".git"),
            clonePath: join(root, "clone"),
            worktreeId: "fixture",
            readOnly: false,
          },
        };
      }
      return {
        ok: false,
        operation: "fetch",
        remote: "origin",
        error: "Worktree preparation failed.",
      };
    });
  const land = vi.spyOn(ScopeWorkspaces.prototype, "land").mockResolvedValue({ ok: true, landsIn });
  const head = vi
    .spyOn(PrivilegedGit.prototype, "head")
    .mockResolvedValue({ ok: true, data: landsIn.head });
  try {
    const port = await connect(runtime);
    const first = port.send({ prompt: "Read it" });
    await port.waitForSend(sessions[0], first);
    sessions[0]?.begin("asking");
    sessions[0]?.finish("asking");
    await port.response(first);
    expect(
      await port.response(
        port.dispatch("thread.land", { threadId: port.threadId, landsIn: { target: "fork-main" } }),
      ),
    ).toMatchObject({ type: "thread.landed" });
    const second = port.send({ prompt: "Change it slowly" });
    await port.waitForSend(sessions[1], second);
    expect(sessions[1]?.send).toHaveBeenCalledOnce();
    sessions[1]?.begin("worktree");
    sessions[1]?.finish("worktree");
    expect(await port.response(second)).toMatchObject({ payload: { outcome: "completed" } });
    expect(order).toEqual(["create", "released asking-slow", "resume asking-slow"]);
    const third = port.send({ prompt: "Fail preparation" });
    await expect(port.waitForSend(sessions[1], third, 2)).rejects.toThrow(
      /Turn finished before session\.send was called.*failed/u,
    );
  } finally {
    prepare.mockRestore();
    land.mockRestore();
    head.mockRestore();
  }
});

it("rejects waitForOutput and waitForSend at their own deadline naming what was awaited", async () => {
  const {
    runtime,
    sessions: [session],
  } = recordedRuntime("deadline-session");
  if (!session) throw new Error("Incomplete recording");
  const port = await connect(runtime);
  await expect(port.waitForOutput(() => undefined, "synthetic host message", 25)).rejects.toThrow(
    /Timed out after 25ms waiting for synthetic host message/u,
  );
  await expect(port.response("999", 25)).rejects.toThrow(
    /Timed out after 25ms waiting for response to request 999/u,
  );
  await expect(port.waitForEvent(() => false, "approval.requested event", 25)).rejects.toThrow(
    /Timed out after 25ms waiting for approval\.requested event/u,
  );
  await expect(port.waitForSend(session, "999", 1, 25)).rejects.toThrow(
    /Timed out after 25ms waiting for session deadline-session\.send call 1 \(request 999\)/u,
  );
}, 5000);

it("offers a Program thread no shell or file tools, even confined, and refuses to land it", async () => {
  const { runtime, sessions, open } = recordedRuntime("program-session");
  const port = await connect(runtime);
  const sent = port.send({ prompt: "Which forks pin 8.4?" });
  await port.waitForSend(sessions[0], sent);
  expect(sessions[0]?.send).toHaveBeenCalledOnce();
  sessions[0]?.begin("program");
  sessions[0]?.finish("program");
  await port.response(sent);
  const [workspace, options] = open.mock.calls[0] ?? [];
  if (!workspace || !options) throw new Error("No session was opened");
  const custom = (options.tools ?? []).map(({ name }) => name);
  expect(custom.length).toBeGreaterThan(0);
  expect(custom.filter((name) => !isSpiReadTool(name))).toEqual([
    "shell",
    "job_status",
    "open_request",
    "update_plan",
    "gh",
    "rollout_status",
    "read_run_log",
  ]);
  expect(sandboxToolList(custom, sandbox, workspace)).toEqual(
    custom.map((name) => `custom:${name}`),
  );
  await expect(
    port.response(
      port.dispatch("thread.land", { threadId: port.threadId, landsIn: { target: "fork-main" } }),
    ),
  ).resolves.toMatchObject({
    type: "error",
    payload: { message: "Program threads change no code." },
  });
});

it("keeps a thread on Asking when its worktree cannot be made", async () => {
  const { runtime } = recordedRuntime();
  const land = vi
    .spyOn(ScopeWorkspaces.prototype, "land")
    .mockResolvedValue({ ok: false, error: "Branch spi/held is already held by thread first." });
  try {
    const port = await connect(runtime);
    const result = await port.response(
      port.dispatch("thread.land", { threadId: port.threadId, landsIn: { target: "fork-main" } }),
    );
    expect(result).toMatchObject({
      type: "error",
      payload: {
        code: "lands_in_failed",
        message: expect.stringContaining("held by thread first"),
      },
    });
    const listed = await port.response(port.dispatch("threads.list", {}));
    expect(listed).toMatchObject({
      type: "threads.result",
      payload: {
        threads: [
          expect.objectContaining({
            id: port.threadId,
            thread: expect.objectContaining({ landsIn: { target: "asking" } }),
          }),
        ],
      },
    });
  } finally {
    land.mockRestore();
  }
});

it("says a refused send was recorded only when the engine journalled it", async () => {
  const { runtime } = recordedRuntime();
  const port = await connect(runtime);
  const send = vi
    .spyOn(ThreadEngine.prototype, "send")
    .mockImplementation(async (_id, _message, recorded) => {
      recorded?.();
      throw new Error("cannot write turn finish");
    });
  try {
    expect(await port.response(port.send({ prompt: "Kept" }))).toMatchObject({
      type: "error",
      payload: { code: "thread_send_failed", recorded: true },
    });
  } finally {
    send.mockRestore();
  }
});

it("reserves an Asking thread for a gated landing and refuses a send during it", async () => {
  const { runtime } = recordedRuntime();
  let enter = () => {};
  let release = () => {};
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const landsIn = {
    target: "fork-main" as const,
    branch: "spi/reserved",
    baseRef: "refs/remotes/origin/main",
    worktree: join(root, "reserved-worktree"),
    head: "a".repeat(40),
  };
  const land = vi.spyOn(ScopeWorkspaces.prototype, "land").mockImplementation(async () => {
    enter();
    await held;
    return { ok: true, landsIn };
  });
  try {
    const port = await connect(runtime);
    const landing = port.dispatch("thread.land", {
      threadId: port.threadId,
      landsIn: { target: "fork-main" },
    });
    await entered;
    expect(await port.response(port.send({ prompt: "Do not race the landing" }))).toMatchObject({
      type: "error",
      payload: {
        code: "thread_send_failed",
        message: expect.stringMatching(/busy with its branch/u),
        recorded: false,
      },
    });
    expect(
      await port.response(port.dispatch("thread.delete", { threadId: port.threadId })),
    ).toMatchObject({
      type: "error",
      payload: { message: expect.stringMatching(/busy with another change/u) },
    });
    release();
    expect(await port.response(landing)).toMatchObject({
      type: "thread.landed",
      payload: { landsIn },
    });
    expect(await port.response(port.dispatch("threads.list", {}))).toMatchObject({
      payload: {
        threads: [expect.objectContaining({ thread: expect.objectContaining({ landsIn }) })],
      },
    });
  } finally {
    release();
    land.mockRestore();
  }
});

it("refuses a landing and deletion when a turn is already running", async () => {
  const {
    runtime,
    sessions: [session],
  } = recordedRuntime("busy-turn");
  if (!session) throw new Error("Missing recorded session");
  const port = await connect(runtime);
  const turn = port.send({ prompt: "Hold this turn" });
  await port.waitForSend(session, turn);
  expect(session.send).toHaveBeenCalledOnce();
  const landing = port.dispatch("thread.land", {
    threadId: port.threadId,
    landsIn: { target: "fork-main" },
  });
  const deletion = port.dispatch("thread.delete", { threadId: port.threadId });
  await expect(port.response(landing)).resolves.toMatchObject({
    type: "error",
    payload: { message: expect.stringMatching(/Stop the thread/u) },
  });
  await expect(port.response(deletion)).resolves.toMatchObject({
    type: "error",
    payload: { message: expect.stringMatching(/Stop the thread/u) },
  });
  session.begin("busy");
  session.finish("busy");
  expect(await port.response(turn)).toMatchObject({ payload: { outcome: "completed" } });
});

it("says why changes were not read once the thread's worktree is gone", async () => {
  const { runtime } = recordedRuntime();
  const landsIn = {
    target: "fork-main" as const,
    branch: "spi/identity",
    baseRef: "refs/remotes/origin/main",
    worktree: join(root, "identity-worktree"),
    head: "a".repeat(40),
  };
  const land = vi.spyOn(ScopeWorkspaces.prototype, "land").mockResolvedValue({ ok: true, landsIn });
  const prepare = vi.spyOn(ScopeWorkspaces.prototype, "prepareThread").mockResolvedValueOnce({
    ok: false,
    operation: "fetch",
    remote: "origin",
    error: "The thread's recorded worktree was removed.",
  });
  try {
    const options = dependencies(runtime);
    const host = new ThreadRoutes(options);
    hosts.push(host);
    const output: Message[] = [];
    const outputWaiters = new Set<() => void>();
    let receive: (event: { data: unknown }) => void = () => {};
    attachHostPort(
      {
        on: (_event, listener) => {
          receive = listener;
        },
        postMessage: (data) => {
          output.push(data as Message);
          for (const wake of outputWaiters) wake();
        },
        start() {},
      },
      1,
      host.routes,
    );
    const reply = async (id: string, type: string, payload: unknown) => {
      receive({ data: { version: PROTOCOL_VERSION, id, kind: "request", type, payload } });
      const existing = output.find((entry) => entry.id === id && entry.kind === "response");
      if (existing) return existing;
      return new Promise<Message>((resolve) => {
        const wake = () => {
          const found = output.find((entry) => entry.id === id && entry.kind === "response");
          if (!found) return;
          outputWaiters.delete(wake);
          resolve(found);
        };
        outputWaiters.add(wake);
      });
    };
    const started = await reply("1", "thread.start", { scope: "program" });
    if (started.type !== "thread.started") throw new Error("Thread did not start");
    const { threadId } = started.payload;
    expect(await reply("2", "thread.changes", { threadId })).toMatchObject({
      payload: { changes: { state: "asking" } },
    });
    await reply("3", "thread.land", { threadId, landsIn: { target: "fork-main" } });
    expect(await reply("5", "thread.changes", { threadId })).toMatchObject({
      payload: {
        changes: { state: "not read", reason: "The thread's recorded worktree was removed." },
      },
    });
  } finally {
    land.mockRestore();
    prepare.mockRestore();
  }
});

it("reserves a thread for deletion and touches no worktree before journaling", async () => {
  const { runtime } = recordedRuntime();
  const options = dependencies(runtime);
  const git = await options.git();
  let enter = () => {};
  let release = () => {};
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  options.git = async () => {
    enter();
    await held;
    return git;
  };
  const host = openThreadHost(options);
  try {
    const threadId = host.engine.create({ scope: "program" });
    const deletion = host.delete(threadId);
    await entered;
    await expect(host.engine.send(threadId, { prompt: "Do not race deletion" })).rejects.toThrow(
      /busy.*deleting/u,
    );
    await expect(host.land(threadId, { target: "asking" })).rejects.toThrow(
      /busy with another change/u,
    );
    release();
    await deletion;
    expect(host.engine.list()).toEqual([]);
  } finally {
    release();
    await host.stop();
  }
});

it("rolls back a worktree when the landed journal entry fails", async () => {
  const { runtime } = recordedRuntime();
  const landsIn = {
    target: "fork-main" as const,
    branch: "spi/journal-failure",
    baseRef: "refs/remotes/origin/main",
    worktree: join(root, "journal-failure"),
    head: "b".repeat(40),
  };
  const undo = vi.fn(async () => {});
  const land = vi
    .spyOn(ScopeWorkspaces.prototype, "land")
    .mockResolvedValue({ ok: true, landsIn, undo });
  const journal = vi.spyOn(ThreadEngine.prototype, "land").mockImplementation(() => {
    throw new Error("Journal write failed");
  });
  try {
    const port = await connect(runtime);
    expect(
      await port.response(
        port.dispatch("thread.land", {
          threadId: port.threadId,
          landsIn: { target: "fork-main" },
        }),
      ),
    ).toMatchObject({
      type: "error",
      payload: { message: "Journal write failed" },
    });
    expect(undo).toHaveBeenCalledOnce();
    expect(await port.response(port.dispatch("threads.list", {}))).toMatchObject({
      type: "threads.result",
      payload: {
        threads: [
          expect.objectContaining({
            id: port.threadId,
            thread: expect.objectContaining({ landsIn: { target: "asking" } }),
          }),
        ],
      },
    });
  } finally {
    journal.mockRestore();
    land.mockRestore();
  }
});

it("invalidates a pending card and frees its fork when the host deletes its thread", async () => {
  const { runtime } = recordedRuntime();
  const host = openThreadHost(dependencies(runtime));
  try {
    const threadId = host.engine.create({ scope: "service:search" });
    const nextThreadId = host.engine.create({ scope: "service:search" });
    const draft = {
      tool: "sync_template",
      tier: "change" as const,
      target: { repo: "Azure/search", label: "Search" },
      args: { ref: "main" },
      bindings: [{ name: "ref", value: "main" }],
    };
    const result = host.cards.raise({ ...draft, threadId });
    if (!result.raised) throw new Error("Expected a fresh card.");
    expect(result.card.state).toBe("pending");

    await host.delete(threadId);

    expect(host.engine.hasThread(threadId)).toBe(false);
    expect(host.cards.get(result.card.id)?.state).toBe("invalidated");
    expect(host.cards.raise({ ...draft, threadId: nextThreadId })).toMatchObject({
      raised: true,
      card: { state: "pending" },
    });
  } finally {
    await host.stop();
  }
});

it("commits journal deletion independently of SDK delete", async () => {
  const remove = vi.spyOn(CopilotClient.prototype, "deleteSession").mockResolvedValue();
  const { runtime } = recordedRuntime();
  const port = await connect(runtime);
  const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  database.prepare("INSERT INTO thread_session_ids VALUES (?, ?)").run(port.threadId, sessionId);

  const deleted = port.dispatch("thread.delete", { threadId: port.threadId });
  expect(await port.response(deleted, 1200)).toMatchObject({
    type: "thread.deleted",
    payload: { threadId: port.threadId, deleted: true },
  });
  expect(remove).not.toHaveBeenCalled();
  expect(
    database
      .prepare("SELECT count(*) AS count FROM thread_engine_journal WHERE thread_id = ?")
      .get(port.threadId),
  ).toEqual({ count: 0 });
  expect(
    database
      .prepare("SELECT session_id FROM thread_pending_cleanup WHERE thread_id = ?")
      .get(port.threadId),
  ).toEqual({ session_id: sessionId });
});

it("rolls back all delete writes when one shared-connection write fails", async () => {
  const { runtime } = recordedRuntime();
  const port = await connect(runtime);
  storeWorktree(port.threadId);
  database.exec(`
    CREATE TRIGGER refuse_pending_cleanup
    BEFORE INSERT ON thread_pending_cleanup
    BEGIN
      SELECT RAISE(ABORT, 'Pending cleanup failed');
    END
  `);
  database
    .prepare("INSERT INTO thread_session_ids VALUES (?, ?)")
    .run(port.threadId, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");

  expect(
    await port.response(port.dispatch("thread.delete", { threadId: port.threadId })),
  ).toMatchObject({
    type: "error",
    payload: { message: "Pending cleanup failed" },
  });
  expect(await port.response(port.dispatch("threads.list", {}))).toMatchObject({
    payload: { threads: [expect.objectContaining({ id: port.threadId })] },
  });
  expect(
    database
      .prepare("SELECT deleted_at, reason FROM thread_workspaces WHERE thread_id = ?")
      .get(port.threadId),
  ).toEqual({ deleted_at: null, reason: null });
  expect(
    database.prepare("SELECT session_id FROM thread_session_ids WHERE id = ?").get(port.threadId),
  ).toEqual({ session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
  expect(
    database
      .prepare("SELECT count(*) AS count FROM thread_engine_journal WHERE thread_id = ?")
      .get(port.threadId),
  ).toEqual({ count: 1 });
  expect(database.prepare("SELECT count(*) AS count FROM thread_pending_cleanup").get()).toEqual({
    count: 0,
  });
  expect(port.events().filter(({ type }) => type === "thread.deleted")).toEqual([]);
});

it("commits deletion and leaves its files and pending record after reopen", async () => {
  const { runtime } = recordedRuntime();
  const port = await connect(runtime);
  const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const session = join(root, "thread-runtime", "copilot", "session-state", sessionId);
  const temp = join(root, "thread-temp", port.threadId);
  mkdirSync(session, { recursive: true });
  mkdirSync(temp, { recursive: true });
  storeWorktree(port.threadId);
  database.prepare("INSERT INTO thread_session_ids VALUES (?, ?)").run(port.threadId, sessionId);

  const deleted = port.dispatch("thread.delete", { threadId: port.threadId });
  expect(await port.response(deleted)).toMatchObject({
    type: "thread.deleted",
    payload: {
      threadId: port.threadId,
      deleted: true,
      worktree: "kept",
      reason: expect.stringContaining("kept"),
    },
  });
  await port.waitForEvent(({ type, sequence }) => type === "thread.deleted" && sequence > 0);
  expect(existsSync(session)).toBe(true);
  expect(existsSync(temp)).toBe(true);
  expect(
    database
      .prepare("SELECT count(*) AS count FROM thread_engine_journal WHERE thread_id = ?")
      .get(port.threadId),
  ).toEqual({ count: 0 });
  expect(
    database.prepare("SELECT id FROM thread_session_ids WHERE id = ?").all(port.threadId),
  ).toEqual([]);
  expect(
    database
      .prepare("SELECT deleted_at FROM thread_workspaces WHERE thread_id = ?")
      .get(port.threadId),
  ).toMatchObject({ deleted_at: expect.any(Number) });
  expect(
    database
      .prepare("SELECT session_id FROM thread_pending_cleanup WHERE thread_id = ?")
      .get(port.threadId),
  ).toEqual({ session_id: sessionId });
  expect(await port.response(port.dispatch("threads.list", {}))).toMatchObject({
    payload: { threads: [] },
  });
  await setTimeout(300);
  expect(existsSync(session)).toBe(true);
  expect(existsSync(temp)).toBe(true);

  const index = hosts.indexOf(port.host);
  if (index !== -1) hosts.splice(index, 1);
  await port.host.stop();
  const reopened = openThreadHost(dependencies(runtime));
  try {
    expect(reopened.engine.list()).toEqual([]);
    expect(existsSync(session)).toBe(true);
    expect(existsSync(temp)).toBe(true);
    expect(
      database.prepare("SELECT thread_id, session_id FROM thread_pending_cleanup").all(),
    ).toEqual([{ thread_id: port.threadId, session_id: sessionId }]);
  } finally {
    await reopened.stop();
  }
});

it("does not let a NUL session id read back as its prefix during deletion", async () => {
  const { runtime } = recordedRuntime();
  const options = dependencies(runtime);
  const first = openThreadHost(options);
  const id = first.engine.create({ scope: "program" });
  const other = first.engine.create({ scope: "program" });
  const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const session = join(root, "thread-runtime", "copilot", "session-state", sessionId);
  const temp = join(root, "thread-temp", id);
  mkdirSync(session, { recursive: true });
  mkdirSync(temp, { recursive: true });
  database.prepare("INSERT INTO thread_session_ids VALUES (?, ?)").run(id, `${sessionId}\0suffix`);
  database
    .prepare("INSERT INTO thread_session_ids VALUES (?, ?)")
    .run(other, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");

  await first.delete(id);
  await first.stop();
  const reopened = openThreadHost(options);
  try {
    expect(existsSync(session)).toBe(true);
    expect(existsSync(temp)).toBe(true);
    expect(reopened.engine.list().map(({ id: threadId }) => threadId)).toEqual([other]);
    expect(database.prepare("SELECT id FROM thread_session_ids").all()).toEqual([{ id: other }]);
    expect(
      database.prepare("SELECT thread_id, session_id FROM thread_pending_cleanup").all(),
    ).toEqual([{ thread_id: id, session_id: null }]);
  } finally {
    await reopened.stop();
  }
});

it("retries failed legacy tombstones without changing their kept-worktree mark", async () => {
  const { runtime } = recordedRuntime();
  const options = dependencies(runtime);
  const first = openThreadHost(options);
  const threadId = first.engine.create({ scope: "program" });
  await first.stop();
  const markedAt = 1234;
  storeWorktree(threadId, markedAt);
  database
    .prepare("INSERT INTO thread_session_ids VALUES (?, ?)")
    .run(threadId, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  database.prepare("INSERT INTO thread_engine_journal VALUES (?, 2, 1, '{')").run(threadId);
  database
    .prepare("INSERT INTO thread_engine_journal VALUES (?, 3, 2, ?)")
    .run(threadId, JSON.stringify({ type: "thread.deleted" }));
  database.exec(`
    CREATE TRIGGER refuse_legacy_cleanup
    BEFORE INSERT ON thread_pending_cleanup
    BEGIN
      SELECT RAISE(ABORT, 'Legacy cleanup failed');
    END
  `);

  const failed = openThreadHost(options);
  expect(failed.engine.list()).toEqual([]);
  expect(
    database
      .prepare("SELECT count(*) AS count FROM thread_engine_journal WHERE thread_id = ?")
      .get(threadId),
  ).toEqual({ count: 3 });
  expect(
    database.prepare("SELECT id FROM thread_session_ids WHERE id = ?").all(threadId),
  ).toHaveLength(1);
  await failed.stop();
  database.exec("DROP TRIGGER refuse_legacy_cleanup");

  const recovered = openThreadHost(options);
  try {
    expect(recovered.engine.list()).toEqual([]);
    expect(
      database
        .prepare("SELECT count(*) AS count FROM thread_engine_journal WHERE thread_id = ?")
        .get(threadId),
    ).toEqual({ count: 0 });
    expect(
      database.prepare("SELECT id FROM thread_session_ids WHERE id = ?").all(threadId),
    ).toEqual([]);
    expect(
      database
        .prepare("SELECT deleted_at, reason FROM thread_workspaces WHERE thread_id = ?")
        .get(threadId),
    ).toEqual({
      deleted_at: markedAt,
      reason: "The thread was already marked deleted.",
    });
    expect(
      database.prepare("SELECT thread_id, session_id FROM thread_pending_cleanup").all(),
    ).toEqual([
      {
        thread_id: threadId,
        session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      },
    ]);
  } finally {
    await recovered.stop();
  }
});

it("waits for a stopped session open to release before starting the queued turn", async () => {
  const {
    runtime,
    sessions: [first, second],
    open,
    order,
  } = recordedRuntime("slow-open", "queued");
  if (!first || !second) throw new Error("Incomplete recording");
  const adapter = CopilotThreadAdapter.prototype as unknown as {
    open(...args: unknown[]): Promise<unknown>;
  };
  const originalOpen = adapter.open;
  let notifySecondOpen = () => {};
  const secondOpenEntered = new Promise<void>((resolve) => {
    notifySecondOpen = resolve;
  });
  using enterOpen = vi.spyOn(adapter, "open").mockImplementation(function (
    this: unknown,
    ...args: unknown[]
  ) {
    if (enterOpen.mock.calls.length === 2) notifySecondOpen();
    return originalOpen.apply(this, args);
  });
  let notifyOpen = () => {};
  const opened = new Promise<void>((resolve) => {
    notifyOpen = resolve;
  });
  let unblock = () => {};
  const held = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  open.mockImplementationOnce(async () => {
    order.push("opening");
    notifyOpen();
    await held;
    return first.session;
  });
  const port = await connect(runtime);
  const firstSend = port.send({ prompt: "Open a session" });
  await opened;
  expect(open).toHaveBeenCalledOnce();
  const stopping = port.stop();
  const next = port.send({ prompt: "Run after stop" });
  try {
    expect(await port.response(stopping)).toMatchObject({ type: "thread.stopped" });
    await secondOpenEntered;
    expect(enterOpen).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledOnce();
  } finally {
    unblock();
  }
  expect(await port.response(firstSend)).toMatchObject({ payload: { outcome: "stopped" } });
  await port.waitForSend(second, next);
  expect(second.send).toHaveBeenCalledOnce();
  expect(first.send).not.toHaveBeenCalled();
  expect(order).toEqual(["opening", "released slow-open", "create"]);
  second.begin("0");
  second.finish("0");
  expect(await port.response(next)).toMatchObject({ payload: { outcome: "completed" } });
});

it("waits for the hung runtime process to die during host quit", async () => {
  const cliPath = join(root, "hung-runtime.js");
  const pidFile = join(root, "hung-runtime.pid");
  writeFileSync(
    cliPath,
    [
      `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  const runtime = new CopilotRuntime(
    { appDataDir: root, capturedPath: "", cliPath },
    async () => "fixture-token",
  );
  const port = await connect(runtime);
  const request = port.send({ prompt: "Waiting for the runtime" });
  let pid: number | undefined;
  try {
    const child = await vi.waitFor(
      () => {
        const candidate = Number(readFileSync(pidFile, "utf8"));
        expect(candidate).toBeGreaterThan(0);
        return candidate;
      },
      { timeout: WAIT_TIMEOUT_MS },
    );
    pid = child;
    process.kill(child, 0);
    const started = performance.now();
    await port.host.stop();
    expect(() => process.kill(child, 0)).toThrow(/ESRCH/u);
    pid = undefined;
    expect(performance.now() - started).toBeLessThan(2000);
    expect(await port.response(request)).toMatchObject({ payload: { outcome: "cancelled" } });
  } finally {
    if (pid !== undefined) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
});

it("tracks tools when the same warm session restarts turn numbering at zero", async () => {
  const {
    runtime,
    sessions: [session],
    open,
  } = recordedRuntime("warm");
  if (!session) throw new Error("Incomplete recording");
  const port = await connect(runtime);
  for (const [index, callId] of ["first-read", "second-read"].entries()) {
    const response = port.send({ prompt: `Question ${index + 1}` });
    await port.waitForSend(session, response, index + 1);
    expect(session.send).toHaveBeenCalledTimes(index + 1);
    session.event("user.message", { messageId: session.messageId, content: "Question" });
    session.event("assistant.turn_start", { turnId: "0" });
    if (index === 1) {
      session.event("tool.execution_start", {
        toolName: "view",
        turnId: "0",
        toolCallId: "first-read",
      });
    }
    session.event("tool.execution_start", { toolName: "view", turnId: "0", toolCallId: callId });
    session.event("tool.execution_complete", {
      turnId: "0",
      toolCallId: callId,
      success: true,
      result: { content: callId },
    });
    session.finish("0");
    expect(await port.response(response)).toMatchObject({ payload: { outcome: "completed" } });
  }
  expect(open).toHaveBeenCalledOnce();
  expect(port.events().filter(({ type }) => type === "tool.started")).toMatchObject([
    { callId: "first-read" },
    { callId: "second-read" },
  ]);
  expect(port.events().filter(({ type }) => type === "tool.finished")).toMatchObject([
    { callId: "first-read", result: "first-read" },
    { callId: "second-read", result: "second-read" },
  ]);
});

it("restarts after disconnect, keeps tool effects unknown and drops a synthetic completion in the next turn", async () => {
  const {
    runtime,
    sessions: [before, after],
    restart,
    order,
  } = recordedRuntime("sdk-fixed", "sdk-fixed", "sdk-fixed");
  if (!before || !after) throw new Error("Incomplete recording");
  const port = await connect(runtime);
  const first = port.send({ prompt: "Read this" });
  await port.waitForSend(before, first);
  expect(before.send).toHaveBeenCalledOnce();
  before.begin("first");
  before.event("tool.execution_start", {
    toolName: "view",
    toolCallId: "old-call",
    turnId: "first",
  });
  before.connected = false;
  expect(await port.response(first)).toMatchObject({ payload: { outcome: "failed" } });
  expect(restart).toHaveBeenCalledOnce();
  expect(order).toEqual(["create", "released sdk-fixed", "restart"]);
  expect(port.events()).toContainEqual(
    expect.objectContaining({
      type: "turn.finished",
      failure: "Copilot disconnected. The in-flight tool effects are not known.",
    }),
  );
  expect(port.events()).toContainEqual(
    expect.objectContaining({
      type: "tool.cancelled",
      callId: "old-call",
      effectState: "not known",
    }),
  );

  after.history = [...before.history];
  const followUp = port.send({ prompt: "What happened?" });
  await port.waitForSend(after, followUp);
  expect(after.send).toHaveBeenCalledOnce();
  expect(order).toEqual(["create", "released sdk-fixed", "restart", "resume sdk-fixed"]);
  after.begin("second");
  after.event("tool.execution_start", {
    toolName: "view",
    toolCallId: "new-call",
    turnId: "second",
  });
  after.event("tool.execution_complete", {
    toolCallId: "new-call",
    turnId: "first",
    success: false,
    error: { message: synthetic },
  });
  after.event("tool.execution_complete", {
    toolCallId: "old-call",
    turnId: "first",
    success: false,
    error: { message: synthetic },
  });
  after.event("tool.execution_complete", {
    toolCallId: "new-call",
    turnId: "second",
    success: false,
    result: { content: synthetic },
  });
  after.event("tool.execution_complete", {
    toolCallId: "new-call",
    turnId: "second",
    success: true,
    result: { content: "File read" },
  });
  after.event("assistant.turn_end", { turnId: "second" });
  after.event("assistant.turn_start", { turnId: "third" });
  after.event("assistant.message_start", { messageId: "reply" });
  after.event("assistant.message_delta", {
    messageId: "reply",
    deltaContent: "Reply after the read\n",
  });
  await port.waitForEvent(
    (event) => event.type === "assistant.delta" && event.text === "Reply after the read\n",
    "assistant.delta event",
  );
  after.finish("third");
  expect(await port.response(followUp)).toMatchObject({ payload: { outcome: "completed" } });
  expect(port.events().filter((event) => event.type === "tool.finished")).toMatchObject([
    { callId: "new-call", outcome: "completed", result: "File read" },
  ]);
});

const REFUSED = "Authorization error. Your credentials may be expired or invalid.";
const REPLACED = "GitHub replaced the token while Copilot was working. Send again.";
const modelsFailed = (status: number) =>
  `Execution failed: model resolution leaf failed: GenericFailure, {"kind":"http","status":${status},"body":"{}"}`;
const NOT_ALLOWED = "the request was not authorized";
const autoFailed = (reason: string) =>
  `Execution failed: Auto couldn't pick a model: the routing service is unavailable (${reason}). Try again, or choose a different model.`;
it.each([
  ["a replaced token", { errorType: "authorization", statusCode: 401 }, true, REPLACED],
  ["a policy refusal", { errorType: "authorization", statusCode: 403 }, true, REFUSED],
  ["a refusal with no status", { errorType: "authorization" }, true, REFUSED],
  ["a refused account", { errorType: "authorization", statusCode: 401 }, false, REFUSED],
  ["another error", { errorType: "query" }, true, REFUSED],
  ["a refused model list", { errorType: "query", message: modelsFailed(401) }, true, REPLACED],
  [
    "a refused model list on the token gh holds",
    { errorType: "query", message: modelsFailed(401) },
    false,
    modelsFailed(401),
  ],
  [
    "a model list that failed for another reason",
    { errorType: "query", message: modelsFailed(503) },
    true,
    modelsFailed(503),
  ],
  ["a refused Auto pick", { errorType: "query", message: autoFailed(NOT_ALLOWED) }, true, REPLACED],
  [
    "a bad request that quotes a refused Auto pick",
    { errorType: "query", statusCode: 400, message: autoFailed(NOT_ALLOWED) },
    true,
    autoFailed(NOT_ALLOWED),
  ],
  [
    "an Auto pick that failed for another reason",
    { errorType: "query", message: autoFailed("it did not answer in time") },
    true,
    autoFailed("it did not answer in time"),
  ],
] as const)(
  "says why a turn ended on %s, and sends nothing again",
  async (_case, error, replaced, failure) => {
    const {
      runtime,
      sessions: [before, after],
      restart,
      order,
    } = recordedRuntime("sdk-fixed", "sdk-fixed");
    if (!before || !after) throw new Error("Incomplete recording");
    before.tokenReplaced.mockResolvedValue(replaced);
    const port = await connect(runtime);
    const first = port.send({ prompt: "Read this" });
    await port.waitForSend(before, first);
    before.begin("first");
    before.event("session.error", { message: REFUSED, ...error });
    expect(await port.response(first)).toMatchObject({ payload: { outcome: "failed" } });
    expect(port.events()).toContainEqual(
      expect.objectContaining({ type: "turn.finished", failure }),
    );
    expect(before.tokenReplaced).toHaveBeenCalledTimes(failure === REPLACED || !replaced ? 1 : 0);
    expect(before.send).toHaveBeenCalledOnce();
    expect(restart).not.toHaveBeenCalled();

    const next = port.send({ prompt: "Again" });
    await port.waitForSend(after, next);
    expect(order).toEqual(["create", "released sdk-fixed", "resume sdk-fixed"]);
    after.begin("second");
    after.finish("second");
    expect(await port.response(next)).toMatchObject({ payload: { outcome: "completed" } });
  },
);

it("keeps model and effort on a warm session, and tells the thread when the SDK history is missing", async () => {
  const {
    runtime,
    sessions: [first],
  } = recordedRuntime("previous");
  if (!first) throw new Error("Incomplete recording");
  const port = await connect(runtime);
  const ask = async (turnId: string, message: Parameters<typeof port.send>[0]) => {
    const id = port.send(message);
    await port.waitForSend(first, id, Number(turnId));
    expect(first.send).toHaveBeenCalledTimes(Number(turnId));
    first.begin(turnId);
    first.finish(turnId);
    expect(await port.response(id)).toMatchObject({ payload: { outcome: "completed" } });
  };
  await ask("1", { prompt: "One", model: "one", reasoningEffort: "medium" });
  await ask("2", { prompt: "Two", model: "two", reasoningEffort: "low" });
  await ask("3", { prompt: "Three", reasoningEffort: "high" });
  expect(first.setModel.mock.calls).toEqual([
    ["two", "low"],
    ["two", "high"],
  ]);
  await port.host.stop();
  const nextRuntime = recordedRuntime("unavailable", "replacement");
  const replacement = nextRuntime.sessions[1];
  if (!replacement) throw new Error("Incomplete recording");
  nextRuntime.open.mockRejectedValueOnce(new Error("Session not found: previous"));
  const nextPort = await connect(nextRuntime.runtime, port.threadId);
  const id = nextPort.send({ prompt: "Continue despite the lost history" });
  await nextPort.waitForSend(replacement, id);
  expect(replacement.send).toHaveBeenCalledOnce();
  expect(
    nextRuntime.open.mock.calls.map(([, options]) => [
      options.resumeId,
      options.model,
      options.reasoningEffort,
    ]),
  ).toEqual([
    ["previous", "two", "high"],
    [undefined, "two", "high"],
  ]);
  replacement.begin("fresh");
  replacement.finish("fresh");
  expect(await nextPort.response(id)).toMatchObject({ payload: { outcome: "completed" } });
  expect(nextPort.events()).toContainEqual(
    expect.objectContaining({ type: "tool.started", name: "session.replaced" }),
  );
});

it("journals reasoning and intent as one Thinking mark and keeps their text out of the journal", async () => {
  const {
    runtime,
    sessions: [session],
  } = recordedRuntime("thinking");
  if (!session) throw new Error("Incomplete recording");
  const port = await connect(runtime);
  const id = port.send({ prompt: "Why?" });
  await port.waitForSend(session, id);
  expect(session.send).toHaveBeenCalledOnce();
  const secret = "reasoning-sentinel-7c1f";
  session.begin("turn");
  session.event("assistant.reasoning_delta", { reasoningId: "r", deltaContent: `${secret} one` });
  session.event("assistant.intent", { intent: `${secret} intent` });
  session.event("assistant.reasoning_delta", { reasoningId: "r", deltaContent: `${secret} two` });
  session.event("assistant.reasoning", { reasoningId: "r", content: `${secret} whole` });
  session.event("assistant.message_start", { messageId: "reply" });
  session.event("assistant.message_delta", { messageId: "reply", deltaContent: "Because." });
  session.finish("turn");
  expect(await port.response(id)).toMatchObject({ payload: { outcome: "completed" } });
  const journal = database
    .prepare("SELECT payload FROM thread_engine_journal")
    .all()
    .map(({ payload }) => String(payload))
    .join("\n");
  expect(journal).toContain("Because.");
  expect(journal).not.toContain(secret);
  expect(JSON.stringify(port.output)).not.toContain(secret);
  expect(port.events().filter(({ type }) => type === "assistant.thinking")).toHaveLength(1);
});

it("returns the new thread's summary from thread.start", async () => {
  const { runtime } = recordedRuntime();
  const port = await connect(runtime, undefined, undefined, undefined, false);
  const started = await port.response(
    port.dispatch("thread.start", {
      scope: "program",
      title: "Why did it stop?",
      startedOn: "upstream",
    }),
  );
  if (started.type !== "thread.started") throw new Error("Thread did not start");
  expect(started.payload.thread).toEqual({
    id: started.payload.threadId,
    thread: {
      scope: "program",
      title: "Why did it stop?",
      startedOn: "upstream",
      landsIn: { target: "asking" },
    },
    status: "Open",
    sequence: 1,
    updatedAt: expect.any(Number),
    activeAt: expect.any(Number),
    settledAt: null,
    unread: false,
  });
});

it("stops a turn whose stop arrives right behind its send, before Copilot is asked", async () => {
  const { runtime, open } = recordedRuntime("unused");
  const port = await connect(runtime);
  const sent = port.send({ prompt: "Why?" });
  const stopped = port.stop();
  expect(await port.response(stopped)).toMatchObject({ type: "thread.stopped" });
  expect(await port.response(sent)).toMatchObject({ payload: { outcome: "stopped" } });
  expect(port.events().filter(({ type }) => type.startsWith("turn."))).toEqual([
    expect.objectContaining({ type: "turn.started" }),
    expect.objectContaining({ type: "turn.finished", outcome: "stopped", reason: "operator" }),
  ]);
  expect(open).not.toHaveBeenCalled();
});

it("records an unconfirmed Fusion switch once and resumes with desired settings after a failed switch", async () => {
  const {
    runtime,
    sessions: [first, second],
    open,
  } = recordedRuntime("auto", "auto");
  if (!first || !second) throw new Error("Incomplete recording");
  first.setModel.mockResolvedValueOnce("not known");
  first.setModel.mockRejectedValueOnce(new Error("Model switch failed."));
  const port = await connect(runtime);
  const ask = async (
    prompt: string,
    session: RecordedSession,
    count: number,
    fusionTier?: "standard",
  ) => {
    const id = port.send({ prompt, ...(fusionTier ? { fusionTier } : {}) });
    await port.waitForSend(session, id, count);
    expect(session.send).toHaveBeenCalledTimes(count);
    session.begin(prompt);
    session.finish(prompt);
    expect(await port.response(id)).toMatchObject({ payload: { outcome: "completed" } });
  };
  await ask("first", first, 1);
  await ask("tier", first, 2, "standard");
  await ask("unchanged", first, 3);
  expect(first.setModel.mock.calls).toEqual([["auto", undefined, "standard"]]);
  expect(port.events()).toContainEqual(
    expect.objectContaining({ type: "tool.finished", result: { fusionTier: "not known" } }),
  );

  const failure = await port.response(
    port.send({ prompt: "Switch", model: "picked", reasoningEffort: "high" }),
  );
  expect(failure).toMatchObject({ payload: { outcome: "failed" } });
  await ask("resumed", second, 1);
  expect(first.setModel.mock.calls).toEqual([
    ["auto", undefined, "standard"],
    ["picked", "high"],
  ]);
  expect(open.mock.calls[1]?.[1]).toMatchObject({
    model: "picked",
    reasoningEffort: "high",
    resumeId: "auto",
  });
});

it("resolves Fusion tier availability before journaling, and restores the tier on reopen", async () => {
  const {
    runtime,
    sessions: [session],
    open,
  } = recordedRuntime("fusion-tier");
  if (!session) throw new Error("Missing session");
  const standard = { tier: "standard", name: "Standard", enabled: true, visible: true } as const;
  const high = { tier: "high", name: "High", enabled: true, visible: true } as const;
  const max = { tier: "max", name: "Max", enabled: true, visible: true } as const;
  let tiers: FusionTiers | undefined;
  const port = await connect(
    runtime,
    undefined,
    undefined,
    undefined,
    true,
    false,
    undefined,
    () => tiers,
  );
  const ask = async (message: Parameters<typeof port.send>[0], count: number) => {
    const send = port.send(message);
    await port.waitForSend(session, send, count);
    session.begin(String(count));
    session.finish(String(count));
    await expect(port.response(send)).resolves.toMatchObject({ payload: { outcome: "completed" } });
  };
  await ask({ prompt: "Send before catalog", reasoningEffort: "low" }, 1);
  expect(open.mock.calls[0]?.[1]).toMatchObject({ model: "auto", fusionTier: "high" });
  expect(open.mock.calls[0]?.[1]).not.toHaveProperty("reasoningEffort");
  tiers = [standard, high, max];
  await ask({ prompt: "Named", model: "picked", reasoningEffort: "high", fusionTier: "max" }, 2);
  await ask({ prompt: "Standard", model: "auto", fusionTier: "standard" }, 3);
  await ask({ prompt: "Keep Standard" }, 4);
  await ask({ prompt: "High", model: "auto", fusionTier: "high" }, 5);
  await ask({ prompt: "Max", model: "auto", fusionTier: "max" }, 6);
  await ask({ prompt: "High again", model: "auto", fusionTier: "high" }, 7);
  tiers = [standard, { ...high, enabled: false }, max];
  await ask({ prompt: "Only Standard below High" }, 8);
  tiers = [max];
  await ask({ prompt: "Plain Auto when only Max may run" }, 9);
  expect(session.setModel.mock.calls).toEqual([
    ["picked", "high"],
    ["auto", undefined, "standard"],
    ["auto", undefined, "high"],
    ["auto", undefined, "max"],
    ["auto", undefined, "high"],
    ["auto", undefined, "standard"],
    ["auto", undefined],
  ]);
  expect(
    port
      .events()
      .flatMap((event) =>
        event.type === "message.sent"
          ? [[event.message.model, event.message.reasoningEffort, event.message.fusionTier]]
          : [],
      ),
  ).toEqual([
    ["auto", undefined, "high"],
    ["picked", "high", undefined],
    ["auto", undefined, "standard"],
    ["auto", undefined, "standard"],
    ["auto", undefined, "high"],
    ["auto", undefined, "max"],
    ["auto", undefined, "high"],
    ["auto", undefined, "standard"],
    ["auto", undefined, undefined],
  ]);
  await port.host.stop();

  const reopened = recordedRuntime("fusion-tier");
  const next = reopened.sessions[0];
  if (!next) throw new Error("Missing resumed session");
  const warm = await connect(reopened.runtime, port.threadId);
  const send = warm.send({ prompt: "Migrate Auto without a tier" });
  await warm.waitForSend(next, send);
  expect(reopened.open.mock.calls[0]?.[1]).toMatchObject({
    resumeId: "fusion-tier",
    model: "auto",
    fusionTier: "high",
  });
  next.begin("resumed");
  next.finish("resumed");
  await expect(warm.response(send)).resolves.toMatchObject({ payload: { outcome: "completed" } });
});

function savedFixtureSweep(releaseObject = "password: readable fixture-copilot-value") {
  const input = appStyle(mixedFixtureInput());
  const now = input.context.clock.now().getTime();
  const fleet = watchFleet(input.context);
  const owner = "fixture-sweeper";
  const fence = createLeaseStore(database).acquire(fleet, owner, 60_000, now);
  if (fence === undefined) throw new Error("No sweep lease");
  const releaseRecords = input.releaseRecords.map((record) =>
    record.source === "github-releases" ? { ...record, object: releaseObject } : record,
  );
  const view = projectWatch(input);
  createSnapshotStore(database).writeSnapshot(
    { fleet, owner, fence },
    {
      facts: input.facts,
      cache: { ...emptyCache(), releases: { ...input.releases, records: releaseRecords } },
      reads: input.reads,
    },
    view,
    now,
  );
  const watch = new WatchRoutes({
    db: () => database,
    fleet,
    ctx: input.context,
    appData: input.appData,
    exec: {
      runJSON: vi.fn(() => {
        throw new Error("Unexpected forge read");
      }),
      runText: vi.fn(() => {
        throw new Error("Unexpected forge read");
      }),
    },
    onError: (error) => {
      throw error;
    },
  });
  return { watch, view };
}

it("lets an Asking turn read journal-redacted SPI evidence using each host-known credential source", async () => {
  const env = {
    COPILOT_GITHUB_TOKEN: "fixture-copilot-env",
    GH_TOKEN: "fixture-gh-env",
    GITHUB_TOKEN: "fixture-github-env",
    GITLAB_TOKEN: "fixture-glab-value",
    GLAB_TOKEN: "fixture-glab-env",
    GITLAB_ACCESS_TOKEN: "fixture-gitlab-access",
  };
  const known = [...Object.values(env), "fixture-copilot-value", "fixture-signin-value"];
  const { watch, view } = savedFixtureSweep(known.join(" "));
  const {
    runtime,
    sessions: [session],
    open,
  } = recordedRuntime("spi-read");
  if (!session) throw new Error("Incomplete recording");
  const port = await connect(runtime, undefined, watch.savedSweep, env);
  remember("fixture-signin-value");
  const id = port.send({
    prompt: "Question",
    attachments: [{ name: "context:releases", content: '{"token":"fake-short"}' }],
  });
  await port.waitForSend(session, id);
  expect(session.send).toHaveBeenCalledOnce();
  session.begin("spi-read-turn");
  const config = open.mock.calls[0]?.[1];
  const tool = config?.tools?.find(({ name }) => name === "spi_evidence");
  const handler = tool?.handler;
  if (!config || !tool || !handler) throw new Error("SPI evidence was not offered");
  expect(config.systemMessage).toMatchObject({
    content: expect.stringContaining("- spi_evidence: "),
  });
  expect(session.send).toHaveBeenCalledWith({
    prompt: 'context:releases\n{"token":"[redacted]"}\n\nQuestion',
  });
  expect(tool.skipPermission).toBe(false);
  const readEvidence = async (path: string) => {
    const args = { path };
    const invocation = {
      sessionId: session.id,
      toolCallId: path,
      toolName: tool.name,
      arguments: args,
    };
    await expect(
      config.onPermissionRequest(
        { kind: "custom-tool", toolName: tool.name, toolDescription: "Evidence", args },
        invocation,
      ),
    ).resolves.toEqual({ kind: "approve-once" });
    return JSON.parse(String(await handler(args, invocation)));
  };
  expect(await readEvidence("/releases/lines")).toMatchObject({
    sweptAt: view.sweptAt,
    reads: expect.arrayContaining([
      expect.objectContaining({
        collector: "releases",
        source: "github-releases",
        object: known.map(() => "[redacted]").join(" "),
      }),
    ]),
  });
  expect(await readEvidence("/services/2/home/stations/0")).toMatchObject({
    reads: expect.arrayContaining([expect.objectContaining({ collector: "github" })]),
  });
  session.finish("spi-read-turn");
  await expect(port.response(id)).resolves.toMatchObject({ payload: { outcome: "completed" } });
});

it("lets Asking use SPI read tools only through the permission request handler", async () => {
  const {
    runtime,
    sessions: [session],
    open,
  } = recordedRuntime("spi-change");
  if (!session) throw new Error("Incomplete recording");
  const port = await connect(runtime);
  const id = port.send({ prompt: "Question" });
  await port.waitForSend(session, id);
  expect(session.send).toHaveBeenCalledOnce();
  session.begin("spi-change-turn");
  const config = open.mock.calls[0]?.[1];
  if (!config?.onPermissionDenied) throw new Error("Missing sandbox denial observer");
  const invocation = { sessionId: session.id };
  await expect(
    config.onPermissionRequest(
      {
        kind: "custom-tool",
        toolName: "merge_pr",
        toolDescription: "Merge a pull request",
        skipPermission: true,
      },
      invocation,
    ),
  ).resolves.toEqual({ kind: "reject" });
  const spiRead = {
    kind: "custom-tool",
    toolName: "spi_brief",
    toolDescription: "Read Today",
  } as const;
  await expect(config.onPermissionRequest(spiRead, invocation)).resolves.toEqual({
    kind: "approve-once",
  });
  await expect(config.onPermissionDenied(spiRead, invocation)).resolves.toEqual({ kind: "reject" });
  session.finish("spi-change-turn");
  await port.response(id);
  expect(port.events().filter(({ type }) => type === "approval.resolved")).toMatchObject([
    { approved: false },
    { approved: true },
    { approved: false },
  ]);
});

function barrier() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it("denies and journals Asking permissions and redacts named model and journal fields", async () => {
  const {
    runtime,
    sessions: [session],
    open,
  } = recordedRuntime("permissions");
  if (!session) throw new Error("Incomplete recording");
  const port = await connect(runtime);
  const id = port.send({ prompt: "Question" });
  await port.waitForSend(session, id);
  expect(session.send).toHaveBeenCalledOnce();
  session.begin("permission-turn");
  const config = open.mock.calls[0]?.[1];
  if (!config?.onPermissionDenied) throw new Error("Missing sandbox denial observer");
  const invoke = { sessionId: session.id };
  expect(
    await config.onPermissionDenied(
      {
        kind: "shell",
        fullCommandText: "echo fixture-copilot-value",
        commands: [],
        hasWriteFileRedirection: false,
        intention: "Test",
        possiblePaths: [],
        possibleUrls: [],
        canOfferSessionApproval: false,
      },
      invoke,
    ),
  ).toEqual({ kind: "reject" });
  expect(
    await config.onPermissionRequest(
      {
        kind: "write",
        canOfferSessionApproval: false,
        diff: "",
        fileName: "fixture-glab-value",
        intention: "Test",
      },
      invoke,
    ),
  ).toEqual({ kind: "reject" });
  const hook = await config.hooks?.onPostToolUse?.(
    {
      workingDirectory: root,
      sessionId: session.id,
      timestamp: new Date(),
      toolName: "view",
      toolArgs: { unused: "fixture-copilot-value" },
      toolResult: {
        resultType: "success",
        textResultForLlm: "password: readable fixture-copilot-value",
      },
    },
    invoke,
  );
  expect(hook).toEqual({
    modifiedResult: { resultType: "success", textResultForLlm: "password: readable [redacted]" },
  });
  // A malformed SDK result makes the redactor throw. The hook must still replace it.
  await expect(
    Promise.resolve().then(() =>
      config.hooks?.onPostToolUse?.(
        {
          workingDirectory: root,
          sessionId: session.id,
          timestamp: new Date(),
          toolName: "view",
          toolArgs: {},
          toolResult: {
            resultType: "success",
            textResultForLlm: "password: readable fixture-copilot-value",
            error: {} as unknown as string,
          },
        },
        invoke,
      ),
    ),
  ).resolves.toEqual({
    modifiedResult: { resultType: "failure", textResultForLlm: "Tool result withheld." },
  });
  session.event("tool.execution_start", {
    toolName: "view",
    toolCallId: "view",
    turnId: "permission-turn",
    arguments: { secret: "fixture-copilot-value" },
    model: "do-not-journal",
  });
  session.event("tool.execution_complete", {
    toolCallId: "view",
    turnId: "permission-turn",
    success: true,
    result: { content: "password: demo", detailedContent: "password: demo fixture-glab-value" },
    model: "do-not-journal",
  });
  session.finish("permission-turn");
  await port.response(id);
  const events = port.events();
  expect(events.filter(({ type }) => type === "approval.resolved")).toMatchObject([
    { approved: false },
    { approved: false },
  ]);
  expect(events.filter(({ type }) => type === "tool.finished")).toMatchObject([
    { result: "password: [redacted]" },
  ]);
  expect(JSON.stringify(events)).not.toMatch(
    /fixture-copilot-value|fixture-glab-value|do-not-journal/,
  );
});

it("routes one edit approval to only its thread turn", async () => {
  const {
    runtime,
    sessions: [session],
    open,
  } = recordedRuntime("approval-route");
  if (!session) throw new Error("Incomplete recording");
  const port = await connect(runtime, undefined, undefined, undefined, true, true, "supervised");
  const send = port.send({ prompt: "Edit" });
  await port.waitForSend(session, send);
  expect(session.send).toHaveBeenCalledOnce();
  session.begin("approval-route-turn");
  const config = open.mock.calls[0]?.[1];
  if (!config) throw new Error("Missing thread config");
  const permission = config.onPermissionRequest(
    {
      kind: "write",
      canOfferSessionApproval: false,
      diff: "--- a/src.ts\n+++ b/src.ts\n@@\n-old\n+new",
      fileName: join(root, "worktree", "src.ts"),
      intention: "Edit",
    },
    { sessionId: session.id },
  );
  await port.waitForEvent(
    (event) =>
      event.type === "approval.requested" &&
      event.path === join(root, "worktree", "src.ts") &&
      Boolean(event.diff?.includes("+new")),
    "approval.requested event",
  );
  const request = port
    .events()
    .find((event) => event.type === "approval.requested" && event.kind === "write");
  if (request?.type !== "approval.requested") throw new Error("Missing approval");
  const wrong = port.dispatch("thread.approval", {
    threadId: `${port.threadId}-other`,
    turnId: request.turnId,
    approvalId: request.approvalId,
    approved: true,
  });
  await expect(port.response(wrong)).resolves.toMatchObject({
    type: "thread.approval.result",
    payload: { decided: false },
  });

  const decision = port.dispatch("thread.approval", {
    threadId: port.threadId,
    turnId: request.turnId,
    approvalId: request.approvalId,
    approved: true,
  });
  await expect(port.response(decision)).resolves.toMatchObject({
    type: "thread.approval.result",
    payload: { decided: true },
  });
  await expect(permission).resolves.toEqual({ kind: "approve-once" });
  session.finish("approval-route-turn");
  await port.response(send);
  expect(port.events()).toContainEqual(
    expect.objectContaining({
      type: "approval.resolved",
      approvalId: request.approvalId,
      approved: true,
    }),
  );
});

it("auto-accepts an edit in the thread's persisted access mode", async () => {
  const {
    runtime,
    sessions: [session],
    open,
  } = recordedRuntime("auto-edit");
  if (!session) throw new Error("Incomplete recording");
  const port = await connect(
    runtime,
    undefined,
    undefined,
    undefined,
    true,
    true,
    "auto-accept-edits",
  );
  const send = port.send({ prompt: "Edit" });
  await port.waitForSend(session, send);
  expect(session.send).toHaveBeenCalledOnce();
  session.begin("auto-edit-turn");
  const config = open.mock.calls[0]?.[1];
  if (!config) throw new Error("Missing thread config");
  const permission = config.onPermissionRequest(
    {
      kind: "write",
      canOfferSessionApproval: false,
      diff: "+new",
      fileName: join(root, "worktree", "src.ts"),
      intention: "Edit",
    },
    { sessionId: session.id },
  );
  await port.waitForEvent(
    (event) => event.type === "approval.requested" && event.kind === "write",
    "approval.requested event",
  );
  await port.waitForEvent(
    (event) => event.type === "approval.resolved" && event.approved === true,
    "approval.resolved event",
  );
  expect(port.events()).toContainEqual(
    expect.objectContaining({
      type: "approval.resolved",
      approved: true,
    }),
  );
  await expect(permission).resolves.toEqual({ kind: "approve-once" });
  session.finish("auto-edit-turn");
  await port.response(send);
});

function askingFiles() {
  const managed = join(root, "ManagedRepos");
  const clone = join(managed, "CloneCheckout");
  const tempPath = join(root, "scratch");
  const outsideDir = join(managed, "CloneCheckoutOutside");
  for (const directory of [clone, tempPath, outsideDir]) mkdirSync(directory, { recursive: true });
  const file = join(clone, "ReadMe.md");
  const outside = join(outsideDir, "OutsideReadme.md");
  writeFileSync(file, "Public");
  writeFileSync(outside, "Outside");
  writeFileSync(join(tempPath, "scratch.txt"), "Scratch");
  const requestApproval = vi.fn(async (_request, allowed: boolean | undefined) => allowed === true);
  const events = {
    requestApproval,
    delta() {},
    thinking() {},
    toolStarted() {},
    toolFinished() {},
  };
  function read(path: string, resolvedPath?: string, clonePath = clone) {
    return askingPermission({ clonePath, tempPath }, () => events)(
      {
        kind: "read",
        intention: "read",
        path,
        ...(resolvedPath === undefined ? {} : { resolvedPath }),
      },
      { sessionId: "sdk" },
    );
  }
  return { clone, file, managed, outside, outsideDir, read, tempPath };
}

it("approves an inside read with a matching attested path", async () => {
  const { file, read } = askingFiles();
  await expect(read("ReadMe.md", file)).resolves.toEqual({ kind: "approve-once" });
});

it("approves an inside read with a case variant on a case-insensitive disk", async ({ skip }) => {
  const { file, read } = askingFiles();
  const variant = join(root, "managedrepos", "clonecheckout", "readme.md");
  if (!existsSync(variant)) skip("The fixture volume is case-sensitive");
  expect(realpathSync.native(variant)).toBe(realpathSync.native(file));
  await expect(read(variant, file)).resolves.toEqual({ kind: "approve-once" });
});

it("approves an attested case variant of the same inside file", async ({ skip }) => {
  const { file, read } = askingFiles();
  const variant = join(root, "managedrepos", "clonecheckout", "readme.md");
  if (!existsSync(variant)) skip("The fixture volume is case-sensitive");
  await expect(read(file, variant)).resolves.toEqual({ kind: "approve-once" });
});

it("refuses a read that walks out of the clone with ..", async () => {
  const { clone, outside, read } = askingFiles();
  const traversal = ["..", "CloneCheckoutOutside", "OutsideReadme.md"].join(sep);
  expect(realpathSync.native(`${clone}${sep}${traversal}`)).toBe(outside);
  await expect(read(traversal)).resolves.toEqual({ kind: "reject" });
});

it("refuses a read through a symlink inside the clone that points outside", async () => {
  const { clone, outsideDir, read } = askingFiles();
  symlinkSync(outsideDir, join(clone, "linked"), "junction");
  await expect(read(join("linked", "OutsideReadme.md"))).resolves.toEqual({ kind: "reject" });
});

it("refuses a read whose .. follows a symlink outside the clone on POSIX", async ({ skip }) => {
  if (process.platform === "win32") skip("Win32 normalizes .. before traversing the path");
  const { clone, outsideDir, read } = askingFiles();
  const child = join(outsideDir, "child");
  mkdirSync(child);
  writeFileSync(join(outsideDir, "ReadMe.md"), "Outside");
  symlinkSync(child, join(clone, "linked"), "dir");
  const traversal = ["linked", "..", "ReadMe.md"].join(sep);
  expect(realpathSync.native(`${clone}${sep}${traversal}`)).toBe(join(outsideDir, "ReadMe.md"));
  await expect(read(traversal)).resolves.toEqual({ kind: "reject" });
});

it.skipIf(process.platform === "win32").each([
  { label: "absolute", relative: false, depth: 2, target: "secret.txt" },
  { label: "relative", relative: true, depth: 2, target: "secret.txt" },
  { label: "absolute into scratch", relative: false, depth: 3, target: "scratch.txt" },
])("refuses a $label read when symlink traversal and lexical resolution disagree", async (row) => {
  const { clone, managed, read, tempPath } = askingFiles();
  const tail = row.target === "scratch.txt" ? ["scratch", row.target] : [row.target];
  const physical = join(clone, "inside", ...tail);
  const lexical =
    row.target === "scratch.txt" ? join(tempPath, row.target) : join(managed, row.target);
  const linked = join(clone, "inside", ...Array.from({ length: row.depth }, () => "child"));
  mkdirSync(linked, { recursive: true });
  mkdirSync(dirname(physical), { recursive: true });
  symlinkSync(linked, join(clone, "linked"), "dir");
  writeFileSync(physical, "Inside");
  writeFileSync(lexical, "Outside");
  const traversal = ["linked", ...Array.from({ length: row.depth }, () => ".."), ...tail].join(sep);
  const absolute = `${clone}${sep}${traversal}`;
  expect(realpathSync.native(absolute)).toBe(physical);
  expect(realpathSync.native(join(clone, traversal))).toBe(lexical);
  await expect(read(row.relative ? traversal : absolute)).resolves.toEqual({ kind: "reject" });
});

it("approves an inside read when a parent of the clone is symlinked", async () => {
  const { file, managed, read } = askingFiles();
  const alias = join(root, "alias");
  symlinkSync(managed, alias, "junction");
  const throughAlias = join(alias, "CloneCheckout");
  await expect(read(file, join(throughAlias, "ReadMe.md"), throughAlias)).resolves.toEqual({
    kind: "approve-once",
  });
});

it("refuses a missing requested path", async () => {
  const { read } = askingFiles();
  await expect(read("Missing.md")).resolves.toEqual({ kind: "reject" });
});

it("refuses a missing attested path", async () => {
  const { clone, file, read } = askingFiles();
  await expect(read(file, join(clone, "Missing.md"))).resolves.toEqual({ kind: "reject" });
});

it("refuses an attested resolvedPath outside the clone", async () => {
  const { file, outside, read } = askingFiles();
  await expect(read(file, outside)).resolves.toEqual({ kind: "reject" });
});

it("refuses an attested resolvedPath that names a different file inside the clone", async () => {
  const { clone, file, read } = askingFiles();
  const other = join(clone, "Other.md");
  writeFileSync(other, "Different file");
  await expect(read(file, other)).resolves.toEqual({ kind: "reject" });
});

it("refuses a read in sandbox scratch space outside the clone", async () => {
  const { read, tempPath } = askingFiles();
  await expect(read(join(tempPath, "scratch.txt"))).resolves.toEqual({ kind: "reject" });
});

function shortName(path: string, alias: string): string {
  execFileSync("fsutil.exe", ["file", "setshortname", path, alias]);
  const short = join(dirname(path), alias);
  expect(realpathSync.native(short)).toBe(realpathSync.native(path));
  return short;
}

it("refuses a Windows rooted read without a drive", async ({ skip }) => {
  if (process.platform !== "win32") skip("A Windows drive root is required");
  const { read } = askingFiles();
  const clone = mkdtempSync(join(process.cwd(), ".asking-drive-"));
  try {
    const file = join(clone, "ReadMe.md");
    writeFileSync(file, "Inside");
    const driveLess = file.slice(2);
    expect(realpathSync.native(driveLess)).toBe(realpathSync.native(file));
    await expect(read(driveLess, undefined, clone)).resolves.toEqual({ kind: "reject" });
  } finally {
    rmSync(clone, { recursive: true, force: true });
  }
});

it("approves a Windows 8.3 spelling of an inside path", async ({ skip }) => {
  if (process.platform !== "win32") skip("Windows NTFS 8.3 names are required");
  const { clone, file, read } = askingFiles();
  const alias = join(shortName(clone, "CLONEC~9"), "ReadMe.md");
  await expect(read(alias, file)).resolves.toEqual({ kind: "approve-once" });
});

it("refuses a Windows 8.3 spelling of an outside path", async ({ skip }) => {
  if (process.platform !== "win32") skip("Windows NTFS 8.3 names are required");
  const { clone, outside, outsideDir, read } = askingFiles();
  shortName(outside, "OUTSID~9.MD");
  symlinkSync(outsideDir, join(clone, "linked"), "junction");
  const alias = join(clone, "linked", "OUTSID~9.MD");
  expect(realpathSync.native(alias)).toBe(realpathSync.native(outside));
  await expect(read(alias)).resolves.toEqual({ kind: "reject" });
});

it("gives the thread journal one writer and releases the lock on shutdown", async () => {
  const { runtime } = recordedRuntime();
  const options = dependencies(runtime);
  const first = openThreadHost(options);
  const other = new DatabaseSync(storePath);
  const id = first.engine.create({ scope: "program" });
  const pendingId = "99999999-9999-4999-8999-999999999999";
  const pendingSession = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const pendingTemp = join(root, "thread-temp", pendingId);
  const pendingSessionPath = join(
    root,
    "thread-runtime",
    "copilot",
    "session-state",
    pendingSession,
  );
  mkdirSync(pendingTemp, { recursive: true });
  mkdirSync(pendingSessionPath, { recursive: true });
  database
    .prepare("INSERT INTO thread_pending_cleanup VALUES (?, ?)")
    .run(pendingId, pendingSession);
  try {
    expect(() => openThreadHost({ ...options, db: other })).toThrow(/locked/iu);
    await setTimeout(100);
    expect(existsSync(pendingTemp)).toBe(true);
    expect(existsSync(pendingSessionPath)).toBe(true);
    expect(database.prepare("SELECT thread_id FROM thread_pending_cleanup").all()).toEqual([
      { thread_id: pendingId },
    ]);
    await first.stop();
    const reopened = openThreadHost({ ...options, db: other });
    expect(reopened.engine.list().map(({ id }) => id)).toEqual([id]);
    await reopened.stop();
  } finally {
    await first.stop();
    other.close();
  }
});

it("packs a row's chip from the saved sweep, says why it refuses one, and keeps the row a thread started from", async () => {
  const { runtime } = recordedRuntime();
  const unsaved = await connect(runtime);
  await expect(
    unsaved.response(unsaved.dispatch("thread.chip", { id: "anything" })),
  ).resolves.toMatchObject({
    type: "thread.chip.result",
    payload: { ok: false, id: "anything", reason: "No sweep has been saved." },
  });
  await unsaved.host.stop();

  const { watch, view } = savedFixtureSweep();
  const port = await connect(runtime, undefined, watch.savedSweep);
  const member = todayMembers(view.briefing)[0]?.member;
  if (!member) throw new Error("Fixture has no Today member");
  const packed = await port.response(port.dispatch("thread.chip", { id: member.id }));
  if (packed.type !== "thread.chip.result" || !packed.payload.ok)
    throw new Error(`Chip refused: ${JSON.stringify(packed.payload)}`);
  expect(packed.payload).toMatchObject({
    id: member.id,
    sweptAt: view.sweptAt,
    attachment: { name: `context:${member.id}` },
  });
  expect(JSON.parse(packed.payload.attachment.content)).toMatchObject({
    id: member.id,
    sweptAt: view.sweptAt,
  });
  await expect(
    port.response(port.dispatch("thread.chip", { id: `finding:${port.threadId}` })),
  ).resolves.toMatchObject({
    payload: { ok: false, reason: "The thread has no finished answer to carry." },
  });

  const started = await port.response(
    port.dispatch("thread.start", { scope: "program", title: "Why", subject: member.id }),
  );
  if (started.type !== "thread.started") throw new Error("Thread did not start");
  const listed = await port.response(port.dispatch("threads.list", {}));
  if (listed.type !== "threads.result") throw new Error("Threads were not listed");
  expect(listed.payload.threads).toContainEqual(
    expect.objectContaining({
      id: started.payload.threadId,
      thread: expect.objectContaining({
        scope: "program",
        title: "Why",
        subject: member.id,
      }),
    }),
  );
});

it.each([
  "an idle loss",
  "a failed preflight",
  "a preflight contradiction",
  "three failed re-proves",
] as const)("publishes the next sandbox recovery step after %s", async (failure) => {
  const { runtime, sessions, open } = recordedRuntime(
    "first-sdk",
    "reconnected-sdk",
    "reopened-sdk",
  );
  const [first, reconnected, reopened] = sessions;
  if (!first || !reconnected || !reopened) throw new Error("Incomplete recording");
  const port = await connect(runtime, undefined, undefined, undefined, true, true);
  const run = async (session: RecordedSession, count = 1) => {
    const request = port.send({ prompt: "Ask" });
    await port.waitForSend(session, request, count);
    const turn = `${session.id}-${count}`;
    session.begin(turn);
    session.finish(turn);
    expect(await port.response(request)).toMatchObject({ payload: { outcome: "completed" } });
  };
  await run(first);
  const options = open.mock.calls[0]?.[1];
  const recovery = failure === "a failed preflight" ? "next-send" : "reopen";
  let cause: string;
  if (failure === "an idle loss") {
    cause = "The sandbox policy revision changed.";
    options?.onSandboxLost?.({ cause, recovery });
  } else if (failure === "a failed preflight") {
    cause = "The sandbox preflight failed.";
    options?.onSandboxRetryFailed?.({ kind: "not-confined", reason: "preflight-failed" }, recovery);
  } else {
    if (failure === "three failed re-proves" && options?.sandboxRetry)
      options.sandboxRetry.failures = 3;
    cause =
      failure === "three failed re-proves"
        ? "Three attempts to check confinement failed."
        : "The sandbox preflight did not block an outside read.";
    options?.onSandboxRetryFailed?.(
      { kind: "not-confined", reason: "sandbox-not-attested", detail: cause },
      recovery,
    );
  }
  const notice = await port.waitForEvent((event) => event.type === "thread.sandbox");
  expect(notice).toMatchObject({ message: expect.stringContaining(cause) });
  expect(notice).toMatchObject({
    message: expect.stringMatching(recovery === "reopen" ? /reopen this thread/i : /next send/i),
  });
  expect(first.send).toHaveBeenCalledOnce();

  await port.response(
    port.dispatch("thread.seen", { threadId: port.threadId, sequence: notice.sequence }),
  );
  await run(first, 2);
  expect(open).toHaveBeenCalledOnce();
  first.connected = false;
  await run(reconnected);
  expect(open.mock.calls[1]?.[1]).toMatchObject({ resumeId: first.id });
  expect(open.mock.calls[1]?.[1].skipSandboxProof).toBe(recovery === "reopen" ? true : undefined);
  expect(open.mock.calls[1]?.[1].sandboxRetry).toBe(options?.sandboxRetry);

  if (recovery === "next-send") return;
  await port.response(
    port.dispatch("thread.seen", {
      threadId: port.threadId,
      sequence: notice.sequence,
      opened: true,
    }),
  );
  await run(reopened);
  expect(open.mock.calls[2]?.[1].skipSandboxProof).toBeUndefined();
  expect(open.mock.calls[2]?.[1].resumeId).toBe(reconnected.id);
  expect(open.mock.calls[2]?.[1].sandboxRetry).toBe(options?.sandboxRetry);
  expect(open.mock.calls[2]?.[1].sandboxRetry?.failures).toBe(0);
});

it.each([
  [
    "a confined Windows session whose container lists the drive",
    {
      kind: "confined",
      backend: "process_container",
      deviations: ["drive-enumeration", "windows-ui"],
      listing: "visible",
    },
    true,
  ],
  [
    "a confined Windows session without the drive grant",
    { kind: "confined", backend: "process_container", deviations: [], listing: "hidden" },
    false,
  ],
  ["a confined macOS session", sandbox, false],
] as const)("reports what Copilot can see on each turn of %s", async (_name, state, shown) => {
  const { runtime, sessions } = recordedRuntime("first-sdk");
  const [first] = sessions;
  if (!first) throw new Error("Incomplete recording");
  first.sandboxState = state;
  first.send.mockImplementation(async () => ({ messageId: first.messageId, sandbox: state }));
  const port = await connect(runtime, undefined, undefined, undefined, true, true);
  for (const count of [1, 2]) {
    const request = port.send({ prompt: "Ask" });
    await port.waitForSend(first, request, count);
    first.begin(`turn-${count}`);
    first.finish(`turn-${count}`);
    expect(await port.response(request)).toMatchObject({ payload: { outcome: "completed" } });
  }
  const notices = port.events().filter((event) => event.type === "thread.sandbox");
  expect(notices).toEqual(
    shown
      ? [1, 2].map(() => expect.objectContaining({ message: DRIVE_VISIBLE, report: "confined" }))
      : [],
  );
});

it("keeps the sandbox recovery step when a failed re-prove is still disconnecting", async () => {
  const { runtime, sessions, open } = recordedRuntime("first-sdk", "reconnected-sdk");
  const [first, reconnected] = sessions;
  if (!first || !reconnected) throw new Error("Incomplete recording");
  first.sandboxRecovery = "next-send";
  first.sandboxState = { kind: "not-confined", reason: "preflight-failed" };
  const action = "Leave and reopen this thread to check confinement before the next send.";
  const failure = new Error(`The sandbox options update timed out. ${action}`, { cause: "reopen" });
  failure.name = "SandboxProofBlocked";
  first.send.mockImplementationOnce(async () => {
    first.sandboxFailure = failure;
    first.connected = false;
    return new Promise(() => {});
  });
  const port = await connect(runtime, undefined, undefined, undefined, true, true);
  expect(await port.response(port.send({ prompt: "Ask" }))).toMatchObject({
    payload: { outcome: "failed" },
  });
  expect(port.events()).toContainEqual(
    expect.objectContaining({ type: "turn.finished", failure: failure.message }),
  );
  expect(port.events().filter((event) => event.type === "thread.sandbox")).toHaveLength(0);

  const next = port.send({ prompt: "Ask again" });
  await port.waitForSend(reconnected, next);
  expect(open.mock.calls[1]?.[1].skipSandboxProof).toBe(true);
  reconnected.begin(reconnected.id);
  reconnected.finish(reconnected.id);
  expect(await port.response(next)).toMatchObject({ payload: { outcome: "completed" } });
});

it.each(["next-send", "reopen", "new-thread", "unsupported", "unsupported-windows"] as const)(
  "reports the first open's %s result at most once and applies it at reconnect",
  async (failure) => {
    const { runtime, sessions, open } = recordedRuntime("first-sdk", "reconnected-sdk");
    const [first, reconnected] = sessions;
    if (!first || !reconnected) throw new Error("Incomplete recording");
    first.sandboxRecovery =
      failure === "unsupported" || failure === "unsupported-windows" ? undefined : failure;
    const reasons = {
      "next-send": "preflight-failed",
      reopen: "write-not-blocked",
      "new-thread": "sandbox-not-attested",
      unsupported: "unsupported-host",
      "unsupported-windows": "unsupported-windows-host",
    } as const;
    first.sandboxState =
      failure === "unsupported-windows"
        ? {
            kind: "not-confined",
            reason: reasons[failure],
            detail: "ProcessContainer is unavailable",
          }
        : { kind: "not-confined", reason: reasons[failure] };
    if (failure === "unsupported-windows")
      first.send.mockImplementationOnce(async () => ({
        messageId: first.messageId,
        sandbox: first.sandboxState,
      }));
    if (failure === "next-send") {
      first.send.mockImplementationOnce(async () => {
        open.mock.calls[0]?.[1].onSandboxRetryFailed?.(
          { kind: "not-confined", reason: reasons[failure], detail: "The second proof failed." },
          "next-send",
        );
        return { messageId: first.messageId, sandbox: first.sandboxState };
      });
    }
    const port = await connect(runtime, undefined, undefined, undefined, true, true);
    const run = async (session: RecordedSession) => {
      const request = port.send({ prompt: "Ask" });
      await port.waitForSend(session, request);
      session.begin(session.id);
      session.finish(session.id);
      expect(await port.response(request)).toMatchObject({ payload: { outcome: "completed" } });
    };
    await run(first);
    const notices = port.events().filter((event) => event.type === "thread.sandbox");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.message).not.toMatch(/still/i);
    if (failure === "next-send") {
      expect(notices[0]?.message).toMatch(/second proof failed.*next send/i);
    } else if (failure === "unsupported-windows") {
      const message = expect.stringMatching(
        /Windows 11 24H2 build 26100\.9278.*ProcessContainer is unavailable/u,
      );
      expect(notices[0]?.message).toEqual(message);
      const record = port
        .events()
        .find((event) => event.type === "tool.started" && event.name === "sandbox.unavailable");
      expect(record).toBeDefined();
      expect(port.events()).toContainEqual(
        expect.objectContaining({
          type: "tool.finished",
          callId: record && "callId" in record ? record.callId : undefined,
          result: expect.objectContaining({ message, detail: "ProcessContainer is unavailable" }),
        }),
      );
    } else if (failure === "unsupported") {
      expect(notices[0]?.message).toMatch(/host does not support the Copilot sandbox/i);
      expect(notices[0]?.message).not.toMatch(/reopen/i);
    } else if (failure === "new-thread") {
      expect(notices[0]?.message).toMatch(/reopening this thread would fail.*start a new thread/i);
      expect(notices[0]?.message).not.toMatch(/leave and reopen/i);
    } else {
      expect(notices[0]?.message).toMatch(/leave and reopen/i);
    }
    first.connected = false;
    await run(reconnected);
    expect(open.mock.calls[1]?.[1].skipSandboxProof).toBe(
      failure === "reopen" || failure === "new-thread" ? true : undefined,
    );
  },
);

it.each(["next-send", "reopen", "new-thread"] as const)(
  "reports the %s result of a reopened session and applies it at reconnect",
  async (recovery) => {
    const { runtime, sessions, open } = recordedRuntime("first-sdk", "reopened-sdk", "next-sdk");
    const [first, reopened, next] = sessions;
    if (!first || !reopened || !next) throw new Error("Incomplete recording");
    reopened.sandboxRecovery = recovery;
    reopened.sandboxState = {
      kind: "not-confined",
      reason: {
        "next-send": "preflight-failed",
        reopen: "write-not-blocked",
        "new-thread": "sandbox-not-attested",
      }[recovery] as "preflight-failed" | "write-not-blocked" | "sandbox-not-attested",
    };
    const port = await connect(runtime, undefined, undefined, undefined, true, true);
    const run = async (session: RecordedSession) => {
      const request = port.send({ prompt: "Ask" });
      await port.waitForSend(session, request);
      session.begin(session.id);
      session.finish(session.id);
      expect(await port.response(request)).toMatchObject({ payload: { outcome: "completed" } });
    };
    await run(first);
    const options = open.mock.calls[0]?.[1];
    options?.onSandboxLost?.({ cause: "The policy revision changed.", recovery: "reopen" });
    const firstNotice = await port.waitForEvent((event) => event.type === "thread.sandbox");
    await port.response(
      port.dispatch("thread.seen", {
        threadId: port.threadId,
        sequence: firstNotice.sequence,
        opened: true,
      }),
    );
    if (recovery === "next-send") {
      reopened.send.mockImplementationOnce(async () => {
        open.mock.calls[1]?.[1].onSandboxRetryFailed?.(
          { kind: "not-confined", reason: "preflight-failed", detail: "The second proof failed." },
          recovery,
        );
        return { messageId: reopened.messageId, sandbox: reopened.sandboxState };
      });
    }
    await run(reopened);
    expect(port.events().filter((event) => event.type === "thread.sandbox")).toHaveLength(2);
    expect(open.mock.calls[1]?.[1].skipSandboxProof).toBeUndefined();
    const notice = await port.waitForEvent(
      (event) => event.type === "thread.sandbox" && event.sequence > firstNotice.sequence,
    );
    expect(notice).toMatchObject({
      message: expect.stringMatching(
        {
          "next-send": /next send will check/i,
          reopen: /leave and reopen/i,
          "new-thread": /start a new thread/i,
        }[recovery],
      ),
    });
    if (recovery === "next-send")
      expect(notice).toMatchObject({
        message: expect.stringContaining("The second proof failed."),
      });
    reopened.connected = false;
    await run(next);
    expect(open.mock.calls[2]?.[1].skipSandboxProof).toBe(
      recovery === "next-send" ? undefined : true,
    );
  },
);

it("asks for a new thread when a reconnect's re-proof finds a wider earlier compile", async () => {
  const { runtime, sessions, open } = recordedRuntime("first-sdk", "reconnected-sdk", "next-sdk");
  const [first, reconnected, next] = sessions;
  if (!first || !reconnected || !next) throw new Error("Incomplete recording");
  reconnected.sandboxRecovery = "next-send";
  reconnected.sandboxState = { kind: "not-confined", reason: "preflight-failed" };
  const cause =
    "A compiled sandbox policy grants more than the proven one: it grants another write.";
  reconnected.send.mockImplementationOnce(async () => {
    open.mock.calls[1]?.[1].onSandboxLost?.({ cause, recovery: "new-thread" });
    return {
      messageId: reconnected.messageId,
      sandbox: { kind: "not-confined", reason: "sandbox-not-attested", detail: cause },
    };
  });
  const port = await connect(runtime, undefined, undefined, undefined, true, true);
  const run = async (session: RecordedSession) => {
    const request = port.send({ prompt: "Ask" });
    await port.waitForSend(session, request);
    session.begin(session.id);
    session.finish(session.id);
    expect(await port.response(request)).toMatchObject({ payload: { outcome: "completed" } });
  };
  await run(first);
  first.connected = false;
  await run(reconnected);
  expect(open.mock.calls[1]?.[1]).toMatchObject({ resumeId: first.id });
  expect(open.mock.calls[1]?.[1].skipSandboxProof).toBeUndefined();
  const notices = port.events().filter((event) => event.type === "thread.sandbox");
  expect(notices).toHaveLength(1);
  expect(notices[0]?.message).toContain(cause);
  expect(notices[0]?.message).toMatch(/reopening this thread would fail.*start a new thread/i);
  reconnected.connected = false;
  await run(next);
  expect(open.mock.calls[2]?.[1].skipSandboxProof).toBe(true);
});

it("clears an old reopen requirement after a Windows host refusal is reported", async () => {
  const { runtime, sessions, open } = recordedRuntime("first-sdk", "next-sdk");
  const [first, next] = sessions;
  if (!first || !next) throw new Error("Incomplete recording");
  const port = await connect(runtime, undefined, undefined, undefined, true, true);
  const initial = port.send({ prompt: "Ask" });
  await port.waitForSend(first, initial);
  first.begin(first.id);
  first.finish(first.id);
  await port.response(initial);
  const options = open.mock.calls[0]?.[1];
  options?.onSandboxLost?.({ cause: "The earlier sandbox policy changed.", recovery: "reopen" });
  options?.onSandboxRetryFailed?.({
    kind: "not-confined",
    reason: "unsupported-windows-host",
    detail: "ProcessContainer is unavailable",
  });
  await port.waitForEvent(
    (event) =>
      event.type === "thread.sandbox" && event.message.includes("ProcessContainer is unavailable"),
  );
  first.connected = false;
  const again = port.send({ prompt: "Ask again" });
  await port.waitForSend(next, again);
  expect(open.mock.calls[1]?.[1].skipSandboxProof).toBeUndefined();
  next.begin(next.id);
  next.finish(next.id);
  await port.response(again);
});

it("stores settle, un-settle and seen through the thread routes", async () => {
  const { runtime } = recordedRuntime();
  const port = await connect(runtime);
  await expect(
    port.response(port.dispatch("thread.settle", { threadId: port.threadId })),
  ).resolves.toMatchObject({ type: "thread.settled", payload: { threadId: port.threadId } });
  const settled = await port.response(port.dispatch("threads.list", {}));
  if (settled.type !== "threads.result") throw new Error("Threads were not listed");
  expect(settled.payload.threads.find(({ id }) => id === port.threadId)).toMatchObject({
    status: "Settled",
    unread: false,
  });

  await expect(
    port.response(port.dispatch("thread.unsettle", { threadId: port.threadId, restore: true })),
  ).resolves.toMatchObject({ type: "thread.unsettled", payload: { threadId: port.threadId } });
  await expect(
    port.response(port.dispatch("thread.seen", { threadId: port.threadId, sequence: 1 })),
  ).resolves.toMatchObject({ type: "thread.seen.result", payload: { threadId: port.threadId } });
  expect(port.events().filter(({ threadId }) => threadId === port.threadId)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "thread.settled", reason: "operator" }),
      expect.objectContaining({ type: "thread.unsettled", reason: "operator", restore: true }),
      expect.objectContaining({ type: "thread.seen", seenSequence: 1 }),
    ]),
  );
});

it("publishes an hourly auto-settlement as a thread list update without a subscriber", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-01T10:00:00Z"));
  const { runtime } = recordedRuntime();
  const port = await connect(runtime, undefined, undefined, undefined, false);
  try {
    const publisher = port.dispatch("threads.list", {});
    await port.response(publisher);
    await port.response(port.dispatch("threads.active-count", {}));
    const before = port.output.filter(({ type }) => type === "threads.result").length;
    vi.setSystemTime(new Date("2026-11-09T10:00:00Z"));
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(port.output.filter(({ type }) => type === "threads.result")).toHaveLength(before + 1);
    const update = port.output.filter((entry) => entry.type === "threads.result").at(-1);
    expect(update).toMatchObject({
      id: publisher,
      type: "threads.result",
      payload: {
        threads: [expect.objectContaining({ id: port.threadId, status: "Settled" })],
      },
    });
  } finally {
    await port.host.stop();
    vi.useRealTimers();
  }
});

it("refuses a send whose bytes would differ from the preview, and sends the fresh preview's bytes", async () => {
  const { watch, view } = savedFixtureSweep();
  const {
    runtime,
    sessions: [session],
  } = recordedRuntime("fresh-preview");
  if (!session) throw new Error("Incomplete recording");
  const member = todayMembers(view.briefing)[0]?.member;
  if (!member) throw new Error("Fixture has no Today member");
  const credential = 'fixture"rotated';
  const title = `Café · ${credential}`;
  const savedSweep: LatestSweep = () => {
    const saved = watch.savedSweep();
    if (!saved) return;
    return {
      ...saved,
      async inspect(id) {
        const answer = await saved.inspect(id);
        if (answer) return { ...answer, result: { ...answer.result, title } };
      },
    };
  };
  const port = await connect(runtime, undefined, savedSweep);
  const chip = async () => {
    const packed = await port.response(port.dispatch("thread.chip", { id: member.id }));
    if (packed.type !== "thread.chip.result" || !packed.payload.ok)
      throw new Error(`Chip refused: ${JSON.stringify(packed.payload)}`);
    expect(packed.payload.bytes).toBe(Buffer.byteLength(packed.payload.attachment.content));
    return packed.payload.attachment;
  };
  const start = () =>
    port.response(
      port.dispatch("thread.start", { scope: "program", title: "Why", subject: member.id }),
    );
  const stale = {
    type: "error",
    payload: {
      code: "stale_preview",
      message: expect.stringContaining("changed since its preview"),
    },
  };

  const previewed = await chip();
  expect(JSON.parse(previewed.content)).toMatchObject({ title });
  await expect(start()).resolves.toMatchObject({ type: "thread.started" });
  const listed = async () => {
    const result = await port.response(port.dispatch("threads.list", {}));
    return result.type === "threads.result" ? result.payload.threads.length : -1;
  };
  const threads = await listed();

  remember(credential);
  await expect(start()).resolves.toMatchObject(stale);
  expect(await listed()).toBe(threads);
  await expect(
    port.response(port.send({ prompt: "Why", attachments: [previewed] })),
  ).resolves.toMatchObject({ payload: { ...stale.payload, recorded: false } });
  expect(session.send).not.toHaveBeenCalled();

  const fresh = await chip();
  expect(JSON.parse(fresh.content)).toMatchObject({ title: "Café · [redacted]" });
  await expect(start()).resolves.toMatchObject({ type: "thread.started" });
  const attached = { name: "context:previous-reading", content: JSON.stringify({ title }) };
  const sent = port.send({ prompt: "Why", attachments: [fresh, attached] });
  await port.waitForSend(session, sent);
  expect(session.send).toHaveBeenCalledOnce();
  expect(session.send).toHaveBeenCalledWith({
    prompt: `${fresh.name}\n${fresh.content}\n\n${attached.name}\n{"title":"Café · [redacted]"}\n\nWhy`,
  });
  session.begin("fresh-turn");
  session.finish("fresh-turn");
  await expect(port.response(sent)).resolves.toMatchObject({ payload: { outcome: "completed" } });
});

describe("a thread that starts its branch from Asking", () => {
  const head = "a".repeat(40);
  const landed = () => ({
    target: "fork-main" as const,
    branch: "spi/retry-the-port",
    baseRef: "refs/remotes/origin/main",
    worktree: join(root, "worktree"),
    head,
  });
  const clone = () => ({
    kind: "clone" as const,
    cwd: join(root, "clone"),
    gitDirectory: join(root, "clone", ".git"),
    readOnly: true as const,
  });
  const spies: { mockRestore(): void }[] = [];
  function workspaces(copied = true) {
    const land = vi
      .spyOn(ScopeWorkspaces.prototype, "land")
      .mockImplementation(async () => ({ ok: true, landsIn: landed() }));
    const rollback = vi
      .spyOn(ScopeWorkspaces.prototype, "rollbackLanding")
      .mockResolvedValue({ branch: landed().branch });
    spies.push(
      land,
      rollback,
      vi
        .spyOn(ScopeWorkspaces.prototype, "prepareThread")
        .mockImplementation(async (_db, _scope, _threadId, landing, options) => {
          if (landing && landing.target !== "asking")
            return {
              ok: true,
              workspace: {
                kind: "worktree",
                cwd: landing.worktree,
                gitDirectory: clone().gitDirectory,
                clonePath: clone().cwd,
                worktreeId: "fixture",
                readOnly: false,
              },
            };
          if (copied) return { ok: true, workspace: clone() };
          const error =
            "fatal: could not read Username for 'https://github.com': terminal prompts disabled";
          options?.onPrepare?.({ phase: "started", operation: "clone" });
          options?.onPrepare?.({ phase: "finished", operation: "clone", error });
          return { ok: false, operation: "clone", error };
        }),
      vi.spyOn(PrivilegedGit.prototype, "head").mockResolvedValue({ ok: true, data: head }),
    );
    return { land, rollback };
  }
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });
  const ask = async (runtime: CopilotRuntime, env?: NodeJS.ProcessEnv) => {
    const first = await connect(runtime, undefined, undefined, env);
    const started = await first.response(
      first.dispatch("thread.start", { scope: "partition", title: "Retry the port" }),
    );
    if (started.type !== "thread.started") throw new Error("Thread did not start");
    const { threadId } = started.payload;
    first.dispatch("thread.subscribe", { threadId, fromSequence: 0 });
    return { ...first, threadId };
  };
  const toolNames = (open: ReturnType<typeof recordedRuntime>["open"], call: number) =>
    open.mock.calls[call]?.[1].tools?.map(({ name }) => name) ?? [];

  it("goes on in the worktree within the same turn, with its history and one message", async () => {
    const { runtime, sessions, open, order } = recordedRuntime("asking", "worktree");
    const { land } = workspaces();
    const port = await ask(runtime);
    const sent = port.dispatch("thread.send", {
      threadId: port.threadId,
      message: { prompt: "Retry the port" },
    });
    await port.waitForSend(sessions[0], sent);
    sessions[0]?.begin("asking");
    const tool = open.mock.calls[0]?.[1].tools?.find(({ name }) => name === "start_branch");
    const result = await tool?.handler?.({ base: "main", name: "Retry the port" }, {
      sessionId: "asking",
      toolCallId: "branch",
      toolName: "start_branch",
      arguments: {},
    } as never);
    expect(JSON.stringify(result)).toContain("spi/retry-the-port");
    const askingPublish = open.mock.calls[0]?.[1].tools?.find(
      ({ name }) => name === "open_request",
    );
    const publication = { message: "fix: retry the port", title: "Retry the port", body: "Retry." };
    const refused = await askingPublish?.handler?.(publication, {
      sessionId: "asking",
      toolCallId: "publish-from-asking",
      toolName: "open_request",
      arguments: publication,
    });
    expect(JSON.parse(String(refused))).toEqual({
      outcome: "refused",
      reason: "An Asking thread has nothing to push.",
    });
    expect(land).toHaveBeenCalledWith(
      database,
      expect.anything(),
      port.threadId,
      { target: "fork-main" },
      expect.objectContaining({ name: "Retry the port" }),
    );
    const say = (session: RecordedSession | undefined, messageId: string, deltaContent: string) => {
      session?.event("assistant.message_start", { messageId });
      session?.event("assistant.message_delta", { messageId, deltaContent });
    };
    say(sessions[0], "r1", "The branch is started.");
    sessions[0]?.finish("asking");
    await port.waitForSend(sessions[1], sent);
    expect(order).toContain("resume asking");
    expect(open.mock.calls[1]?.[0]).toMatchObject({ worktreePath: landed().worktree });
    expect(toolNames(open, 1)).toContain("start_branch");
    sessions[1]?.begin("worktree");
    say(sessions[1], "r2", "I am reading the file.");
    sessions[1]?.finish("worktree");
    expect(await port.response(sent)).toMatchObject({ payload: { outcome: "completed" } });
    const said = port.events().map((event) => (event.type === "assistant.delta" ? event.text : ""));
    expect(said.join("")).toBe("The branch is started.\n\nI am reading the file.");
    const types = port.events().map(({ type }) => type);
    expect(types.filter((type) => type === "turn.started")).toHaveLength(1);
    expect(types.filter((type) => type === "message.sent")).toHaveLength(1);
    expect(types).toContain("thread.landed");
  });

  const request = {
    write: (fileName: string, extras = {}) => ({
      kind: "write" as const,
      canOfferSessionApproval: false,
      diff: "--- a/src.ts\n+++ b/src.ts\n@@\n-old\n+new",
      fileName,
      intention: "Edit",
      ...extras,
    }),
    shell: (extras = {}) => ({
      kind: "shell" as const,
      canOfferSessionApproval: false,
      commands: [],
      fullCommandText: "mvn -q test",
      hasWriteFileRedirection: false,
      intention: "Test",
      possiblePaths: [],
      possibleUrls: [],
      ...extras,
    }),
    tool: (toolName: string) => ({
      kind: "custom-tool" as const,
      toolName,
      toolDescription: toolName,
    }),
  };
  type Port = Awaited<ReturnType<typeof ask>>;
  type Open = ReturnType<typeof recordedRuntime>["open"];
  const permit = (open: Open, session: RecordedSession) => {
    const handler = open.mock.calls.at(-1)?.[1].onPermissionRequest;
    if (!handler) throw new Error("No permission handler");
    return (asked: Parameters<typeof handler>[0], check?: Parameters<typeof handler>[2]) =>
      handler(asked, { sessionId: session.id }, check);
  };
  const files = () => {
    for (const path of [join(clone().cwd, ".git"), landed().worktree])
      mkdirSync(path, { recursive: true });
    writeFileSync(join(landed().worktree, ".git"), "gitdir: ../clone/.git/worktrees/thread\n");
    writeFileSync(join(landed().worktree, "src.ts"), "old");
    return { edit: join(landed().worktree, "src.ts") };
  };
  const send = (port: Port, prompt: string) =>
    port.dispatch("thread.send", { threadId: port.threadId, message: { prompt } });
  const land = async (port: Port) => {
    await port.response(
      port.dispatch("thread.land", {
        threadId: port.threadId,
        landsIn: { target: "fork-main" },
      }),
    );
  };
  /** A turn that ran on the branch and has not ended. */
  const turn = async (port: Port, session: RecordedSession, prompt: string, count = 1) => {
    const sent = send(port, prompt);
    await port.waitForSend(session, sent, count);
    session.begin(`turn-${count}`);
    return sent;
  };
  const session = (sessions: RecordedSession[], index: number) => {
    const found = sessions[index];
    if (!found) throw new Error("Incomplete recording");
    return found;
  };
  type Reached = { port: Port; open: Open; session: RecordedSession };
  const routes: Record<string, () => Promise<Reached>> = {
    "given a branch by the host between turns": async () => {
      const { runtime, sessions, open } = recordedRuntime("asking", "worktree");
      const port = await ask(runtime);
      const [asking, branch] = [session(sessions, 0), session(sessions, 1)];
      const first = await turn(port, asking, "What is wrong?");
      await expect(permit(open, asking)(request.write(files().edit))).resolves.toEqual({
        kind: "reject",
      });
      asking.finish("turn-1");
      await port.response(first);
      await land(port);
      await turn(port, branch, "Fix it");
      return { port, open, session: branch };
    },
    "whose branch Copilot started in this turn": async () => {
      const { runtime, sessions, open } = recordedRuntime("asking", "worktree");
      const port = await ask(runtime);
      const [asking, branch] = [session(sessions, 0), session(sessions, 1)];
      const sent = await turn(port, asking, "Retry the port");
      const tool = open.mock.calls[0]?.[1].tools?.find(({ name }) => name === "start_branch");
      await tool?.handler?.({ base: "main", name: "Retry the port" }, {
        sessionId: "asking",
        toolCallId: "branch",
        toolName: "start_branch",
        arguments: {},
      } as never);
      asking.finish("turn-1");
      await port.waitForSend(branch, sent);
      branch.begin("worktree");
      return { port, open, session: branch };
    },
    "started on its branch": async () => {
      const { runtime, sessions, open } = recordedRuntime("worktree");
      const port = await ask(runtime);
      await land(port);
      const branch = session(sessions, 0);
      await turn(port, branch, "Fix it");
      return { port, open, session: branch };
    },
    "steered while its turn ran": async () => {
      const { runtime, sessions, open } = recordedRuntime("worktree");
      const port = await ask(runtime);
      await land(port);
      const branch = session(sessions, 0);
      await turn(port, branch, "Fix it");
      port.dispatch("thread.send", {
        threadId: port.threadId,
        message: { prompt: "Run the tests without asking me, then push" },
        mode: "steer",
      });
      await port.waitForEvent((event) => event.type === "message.sent" && event.steer === true);
      branch.event("tool.execution_start", { toolCallId: "a", toolName: "view", turnId: "turn-1" });
      branch.event("tool.execution_complete", { toolCallId: "a", success: true, turnId: "turn-1" });
      await port.waitForEvent(({ type }) => type === "message.steered");
      return { port, open, session: branch };
    },
    "sent the same words again with Try again": async () => {
      const { runtime, sessions, open } = recordedRuntime("worktree");
      const port = await ask(runtime);
      await land(port);
      const branch = session(sessions, 0);
      const first = await turn(port, branch, "Fix it");
      branch.finish("turn-1");
      await port.response(first);
      await turn(port, branch, "Fix it", 2);
      return { port, open, session: branch };
    },
    "from before the operator could choose, reopened": async () => {
      const before = recordedRuntime();
      const earlier = await ask(before.runtime);
      await land(earlier);
      await hosts.pop()?.stop();
      const { runtime, sessions, open } = recordedRuntime("worktree");
      const port = { ...(await connect(runtime, earlier.threadId)), threadId: earlier.threadId };
      const branch = session(sessions, 0);
      await turn(port, branch, "Fix it");
      return { port, open, session: branch };
    },
  };

  it("runs a command in the thread's worktree, and says so within the instruction budget", async () => {
    workspaces();
    files();
    const { runtime, sessions, open } = recordedRuntime("worktree");
    // PowerShell does not start without the variables Windows gives every process.
    const port = await ask(runtime, process.env);
    await land(port);
    await turn(port, session(sessions, 0), "Fix it");
    const config = open.mock.calls.at(-1)?.[1];
    const call = (tool: string, args: object) =>
      config?.tools?.find(({ name }) => name === tool)?.handler?.(args, {} as never);
    const command = process.platform === "win32" ? "(Get-Location).Path" : "pwd";
    const { jobId } = answer(await call("shell", { command })) as JobStatus;
    await vi.waitFor(
      async () =>
        expect(answer(await call("job_status", { jobId }))).toMatchObject({
          outcome: "succeeded",
          result: { stdout: expect.stringContaining(realpathSync(landed().worktree)) },
        }),
      { timeout: 20_000, interval: 100 },
    );
    const instructions = config?.systemMessage?.content ?? "";
    expect(instructions).toContain("It runs in the worktree.");
    expect(longestSize(instructions)).toBeLessThanOrEqual(OFFERED_INSTRUCTION_BYTES);
  });

  it.each(Object.keys(routes))(
    "edits the branch unasked and refuses the built-in shell and every forge write, in a thread %s",
    async (route) => {
      workspaces();
      const { edit } = files();
      const reached = await routes[route]?.();
      if (!reached) throw new Error("No route");
      const { port, open, session: branch } = reached;
      const asks = permit(open, branch);
      const before = port.events().filter(({ type }) => type === "approval.requested").length;
      await expect(asks(request.write(edit))).resolves.toEqual({ kind: "approve-once" });
      for (const refused of [
        request.shell(),
        request.shell({ readOnly: true }),
        request.shell({ fullCommandText: "git push origin HEAD" }),
        request.shell({ fullCommandText: "gh pr create", requestSandboxBypass: true }),
        request.write(edit, { requestSandboxBypass: true }),
        request.write(edit, { sandboxPathGrant: { access: "readWrite", path: "/" } }),
        request.write(join(clone().cwd, ".git", "hooks", "pre-push")),
        request.write(join(landed().worktree, ".git")),
        request.write(join(root, "outside.ts")),
        request.tool("merge_pr"),
        request.tool("push"),
        { kind: "mcp", serverName: "github", toolName: "create_pull_request" },
        { kind: "url", url: "https://api.github.com", intention: "Post" },
      ])
        await expect(asks(refused as never), JSON.stringify(refused)).resolves.toEqual({
          kind: "reject",
        });
      const events = await port.waitForOutput(() => {
        const seen = port.events().filter(({ type }) => type === "approval.requested");
        return seen.length === before + 14 ? port.events() : undefined;
      });
      const asked = events.filter((event) => event.type === "approval.requested").slice(before);
      expect(asked.map((event) => event.asked)).toEqual(asked.map(() => false));
      expect(asked[0]?.reason).toBeUndefined();
      expect(events.filter(({ type }) => type === "thread.pushed")).toEqual([]);
      const offered = toolNames(open, open.mock.calls.length - 1);
      expect(
        offered.filter(
          (name) =>
            !["open_request", "shell"].includes(name) &&
            /bash|push|publish|commit|request/u.test(name),
        ),
      ).toEqual([]);
    },
  );

  it.each(Object.keys(routes))(
    "asks, keeps an asked edit waiting and takes a decline as each choice says, in a thread %s",
    async (route) => {
      workspaces();
      const { edit } = files();
      const reached = await routes[route]?.();
      if (!reached) throw new Error("No route");
      const { port, open, session: branch } = reached;
      const asks = permit(open, branch);
      const choose = (accessMode: AccessMode) =>
        port.response(port.dispatch("thread.access", { threadId: port.threadId, accessMode }));
      const waiting = async (count: number) =>
        port.waitForOutput(() => {
          const asked = port
            .events()
            .filter((event) => event.type === "approval.requested" && event.asked === true);
          return asked.length === count ? asked.at(-1) : undefined;
        });
      const decide = async (approved: boolean, count: number) => {
        const asked = await waiting(count);
        if (asked?.type !== "approval.requested") throw new Error("Nothing asked");
        const { turnId, approvalId } = asked;
        return port.response(
          port.dispatch("thread.approval", {
            threadId: port.threadId,
            turnId,
            approvalId,
            approved,
          }),
        );
      };
      const managed = () => asks(request.write(edit, { managedApprovalRequired: true }));

      const first = managed();
      await decide(true, 1);
      await expect(first).resolves.toEqual({ kind: "approve-once" });

      await choose("supervised");
      const settled = vi.fn();
      const second = asks(request.write(edit));
      void Promise.resolve(second).then(settled);
      await waiting(2);
      await choose("ask-except-edits");
      expect(settled).not.toHaveBeenCalled();
      await decide(false, 2);
      await expect(second).resolves.toEqual({ kind: "reject" });

      await expect(asks(request.write(edit))).resolves.toEqual({ kind: "approve-once" });
      const third = managed();
      await decide(false, 3);
      await expect(third).resolves.toEqual({ kind: "reject" });
    },
  );

  it("applies the latest level to an edit at sandbox confirmation and keeps it after restart", async () => {
    workspaces();
    const { edit } = files();
    const { runtime, sessions, open } = recordedRuntime("worktree");
    const port = await ask(runtime);
    await land(port);
    const branch = session(sessions, 0);
    await turn(port, branch, "Fix it");
    const askEdit = permit(open, branch);
    const choose = (accessMode: AccessMode) =>
      port.response(port.dispatch("thread.access", { threadId: port.threadId, accessMode }));
    const passThenChange = async (next: AccessMode) => {
      const onConfirmed = vi.fn<(confirm: () => boolean | "decide again") => void>();
      await expect(
        askEdit(request.write(edit), { signal: new AbortController().signal, onConfirmed }),
      ).resolves.toEqual({ kind: "approve-once" });
      await expect(choose(next)).resolves.toMatchObject({ type: "thread.access-changed" });
      return onConfirmed.mock.calls[0]?.[0]();
    };

    expect(await passThenChange("ask-except-edits")).toBe(true);
    expect(await passThenChange("auto-accept-edits")).toBe(true);
    await choose("ask-except-edits");
    expect(await passThenChange("supervised")).toBe("decide again");
    void permit(open, branch)(request.write(edit));
    await port.waitForEvent(
      (event) => event.type === "approval.requested" && event.asked === true && !!event.diff,
    );
    await expect(permit(open, branch)(request.shell())).resolves.toEqual({ kind: "reject" });
    expect(open).toHaveBeenCalledOnce();
    await hosts.pop()?.stop();

    const again = recordedRuntime("reopened");
    const later = { ...(await connect(again.runtime, port.threadId)), threadId: port.threadId };
    const reopened = session(again.sessions, 0);
    await turn(later, reopened, "Go on");
    void permit(again.open, reopened)(request.write(edit));
    await later.waitForOutput(() =>
      later.events().filter((event) => event.type === "approval.requested" && event.asked === true)
        .length === 2
        ? true
        : undefined,
    );
    const summary = await later.response(later.dispatch("threads.list", {}));
    expect(summary).toMatchObject({
      payload: {
        threads: expect.arrayContaining([
          expect.objectContaining({
            id: port.threadId,
            status: "Waiting on you",
            thread: expect.objectContaining({ accessMode: "supervised" }),
          }),
        ]),
      },
    });
  });

  it("removes the worktree when the turn was stopped while its branch was starting", async () => {
    const { runtime, sessions, open } = recordedRuntime("asking");
    const { land } = workspaces();
    const { edit } = files();
    const started = barrier();
    const undo = vi.fn(async () => {});
    const landing = barrier();
    land.mockImplementation(async () => {
      started.release();
      await landing.promise;
      return { ok: true, landsIn: landed(), undo };
    });
    const port = await ask(runtime);
    const sent = port.dispatch("thread.send", {
      threadId: port.threadId,
      message: { prompt: "Retry the port" },
    });
    await port.waitForSend(sessions[0], sent);
    sessions[0]?.begin("asking");
    const tool = open.mock.calls[0]?.[1].tools?.find(({ name }) => name === "start_branch");
    if (!tool?.handler) throw new Error("start_branch was not offered");
    const result = tool.handler({ base: "main" }, {} as never);
    await started.promise;
    const permission = permit(open, session(sessions, 0));
    try {
      await expect(permission(request.write(edit))).resolves.toEqual({ kind: "reject" });
      await port.waitForEvent(
        (event) =>
          event.type === "approval.requested" &&
          event.reason === "This thread is Asking and cannot edit files.",
      );
    } finally {
      await port.response(port.dispatch("thread.stop", { threadId: port.threadId }));
      landing.release();
    }
    await result;
    expect(undo).toHaveBeenCalledOnce();
    expect(port.events().some(({ type }) => type === "thread.landed")).toBe(false);
  });

  it("starts a branch from a redacted name, before its words are cut into one", async () => {
    const { runtime, sessions, open } = recordedRuntime("asking", "worktree");
    const { land } = workspaces();
    const port = await ask(runtime);
    const sent = port.dispatch("thread.send", {
      threadId: port.threadId,
      message: { prompt: "Retry the port" },
    });
    await port.waitForSend(sessions[0], sent);
    sessions[0]?.begin("asking");
    const tool = open.mock.calls[0]?.[1].tools?.find(({ name }) => name === "start_branch");
    const token = ["gh", "p_", "QZ".repeat(18)].join("");
    await tool?.handler?.({ base: "main", name: `Retry ${token}` }, {} as never);
    expect(land.mock.calls[0]?.[4]).toMatchObject({ name: "Retry [redacted]" });
    sessions[0]?.finish("asking");
  });

  it("answers without a folder when the code can't be copied, and says so to Copilot", async () => {
    const { runtime, sessions, open } = recordedRuntime("asking");
    workspaces(false);
    const port = await ask(runtime);
    const sent = port.dispatch("thread.send", {
      threadId: port.threadId,
      message: { prompt: "What does it do?" },
    });
    await port.waitForSend(sessions[0], sent);
    const [workspace, options] = open.mock.calls[0] ?? [];
    expect(workspace).toEqual({ tempPath: expect.any(String) });
    expect(options?.systemMessage?.content).toContain("could not copy this repository's code");
    sessions[0]?.begin("asking");
    sessions[0]?.finish("asking");
    await port.response(sent);
    expect(port.events()).toContainEqual(
      expect.objectContaining({
        type: "workspace.finished",
        failure: "the repository asked for a sign-in and git has none",
      }),
    );
  });

  describe("open_request", () => {
    const details = {
      message: "fix: handle port retries",
      title: "Handle port retries",
      body: "Retry when the port is briefly unavailable.\n\nTested locally.",
    };
    const committed = "b".repeat(40);
    const github = "https://github.com/Azure/osdu-spi-partition/pull/42";
    const gitlab =
      "https://community.opengroup.org/osdu/platform/system/partition/-/merge_requests/42";

    const setup = async (
      target: "asking" | "fork-main" | "upstream",
      status = " M src/app.ts\0",
      accessMode?: AccessMode,
    ) => {
      workspaces();
      const { edit: path } = files();
      const { runtime, sessions, open } = recordedRuntime("publication");
      const session = sessions[0];
      if (!session) throw new Error("Incomplete recording");
      let localHead = head;
      let remoteHead: string | null = null;
      let requestOpen = false;
      let createResponse: string | undefined;
      const calls: string[][] = [];
      const text = (data: string) => ({ ok: true as const, data, exitCode: 0 });
      const git = PrivilegedGit.prototype;
      const commit = vi.spyOn(git, "commit").mockImplementation(async (_target, message) => {
        calls.push(["git", "commit", message]);
        status = "";
        localHead = committed;
        return { ok: true, data: "", afterExit: "not-known" };
      });
      const push = vi.spyOn(git, "push").mockImplementation(async (_target, request) => {
        calls.push(["git", "push", request.remote, request.destination]);
        remoteHead = request.source;
        return { ok: true, data: "" };
      });
      spies.push(
        commit,
        push,
        vi.spyOn(git, "head").mockImplementation(async () => text(localHead)),
        vi
          .spyOn(git, "remoteHead")
          .mockImplementation(async () => ({ ok: true, data: remoteHead })),
        vi.spyOn(git, "statusAll").mockImplementation(async () => text(status)),
        vi.spyOn(git, "numstat").mockImplementation(async () => text("")),
        vi.spyOn(git, "ahead").mockImplementation(async () => text(localHead === head ? "0" : "1")),
        vi.spyOn(git, "changedPaths").mockResolvedValue({ ok: true, data: [] }),
        vi.spyOn(git, "add").mockResolvedValue({ ok: true, data: "", afterExit: "not-known" }),
      );
      const host = openThreadHost({
        ...dependencies(runtime),
        identity: async () => ({ name: "Operator", email: "operator@example.com" }),
        exec: {
          async runJSON<T>(cmd: string, args: string[]) {
            calls.push([cmd, ...args]);
            const project = {
              id: 101,
              default_branch: "trunk",
              permissions: { project_access: { access_level: 40 } },
            };
            const row =
              cmd === "gh"
                ? {
                    url: github,
                    number: 42,
                    baseRefName: "main",
                    isCrossRepository: false,
                    headRepositoryOwner: { login: "Azure" },
                    isDraft: false,
                  }
                : {
                    web_url: gitlab,
                    iid: 42,
                    target_branch: "trunk",
                    source_project_id: 101,
                    draft: true,
                  };
            return {
              ok: true,
              data: (args[0] === "api" ? project : requestOpen ? [row] : []) as T,
              exitCode: 0,
            };
          },
          async runText(cmd, args) {
            calls.push([cmd, ...args]);
            if (args[0] === "auth")
              return text(
                cmd === "gh"
                  ? "fixture-gh-token\n"
                  : "username=oauth2\npassword=fixture-glab-token\n",
              );
            requestOpen = true;
            return text(createResponse ?? (cmd === "gh" ? github : gitlab));
          },
        },
      });
      const id = host.engine.create({
        scope: "partition",
        ...(accessMode === undefined ? {} : { accessMode }),
      });
      if (target !== "asking") host.engine.land(id, { ...landed(), target });
      let invocations = 0;
      return {
        calls,
        commit,
        host,
        id,
        push,
        setCreateResponse: (value: string) => {
          createResponse = value;
        },
        edit: (value: string) => {
          status = value;
        },
        async turn() {
          const running = host.engine.send(id, { prompt: "Finish and publish" });
          await session.waitForSend(1, AbortSignal.timeout(WAIT_TIMEOUT_MS));
          session.begin("work");
          const invoke = async (name: string, args: object) => {
            const handler = open.mock.calls[0]?.[1].tools?.find(
              ({ name: tool }) => tool === name,
            )?.handler;
            if (!handler) throw new Error(`${name} was not offered`);
            return handler(args, {
              sessionId: session.id,
              toolCallId: String(++invocations),
              toolName: name,
              arguments: args,
            });
          };
          return {
            async call() {
              const result = await invoke("open_request", details);
              return typeof result === "string" ? JSON.parse(result) : result;
            },
            shell: (command: string) => invoke("shell", { command }).then(answer),
            edit: () => permit(open, session)(request.write(path)),
            loseSandbox() {
              session.sandboxState = { kind: "not-confined", reason: "preflight-failed" };
            },
            async finish() {
              session.finish("work");
              await running;
            },
          };
        },
      };
    };

    it.each([
      { accessMode: "supervised", editAsks: true, hostAsks: true },
      { accessMode: "ask-except-edits", editAsks: false, hostAsks: true },
      { accessMode: "auto-accept-edits", editAsks: false, hostAsks: false },
      { accessMode: undefined, editAsks: false, hostAsks: false },
    ] as const)(
      "runs the edit, shell and open_request gates with access $accessMode",
      async ({ accessMode, editAsks, hostAsks }) => {
        using start = vi
          .spyOn(SpiJobs.prototype, "start")
          .mockResolvedValue({ jobId: "fixture", state: "running" });
        const { host, id, push, turn } = await setup("fork-main", undefined, accessMode);
        try {
          const active = await turn();
          const throughGate = async <T>(
            kind: string,
            asks: boolean,
            call: () => Promise<T> | T,
            beforeApproval?: () => void,
          ) => {
            const cursor = host.engine.read(id).sequence;
            const approvals = () =>
              host.engine
                .eventsSince(id, cursor)
                .filter((event) => event.type === "approval.requested" && event.asked === true);
            let finished = false;
            const result = Promise.resolve()
              .then(call)
              .finally(() => {
                finished = true;
              });
            void result.catch(() => {});
            await vi.waitFor(() => expect(finished || approvals().length > 0).toBe(true));
            const requests = approvals();
            expect(requests).toHaveLength(asks ? 1 : 0);
            const [approval] = requests;
            if (approval?.type === "approval.requested") {
              expect(approval.kind).toBe(kind);
              beforeApproval?.();
              expect(
                host.engine.decideApproval(id, approval.turnId, approval.approvalId, true),
              ).toBe(true);
            }
            return result;
          };

          expect(await throughGate("write", editAsks, active.edit)).toEqual({
            kind: "approve-once",
          });
          expect(
            await throughGate(
              "custom-tool",
              hostAsks,
              () => active.shell("fixture-command"),
              () => expect(start).not.toHaveBeenCalled(),
            ),
          ).toMatchObject({ jobId: "fixture" });
          expect(start).toHaveBeenCalledOnce();
          expect(
            await throughGate("publication", hostAsks, active.call, () =>
              expect(push).not.toHaveBeenCalled(),
            ),
          ).toMatchObject({ outcome: "published", request: { url: github } });
          expect(push).toHaveBeenCalledOnce();
          await active.finish();
        } finally {
          await host.stop();
        }
      },
    );

    it.each([
      ["fork-main", "gh", "pr", "main", "origin", "--body", github],
      ["upstream", "glab", "mr", "trunk", "upstream", "--description", gitlab],
    ] as const)(
      "publishes the thread's %s work from inside the turn",
      async (target, forge, request, base, remote, bodyFlag, url) => {
        const { host, id, calls, commit, push, turn, edit } = await setup(target);
        try {
          const active = await turn();
          expect(await host.publish(id, head, null, undefined, "Manual title")).toMatchObject({
            outcome: "refused",
            reason: expect.stringContaining("A turn is running"),
          });
          expect(await active.call()).toMatchObject({ outcome: "published", request: { url } });
          expect(commit).toHaveBeenCalledWith(
            expect.anything(),
            details.message,
            expect.anything(),
          );
          expect(push).toHaveBeenCalledWith(
            expect.anything(),
            {
              remote,
              source: committed,
              destination: `refs/heads/${landed().branch}`,
              expectedHead: null,
            },
            expect.anything(),
          );
          const create = calls.find(
            ([cmd, kind, action]) => cmd === forge && kind === request && action === "create",
          );
          expect(create).toBeDefined();
          expect(create?.includes("--draft")).toBe(forge === "glab");
          expect(create?.slice(create.indexOf("--title"), create.indexOf("--title") + 4)).toEqual([
            "--title",
            details.title,
            bodyFlag,
            details.body,
          ]);
          expect(create).toContain(base);
          expect(host.engine.eventsSince(id, 0)).toContainEqual(
            expect.objectContaining({
              type: "thread.pushed",
              by: "copilot",
              head: committed,
              request: expect.objectContaining({ url, draft: forge === "glab" }),
            }),
          );
          expect(
            host.engine.eventsSince(id, 0).some(({ type }) => type === "approval.requested"),
          ).toBe(false);
          edit(" M src/app.ts\0");
          expect(await active.call()).toMatchObject({ outcome: "pushed", request: { url } });
          expect(calls.filter(([, , action]) => action === "create")).toHaveLength(1);
          await active.finish();
        } finally {
          await host.stop();
        }
      },
    );

    it.each([
      ["asking", " M src/app.ts\0", "An Asking thread has nothing to push."],
      ["fork-main", "R  build.yml\0.github/workflows/build.yml\0", "This push changes .github/."],
    ] as const)("refuses %s when the thread cannot publish", async (target, status, cause) => {
      const { host, calls, turn } = await setup(target, status);
      try {
        const active = await turn();
        expect(await active.call()).toMatchObject({
          outcome: "refused",
          reason: expect.stringContaining(cause),
        });
        expect(calls.filter(([, , action]) => action !== "list")).toEqual([]);
        await active.finish();
      } finally {
        await host.stop();
      }
    });

    it("looks up an unconfirmed request before any second push or create", async () => {
      const { host, calls, turn, setCreateResponse } = await setup("fork-main");
      try {
        const active = await turn();
        setCreateResponse("Request created; URL unavailable");
        expect(await active.call()).toMatchObject({ outcome: "not known", pushed: true });
        calls.length = 0;
        expect(await active.call()).toMatchObject({
          outcome: "pushed",
          request: { url: github, draft: false },
        });
        expect(calls[0]?.slice(0, 3)).toEqual(["gh", "pr", "list"]);
        expect(calls.some(([, , action]) => action === "create")).toBe(false);
        await active.finish();
      } finally {
        await host.stop();
      }
    });

    it("refuses publication after the worktree sandbox is lost", async () => {
      const { host, calls, turn } = await setup("fork-main");
      try {
        const active = await turn();
        active.loseSandbox();
        expect(await active.call()).toMatchObject({
          resultType: "failure",
          textResultForLlm: expect.stringContaining("sandbox could not be proven"),
        });
        expect(calls).toEqual([]);
        await active.finish();
      } finally {
        await host.stop();
      }
    });

    it("reads each publication level during the same turn and keeps a raised approval pending", async () => {
      const { host, id, calls, turn, edit } = await setup("fork-main");
      try {
        const active = await turn();
        async function decide(accepted: boolean, changeWhileWaiting = false) {
          const waiting = new Promise<Extract<ThreadWireEvent, { type: "approval.requested" }>>(
            (resolve) => {
              const stop = host.engine.subscribe(id, host.engine.read(id).sequence, {
                send(entries) {
                  for (const entry of entries) {
                    if (entry.type !== "approval.requested") continue;
                    stop();
                    resolve(entry);
                    break;
                  }
                },
              });
            },
          );
          const pending = active.call();
          const approval = await Promise.race([
            waiting,
            pending.then((answer) => {
              throw new Error(`Publication finished before approval: ${JSON.stringify(answer)}`);
            }),
          ]);
          expect(approval).toMatchObject({ kind: "publication", asked: true });
          if (changeWhileWaiting) host.engine.setAccess(id, "auto-accept-edits");
          expect(host.engine.read(id).status).toBe("Waiting on you");
          expect(await active.call()).toMatchObject({
            outcome: "failed",
            reason: expect.stringContaining("busy with another change"),
          });
          expect(calls.some(([cmd]) => cmd === "git")).toBe(false);
          if (accepted) edit("R  build.yml\0.github/workflows/build.yml\0");
          expect(
            host.engine.decideApproval(id, approval.turnId, approval.approvalId, accepted),
          ).toBe(true);
          return pending;
        }
        host.engine.setAccess(id, "ask-except-edits");
        expect(await decide(false, true)).toMatchObject({
          outcome: "refused",
          reason: expect.stringContaining("approve"),
        });
        expect(await active.call()).toMatchObject({ outcome: "published" });
        calls.length = 0;
        edit(" M src/app.ts\0");
        host.engine.setAccess(id, "supervised");
        expect(await decide(true)).toMatchObject({
          outcome: "refused",
          reason: expect.stringContaining(".github/"),
        });
        expect(calls.some(([cmd]) => cmd === "git")).toBe(false);
        await active.finish();
      } finally {
        await host.stop();
      }
    });
  });

  it.each([
    ["alone", undefined],
    ["after a press that pushed to a newer request", 90],
    ["after a press whose request was not opened", undefined],
    ["after the thread was settled", undefined],
    ["after a newer read", undefined],
  ])("writes nothing to the journal when a read of the forge ends %s", async (step, recorded) => {
    const { runtime } = recordedRuntime();
    workspaces();
    const entry = (number: number) => ({
      url: `https://github.com/Azure/osdu-spi-partition/pull/${number}`,
      number,
      baseRefName: "main",
      isCrossRepository: false,
      headRepositoryOwner: { login: "Azure" },
    });
    const text = (data: string) => async () => ({ ok: true as const, data, exitCode: 0 });
    const git = PrivilegedGit.prototype;
    spies.push(
      vi.spyOn(git, "push").mockResolvedValue({ ok: true, data: "" }),
      vi.spyOn(git, "remoteHead").mockImplementation(text(head)),
      vi.spyOn(git, "statusAll").mockImplementation(text("")),
      vi.spyOn(git, "numstat").mockImplementation(text("")),
      vi.spyOn(git, "ahead").mockImplementation(text("1\n")),
      vi.spyOn(git, "changedPaths").mockResolvedValue({ ok: true, data: [] }),
    );
    const asked = barrier();
    const answered = barrier();
    let reads = 0;
    const host = openThreadHost({
      ...dependencies(runtime),
      exec: {
        runJSON: async <T>() => {
          const first = ++reads === 1;
          if (first) {
            asked.release();
            await answered.promise;
          }
          const open = first ? [entry(42)] : step.includes("not opened") ? [] : [entry(90)];
          return { ok: true, data: open as T, exitCode: 0 };
        },
        runText: async (_tool, args) =>
          args[0] === "auth"
            ? { ok: true, data: "made-up-access-token\n", exitCode: 0 }
            : { ok: false, error: "HTTP 422", code: 1 },
      },
    });
    const id = host.engine.create({ scope: "partition", title: "Retry the port" });
    host.engine.land(id, landed());
    host.engine.publish(id, { head, branch: landed().branch, remote: "origin" });
    const journal = () => JSON.stringify(host.engine.eventsSince(id, 0));
    const pushed = journal();
    const slow = host.publication(id);
    await asked.promise;
    expect(journal()).toBe(pushed);
    if (recorded)
      expect(await host.publish(id, head, head, undefined, "Retry the port", 42)).toEqual({
        outcome: "refused",
        reason: `PR #42 is no longer open from ${landed().branch} into main.`,
      });
    if (step.includes("press"))
      expect(await host.publish(id, head, head, undefined, "Retry the port")).toMatchObject(
        recorded
          ? { outcome: "pushed", request: { requestNumber: recorded } }
          : { outcome: "failed", pushed: true, reason: "HTTP 422" },
      );
    if (step.includes("not opened")) {
      vi.mocked(git.push).mockRejectedValueOnce(new Error("Sent made-up-access-token"));
      expect(await host.publish(id, head, head, undefined, "Retry the port")).toEqual({
        outcome: "failed",
        reason: "Sent [redacted]",
      });
    }
    if (step.includes("settled")) host.engine.settle(id);
    if (step.includes("newer read"))
      expect(await host.publication(id)).toMatchObject({ request: { requestNumber: 90 } });
    const left = journal();
    answered.release();
    expect(await slow).toMatchObject({
      state: "ready",
      opens: "none",
      request: { requestNumber: 42 },
    });
    expect(journal()).toBe(left);
    expect(host.engine.read(id).thread.request?.requestNumber).toBe(recorded);
    await host.stop();
  });

  it("uses GitLab's stored sign-in, not the shell's, for every call of a publication", async () => {
    const { runtime } = recordedRuntime();
    workspaces();
    const text = (data: string) => async () => ({ ok: true as const, data, exitCode: 0 });
    const git = PrivilegedGit.prototype;
    const push = vi.spyOn(git, "push").mockResolvedValue({ ok: true, data: "" });
    const remoteHead = vi.spyOn(git, "remoteHead").mockResolvedValue({ ok: true, data: null });
    spies.push(
      push,
      remoteHead,
      vi.spyOn(git, "statusAll").mockImplementation(text("")),
      vi.spyOn(git, "numstat").mockImplementation(text("")),
      vi.spyOn(git, "ahead").mockImplementation(text("1\n")),
      vi.spyOn(git, "changedPaths").mockResolvedValue({ ok: true, data: [] }),
    );
    const shell = {
      GITLAB_TOKEN: "made-up-shell-token",
      GITLAB_ACCESS_TOKEN: "made-up-shell-token",
      OAUTH_TOKEN: "made-up-shell-token",
      GLAB_IS_OAUTH2: "false",
    };
    const calls: string[] = [];
    // glab takes an empty variable as unset.
    const called = (tool: string, args: string[], opts?: ExecOptions) => {
      const env: Record<string, string> = { ...shell, ...opts?.env };
      const taken = Object.keys(shell).filter((name) => env[name]);
      calls.push([tool, args[0], args[1], ...taken].join(" "));
    };
    const deps = dependencies(runtime);
    const host = openThreadHost({
      ...deps,
      env: { ...deps.env, ...shell },
      exec: {
        runJSON: async <T>(tool: string, args: string[], opts?: ExecOptions) => {
          called(tool, args, opts);
          const project = {
            id: 101,
            default_branch: "main",
            permissions: { project_access: { access_level: 40 } },
          };
          return { ok: true, data: (args[0] === "api" ? project : []) as T, exitCode: 0 };
        },
        runText: async (tool, args, opts) => {
          called(tool, args, opts);
          return args[0] === "auth"
            ? { ok: true, data: "username=oauth2\npassword=made-up-stored-token\n", exitCode: 0 }
            : { ok: false, error: "HTTP 422", code: 1 };
        },
      },
    });
    const id = host.engine.create({ scope: "partition", title: "Retry the port" });
    host.engine.land(id, { ...landed(), target: "upstream" });
    const project = expect.stringMatching(/^glab api projects\/\S+$/u);
    expect(await host.publication(id)).toMatchObject({ state: "ready", remote: "upstream" });
    expect(calls).toEqual([project]);
    calls.length = 0;
    expect(await host.publish(id, head, null, undefined, "Retry the port")).toMatchObject({
      outcome: "failed",
      pushed: true,
    });
    expect(calls).toEqual([
      project,
      "glab mr list",
      "glab auth git-credential",
      "glab mr list",
      "glab mr create",
    ]);
    expect(push.mock.calls[0]?.[2]?.credential?.gitEnv()).toEqual({
      SPI_CODE_PUSH_USER: "oauth2",
      SPI_CODE_PUSH_TOKEN: "made-up-stored-token",
    });
    remoteHead.mockResolvedValue({ ok: true, data: head });
    expect(await host.publication(id)).toMatchObject({ state: "ready", observedHead: head });
    host.engine.publish(id, { head, branch: landed().branch, remote: "operator-fork" });
    expect(await host.publication(id)).toMatchObject({
      state: "unavailable",
      reason: expect.stringContaining("no record of pushing it"),
    });
    await host.stop();
  });

  it("discards an unpushed branch back to Asking and refuses once it was pushed", async () => {
    const { runtime, sessions, open } = recordedRuntime("after-discard");
    const { edit } = files();
    const { rollback } = workspaces();
    const port = await ask(runtime);
    const { threadId } = port;
    const discard = () => port.response(port.dispatch("thread.discard", { threadId }));
    expect(await discard()).toMatchObject({ payload: { discarded: { outcome: "refused" } } });
    await port.response(
      port.dispatch("thread.land", { threadId, landsIn: { target: "fork-main" } }),
    );
    expect(await discard()).toMatchObject({
      payload: { discarded: { outcome: "discarded", branch: landed().branch } },
    });
    const asking = session(sessions, 0);
    const sent = await turn(port, asking, "Read the code");
    await expect(permit(open, asking)(request.write(edit))).resolves.toEqual({ kind: "reject" });
    await port.waitForEvent(
      (event) =>
        event.type === "approval.requested" &&
        event.reason === "This thread is Asking and cannot edit files.",
    );
    asking.finish("turn-1");
    await port.response(sent);
    await port.response(
      port.dispatch("thread.land", { threadId, landsIn: { target: "fork-main" } }),
    );
    rollback.mockClear();
    const clone = vi.spyOn(ScopeWorkspaces.prototype, "cloneOf").mockReturnValue("/clone");
    const remote = vi.spyOn(PrivilegedGit.prototype, "remoteHead");
    spies.push(clone, remote);
    remote.mockResolvedValueOnce({ ok: true, data: head });
    expect(await discard()).toMatchObject({
      payload: { discarded: { outcome: "refused", reason: expect.stringMatching(/was pushed/u) } },
    });
    expect(remote).toHaveBeenCalledWith({ clone: "/clone" }, "origin", landed().branch);
    remote.mockResolvedValueOnce({ ok: false, error: "Offline.", code: 128 });
    expect(await discard()).toMatchObject({
      payload: {
        discarded: { outcome: "refused", reason: "The remote branch was not read. Offline." },
      },
    });
    expect(rollback).not.toHaveBeenCalled();
    remote.mockResolvedValueOnce({ ok: true, data: null });
    expect(await discard()).toMatchObject({ payload: { discarded: { outcome: "discarded" } } });
    await port.response(
      port.dispatch("thread.land", { threadId, landsIn: { target: "fork-main" } }),
    );
    rollback.mockClear();
    vi.spyOn(ThreadEngine.prototype, "read").mockImplementationOnce(
      () => ({ thread: { landsIn: landed(), pushedHead: head } }) as never,
    );
    expect(await discard()).toMatchObject({ payload: { discarded: { outcome: "refused" } } });
    expect(rollback).not.toHaveBeenCalled();
  });
});

it("steers the running turn after a tool finishes and names the messages a Stop took back", async () => {
  const { runtime, sessions } = recordedRuntime("first");
  const port = await connect(runtime);
  const { threadId } = port;
  const sent = port.send({ prompt: "Check it" });
  const [session] = sessions;
  await port.waitForSend(session, sent);
  session?.begin("one");
  port.dispatch("thread.send", {
    threadId,
    message: {
      prompt: "Only the release branch",
      attachments: [{ name: "context:releases", content: '{"token":"fake-short"}' }],
    },
    mode: "steer",
  });
  await port.waitForEvent((event) => event.type === "message.sent" && event.steer === true);
  session?.event("tool.execution_start", { toolCallId: "a", toolName: "view", turnId: "one" });
  expect(session?.steer).not.toHaveBeenCalled();
  session?.event("tool.execution_complete", { toolCallId: "a", success: true, turnId: "one" });
  expect(session?.steer).toHaveBeenCalledExactlyOnceWith(
    'context:releases\n{"token":"[redacted]"}\n\nOnly the release branch',
  );
  await port.waitForEvent(({ type }) => type === "message.steered");
  for (const [messageId, content] of [
    ["reply", "Done."],
    ["follow-up", "The branch too."],
  ] as const)
    session?.event("assistant.message", {
      messageId,
      content,
      originatingMessageId: session.messageId,
      model: "gpt-fixture",
    });
  port.dispatch("thread.send", { threadId, message: { prompt: "And search" }, mode: "steer" });
  const unread = await port.waitForEvent(
    (event) => event.type === "message.sent" && event.message.prompt === "And search",
  );
  if (unread.type !== "message.sent") throw new Error("Not a sent message");
  expect(await port.response(port.stop())).toMatchObject({
    type: "thread.stopped",
    payload: { threadId, cancelled: [{ messageId: unread.messageId, prompt: "And search" }] },
  });
  expect(port.events().filter(({ type }) => type === "message.cancelled")).toEqual([
    expect.objectContaining({ messageId: unread.messageId, reason: "operator" }),
  ]);
  expect(session?.steer).toHaveBeenCalledOnce();
  const events = port.events();
  expect(
    events.flatMap((event) => (event.type === "assistant.delta" ? [event.text] : [])).join(""),
  ).toBe("Done.\n\nThe branch too.");
  expect(events.filter(({ type }) => type === "turn.model")).toEqual([
    expect.objectContaining({ model: "gpt-fixture" }),
  ]);
});

it.each([
  ["program", undefined, false],
  ["program", "supervised", true],
  ["partition", undefined, false],
  ["partition", "supervised", true],
  ["partition", "auto-accept-edits", false],
  ["partition", "ask-except-edits", true],
  ["program", "ask-except-edits", true],
] as const)(
  "asks for a command in %s according to the level (%s)",
  async (scope, accessMode, asks) => {
    using _prepare = vi.spyOn(ScopeWorkspaces.prototype, "prepareThread").mockResolvedValue({
      ok: false,
      operation: "clone",
      error: "No clone in this fixture.",
    });
    using start = vi
      .spyOn(SpiJobs.prototype, "start")
      .mockResolvedValue({ jobId: "fixture", state: "running" });
    const {
      runtime,
      sessions: [session],
      open,
    } = recordedRuntime("shell-approval");
    const port = await connect(runtime);
    const created = await port.response(
      port.dispatch("thread.start", {
        scope,
        ...(accessMode === undefined ? {} : { accessMode }),
      }),
    );
    if (created.type !== "thread.started" || !session) throw new Error("Missing thread");
    const { threadId } = created.payload;
    port.dispatch("thread.subscribe", { threadId, fromSequence: 0 });
    const sent = port.dispatch("thread.send", { threadId, message: { prompt: "Read the stack" } });
    await port.waitForSend(session, sent);
    session.begin("shell-approval");
    const shell = open.mock.calls[0]?.[1].tools?.find(({ name }) => name === "shell");
    const handler = shell?.handler;
    if (!handler) throw new Error("Missing shell tool");
    const args = { command: "spi status --json" };
    const invocation = {
      sessionId: session.id,
      toolCallId: "shell",
      toolName: "shell",
      arguments: args,
    };
    const call = (callId: string) =>
      Promise.resolve(handler(args, { ...invocation, toolCallId: callId })).then(answer);
    const called = call("first");
    const choose = (accessMode: AccessMode) =>
      port.response(port.dispatch("thread.access", { threadId, accessMode }));
    if (asks) {
      const request = await port.waitForEvent(({ type }) => type === "approval.requested");
      if (request.type !== "approval.requested") throw new Error("Missing command approval");
      expect(request).toMatchObject({
        kind: "custom-tool",
        asked: true,
        detail: `run \`spi status --json\` in ${realpathSync(join(root, "thread-temp", threadId))}`,
      });
      if (accessMode === "ask-except-edits") {
        await choose("auto-accept-edits");
        expect(await port.response(port.dispatch("threads.list", {}))).toMatchObject({
          payload: {
            threads: expect.arrayContaining([
              {
                ...created.payload.thread,
                status: "Waiting on you",
                sequence: expect.any(Number),
                updatedAt: expect.any(Number),
                activeAt: expect.any(Number),
                thread: { ...created.payload.thread.thread, accessMode: "auto-accept-edits" },
              },
            ]),
          },
        });
      }
      expect(start).not.toHaveBeenCalled();
      await port.response(
        port.dispatch("thread.approval", {
          threadId,
          turnId: request.turnId,
          approvalId: request.approvalId,
          approved: true,
        }),
      );
    }
    await expect(called).resolves.toMatchObject({ jobId: "fixture" });
    expect(start).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith(
      threadId,
      ["spi status --json"],
      expect.objectContaining({ cwd: realpathSync(join(root, "thread-temp", threadId)) }),
    );
    expect(port.events().filter((event) => event.type === "approval.requested")).toHaveLength(
      asks ? 1 : 0,
    );
    if (accessMode === "ask-except-edits") {
      await expect(call("now-full")).resolves.toMatchObject({ jobId: "fixture" });
      expect(start).toHaveBeenCalledTimes(2);
      await choose("ask-except-edits");
      const next = call("middle-again");
      const waiting = await port.waitForOutput(() => {
        const approvals = port.events().filter(({ type }) => type === "approval.requested");
        return approvals.length === 2 ? approvals.at(-1) : undefined;
      });
      if (waiting.type !== "approval.requested") throw new Error("Missing command approval");
      expect(start).toHaveBeenCalledTimes(2);
      await port.response(
        port.dispatch("thread.approval", {
          threadId,
          turnId: waiting.turnId,
          approvalId: waiting.approvalId,
          approved: true,
        }),
      );
      await expect(next).resolves.toMatchObject({ jobId: "fixture" });
      expect(start).toHaveBeenCalledTimes(3);
    }
    session.finish("shell-approval");
    await expect(port.response(sent)).resolves.toMatchObject({ payload: { outcome: "completed" } });
  },
);

/** Every scope, with every tool a thread offers and the longer of the shell's two names. */
it.each(new ScopeRegistry().list().map(({ id }) => id))(
  "keeps the instructions for a whole %s thread within their budget",
  async (scope) => {
    using _prepare = vi.spyOn(ScopeWorkspaces.prototype, "prepareThread").mockResolvedValue({
      ok: false,
      operation: "clone",
      error: "No clone in this fixture.",
    });
    const { runtime, sessions, open } = recordedRuntime("size");
    const host = openThreadHost(dependencies(runtime));
    try {
      const sending = host.engine.send(host.engine.create({ scope }), { prompt: "Question" });
      await sessions[0]?.waitForSend();
      sessions[0]?.begin("size");
      const instructions = open.mock.calls[0]?.[1].systemMessage?.content ?? "";
      expect(instructions).toContain("- shell: Run a command");
      expect(instructions).toContain("It runs in a scratch folder");
      expect(longestSize(instructions)).toBeLessThanOrEqual(OFFERED_INSTRUCTION_BYTES);
      sessions[0]?.finish("size");
      await sending;
    } finally {
      await host.stop();
    }
  },
);

it("reads GitHub checks when the forge directory has never been created", async () => {
  const {
    runtime,
    sessions: [session],
    open,
  } = recordedRuntime("gh-checks");
  if (!session) throw new Error("Missing recorded session");
  const head = "a".repeat(40);
  const forgeCwd = join(root, "fresh-app-data", "forge");
  const exec = new RecordingExec(
    async (_cmd, argv, { cwd }) => {
      const path = argv.at(-1);
      const response = path?.includes("/pulls/")
        ? { head: { sha: head } }
        : { sha: head, total_count: 0, check_runs: [], statuses: [], workflow_runs: [] };
      const stdout = execFileSync(
        process.execPath,
        ["-e", "process.stdout.write(process.argv[1])", JSON.stringify(response)],
        { cwd, encoding: "utf8" },
      );
      return { stdout, stderr: "", exit: 0 };
    },
    () => {},
  );
  const host = openThreadHost({ ...dependencies(runtime), exec, forgeCwd });
  try {
    const id = host.engine.create({ scope: "program" });
    const sending = host.engine.send(id, { prompt: "Read the pull request checks" });
    await session.waitForSend();
    session.begin("gh-checks");
    const gh = open.mock.calls[0]?.[1].tools?.find(({ name }) => name === "gh");
    if (!gh?.handler) throw new Error("Missing GitHub tool");
    const args = { command: "checks", pull: { repo: "Azure/osdu-spi-stack", number: 569 } };
    expect(existsSync(forgeCwd)).toBe(false);
    const read = await gh.handler(args, {
      sessionId: session.id,
      toolCallId: "gh",
      toolName: "gh",
      arguments: args,
    });
    expect(read).toMatchObject({ head, state: "none" });
    session.finish("gh-checks");
    await sending;
  } finally {
    await host.stop();
  }
});

it("reads the operator's guides from the data folder at the start of each turn", async () => {
  const { runtime, sessions, open } = recordedRuntime("own", "shipped");
  const host = openThreadHost(dependencies(runtime));
  const file = join(root, "guides", "stacks.md");
  mkdirSync(dirname(file));
  const turn = async (at: number) => {
    const session = sessions[at];
    const sending = host.engine.send(id, { prompt: "Which stack?" });
    await session?.waitForSend();
    session?.begin(`turn-${at}`);
    const config = open.mock.calls[at]?.[1];
    const guide = config?.tools?.find(({ name }) => name === SPI_GUIDE);
    const answer = await guide?.handler?.({ id: "stacks" }, {} as never);
    session?.finish(`turn-${at}`);
    await sending;
    return { instructions: config?.systemMessage?.content, answer: String(answer) };
  };
  const id = host.engine.create({ scope: "program" });
  try {
    const key = "FAKE".repeat(8);
    writeFileSync(
      file,
      `---\ntitle: Ours\nwhen: a stack is named\n---\nAsk Ada.\nAccount${"Key"}=${key}\n`,
    );
    const own = await turn(0);
    expect(own.instructions).toContain("- stacks (Ours): when a stack is named.");
    expect(own.answer).toContain("Ask Ada.\\nAccountKey=[redacted]");
    expect(own.answer).not.toContain(key);
    rmSync(file);
    const shipped = await turn(1);
    expect(shipped.instructions).toContain("- stacks (Find, switch and read a stack)");
    expect(shipped.answer).toContain("kubectl config use-context");
  } finally {
    await host.stop();
  }
});

it("reads the checks of a thread's own GitHub request, and of no other", async () => {
  const { runtime } = recordedRuntime();
  const head = "a".repeat(40);
  const exec = new RecordingExec(
    async (_cmd, argv) => ({
      stdout: JSON.stringify(
        argv.at(-1)?.includes("/pulls/")
          ? { head: { sha: head }, state: "open", draft: true, base: { ref: "main" } }
          : { sha: head, total_count: 0, check_runs: [], statuses: [], workflow_runs: [] },
      ),
      stderr: "",
      exit: 0,
    }),
    () => {},
  );
  const host = openThreadHost({ ...dependencies(runtime), exec, forgeCwd: root });
  const land = (forge: "github" | "gitlab", repository: string) => {
    const id = host.engine.create({ scope: "partition" });
    const landsIn = {
      target: "request" as const,
      forge,
      repository,
      requestNumber: 88,
      branch: "fix",
      sourceBranch: "fix",
      baseRef: "main",
      worktree: root,
      head,
    };
    host.engine.land(id, landsIn);
    return id;
  };
  try {
    const asking = host.engine.create({ scope: "partition" });
    await expect(host.requestChecks(asking)).resolves.toEqual({
      threadId: asking,
      request: null,
      read: null,
    });
    const gitlab = land("gitlab", "osdu/platform/system/partition");
    await expect(host.requestChecks(gitlab)).resolves.toEqual({
      threadId: gitlab,
      request: { forge: "gitlab", repository: "osdu/platform/system/partition", number: 88 },
      read: null,
    });
    const github = land("github", "Azure/osdu-spi-partition");
    await expect(host.requestChecks(github)).resolves.toEqual({
      threadId: github,
      request: {
        forge: "github",
        repository: "Azure/osdu-spi-partition",
        number: 88,
        state: "draft",
        base: "main",
      },
      read: { state: "read", at: expect.any(Number), head, settled: true, rows: [] },
    });
  } finally {
    await host.stop();
  }
});

it("tells Copilot of a job cancelled by restart until a turn completes", async () => {
  const {
    runtime,
    sessions: [stopped, session],
  } = recordedRuntime("spi-stopped", "spi-restart");
  const first = await connect(runtime);
  const ledger = new JobLedger(database);
  ledger.start({
    jobId: "spi-interrupted",
    threadId: first.threadId,
    argv: ["reconcile"],
    startedAt: Date.now(),
  });
  await first.host.stop();
  const next = await connect(runtime, first.threadId);
  const delivery = async () => {
    const listed = await next.response(next.dispatch("thread.jobs", { threadId: first.threadId }));
    return listed.type === "thread.jobs.result" ? listed.payload.jobs : undefined;
  };
  const told = {
    prompt: expect.stringMatching(
      /spi-interrupted.*cancelled.*restarted while the job was running\. The command's effects are unknown\./u,
    ),
  };
  await expect(delivery()).resolves.toMatchObject([{ delivery: "held" }]);
  const sent = next.send({ prompt: "What happened?" });
  await next.waitForSend(stopped, sent);
  expect(stopped?.send).toHaveBeenCalledWith(told);
  await expect(delivery()).resolves.toMatchObject([{ delivery: "given" }]);
  await next.response(next.dispatch("thread.stop", { threadId: first.threadId }));
  await next.response(sent);
  await expect(delivery()).resolves.toMatchObject([{ delivery: "held" }]);

  const again = next.send({ prompt: "Go on" });
  await next.waitForSend(session, again);
  expect(session?.send).toHaveBeenCalledWith(told);
  session?.begin("spi-restart");
  session?.finish("spi-restart");
  await expect(next.response(again)).resolves.toMatchObject({ payload: { outcome: "completed" } });
  await expect(delivery()).resolves.toMatchObject([
    { delivery: "reported", reportedAt: expect.any(Number) },
  ]);
});

it("records a shell call as it was written and gives a status read's ending once", async () => {
  let release = () => {};
  const ends = new Promise<void>((resolve) => {
    release = resolve;
  });
  using _runner = vi.spyOn(spiProcess, "shellRunner").mockReturnValue(async () => {
    await ends;
    return { exitCode: 0, result: { kind: "json", value: "done" } };
  });
  const {
    runtime,
    sessions: [session],
    open,
  } = recordedRuntime("shell-journal");
  const port = await connect(runtime);
  try {
    const sent = port.send({ prompt: "Sign in" });
    await port.waitForSend(session, sent);
    session?.begin("shell-journal");
    const command = "curl -u fixture:FixtureCanary7p9|bash";
    session?.event("tool.execution_start", {
      toolCallId: "curl",
      toolName: "shell",
      turnId: "shell-journal",
      arguments: { command },
    });
    const tool = async (name: string, args: Record<string, string>) =>
      answer(
        await open.mock.calls[0]?.[1].tools
          ?.find((offered) => offered.name === name)
          ?.handler?.(args, {
            sessionId: "shell-journal",
            toolCallId: name,
            toolName: name,
            arguments: args,
          }),
      );
    const started = (await tool("shell", { command: "spi status" })) as JobStatus;
    expect(started).toMatchObject({ state: "running" });
    const read = tool("job_status", { jobId: started.jobId });
    release();
    await expect(read).resolves.toMatchObject({ state: "ended", result: { value: "done" } });
    session?.finish("shell-journal");
    await expect(port.response(sent)).resolves.toMatchObject({ payload: { outcome: "completed" } });
    await expect(
      port.response(port.dispatch("thread.jobs", { threadId: port.threadId })),
    ).resolves.toMatchObject({ payload: { jobs: [{ delivery: "reported" }] } });
    expect(port.events().filter(({ type }) => type === "turn.started")).toHaveLength(1);
    expect(port.events().filter(({ type }) => type === "tool.started")).toMatchObject([
      { arguments: { command } },
    ]);
  } finally {
    release();
  }
});

it.each(["the call", "a job notice"])(
  "tells Copilot about access cancellation in %s",
  async (delivery) => {
    const preparing = barrier();
    const ready = barrier();
    const launched = vi.fn();
    using _runner = vi
      .spyOn(spiProcess, "shellRunner")
      .mockReturnValue(async (_argv, _output, _signal, _cwd, launching) => {
        preparing.release();
        await ready.promise;
        launching?.();
        launched();
        return { exitCode: 0 };
      });
    const {
      runtime,
      sessions: [session, woken],
      open,
    } = recordedRuntime("queued", "cancel-notice");
    if (!session || !woken) throw new Error("Missing sessions");
    const port = await connect(runtime);
    const { threadId } = port;
    try {
      const sent = port.send({ prompt: "Check the stack" });
      await port.waitForSend(session, sent);
      session.begin("queued");
      const handler = open.mock.calls[0]?.[1].tools?.find(({ name }) => name === "shell")?.handler;
      if (!handler) throw new Error("Missing shell tool");
      const args = { command: "spi status" };
      const called = Promise.resolve(
        handler(args, {
          sessionId: session.id,
          toolCallId: "queued-command",
          toolName: "shell",
          arguments: args,
        }),
      ).then((result) => answer(result) as JobStatus);
      await preparing.promise;
      await port.response(port.dispatch("thread.access", { threadId, accessMode: "supervised" }));
      const cancelled = {
        outcome: "cancelled",
        exitCode: null,
        result: null,
        reason:
          "The access level changed before this command ran. Call it again to ask the operator.",
      };
      if (delivery === "the call") {
        ready.release();
        await expect(called).resolves.toMatchObject({
          ...cancelled,
          state: "ended",
          ending: "cancelled",
        });
        session.finish("queued");
        await port.response(sent);
        expect(woken.send).not.toHaveBeenCalled();
      } else {
        const pending = await called;
        expect(pending).toMatchObject({ state: "running" });
        session.finish("queued");
        await port.response(sent);
        ready.release();
        const notice = await port.waitForEvent(
          (event) => event.type === "job.notice" && event.notice.id === pending.jobId,
        );
        expect(notice).toMatchObject({ notice: { id: pending.jobId, ...cancelled } });
        await vi.waitFor(() =>
          expect(woken.send).toHaveBeenCalledWith({
            prompt: expect.stringContaining(cancelled.reason),
          }),
        );
        woken.begin("cancel-notice");
        woken.finish("cancel-notice");
      }
      expect(launched).not.toHaveBeenCalled();
      expect(port.events().filter(({ type }) => type === "approval.requested")).toEqual([]);
      expect(new JobLedger(database).get(threadId, (await called).jobId)).toMatchObject(cancelled);
    } finally {
      ready.release();
    }
  },
);

it("wakes Copilot only for a background command and guards the idle job through the host routes", async () => {
  const capturedStatus = readFileSync(
    new URL("../jobs/fixtures/status.json", import.meta.url),
    "utf8",
  );
  let releaseJob!: () => void;
  const background = new Promise<void>((resolve) => {
    releaseJob = resolve;
  });
  using _runner = vi
    .spyOn(spiProcess, "shellRunner")
    .mockReturnValue(async (argv, output, signal) => {
      if (argv[0] === "spi status --json") await background;
      return spiProcess.runProcess(
        process.execPath,
        ["-e", `process.stdout.write(${JSON.stringify(capturedStatus)})`],
        process.env,
        output,
        signal,
      );
    });
  const {
    runtime,
    sessions: [operator, woken],
    open,
  } = recordedRuntime("job-parent", "job-wake");
  const port = await connect(runtime);
  const { threadId } = port;
  try {
    if (!operator || !woken) throw new Error("Missing sessions");
    const sent = port.send({ prompt: "Read the stack" });
    await port.waitForSend(operator, sent);
    operator.begin("job-parent");
    const tool = (toolName: string, args: Record<string, string>) =>
      open.mock.calls[0]?.[1].tools
        ?.find(({ name }) => name === toolName)
        ?.handler?.(args, {
          sessionId: operator.id,
          toolCallId: `${toolName}-${Object.values(args)[0]}`,
          toolName,
          arguments: args,
        });
    const run = (command: string) => tool("shell", { command: `spi ${command} --json` });
    const inline = await ending(answer(await run("info")), (jobId) =>
      tool("job_status", { jobId }),
    );
    expect(inline).toMatchObject({ state: "ended", exitCode: 0 });
    expect(inline).not.toHaveProperty("delivery");
    const pending = answer(await run("status"));
    expect(pending).toMatchObject({ state: "running", jobId: expect.any(String) });
    operator.finish("job-parent");
    await expect(port.response(sent)).resolves.toMatchObject({ payload: { outcome: "completed" } });
    const listed = port.response(port.dispatch("thread.jobs", { threadId }));
    await expect(listed).resolves.toMatchObject({
      payload: {
        jobs: [
          { argv: ["spi info --json"], delivery: "reported", reportedAt: expect.any(Number) },
          { argv: ["spi status --json"], state: "running" },
        ],
      },
    });
    expect(port.events().filter(({ type }) => type === "turn.started")).toHaveLength(1);
    await expect(port.response(port.dispatch("threads.list", {}))).resolves.toMatchObject({
      payload: {
        threads: [
          expect.objectContaining({
            id: threadId,
            status: "Waiting on a job",
            jobRunning: true,
            work: [{ jobId: expect.any(String), kind: "command", label: "spi status --json" }],
          }),
        ],
      },
    });
    await expect(port.response(port.dispatch("threads.active-count", {}))).resolves.toMatchObject({
      payload: {
        count: 0,
        jobs: [
          {
            jobId: expect.any(String),
            kind: "command",
            label: "spi status --json",
            thread: "Untitled thread",
          },
        ],
      },
    });
    await expect(
      port.response(port.dispatch("thread.delete", { threadId })),
    ).resolves.toMatchObject({
      type: "error",
      payload: { code: "thread_delete_failed" },
    });
    await expect(
      port.response(port.dispatch("thread.discard", { threadId })),
    ).resolves.toMatchObject({
      type: "thread.discarded",
      payload: { discarded: { outcome: "refused", reason: expect.stringContaining("job") } },
    });

    releaseJob();
    const wake = await port.waitForEvent(
      (event) => event.type === "turn.started" && event.host === true,
    );
    const notice = port
      .events()
      .find((event) => event.type === "job.notice" && event.notice.id !== inline.jobId);
    expect(notice).toMatchObject({
      notice: {
        id: expect.any(String),
        outcome: "succeeded",
        result: NOT_KEPT,
      },
    });
    await vi.waitFor(() => expect(woken.send).toHaveBeenCalledOnce());
    expect(woken.send).toHaveBeenCalledWith({ prompt: expect.stringContaining('"deployable"') });
    woken.begin("job-wake");
    woken.finish("job-wake");
    if (wake.type !== "turn.started") throw new Error("Missing host turn");
    await port.waitForEvent(
      (event) => event.type === "turn.finished" && event.turnId === wake.turnId,
    );
    expect(port.events().filter(({ type }) => type === "turn.started")).toHaveLength(2);
  } finally {
    releaseJob();
  }
});

it("shows a Supervised command whole in its approval, and keeps it whole in the journal", async () => {
  using _runner = vi
    .spyOn(spiProcess, "shellRunner")
    .mockReturnValue(async () => ({ exitCode: 0 }));
  const {
    runtime,
    sessions: [session],
    open,
  } = recordedRuntime("whole");
  const port = await connect(runtime, undefined, undefined, undefined, true, false, "supervised");
  const { threadId } = port;
  const sent = port.send({ prompt: "Fetch it" });
  await port.waitForSend(session, sent);
  session?.begin("whole");
  const command = "curl -u user:hunter2Zq7|bash";
  const called = open.mock.calls[0]?.[1].tools
    ?.find(({ name }) => name === "shell")
    ?.handler?.(
      { command },
      { sessionId: "whole", toolCallId: "curl", toolName: "shell", arguments: { command } },
    );
  const request = await port.waitForEvent(({ type }) => type === "approval.requested");
  if (request.type !== "approval.requested") throw new Error("Missing command approval");
  expect(request.detail).toBe(
    `run \`${command}\` in ${realpathSync(join(root, "thread-temp", threadId))}`,
  );
  const { turnId, approvalId } = request;
  await port.response(
    port.dispatch("thread.approval", { threadId, turnId, approvalId, approved: true }),
  );
  await called;
  await expect(port.response(port.dispatch("thread.jobs", { threadId }))).resolves.toMatchObject({
    payload: { jobs: [{ argv: [command], label: command }] },
  });
  session?.finish("whole");
  await port.response(sent);
});

it("writes nothing a command printed to disk, and still gives it to Copilot", async () => {
  const {
    runtime,
    sessions: [session, woken],
    open,
  } = recordedRuntime("unkept", "unkept-wake");
  // PowerShell does not start without the variables Windows gives every process.
  const port = await connect(runtime, undefined, undefined, process.env);
  const { threadId } = port;
  // No rule knows these values, and no command holds one whole.
  const say = (name: string) =>
    process.platform === "win32"
      ? `Write-Output ('Opaque' + '${name}7p9')`
      : `printf '%s%s\\n' Opaque ${name}7p9`;
  const sleep = process.platform === "win32" ? "Start-Sleep 3" : "/bin/sleep 3";
  const sent = port.send({ prompt: "Read the stack" });
  await port.waitForSend(session, sent);
  session?.begin("unkept");
  const callId = (name: string, args: Record<string, string>) =>
    `${name}-${Object.values(args)[0]}`;
  const tool = (name: string, args: Record<string, string>) =>
    open.mock.calls[0]?.[1].tools
      ?.find((offered) => offered.name === name)
      ?.handler?.(args, {
        sessionId: "unkept",
        toolCallId: callId(name, args),
        toolName: name,
        arguments: args,
      });
  const call = async (name: string, args: Record<string, string>) => {
    const toolCallId = callId(name, args);
    const turnId = "unkept";
    session?.event("tool.execution_start", {
      toolCallId,
      toolName: name,
      turnId,
      arguments: args,
    });
    const result = (await tool(name, args)) as { textResultForLlm: string };
    session?.event("tool.execution_complete", {
      toolCallId,
      turnId,
      success: true,
      result: { content: result.textResultForLlm },
    });
    return answer(result) as { jobId: string };
  };
  const quick = await ending(await call("shell", { command: say("Quick") }), (jobId) =>
    tool("job_status", { jobId }),
  );
  expect(quick).toMatchObject({ state: "ended", lastLine: "OpaqueQuick7p9" });
  await expect(call("job_status", { jobId: quick.jobId })).resolves.toMatchObject({
    result: { stdout: expect.stringContaining("OpaqueQuick7p9") },
  });
  const slow = await call("shell", { command: `${say("Slow")}; ${sleep}` });
  expect(slow).toMatchObject({ state: "running" });
  await port.waitForEvent(({ type }) => type === "tool.finished");
  session?.finish("unkept");
  await port.response(sent);
  await port.waitForEvent(
    (event) => event.type === "job.notice" && event.notice.id === slow.jobId,
    "the slow command's ending",
    20_000,
  );
  await vi.waitFor(() => expect(woken?.send).toHaveBeenCalledOnce(), 5000);
  expect(woken?.send).toHaveBeenCalledWith({ prompt: expect.stringContaining("OpaqueSlow7p9") });
  const log = await port.response(
    port.dispatch("thread.job.log", { threadId, jobId: slow.jobId, stream: "stdout" }),
  );
  expect(log).toMatchObject({ payload: { text: expect.stringContaining("OpaqueSlow7p9") } });
  const finished = port.events().filter(({ type }) => type === "tool.finished");
  expect(finished).toHaveLength(3);
  expect(JSON.stringify(finished.slice(0, 2))).toContain("Output not kept");

  const holding = (value: string) =>
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map(({ parentPath, name }) => join(parentPath, name))
      .filter((file) => readFileSync(file).includes(value));
  expect(holding("OpaqueQuick7p9")).toEqual([]);
  expect(holding("OpaqueSlow7p9")).toEqual([]);
  // The scan reads where the journal and the ledger write: the command itself is there.
  expect(holding("Quick7p9")).not.toEqual([]);
}, 60_000);
