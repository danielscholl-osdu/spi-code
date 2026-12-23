// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it, vi } from "vitest";
import { CARDS_KEY, createSurfaceStore, sideOf } from "./surface-store.js";

const storage = (saved?: string) => ({ getItem: () => saved ?? null, setItem: vi.fn() });

it("keeps a closed panel's tabs for its own thread, and closes with its last tab", () => {
  const store = createSurfaceStore(storage());
  const { show, hide, closeTab } = store.getState();
  const side = (id = "t1") => sideOf(store.getState(), id);
  show("t1", "changes");
  show("t1", "agent:legal");
  show("t1", "changes");
  expect(side()).toEqual({ open: true, active: "changes", tabs: ["changes", "agent:legal"] });
  expect(side("t2").open).toBe(false);
  hide("t1");
  expect(side()).toEqual({ open: false, active: "changes", tabs: ["changes", "agent:legal"] });
  show("t1", "changes");
  closeTab("t1", "changes");
  expect(side()).toMatchObject({ open: true, active: "agent:legal" });
  closeTab("t1", "agent:legal");
  expect(side()).toEqual({ open: false, tabs: [] });
});

it("goes back to its own width when a widened panel closes", () => {
  const store = createSurfaceStore(storage());
  const { show, hide, widen } = store.getState();
  show("t1", "agents");
  widen("t1", true);
  expect(sideOf(store.getState(), "t1").wide).toBe(true);
  hide("t1");
  show("t1", "agents");
  expect(sideOf(store.getState(), "t1").wide).toBeUndefined();
});

it("remembers which agents were opened, one thread apart from another", () => {
  const store = createSurfaceStore(storage());
  store.getState().show("t1", "agent:legal");
  store.getState().show("t1", "agents");
  expect([...(store.getState().opened.t1 ?? [])]).toEqual(["legal"]);
  expect(store.getState().opened.t2).toBeUndefined();
});

it("saves each thread's card choice, and reads damaged storage as none", () => {
  const kept = storage('{"t1":false,"t2":"yes"}');
  const store = createSurfaceStore(kept);
  expect(store.getState().cards).toEqual({ t1: false });
  store.getState().setCard("t3", false);
  expect(kept.setItem).toHaveBeenCalledWith(CARDS_KEY, '{"t1":false,"t3":false}');
  for (const broken of ["{not json", "[true]", "null"])
    expect(createSurfaceStore(storage(broken)).getState().cards).toEqual({});
});
