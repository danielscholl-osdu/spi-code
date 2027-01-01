// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

export { elapsed } from "@spi-code/contracts";

import {
  blockedWords,
  branchOf,
  type Card,
  cardFork,
  cardSubject,
  cardUrl,
  hiddenStep,
  sandboxBlocked,
  stepSaid,
  stepWords,
  type ThreadWireEvent,
  threadRequestName,
} from "@spi-code/contracts";
import { accessLevel } from "./access.js";
import { cardStateWords, threadCards } from "./cards.js";
import { startedJob } from "./jobs.js";
import { effortWords, FUSION_NAME, modelName } from "./models.js";
import { PLACE_SCOPES, PROGRAM, scopeLabel } from "./scopes.js";
import type {
  AgentEntry,
  Approval,
  ModelChoice,
  ModelOption,
  Notice,
  Receipt,
  TimelineEntry,
  ToolCall,
  TurnMark,
  UserMessage,
} from "./types.js";

/** A message this window sent that the journal may not hold yet. */
export interface PendingSend {
  prompt: string;
  /** Attachment names, as the host journals them. */
  attachments?: readonly string[];
  /** When it left the window. */
  at: number;
  /** The journal's last sequence when it left; a message.sent after it is this one. */
  after: number;
  /** How it was sent into a running turn. */
  mode?: "steer" | "next";
}

const CHIP_PREFIX = "context:";
export const NOT_RUN = "Not run: SPI Code restarted before it started.";
const CANCELLED: Record<string, string> = {
  restart: NOT_RUN,
  shutdown: "Not run: SPI Code quit before it started.",
};
const ENDED: Record<string, string> = {
  restart: "Ended when SPI Code restarted.",
  shutdown: "Ended when SPI Code quit.",
  operator: "Stopped.",
  "turn-ended": "Ended.",
};
const BLOCKED =
  "This is outside what Copilot may reach in this thread. Nothing was read or changed.";
const EDIT_LOST: Record<string, string> = {
  restart: "SPI Code restarted before you decided",
  shutdown: "SPI Code quit before you decided",
};
const SIGN_IN =
  /sign(?:ed)?[- ]?in|authenticat|credential|unauthori[sz]ed|the request was not authorized/iu;

/** "Claude Opus 5.6 High", or "Auto → Claude Opus 5.6" once Copilot said which model ran. */
function modelLine(
  models: readonly ModelOption[],
  { model, effort, fusionTier }: ModelChoice,
  ran: string | undefined,
) {
  const words = fusionTier
    ? `${FUSION_NAME} ${effortWords(fusionTier)}`
    : `${modelName(models, model)}${effort ? ` ${effortWords(effort)}` : ""}`;
  return ran && ran !== model ? `${words} → ${modelName(models, ran)}` : words;
}

const json = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
const chipLabels = (names: readonly string[]) =>
  names.map((name) => (name.startsWith(CHIP_PREFIX) ? name.slice(CHIP_PREFIX.length) : name));
/** A path inside the thread's worktree or its shared clone, without the folders above it. */
export const inTree = (path: string) =>
  path.replace(
    /^.*[\\/](?:worktrees[\\/][^\\/]+|repos[\\/][^\\/]+[\\/][^\\/]+[\\/]checkout)[\\/]/u,
    "",
  );
const fileOf = (path: string) => path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;

const RUN_ENDS: Readonly<Record<string, string>> = {
  success: "Passed",
  failure: "Failed",
  cancelled: "Cancelled",
};

/** What the operator decided on a card, and what came of it. */
function cardReceipt(card: Card, at: number, turnId: string | undefined): Receipt {
  const merge = card.tool === "merge_pr";
  const url = cardUrl(card);
  const fork = cardFork(card);
  const base = {
    kind: "receipt",
    id: `card:${card.id}`,
    ...(turnId ? { turnId } : {}),
    ...(url ? { request: { words: cardSubject(card), url } } : {}),
  } as const;
  const what = merge ? `merging ${fork}` : `Sync Template on ${fork}`;
  switch (card.state) {
    case "applied": {
      if (card.outcome?.merge?.source === "outside")
        return { ...base, tone: "quiet", text: `${fork} was merged outside SPI Code`, card };
      const text = `You approved ${what}`;
      if (!merge) {
        const ended = card.outcome?.workflowResult;
        return {
          ...base,
          tone: ended && ended !== "success" ? "warning" : "ok",
          text,
          after: ended ? (RUN_ENDS[ended] ?? `Ended ${ended.replaceAll("_", " ")}`) : "Started",
          at,
          card,
        };
      }
      const done = Date.parse(card.outcome?.mergedAt ?? "");
      return {
        ...base,
        tone: "ok",
        text,
        after: "Merged",
        ...(Number.isNaN(done) ? {} : { at: done }),
      };
    }
    case "declined":
      return { ...base, tone: "quiet", text: `You declined ${what}`, at };
    case "approved":
    case "waiting":
    case "executing":
      return {
        ...base,
        tone: "work",
        text: `You approved ${what}`,
        after: card.state === "waiting" ? cardStateWords(card) : "Not confirmed yet",
        ...(card.state === "executing" ? { card } : {}),
      };
    default:
      return {
        ...base,
        tone: "warning",
        text: `You approved ${what}`,
        after: cardStateWords(card),
        card,
      };
  }
}

function pushReceipt(event: Extract<ThreadWireEvent, { type: "thread.pushed" }>): Receipt {
  const { branch, remote, opened, request, by } = event;
  const who = by === "copilot" ? "Copilot" : "You";
  const what = branch ?? "the branch";
  const where = remote === "operator-fork" ? ` to your GitLab fork` : "";
  return {
    kind: "receipt",
    id: `push:${event.sequence}`,
    tone: "ok",
    text: opened
      ? `${who} pushed ${what}${where} and opened`
      : request
        ? `${who} pushed ${what} to`
        : `${who} pushed ${what}${where}`,
    ...(request ? { request: { words: threadRequestName(request), url: request.url } } : {}),
    ...(request ? { after: (request.draft ?? opened) ? "Draft" : "Open" } : {}),
    at: event.at,
  };
}

const STARTS = {
  "fork-integration": "from fork_integration, for a pull request into it",
  upstream: "from upstream's default branch, for a merge request there",
} as const;

/** A branch starts inside a turn only when Copilot starts it. */
function branchReceipt(
  event: Extract<ThreadWireEvent, { type: "thread.landed" }>,
  scope: string | undefined,
  turnId: string | undefined,
  left: ReturnType<typeof branchOf>,
): Receipt | undefined {
  const landing = branchOf(event.landsIn);
  if (!landing) return undefined;
  const place = PLACE_SCOPES.some(({ id }) => id === scope);
  const start =
    landing.target === "request"
      ? `on ${threadRequestName(landing)}'s branch`
      : landing.target === "fork-main"
        ? `from ${place ? "main" : "the fork's main"}, for a pull request into it`
        : STARTS[landing.target];
  return {
    kind: "receipt",
    id: `landed:${event.sequence}`,
    ...(turnId ? { turnId } : {}),
    tone: "quiet",
    text: `${turnId ? "Copilot" : "You"} started`,
    branch: {
      name: landing.branch,
      rest: left ? `${start}. ${left.branch} was left in ${left.worktree}` : start,
    },
    at: event.at,
  };
}

export interface ThreadEntriesOptions {
  /** The thread's scope before the journal names it, as for a draft being sent. */
  scope?: string | undefined;
  /** A message this window sent, shown at once until the journal holds it. */
  pending?: PendingSend | undefined;
  /** Stop was pressed and the turn has not ended. */
  stopping?: boolean;
}

export interface ThreadEntries {
  entries: TimelineEntry[];
  /** A turn runs. */
  running: boolean;
  /** A turn runs, or a message waits for one. */
  busy: boolean;
  /** The calls a running turn waits on the operator for. */
  approvals: Approval[];
}

/** The thread's journal as timeline entries, in the order they read. */
export function threadEntries(
  events: readonly ThreadWireEvent[],
  models: readonly ModelOption[],
  options: ThreadEntriesOptions = {},
): ThreadEntries {
  const entries: TimelineEntry[] = [];
  const cards = new Map(threadCards(events).map((view) => [view.card.id, view]));
  const at = new Map<string, number>();
  const put = (entry: TimelineEntry) => {
    at.set(entry.id, entries.length);
    entries.push(entry);
  };
  const patch = <T extends TimelineEntry>(entry: T, next: Partial<T>): T => {
    const updated = { ...entry, ...next };
    const index = at.get(entry.id);
    if (index !== undefined) entries[index] = updated;
    return updated;
  };

  const calls = new Map<string, ToolCall>();
  const args = new Map<string, Extract<ThreadWireEvent, { type: "tool.started" }>>();
  const approvals = new Map<string, Approval>();
  const agents = new Map<string, AgentEntry>();
  const waiting = new Map<string, UserMessage>();
  const sentAt = new Map<string, number>();
  const asked = new Map<string, ModelChoice>();
  let scope = options.scope;
  let hasMessage = false;
  let shownAsk = "";
  let shownRan: string | undefined;
  let lastPrompt: string | undefined;
  let turn: TurnMark | undefined;
  let message: UserMessage | undefined;
  let running = false;
  let preparing = false;
  let last: ThreadWireEvent["type"] | undefined;
  let fusionProgress: string | undefined;
  let notCopied: Notice | undefined;
  let branch: ReturnType<typeof branchOf>;
  const open = new Map<string, string>();
  const held = new Set<string>();
  const files = new Set<string>();
  const turnAgents = new Set<string>();
  const deferred: TimelineEntry[] = [];

  const phase = (): string | undefined => {
    if (options.stopping) return "Stopping";
    if (held.size > 0) return "Waiting for you";
    const step = [...open.values()].at(-1);
    if (step) return step;
    if (preparing) return scope ? `Getting ${scopeLabel(scope)} ready` : "Getting ready";
    const busy = [...agents.values()].filter(({ agent }) => agent.state === "running").length;
    if (busy) return `Waiting on ${busy === 1 ? "1 agent" : `${busy} agents`}`;
    if (fusionProgress) return fusionProgress;
    if (last === "assistant.thinking") return "Thinking";
    if (last === "assistant.delta") return "Writing the answer";
    return undefined;
  };
  const bubble = (user: UserMessage, turnId: string | undefined) => {
    const { waits: _, ...rest } = user;
    waiting.delete(user.id);
    const model = asked.get(user.id);
    const words = model && modelLine(models, model, undefined);
    message = {
      ...rest,
      ...(turnId ? { turnId } : {}),
      ...(words && words !== shownAsk ? { model: words } : {}),
    };
    if (words && words !== shownAsk) {
      shownAsk = words;
      shownRan = undefined;
    }
    lastPrompt = user.text;
    put(message);
  };
  const editReceipt = (approval: Approval, words: "approved" | "declined", when: number) => {
    const name = approval.path ? fileOf(approval.path) : approval.detail;
    put({
      kind: "receipt",
      id: `approval:${approval.id}`,
      turnId: approval.turnId,
      tone: words === "approved" ? "ok" : "quiet",
      text:
        words === "approved"
          ? `You approved the edit to ${name}`
          : `You declined the edit to ${name}`,
      at: when,
    });
  };

  for (const event of events) {
    switch (event.type) {
      case "thread.created":
        scope = event.thread.scope;
        break;
      case "thread.sandbox":
        put({
          kind: "sandbox",
          id: `sandbox:${event.sequence}`,
          ...(turn && running ? { turnId: turn.turnId } : {}),
          message: event.message,
          ...(event.report ? { report: event.report } : {}),
        });
        break;
      case "thread.note": {
        const note = {
          kind: "host",
          id: `host:${event.sequence}`,
          noteKind: event.kind,
          at: event.at,
          text: event.text,
        } as const;
        if (running) deferred.push(note);
        else put(note);
        break;
      }
      case "thread.landed": {
        const started = branchReceipt(event, scope, running ? turn?.turnId : undefined, branch);
        branch = branchOf(event.landsIn);
        if (!started) break;
        const call = [...calls.values()].find(
          ({ name, status }) => name === "start_branch" && status === "running",
        );
        const index = call && at.get(call.id);
        if (!call || index === undefined) put(started);
        else {
          entries[index] = started;
          at.set(started.id, index);
          calls.delete(call.id);
        }
        break;
      }
      case "thread.pushed":
        put(pushReceipt(event));
        break;
      case "thread.access-changed": {
        if (!hasMessage) break;
        const level = accessLevel(scope ?? PROGRAM, event.accessMode);
        put({
          kind: "receipt",
          id: `access:${event.sequence}`,
          tone: "quiet",
          text: `You chose ${level.label}. ${level.says}`,
          at: event.at,
        });
        break;
      }
      case "thread.discarded":
        branch = undefined;
        put({
          kind: "receipt",
          id: `discard:${event.sequence}`,
          tone: "quiet",
          text: `You discarded ${event.branch}. Nothing was pushed.`,
          at: event.at,
        });
        break;
      case "message.sent": {
        hasMessage = true;
        const { model, reasoningEffort: effort, fusionTier } = event.message;
        asked.set(event.messageId, {
          model: model ?? "auto",
          ...(effort ? { effort } : {}),
          ...(fusionTier ? { fusionTier } : {}),
        });
        const chips = chipLabels((event.message.attachments ?? []).map(({ name }) => name));
        sentAt.set(event.messageId, event.at);
        const previous = entries.at(-1);
        if (
          previous?.kind === "receipt" &&
          previous.id.startsWith("card:") &&
          previous.text.startsWith("You declined ") &&
          previous.at !== undefined &&
          event.at - previous.at < 10_000
        )
          patch(previous, { text: `${previous.text} and sent a note` });
        waiting.set(event.messageId, {
          kind: "user",
          id: event.messageId,
          text: event.message.prompt,
          ...(chips.length ? { chips } : {}),
          waits: event.steer ? "step" : "turn",
        });
        break;
      }
      case "message.cancelled": {
        const user = waiting.get(event.messageId);
        if (!user) break;
        if (event.reason === "operator") {
          waiting.delete(user.id);
          break;
        }
        bubble(user, undefined);
        put({
          kind: "notice",
          id: `cancelled:${event.messageId}`,
          tone: "quiet",
          text: CANCELLED[event.reason] ?? "Not run.",
          retry: user.text,
        });
        break;
      }
      case "message.steered": {
        const user = waiting.get(event.messageId);
        if (user) bubble(user, event.turnId);
        break;
      }
      case "turn.started": {
        running = true;
        preparing = false;
        open.clear();
        held.clear();
        files.clear();
        turnAgents.clear();
        const user = waiting.get(event.messageId);
        if (user) bubble(user, undefined);
        else message = undefined;
        turn = {
          kind: "turn",
          id: `turn:${event.turnId}`,
          turnId: event.turnId,
          since: sentAt.get(event.messageId) ?? event.at,
          startedAt: event.at,
          state: "running",
          files: 0,
          agents: 0,
        };
        put(turn);
        break;
      }
      case "turn.model": {
        const model = message && asked.get(message.id);
        if (!message || !model) break;
        if (event.model === shownRan) break;
        const words = modelLine(models, model, event.model);
        if (words !== shownAsk) message = patch(message, { model: words });
        shownRan = event.model;
        break;
      }
      case "workspace.started":
        preparing = true;
        break;
      case "workspace.finished":
        preparing = false;
        if (notCopied) {
          const index = at.get(notCopied.id);
          if (index !== undefined)
            entries[index] = { ...notCopied, id: `${notCopied.id}:past`, text: "" };
          notCopied = undefined;
        }
        if (event.failure) {
          notCopied = {
            kind: "notice",
            id: `copy:${event.turnId}`,
            turnId: event.turnId,
            tone: "warning",
            text: `SPI Code couldn't copy ${scope ? `${scopeLabel(scope)}'s` : "the"} code: ${event.failure}. Copilot is answering from the sweep only.`,
            readiness: true,
            ...(lastPrompt ? { retry: lastPrompt } : {}),
          };
          put(notCopied);
        }
        break;
      case "assistant.thinking":
        if (event.phase) fusionProgress = effortWords(event.phase);
        break;
      case "assistant.delta": {
        fusionProgress = undefined;
        const previous = entries.at(-1);
        if (previous?.kind === "assistant" && previous.turnId === event.turnId)
          entries[entries.length - 1] = { ...previous, text: previous.text + event.text };
        else
          put({
            kind: "assistant",
            id: `${event.turnId}:${event.sequence}`,
            turnId: event.turnId,
            text: event.text,
            streaming: true,
          });
        break;
      }
      case "tool.started": {
        if (hiddenStep(event.name)) break;
        const words = stepWords(event.name, event.kind, event.arguments);
        open.set(event.callId, words.busy);
        args.set(event.callId, event);
        const call: ToolCall = {
          kind: "call",
          id: event.callId,
          turnId: event.turnId,
          name: event.name,
          words,
          status: "running",
          args: json(event.arguments),
        };
        put(call);
        calls.set(call.id, call);
        break;
      }
      case "tool.finished": {
        open.delete(event.callId);
        const call = calls.get(event.callId);
        const started = args.get(event.callId);
        if (!call || !started) break;
        const blocked = sandboxBlocked(event);
        const words = blocked
          ? blockedWords(call.name, started.kind, started.arguments)
          : stepWords(call.name, started.kind, started.arguments, event.result);
        const job =
          (call.name === "shell" || call.name === "spi") && event.outcome === "completed"
            ? startedJob(started.arguments, event.result)
            : undefined;
        if (job) {
          const index = at.get(call.id);
          if (index !== undefined) {
            entries[index] = {
              kind: "job",
              id: `job:${job.jobId}`,
              turnId: call.turnId,
              threadId: event.threadId,
              ...job,
            };
            at.set(`job:${job.jobId}`, index);
          }
          calls.delete(call.id);
          break;
        }
        const said = blocked ? BLOCKED : stepSaid(call.name, event.outcome, event.result);
        if (
          event.outcome === "completed" &&
          words.place?.kind === "changes" &&
          call.name !== "start_branch"
        )
          files.add(words.done.replace(/^(?:Edited|Created) /u, ""));
        calls.set(
          call.id,
          patch(call, {
            words,
            status: blocked ? "blocked" : event.outcome === "completed" ? "done" : "failed",
            result: json(event.result),
            ...(said ? { said } : {}),
          }),
        );
        break;
      }
      case "tool.cancelled": {
        open.delete(event.callId);
        const call = calls.get(event.callId);
        if (call)
          calls.set(
            call.id,
            patch(call, { status: "unknown", said: ENDED[event.reason] ?? "Ended." }),
          );
        break;
      }
      case "agent.state": {
        const known = agents.get(event.agent.id);
        const entry: AgentEntry = known
          ? patch(known, { agent: event.agent })
          : {
              kind: "agent",
              id: `agent:${event.agent.id}`,
              ...(turn && running ? { turnId: turn.turnId } : {}),
              agent: event.agent,
            };
        if (!known) put(entry);
        agents.set(event.agent.id, entry);
        turnAgents.add(event.agent.id);
        break;
      }
      case "approval.requested": {
        if (event.asked === false && !event.reason) break;
        const refused = event.asked === false;
        const approval: Approval = {
          kind: "approval",
          id: event.approvalId,
          approvalId: event.approvalId,
          turnId: event.turnId,
          requestKind: event.kind,
          status: refused ? "refused" : "pending",
          detail: event.detail,
          ...(event.path ? { path: inTree(event.path) } : {}),
          ...(event.diff ? { diff: event.diff } : {}),
          ...(event.reason ? { reason: event.reason } : {}),
        };
        approvals.set(approval.id, approval);
        if (!refused) {
          if (held.size === 0 && turn) turn = patch(turn, { pausedAt: event.at });
          held.add(event.approvalId);
        }
        if (refused && event.reason)
          put({
            kind: "receipt",
            id: `approval:${approval.id}`,
            turnId: event.turnId,
            tone: "warning",
            text: `SPI Code refused ${approval.path ? fileOf(approval.path) : approval.detail}: ${event.reason}`,
          });
        break;
      }
      case "approval.resolved":
      case "approval.cancelled": {
        held.delete(event.approvalId);
        if (held.size === 0 && turn) {
          const { pausedAt: _, ...going } = turn;
          turn = going;
          const index = at.get(turn.id);
          if (index !== undefined) entries[index] = turn;
        }
        const approval = approvals.get(event.approvalId);
        if (approval?.status !== "pending") break;
        if (event.type === "approval.cancelled") {
          approvals.set(approval.id, { ...approval, status: "cancelled" });
          put({
            kind: "receipt",
            id: `approval:${approval.id}`,
            turnId: approval.turnId,
            tone: "warning",
            text: `The edit to ${approval.path ? fileOf(approval.path) : approval.detail} was not applied: ${EDIT_LOST[event.reason] ?? "the turn ended first"}`,
            at: event.at,
          });
          break;
        }
        const reason = event.reason ?? approval.reason;
        const status = event.approved ? "approved" : reason ? "refused" : "declined";
        approvals.set(approval.id, { ...approval, status });
        if (status === "refused")
          put({
            kind: "receipt",
            id: `approval:${approval.id}`,
            turnId: approval.turnId,
            tone: "warning",
            text: `SPI Code refused ${approval.path ? fileOf(approval.path) : approval.detail}: ${reason}`,
          });
        else editReceipt(approval, status, event.at);
        break;
      }
      case "card.raised":
      case "card.state": {
        const view = cards.get(event.card.id);
        if (!view) break;
        if (event.sequence === view.decidedAt)
          put(cardReceipt(view.card, event.at, running ? turn?.turnId : undefined));
        break;
      }
      case "turn.finished": {
        running = false;
        fusionProgress = undefined;
        preparing = false;
        open.clear();
        held.clear();
        for (const [index, entry] of entries.entries()) {
          if (entry.kind === "assistant" && entry.streaming && entry.turnId === event.turnId)
            entries[index] = { ...entry, streaming: false };
          if (entry.kind === "call" && entry.status === "running")
            calls.set(entry.id, patch(entry, { status: "unknown" }));
        }
        if (turn) {
          const { phase: _, pausedAt: __, ...rest } = turn;
          turn = {
            ...rest,
            end: event.at,
            state: event.outcome,
            files: files.size,
            agents: turnAgents.size,
          };
          const index = at.get(turn.id);
          if (index !== undefined) entries[index] = turn;
        }
        if (event.outcome === "failed")
          put({
            kind: "notice",
            id: `end:${event.turnId}`,
            turnId: event.turnId,
            tone: "warning",
            text: event.failure ? `The turn failed. ${event.failure}` : "The turn failed.",
            ...(event.failure && SIGN_IN.test(event.failure) ? { readiness: true as const } : {}),
            ...(lastPrompt ? { retry: lastPrompt } : {}),
          });
        else if (
          event.outcome !== "completed" &&
          !(event.outcome === "stopped" && event.reason === "operator")
        )
          put({
            kind: "notice",
            id: `end:${event.turnId}`,
            turnId: event.turnId,
            tone: "quiet",
            text:
              event.reason === "refused-tool"
                ? "Copilot stopped after a refused call."
                : (ENDED[event.reason ?? "operator"] ?? "Stopped."),
            ...(lastPrompt ? { retry: lastPrompt } : {}),
          });
        for (const note of deferred.splice(0)) put(note);
        break;
      }
      default:
        break;
    }
    if (running && turn && "turnId" in event && event.turnId === turn.turnId) last = event.type;
  }
  for (const note of deferred.splice(0)) put(note);

  if (running && turn) {
    const words = phase();
    turn = patch(turn, {
      files: files.size,
      agents: turnAgents.size,
      ...(words ? { phase: words } : {}),
    });
  }
  const asks = [...cards.values()].some(({ card }) => card.state === "pending");
  if (!running && turn?.state === "completed" && asks && turn.end !== undefined)
    patch(turn, { pausedAt: turn.end, phase: "Waiting for you" });

  const { pending } = options;
  const echo =
    pending &&
    !events.some((event) => event.type === "message.sent" && event.sequence > pending.after)
      ? pending
      : undefined;
  const queued = [...waiting.values()];
  const starting = running ? undefined : queued[0];
  const startingAt = starting ? sentAt.get(starting.id) : echo?.at;
  if (starting) {
    const { waits: _, ...rest } = starting;
    entries.push(rest);
  }
  entries.push(...(starting ? queued.slice(1) : queued));
  if (echo) {
    const chips = chipLabels(echo.attachments ?? []);
    entries.push({
      kind: "user",
      id: "pending",
      text: echo.prompt,
      ...(chips.length ? { chips } : {}),
      ...(running ? { waits: "journal" as const } : {}),
    });
  }
  if (!running && startingAt !== undefined)
    entries.push({
      kind: "turn",
      id: "turn:waiting",
      turnId: "waiting",
      since: startingAt,
      state: "running",
      phase: options.stopping ? "Stopping" : "Waiting to start",
      files: 0,
      agents: 0,
    });
  return {
    entries: entries.filter((entry) => entry.kind !== "notice" || entry.text),
    running,
    busy: running || startingAt !== undefined,
    approvals: [...approvals.values()].filter(({ status }) => status === "pending"),
  };
}
