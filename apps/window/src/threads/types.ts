// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Card, ThreadWireEvent } from "@spi-code/contracts";
import type { ReactNode } from "react";
import type { IconName } from "../components/icons/Icon.js";
import type { LandsInChipProps } from "./LandsInChip.js";

/** How a call or a setup step ended. `unknown` is a step whose end the host never saw. */
export type StepStatus = "running" | "done" | "failed" | "unknown";

export interface UserMessage {
  kind: "user";
  id: string;
  text: string;
  /** Context chips sent with the message, as their labels. */
  chips?: readonly string[];
}

export interface AssistantMessage {
  kind: "assistant";
  id: string;
  /** Markdown. */
  text: string;
  streaming?: boolean;
}

export interface ToolCall {
  kind: "call";
  id: string;
  /** What the call did, in a line ("Read spi_inspect", "Ran mvn -q test"). */
  label: string;
  status: StepStatus;
  /** The call's arguments as the host recorded them. */
  args?: string;
  /** The call's result or error output, already redacted by the host. */
  result?: string;
}

export interface SetupStep {
  kind: "setup";
  id: string;
  /** "Cloned Azure/osdu-spi-partition", "Made a worktree on spi/blob-retry". */
  label: string;
  status: StepStatus;
  detail?: string;
}

export interface TurnEnd {
  kind: "turn-end";
  id: string;
  /** `unknown`: the host lost the turn and cannot say how it ended. */
  state: "stopped" | "cancelled" | "failed" | "unknown";
  detail?: string;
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

/** A card Copilot raised: its row shows it, its bindings and its state, and decides nothing. */
export interface CardRow {
  kind: "card";
  id: string;
  card: Card;
}

/** Where a card left pending: its latest state and what came of it. */
export interface CardResult {
  kind: "card-result";
  id: string;
  card: Card;
}

/** A turn under way, or a message waiting for one: what the Working line shows. */
export interface Activity {
  /** When the message was sent. */
  since: number;
  /** What the journal says is happening now; absent when it names nothing. */
  phase?: string;
}

export interface ModelSwitch {
  kind: "model-switch";
  id: string;
  /** The model and effort it switched to, as the chip reads ("Opus 5.5 · High"). */
  to: string;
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
  | SetupStep
  | TurnEnd
  | Approval
  | CardRow
  | CardResult
  | { kind: "rollout"; id: string; target: string }
  | ModelSwitch
  | HostNote
  | { kind: "sandbox"; id: string; message: string; report?: "confined" };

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
  favourite?: boolean;
  /** From `policy.state`; a model not enabled is shown greyed and cannot be chosen. */
  policy: "enabled" | "disabled" | "unconfigured" | "not known";
  reasoningEfforts?: readonly string[];
  defaultReasoningEffort?: string;
}

export interface ModelChoice {
  /** `auto` or a model id. */
  model: string;
  effort?: string;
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
  places: readonly PlaceOption[];
  models: readonly ModelOption[];
  choice: ModelChoice;
  onChoose(choice: ModelChoice): void;
  account?: CopilotAccount;
  onRefreshModels?(): void;
  onOpenLink?(url: string): void;
  /** A turn runs or a message waits for one: send is held and Stop shows. */
  running: boolean;
  /** Stop was pressed and the turn has not ended. */
  stopping?: boolean;
  /** The words a draft's box opens with: asked from Find, or put back after a send that started no thread. */
  initialText?: string | undefined;
  draft: boolean;
  /** Why the message cannot go yet, or why the last send failed. A draft keeps its words on send. */
  notice?: string | undefined;
  /** Words the host refused unrecorded, in the order sent, which the box puts ahead of the text typed since. */
  returned?: { words: readonly string[]; typed?: string } | undefined;
  onReturned?(): void;
  onType?(words: string): void;
  /** False holds send, as while a chip is packing or no scope can start. */
  canSend?: boolean;
  /** The text to send, and the words as typed with whether the send asks only about the chips. */
  onSend(message: {
    text: string;
    words: string;
    chipOnly: boolean;
    places: readonly PlaceOption[];
  }): void;
  onStop(): void;
}

export interface ThreadViewProps extends ComposerProps {
  entries: readonly TimelineEntry[];
  activity?: Activity | undefined;
  /** The first context's line: scope, sweep time and size ("Context · partition · from the sweep at 13:50 · 1 item"). */
  contextLine?: string | undefined;
  /** A draft's scope control, which opens the scope picker; once sent the scope is fixed. */
  onChangeScope?(): void;
  /** A draft's Lands in choice, where its scope offers more than Asking. */
  landsIn?: LandsInChipProps | undefined;
  /** What a draft shows under its composer, and a thread between its timeline and composer. */
  below?: ReactNode;
  onApprovalDecision?(approval: Approval, approved: boolean): void;
  renderRollout?(target: string): ReactNode;
  /** The thread's pending cards, drawn above its composer where they are decided. */
  strip?: ReactNode;
}
