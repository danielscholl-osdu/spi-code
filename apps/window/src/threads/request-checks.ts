// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type CheckRead,
  type Message,
  PROTOCOL_VERSION,
  parseMessage,
  type RequestChecks,
} from "@spi-code/contracts";
import { useEffect } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { hostMessages } from "../app/host-messages.js";

export const CHECKS_POLL_MS = 60_000;

/** A thread's own request, as the host last read it from its forge. */
export interface RequestView {
  /** null when the thread has no request; absent when no read has said. */
  request?: RequestChecks["request"];
  /** The newest head GitHub gave for the request; absent until one was read. */
  head?: string;
  /** When GitHub last gave that head, with the request's state and base. */
  headAt?: number;
  /** The last complete read of that head's checks, kept when a later read fails. */
  read?: Extract<CheckRead, { state: "read" }>;
  /** Why the newest read gave no checks; absent when it gave them. */
  unread?: { at: number; reason: string };
}

type RequestChecksState = {
  /** By thread; absent until the host answered once. */
  views: Readonly<Record<string, RequestView>>;
  /** Reads now, and about once a minute while a check is unfinished, until the thread closes. */
  open(threadId: string): void;
  close(threadId: string): void;
  receive(message: Message): void;
};

const same = (a: RequestView["request"], b: RequestView["request"]) =>
  a?.forge === b?.forge && a?.repository === b?.repository && a?.number === b?.number;

export function createRequestChecksStore(
  post: (message: Message) => void = (message) => window.spi?.postMessage(message),
) {
  /** The thread each read in flight is for, by request id; one read at a time for a thread. */
  const reading = new Map<string, string>();
  const again = new Set<string>();
  const opened = new Set<string>();
  const polls = new Map<string, ReturnType<typeof setTimeout>>();
  /** Heads a newer one replaced, and the one an answer went back to. */
  const replaced = new Map<string, Set<string>>();
  const doubted = new Map<string, { head: string; at: number }>();
  /** When the newest read taken for each thread was made, by the host's clock. */
  const newest = new Map<string, number>();

  return createStore<RequestChecksState>()((set, get) => {
    const put = (threadId: string, view: RequestView) =>
      set(({ views }) => ({ views: { ...views, [threadId]: view } }));
    const unschedule = (threadId: string) => {
      clearTimeout(polls.get(threadId));
      polls.delete(threadId);
    };
    const schedule = (threadId: string) => {
      unschedule(threadId);
      if (!opened.has(threadId)) return;
      if (get().views[threadId]?.read?.settled === false || doubted.has(threadId))
        polls.set(
          threadId,
          setTimeout(() => read(threadId), CHECKS_POLL_MS),
        );
    };
    const failed = (threadId: string, reason: string) => {
      const view = get().views[threadId];
      put(threadId, { ...view, unread: { at: Date.now(), reason } });
      schedule(threadId);
    };
    const read = (threadId: string) => {
      if ([...reading.values()].includes(threadId)) {
        again.add(threadId);
        return;
      }
      const id = crypto.randomUUID();
      const parsed = parseMessage({
        version: PROTOCOL_VERSION,
        id,
        kind: "request",
        type: "thread.request.checks",
        payload: { threadId },
      });
      if (!parsed.ok) throw new Error("Window generated an invalid thread.request.checks");
      reading.set(id, threadId);
      try {
        post(parsed.message);
      } catch {
        reading.delete(id);
        failed(threadId, "The host is not connected.");
      }
    };
    /**
     * Whether the answer is for a head a newer one already replaced. GitHub can answer from before
     * a push, so one such answer is dropped; a second, later one in a row is a branch that was put
     * back.
     */
    const stale = (threadId: string, head: string, at: number, held: string | undefined) => {
      const doubt = doubted.get(threadId);
      if (doubt?.head === head && at <= doubt.at) return true;
      if (head === held || !replaced.get(threadId)?.has(head) || doubt?.head === head) {
        doubted.delete(threadId);
        return false;
      }
      doubted.set(threadId, { head, at });
      return true;
    };
    const take = ({ threadId, request, read }: RequestChecks) => {
      const known = get().views[threadId];
      const held = known && same(known.request, request) ? known : undefined;
      if (read) {
        const taken = newest.get(threadId) ?? -1;
        const repeated = held && (!read.head || read.head === held.head);
        if (read.at < taken || (read.at === taken && repeated)) return;
      }
      if (!held) {
        replaced.delete(threadId);
        doubted.delete(threadId);
      }
      if (!read) return put(threadId, { request });
      const head = read.head ?? held?.head;
      const headAt = read.head ? read.at : held?.headAt;
      if (read.head && stale(threadId, read.head, read.at, held?.head)) return;
      newest.set(threadId, read.at);
      if (held?.head && held.head !== head)
        replaced.set(threadId, new Set([...(replaced.get(threadId) ?? []), held.head]));
      const kept = held?.head === head ? held?.read : undefined;
      const view = {
        request: read.head ? request : request && { ...held?.request, ...request },
        ...(head ? { head } : {}),
        ...(headAt === undefined ? {} : { headAt }),
      };
      if (read.state === "read") put(threadId, { ...view, read });
      else
        put(threadId, {
          ...view,
          ...(kept ? { read: kept } : {}),
          unread: { at: read.at, reason: read.reason },
        });
    };
    return {
      views: {},
      open(threadId) {
        opened.add(threadId);
        read(threadId);
      },
      close(threadId) {
        opened.delete(threadId);
        again.delete(threadId);
        unschedule(threadId);
      },
      receive(message) {
        const lost = message.type === "error" && message.payload.code === "host_unavailable";
        if (lost || message.type === "host.hello") {
          const waiting = new Set(reading.values());
          reading.clear();
          again.clear();
          if (lost) for (const threadId of waiting) failed(threadId, message.payload.message);
          else for (const threadId of opened) read(threadId);
          return;
        }
        const threadId = message.kind === "response" && reading.get(message.id);
        if (!threadId) return;
        reading.delete(message.id);
        if (message.type === "thread.request.checks.result") {
          take(message.payload);
          schedule(threadId);
        } else
          failed(
            threadId,
            message.type === "error"
              ? message.payload.message
              : "The host did not read the checks.",
          );
        if (again.delete(threadId)) read(threadId);
      },
    };
  });
}

export const requestChecksStore = createRequestChecksStore();
hostMessages.subscribe((message) => requestChecksStore.getState().receive(message));

/**
 * The open thread's request. It is read when the thread opens, when `ends` changes (a turn or a
 * wait ended) and when the window gets focus back.
 */
export function useRequestChecks(threadId: string, ends: number): RequestView | undefined {
  // biome-ignore lint/correctness/useExhaustiveDependencies: each end reads again.
  useEffect(() => {
    requestChecksStore.getState().open(threadId);
  }, [threadId, ends]);
  useEffect(() => {
    const read = () => requestChecksStore.getState().open(threadId);
    window.addEventListener("focus", read);
    return () => {
      window.removeEventListener("focus", read);
      requestChecksStore.getState().close(threadId);
    };
  }, [threadId]);
  return useStore(requestChecksStore, ({ views }) => views[threadId]);
}
