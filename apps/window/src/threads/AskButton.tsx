// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useStore } from "zustand";
import { isReachable, useRegistry } from "../app/routes.js";
import { Octicon } from "../components/icons/Octicon.js";
import { watchStore } from "../store/watch.js";
import { ALL_SERVICES, canStartIn, PROGRAM, scopeLabel } from "./scopes.js";
import { askIn } from "./start.js";
import { NEW_THREAD } from "./store.js";
import "./threads.css";

/** New thread at the end of a view's tab row: the Copilot mark alone, its scope in words as its tooltip and name. */
export function AskButton({ scope, name: named }: { scope: string; name?: string }) {
  const registry = useRegistry();
  const tree = useStore(watchStore, (watch) => watch.snapshot?.body.tree);
  if (!isReachable({ kind: "thread", id: NEW_THREAD }, registry)) return null;
  if (!canStartIn(scope, tree)) return null;
  const label = scope === "environment" ? "Stack" : scopeLabel(scope);
  const name =
    named ?? (scope === PROGRAM ? `New ${ALL_SERVICES} thread` : `New thread in ${label}`);
  return (
    <button
      type="button"
      className="ask-in"
      aria-label={name}
      title={name}
      onClick={() => askIn(scope)}
    >
      <Octicon name="copilot" size={14} />
    </button>
  );
}
