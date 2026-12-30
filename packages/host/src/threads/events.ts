// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { SessionEvent } from "@microsoft/copilot-sdk";
import type { RuntimeEvents, RuntimeStop } from "@spi-code/threads";
import { journalResult } from "../jobs/delivery.js";
import { JOB_STATUS, SHELL } from "../tools/tool-names.js";

/** Copilot's own error for a turn. Its message alone does not say what went wrong. */
export class CopilotTurnError extends Error {
  override name = "CopilotTurnError";

  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
  }
}

// Copilot gives these no status of their own when GitHub refuses the token.
const MODELS_REFUSED =
  /model resolution leaf failed: GenericFailure, \{"kind":"http","status":401,|Auto couldn't pick a model: [^()]*\(the request was not authorized\)/u;

/** Whether GitHub refused the session's token, in a turn or while Copilot chose its model. */
export function isTokenRefused(error: unknown): boolean {
  if (error instanceof CopilotTurnError && error.statusCode !== undefined)
    return error.statusCode === 401;
  return error instanceof Error && MODELS_REFUSED.test(error.message);
}

/** A turn's events when it may run twice: what the second run writes starts its own paragraph. */
export function rerunEvents(events: RuntimeEvents): RuntimeEvents & { rerun(): void } {
  let wrote = false;
  let apart = false;
  return {
    ...events,
    delta(text) {
      if (!text) return;
      if (apart) events.delta("\n\n");
      apart = false;
      wrote = true;
      events.delta(text);
    },
    rerun() {
      apart = wrote;
    },
  };
}

export function trackTurn(
  history: readonly SessionEvent[],
  events: RuntimeEvents,
  finish: (result?: Error | RuntimeStop) => void,
  onStep: (canSteer: boolean) => void = () => {},
) {
  const oldCalls = new Set(
    history.flatMap((event) =>
      event.type === "tool.execution_start" ? [event.data.toolCallId] : [],
    ),
  );
  const calls = new Map<string, string>();
  const finishedCalls = new Set<string>();
  /** Calls that return what a command printed. */
  const jobCalls = new Set<string>();
  const replies = new Set<string>();
  const streamed = new Set<string>();
  const committed = new Set<string>();
  const buffered: SessionEvent[] = [];
  let messageId: string | undefined;
  let turnId: string | undefined;
  let consumed = false;
  let ended = false;
  let aborted = false;
  let fusionId: string | undefined;
  let phase: Parameters<RuntimeEvents["thinking"]>[0];
  let phaseFailure: CopilotTurnError | undefined;
  /** The message whose text came last, with no tool since. */
  let writing: string | undefined;
  let refusal: "awaiting-reply" | "answered" | undefined;

  function write(id: string, text: string) {
    if (!text) return;
    if (writing !== undefined && writing !== id) events.delta("\n\n");
    writing = id;
    events.delta(text);
  }

  function observe(event: SessionEvent) {
    if (event.agentId) return;
    if (event.type === "session.shutdown") {
      finish(new Error("Copilot disconnected during the turn."));
      return;
    }
    if (!messageId) {
      buffered.push(event);
      return;
    }
    const fusion = "fusion" in event.data ? event.data.fusion : undefined;
    if (aborted && refusal === "awaiting-reply" && fusion?.commitId) return;
    const provisional = fusion?.phaseId !== undefined && !fusion.commitId;
    switch (event.type) {
      case "user.message":
        if (event.data.messageId === messageId) {
          consumed = true;
          turnId = event.data.turnId;
          if (phase) events.thinking(phase);
        }
        break;
      case "assistant.fusion_phase_started":
        fusionId = event.data.fusionId;
        switch (event.data.phaseKind) {
          case "critic":
          case "judge":
            phase = "reviewing";
            break;
          case "revision":
          case "repair":
            phase = "revising";
            break;
          default:
            phase = "drafting";
        }
        if (consumed) events.thinking(phase);
        break;
      case "assistant.fusion_phase_failed":
        if (consumed && fusionId === event.data.fusionId && event.data.status !== "cancelled") {
          phaseFailure = new CopilotTurnError(
            event.data.errorMessage || "A Copilot Fusion phase failed.",
          );
        }
        break;
      case "assistant.turn_start":
        if (consumed && (turnId === undefined || ended || turnId === event.data.turnId)) {
          turnId = event.data.turnId;
          ended = false;
        }
        break;
      case "assistant.message_start":
        if (!provisional && turnId && !ended) replies.add(event.data.messageId);
        break;
      case "assistant.reasoning_delta":
      case "assistant.intent":
        if (!provisional && turnId && !ended) events.thinking();
        break;
      case "assistant.message_delta":
        if (!provisional && !ended && replies.has(event.data.messageId)) {
          streamed.add(event.data.messageId);
          write(event.data.messageId, event.data.deltaContent);
        }
        break;
      case "assistant.message":
        if (!provisional && event.data.originatingMessageId === messageId) {
          if (fusion?.commitId) {
            if (committed.has(event.data.messageId)) break;
            committed.add(event.data.messageId);
          }
          consumed = true;
          if (event.data.content.trim() && !event.data.toolRequests?.length)
            phaseFailure = undefined;
          if (event.data.model && (!fusion?.commitId || event.data.content.trim()))
            events.model?.(event.data.model);
          if (
            refusal === "awaiting-reply" &&
            event.data.content.trim() &&
            !event.data.toolRequests?.length
          )
            refusal = "answered";
          if (!streamed.has(event.data.messageId)) write(event.data.messageId, event.data.content);
        }
        break;
      case "tool.execution_start": {
        const { arguments: args, toolCallId, toolName, turnId: owner } = event.data;
        if (!owner || fusion?.commitId || oldCalls.has(toolCallId) || calls.has(toolCallId)) break;
        if (provisional ? !consumed || fusion?.fusionId !== fusionId : owner !== turnId || ended)
          break;
        calls.set(toolCallId, owner);
        if (toolName === SHELL || toolName === JOB_STATUS) jobCalls.add(toolCallId);
        writing = undefined;
        events.toolStarted({
          callId: toolCallId,
          name: toolName,
          kind: toolName === "bash" || toolName === "powershell" ? "command" : "tool",
          arguments: args ?? null,
          ...(toolName === SHELL ? { verbatim: true as const } : {}),
        });
        break;
      }
      case "tool.execution_complete": {
        const { success, toolCallId, result, error, turnId: owner } = event.data;
        if (
          !owner ||
          fusion?.commitId ||
          calls.get(toolCallId) !== owner ||
          finishedCalls.has(toolCallId)
        )
          break;
        const output = result?.detailedContent ?? result?.content ?? error?.message ?? null;
        if (
          !success &&
          [output, error?.message].some((text) =>
            text?.startsWith("Tool execution was interrupted before a result was recorded"),
          )
        )
          break;
        finishedCalls.add(toolCallId);
        if (!success && error?.code === "rejected") refusal = "awaiting-reply";
        events.toolFinished({
          callId: toolCallId,
          outcome: success ? "completed" : "failed",
          ...(!success && error?.remediation === "review_sandbox_policy"
            ? { blocked: "sandbox" as const }
            : {}),
          result: success && jobCalls.has(toolCallId) ? journalResult(output) : output,
        });
        onStep(fusionId === undefined && !provisional);
        break;
      }
      case "assistant.turn_end":
        if (turnId && event.data.turnId === turnId) ended = true;
        break;
      case "abort":
        if (consumed) aborted = true;
        break;
      case "session.idle":
        if (!consumed) break;
        if (aborted || event.data.aborted) {
          aborted = true;
          finish(
            refusal === "awaiting-reply"
              ? { outcome: "stopped", reason: "refused-tool" }
              : new Error("Copilot interrupted the turn."),
          );
        } else if (phaseFailure) {
          finish(phaseFailure);
        } else if (!ended) {
          break;
        } else if (refusal === "awaiting-reply") {
          finish(new Error("Copilot did not confirm how the turn ended."));
        } else {
          finish();
        }
        break;
      case "session.error":
        if (
          event.data.originatingMessageId ? event.data.originatingMessageId === messageId : consumed
        )
          finish(new CopilotTurnError(event.data.message, event.data.statusCode));
        break;
    }
  }
  return {
    observe,
    sent(id: string) {
      messageId = id;
      for (const event of buffered.splice(0)) observe(event);
    },
  };
}
