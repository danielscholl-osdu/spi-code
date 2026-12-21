// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ModelCatalogResult } from "@spi-code/contracts";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import { navigate, replaceRoute, routeHash, routeLabel } from "../app/navigation.js";
import { useRegistry } from "../app/routes.js";
import { matchesShiftShortcut, shiftShortcutLabel } from "../app/shortcuts.js";
import { PaneTitle } from "../app/title-row.js";
import { Icon } from "../components/icons/Icon.js";
import { routeAfterSettle } from "../components/sidebar/ThreadRows.js";
import { watchStore } from "../store/watch.js";
import { CardStrip } from "./CardStrip.js";
import { ContinueIn } from "./ContinueIn.js";
import { threadCards } from "./cards.js";
import { threadEntries } from "./entries.js";
import { AUTO } from "./ModelPicker.js";
import { NeedsYou } from "./NeedsYou.js";
import { PhaseStrip } from "./PhaseCards.js";
import { openScopePicker } from "./picker.js";
import { RolloutBoard } from "./RolloutBoard.js";
import { RolloutStatusLine } from "./RolloutStatusLine.js";
import { ALL_SERVICES, canStartIn, PROGRAM, scopeIcon, scopeLabel } from "./scopes.js";
import { statusWord } from "./status.js";
import { type Draft, lastChoice, NEW_THREAD, threadStore } from "./store.js";
import { ThreadView } from "./ThreadView.js";
import type { ContextChip, CopilotAccount, ModelOption } from "./types.js";

export const NOT_KNOWN = "not known";

const number = (value: unknown) => (typeof value === "number" ? value : undefined);

/** The catalog as the picker reads it; a field the host could not read stays unknown. */
export function catalogModels(catalog: ModelCatalogResult | null): {
  models: ModelOption[];
  account?: CopilotAccount;
} {
  if (!catalog) return { models: [] };
  const models = catalog.models.map((model): ModelOption => {
    const levels = model.reasoning?.levels;
    const fallback = model.reasoning?.defaultLevel;
    const multiplier = number(model.multiplier);
    return {
      id: model.id,
      name: model.name,
      policy: model.policy?.state ?? NOT_KNOWN,
      ...(multiplier === undefined ? {} : { multiplier }),
      ...(Array.isArray(levels) ? { reasoningEfforts: levels } : {}),
      ...(fallback && fallback !== NOT_KNOWN ? { defaultReasoningEffort: fallback } : {}),
    };
  });
  const account = catalog.account;
  if (!account || account === NOT_KNOWN) return { models };
  const usage = catalog.usage === NOT_KNOWN ? undefined : catalog.usage;
  const used = number(usage?.used);
  const entitlement = number(usage?.entitlement);
  return {
    models,
    account: {
      login: account.login,
      ...(used !== undefined && entitlement
        ? { usedPercent: Math.round((used / entitlement) * 100) }
        : {}),
    },
  };
}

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

/** The centre on a thread route: a draft, or a thread the host journals. */
export function ThreadPage({ id }: { id: string }) {
  const state = useStore(threadStore);
  const tree = useStore(watchStore, (watch) => watch.snapshot?.body.tree);
  const registry = useRegistry();
  const { models, account } = useMemo(() => catalogModels(state.catalog), [state.catalog]);
  const isDraft = id === NEW_THREAD;
  const { draft, open } = state;
  const summary = isDraft ? undefined : state.threads?.find((thread) => thread.id === id);
  const events = isDraft ? undefined : state.events[id];
  const status = summary?.status ?? NOT_KNOWN;
  const settled = status === "Settled";
  const locked = !settled && !isDraft && !!state.rollouts[id]?.phase?.open;
  const settle = useCallback(() => {
    if (!summary || locked) return;
    state.toggle(summary, (threads) => {
      const next = routeAfterSettle(threads, summary.id);
      if (next) navigate(next);
    });
  }, [state, summary, locked]);

  const opened = useRef<string | undefined>(undefined);
  const observedStatus = useRef({ id: "", status: "" });
  const seen = useRef({ id: "", sequence: -1 });
  useEffect(() => {
    if (isDraft && !draft && window.location.hash === routeHash({ kind: "thread", id: NEW_THREAD }))
      replaceRoute(registry.fallback);
    const sequence = Math.max(summary?.sequence ?? 0, events?.at(-1)?.sequence ?? 0);
    const entered = opened.current !== id;
    const statusChanged =
      observedStatus.current.id !== id || observedStatus.current.status !== summary?.status;
    if (
      !isDraft &&
      summary?.status !== "Can't be read" &&
      (entered || ((statusChanged || seen.current.id !== id) && sequence > seen.current.sequence))
    ) {
      open(id, entered);
      seen.current = { id, sequence };
    }
    opened.current = isDraft ? undefined : id;
    observedStatus.current = { id, status: summary?.status ?? "" };
  }, [isDraft, draft, id, open, registry.fallback, summary?.status, summary?.sequence, events]);
  useEffect(() => {
    if (isDraft || !summary || summary.status === "Can't be read") return;
    const previous = seen.current.id === id ? seen.current.sequence : -1;
    const unread = events?.some(
      (event) =>
        event.sequence > previous &&
        (event.type === "turn.finished" ||
          (event.type === "thread.note" && event.kind !== "progress")),
    );
    if (!unread) return;
    const sequence = Math.max(summary.sequence, events?.at(-1)?.sequence ?? 0);
    open(id);
    seen.current = { id, sequence };
  }, [events, id, isDraft, open, summary]);
  useEffect(() => {
    if (!summary || (status !== "Open" && !settled)) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !matchesShiftShortcut(event, "s")) return;
      event.preventDefault();
      if (!event.repeat) settle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [summary, status, settled, settle]);
  const rollout = isDraft ? undefined : summary?.thread.rollout;
  const { readPhase } = state;
  useEffect(() => {
    if (rollout) readPhase(id);
  }, [id, rollout, readPhase]);

  const rollouts = isDraft ? undefined : state.rollouts[id];
  const pending = isDraft ? draft?.sending?.message : state.pending[id];
  const knownScope = isDraft ? draft?.scope : summary?.thread.scope;
  const { entries, running, activity } = useMemo(
    () =>
      threadEntries(events ?? [], models, {
        scope: knownScope,
        pending,
        rollouts: rollouts?.boards,
      }),
    [events, models, knownScope, pending, rollouts],
  );
  const decisionCards = useMemo(() => {
    const onBoard = new Set(rollouts?.boards.flatMap(({ cardIds }) => cardIds));
    return threadCards(events ?? [])
      .map(({ card }) => card)
      .filter(
        (card) => (card.state === "pending" || card.state === "waiting") && !onBoard.has(card.id),
      );
  }, [events, rollouts]);
  const stopping = isDraft ? draft?.sending?.stopping === true : state.stopping[id] === true;
  const shown = activity && (stopping ? { ...activity, phase: "Stopping" } : activity);
  const key = isDraft ? "draft" : id;
  const choice = state.choices[key] ?? lastChoice(events) ?? { model: AUTO };
  const shared = {
    models,
    choice,
    onChoose: (next: typeof choice) => state.choose(key, next),
    ...(account ? { account } : {}),
    onRefreshModels: state.listModels,
    onOpenLink: (url: string) => void window.spi?.openExternal(url),
    places: [],
    entries,
  };

  if (isDraft) {
    if (!draft) return null;
    const scope = draft.scope;
    const back = draft.from ?? { label: routeLabel(registry.fallback), route: registry.fallback };
    return (
      <>
        <PaneTitle>
          <h1 className="thread-back-title">
            <a
              className="thread-back"
              href={routeHash(back.route)}
              onClick={(event) => {
                event.preventDefault();
                navigate(back.route);
              }}
            >
              ← {back.label}
            </a>
          </h1>
        </PaneTitle>
        {draft.sending ? (
          <ThreadView
            key="sending"
            {...shared}
            activity={shown}
            draft={false}
            running
            stopping={stopping}
            scope={{ id: scope, label: scopeLabel(scope), icon: scopeIcon(scope) }}
            context={[]}
            onRemoveContext={() => {}}
            onSend={() => {}}
            onType={state.typeWhileStarting}
            onStop={state.stopDraft}
          />
        ) : (
          <ThreadView
            key={`draft-${draft.opened ?? 0}`}
            {...shared}
            initialText={draft.failure?.words ?? draft.text}
            draft
            running={false}
            scope={{
              id: scope,
              label: scope === PROGRAM ? ALL_SERVICES : scopeLabel(scope),
              icon: scopeIcon(scope),
            }}
            onChangeScope={() => openScopePicker({ mode: "change", current: scope })}
            landsIn={
              scope === "template" || scope === "environment"
                ? { value: draft.landsIn ?? "asking", scope, onChange: state.setDraftLandsIn }
                : undefined
            }
            context={draftChips(draft)}
            onRemoveContext={state.removeDraftChip}
            notice={draftNotice(draft)}
            canSend={
              canStartIn(scope, tree) &&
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
              <NeedsYou
                scope={scope}
                attached={draft.subject?.id}
                onAttach={state.attachDraftChip}
              />
            }
          />
        )}
      </>
    );
  }

  const scope = summary?.thread.scope;
  const held = state.chips[id];
  return (
    <>
      <PaneTitle
        end={
          summary &&
          (settled || status === "Open") && (
            <button
              type="button"
              className="thread-settle"
              data-settled={settled || undefined}
              disabled={locked}
              title={
                locked
                  ? "End the rollout to settle it"
                  : `${settled ? "Reopen" : "Settle"} ${shiftShortcutLabel("s")}`
              }
              onClick={settle}
            >
              <Icon name={settled ? "refresh" : "check"} size={13} stroke={2} />
              {settled ? "Reopen" : "Settle"}
            </button>
          )
        }
      >
        <h1 data-place>{summary?.thread.title ?? "Thread"}</h1>
        <span className="thread-title-status" data-status={status}>
          {summary ? statusWord(summary) : status}
        </span>
      </PaneTitle>
      <ThreadView
        {...shared}
        draft={false}
        activity={summary && shown}
        running={(running || activity !== undefined) && summary !== undefined}
        stopping={stopping}
        scope={scope ? { id: scope, label: scopeLabel(scope) } : { id: "", label: NOT_KNOWN }}
        context={held ? draftChips(held) : []}
        onRemoveContext={() => state.removeChip(id)}
        canSend={held?.chip.state !== "packing"}
        notice={
          state.failures[id] ??
          (held && draftNotice(held)) ??
          (state.threads && !summary ? "The host does not know this thread." : undefined)
        }
        returned={state.unsent[id]}
        onReturned={() => state.takeUnsent(id)}
        onSend={({ text, words }) => state.send(id, text, words)}
        onStop={() => state.stop(id)}
        onApprovalDecision={(approval, approved) =>
          state.decideApproval(id, approval.turnId, approval.approvalId, approved)
        }
        renderRollout={(target) => {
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
              short={summary?.thread.scope === "template" && !summary.thread.rollout}
              onAsk={(words) => state.send(id, words)}
              onDecide={(card, decision) => state.decideCard(card.threadId, card.id, decision)}
              onOpenLink={shared.onOpenLink}
            />
          );
        }}
        below={
          summary && scope === PROGRAM && !running && events ? (
            <ContinueIn thread={summary} events={events} />
          ) : undefined
        }
        strip={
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
              onOpenLink={shared.onOpenLink}
            />
            <CardStrip
              cards={decisionCards}
              decisions={state.cardDecisions[id]}
              onDecide={(card, decision) => state.decideCard(id, card.id, decision)}
            />
            <RolloutStatusLine
              phase={rollouts?.phase}
              covered={(state.phaseCards[id]?.length ?? 0) > 0}
              ask={state.phaseSteps[id]}
              onStep={(step, phaseId) => state.stepPhase(id, step, phaseId)}
              onOpenLink={shared.onOpenLink}
            />
          </>
        }
      />
    </>
  );
}
