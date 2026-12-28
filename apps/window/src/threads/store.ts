// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type AccessMode,
  type Message,
  type ModelCatalogResult,
  PROTOCOL_VERSION,
  parseMessage,
  ReasoningEffortSchema,
  type ThreadRollouts,
  type ThreadWireEvent,
} from "@spi-code/contracts";
import { createStore } from "zustand/vanilla";
import type { Route } from "../app/navigation.js";
import { NOT_RUN, type PendingSend } from "./entries.js";
import { LANDS_IN_LABELS, type LandsInChoice, landsInChoices } from "./lands-in.js";
import { AUTO, type ModelPrefs, readModelPrefs } from "./model-prefs.js";
import { startChoice } from "./models.js";
import { type PhaseState, phaseActions } from "./phases.js";
import type { ModelChoice } from "./types.js";

type Request = Extract<Message, { kind: "request" }>;
export type ThreadSummary = Extract<
  Message,
  { type: "threads.result" }
>["payload"]["threads"][number];
export type ChipResult = Extract<Message, { type: "thread.chip.result" }>["payload"];
export type RolloutCommit = NonNullable<
  Extract<Message, { type: "threads.result" }>["payload"]["rollouts"]
>[number];
/** A card decision this window sent: on its way, or refused with the host's reason. */
export type CardDecisionState =
  | { state: "deciding"; request: string }
  | { state: "refused"; reason: string };

/** Into a running turn: read at its next step, or held for the next turn. */
type SendMode = "steer" | "next";

/** The draft's route id: a thread not yet started. */
export const NEW_THREAD = "new";

/** A row or popover a thread can be asked about: its subject, title and fork. */
export interface AskTarget {
  subject: string;
  label: string;
  /** The row's fork; absent when the row has none. */
  scope?: string;
  origin?: string;
  /** The thread this target is the finding of, which a thread started from it continues. */
  parent?: string;
  /** Forge links the latest sweep attached to this row. */
  urls?: readonly string[];
}

/** Where a draft was opened from, which its back link returns to. */
export interface DraftFrom {
  label: string;
  route: Route;
}

export interface Draft {
  scope: string;
  /** Bumped by each new draft, so its composer starts afresh with the draft's words. */
  opened?: number;
  /** The words the draft opens with, as a sentence asked from Find. */
  text?: string;
  /** The thread this draft continues, whose finding must be its chip. */
  parent?: string;
  /** Where the draft's work lands; absent is Asking. */
  landsIn?: LandsInChoice;
  /** The operator's choice for edits on the branch; absent lets them pass. */
  accessMode?: AccessMode;
  from?: DraftFrom;
  subject?: { id: string; label: string };
  origin?: string;
  chip?: { state: "packing" } | ({ state: "done" } & ChipResult);
  /** The message on its way while the host starts the thread, the words sent and those typed since. */
  sending?: { words: string; message: PendingSend; stopping?: true; typed?: string };
  /** Why the last send started no thread, and the words to put back in the composer; unread until it is shown. */
  failure?: { reason: string; words?: string; unread?: true };
}

/** A packed chip and what it was packed from. */
type HeldChip = Required<Pick<Draft, "subject" | "chip">> & {
  /** When the message it came back from was sent; absent on one the operator attached. */
  sentAt?: number;
};

type ThreadsState = {
  /** null until the host lists its threads. */
  threads: readonly ThreadSummary[] | null;
  /** Each subscribed thread's journal so far; a hello resubscribes every key. */
  events: Readonly<Record<string, readonly ThreadWireEvent[]>>;
  rollouts: Readonly<Record<string, ThreadRollouts>>;
  failures: Readonly<Record<string, string>>;
  /** Messages sent from this window whose turn has not ended. */
  pending: Readonly<Record<string, PendingSend>>;
  /** Words the host refused unrecorded, in the order sent, and those typed while their thread started, until its composer takes them. */
  unsent: Readonly<Record<string, { words: readonly string[]; typed?: string; focus?: true }>>;
  /** What each thread's composer has held since it took words back, until its next send. */
  boxes: Readonly<Record<string, string>>;
  /** The chip of a first message the host refused unrecorded, which its thread's next message carries. */
  chips: Readonly<Record<string, HeldChip>>;
  /** Threads whose Stop was pressed and whose turn has not ended. */
  stopping: Readonly<Record<string, true>>;
  /** Threads the host deleted, which a list or event it sent earlier must not bring back. */
  deleted: Readonly<Record<string, true>>;
  /** The host's last list, which `threads` shows with what this window knows sooner. */
  listed: readonly ThreadSummary[] | null;
  /** Threads the host started for this window that its list does not hold yet. */
  started: Readonly<Record<string, ThreadSummary>>;
  /** Template commits whose rollout a sweep proved, newest first; kept when a list leaves them out. */
  rolloutCommits: readonly RolloutCommit[];
  /** The host's answer to the last rollout search. */
  foundRollouts: readonly RolloutCommit[];
  catalog: ModelCatalogResult | null;
  /** Why the last read of Copilot's models failed; the catalog read before it stays. */
  catalogFailure: string | null;
  choices: Readonly<Record<string, ModelChoice>>;
  draft: Draft | null;
  /** The row or popover open now, which ⌘N carries. */
  target: AskTarget | null;
  undo: { id: string; title: string } | null;
  /** Why the last press in the sidebar, or on a control that opens a rollout, was refused. */
  refused: { reason: string } | null;
  /** Card decisions sent from this window, by thread and card, until the host answers or refuses. */
  cardDecisions: Readonly<Record<string, Readonly<Record<string, CardDecisionState>>>>;
  /** A branch being started, or why it did not start. */
  landing: Readonly<Record<string, { target: LandsInChoice } | { reason: string }>>;
  /** A branch being discarded, or why it was not. */
  discarding: Readonly<Record<string, { state: "discarding" } | { state: "kept"; reason: string }>>;
  phases: PhaseState["phases"];
  phaseCards: PhaseState["phaseCards"];
  phaseAsks: PhaseState["phaseAsks"];
  readPhase: PhaseState["readPhase"];
  decidePhase: PhaseState["decidePhase"];
  takePhaseWay: PhaseState["takePhaseWay"];
  phaseRows?: PhaseState["phaseRows"];
  phaseSteps: PhaseState["phaseSteps"];
  stepPhase: PhaseState["stepPhase"];
  setTarget(target: AskTarget | null): void;
  startDraft(
    scope: string,
    target?: AskTarget | null,
    from?: DraftFrom,
    text?: string,
    landsIn?: Draft["landsIn"],
  ): void;
  /** The draft's page showed why its last send started no thread. */
  readFailure(): void;
  setDraftScope(scope: string): void;
  setDraftLandsIn(choice: LandsInChoice): void;
  setDraftAccess(accessMode: AccessMode): void;
  /** Attaches a row as the draft's one chip, in place of any chip there. */
  attachDraftChip(target: AskTarget): void;
  removeDraftChip(): void;
  /** Attaches a page or row to a thread's next message, in place of any chip there. */
  attachChip(threadId: string, target: AskTarget): void;
  /** Sends the draft's first message: the words as typed, and whether it asks only about the chip. */
  sendDraft(
    send: { words: string; chipOnly: boolean },
    onStarted: (threadId: string) => void,
  ): void;
  /**
   * Sends a thread's message. Words come only from the composer: they go back to it if the host
   * refuses the message, and only such a send carries the chip the thread holds.
   */
  send(threadId: string, text: string, words?: string, mode?: SendMode): void;
  /** Takes back a message Copilot has not read; `edit` puts its words in the composer. */
  cancelMessage(threadId: string, messageId: string, edit?: string): void;
  /** Puts words in a thread's composer, ahead of what is typed there. */
  fill(threadId: string, words: string): void;
  rename(threadId: string, title: string): void;
  /** Whether Copilot asks before each edit, from the next one. */
  setAccess(threadId: string, accessMode: AccessMode): void;
  /** Starts an Asking thread's branch where it lands, with its history kept. */
  land(threadId: string, target: Exclude<LandsInChoice, "asking">): void;
  /** Removes the thread's branch and worktree, which nothing was pushed from. */
  discard(threadId: string, onDiscarded?: () => void): void;
  /** The composer took the words back, so what it holds is kept from here on. */
  takeUnsent(threadId: string): void;
  /** What a composer holds now, kept if it took words back so leaving the page does not lose them. */
  typeInBox(threadId: string, box: string): void;
  removeChip(threadId: string): void;
  /** What the operator typed while the host starts the draft's thread. */
  typeWhileStarting(words: string): void;
  decideApproval(threadId: string, turnId: string, approvalId: string, approved: boolean): void;
  decideCard(threadId: string, cardId: string, decision: "approve" | "decline"): void;
  stop(threadId: string): void;
  /** Stop pressed while the host starts the draft's thread: its turn is stopped once it begins. */
  stopDraft(): void;
  open(threadId: string, entered?: boolean): void;
  /** Opens the one thread that follows a template commit's rollout, which the host starts the first time. */
  openRollout(sha: string, onOpened: (threadId: string) => void): void;
  /** Asks the host for every proved rollout commit starting with the prefix, past the newest twenty. */
  searchRollouts(prefix: string): void;
  /** A refusal reads at the window's bottom left; `inThread` puts it in the thread instead. */
  settle(
    thread: ThreadSummary,
    onSettled?: (threads: readonly ThreadSummary[]) => void,
    options?: { inThread?: boolean },
  ): void;
  unsettle(threadId: string, options?: { restore?: boolean; inThread?: boolean }): void;
  /** Settles or reopens the open thread from its own controls. */
  toggle(thread: ThreadSummary, onSettled?: (threads: readonly ThreadSummary[]) => void): void;
  /** Deletes a thread for good; its worktree and branch stay. */
  remove(thread: ThreadSummary, onRemoved?: (threads: readonly ThreadSummary[]) => void): void;
  dismissUndo(): void;
  dismissRefused(): void;
  choose(key: string, choice: ModelChoice): void;
  listModels(): void;
  receive(reply: Message): void;
};

const STATUS_EVENTS = new Set([
  "message.sent",
  "turn.started",
  "turn.finished",
  "message.cancelled",
  "approval.requested",
  "approval.resolved",
  "approval.cancelled",
  "thread.settled",
  "thread.unsettled",
  "thread.seen",
  "thread.note",
  "thread.renamed",
  "thread.access-changed",
  "thread.landed",
  "thread.pushed",
  "thread.discarded",
  "card.raised",
  "card.state",
]);
const failed = (message: Message) =>
  message.type === "error" ? message.payload.message : undefined;

const refusal = (what: string, title: string | undefined, reason: string) =>
  `Not ${what}: ${title ?? "Untitled thread"}. ${reason}`;

/** The model and effort a thread's last message used, which its next one keeps unless changed. */
function lastChoice(events: readonly ThreadWireEvent[] | undefined): ModelChoice | null {
  const last = [...(events ?? [])].reverse().find((event) => event.type === "message.sent");
  if (last?.type !== "message.sent" || !last.message.model) return null;
  return {
    model: last.message.model,
    ...(last.message.reasoningEffort ? { effort: last.message.reasoningEffort } : {}),
  };
}

/**
 * The model the draft or a thread's next message uses: the one chosen in this window, else its last
 * message's, else what new threads start on. Null leaves it to the host: a thread whose messages
 * name no model, or whose journal is not read.
 */
export function threadChoice(
  { choices, events, catalog }: Pick<ThreadsState, "choices" | "events" | "catalog">,
  key: string,
  prefs: ModelPrefs = readModelPrefs(),
): ModelChoice | null {
  const own = choices[key] ?? lastChoice(events[key]);
  if (own) return own;
  const known = events[key];
  const fresh =
    key === "draft" || (known?.length && !known.some(({ type }) => type === "message.sent"));
  if (!fresh) return null;
  const start = startChoice(catalog, prefs);
  return start.model === AUTO ? null : start;
}

/** What a send with a chip and no words asks; the empty composer shows it as its placeholder. */
export const CHIP_ONLY_PROMPT =
  "Look at what's attached and tell me what stands out and what I should do next.";

/** The chip a continuation must carry: its parent's last answer. */
export const findingOf = (parent: string) => `finding:${parent}`;

/**
 * Puts refused words in the box after those `before` put back, if the box still starts with them,
 * and ahead of the rest as typed. `at` and `length` say where they went, to move the selection.
 */
export function putBack(text: string, before: string, words: string) {
  const at = before && text.startsWith(before) ? before.length : 0;
  const rest = text.slice(at);
  const inserted = `${at ? "\n" : ""}${words}${rest && !(at && rest.startsWith("\n")) ? "\n" : ""}`;
  const restored = `${text.slice(0, at)}${at ? "\n" : ""}${words}`;
  return { text: text.slice(0, at) + inserted + rest, restored, at, length: inserted.length };
}

const withoutSending = ({ sending: _, ...draft }: Draft): Draft => draft;
/** The draft as it was before a send that started no thread, its words put back. */
const failDraft = (draft: Draft, reason: string): Draft => {
  const sent = draft.sending?.words ?? "";
  const typed = draft.sending?.typed ?? "";
  const words = sent.trim() ? putBack(typed, "", sent).text : typed;
  return {
    ...withoutSending(draft),
    failure: { reason, ...(words ? { words } : {}), unread: true },
  };
};
const withWords = (unsent: ThreadsState["unsent"], threadId: string, words: readonly string[]) => ({
  ...unsent,
  [threadId]: { ...unsent[threadId], words: [...(unsent[threadId]?.words ?? []), ...words] },
});
const without = <T>(record: Readonly<Record<string, T>>, key: string) => {
  const { [key]: _, ...rest } = record;
  return rest;
};

/** A short title from the operator's first words. */
function threadTitle(text: string): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  if (line.length <= 72) return line;
  const cut = line.slice(0, 72);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 40)).trimEnd()}…`;
}

/** Requests a hello makes again, so one posted before the port arrived is not held for it. */
const REDONE_AT_HELLO = new Set<Request["type"]>([
  "threads.list",
  "thread.subscribe",
  "thread.chip",
  "thread.phase.read",
]);
/** Phase decisions a lost port drops: each is made again on the card the next read draws. */
const NEVER_REPLAYED = new Set<Request["type"]>([
  "thread.phase.decide",
  "thread.phase.decline",
  "thread.phase.deliver",
  "thread.phase.merge",
  "thread.phase.pause",
  "thread.phase.resume",
  "thread.phase.hold",
  "thread.phase.keep-waiting",
  "thread.phase.read-again",
  "thread.phase.finish-first",
  "thread.phase.end",
  "thread.phase.supersede",
]);
/** The thread.start refusal that means the chip's preview is no longer what Copilot would get. */
const STALE_PREVIEW = "stale_preview";

/** Each commit's newest proof from both lists, newest first: a partial list never drops one. */
function withProofs(
  held: readonly RolloutCommit[],
  listed: readonly RolloutCommit[],
): RolloutCommit[] {
  const by = new Map(held.map((commit) => [commit.sha, commit]));
  for (const commit of listed) {
    const known = by.get(commit.sha);
    if (!known || known.provedAt <= commit.provedAt) by.set(commit.sha, commit);
  }
  return [...by.values()].sort((a, b) => b.provedAt.localeCompare(a.provedAt));
}

export function createThreadStore(post: (message: Message) => void = postToHost) {
  /** Requests made before the host port arrived, posted after the next hello; a start keeps its draft's serial. */
  type Held = { message: Message; then?: (message: Message) => void; serial?: number };
  let held: Held[] = [];
  const waiting = new Map<string, Held>();
  /** Sends the journal has not shown, by request, which is also the id it records them under. */
  const unrecorded = new Set<string>();
  /** Each thread's sends the last host had not answered, until the next one's journal is read. */
  const lost = new Map<string, Held[]>();
  /** Messages the operator took back or a refusal gave back: each is settled once. */
  const back = new Set<string>();
  /** Messages taken back from their own row, with the words to edit. */
  const asked = new Map<string, string | undefined>();
  const deliver = ({ message, then, serial }: Held) => {
    if (then) waiting.set(message.id, { message, then });
    try {
      post(message);
    } catch {
      waiting.delete(message.id);
      if (NEVER_REPLAYED.has(message.type as Request["type"])) return;
      held.push({
        message,
        ...(then ? { then } : {}),
        ...(serial === undefined ? {} : { serial }),
      });
    }
  };
  /** The drafts whose held start the next hello will post. */
  const heldStarts = () =>
    new Set(held.flatMap(({ serial }) => (serial === undefined ? [] : [serial])));
  const request = (
    type: Request["type"],
    payload: Request["payload"],
    then?: (message: Message) => void,
    serial?: number,
    id: string = crypto.randomUUID(),
  ) => {
    const parsed = parseMessage({ version: PROTOCOL_VERSION, id, kind: "request", type, payload });
    if (!parsed.ok) throw new Error(`Window generated an invalid ${type}`);
    deliver({
      message: parsed.message,
      ...(then ? { then } : {}),
      ...(serial === undefined ? {} : { serial }),
    });
  };

  /** Bumped by each new draft and each pack, so a reply only lands on the request it answers. */
  let draftSerial = 0;
  let packSerial = 0;
  /** Drafts whose Stop was pressed before the host started their thread, by serial. */
  const stopAsked = new Set<number>();
  /** Drafts another one replaced before the host started their thread, by serial. */
  const replaced = new Map<number, Draft>();
  /** Deletes waiting on a fresh list to say where to go; without one they go as if none is open. */
  const leaving = new Set<(threads: readonly ThreadSummary[]) => void>();
  return createStore<ThreadsState>()((set, get) => {
    /** The host's threads, with what this window knows sooner: threads it started and messages it sent. */
    const showThreads = () => {
      const { pending, listed, started } = get();
      const own = Object.values(started).filter(({ id }) => !listed?.some((t) => t.id === id));
      if (!listed && own.length === 0) {
        set({ threads: null });
        return;
      }
      set({
        threads: [...own, ...(listed ?? [])].map((thread) => {
          const sent = pending[thread.id];
          const { markedDone: _, ...reopened } = thread;
          return sent && (thread.status === "Open" || thread.status === "Settled")
            ? {
                ...reopened,
                status: "Working",
                settledAt: null,
                updatedAt: Math.max(thread.updatedAt, sent.at),
                activeAt: Math.max(thread.activeAt, sent.at),
                unread: false,
              }
            : thread;
        }),
      });
    };
    const setListed = (listed: readonly ThreadSummary[] | null) => {
      const { deleted } = get();
      const threads = listed?.filter(({ id }) => !deleted[id]) ?? null;
      set(({ started }) => ({
        listed: threads,
        started: threads
          ? Object.fromEntries(
              Object.entries(started).filter(([id]) => !threads.some((t) => t.id === id)),
            )
          : started,
      }));
      showThreads();
    };
    const list = (onListed?: (threads: readonly ThreadSummary[]) => void, onUnread?: () => void) =>
      request("threads.list", {}, (reply) => {
        if (reply.type !== "threads.result") {
          setListed(null);
          onUnread?.();
          return;
        }
        onListed?.(reply.payload.threads.filter(({ id }) => !get().deleted[id]));
      });
    const subscribe = (threadId: string) => {
      const fromSequence = get().events[threadId]?.at(-1)?.sequence ?? 0;
      request("thread.subscribe", { threadId, fromSequence }, (reply) => {
        const sends = lost.get(threadId) ?? [];
        lost.delete(threadId);
        const payload = { code: "not_run", message: failed(reply) ?? NOT_RUN, recorded: false };
        const refusal = { ...reply, kind: "response", type: "error", payload } as const;
        for (const entry of sends) {
          const { id } = entry.message;
          if (unrecorded.has(id)) entry.then?.(refusal);
          else if (back.has(id) && !asked.has(id)) entry.then?.(entry.message);
          else waiting.set(id, entry);
        }
      });
    };
    /** Settles a message the operator took back, once; `prompt` serves one whose send is not waiting. */
    const takeBack = (threadId: string, id: string, prompt?: string) => {
      if (back.has(id)) return;
      back.add(id);
      const edit = asked.get(id);
      if (edit) {
        get().fill(threadId, edit);
        asked.set(id, undefined);
      }
      // A lost send goes back with the others, once its thread is read.
      if (asked.has(id) || lost.get(threadId)?.some(({ message }) => message.id === id)) return;
      const own = waiting.get(id);
      waiting.delete(id);
      if (own) own.then?.(own.message);
      else if (prompt) set(({ unsent }) => ({ unsent: withWords(unsent, threadId, [prompt]) }));
    };
    const forget = (threadId: string) => {
      phase.forget(threadId);
      lost.delete(threadId);
      for (const [id, { message }] of waiting)
        if (message.type === "thread.send" && message.payload.threadId === threadId)
          waiting.delete(id);
      set((state) => ({
        deleted: { ...state.deleted, [threadId]: true },
        events: without(state.events, threadId),
        rollouts: without(state.rollouts, threadId),
        failures: without(state.failures, threadId),
        choices: without(state.choices, threadId),
        pending: without(state.pending, threadId),
        unsent: without(state.unsent, threadId),
        boxes: without(state.boxes, threadId),
        chips: without(state.chips, threadId),
        stopping: without(state.stopping, threadId),
        started: without(state.started, threadId),
        cardDecisions: without(state.cardDecisions, threadId),
        landing: without(state.landing, threadId),
        discarding: without(state.discarding, threadId),
        phases: without(state.phases, threadId),
        phaseCards: without(state.phaseCards, threadId),
        undo: state.undo?.id === threadId ? null : state.undo,
      }));
      setListed(get().listed);
    };
    const message = (
      threadId: string,
      text: string,
      attachment?: { name: string; content: string },
    ) => {
      const choice = threadChoice(get(), threadId);
      return {
        prompt: text,
        ...(attachment ? { attachments: [attachment] } : {}),
        ...(choice ? { model: choice.model } : {}),
        ...(choice?.effort && ReasoningEffortSchema.safeParse(choice.effort).success
          ? { reasoningEffort: choice.effort }
          : {}),
      } as Extract<Request, { type: "thread.send" }>["payload"]["message"];
    };
    const sendMessage = (
      threadId: string,
      payload: ReturnType<typeof message>,
      at: number = Date.now(),
      words = "",
      chip?: HeldChip,
      mode?: SendMode,
    ) => {
      const echo: PendingSend = {
        prompt: payload.prompt,
        ...(payload.attachments
          ? { attachments: payload.attachments.map(({ name }) => name) }
          : {}),
        at,
        after: get().events[threadId]?.at(-1)?.sequence ?? 0,
        ...(mode ? { mode } : {}),
      };
      set(({ failures, pending }) => ({
        failures: without(failures, threadId),
        pending: { ...pending, [threadId]: echo },
      }));
      showThreads();
      const id = crypto.randomUUID();
      unrecorded.add(id);
      // The host answers when the turn ends, so the journal, not this reply, usually ends the echo.
      const onReply = (reply: Message) => {
        const reason = failed(reply);
        const gone = reply.type === "error" && reply.payload.code === "host_unavailable";
        const recorded = !unrecorded.delete(id);
        const kept = get().chips[threadId];
        // A message the operator took back is answered with itself.
        const takenBack = reply.kind === "request";
        // Words go back when the host was lost before it recorded them, or says it did not record them.
        const refused =
          takenBack ||
          (reply.type === "error" && (gone ? !recorded : reply.payload.recorded === false));
        if (refused) back.add(id);
        const text = words.trim() || !takenBack || chip ? words : payload.prompt;
        const stale = refused && reply.type === "error" && reply.payload.code === STALE_PREVIEW;
        set(({ failures, pending, unsent, chips }) => ({
          pending: pending[threadId] === echo ? without(pending, threadId) : pending,
          ...(reason ? { failures: { ...failures, [threadId]: reason } } : {}),
          ...(refused && text.trim() ? { unsent: withWords(unsent, threadId, [text]) } : {}),
          ...(chip && refused && (!kept || (kept.sentAt ?? Number.POSITIVE_INFINITY) <= at)
            ? {
                chips: {
                  ...chips,
                  [threadId]: {
                    ...chip,
                    ...(stale ? { chip: { state: "packing" } as const } : {}),
                    sentAt: at,
                  },
                },
              }
            : {}),
        }));
        if (stale && chip) pack(chip.subject.id, threadId);
        showThreads();
        list();
      };
      const body = { threadId, message: payload, ...(mode ? { mode } : {}) };
      request("thread.send", body, onReply, undefined, id);
    };
    /** Packs the draft's chip, or the chip a thread holds when a thread is named. */
    const pack = (subject: string, threadId?: string) => {
      const serial = threadId ? packSerial : ++packSerial;
      request("thread.chip", { id: subject }, (reply) => {
        const { draft, chips } = get();
        const held = threadId === undefined ? undefined : chips[threadId];
        if (threadId === undefined) {
          if (serial !== packSerial || draft?.subject?.id !== subject) return;
        } else if (held?.subject.id !== subject) return;
        const chip =
          reply.type === "thread.chip.result"
            ? ({ state: "done", ...reply.payload } as const)
            : ({
                state: "done",
                ok: false,
                id: subject,
                reason: failed(reply) ?? "The host did not pack it.",
              } as const);
        if (threadId !== undefined && held)
          set({ chips: { ...get().chips, [threadId]: { ...held, chip } } });
        else if (draft) set({ draft: { ...draft, chip } });
      });
    };

    /** Decisions whose request the host will never answer are dropped, as are the refusals it gave. */
    const keepDecisions = (posting: ReadonlySet<string>) =>
      set(({ cardDecisions }) => ({
        cardDecisions: Object.fromEntries(
          Object.entries(cardDecisions).map(([threadId, cards]) => [
            threadId,
            Object.fromEntries(
              Object.entries(cards).filter(
                ([, decision]) => decision.state === "deciding" && posting.has(decision.request),
              ),
            ),
          ]),
        ),
      }));
    const setDecision = (threadId: string, cardId: string, decision?: CardDecisionState) =>
      set(({ cardDecisions }) => {
        const cards = without(cardDecisions[threadId] ?? {}, cardId);
        return {
          cardDecisions: {
            ...cardDecisions,
            [threadId]: decision ? { ...cards, [cardId]: decision } : cards,
          },
        };
      });

    /** Puts the words of a replaced draft whose start made no thread in the open draft, or the next one. */
    const giveBack = ({ failure: { words, reason } = { reason: "" } }: Draft) => {
      if (!words) return;
      set(({ draft: open, unsent }) => ({
        unsent: withWords(unsent, NEW_THREAD, [words]),
        ...(open && !open.sending
          ? { draft: { ...open, failure: { ...open.failure, reason } } }
          : {}),
      }));
    };

    /** The host went away: its threads are not known, and what it was doing ends or starts again. */
    const lose = (gone: string | null, replayed: ReadonlySet<number> = new Set()) => {
      const { draft } = get();
      let next = draft;
      const reason = gone ?? "The host restarted before the thread started.";
      if (next?.sending !== undefined && !replayed.has(draftSerial)) next = failDraft(next, reason);
      if (gone && next?.chip?.state === "packing" && next.subject)
        next = { ...next, chip: { state: "done", ok: false, id: next.subject.id, reason: gone } };
      for (const leave of leaving) leave([]);
      for (const serial of stopAsked) if (!replayed.has(serial)) stopAsked.delete(serial);
      set(({ pending }) => ({
        threads: null,
        listed: null,
        started: {},
        pending: Object.fromEntries(
          Object.entries(pending).filter(([id]) =>
            lost.get(id)?.some(({ message }) => unrecorded.has(message.id)),
          ),
        ),
        stopping: {},
        landing: {},
        discarding: {},
        ...(next === draft ? {} : { draft: next }),
      }));
      for (const [serial, behind] of replaced)
        if (!replayed.has(serial)) {
          replaced.delete(serial);
          giveBack(failDraft(behind, reason));
        }
      if (next?.chip?.state === "packing" && next.subject) pack(next.subject.id);
    };

    const phase = phaseActions(get, set, request);
    return {
      threads: null,
      events: {},
      rollouts: {},
      failures: {},
      pending: {},
      unsent: {},
      boxes: {},
      chips: {},
      stopping: {},
      deleted: {},
      listed: null,
      started: {},
      rolloutCommits: [],
      foundRollouts: [],
      catalog: null,
      catalogFailure: null,
      choices: {},
      draft: null,
      target: null,
      undo: null,
      refused: null,
      cardDecisions: {},
      landing: {},
      discarding: {},
      phases: {},
      phaseCards: {},
      phaseAsks: {},
      phaseSteps: {},
      ...phase.actions,
      setTarget: (target) => set({ target }),
      startDraft(scope, target, from, text, landsIn) {
        const { draft: before } = get();
        if (before?.sending) replaced.set(draftSerial, before);
        draftSerial += 1;
        const { words, unread } = before?.failure ?? {};
        const draft: Draft = {
          scope,
          opened: draftSerial,
          ...(text ? { text } : {}),
          ...(target?.parent ? { parent: target.parent } : {}),
          ...(from ? { from } : {}),
          ...(landsIn ? { landsIn } : {}),
          ...(target ? { subject: { id: target.subject, label: target.label } } : {}),
          ...(target?.origin ? { origin: target.origin } : {}),
          ...(target ? { chip: { state: "packing" } as const } : {}),
          ...(before?.failure && unread && words
            ? { failure: { ...before.failure, words: putBack(text ?? "", "", words).text } }
            : {}),
        };
        set(({ choices }) => {
          const { draft: _, ...rest } = choices;
          return { draft, choices: rest };
        });
        if (target) pack(target.subject);
        if (!get().catalog) get().listModels();
      },
      readFailure() {
        const { draft } = get();
        if (!draft?.failure?.unread) return;
        const { unread: _, ...failure } = draft.failure;
        set({ draft: { ...draft, failure } });
      },
      setDraftScope(scope) {
        const { draft } = get();
        if (!draft) return;
        if (landsInChoices(scope).includes(draft.landsIn ?? "asking"))
          set({ draft: { ...draft, scope } });
        else {
          const { landsIn: _, ...rest } = draft;
          set({ draft: { ...rest, scope } });
        }
      },
      setDraftLandsIn(choice) {
        const { draft } = get();
        if (!draft || draft.sending !== undefined) return;
        const { landsIn: _, ...rest } = draft;
        set({ draft: choice === "asking" ? rest : { ...rest, landsIn: choice } });
      },
      setDraftAccess(accessMode) {
        const { draft } = get();
        if (draft && draft.sending === undefined) set({ draft: { ...draft, accessMode } });
      },
      attachDraftChip(target) {
        const { draft } = get();
        if (!draft || draft.sending !== undefined) return;
        const { failure, origin: __, parent: ___, ...rest } = draft;
        set({
          draft: {
            ...rest,
            ...(failure?.words === undefined ? {} : { text: failure.words }),
            ...(target.parent ? { parent: target.parent } : {}),
            subject: { id: target.subject, label: target.label },
            ...(target.origin ? { origin: target.origin } : {}),
            chip: { state: "packing" },
          },
        });
        pack(target.subject);
      },
      removeDraftChip() {
        const { draft } = get();
        if (!draft) return;
        const { chip: _, subject: __, parent: ___, ...rest } = draft;
        set({ draft: rest });
      },
      attachChip(threadId, target) {
        const subject = { id: target.subject, label: target.label };
        set(({ chips }) => ({
          chips: { ...chips, [threadId]: { subject, chip: { state: "packing" } } },
        }));
        pack(subject.id, threadId);
      },
      sendDraft({ words, chipOnly: asked }, onStarted) {
        const { draft } = get();
        if (!draft || draft.sending !== undefined || draft.chip?.state === "packing") return;
        const choice = threadChoice(get(), "draft");
        const chip = draft.chip?.state === "done" && draft.chip.ok ? draft.chip : undefined;
        const chipOnly = asked && chip !== undefined;
        const text = asked ? CHIP_ONLY_PROMPT : words.trim();
        const { failure: _, ...rest } = draft;
        if (draft.parent && chip?.id !== findingOf(draft.parent)) {
          const why = draft.chip?.state === "done" && !draft.chip.ok ? ` ${draft.chip.reason}` : "";
          set({
            draft: {
              ...rest,
              failure: {
                reason: `Not sent: the finding this continues did not pack.${why}`,
                words,
              },
            },
          });
          return;
        }
        const sending = {
          words,
          message: {
            prompt: text,
            ...(chip ? { attachments: [chip.attachment.name] } : {}),
            at: Date.now(),
            after: 0,
          },
        };
        set({ draft: { ...rest, sending } });
        const definition = {
          scope: draft.scope,
          title: threadTitle(chipOnly && draft.subject ? draft.subject.label : text),
          ...(draft.subject && chip ? { subject: draft.subject.id } : {}),
          ...(draft.parent ? { parent: draft.parent } : {}),
          ...(draft.from?.route.kind === "upstream" ? { startedOn: "upstream" as const } : {}),
          ...(draft.accessMode ? { accessMode: draft.accessMode } : {}),
          ...(draft.landsIn && draft.landsIn !== "asking"
            ? { landsIn: { target: draft.landsIn } }
            : {}),
        };
        const serial = draftSerial;
        const onReply = (reply: Message) => {
          const current = serial === draftSerial ? get().draft : null;
          const behind = replaced.get(serial);
          replaced.delete(serial);
          const stopNow = stopAsked.delete(serial);
          if (reply.type !== "thread.started") {
            const stale =
              reply.type === "error" && reply.payload.code === STALE_PREVIEW && current?.subject;
            const reason = failed(reply) ?? "The thread did not start.";
            if (behind) giveBack(failDraft(behind, reason));
            if (current)
              set({
                draft: {
                  ...failDraft(current, reason),
                  ...(stale ? { chip: { state: "packing" } as const } : {}),
                },
              });
            if (stale) pack(stale.id);
            return;
          }
          const { threadId, thread, landsIn, notice } = reply.payload;
          const wanted = definition.landsIn?.target;
          const notLanded = wanted !== undefined && landsIn.target === "asking";
          set(({ started }) => ({ started: { ...started, [threadId]: thread } }));
          if (choice) set(({ choices }) => ({ choices: { ...choices, [threadId]: choice } }));
          const payload = message(threadId, text, chip?.attachment);
          if (current) onStarted(threadId);
          const typed = (current ?? behind)?.sending?.typed;
          set(({ events, unsent }) => ({
            ...(current ? { draft: null, events: { ...events, [threadId]: [] } } : {}),
            ...(typed ? { unsent: { ...unsent, [threadId]: { words: [], typed } } } : {}),
          }));
          if (current) subscribe(threadId);
          const held = chip && draft.subject && { subject: draft.subject, chip };
          if (notLanded) {
            const why = `Not sent. ${LANDS_IN_LABELS[wanted]} did not start${notice ? `: ${notice}` : "."}`;
            set(({ failures, unsent, chips }) => ({
              failures: { ...failures, [threadId]: why },
              ...(words.trim() ? { unsent: withWords(unsent, threadId, [words]) } : {}),
              ...(held ? { chips: { ...chips, [threadId]: held } } : {}),
            }));
            showThreads();
            list();
            return;
          }
          sendMessage(threadId, payload, sending.message.at, words, held || undefined);
          if (stopNow) get().stop(threadId);
        };
        request("thread.start", definition, onReply, serial);
      },
      stopDraft() {
        const { draft } = get();
        if (!draft?.sending) return;
        stopAsked.add(draftSerial);
        set({ draft: { ...draft, sending: { ...draft.sending, stopping: true } } });
      },
      send(threadId, text, words, mode) {
        const held = words === undefined ? undefined : get().chips[threadId];
        const chip = held?.chip.state === "done" && held.chip.ok ? held.chip : undefined;
        if (held) get().removeChip(threadId);
        if (words !== undefined) set(({ boxes }) => ({ boxes: without(boxes, threadId) }));
        const payload = message(threadId, text, chip?.attachment);
        sendMessage(threadId, payload, Date.now(), words, held && chip && { ...held, chip }, mode);
      },
      cancelMessage(threadId, messageId, edit) {
        asked.set(messageId, edit);
        request("thread.cancel-message", { threadId, messageId }, (reply) => {
          if (reply.type === "thread.message-cancelled" && reply.payload.cancelled) {
            takeBack(threadId, messageId);
          } else if (asked.delete(messageId) && !back.has(messageId))
            set(({ failures }) => ({
              failures: {
                ...failures,
                [threadId]: failed(reply) ?? "Copilot already read that message.",
              },
            }));
        });
      },
      fill: (threadId, words) =>
        set(({ unsent }) => {
          const back = withWords(unsent, threadId, [words]);
          return { unsent: { ...back, [threadId]: { words: [], ...back[threadId], focus: true } } };
        }),
      rename(threadId, title) {
        request("thread.rename", { threadId, title: title.trim() }, (reply) => {
          const reason = failed(reply);
          if (reason)
            set(({ failures }) => ({
              failures: { ...failures, [threadId]: `Not renamed. ${reason}` },
            }));
          list();
        });
      },
      setAccess(threadId, accessMode) {
        request("thread.access", { threadId, accessMode }, (reply) => {
          if (reply.type !== "thread.access-changed")
            set(({ failures }) => ({
              failures: {
                ...failures,
                [threadId]: `Supervised did not change. ${failed(reply) ?? "The host gave no result."}`,
              },
            }));
          list();
        });
      },
      land(threadId, target) {
        const current = get().landing[threadId];
        if (current && "target" in current) return;
        set(({ landing }) => ({ landing: { ...landing, [threadId]: { target } } }));
        request("thread.land", { threadId, landsIn: { target } }, (reply) => {
          const reason =
            reply.type === "thread.landed"
              ? undefined
              : (failed(reply) ?? "The host did not start the branch.");
          const landsIn = reply.type === "thread.landed" ? reply.payload.landsIn : undefined;
          set(({ landing, threads }) => ({
            landing: reason ? { ...landing, [threadId]: { reason } } : without(landing, threadId),
            ...(landsIn && threads
              ? {
                  threads: threads.map((row) =>
                    row.id === threadId ? { ...row, thread: { ...row.thread, landsIn } } : row,
                  ),
                }
              : {}),
          }));
          list();
        });
      },
      discard(threadId, onDiscarded) {
        if (get().discarding[threadId]?.state === "discarding") return;
        set(({ discarding }) => ({
          discarding: { ...discarding, [threadId]: { state: "discarding" } },
        }));
        request("thread.discard", { threadId }, (reply) => {
          const outcome =
            reply.type === "thread.discarded"
              ? reply.payload.discarded
              : { outcome: "failed" as const, reason: failed(reply) ?? "The host gave no result." };
          set(({ discarding }) => ({
            discarding:
              outcome.outcome === "discarded"
                ? without(discarding, threadId)
                : { ...discarding, [threadId]: { state: "kept", reason: outcome.reason } },
          }));
          if (outcome.outcome === "discarded") onDiscarded?.();
          list();
        });
      },
      takeUnsent: (threadId) =>
        set(({ unsent, boxes, draft }) => ({
          unsent: without(unsent, threadId),
          ...(threadId !== NEW_THREAD
            ? { boxes: { ...boxes, [threadId]: "" } }
            : draft && { draft: { ...draft, text: "" } }),
        })),
      typeInBox: (threadId, box) =>
        set(({ boxes, draft }) => {
          if (threadId !== NEW_THREAD)
            return threadId in boxes ? { boxes: { ...boxes, [threadId]: box } } : {};
          const { text, failure } = draft ?? {};
          if (!draft || (text ?? failure?.words) === undefined) return {};
          return {
            draft: {
              ...draft,
              text: box,
              ...(failure ? { failure: { ...failure, words: box } } : {}),
            },
          };
        }),
      removeChip: (threadId) => set(({ chips }) => ({ chips: without(chips, threadId) })),
      typeWhileStarting(typed) {
        const { draft } = get();
        if (draft?.sending) set({ draft: { ...draft, sending: { ...draft.sending, typed } } });
      },
      decideApproval: (threadId, turnId, approvalId, approved) =>
        request("thread.approval", { threadId, turnId, approvalId, approved }, (reply) => {
          if (reply.type !== "thread.approval.result" || reply.payload.decided) return;
          list();
        }),
      decideCard(threadId, cardId, decision) {
        if (get().cardDecisions[threadId]?.[cardId]?.state === "deciding") return;
        const id = crypto.randomUUID();
        setDecision(threadId, cardId, { state: "deciding", request: id });
        const onReply = (reply: Message) => {
          const current = get().cardDecisions[threadId]?.[cardId];
          if (current?.state !== "deciding" || current.request !== reply.id) return;
          if (reply.type === "thread.card.decided" && reply.payload.decided)
            setDecision(threadId, cardId);
          else
            setDecision(threadId, cardId, {
              state: "refused",
              reason:
                reply.type === "thread.card.decided" && !reply.payload.decided
                  ? reply.payload.reason
                  : (failed(reply) ?? "The host did not decide this card."),
            });
          list();
        };
        request("thread.card.decide", { threadId, cardId, decision }, onReply, undefined, id);
      },
      stop(threadId) {
        set(({ stopping }) => ({ stopping: { ...stopping, [threadId]: true } }));
        request("thread.stop", { threadId }, (reply) => {
          if (reply.type === "thread.stopped")
            for (const { messageId, prompt } of reply.payload.cancelled)
              takeBack(threadId, messageId, prompt);
          set(({ stopping }) => ({ stopping: without(stopping, threadId) }));
          list();
        });
      },
      open(threadId, entered) {
        if (get().deleted[threadId]) return;
        if (!get().catalog) get().listModels();
        const summary = get().threads?.find((thread) => thread.id === threadId);
        if (summary?.status === "Can't be read") return;
        const sequence = Math.max(
          summary?.sequence ?? 0,
          get().events[threadId]?.at(-1)?.sequence ?? 0,
        );
        request("thread.seen", {
          threadId,
          sequence,
          ...(entered ? { opened: true as const } : {}),
        });
        if (get().events[threadId]) return;
        set(({ events }) => ({ events: { ...events, [threadId]: [] } }));
        subscribe(threadId);
      },
      openRollout(sha, onOpened) {
        request("thread.rollout", { sha }, (reply) => {
          if (reply.type !== "thread.rollout.result") {
            const reason = failed(reply) ?? "The host gave no result.";
            set({ refused: { reason: refusal("opened", `Rollout ${sha.slice(0, 7)}`, reason) } });
            return;
          }
          const { threadId, thread } = reply.payload;
          set(({ started, listed }) => ({
            started: { ...started, [threadId]: thread },
            listed: listed?.map((known) => (known.id === threadId ? thread : known)) ?? null,
          }));
          showThreads();
          onOpened(threadId);
        });
      },
      searchRollouts(prefix) {
        request("thread.rollout.search", { prefix }, (reply) => {
          if (reply.type === "thread.rollout.search.result")
            set({ foundRollouts: reply.payload.rollouts });
        });
      },
      settle(thread, onSettled, { inThread } = {}) {
        request("thread.settle", { threadId: thread.id }, (reply) => {
          const reason = failed(reply);
          if (reason) {
            set(({ failures }) =>
              inThread
                ? { failures: { ...failures, [thread.id]: reason } }
                : { refused: { reason: refusal("settled", thread.thread.title, reason) } },
            );
            return;
          }
          set({ undo: { id: thread.id, title: thread.thread.title ?? "Untitled thread" } });
          list(onSettled);
        });
      },
      unsettle(threadId, options = {}) {
        request(
          "thread.unsettle",
          { threadId, ...(options.restore ? { restore: true as const } : {}) },
          (reply) => {
            const reason = failed(reply);
            if (reason) {
              set(({ failures, threads }) =>
                options.inThread
                  ? { failures: { ...failures, [threadId]: reason } }
                  : {
                      refused: {
                        reason: refusal(
                          "reopened",
                          threads?.find(({ id }) => id === threadId)?.thread.title,
                          reason,
                        ),
                      },
                    },
              );
              return;
            }
            set((state) => ({ undo: state.undo?.id === threadId ? null : state.undo }));
            list();
          },
        );
      },
      toggle(thread, onSettled) {
        if (thread.status === "Settled") get().unsettle(thread.id, { inThread: true });
        else get().settle(thread, onSettled, { inThread: true });
      },
      remove(thread, onRemoved) {
        request("thread.delete", { threadId: thread.id }, (reply) => {
          const reason = failed(reply);
          if (reason) {
            set({ refused: { reason: refusal("deleted", thread.thread.title, reason) } });
            list();
            return;
          }
          forget(thread.id);
          const leave = (threads: readonly ThreadSummary[]) => {
            if (leaving.delete(leave)) onRemoved?.(threads);
          };
          leaving.add(leave);
          list(leave, () => leave([]));
        });
      },
      dismissUndo: () => set({ undo: null }),
      dismissRefused: () => set({ refused: null }),
      choose: (key, choice) => set(({ choices }) => ({ choices: { ...choices, [key]: choice } })),
      listModels: () =>
        request("models.list", {}, (reply) => set({ catalogFailure: failed(reply) ?? null })),
      receive(reply) {
        if (reply.kind === "request") return;
        if (reply.type === "host.hello") {
          const queued = held;
          const replayed = heldStarts();
          held = [];
          for (const entry of waiting.values()) {
            const { type, payload } = entry.message;
            if (type === "thread.send")
              lost.set(payload.threadId, [...(lost.get(payload.threadId) ?? []), entry]);
          }
          waiting.clear();
          set({ rollouts: {} });
          keepDecisions(new Set(queued.map(({ message }) => message.id)));
          lose(null, replayed);
          phase.hello();
          list();
          for (const threadId of new Set([...Object.keys(get().events), ...lost.keys()]))
            subscribe(threadId);
          for (const entry of queued)
            if (!REDONE_AT_HELLO.has(entry.message.type as Request["type"])) deliver(entry);
          return;
        }
        if (reply.type === "error" && reply.payload.code === "host_unavailable") {
          const hasWords = ({ message: { type } }: Held) =>
            type === "thread.start" || type === "thread.send";
          const unsent = [...lost.values(), [...waiting.values()], held].flat().filter(hasWords);
          lost.clear();
          held = held.filter((entry) => !hasWords(entry));
          waiting.clear();
          for (const { then } of unsent) then?.(reply);
          keepDecisions(new Set(held.map(({ message }) => message.id)));
          phase.unavailable();
          lose(reply.payload.message);
          return;
        }
        const then = waiting.get(reply.id)?.then;
        if (then && reply.kind === "response") {
          waiting.delete(reply.id);
          then(reply);
        }
        if (reply.type === "threads.result") {
          const { rollouts } = reply.payload;
          phase.listed(reply.payload.phases === true, reply.payload.phaseRows);
          if (rollouts)
            set(({ rolloutCommits }) => ({ rolloutCommits: withProofs(rolloutCommits, rollouts) }));
          setListed(reply.payload.threads);
        } else if (reply.type === "models.result") set({ catalog: reply.payload });
        else if (reply.type === "thread.rollouts") {
          const { threadId } = reply.payload;
          if (get().deleted[threadId]) return;
          set(({ rollouts }) => ({ rollouts: { ...rollouts, [threadId]: reply.payload } }));
          phase.swept(threadId);
        } else if (reply.type === "thread.events") {
          const { threadId, events } = reply.payload;
          if (get().deleted[threadId]) return;
          if (events.some(({ type }) => type === "thread.deleted")) {
            forget(threadId);
            return;
          }
          const known = get().events[threadId] ?? [];
          const after = known.at(-1)?.sequence ?? 0;
          const fresh = events.filter(({ sequence }) => sequence > after);
          for (const event of fresh)
            if (event.type === "message.sent") unrecorded.delete(event.messageId);
            else if (event.type === "message.cancelled" && event.reason === "operator") {
              const sent = [...known, ...fresh].find(
                (each) => each.type === "message.sent" && each.messageId === event.messageId,
              );
              // A first read also shows what an earlier window took back.
              const prompt = known.length && sent?.type === "message.sent" && sent.message.prompt;
              takeBack(threadId, event.messageId, prompt || undefined);
            }
          // A subscription's first batch brings its thread up to date.
          const caughtUp = waiting.get(reply.id)?.then;
          waiting.delete(reply.id);
          caughtUp?.(reply);
          if (fresh.length === 0) return;
          const echo = get().pending[threadId];
          const begun = (type: ThreadWireEvent["type"]) =>
            fresh.some((event) => event.type === type && (!echo || event.sequence > echo.after));
          const answered =
            echo &&
            (begun("turn.finished") ||
              begun("message.cancelled") ||
              (echo.mode !== undefined && begun("message.sent")));
          set(({ events: all, pending, stopping }) => ({
            events: { ...all, [threadId]: [...known, ...fresh] },
            ...(answered ? { pending: without(pending, threadId) } : {}),
            ...(stopping[threadId] && begun("turn.finished")
              ? { stopping: without(stopping, threadId) }
              : {}),
          }));
          if (answered) showThreads();
          if (fresh.some(({ type }) => STATUS_EVENTS.has(type))) list();
          phase.events(threadId, fresh);
        }
      },
    };
  });
}

function postToHost(message: Message) {
  window.spi?.postMessage(message);
}

export const threadStore = createThreadStore();
