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
  /** Why this turn has no copy of its repository. */
  readonly notCopied?: (turnId: string) => string | undefined;
  readonly hostFacts?: (thread: TurnRequest["thread"], threadId: string) => string | undefined;
}

/** A message's chips as Copilot may read them, whether they start a turn or steer one. */
export const chipAttachments = (
  attachments: TurnRequest["message"]["attachments"],
  redactor: ThreadContextOptions["redactor"],
) =>
  (attachments ?? []).map(({ name, content }) => ({
    name: redactor.text(name),
    content: redactor.text(content),
  }));

/** The engine's context seam: scope instructions, and the chips the message snapshotted when sent. */
export function threadContext({
  scopes,
  tools,
  redactor,
  hostFacts,
  notCopied,
}: ThreadContextOptions) {
  return {
    prepare({
      thread,
      message,
      host,
      threadId,
      turnId,
    }: Pick<TurnRequest, "thread" | "message"> &
      Partial<Pick<TurnRequest, "host" | "threadId" | "turnId">>): ThreadContext {
      const scope = scopes.lookup(thread.scope);
      if (!scope) throw new Error(`No scope ${thread.scope}.`);
      const failure = turnId && notCopied?.(turnId);
      const facts = threadId && hostFacts?.(thread, threadId);
      return {
        instructions: [
          scopeInstructions(
            scope,
            scopes.list(),
            typeof tools === "function" ? tools(thread, host) : tools,
            host,
            thread.landsIn,
          ),
          ...(failure
            ? [
                `SPI Code could not copy this repository's code: ${redactor.text(failure)}. This turn has no file, write or shell tools. Answer from the SPI tools and say the code was not read.`,
              ]
            : []),
        ].join("\n\n"),
        attachments: [
          ...chipAttachments(message.attachments, redactor),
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
