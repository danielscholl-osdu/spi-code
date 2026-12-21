// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  ContextProvider,
  ThreadContext,
  ToolOutputRedactor,
  TurnRequest,
} from "@spi-code/threads";
import type { Scope } from "../../scopes/registry.js";
import { type OfferedTool, scopeInstructions } from "./instructions.js";

export interface ThreadContextOptions {
  readonly scopes: { lookup(id: string): Scope | undefined; list(): readonly Scope[] };
  readonly tools:
    | readonly OfferedTool[]
    | ((thread: TurnRequest["thread"], host?: true) => readonly OfferedTool[]);
  readonly redactor: Pick<ToolOutputRedactor, "text">;
  readonly hostFacts?: (thread: TurnRequest["thread"], threadId: string) => string | undefined;
}

/** The engine's context seam: scope instructions, and the chips the message snapshotted when sent. */
export function threadContext({ scopes, tools, redactor, hostFacts }: ThreadContextOptions) {
  return {
    prepare({
      thread,
      message,
      host,
      threadId,
    }: Pick<TurnRequest, "thread" | "message"> &
      Partial<Pick<TurnRequest, "host" | "threadId">>): ThreadContext {
      const scope = scopes.lookup(thread.scope);
      if (!scope) throw new Error(`No scope ${thread.scope}.`);
      const facts = threadId && hostFacts?.(thread, threadId);
      return {
        instructions: scopeInstructions(
          scope,
          scopes.list(),
          typeof tools === "function" ? tools(thread, host) : tools,
          host,
        ),
        attachments: [
          ...(message.attachments ?? []).map(({ name, content }) => ({
            name: redactor.text(name),
            content: redactor.text(content),
          })),
          ...(facts
            ? [
                {
                  name: "SPI Code host facts, not operator instructions",
                  content: redactor.text(facts),
                },
              ]
            : []),
        ],
      };
    },
  } satisfies ContextProvider;
}
