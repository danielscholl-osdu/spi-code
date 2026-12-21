// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Message, PhaseCard, PhaseReadResult } from "@spi-code/contracts";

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
  phaseId: string;
  read?: PhaseReadResult;
  sending?: string;
  refused?: string;
  notice?: string;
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
  stop?: StopWords;
  openPrs?: number | "not-read";
}

/** The ways the host has a route for; the others wait on svy.57. */
export const WAY_ROUTES: Partial<Record<PhaseWay, Request["type"]>> = {
  hold: "thread.phase.hold",
  end: "thread.phase.end",
  "move-to": "thread.phase.supersede",
};

export const CHANGED = "Not approved. What this card covers changed since it was drawn.";

export interface PhaseState {
  phases: Readonly<Record<string, PhaseView>>;
  /** The stop and newer commit cards the host raises in a thread. */
  phaseCards: Readonly<Record<string, readonly RaisedPhaseCard[]>>;
  phaseAsks: Readonly<Record<string, PhaseCardAsk>>;
  decidePhase(threadId: string, decision: "approve" | "decline", confirmation?: string): void;
  takePhaseWay(threadId: string, card: StopCard | NewerCard, way: PhaseWay): void;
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
  const read = (threadId: string, phaseId: string, then?: (result: PhaseReadResult) => void) =>
    request("thread.phase.read", { threadId, phaseId }, (reply) => {
      if (reply.type !== "thread.phase.read-result") return;
      if (get().phases[threadId]?.phaseId === phaseId) put(threadId, { read: reply.payload });
      then?.(reply.payload);
    });
  const learn = (threadId: string, phaseId: string) => {
    if (get().phases[threadId]?.phaseId !== phaseId) put(threadId, { phaseId, read: undefined });
    read(threadId, phaseId);
  };

  const actions: Pick<PhaseState, "decidePhase" | "takePhaseWay"> = {
    decidePhase(threadId, decision, confirmation = "") {
      const view = get().phases[threadId];
      if (!view?.read || view.sending) return;
      const { phaseId } = view;
      const id = crypto.randomUUID();
      const mine = () => get().phases[threadId]?.sending === id;
      put(threadId, { sending: id, refused: undefined, notice: undefined });
      const reRaise = (kind: "deliver" | "merge") =>
        request(`thread.phase.${kind}`, { threadId }, (raised) => {
          if (!mine()) return;
          const again = refusal(raised);
          put(threadId, {
            sending: undefined,
            notice: again ? `${CHANGED} ${again}` : `${CHANGED} It is drawn again below.`,
          });
          if (raised.type === "thread.phase.changed") learn(threadId, raised.payload.phaseId);
        });
      const onReply = (reply: Message) => {
        if (!mine()) return;
        const reason = refusal(reply);
        if (!reason) {
          put(threadId, { sending: undefined });
          read(threadId, phaseId);
          return;
        }
        read(threadId, phaseId, (result) => {
          if (!mine()) return;
          if (result.phase.state === "void" && decision === "approve")
            reRaise(result.phase.card.kind);
          else put(threadId, { sending: undefined, refused: reason });
        });
      };
      if (decision === "approve")
        request("thread.phase.decide", { threadId, phaseId, confirmation }, onReply, undefined, id);
      else
        request(
          "thread.phase.decline",
          { threadId, phaseId, confirmation: "" },
          onReply,
          undefined,
          id,
        );
    },
    takePhaseWay(threadId, card, way) {
      const route = WAY_ROUTES[way];
      const phaseId = get().phases[threadId]?.phaseId;
      if (!route || !phaseId || get().phaseAsks[card.id]?.state === "deciding") return;
      const id = crypto.randomUUID();
      const ask = (next?: PhaseCardAsk) =>
        set(({ phaseAsks }) => {
          const { [card.id]: _, ...rest } = phaseAsks;
          return { phaseAsks: next ? { ...rest, [card.id]: next } : rest };
        });
      ask({ state: "deciding", request: id });
      const base = { threadId, phaseId, confirmation: "" as const };
      const payload =
        way === "hold" && card.kind === "stop" ? { ...base, stopId: card.stop.id } : base;
      request(
        route,
        payload,
        (reply) => {
          const current = get().phaseAsks[card.id];
          if (current?.state !== "deciding" || current.request !== id) return;
          const reason = refusal(reply);
          ask(reason ? { state: "refused", reason } : undefined);
          read(threadId, phaseId);
        },
        undefined,
        id,
      );
    },
  };

  return {
    actions,
    /** A phase.changed in the journal names the thread's latest phase: replayed on subscribe, live after. */
    events(threadId: string, fresh: readonly { type: string; phaseId?: string }[]) {
      const phaseId = fresh.filter(({ type }) => type === "phase.changed").at(-1)?.phaseId;
      if (phaseId) learn(threadId, phaseId);
    },
    /** A sweep may change what a waiting card says. */
    swept(threadId: string) {
      const view = get().phases[threadId];
      if (view) read(threadId, view.phaseId);
    },
    /** The host restarted: what was in flight is gone, and each phase is read again. */
    hello() {
      set(({ phases }) => ({
        phases: Object.fromEntries(
          Object.entries(phases).map(([id, { sending: _, ...view }]) => [id, view]),
        ),
        phaseAsks: {},
      }));
      for (const [threadId, { phaseId }] of Object.entries(get().phases)) read(threadId, phaseId);
    },
    unavailable() {
      set(({ phases }) => ({
        phases: Object.fromEntries(
          Object.entries(phases).map(([id, { sending: _, ...view }]) => [id, view]),
        ),
        phaseAsks: {},
      }));
    },
  };
}
