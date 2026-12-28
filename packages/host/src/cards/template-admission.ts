// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Card } from "@spi-code/contracts";
import type { ExecOptions, LaneLoad } from "@spi-code/core";
import type { SendCredential, SendExec } from "../exec/send-credential.js";
import type { CardStore, IntentInput, IntentWriter } from "./store.js";

export interface AdmissionLanes {
  load?: LaneLoad;
  observedAt?: string;
}

export interface AdmissionOptions {
  cards: Pick<CardStore, "laneCharges">;
  lanes: () => AdmissionLanes;
  signal: AbortSignal;
  bindingTimeoutMs?: number;
  hold?: (card: Card) => string | undefined;
  phaseCharges?: () => string[];
}

export type TemplateBorrow = "borrows" | "no borrow" | "no run" | "unread";
export type TemplateWriteBinding =
  | { kind: "unread" | "false"; reason: string }
  | { kind: "holds"; intent: IntentInput; borrow: TemplateBorrow; credential: SendCredential };

const borrowsLane = (borrow: TemplateBorrow) => borrow !== "no borrow" && borrow !== "no run";

const admissions = new WeakMap<AdmissionOptions["cards"], Promise<void>>();
const BINDING_TIMEOUT_MS = 60_000;

interface LaneCharges {
  cards: AdmissionOptions["cards"];
  phaseCharges?: AdmissionOptions["phaseCharges"] | undefined;
}

export function occupiedLanes(load: LaneLoad, { cards, phaseCharges }: LaneCharges): number {
  return new Set([
    ...load.inflight.map(({ repo }) => repo.toLowerCase()),
    ...(load.claims ?? []).map(({ repo }) => repo.toLowerCase()),
    ...cards.laneCharges(),
    ...(phaseCharges?.() ?? []),
  ]).size;
}

function laneRoom({ load, observedAt }: AdmissionLanes, charges: LaneCharges) {
  if (load?.cap === null) return { value: "no lane cap set", limited: false };
  if (!load || load.unread) return { reason: `lanes not read since ${observedAt ?? "never"}` };
  const occupied = occupiedLanes(load, charges);
  if (occupied >= load.cap) return { reason: `lane full (${occupied} of ${load.cap})` };
  return { value: `${occupied} of ${load.cap} before dispatch`, limited: true };
}

export function withTemplateAdmission<T>(cards: AdmissionOptions["cards"], admit: () => T) {
  const task = (admissions.get(cards) ?? Promise.resolve()).then(admit);
  admissions.set(
    cards,
    task.then(
      () => {},
      () => {},
    ),
  );
  return task;
}

/** Use for binding reads. The sender uses its ordinary exec after admission has finished. */
export function bindingExec(exec: SendExec, signal: AbortSignal): SendExec {
  const options = (opts: ExecOptions = {}) => {
    signal.throwIfAborted();
    return { ...opts, signal: opts.signal ? AbortSignal.any([opts.signal, signal]) : signal };
  };
  return {
    runJSON: <T>(cmd: string, args: string[], opts?: ExecOptions) =>
      exec.runJSON<T>(cmd, args, options(opts)),
    runText: (cmd, args, opts) => exec.runText(cmd, args, options(opts)),
    sendCredential: async (host) => {
      signal.throwIfAborted();
      return exec.sendCredential(host, signal);
    },
  };
}

/** The binding callback only reads. The lock ends at intent commit, before the caller can send. */
export function admitTemplateWrite(
  {
    cards,
    lanes,
    signal,
    bindingTimeoutMs = BINDING_TIMEOUT_MS,
    hold,
    phaseCharges,
  }: AdmissionOptions,
  card: Card,
  writes: IntentWriter,
  bind: (signal: AbortSignal) => Promise<TemplateWriteBinding>,
  wakeBorrow?: () => TemplateBorrow,
) {
  return withTemplateAdmission(cards, async () => {
    const charges = { cards, phaseCharges };
    const held = hold?.(card);
    if (held) {
      writes.wait(held);
      return;
    }
    if (card.state === "waiting" && borrowsLane(wakeBorrow?.() ?? "unread")) {
      const room = laneRoom(lanes(), charges);
      if ("reason" in room) {
        writes.wait(room.reason);
        return;
      }
    }
    const deadline = new AbortController();
    const bindingSignal = AbortSignal.any([signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), bindingTimeoutMs);
    let abort!: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => reject(bindingSignal.reason);
      bindingSignal.addEventListener("abort", abort, { once: true });
    });
    let bound: TemplateWriteBinding;
    try {
      bindingSignal.throwIfAborted();
      bound = await Promise.race([Promise.resolve().then(() => bind(bindingSignal)), interrupted]);
      bindingSignal.throwIfAborted();
    } catch {
      writes.wait(
        signal.aborted
          ? "Binding reads interrupted."
          : deadline.signal.aborted
            ? "binding reads timed out"
            : "Bindings not read.",
      );
      return;
    } finally {
      clearTimeout(timer);
      bindingSignal.removeEventListener("abort", abort);
    }
    if (bound.kind !== "holds") {
      if (bound.kind === "unread") writes.wait(bound.reason);
      else writes.bindingFailed(bound.reason);
      return;
    }
    const stillHeld = hold?.(card);
    if (stillHeld) {
      writes.wait(stillHeld);
      return;
    }
    const { intent, borrow, credential } = bound;
    const borrows = borrowsLane(borrow);
    const room = borrows
      ? laneRoom(lanes(), charges)
      : { value: "does not borrow", limited: false };
    if ("reason" in room) {
      writes.wait(room.reason);
      return;
    }
    if (card.state !== "waiting" && room.limited && writes.hasEarlierWait()) {
      writes.wait("Earlier cards are waiting for lane room.");
      return;
    }
    const recorded = writes.record(
      {
        ...intent,
        bindings: intent.bindings.map((binding) =>
          binding.name === "laneRoom" ? { ...binding, value: room.value } : binding,
        ),
      },
      borrows,
    );
    return { argv: recorded.argv, credential };
  });
}
