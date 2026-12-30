// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  Card,
  FusionTier,
  FusionTiers,
  JobSummary,
  StepPlace,
  StepWords,
  ThreadAgent,
  ThreadWireEvent,
} from "@spi-code/contracts";
import type { ReactNode } from "react";
import type { IconName } from "../components/icons/Icon.js";
import type { ResolveRequest } from "./Markdown.js";

/** How a call or a setup step ended. `unknown` is a step whose end the host never saw. */
export type StepStatus = "running" | "done" | "failed" | "blocked" | "unknown";

export interface UserMessage {
  kind: "user";
  id: string;
  text: string;
  /** Context chips sent with the message, as their labels. */
  chips?: readonly string[];
  /** The model that ran it, on the first message and wherever it changes. */
  model?: string;
  /** Not read yet: at Copilot's next step, held for the next turn, or not journalled yet. */
  waits?: "step" | "turn" | "journal";
  turnId?: string;
}

export interface AssistantMessage {
  kind: "assistant";
  id: string;
  turnId: string;
  /** Markdown. */
  text: string;
  streaming?: boolean;
}

export interface ToolCall {
  kind: "call";
  id: string;
  turnId: string;
  name: string;
  words: StepWords;
  /** What it found, in its own words. */
  said?: string;
  status: StepStatus;
  /** The call's arguments as the host recorded them. */
  args?: string;
  /** The call's result or error output, already redacted by the host. */
  result?: string;
}

/** An spi job Copilot started; the host's job list says how it runs. */
export interface JobEntry {
  kind: "job";
  id: string;
  turnId: string;
  threadId: string;
  jobId: string;
  argv: readonly string[];
  /** The command as it reads; absent for a call of the earlier spi tool. */
  label?: string | undefined;
  /** How it ended, when the call's own result said so. */
  ended?: Extract<JobSummary, { state: "ended" }>;
}

/** Where a turn starts, how long it ran and how it ended. */
export interface TurnMark {
  kind: "turn";
  id: string;
  turnId: string;
  since: number;
  /** When the host started it; `since` is when its message was sent. Absent before it starts. */
  startedAt?: number;
  end?: number;
  state: "running" | "completed" | "stopped" | "failed" | "cancelled";
  /** What a running turn is doing; absent when its journal names nothing. */
  phase?: string;
  /** It waits for the operator since then, so its clock stands. */
  pausedAt?: number;
  files: number;
  agents: number;
}

/** A degraded state, with the step that fixes it. */
export interface Notice {
  kind: "notice";
  id: string;
  turnId?: string;
  text: string;
  tone: "warning" | "quiet";
  readiness?: true;
  /** The message Try again sends. */
  retry?: string;
}

/** What the operator approved, declined, pushed or discarded, and what came of it. */
export interface Receipt {
  kind: "receipt";
  id: string;
  turnId?: string;
  text: string;
  tone: "ok" | "work" | "quiet" | "warning";
  request?: { words: string; url: string };
  /** The branch the text ends on, and the words after it. */
  branch?: { name: string; rest: string };
  /** What came of it, before its time. */
  after?: string;
  at?: number;
  /** The decided card, whose detail opens where its outcome is not plain. */
  card?: Card;
}

export interface AgentEntry {
  kind: "agent";
  id: string;
  turnId?: string;
  agent: ThreadAgent;
}

export interface Approval {
  kind: "approval";
  id: string;
  approvalId: string;
  turnId: string;
  requestKind: string;
  status: "pending" | "approved" | "declined" | "refused" | "cancelled";
  detail: string;
  path?: string;
  diff?: string;
  reason?: string;
}

type ThreadNoteKind = Extract<ThreadWireEvent, { type: "thread.note" }>["kind"];

export interface HostNote {
  kind: "host";
  id: string;
  noteKind: ThreadNoteKind;
  at: number;
  text: string;
}

export type TimelineEntry =
  | UserMessage
  | AssistantMessage
  | ToolCall
  | JobEntry
  | TurnMark
  | Notice
  | Receipt
  | AgentEntry
  | HostNote
  | { kind: "sandbox"; id: string; turnId?: string; message: string; report?: "confined" };

export interface ContextChip {
  id: string;
  label: string;
  /** The packed context Copilot receives, shown when the chip is opened. */
  preview: string;
}

export interface PlaceOption {
  id: string;
  label: string;
  detail?: string;
}

export interface ScopeOption {
  id: string;
  label: string;
  /** Its sidebar icon. */
  icon?: IconName;
}

export interface ModelOption {
  id: string;
  name: string;
  /** Premium-request multiplier from `billing.multiplier`. */
  multiplier?: number;
  /** From `policy.state`; a model not enabled is shown greyed and cannot be chosen. */
  policy: "enabled" | "disabled" | "unconfigured" | "not known";
  reasoningEfforts?: readonly string[];
  defaultReasoningEffort?: string;
}

export interface ModelChoice {
  /** `auto` or a model id. */
  model: string;
  effort?: string;
  fusionTier?: FusionTier;
}

export interface CopilotAccount {
  login: string;
  /** Share of premium requests used, 0 to 100, when Copilot reports a quota. */
  usedPercent?: number;
}

export interface ComposerProps {
  scope: ScopeOption;
  context: readonly ContextChip[];
  onRemoveContext(id: string): void;
  /** The pages and rows a message can carry. */
  places: readonly PlaceOption[];
  onAddPlace?(place: PlaceOption): void;
  models: readonly ModelOption[];
  fusionTiers?: FusionTiers | undefined;
  choice: ModelChoice;
  onChoose(choice: ModelChoice): void;
  account?: CopilotAccount;
  onRefreshModels?(): void;
  onOpenLink?(url: string): void;
  /** Whether Copilot asks before each edit on the branch; absent where a scope has none. */
  supervised?: { on: boolean; onChange(on: boolean): void } | undefined;
  /** A turn runs or a message waits for one: Stop shows, and what is sent steers it or waits. */
  running: boolean;
  /** Stop was pressed and the turn has not ended. */
  stopping?: boolean;
  /** An approval waits, so a message declines it first. */
  asking?: boolean;
  /** The thread is still being started, so nothing more can be sent yet. */
  starting?: boolean;
  /** The words a draft's box opens with: asked from Find, or put back after a send that started no thread. */
  initialText?: string | undefined;
  draft: boolean;
  /** Why the message cannot go yet, or why the last send failed. A draft keeps its words on send. */
  notice?: string | undefined;
  /** Words put in the box ahead of the text typed since; `focus` where the operator asked for them. */
  returned?: { words: readonly string[]; typed?: string; focus?: true } | undefined;
  onReturned?(): void;
  /** Each change to the box but a send, which empties it. */
  onType?(words: string): void;
  /** False holds send, as while a chip is packing or no scope can start. */
  canSend?: boolean;
  /** The text to send, the words as typed, and how it goes into a running turn. */
  onSend(message: {
    text: string;
    words: string;
    chipOnly: boolean;
    mode?: "steer" | "next";
  }): void;
  onStop(): void;
}

/** What the conversation's rows do. */
export interface RowActions {
  onOpenLink?: ((url: string) => void) | undefined;
  resolve?: ResolveRequest | undefined;
  /** Puts words in the composer. */
  onFill?: ((words: string) => void) | undefined;
  /** Sends words again as they were. */
  onRetry?: ((words: string) => void) | undefined;
  /** Takes back a message Copilot has not read; with words, to change them. */
  onCancel?: ((messageId: string, words?: string) => void) | undefined;
  onReadiness?: (() => void) | undefined;
  onSources?: (() => void) | undefined;
  onAgent?: ((agentId: string) => void) | undefined;
  onPlace?: ((place: StepPlace) => void) | undefined;
  /** Opens the thread card on what runs. */
  onJobCard?: (() => void) | undefined;
  /** Opens a job's log, or the checks its wait kept. */
  onJobTab?: ((tab: `log:${string}` | `checks:${string}`) => void) | undefined;
  /** The way on from the last answer. */
  continueIn?: ReactNode;
}

export interface ThreadViewProps extends ComposerProps {
  entries: readonly TimelineEntry[];
  /** The journal the entries came from, which an answer's footer reads its sources from. */
  events?: readonly ThreadWireEvent[] | undefined;
  rows?: RowActions | undefined;
  /** A draft's scope control, which opens the scope picker; once sent the scope is fixed. */
  onChangeScope?(): void;
  /** What a draft shows under its composer. */
  below?: ReactNode;
  /** What waits on the operator, above the composer. */
  dock?: ReactNode;
  /** The thread card, over the conversation or beside it. */
  card?: ReactNode;
  /** The card is open beside the conversation, which makes room for it. */
  docked?: boolean;
}
