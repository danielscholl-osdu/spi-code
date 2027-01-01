// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { JournalOutputRedactor } from "./redaction.js";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | {
      readonly [key: string]: JsonValue;
    };

export interface ThreadDefinition {
  scope: string;
  title?: string;
  /** The item the thread started from. */
  subject?: string;
  /** The thread this one continues. */
  parent?: string;
  /** Only in an old journal: the template commit the thread followed. */
  rollout?: string;
  startedOn?: "upstream";
  landsIn?: ThreadLanding;
  request?: ThreadRequest;
  pushedHead?: string;
  /** The operator's access choice. A thread with no choice uses Full access. */
  accessMode?: AccessMode;
}

export interface ThreadRequest {
  forge: "github" | "gitlab";
  repository: string;
  requestNumber: number;
  url: string;
  draft?: boolean;
}

export interface ThreadPush {
  head: string;
  request?: ThreadRequest;
  branch?: string;
  /** The fork's origin, or the operator's own GitLab fork. */
  remote?: "origin" | "operator-fork";
  /** This push opened the request. */
  opened?: true;
  by?: "copilot";
}

export type LandingTarget = "fork-main" | "fork-integration" | "upstream";
export type LandingRequest =
  | { target: "asking" }
  | { target: LandingTarget }
  | {
      target: "request";
      forge: "github" | "gitlab";
      repository: string;
      requestNumber: number;
      branch: string;
      head: string;
    };

export type ThreadLanding =
  | { target: "asking" }
  | {
      target: LandingTarget;
      branch: string;
      baseRef: string;
      worktree: string;
      head: string;
    }
  | {
      target: "request";
      branch: string;
      baseRef: string;
      worktree: string;
      head: string;
      forge: "github" | "gitlab";
      repository: string;
      requestNumber: number;
      sourceBranch: string;
    };

export interface ThreadAttachment {
  name: string;
  content: string;
}

/** `steer`: Copilot reads it at the running turn's next step. `next`: it waits for the next turn. */
export type DeliveryMode = "steer" | "next";

export interface ThreadAgent {
  id: string;
  name: string;
  state: "running" | "waiting" | "done" | "failed";
  brief?: string | undefined;
  note?: string | undefined;
  model?: string | undefined;
  steps?: readonly string[] | undefined;
  answer?: string | undefined;
  startedAt: number;
  endedAt?: number | undefined;
}

export interface ThreadMessage {
  prompt: string;
  attachments?: readonly ThreadAttachment[];
  model?: string;
  reasoningEffort?: string;
  fusionTier?: "standard" | "high" | "max";
}

export interface TurnRequest {
  threadId: string;
  thread: Readonly<ThreadDefinition>;
  turnId: string;
  message: Readonly<ThreadMessage>;
  signal: AbortSignal;
}

export interface ThreadWorkspace {
  cwd: string;
}

export interface ThreadContext {
  instructions: string;
  attachments: readonly ThreadAttachment[];
}

type Prepared<T> = T | Promise<T>;
/** How a workspace is being made ready: copied for the first time, or brought up to date. */
export type WorkspaceOperation = "clone" | "fetch";
/** Lets a provider journal when it is preparing the turn's workspace. */
export interface WorkspacePreparation {
  started(operation: WorkspaceOperation): void;
  /** `failure`: why there is no copy of the code, when the turn runs without one. */
  finished(failure?: string): void;
}
export interface WorkspaceProvider {
  resolve(request: TurnRequest, preparation: WorkspacePreparation): Prepared<ThreadWorkspace>;
}
export interface ContextProvider {
  prepare(request: TurnRequest): Prepared<ThreadContext>;
}
export interface ToolProvider<Tool> {
  offer(request: TurnRequest, workspace: ThreadWorkspace): Prepared<readonly Tool[]>;
}
export interface ThreadTransport {
  send(events: readonly ThreadEvent[]): void;
  /** The journal could not be read or sent, so no later batch comes. */
  failed?(): void;
}

export interface RuntimeTurn<Tool> extends TurnRequest {
  workspace: ThreadWorkspace;
  context: ThreadContext;
  tools: readonly Tool[];
}

export interface ToolStart {
  callId: string;
  name: string;
  kind: "command" | "tool";
  arguments: JsonValue;
  /** Recorded as given, for a command the operator reads as it runs. */
  verbatim?: true;
}

export interface ToolResult {
  callId: string;
  outcome: "completed" | "failed";
  /** The sandbox refused a failed call, so it reached nothing. */
  blocked?: "sandbox";
  result: JsonValue;
}

/** A runtime can submit ordered raw text chunks instead of a complete structured result. */
export type ToolCompletion =
  | ToolResult
  | (Omit<ToolResult, "result"> & {
      resultChunks: Iterable<string>;
    });

export interface ApprovalRequest {
  approvalId: string;
  kind: string;
  detail: string;
  path?: string;
  diff?: string;
  reason?: string;
  /** The detail is recorded as given, for a command the operator reads as it runs. */
  verbatim?: true;
  /** Whether this request is waiting for the operator; false denotes a host decision. */
  asked?: boolean;
}

export type AccessMode = "supervised" | "ask-except-edits" | "auto-accept-edits";

export interface ApprovalCheck {
  readonly signal: AbortSignal;
  /** Whether a decision the host made still holds when the runtime can pass it on. */
  readonly stands?: () => boolean;
  /**
   * Registers the journal decision for when the runtime can pass the approval on. It answers
   * "decide again" when a host decision no longer stands, so the request needs a new one.
   */
  onConfirmed(accept: () => boolean | "decide again"): void;
}

type FusionProgress = "drafting" | "reviewing" | "revising";

export interface RuntimeEvents {
  delta(text: string): void;
  /** Copilot is reasoning. Carries no text: nothing it reasons is journaled. */
  thinking(phase?: FusionProgress): void;
  toolStarted(call: ToolStart): void;
  toolFinished(result: ToolCompletion): void;
  /** The model answering this turn, as the runtime reports it. */
  model?(name: string): void;
  /** Takes the operator's waiting steer messages; each is journaled as read by this turn. */
  takeSteering?(): readonly ThreadMessage[];
  requestApproval(
    request: ApprovalRequest,
    decision?: boolean,
    check?: ApprovalCheck,
  ): Promise<boolean>;
}

export type RuntimeStop = { outcome: "stopped"; reason: "refused-tool" };

export interface ThreadRuntime<Tool> {
  /**
   * Run only the supplied turn. Resume sessions with pending-work continuation disabled
   * and forward only this turn's events. On abort, settle once the session can accept another turn.
   */
  run(
    input: RuntimeTurn<Tool>,
    events: RuntimeEvents,
  ): Promise<void> | Promise<RuntimeStop | undefined>;
}

export interface ThreadEngineOptions<Tool> {
  runtime: ThreadRuntime<Tool>;
  workspace: WorkspaceProvider;
  context: ContextProvider;
  tools: ToolProvider<Tool>;
  /** Supply the journal profile from createToolOutputRedactor to include host-known secrets. */
  redactor?: JournalOutputRedactor;
  onUnreadableThread?(id: string): void;
  hasRunningJob?(id: string): boolean;
  /** What an ended job returned, when the host holds more than the journal does. */
  jobResult?(threadId: string, jobId: string): JsonValue | undefined;
  onHostTurnChanged?(): void;
  /** Synchronous host writes made in the legacy tombstone's journal-removal transaction. */
  recoverDeletedThread?(id: string): void;
}

type InterruptionReason = "restart" | "shutdown" | "host-interrupted";
type StopReason = RuntimeStop["reason"] | "operator";
type CancelReason = InterruptionReason | StopReason | "turn-ended";

export interface JobNotice {
  id: string;
  outcome: "succeeded" | "failed" | "cancelled";
  result: JsonValue;
  exitCode: number | null;
  reason?: string;
}

/** held: no turn has the ending; given: the running turn does; reported: a turn given it completed. */
export interface JobDelivery {
  delivery: "held" | "given" | "reported";
  reportedAt?: number;
}

type TurnEvent = { turnId: string } & (
  | {
      type: "turn.started";
      messageId: string;
      host?: true;
      /** Only in an old journal: the endings up to here went to the turn, whatever its outcome. */
      jobNoticesThrough?: number;
    }
  /** The turn has a job's ending, from its start or from a tool's result. */
  | { type: "job.given"; jobId: string }
  | { type: "workspace.started"; operation: WorkspaceOperation }
  | { type: "workspace.finished"; failure?: string }
  | { type: "message.steered"; messageId: string }
  | { type: "turn.model"; model: string }
  | { type: "assistant.thinking"; phase?: FusionProgress }
  | { type: "assistant.delta"; text: string }
  | ({ type: "tool.started" } & ToolStart)
  | ({ type: "tool.finished"; resultBytes: number; durationMs: number } & ToolResult)
  | {
      type: "tool.cancelled";
      callId: string;
      reason: CancelReason;
      durationMs: number;
      processState?: "not known";
      effectState?: "not known";
    }
  | ({ type: "approval.requested" } & ApprovalRequest)
  | { type: "approval.resolved"; approvalId: string; approved: boolean; reason?: string }
  | { type: "approval.cancelled"; approvalId: string; reason: CancelReason }
  | ({ type: "turn.finished"; partialTextSeen?: "not known" } & TurnEnd)
);

export type TurnEnd =
  | { outcome: "completed"; cardSummaryThrough?: number }
  | { outcome: "failed"; failure?: string }
  | { outcome: "stopped"; reason: StopReason }
  | { outcome: "cancelled"; reason: InterruptionReason };
export type TurnOutcome = TurnEnd["outcome"];

type ThreadNoteKind = "progress" | "stop" | "done" | "receipt";

export interface ThreadCard {
  id: string;
  threadId: string;
  tool: string;
  tier: "change" | "consequential";
  target: { repo: string; label: string };
  args: JsonValue;
  bindings: readonly { name: string; value: JsonValue }[];
  state:
    | "pending"
    | "approved"
    | "waiting"
    | "binding failed"
    | "executing"
    | "applied"
    | "not applied"
    | "unknown"
    | "declined"
    | "invalidated";
  approvedAt?: number | undefined;
  outcome?:
    | {
        runUrl?: string | undefined;
        reason?: string | undefined;
        lookup?: JsonValue | undefined;
        workflowResult?: string | undefined;
        mergeSha?: string | undefined;
        merge?:
          | {
              source: "receipt" | "observed" | "outside";
              mergedBy: { id: number; login: string };
            }
          | undefined;
      }
    | undefined;
}

export type CardEvent =
  | { type: "card.raised"; card: ThreadCard }
  | { type: "card.state"; card: ThreadCard };

/** Only in an old journal. */
interface PhaseEvent {
  type: "phase.changed";
  phaseId: string;
  action:
    | "raised"
    | "approved"
    | "declined"
    | "invalidated"
    | "pause"
    | "resume"
    | "hold"
    | "keep-waiting"
    | "read-again"
    | "finish-first"
    | "end"
    | "supersede"
    | "finished"
    | "done";
  by: string;
}

export type JournalEntry =
  | { type: "thread.created"; thread: ThreadDefinition }
  | {
      type: "thread.settled";
      reason: "operator" | "inactivity";
      settledAt: number;
      held?: boolean;
    }
  | { type: "thread.unsettled"; reason: "operator"; restore?: true }
  | { type: "thread.seen"; seenSequence: number }
  | { type: "thread.sandbox"; message: string; report?: "confined" }
  /** Only in an old journal. */
  | { type: "thread.note"; text: string; kind: ThreadNoteKind }
  | { type: "thread.landed"; landsIn: ThreadLanding; request?: ThreadRequest }
  | ({ type: "thread.pushed" } & ThreadPush)
  | { type: "thread.renamed"; title: string }
  | { type: "thread.access-changed"; accessMode: AccessMode }
  | { type: "thread.discarded"; branch: string }
  | { type: "agent.state"; agent: ThreadAgent }
  | { type: "thread.deleted" }
  | { type: "thread.stopped" }
  /** `held`: the ending starts no turn; it waits for the operator's next message. */
  | { type: "job.notice"; notice: JobNotice; held?: true }
  | { type: "message.sent"; messageId: string; message: ThreadMessage; steer?: true }
  | { type: "message.cancelled"; messageId: string; reason: InterruptionReason | "operator" }
  | CardEvent
  | PhaseEvent
  | TurnEvent;

export type ThreadEvent = JournalEntry & { threadId: string; sequence: number; at: number };
export type EventOf<Type extends ThreadEvent["type"]> = Extract<ThreadEvent, { type: Type }>;

export type ThreadStatus =
  | "Waiting on you"
  | "Working"
  | "Waiting on a job"
  | "Open"
  | "Settled"
  | "Can't be read";

export interface TimelineMessage {
  id: string;
  message: Readonly<ThreadMessage>;
  status: "queued" | "started" | "steered" | "cancelled";
}

export interface TimelineTurn {
  id: string;
  messageId: string;
  text: string;
  outcome: "running" | TurnOutcome;
  stopReason?: StopReason;
  failure?: string;
  partialTextSeen?: "not known";
  tools: TimelineTool[];
  approvals: TimelineApproval[];
}

export interface TimelineTool {
  start: EventOf<"tool.started">;
  end?: EventOf<"tool.finished" | "tool.cancelled">;
}

export interface TimelineApproval {
  request: EventOf<"approval.requested">;
  end?: EventOf<"approval.resolved" | "approval.cancelled">;
}

export interface ThreadSummary {
  id: string;
  thread: ThreadDefinition;
  status: ThreadStatus;
  sequence: number;
  updatedAt: number;
  activeAt: number;
  settledAt: number | null;
  markedDone?: true;
  lastOutcome?: TurnOutcome;
  unread: boolean;
  jobRunning?: true;
  /** The code was not copied, so its answers come from the sweep alone. */
  codeNotCopied?: true;
  /** How many of its agents run. */
  agents?: number;
}

export interface ThreadTimeline extends ThreadSummary {
  messages: TimelineMessage[];
  turns: TimelineTurn[];
  cards: ThreadCard[];
}
