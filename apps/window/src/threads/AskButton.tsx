// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useStore } from "zustand";
import { isReachable, useRegistry } from "../app/routes.js";
import { Octicon } from "../components/icons/Octicon.js";
import { watchStore } from "../store/watch.js";
import { canStartIn, PROGRAM, scopeLabel } from "./scopes.js";
import { askIn } from "./start.js";
import { NEW_THREAD } from "./store.js";
import "./threads.css";

/** Ask at the end of a service's, Template's or Environment's top bar: a draft scoped there. */
export function AskButton({ scope }: { scope: string }) {
  const registry = useRegistry();
  const tree = useStore(watchStore, (watch) => watch.snapshot?.body.tree);
  if (!isReachable({ kind: "thread", id: NEW_THREAD }, registry)) return null;
  if (!canStartIn(scope, tree)) return null;
  const label = scope === "environment" ? "Stack" : scopeLabel(scope);
  const name = scope === PROGRAM ? "New Program thread" : `New thread in ${label}`;
  return (
    <button
      type="button"
      className="ask-in"
      aria-label={name}
      title={name}
      onClick={() => askIn(scope)}
    >
      <Octicon name="copilot" size={15} />
    </button>
  );
}
