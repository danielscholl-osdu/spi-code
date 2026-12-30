// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type AccessMode,
  changeCounts,
  chipJobs,
  type JobSummary,
  jobNews,
  nowJobs,
  requestHead,
  runningJobs,
  runningWords,
} from "@spi-code/contracts";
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
import { JobChip } from "./JobChip.js";
import { jobClock } from "./JobRow.js";
import { ledgerJobs } from "./jobs.js";
import { jobKey, jobsStore } from "./jobs-store.js";
import { canBranch, draftLanding, threadLanding } from "./lands-in.js";
import { useModelPrefs } from "./model-prefs.js";
import { catalogModels, displayedChoice, FUSION_START } from "./models.js";
import { openPlace } from "./open-place.js";
import { PlanDock } from "./PlanDock.js";
import { openScopePicker } from "./picker.js";
import { requestLinks, resolveRequest } from "./request-links.js";
import { ALL_SERVICES, canStartIn, PROGRAM, scopeLabel } from "./scopes.js";
import { type Draft, NEW_THREAD, type ThreadSummary, threadChoice, threadStore } from "./store.js";
import { suggestions } from "./suggestions.js";
import { type SideTab, sideOf, surfaceStore } from "./surface-store.js";
import { scopeHead, ThreadCard } from "./ThreadCard.js";
import { ThreadButtons, ThreadTitle } from "./ThreadHeader.js";
import { ThreadView } from "./ThreadView.js";
import type { ContextChip, RowActions } from "./types.js";
import { jobLines, useJobs } from "./use-jobs.js";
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
  const { catalog, catalogFailure, choices, events, choose, listModels } = useStore(threadStore);
  const prefs = useModelPrefs();
  const { models, account } = useMemo(() => catalogModels(catalog), [catalog]);
  const choice = displayedChoice(
    threadChoice({ choices, events, catalog }, key, prefs) ?? FUSION_START,
    catalogFailure ? null : catalog,
  );
  return {
    models,
    fusionTiers: catalog?.fusionTiers,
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
/** The least width the conversation keeps beside the docked card: its 576 px, the card and the gaps. */
const DOCKS_FROM = 576 + 344 + 12 + 32 + 32;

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

/** Marks the thread seen when it opens, and again when an answer lands while it is shown. */
function useSeen(id: string) {
  const summary = useStore(threadStore, (state) =>
    state.threads?.find((thread) => thread.id === id),
  );
  const events = useStore(threadStore, (state) => state.events[id]);
  const { open } = threadStore.getState();
  const opened = useRef(false);
  const observedStatus = useRef<string>(undefined);
  const seen = useRef(-1);
  useEffect(() => {
    const sequence = Math.max(summary?.sequence ?? 0, events?.at(-1)?.sequence ?? 0);
    const entered = !opened.current;
    const changed = observedStatus.current !== (summary?.status ?? "");
    if (summary?.status !== "Can't be read" && (entered || (changed && sequence > seen.current))) {
      open(id, entered);
      seen.current = sequence;
    }
    opened.current = true;
    observedStatus.current = summary?.status ?? "";
  }, [id, open, summary?.status, summary?.sequence, events]);
  useEffect(() => {
    if (!summary || summary.status === "Can't be read") return;
    const unread = events?.some(
      (event) =>
        event.sequence > seen.current &&
        (event.type === "turn.finished" ||
          (event.type === "thread.note" && event.kind !== "progress")),
    );
    if (!unread) return;
    open(id);
    seen.current = Math.max(summary.sequence, events?.at(-1)?.sequence ?? 0);
  }, [events, id, open, summary]);
}

/** What a screen reader hears of the thread's jobs: each start and each ending, once. */
function useJobNews(jobs: readonly JobSummary[] | undefined): string {
  const [said, setSaid] = useState("");
  const heard = useRef(jobs);
  useEffect(() => {
    const before = heard.current;
    heard.current = jobs;
    const news = before && jobs ? jobNews(before, jobs, jobClock) : [];
    if (news.length) setSaid(news.join(". "));
  }, [jobs]);
  return said;
}

/** The thread as listed, or as last listed while the host that listed it is away. */
function useLastSummary(id: string, summary: ThreadSummary | undefined, away: boolean) {
  const seen = useRef<ThreadSummary>(undefined);
  if (summary) seen.current = { ...summary, status: "Open" };
  return summary ?? (away && seen.current?.id === id ? seen.current : undefined);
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
  const carded = useLastSummary(id, summary, state.threads === null);
  const events = state.events[id];
  const scope = summary?.thread.scope;
  const status = summary?.status ?? NOT_KNOWN;
  const settled = status === "Settled";
  const models = useModels(id);
  const { places, targetOf } = usePlaces(scope);
  useSeen(id);

  const { toggle } = state;
  const settle = useCallback(() => {
    if (!summary) return;
    toggle(summary, (threads) => {
      const next = routeAfterSettle(threads, summary.id);
      if (next) navigate(next);
    });
  }, [toggle, summary]);
  const locked =
    status === "Working" || status === "Waiting on you"
      ? "Settle it when this turn ends"
      : status === "Waiting on a job"
        ? "Settle it when this job ends"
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

  const pending = state.pending[id];
  const stopping = state.stopping[id] === true;
  const { entries, busy, approvals } = useMemo(
    () =>
      threadEntries(events ?? [], models.models, {
        scope,
        pending,
        ...(stopping ? { stopping } : {}),
      }),
    [events, models.models, scope, pending, stopping],
  );
  const cards = useMemo(
    () =>
      threadCards(events ?? [])
        .map(({ card }) => card)
        .filter(({ state }) => state === "pending" || state === "waiting"),
    [events],
  );
  const working = busy && summary !== undefined;
  const { jobs, lost } = useJobs(id);
  const news = useJobNews(jobs);
  /** A turn that ends, even into a queued turn, or a job the host says ended, may change the list. */
  const ends = useMemo(
    () =>
      (events ?? []).filter(({ type }) => type === "turn.finished" || type === "job.notice").length,
    [events],
  );
  /** Read before the turn ends, so an ending it was given is never still listed as held. */
  const given = useMemo(
    () => (events ?? []).filter(({ type }) => type === "job.given").length,
    [events],
  );
  const live =
    working ||
    status === "Waiting on a job" ||
    (jobs?.some(({ state }) => state !== "ended") ?? false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a turn that ends may leave a job no call drew.
  useEffect(() => {
    jobsStore.getState().read(id);
  }, [id, working, ends, given]);
  useEffect(() => {
    jobsStore.getState().follow(id, live);
  }, [id, live]);
  useEffect(() => () => jobsStore.getState().leave(id), [id]);
  /** Without the host's word for the thread, a turn its journal left running is not known to run. */
  const shown = useMemo(
    () =>
      ledgerJobs(
        summary
          ? entries
          : entries.filter((entry) => entry.kind !== "turn" || entry.state !== "running"),
        id,
        jobs,
      ),
    [summary, entries, id, jobs],
  );
  const asking = approvals.length > 0 || cards.length > 0;
  const waited = (jobs ?? []).filter(({ kind, state }) => kind === "wait" && state === "ended");
  const facts = usePlaceFacts(id, carded, events, working, body, ends + waited.length);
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
  const cardOpen = carded !== undefined && (docked ? cardKept !== false : floats);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new width or an opened panel closes a floating card.
  useEffect(() => setFloats(false), [width, side.open]);
  /** What opened the card, which takes focus back when it closes. */
  const opener = useRef<Element | null>(null);
  const [toNow, setToNow] = useState(0);
  const setCard = useCallback(
    (open: boolean) => {
      if (docked) surfaceStore.getState().setCard(id, open);
      else setFloats(open);
    },
    [docked, id],
  );
  const closing = useRef(false);
  const closeCard = useCallback(() => {
    closing.current = true;
    setToNow(0);
    setCard(false);
  }, [setCard]);
  // After the card has gone, so the chip that opened it is drawn again to take focus.
  useEffect(() => {
    if (cardOpen || !closing.current) return;
    closing.current = false;
    const button = document.querySelector('[aria-controls="thread-card"]');
    const back = opener.current?.isConnected
      ? opener.current
      : (area.current?.querySelector(".job-chip") ?? button);
    if (back instanceof HTMLElement) back.focus();
  }, [cardOpen]);
  const flipCard = useCallback(() => {
    opener.current = document.querySelector('[aria-controls="thread-card"]');
    setToNow(0);
    setCard(!cardOpen);
  }, [cardOpen, setCard]);
  const showJobs = useCallback(() => {
    if (!cardOpen) {
      opener.current = document.activeElement === document.body ? null : document.activeElement;
      setCard(true);
    }
    setToNow((count) => count + 1);
  }, [cardOpen, setCard]);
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
    onJobCard: showJobs,
    onJobTab: showSide,
    continueIn:
      summary && scope === PROGRAM && !working && !asking && events ? (
        <ContinueIn thread={summary} events={events} />
      ) : undefined,
  };
  const request = facts?.thread.request;
  const own =
    request?.forge === "github"
      ? { repository: request.repository, number: request.requestNumber }
      : undefined;
  const head = facts && requestHead(facts);
  const now = nowJobs(jobs ?? [], own && head ? { ...own, head } : undefined);
  const lines = useStore(jobLines, (state) => state.shown);
  const chip = lost
    ? []
    : chipJobs(jobs, {
        card: cardOpen,
        tab: side.open ? side.active : undefined,
        lines: new Set(
          (jobs ?? []).map(({ jobId }) => jobId).filter((job) => lines.has(jobKey(id, job))),
        ),
      });
  const runs = lost ? undefined : runningWords(runningJobs(jobs));
  const held = state.chips[id];
  const landing = state.landing[id];
  const changed = facts && (changeCounts(facts.changes)?.files ?? 0) > 0;
  const crumb: Route = scope ? scopeHead(scope, body).route : { kind: "today" };
  return (
    <>
      <PaneTitle
        end={
          carded && (
            <ThreadButtons
              cardOpen={cardOpen}
              dot={!cardOpen && (changed || agents.some((agent) => agentAsks(agent, openedAgents)))}
              runs={runs}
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
        <p className="visually-hidden" role="status">
          {news}
        </p>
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
              <PlanDock events={events} />
              <Approvals
                cards={cards}
                edits={approvals}
                decisions={state.cardDecisions[id]}
                onDecline={(card) => decideCard(id, card.id, "decline")}
                onDecideEdit={({ turnId, approvalId }, approved) =>
                  decideApproval(id, turnId, approvalId, approved)
                }
                onOpenLink={openLink}
              />
              <JobChip jobs={chip} onCard={showJobs} />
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
            </>
          }
          card={
            cardOpen &&
            facts && (
              <ThreadCard
                summary={carded}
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
                now={{ jobs: now, lost, working, own, onOpen: showSide }}
                toNow={toNow}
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
