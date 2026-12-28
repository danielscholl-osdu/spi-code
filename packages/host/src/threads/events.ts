// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { SessionEvent } from "@microsoft/copilot-sdk";
import type { RuntimeEvents, RuntimeStop } from "@spi-code/threads";

/** Copilot's own error for a turn. Its message alone does not say what went wrong. */
export class CopilotTurnError extends Error {
  override name = "CopilotTurnError";

  constructor(
    message: string,
    readonly errorType: string,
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
  if (!(error instanceof Error)) return false;
  return (
    (error instanceof CopilotTurnError &&
      (error.errorType === "authorization" || error.statusCode === 401)) ||
    MODELS_REFUSED.test(error.message)
  );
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
  onStep: () => void = () => {},
) {
  const oldCalls = new Set(
    history.flatMap((event) =>
      event.type === "tool.execution_start" ? [event.data.toolCallId] : [],
    ),
  );
  const calls = new Map<string, string>();
  const replies = new Set<string>();
  const streamed = new Set<string>();
  const buffered: SessionEvent[] = [];
  let messageId: string | undefined;
  let turnId: string | undefined;
  let consumed = false;
  let ended = false;
  let aborted = false;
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
    switch (event.type) {
      case "user.message":
        if (event.data.messageId === messageId) {
          consumed = true;
          turnId = event.data.turnId;
        }
        break;
      case "assistant.turn_start":
        if (consumed && (turnId === undefined || ended || turnId === event.data.turnId)) {
          turnId = event.data.turnId;
          ended = false;
        }
        break;
      case "assistant.message_start":
        if (turnId && !ended) replies.add(event.data.messageId);
        break;
      case "assistant.reasoning_delta":
      case "assistant.intent":
        if (turnId && !ended) events.thinking();
        break;
      case "assistant.message_delta":
        if (!ended && replies.has(event.data.messageId)) {
          streamed.add(event.data.messageId);
          write(event.data.messageId, event.data.deltaContent);
        }
        break;
      case "assistant.message":
        if (event.data.originatingMessageId === messageId) {
          consumed = true;
          if (event.data.model) events.model?.(event.data.model);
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
        if (!owner || owner !== turnId || ended || oldCalls.has(toolCallId)) break;
        calls.set(toolCallId, owner);
        writing = undefined;
        events.toolStarted({
          callId: toolCallId,
          name: toolName,
          kind: toolName === "bash" || toolName === "powershell" ? "command" : "tool",
          arguments: args ?? null,
        });
        break;
      }
      case "tool.execution_complete": {
        const { success, toolCallId, result, error, turnId: owner } = event.data;
        if (calls.get(toolCallId) !== owner || !owner) break;
        const output = result?.detailedContent ?? result?.content ?? error?.message ?? null;
        if (
          !success &&
          [output, error?.message].some((text) =>
            text?.startsWith("Tool execution was interrupted before a result was recorded"),
          )
        )
          break;
        if (!success && error?.code === "rejected") refusal = "awaiting-reply";
        events.toolFinished({
          callId: toolCallId,
          outcome: success ? "completed" : "failed",
          ...(!success && error?.remediation === "review_sandbox_policy"
            ? { blocked: "sandbox" as const }
            : {}),
          result: output,
        });
        onStep();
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
          finish(
            refusal === "awaiting-reply"
              ? { outcome: "stopped", reason: "refused-tool" }
              : new Error("Copilot interrupted the turn."),
          );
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
          finish(
            new CopilotTurnError(event.data.message, event.data.errorType, event.data.statusCode),
          );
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
