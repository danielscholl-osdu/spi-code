// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  Message,
  PhaseButton,
  PhaseCard,
  PhaseReadResult,
  PhaseRows,
} from "@spi-code/contracts";

type Request = Extract<Message, { kind: "request" }>;
type Send = (
  type: Request["type"],
  payload: Request["payload"],
  then?: (message: Message) => void,
  serial?: number,
  id?: string,
) => void;

/** The thread's latest rollout phase as the host last read it, and what this window asked of it. */
export interface PhaseView {
  read?: PhaseReadResult;
  sending?: string;
  refused?: string;
  notice?: string;
  /** The last decision's outcome, said to a screen reader. */
  said?: string;
}
export type PhaseCardAsk =
  | { state: "deciding"; request: string }
  | { state: "refused"; reason: string };
export type StopCard = Extract<PhaseCard, { kind: "stop" }>;
export type NewerCard = Extract<PhaseCard, { kind: "newer-commit" }>;
export type PhaseWay = StopCard["ways"][number] | NewerCard["ways"][number];
/** What svy.57 supplies with a stop card: how many wait, and which forks wait on the stopped one. */
export interface StopWords {
  waiting: number | "not-read";
  others: number | "not-read";
  after: readonly string[] | "not-read";
}
/** A stop or newer commit card the host raised, with the counts its words need. */
export interface RaisedPhaseCard {
  card: StopCard | NewerCard;
  stop?: StopWords | undefined;
  openPrs?: number | "not-read" | undefined;
}

export const WAY_ROUTES: Record<PhaseWay, Request["type"]> = {
  hold: "thread.phase.hold",
  end: "thread.phase.end",
  "move-to": "thread.phase.supersede",
  "finish-first": "thread.phase.finish-first",
  "keep-waiting": "thread.phase.keep-waiting",
  "read-again": "thread.phase.read-again",
};

export type PhaseStep = Exclude<PhaseButton, "review">;

export const CHANGED = "Not approved. What this card covers changed since it was drawn.";

export interface PhaseState {
  phases: Readonly<Record<string, PhaseView>>;
  /** The stop and newer commit cards the host raises in a thread. */
  phaseCards: Readonly<Record<string, readonly RaisedPhaseCard[]>>;
  phaseAsks: Readonly<Record<string, PhaseCardAsk>>;
  /** Each rollout thread's sidebar words and the Template commit's rollout, as the host projects them. */
  phaseRows?: PhaseRows | undefined;
  /** A status line button pressed in this window, by thread, until the host answers or refuses. */
  phaseSteps: Readonly<Record<string, PhaseCardAsk>>;
  stepPhase(threadId: string, step: PhaseStep, phaseId?: string): void;
  readPhase(threadId: string): void;
  decidePhase(
    threadId: string,
    phaseId: string,
    decision: "approve" | "decline",
    confirmation?: string,
    revision?: string,
  ): void;
  takePhaseWay(
    threadId: string,
    card: StopCard | NewerCard,
    way: PhaseWay,
    opened?: (id: string) => void,
  ): void;
}

const refusal = (reply: Message) => (reply.type === "error" ? reply.payload.message : undefined);

export function phaseActions(
  get: () => PhaseState,
  set: (change: (state: PhaseState) => Partial<PhaseState>) => void,
  request: Send,
) {
  const put = (threadId: string, patch: { [K in keyof PhaseView]?: PhaseView[K] | undefined }) =>
    set(({ phases }) => {
      const view = { ...phases[threadId], ...patch } as PhaseView;
      for (const key of Object.keys(patch) as (keyof PhaseView)[])
        if (patch[key] === undefined) delete view[key];
      return { phases: { ...phases, [threadId]: view } };
    });
  let sequence = 0;
  const latest = new Map<string, number>();
  const watched = new Set<string>();
  let enabled = false;
  let afterHello: Map<string, string | undefined> | undefined;
  const read = (threadId: string, then?: () => void) => {
    if (!enabled) return then?.();
    const mine = ++sequence;
    latest.set(threadId, mine);
    request("thread.phase.read", { threadId }, (reply) => {
      if (latest.get(threadId) === mine) {
        if (reply.type === "thread.phase.read-result") {
          const before = get().phases[threadId]?.read?.phaseId;
          put(threadId, {
            read: reply.payload,
            ...(before === reply.payload.phaseId ? {} : { refused: undefined }),
          });
          const raised = reply.payload.raised;
          set(({ phaseCards }) => ({
            phaseCards: {
              ...phaseCards,
              [threadId]:
                raised && (raised.card.kind === "stop" || raised.card.kind === "newer-commit")
                  ? [{ ...raised, card: raised.card }]
                  : [],
            },
          }));
        } else if (reply.type === "error") {
          put(threadId, { read: undefined, refused: undefined });
          set(({ phaseCards }) => ({ phaseCards: { ...phaseCards, [threadId]: [] } }));
        }
      }
      then?.();
    });
  };

  const actions: Pick<PhaseState, "readPhase" | "decidePhase" | "takePhaseWay" | "stepPhase"> = {
    stepPhase(threadId, step, phaseId) {
      if (get().phaseSteps[threadId]?.state === "deciding") return;
      if (step !== "deliver" && step !== "merge" && !phaseId) return;
      const id = crypto.randomUUID();
      const ask = (next?: PhaseCardAsk) =>
        set(({ phaseSteps }) => {
          const { [threadId]: _, ...rest } = phaseSteps;
          return { phaseSteps: next ? { ...rest, [threadId]: next } : rest };
        });
      ask({ state: "deciding", request: id });
      request(
        `thread.phase.${step}`,
        step === "deliver" || step === "merge"
          ? { threadId }
          : { threadId, phaseId: phaseId ?? "", confirmation: "" },
        (reply) => {
          const current = get().phaseSteps[threadId];
          if (current?.state !== "deciding" || current.request !== id) return;
          const reason = refusal(reply);
          ask(reason ? { state: "refused", reason } : undefined);
          read(threadId);
        },
        undefined,
        id,
      );
    },
    readPhase(threadId) {
      watched.add(threadId);
      read(threadId);
    },
    decidePhase(threadId, phaseId, decision, confirmation = "", revision) {
      const view = get().phases[threadId];
      if (!view?.read || view.sending) return;
      const approve = decision === "approve";
      if (view.read.phaseId !== phaseId || (approve && view.read.words?.revision !== revision)) {
        put(threadId, {
          refused: undefined,
          said: undefined,
          notice: `${approve ? "Not approved" : "Not declined"}. What this card covers changed since it was drawn.`,
        });
        read(threadId);
        return;
      }
      const { card } = view.read.phase;
      const title = `${card.kind === "merge" ? "Start merging" : "Start delivery of"} ${card.commit.label}`;
      const id = crypto.randomUUID();
      const mine = () => get().phases[threadId]?.sending === id;
      const settle = (patch: Parameters<typeof put>[1] = {}) =>
        read(threadId, () => {
          if (mine()) put(threadId, { sending: undefined, ...patch });
        });
      put(threadId, { sending: id, refused: undefined, notice: undefined, said: undefined });
      const onReply = (reply: Message) => {
        if (!mine()) return;
        if (reply.type !== "error") {
          put(threadId, {
            said: `${title} is ${approve ? "approved" : "declined"}.`,
            ...(approve ? {} : { read: undefined }),
          });
          settle();
          return;
        }
        const { code, message } = reply.payload;
        if (approve && code === "phase_void") {
          put(threadId, { read: undefined });
          request(`thread.phase.${card.kind}`, { threadId }, (raised) => {
            if (!mine()) return;
            const again = refusal(raised);
            settle({
              notice: `${CHANGED} ${again ?? "It is drawn again below."}`,
              said: undefined,
            });
          });
          return;
        }
        if (approve && code === "phase_changed")
          settle({ notice: `${CHANGED} It is drawn again below.` });
        else settle({ refused: message });
      };
      if (approve)
        request(
          "thread.phase.decide",
          {
            threadId,
            phaseId,
            confirmation,
            ...(revision === undefined ? {} : { revision }),
          },
          onReply,
          undefined,
          id,
        );
      else
        request(
          "thread.phase.decline",
          { threadId, phaseId, confirmation: "" },
          onReply,
          undefined,
          id,
        );
    },
    takePhaseWay(threadId, card, way, opened) {
      const route = WAY_ROUTES[way];
      const { phaseId } = card;
      if (
        card.threadId !== threadId ||
        get().phases[threadId]?.read?.phaseId !== phaseId ||
        !get().phaseCards[threadId]?.some(
          ({ card: current }) => current.id === card.id && current.phaseId === phaseId,
        ) ||
        get().phaseAsks[card.id]?.state === "deciding"
      )
        return;
      const id = crypto.randomUUID();
      const ask = (next?: PhaseCardAsk) =>
        set(({ phaseAsks }) => {
          const { [card.id]: _, ...rest } = phaseAsks;
          return { phaseAsks: next ? { ...rest, [card.id]: next } : rest };
        });
      ask({ state: "deciding", request: id });
      request(
        route,
        { threadId, phaseId, confirmation: "", stopId: card.id },
        (reply) => {
          const current = get().phaseAsks[card.id];
          if (current?.state !== "deciding" || current.request !== id) return;
          const matched =
            reply.type === "thread.phase.changed" &&
            reply.payload.threadId === threadId &&
            reply.payload.phaseId === phaseId;
          const reason = matched
            ? undefined
            : (refusal(reply) ?? "This rollout reply did not match the card.");
          if (matched) {
            latest.set(threadId, ++sequence);
            set(({ phaseCards }) => ({
              phaseCards: {
                ...phaseCards,
                [threadId]: (phaseCards[threadId] ?? []).filter(
                  ({ card: current }) => current.id !== card.id || current.phaseId !== phaseId,
                ),
              },
            }));
            if (reply.payload.openedThreadId) opened?.(reply.payload.openedThreadId);
          }
          ask(reason ? { state: "refused", reason } : undefined);
          read(threadId);
        },
        undefined,
        id,
      );
    },
  };

  const settleAll = () =>
    set(({ phases }) => ({
      phases: Object.fromEntries(
        Object.entries(phases).map(([id, { sending: _, ...view }]) => [id, view]),
      ),
      phaseAsks: {},
      phaseSteps: {},
    }));

  return {
    actions,
    /** A phase.changed in the journal only says to ask the host again which phase is current. */
    events(threadId: string, fresh: readonly { type: string }[]) {
      if (fresh.some(({ type }) => type === "phase.changed")) read(threadId);
    },
    /** A sweep may change what a waiting card says. */
    swept(threadId: string) {
      if (watched.has(threadId)) read(threadId);
    },
    /** The host restarted: what was in flight is gone, and a control comes back once its thread is read again. */
    hello() {
      set(() => ({ phaseAsks: {}, phaseSteps: {} }));
      enabled = false;
      afterHello = new Map([...watched].map((id) => [id, undefined]));
      for (const [id, view] of Object.entries(get().phases))
        if (view.sending) afterHello.set(id, view.sending);
    },
    /** The thread list says whether the host has rollout phases; no read is sent while it does not. */
    listed(on: boolean, rows?: PhaseRows) {
      const was = enabled;
      enabled = on;
      if (on ? rows !== get().phaseRows : get().phaseRows)
        set(() => ({ phaseRows: on ? rows : undefined }));
      const again = afterHello;
      afterHello = undefined;
      if (!on) {
        if (Object.keys(get().phases).length > 0) set(() => ({ phases: {} }));
        return;
      }
      if (!again) {
        if (!was) for (const threadId of watched) read(threadId);
        return;
      }
      for (const threadId of watched) if (!again.has(threadId)) again.set(threadId, undefined);
      for (const [threadId, token] of again)
        read(threadId, () => {
          if (token && get().phases[threadId]?.sending === token)
            put(threadId, { sending: undefined });
        });
    },
    unavailable: () => settleAll(),
    forget: (threadId: string) => watched.delete(threadId),
  };
}
