// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useStore } from "zustand";
import { navigate } from "../app/navigation.js";
import { useRegistry } from "../app/routes.js";
import { Octicon } from "../components/icons/Octicon.js";
import { watchStore } from "../store/watch.js";
import { threadOwningRequest } from "./request-ownership.js";
import { canStartIn, PROGRAM } from "./scopes.js";
import { askAbout } from "./start.js";
import { statusWord } from "./status.js";
import { type AskTarget, type ThreadSummary, threadStore } from "./store.js";

export type Ask = { target: AskTarget & { scope?: string }; owner?: ThreadSummary };

/** Whether a row offers Ask about this: a thread that owns it, or a fork or place to scope a new one to. */
export function useAskAbout(target: AskTarget | null): Ask | null {
  const owner = useStore(threadStore, (state) =>
    target ? threadOwningRequest(state.threads, target.subject, target.urls) : undefined,
  );
  const tree = useStore(watchStore, (state) => state.snapshot?.body.tree);
  const threads = useRegistry().views.thread;
  if (!target || !threads) return null;
  if (owner) return { target, owner };
  return target.scope && target.scope !== PROGRAM && canStartIn(target.scope, tree)
    ? { target }
    : null;
}

/**
 * The one Copilot control on a row or popover. A row a thread owns opens that thread; a row with no
 * fork has none yet (spicode-xia.39).
 */
export function AskAboutThis({ ask: { target, owner } }: { ask: Ask }) {
  const { scope } = target;
  const word = owner ? statusWord(owner) : undefined;
  return (
    <button
      type="button"
      className={owner ? "ask-about ask-about--owned" : "ask-about"}
      data-keeps-popover
      title={owner ? undefined : "Ask Copilot about this"}
      onClick={() =>
        owner ? navigate({ kind: "thread", id: owner.id }) : scope && askAbout({ ...target, scope })
      }
    >
      <span className="ask-about-mark" aria-hidden="true">
        {owner ? "✦" : <Octicon name="copilot" size={13} />}
      </span>
      {owner ? `${owner.thread.title ?? "Untitled thread"}${word ? ` · ${word}` : ""}` : "Ask"}
    </button>
  );
}
