// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type AccessMode, changeCounts } from "@spi-code/contracts";
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useStore } from "zustand";
import { useCovered } from "../app/covered.js";
import { navigate, type Route, replaceRoute, routeHash } from "../app/navigation.js";
import { treeServices } from "../app/queue.js";
import { useRegistry } from "../app/routes.js";
import { matchesShiftShortcut } from "../app/shortcuts.js";
import { PaneTitle } from "../app/title-row.js";
import { routeAfterSettle } from "../components/sidebar/ThreadRows.js";
import { publicationStore } from "../panels/thread/publication-store.js";
import { openReadiness } from "../settings/readiness.js";
import { watchStore } from "../store/watch.js";
import { Approvals } from "./Approvals.js";
import { agentAsks, threadAgents } from "./agents.js";
import { ChangesDock } from "./ChangesDock.js";
import { ContinueIn } from "./ContinueIn.js";
import { threadCards } from "./cards.js";
import { drawnRequests, finishedRequests } from "./drawn-requests.js";
import { threadEntries } from "./entries.js";
import { canBranch, draftLanding, threadLanding } from "./lands-in.js";
import { AUTO, useModelPrefs } from "./model-prefs.js";
import { catalogModels } from "./models.js";
import { openPlace } from "./open-place.js";
import { PhaseStrip } from "./PhaseCards.js";
import { openScopePicker } from "./picker.js";
import { RolloutBoard } from "./RolloutBoard.js";
import { RolloutStatusLine } from "./RolloutStatusLine.js";
import { requestLinks, resolveRequest } from "./request-links.js";
import { ALL_SERVICES, canStartIn, PROGRAM, scopeLabel } from "./scopes.js";
import { type Draft, NEW_THREAD, threadChoice, threadStore } from "./store.js";
import { suggestions } from "./suggestions.js";
import { type SideTab, sideOf, surfaceStore } from "./surface-store.js";
import { scopeHead, ThreadCard } from "./ThreadCard.js";
import { ThreadButtons, ThreadTitle } from "./ThreadHeader.js";
import { ThreadView } from "./ThreadView.js";
import type { ContextChip, RowActions } from "./types.js";
import { usePlaceFacts } from "./usePlaceFacts.js";
import { usePlaces } from "./usePlaces.js";

const NOT_KNOWN = "not known";

function draftChips(draft: Pick<Draft, "chip" | "subject">): ContextChip[] {
  const { chip, subject } = draft;
  if (!subject || chip?.state !== "done" || !chip.ok) return [];
  const label = chip.trimmed ? `${subject.label} · trimmed` : subject.label;
  return [{ id: chip.id, label, preview: chip.attachment.content }];
}

function draftNotice(draft: Pick<Draft, "chip" | "failure">): string | undefined {
  if (draft.failure) return draft.failure.reason;
  if (draft.chip?.state === "packing") return "Packing what you were looking at…";
  return draft.chip?.state === "done" && !draft.chip.ok ? draft.chip.reason : undefined;
}

const openLink = (url: string) => void window.spi?.openExternal(url);
const placeName = (scope: string) => (scope === PROGRAM ? ALL_SERVICES : scopeLabel(scope));

const supervision = (
  scope: string,
  mode: AccessMode | undefined,
  onChange: (mode: AccessMode) => void,
) =>
  canBranch(scope)
    ? {
        on: mode === "supervised",
        onChange: (on: boolean) => onChange(on ? "supervised" : "auto-accept-edits"),
      }
    : undefined;

function useModels(key: string) {
  const { catalog, choices, events, choose, listModels } = useStore(threadStore);
  const prefs = useModelPrefs();
  const { models, account } = useMemo(() => catalogModels(catalog), [catalog]);
  const choice = threadChoice({ choices, events, catalog }, key, prefs) ?? { model: AUTO };
  return {
    models,
    choice,
    onChoose: (next: typeof choice) => choose(key, next),
    ...(account ? { account } : {}),
    onRefreshModels: listModels,
    onOpenLink: openLink,
  };
}

/** The centre on a thread route: a draft, or a thread the host journals. */
export function ThreadPage({ id }: { id: string }) {
  return id === NEW_THREAD ? <DraftPage /> : <Conversation key={id} id={id} />;
}

function DraftPage() {
  const draft = useStore(threadStore, (state) => state.draft);
  const unsent = useStore(threadStore, (state) => state.unsent[NEW_THREAD]);
  const body = useStore(watchStore, (watch) => watch.snapshot?.body);
  const registry = useRegistry();
  const models = useModels("draft");
  const { places, targetOf } = usePlaces(draft?.scope);
  const [filled, setFilled] = useState<{ words: readonly string[]; focus: true }>();
  useEffect(() => {
    if (!draft && window.location.hash === routeHash({ kind: "thread", id: NEW_THREAD }))
      replaceRoute(registry.fallback);
  }, [draft, registry.fallback]);
  const covered = useCovered();
  useEffect(() => {
    if (draft?.failure?.unread && !covered) threadStore.getState().readFailure();
  }, [draft, covered]);
  const sent = draft?.sending?.message;
  const stopping = draft?.sending?.stopping === true;
  const { entries } = useMemo(
    () =>
      threadEntries([], models.models, {
        scope: draft?.scope,
        pending: sent,
        ...(stopping ? { stopping } : {}),
      }),
    [models.models, draft?.scope, sent, stopping],
  );
  if (!draft) return null;
  const { scope } = draft;
  const state = threadStore.getState();
  const name = { id: scope, label: placeName(scope) };
  const landsIn = draftLanding(scope, draft.landsIn ?? "asking", state.setDraftLandsIn);
  return (
    <>
      <PaneTitle>
        <ThreadTitle
          crumb={name.label}
          route={scopeHead(scope, body).route}
          title={sent ? (draft.subject?.label ?? "Starting the thread") : "New thread"}
        />
      </PaneTitle>
      {draft.sending ? (
        <ThreadView
          key="sending"
          {...models}
          entries={entries}
          places={[]}
          draft={false}
          running
          starting
          stopping={stopping}
          scope={name}
          landsIn={{ words: landsIn.words, tip: landsIn.tip }}
          context={[]}
          onRemoveContext={() => {}}
          onSend={() => {}}
          initialText={draft.sending.typed}
          onType={state.typeWhileStarting}
          onStop={state.stopDraft}
        />
      ) : (
        <ThreadView
          key={`draft-${draft.opened ?? 0}`}
          {...models}
          entries={entries}
          places={places}
          onAddPlace={(place) => {
            const target = targetOf(place.id);
            if (target) state.attachDraftChip(target);
          }}
          initialText={draft.failure?.words ?? draft.text}
          returned={covered ? undefined : (filled ?? unsent)}
          onReturned={() => (filled ? setFilled(undefined) : state.takeUnsent(NEW_THREAD))}
          onType={(box) => state.typeInBox(NEW_THREAD, box)}
          draft
          running={false}
          scope={name}
          onChangeScope={() => openScopePicker({ mode: "change", current: scope })}
          landsIn={landsIn}
          supervised={supervision(scope, draft.accessMode, state.setDraftAccess)}
          context={draftChips(draft)}
          onRemoveContext={state.removeDraftChip}
          notice={draftNotice(draft)}
          canSend={
            canStartIn(scope, body?.tree) &&
            draft.chip?.state !== "packing" &&
            draft.sending === undefined
          }
          onSend={({ words, chipOnly }) =>
            state.sendDraft({ words, chipOnly }, (threadId) => {
              const thread = { kind: "thread", id: threadId } as const;
              if (window.location.hash === routeHash({ kind: "thread", id: NEW_THREAD }))
                replaceRoute(thread);
              else navigate(thread);
            })
          }
          onStop={() => {}}
          below={
            draft.subject ? undefined : (
              <ul className="thread-suggestions" aria-label="Suggestions">
                {suggestions(scope, body).map((words) => (
                  <li key={words}>
                    <button
                      type="button"
                      className="thread-line"
                      onClick={() => setFilled({ words: [words], focus: true })}
                    >
                      {words}
                    </button>
                  </li>
                ))}
              </ul>
            )
          }
        />
      )}
    </>
  );
}

const NONE_OPENED: ReadonlySet<string> = new Set();
/** The least width the conversation keeps beside the docked card: its 600 px, the card and the gaps. */
const DOCKS_FROM = 600 + 320 + 12 + 32 + 32;

/** The width of the element the conversation fills; undefined until it is measured. */
function useWidth(ref: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState<number>();
  useLayoutEffect(() => {
    const element = ref.current;
    const first = Math.round(element?.getBoundingClientRect().width ?? 0);
    if (first) setWidth(first);
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.round(entry?.contentRect.width ?? 0);
      if (next) setWidth(next);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/**
 * Marks the thread seen when it opens, and again when an answer lands while it is shown. A rollout
 * run by phases keeps what lands while the window lacks the focus unread until the focus is back.
 */
function useSeen(id: string) {
  const summary = useStore(threadStore, (state) =>
    state.threads?.find((thread) => thread.id === id),
  );
  const events = useStore(threadStore, (state) => state.events[id]);
  const phased = useStore(threadStore, (state) => state.phases[id] !== undefined);
  const { open } = threadStore.getState();
  const opened = useRef(false);
  const observedStatus = useRef<string>(undefined);
  const seen = useRef(-1);
  useEffect(() => {
    const sequence = Math.max(summary?.sequence ?? 0, events?.at(-1)?.sequence ?? 0);
    const entered = !opened.current;
    if (!entered && phased && !document.hasFocus()) return;
    const changed = observedStatus.current !== (summary?.status ?? "");
    if (summary?.status !== "Can't be read" && (entered || (changed && sequence > seen.current))) {
      open(id, entered);
      seen.current = sequence;
    }
    opened.current = true;
    observedStatus.current = summary?.status ?? "";
  }, [id, open, phased, summary?.status, summary?.sequence, events]);
  useEffect(() => {
    if (!summary || summary.status === "Can't be read") return;
    if (phased && !document.hasFocus()) return;
    const unread = events?.some(
      (event) =>
        event.sequence > seen.current &&
        (event.type === "turn.finished" ||
          (event.type === "thread.note" && event.kind !== "progress")),
    );
    if (!unread) return;
    open(id);
    seen.current = Math.max(summary.sequence, events?.at(-1)?.sequence ?? 0);
  }, [events, id, open, phased, summary]);
  useEffect(() => {
    if (!phased) return;
    const focused = () => {
      const { threads, events } = threadStore.getState();
      const sequence = Math.max(
        threads?.find((thread) => thread.id === id)?.sequence ?? 0,
        events[id]?.at(-1)?.sequence ?? 0,
      );
      if (sequence <= seen.current) return;
      open(id);
      seen.current = sequence;
    };
    window.addEventListener("focus", focused);
    return () => window.removeEventListener("focus", focused);
  }, [id, open, phased]);
}

function Conversation({ id }: { id: string }) {
  const state = useStore(threadStore);
  // Words the composer takes are lost if the operator then leaves this thread.
  const covered = useCovered();
  const body = useStore(watchStore, (watch) => watch.snapshot?.body);
  const side = useStore(surfaceStore, (surfaces) => sideOf(surfaces, id));
  const cardKept = useStore(surfaceStore, (surfaces) => surfaces.cards[id]);
  const openedAgents = useStore(surfaceStore, (surfaces) => surfaces.opened[id]) ?? NONE_OPENED;
  const summary = state.threads?.find((thread) => thread.id === id);
  const events = state.events[id];
  const scope = summary?.thread.scope;
  const status = summary?.status ?? NOT_KNOWN;
  const settled = status === "Settled";
  const models = useModels(id);
  const { places, targetOf } = usePlaces(scope);
  useSeen(id);

  const { toggle } = state;
  const rollouts = state.rollouts[id];
  const settle = useCallback(() => {
    if (!summary) return;
    toggle(summary, (threads) => {
      const next = routeAfterSettle(threads, summary.id);
      if (next) navigate(next);
    });
  }, [toggle, summary]);
  const locked =
    !settled && rollouts?.phase?.open
      ? "End the rollout to settle it"
      : status === "Working" || status === "Waiting on you"
        ? "Settle it when this turn ends"
        : undefined;
  const settles = summary !== undefined && status !== "Can't be read" && !locked;
  useEffect(() => {
    if (!settles) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !matchesShiftShortcut(event, "s")) return;
      event.preventDefault();
      if (!event.repeat) settle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settles, settle]);
  const rollout = summary?.thread.rollout;
  const { readPhase } = state;
  useEffect(() => {
    if (rollout) readPhase(id);
  }, [id, rollout, readPhase]);

  const pending = state.pending[id];
  const stopping = state.stopping[id] === true;
  const { entries, running, busy, approvals } = useMemo(
    () =>
      threadEntries(events ?? [], models.models, {
        scope,
        pending,
        rollouts: rollouts?.boards,
        ...(stopping ? { stopping } : {}),
      }),
    [events, models.models, scope, pending, rollouts, stopping],
  );
  const cards = useMemo(() => {
    const onBoard = new Set(rollouts?.boards.flatMap(({ cardIds }) => cardIds));
    return threadCards(events ?? [])
      .map(({ card }) => card)
      .filter(
        (card) => (card.state === "pending" || card.state === "waiting") && !onBoard.has(card.id),
      );
  }, [events, rollouts]);
  const working = busy && summary !== undefined;
  /** Without the host's word for the thread, a turn its journal left running is not known to run. */
  const shown = useMemo(
    () =>
      summary
        ? entries
        : entries.filter((entry) => entry.kind !== "turn" || entry.state !== "running"),
    [summary, entries],
  );
  const asking = approvals.length > 0 || cards.length > 0;
  const facts = usePlaceFacts(id, summary, events, working, body);
  const agents = useMemo(() => threadAgents(events), [events]);

  const known = useMemo(
    () => (body ? [...drawnRequests(body), ...finishedRequests(body)] : []),
    [body],
  );
  const links = useMemo(() => requestLinks(events ?? [], known), [events, known]);
  const services = useMemo(() => treeServices(body?.tree), [body]);
  const fork = facts?.fork?.repository;
  const upstream = facts?.upstream?.project;
  const home = useMemo(
    () => (fork || upstream ? [fork, upstream].filter((name) => name !== undefined) : undefined),
    [fork, upstream],
  );

  const area = useRef<HTMLDivElement>(null);
  const width = useWidth(area);
  const docked = width === undefined || width >= DOCKS_FROM;
  const [floats, setFloats] = useState(false);
  const cardOpen = summary !== undefined && (docked ? cardKept !== false : floats);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new width or an opened panel closes a floating card.
  useEffect(() => setFloats(false), [width, side.open]);
  const closeCard = useCallback(() => {
    if (docked) surfaceStore.getState().setCard(id, false);
    else setFloats(false);
    document.querySelector<HTMLElement>('[aria-controls="thread-card"]')?.focus();
  }, [docked, id]);
  const flipCard = useCallback(() => {
    if (!docked) setFloats(!cardOpen);
    else surfaceStore.getState().setCard(id, !cardOpen);
  }, [docked, cardOpen, id]);
  const first: SideTab =
    side.active ??
    (agents.length ? "agents" : facts && changeCounts(facts.changes) ? "changes" : "sources");
  const flipSide = useCallback(() => {
    const surfaces = surfaceStore.getState();
    if (sideOf(surfaces, id).open) surfaces.hide(id);
    else surfaces.show(id, first);
  }, [id, first]);
  const showSide = (tab: SideTab) => surfaceStore.getState().show(id, tab);

  const { send, fill, cancelMessage, decideApproval, decideCard } = state;
  const rows: RowActions = {
    onOpenLink: openLink,
    resolve: (mark, number, before) => resolveRequest(links, mark, number, before, home, services),
    onFill: (words) => fill(id, words),
    onRetry: (words) => send(id, words),
    onCancel: (messageId, words) => cancelMessage(id, messageId, words),
    onReadiness: openReadiness,
    onSources: () => showSide("sources"),
    onAgent: (agentId) => showSide(`agent:${agentId}`),
    onPlace: (place) => openPlace(id, place),
    renderRollout: (target) => {
      const board = rollouts?.boards.find((item) => item.target === target);
      if (!board || !rollouts) return null;
      return (
        <RolloutBoard
          key={target}
          board={board}
          offers={rollouts}
          phase={board.target === rollouts.phase?.commit ? rollouts.phase : undefined}
          decisions={state.cardDecisions}
          busy={running || !!pending}
          short={scope === "template" && !rollout}
          onAsk={(words) => send(id, words)}
          onDecide={(card, decision) => decideCard(card.threadId, card.id, decision)}
          onOpenLink={openLink}
        />
      );
    },
    continueIn:
      summary && scope === PROGRAM && !working && !asking && events ? (
        <ContinueIn thread={summary} events={events} />
      ) : undefined,
  };
  const held = state.chips[id];
  const landing = state.landing[id];
  const changed = facts && (changeCounts(facts.changes)?.files ?? 0) > 0;
  const crumb: Route = scope ? scopeHead(scope, body).route : { kind: "today" };
  return (
    <>
      <PaneTitle
        end={
          summary && (
            <ThreadButtons
              cardOpen={cardOpen}
              dot={!cardOpen && (changed || agents.some((agent) => agentAsks(agent, openedAgents)))}
              sideOpen={side.open}
              sideOpens={side.tabs.length ? "open tabs" : first}
              onCard={flipCard}
              onSide={flipSide}
            />
          )
        }
      >
        <ThreadTitle
          crumb={scope ? placeName(scope) : "Threads"}
          route={crumb}
          title={summary?.thread.title ?? "Thread"}
          menu={
            summary && status !== "Can't be read"
              ? {
                  settled,
                  locked,
                  onRename: (title) => state.rename(id, title),
                  onSettle: settle,
                }
              : undefined
          }
        />
      </PaneTitle>
      <div ref={area} className="thread-area">
        <ThreadView
          {...models}
          entries={shown}
          events={events}
          rows={rows}
          places={places}
          onAddPlace={(place) => {
            const target = targetOf(place.id);
            if (target) state.attachChip(id, target);
          }}
          draft={false}
          running={working}
          stopping={stopping}
          asking={asking}
          scope={scope ? { id: scope, label: scopeLabel(scope) } : { id: "", label: NOT_KNOWN }}
          landsIn={
            summary &&
            threadLanding(
              summary,
              landing && "target" in landing ? landing.target : undefined,
              (target) => state.land(id, target),
            )
          }
          supervised={
            summary &&
            supervision(summary.thread.scope, summary.thread.accessMode, (mode) =>
              state.setAccess(id, mode),
            )
          }
          context={held ? draftChips(held) : []}
          onRemoveContext={() => state.removeChip(id)}
          canSend={held?.chip.state !== "packing"}
          notice={
            state.failures[id] ??
            (landing && "reason" in landing ? landing.reason : undefined) ??
            (held && draftNotice(held)) ??
            (state.threads && !summary ? "The host does not know this thread." : undefined)
          }
          returned={covered ? undefined : state.unsent[id]}
          onReturned={() => state.takeUnsent(id)}
          initialText={state.boxes[id]}
          onType={(box) => state.typeInBox(id, box)}
          onSend={({ text, words, mode }) => {
            for (const { turnId, approvalId } of approvals)
              decideApproval(id, turnId, approvalId, false);
            for (const card of cards) decideCard(id, card.id, "decline");
            send(id, text, words, approvals.length ? "steer" : mode);
          }}
          onStop={() => state.stop(id)}
          docked={docked && cardOpen}
          dock={
            <>
              <PhaseStrip
                view={state.phases[id]}
                raised={state.phaseCards[id] ?? []}
                asks={state.phaseAsks}
                onDecide={(phaseId, decision, confirmation, revision) =>
                  state.decidePhase(id, phaseId, decision, confirmation, revision)
                }
                onWay={(card, way) =>
                  state.takePhaseWay(id, card, way, (threadId) =>
                    navigate({ kind: "thread", id: threadId }),
                  )
                }
                onOpenLink={openLink}
              />
              <Approvals
                cards={cards}
                edits={approvals}
                decisions={state.cardDecisions[id]}
                onDecide={(card, decision) => decideCard(id, card.id, decision)}
                onDecideEdit={({ turnId, approvalId }, approved) =>
                  decideApproval(id, turnId, approvalId, approved)
                }
                onOpenLink={openLink}
              />
              {summary && facts && (
                <ChangesDock
                  id={id}
                  summary={summary}
                  facts={facts}
                  running={working}
                  onReview={() => showSide("changes")}
                  onOpenLink={openLink}
                />
              )}
              <RolloutStatusLine
                phase={rollouts?.phase}
                covered={(state.phaseCards[id]?.length ?? 0) > 0}
                ask={state.phaseSteps[id]}
                onStep={(step, phaseId) => state.stepPhase(id, step, phaseId)}
                onOpenLink={openLink}
              />
            </>
          }
          card={
            cardOpen &&
            facts && (
              <ThreadCard
                summary={summary}
                threads={state.threads ?? []}
                facts={facts}
                body={body}
                agents={agents}
                opened={openedAgents}
                activeAgent={
                  side.open && side.active?.startsWith("agent:")
                    ? side.active.slice("agent:".length)
                    : undefined
                }
                docked={docked}
                onClose={closeCard}
                onAction={(action) => {
                  if (action === "readiness") openReadiness();
                  else if (action === "check-again") publicationStore.getState().read(id);
                  else if (facts.upstream) openLink(facts.upstream.url);
                }}
                onChanges={() => showSide("changes")}
                onAgent={(agentId) => showSide(`agent:${agentId}`)}
                onAgents={() => showSide("agents")}
                onOpenLink={openLink}
              />
            )
          }
        />
      </div>
    </>
  );
}
