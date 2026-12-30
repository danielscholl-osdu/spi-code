// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  ContextProvider,
  ThreadContext,
  ToolOutputRedactor,
  TurnRequest,
} from "@spi-code/threads";
import type { Scope } from "../../scopes/registry.js";
import { type Guides, readGuides } from "./guides.js";
import { type OfferedTool, scopeInstructions } from "./instructions.js";

export interface ThreadContextOptions {
  readonly scopes: { lookup(id: string): Scope | undefined; list(): readonly Scope[] };
  readonly tools:
    | readonly OfferedTool[]
    | ((thread: TurnRequest["thread"]) => readonly OfferedTool[]);
  readonly redactor: Pick<ToolOutputRedactor, "text">;
  /** Read at the start of each turn, so a changed file needs no restart. */
  readonly guides?: () => Guides;
  /** Why this turn has no copy of its repository. */
  readonly notCopied?: (turnId: string) => string | undefined;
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

/** The operator's own words as Copilot may read them; the app's guides hold nothing to redact. */
const listed = (
  { guides, skipped }: Guides,
  redactor: ThreadContextOptions["redactor"],
): Guides => ({
  guides: guides.map((guide) =>
    guide.from === "the operator"
      ? { ...guide, title: redactor.text(guide.title), when: redactor.text(guide.when) }
      : guide,
  ),
  skipped: skipped.map(({ file, reason }) => ({ file: redactor.text(file), reason })),
});

/** The engine's context seam: scope instructions, and the chips the message snapshotted when sent. */
export function threadContext({
  scopes,
  tools,
  redactor,
  guides = readGuides,
  notCopied,
}: ThreadContextOptions) {
  return {
    prepare({
      thread,
      message,
      turnId,
    }: Pick<TurnRequest, "thread" | "message"> &
      Partial<Pick<TurnRequest, "turnId">>): ThreadContext {
      const scope = scopes.lookup(thread.scope);
      if (!scope) throw new Error(`No scope ${thread.scope}.`);
      const failure = turnId && notCopied?.(turnId);
      return {
        instructions: [
          scopeInstructions(
            scope,
            scopes.list(),
            typeof tools === "function" ? tools(thread) : tools,
            listed(guides(), redactor),
            thread.landsIn,
          ),
          ...(failure
            ? [
                `SPI Code could not copy this repository's code: ${redactor.text(failure)}. This turn has no file, write or shell tools. Answer from the SPI tools and say the code was not read.`,
              ]
            : []),
        ].join("\n\n"),
        attachments: chipAttachments(message.attachments, redactor),
      };
    },
  } satisfies ContextProvider;
}
