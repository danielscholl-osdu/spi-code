// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Exec, ExecOptions, LaneLoad } from "@spi-code/core";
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
}

export type TemplateBorrow = "borrows" | "no borrow" | "no run" | "unread";
export type TemplateWriteBinding =
  | { reason: string }
  | { intent: IntentInput; borrow: TemplateBorrow };

const admissions = new WeakMap<AdmissionOptions["cards"], Promise<void>>();
const BINDING_TIMEOUT_MS = 60_000;

function laneRoom({ load, observedAt }: AdmissionLanes, charges: string[]) {
  if (load?.cap === null) return "no lane cap set";
  if (!load || load.unread) return { reason: `lanes not read since ${observedAt ?? "never"}` };
  const occupied = new Set([
    ...load.inflight.map(({ repo }) => repo.toLowerCase()),
    ...(load.claims ?? []).map(({ repo }) => repo.toLowerCase()),
    ...charges,
  ]);
  if (occupied.size >= load.cap) return { reason: `lane full (${occupied.size} of ${load.cap})` };
  return `${occupied.size} of ${load.cap} before dispatch`;
}

/** Use for binding reads. The sender uses its ordinary exec after admission has finished. */
export function bindingExec(exec: Exec, signal: AbortSignal): Exec {
  const options = (opts: ExecOptions = {}) => {
    signal.throwIfAborted();
    return { ...opts, signal: opts.signal ? AbortSignal.any([opts.signal, signal]) : signal };
  };
  return {
    runJSON: <T>(cmd: string, args: string[], opts?: ExecOptions) =>
      exec.runJSON<T>(cmd, args, options(opts)),
    runText: (cmd, args, opts) => exec.runText(cmd, args, options(opts)),
  };
}

/** The binding callback only reads. The lock ends at intent commit, before the caller can send. */
export function admitTemplateWrite(
  { cards, lanes, signal, bindingTimeoutMs = BINDING_TIMEOUT_MS }: AdmissionOptions,
  writes: IntentWriter,
  bind: (signal: AbortSignal) => Promise<TemplateWriteBinding>,
) {
  const task = (admissions.get(cards) ?? Promise.resolve()).then(async () => {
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
    } catch (error) {
      if (!deadline.signal.aborted || signal.aborted) throw error;
      writes.bindingFailed("binding reads timed out");
      return;
    } finally {
      clearTimeout(timer);
      bindingSignal.removeEventListener("abort", abort);
    }
    if ("reason" in bound) {
      writes.bindingFailed(bound.reason);
      return;
    }
    const { intent, borrow } = bound;
    const borrows = borrow !== "no borrow" && borrow !== "no run";
    const room = borrows ? laneRoom(lanes(), cards.laneCharges()) : "does not borrow";
    if (typeof room !== "string") {
      writes.bindingFailed(room.reason);
      return;
    }
    return writes.record(
      {
        ...intent,
        bindings: intent.bindings.map((binding) =>
          binding.name === "laneRoom" ? { ...binding, value: room } : binding,
        ),
      },
      borrows,
    );
  });
  admissions.set(
    cards,
    task.then(
      () => {},
      () => {},
    ),
  );
  return task;
}
