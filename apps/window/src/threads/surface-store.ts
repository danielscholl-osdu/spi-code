// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { createStore } from "zustand/vanilla";

/** A side panel tab: one of the thread's own, an agent's by its id, or a job's log or checks. */
export type SideTab =
  | "changes"
  | "sources"
  | "agents"
  | `agent:${string}`
  | `log:${string}`
  | `checks:${string}`;

/** What a job's own tab shows, and which job's. */
export function jobTab(tab: SideTab): { kind: "log" | "checks"; jobId: string } | undefined {
  for (const kind of ["log", "checks"] as const)
    if (tab.startsWith(`${kind}:`)) return { kind, jobId: tab.slice(kind.length + 1) };
  return undefined;
}

export interface Side {
  tabs: readonly SideTab[];
  active?: SideTab;
  open: boolean;
  /** As wide as the window allows. */
  wide?: true;
}

const CLOSED: Side = { tabs: [], open: false };
export const CARDS_KEY = "spi-code.thread-cards";
/** The most threads whose card choice is kept; the oldest go first. */
const KEPT = 100;

type CardStorage = Pick<Storage, "getItem" | "setItem">;

function localStore(): CardStorage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function loadCards(storage: CardStorage | undefined): Record<string, boolean> {
  try {
    const saved: unknown = JSON.parse(storage?.getItem(CARDS_KEY) ?? "{}");
    if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return {};
    return Object.fromEntries(
      Object.entries(saved).filter(
        (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
      ),
    );
  } catch {
    return {};
  }
}

type SurfaceState = {
  sides: Readonly<Record<string, Side>>;
  /** Whether each thread's docked card is open; absent is open. */
  cards: Readonly<Record<string, boolean>>;
  /** Agents opened once, by thread, so a failure stops asking. */
  opened: Readonly<Record<string, ReadonlySet<string>>>;
  show(threadId: string, tab: SideTab): void;
  /** Closes the panel and keeps its tabs. */
  hide(threadId: string): void;
  closeTab(threadId: string, tab: SideTab): void;
  widen(threadId: string, wide: boolean): void;
  setCard(threadId: string, open: boolean): void;
};

export const sideOf = (state: Pick<SurfaceState, "sides">, threadId: string | undefined): Side =>
  (threadId !== undefined && state.sides[threadId]) || CLOSED;

/** Each thread's card and side panel, as the operator left them. */
export function createSurfaceStore(storage: CardStorage | undefined = localStore()) {
  return createStore<SurfaceState>()((set, get) => {
    const put = (threadId: string, side: Side) =>
      set(({ sides }) => ({ sides: { ...sides, [threadId]: side } }));
    return {
      sides: {},
      cards: loadCards(storage),
      opened: {},
      show(threadId, tab) {
        const side = sideOf(get(), threadId);
        put(threadId, {
          ...side,
          open: true,
          active: tab,
          tabs: side.tabs.includes(tab) ? side.tabs : [...side.tabs, tab],
        });
        if (tab.startsWith("agent:"))
          set(({ opened }) => ({
            opened: {
              ...opened,
              [threadId]: new Set([...(opened[threadId] ?? []), tab.slice("agent:".length)]),
            },
          }));
      },
      hide(threadId) {
        const { wide: _, ...side } = sideOf(get(), threadId);
        put(threadId, { ...side, open: false });
      },
      closeTab(threadId, tab) {
        const { active, ...side } = sideOf(get(), threadId);
        const at = side.tabs.indexOf(tab);
        const tabs = side.tabs.filter((other) => other !== tab);
        const next = active === tab ? (tabs[at] ?? tabs.at(-1)) : active;
        if (next) put(threadId, { ...side, tabs, active: next });
        else put(threadId, CLOSED);
      },
      widen(threadId, wide) {
        const { wide: _, ...side } = sideOf(get(), threadId);
        put(threadId, wide ? { ...side, wide } : side);
      },
      setCard(threadId, open) {
        const { [threadId]: _, ...rest } = get().cards;
        const cards = Object.fromEntries([...Object.entries(rest), [threadId, open]].slice(-KEPT));
        set({ cards });
        try {
          storage?.setItem(CARDS_KEY, JSON.stringify(cards));
        } catch {}
      },
    };
  });
}

export const surfaceStore = createSurfaceStore();
