// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Message, PROTOCOL_VERSION, parseMessage } from "@spi-code/contracts";
import { createStore } from "zustand/vanilla";

type Publication = Extract<
  Message,
  { type: "thread.publication.result" }
>["payload"]["publication"];
type Outcome = Extract<Message, { type: "thread.published" }>["payload"]["publication"];
type Request = Extract<Message, { kind: "request" }>;

const reading = { state: "reading" } as const;

export type PublicationState = Publication | typeof reading;

type State = {
  publications: Readonly<Record<string, PublicationState>>;
  outcomes: Readonly<Record<string, Outcome | { outcome: "publishing" }>>;
  /** When each destination was last read. */
  readAt: Readonly<Record<string, number>>;
  read(threadId: string): void;
  /** Reads the destination again, and drops what the last push said. */
  update(threadId: string): void;
  publish(
    threadId: string,
    head: string,
    observedHead: string | null,
    title: string,
    githubConfirmation?: string,
    /** The request the pressed button updates. */
    updates?: number,
  ): void;
  receive(message: Message): void;
};

export function createPublicationStore(post: (message: Message) => void = postToHost) {
  const waiting = new Map<string, (reply: Message) => void>();
  const latest = new Map<string, string>();
  const request = (
    type: Request["type"],
    payload: Request["payload"],
    reply: (message: Message) => void,
    newest?: string,
  ) => {
    const id = crypto.randomUUID();
    const parsed = parseMessage({ version: PROTOCOL_VERSION, id, kind: "request", type, payload });
    if (!parsed.ok) return false;
    if (newest !== undefined) latest.set(newest, id);
    const settle = (message: Message) => {
      if (newest !== undefined && latest.get(newest) !== id) return;
      if (newest !== undefined) latest.delete(newest);
      reply(message);
    };
    waiting.set(id, settle);
    try {
      post(parsed.message);
    } catch {
      waiting.delete(id);
      settle({
        version: PROTOCOL_VERSION,
        id,
        kind: "response",
        type: "error",
        payload: { code: "host_unavailable", message: "The host is not connected." },
      });
    }
    return true;
  };

  return createStore<State>()((set, get) => ({
    publications: {},
    outcomes: {},
    readAt: {},
    update(threadId) {
      set(({ publications, outcomes }) => {
        const { [threadId]: _, ...rest } = outcomes;
        return { publications: { ...publications, [threadId]: reading }, outcomes: rest };
      });
      get().read(threadId);
    },
    read(threadId) {
      if (!get().publications[threadId])
        set(({ publications }) => ({ publications: { ...publications, [threadId]: reading } }));
      const sent = request(
        "thread.publication",
        { threadId },
        (reply) => {
          const publication: Publication =
            reply.type === "thread.publication.result"
              ? reply.payload.publication
              : {
                  state: "not read",
                  reason:
                    reply.type === "error"
                      ? reply.payload.message
                      : "The host did not read the publish destination.",
                };
          set((state) => {
            const { [threadId]: last, ...rest } = state.outcomes;
            // This read is the one a refused push of a moved branch asked for.
            const moved = last?.outcome === "refused" && last.code === "moved";
            return {
              publications: { ...state.publications, [threadId]: publication },
              readAt: { ...state.readAt, [threadId]: Date.now() },
              ...(moved ? { outcomes: rest } : {}),
            };
          });
        },
        threadId,
      );
      if (!sent) throw new Error("Window generated an invalid thread.publication");
    },
    publish(threadId, head, observedHead, title, githubConfirmation, updates) {
      if (get().outcomes[threadId]?.outcome === "publishing") return;
      latest.delete(threadId);
      set(({ outcomes }) => ({
        outcomes: { ...outcomes, [threadId]: { outcome: "publishing" } },
      }));
      const sent = request(
        "thread.publish",
        {
          threadId,
          head,
          observedHead,
          title,
          ...(githubConfirmation === undefined ? {} : { githubConfirmation }),
          ...(updates === undefined ? {} : { updates }),
        },
        (reply) => {
          // A read asked for before this answer can hold the remote as it was before the push.
          latest.delete(threadId);
          const outcome: Outcome =
            reply.type === "thread.published"
              ? reply.payload.publication
              : {
                  outcome: "not known",
                  reason:
                    reply.type === "error"
                      ? reply.payload.message
                      : "The host gave no publishing result.",
                };
          set((state) => {
            const current = state.publications[threadId];
            return {
              outcomes: { ...state.outcomes, [threadId]: outcome },
              ...("request" in outcome && outcome.request && current?.state === "ready"
                ? {
                    publications: {
                      ...state.publications,
                      [threadId]: {
                        ...current,
                        opens: "none",
                        request: outcome.request,
                        observedHead: outcome.head,
                      },
                    },
                  }
                : {}),
            };
          });
          if (outcome.outcome === "not known" || (outcome.outcome === "failed" && outcome.pushed)) {
            set(({ publications }) => ({
              publications: { ...publications, [threadId]: reading },
            }));
          }
          if (outcome.outcome !== "refused" || outcome.code !== "moved") get().read(threadId);
        },
      );
      if (!sent) {
        set(({ outcomes }) => ({
          outcomes: {
            ...outcomes,
            [threadId]: { outcome: "refused", reason: "The displayed head is not valid." },
          },
        }));
      }
    },
    receive(message) {
      if (message.type === "host.hello") {
        waiting.clear();
        latest.clear();
        const cut = Object.entries(get().outcomes).filter(
          ([, was]) => was.outcome === "publishing",
        );
        for (const [id] of cut) {
          const outcome = { outcome: "not known", reason: "The host restarted while publishing." };
          set(({ outcomes, publications }) => ({
            outcomes: { ...outcomes, [id]: outcome as Outcome },
            publications: { ...publications, [id]: reading },
          }));
          get().read(id);
        }
        return;
      }
      if (message.kind !== "response") return;
      const reply = waiting.get(message.id);
      if (!reply) return;
      waiting.delete(message.id);
      reply(message);
    },
  }));
}

function postToHost(message: Message) {
  window.spi?.postMessage(message);
}

export const publicationStore = createPublicationStore();
