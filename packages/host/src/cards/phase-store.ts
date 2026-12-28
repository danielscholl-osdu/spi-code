// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type CardOutcome,
  CardOutcomeSchema,
  type PhaseDecision,
  PhaseDecisionSchema,
  PhaseHoldSchema,
  type PhaseIntent,
  PhaseIntentSchema,
  type PhaseOperatorInput,
  PhaseOperatorSchema,
  PhaseReadResultSchema,
  PhaseReadSchema,
  PhaseRetirementSchema,
  type PhaseStartCard,
  PhaseStartCardSchema,
  PhaseStopSchema,
} from "@spi-code/contracts";
import {
  githubUrl,
  type PhaseLedgerEntry,
  type PhasePlan,
  type PhaseStepLimit,
  type PhaseStop,
  type PhaseWait,
  type StartedRolloutPhase,
  SYNC_TEMPLATE_WORKFLOW,
} from "@spi-code/core";
import {
  journalOutputRedactor,
  type ThreadEngine,
  type ToolOutputRedactor,
} from "@spi-code/threads";
import { z } from "zod";
import { mergeArgv } from "./merge-pr-send.js";
import { liveSingleCard } from "./store.js";

type Journal = Pick<ThreadEngine<never>, "hasThread" | "list" | "transactCards">;
type Emit = Parameters<Parameters<Journal["transactCards"]>[0]>[0];
type Action = Extract<Parameters<Emit>[0], { type: "phase.changed" }>["action"];
type State = StartedRolloutPhase["state"] | "done" | "void";
type LedgerState = PhaseLedgerEntry["state"] | "sending";
type PhaseRow = {
  id: string;
  thread_id: string;
  commit_sha: string;
  state: State;
  card_json: string;
  approved_by: string | null;
  approved_at: number | null;
  newer: "finish-first" | null;
  superseded_by: string | null;
  held_json: string;
  stops_json: string;
  last_seen_at: number;
};
type TargetRow = {
  phase_id: string;
  service: string;
  fork: string;
  state: LedgerState;
  intent_json: string | null;
  outcome_json: string | null;
  retirement_json: string | null;
};
type OfKind<K> = Extract<PhaseStartCard, { kind: K }>;
type Draft<K> = Omit<OfKind<K>, "id" | "threadId" | "confirmation" | "leftOut"> & {
  leftOut?: PhaseStartCard["leftOut"];
};
export type PhaseDraft = Draft<"deliver"> | Draft<"merge">;
type OperatorAction = Extract<
  Action,
  | "declined"
  | "pause"
  | "resume"
  | "hold"
  | "end"
  | "supersede"
  | "keep-waiting"
  | "read-again"
  | "finish-first"
>;
type Result = {
  state: "sent" | "applied" | "unknown" | "failed";
  outcome?: CardOutcome;
  receipt?: PhaseIntent["receipt"];
};
type NoteKind = "progress" | "stop" | "done" | "receipt";
/** A line this store wrote into a thread, with the events it was the first to record. */
export type PhaseLine = {
  phaseId: string;
  threadId: string;
  commit: string;
  events: readonly string[];
  kind: NoteKind;
  text?: string;
};
type Retirements = readonly Pick<PhasePlan["waiting"][number], "target" | "retire">[];

const holdList = z.array(z.strictObject({ service: z.string().min(1), stopId: z.string().min(1) }));
const stopList = z.array(PhaseStopSchema);
const closingCount = z.object({
  green: z.int().nonnegative(),
  taking: z.int().nonnegative(),
  notRead: z.int().nonnegative(),
  noRun: z.int().nonnegative(),
  readAt: z.iso.datetime(),
});
/** What a rollout's last proved read counted when its phase closed. */
export type ClosingCount = z.infer<typeof closingCount>;
const closedStates = ["done", "ended", "superseded"] as const;
const closedState = (state: State) => closedStates.find((closed) => closed === state);
const live = "('not-approved', 'active', 'paused')";
const settlementBlockingStates: readonly State[] = ["not-approved", "active", "paused", "finished"];
const awayLimit = 30 * 60_000;
const absenceRecord = z.object({
  lastSeen: z.number(),
  inFlight: z.number(),
  kind: z.enum(["closed", "asleep", "away"]),
});
const waitState = z.strictObject({
  seen: z.record(z.string(), z.number()),
  clocks: z.record(
    z.string(),
    z.strictObject({
      start: z.number(),
      ms: z.number().positive(),
    }),
  ),
});

function deliverBoundTo({ argv, bindings }: PhaseIntent, repo: string) {
  const [command, verb, workflow, repoFlag, destination, refFlag, ref] = argv;
  const bound = bindings.filter(({ name }) => name === "repo");
  const value = bound[0]?.value;
  return (
    argv.length === 7 &&
    command === "workflow" &&
    verb === "run" &&
    workflow === SYNC_TEMPLATE_WORKFLOW &&
    (repoFlag === "-R" || repoFlag === "--repo") &&
    destination?.toLowerCase() === repo.toLowerCase() &&
    refFlag === "--ref" &&
    !!ref &&
    !ref.startsWith("-") &&
    bound.length === 1 &&
    typeof value === "string" &&
    value.toLowerCase() === repo.toLowerCase()
  );
}

function storedStops(json: string): PhaseStop[] {
  return stopList.parse(JSON.parse(json)).map(({ url, ...stop }) => {
    if (stop.code === "step-limit") {
      const { number, fact, ...limit } = stop;
      return {
        ...limit,
        ...(number === undefined ? {} : { number }),
        ...(fact ? { fact } : {}),
        ...(url ? { url } : {}),
      };
    }
    return { ...stop, ...(url ? { url } : {}) };
  });
}

export function phaseReservation(db: DatabaseSync, repo: string, enabled: boolean, except = "") {
  return db
    .prepare(`
    SELECT p.id, p.thread_id AS threadId, t.state, p.commit_sha AS "commit"
    FROM phase_targets t JOIN phases p ON p.id = t.phase_id
    WHERE t.fork = ? AND p.id != ? AND (
      t.state IN ('sending', 'sent', 'unknown') OR (? AND t.state = 'pending' AND p.state IN ${live})
    ) ORDER BY t.state = 'pending', p.rowid DESC LIMIT 1
  `)
    .get(repo.toLowerCase(), except, Number(enabled)) as
    | { id: string; threadId: string; state: LedgerState; commit: string }
    | undefined;
}

function latestPhase(db: DatabaseSync, threadId: string) {
  return db
    .prepare(`
    SELECT id, state FROM phases WHERE thread_id = ? AND state != 'void' ORDER BY rowid DESC LIMIT 1
  `)
    .get(threadId) as Pick<PhaseRow, "id" | "state"> | undefined;
}

export function phaseBlocksSettlement(db: DatabaseSync, threadId: string, enabled: boolean) {
  if (!enabled) return false;
  const phase = latestPhase(db, threadId);
  return !!phase && settlementBlockingStates.includes(phase.state);
}

/** A refusal whose code tells the window what became of the card. */
export class PhaseRefused extends Error {
  constructor(
    readonly code: "phase_void" | "phase_changed",
    message: string,
  ) {
    super(message);
  }
}

export class PhaseStore {
  private readFloor = -Infinity;
  private suspendedAt: number | undefined;
  private quitting = false;
  private readonly quitPaused = new Set<string>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly journal: Journal,
    readonly enabled: boolean,
    private readonly redact: ToolOutputRedactor["value"] = journalOutputRedactor.value,
    readonly now = Date.now,
    private readonly onNote?: (line: PhaseLine) => void,
  ) {
    journal.transactCards((emit) => {
      db.exec("UPDATE phase_targets SET state = 'unknown' WHERE state = 'sending'");
      const settled = new Set(
        journal
          .list()
          .filter(({ status }) => status === "Settled")
          .map(({ id }) => id),
      );
      for (const row of this.rows()) {
        if (!journal.hasThread(row.thread_id)) this.deleteThread(row.thread_id);
        else if (
          enabled &&
          settled.has(row.thread_id) &&
          settlementBlockingStates.includes(row.state)
        ) {
          this.setState(row.id, "ended");
          this.emit(emit, this.card(row), "end", "SPI Code");
        }
      }
    });
    if (enabled) this.returned("closed", now(), true);
  }

  private rows(): PhaseRow[] {
    return this.db.prepare("SELECT * FROM phases ORDER BY rowid").all() as PhaseRow[];
  }

  private row(id: string): PhaseRow | undefined {
    return this.db.prepare("SELECT * FROM phases WHERE id = ?").get(id) as PhaseRow | undefined;
  }

  private targets(id: string): TargetRow[] {
    return this.db
      .prepare("SELECT * FROM phase_targets WHERE phase_id = ? ORDER BY rowid")
      .all(id) as TargetRow[];
  }

  private card(row: PhaseRow): PhaseStartCard {
    const card = PhaseStartCardSchema.parse(JSON.parse(row.card_json));
    if (card.id !== row.id || card.threadId !== row.thread_id || card.commit.sha !== row.commit_sha)
      throw new Error("Rollout phase bindings do not match their stored card.");
    return card;
  }

  get(id: string) {
    const row = this.row(id);
    return row && this.card(row);
  }

  latest(threadId: string) {
    return latestPhase(this.db, threadId)?.id;
  }

  latestForCommit(sha: string) {
    return this.rows()
      .filter((row) => row.commit_sha === sha && row.state !== "void")
      .at(-1)?.id;
  }

  approvedForCommit(sha: string) {
    return this.rows().some((row) => row.commit_sha === sha && row.approved_at !== null);
  }

  livePhases() {
    const rows = this.db
      .prepare(`
      SELECT p.id, p.thread_id FROM phases p
      WHERE p.state IN ('not-approved', 'active', 'paused', 'finished') AND p.rowid = (
        SELECT MAX(q.rowid) FROM phases q WHERE q.thread_id = p.thread_id AND q.state != 'void'
      )
    `)
      .all() as Pick<PhaseRow, "id" | "thread_id">[];
    return rows.filter(({ thread_id }) => this.journal.hasThread(thread_id));
  }

  otherRollout(commit: string): false | { commit: string } {
    const row = this.sender(commit);
    return row ? { commit: String(row.commit_sha) } : false;
  }

  read(id: string):
    | (StartedRolloutPhase & {
        id: string;
        authorization?: { by: string; at: number };
        supersededBy?: string;
        closed?: {
          state: (typeof closedStates)[number];
          count: ClosingCount | "not read" | "not recorded";
        };
      })
    | undefined {
    const row = this.row(id);
    if (!row) return;
    const card = this.card(row);
    const ledger: Record<string, PhaseLedgerEntry> = Object.create(null);
    const targets = this.targets(id);
    if (
      targets.length !== card.targets.length ||
      card.targets.some(
        (target, i) =>
          target.service !== targets[i]?.service || target.repo.toLowerCase() !== targets[i]?.fork,
      )
    )
      throw new Error("Rollout target ledger does not match its stored card.");
    for (const target of targets) {
      const { state, intent_json, service } = target;
      if (state === "unknown" || state === "sending") {
        const intent = PhaseIntentSchema.parse(JSON.parse(intent_json ?? "null"));
        const url = intent.receipt?.runUrl;
        ledger[service] = {
          state: "unknown",
          sentAt: new Date(intent.intentAt).toISOString(),
          ...(url ? { url } : {}),
        };
      } else
        ledger[service] =
          state === "left-out" && target.retirement_json
            ? { state, reason: PhaseRetirementSchema.parse(JSON.parse(target.retirement_json)) }
            : { state };
    }
    const closed = closedState(row.state);
    return {
      ...card,
      ledger,
      state: row.state === "done" ? "finished" : row.state === "void" ? "ended" : row.state,
      ...(row.approved_at !== null && row.approved_by !== null
        ? { authorization: { by: row.approved_by, at: row.approved_at } }
        : {}),
      ...(row.newer ? { newer: row.newer } : {}),
      ...(row.superseded_by ? { supersededBy: row.superseded_by } : {}),
      ...(closed ? { closed: { state: closed, count: this.closingCount(id) } } : {}),
      held: holdList.parse(JSON.parse(row.held_json)),
      stops: storedStops(row.stops_json),
    };
  }

  private closingCount(id: string) {
    const stored = this.noteData(id, "closing-count");
    if (stored === null) return "not read";
    return closingCount.safeParse(stored).data ?? "not recorded";
  }

  /** Every fork a phase of this rollout's thread named, whatever became of the phase. */
  named(id: string): ReadonlySet<string> {
    const rows = this.db
      .prepare(`
      SELECT service FROM phase_targets WHERE phase_id IN (
        SELECT q.id FROM phases p JOIN phases q ON q.thread_id = p.thread_id WHERE p.id = ?
      )
    `)
      .all(id);
    return new Set(rows.map(({ service }) => String(service)));
  }

  reservation(repo: string) {
    return phaseReservation(this.db, repo, this.enabled);
  }

  readStored(raw: z.infer<typeof PhaseReadSchema>) {
    this.requireEnabled();
    const input = PhaseReadSchema.parse(raw);
    const row = this.owned(input, true);
    const view = this.read(row.id);
    if (!view) throw new Error("Unknown phase in this thread.");
    const card = this.card(row);
    return PhaseReadResultSchema.parse({
      ...input,
      phase: {
        card,
        state: row.state,
        authorization: view.authorization,
        targets: card.targets.map((target) => {
          const { repo, service } = target;
          const entry = this.attempt(row.id, service);
          if (!entry) throw new Error("Rollout target ledger does not match its stored card.");
          const outcome = entry.outcome || undefined;
          const intent = entry.intent || undefined;
          const ledger = view.ledger[service];
          return {
            repo,
            service,
            state: entry.state,
            reason: outcome?.reason ?? (ledger?.state === "left-out" ? ledger.reason : undefined),
            url:
              outcome?.runUrl ??
              intent?.receipt?.runUrl ??
              ("number" in target ? githubUrl(repo, `/pull/${target.number}`) : undefined),
          };
        }),
        held: view.held,
        stops: view.stops,
        supersededBy: view.supersededBy,
      },
    });
  }

  private available(threadId: string, id: string, draft: PhaseDraft) {
    const leftOut = [...(draft.leftOut ?? [])];
    const targets = draft.targets.filter(({ repo, service }) => {
      const single = liveSingleCard(this.db, repo);
      const phase = phaseReservation(this.db, repo, this.enabled, id);
      const holder = single ?? phase;
      if (!holder) return true;
      const cardName =
        single?.tool === "sync_template"
          ? "Sync Template"
          : single?.tool === "merge_pr"
            ? "Merge"
            : "single-fork";
      leftOut.push({
        repo,
        service,
        cardId: holder.id,
        reason:
          "commit" in holder
            ? `Rollout ${holder.commit.slice(0, 7)} holds this fork.`
            : `A ${cardName} card is open in ${holder.threadId === threadId ? "this" : "another"} thread.`,
      });
      return false;
    });
    if (!targets.length) return { leftOut };
    const card = PhaseStartCardSchema.parse({
      ...draft,
      id,
      threadId,
      targets,
      leftOut,
      ...(draft.kind === "merge" ? { confirmation: `merge ${targets.length}` } : {}),
    });
    this.requireSafe(card);
    return { card, leftOut };
  }

  raise(threadId: string, draft: PhaseDraft, stops?: readonly PhaseStop[]): PhaseStartCard {
    this.requireEnabled();
    return this.journal.transactCards((emit) => {
      this.requireThread(threadId, draft.commit.sha);
      const latest = this.rows().filter(({ commit_sha }) => commit_sha === draft.commit.sha);
      if (
        latest.some(
          ({ state }) => state === "not-approved" || state === "active" || state === "paused",
        )
      )
        throw new Error("This rollout already has a live phase.");
      if (
        latest.some(
          (row) =>
            row.thread_id === threadId && ["done", "ended", "superseded"].includes(row.state),
        )
      )
        throw new Error("This rollout thread has already ended.");
      const id = randomUUID();
      const { card, leftOut } = this.available(threadId, id, draft);
      if (!card)
        throw new Error(
          leftOut
            .map(
              (entry) =>
                `${entry.service}: ${entry.reason}${entry.cardId ? ` (${entry.cardId})` : ""}`,
            )
            .join(" ") || "No proved targets for this phase.",
        );
      const previous = latest.filter(({ state }) => state !== "void").at(-1);
      const held = previous ? holdList.parse(JSON.parse(previous.held_json)) : [];
      const known = stops ?? (previous ? storedStops(previous.stops_json) : []);
      this.db
        .prepare(`
        INSERT INTO phases (id, thread_id, commit_sha, state, card_json, held_json, stops_json, last_seen_at)
        VALUES (?, ?, ?, 'not-approved', ?, ?, ?, ?)
      `)
        .run(
          id,
          threadId,
          card.commit.sha,
          JSON.stringify(card),
          JSON.stringify(
            held.filter((h) =>
              known.some((stop) => stop.id === h.stopId && stop.service === h.service),
            ),
          ),
          JSON.stringify(known.filter((stop) => stop.code !== "step-limit")),
          this.now(),
        );
      const insert = this.db.prepare(
        "INSERT INTO phase_targets (phase_id, service, fork) VALUES (?, ?, ?)",
      );
      for (const { service, repo } of card.targets) insert.run(id, service, repo.toLowerCase());
      this.emit(emit, card, "raised", "SPI Code");
      return card;
    });
  }

  decide(
    raw: PhaseDecision,
    draft: PhaseDraft | null | undefined,
    by: string,
    revision?: string | null,
  ): PhaseStartCard {
    this.requireEnabled();
    const input = PhaseDecisionSchema.parse(raw);
    const card = this.journal.transactCards((emit) => {
      const row = this.owned(input);
      const card = this.card(row);
      if (row.state !== "not-approved")
        throw new Error("This phase is no longer awaiting approval.");
      const phrase = card.kind === "merge" ? card.confirmation : "";
      if (input.confirmation !== phrase)
        throw new Error(
          phrase ? `Type ${phrase} to confirm.` : "Start delivery is approved by a click.",
        );
      if (draft === undefined) throw new Error("GitHub was not read. Try again after a read.");
      const fresh = draft && this.available(card.threadId, card.id, draft).card;
      if (!fresh || JSON.stringify(fresh) !== JSON.stringify(card)) {
        this.setState(row.id, "void");
        this.emit(emit, card, "invalidated", "SPI Code");
        return;
      }
      if (revision === null) throw new Error("GitHub was not read. Try again after a read.");
      if (revision !== undefined && input.revision !== revision)
        throw new PhaseRefused(
          "phase_changed",
          "Not approved. What this card covers changed since it was drawn.",
        );
      this.requireSender(row);
      const at = this.now();
      this.db
        .prepare(`
        UPDATE phases SET state = 'active', approved_by = ?, approved_at = ?, last_seen_at = ? WHERE id = ?
      `)
        .run(by, at, at, row.id);
      this.emit(emit, card, "approved", by);
      if (card.kind === "merge")
        emit({
          type: "thread.note",
          threadId: card.threadId,
          kind: "progress",
          text: `Start merging approved by you: ${card.targets.length} pull request${card.targets.length === 1 ? "" : "s"}.`,
        });
      return card;
    });
    if (!card)
      throw new PhaseRefused(
        "phase_void",
        "The rollout's targets changed. Raise a new start card.",
      );
    return card;
  }

  operate(
    action: OperatorAction,
    raw: PhaseOperatorInput,
    by: string,
    stops: readonly PhaseStop[] = [],
    newer?: string,
    retirements: Retirements = [],
    limit?: PhaseStepLimit,
    closing?: ClosingCount,
  ) {
    this.requireEnabled();
    const input = action === "hold" ? PhaseHoldSchema.parse(raw) : PhaseOperatorSchema.parse(raw);
    this.journal.transactCards((emit) => {
      const row = this.owned(input);
      const card = this.card(row);
      if (row.state === "void" || closedState(row.state))
        throw new Error("This rollout phase is closed.");
      let note: string | undefined;
      switch (action) {
        case "declined":
          if (row.state !== "not-approved") throw new Error("Only a start card can be declined.");
          this.setState(row.id, "void");
          break;
        case "pause":
          if (row.state !== "active") throw new Error("This phase is not sending.");
          this.setState(row.id, "paused");
          this.writeData(row.id, "app-pause", null);
          break;
        case "resume":
          if (row.state !== "paused") throw new Error("This phase is not paused.");
          if (this.reopenedAt(row.id)) throw new Error("Read GitHub before resuming the rollout.");
          if (newer && row.commit_sha !== newer && row.newer !== "finish-first")
            throw new Error(
              "A newer template commit is waiting. Decide the newer commit card first.",
            );
          if (
            stops.length ||
            storedStops(row.stops_json).some(
              (stop) =>
                !holdList.parse(JSON.parse(row.held_json)).some(({ stopId }) => stopId === stop.id),
            )
          )
            throw new Error("The rollout still has a stop.");
          this.requireSender(row);
          this.setState(row.id, "active");
          this.writeData(row.id, "app-pause", null);
          break;
        case "hold": {
          const stop = "stopId" in input && stops.find(({ id }) => id === input.stopId);
          if (!stop || stop.code === "local-refusal" || row.state === "not-approved")
            throw new Error("This stop is no longer offered.");
          const held = holdList.parse(JSON.parse(row.held_json));
          if (held.some(({ stopId }) => stopId === stop.id))
            throw new Error("This stop is already held.");
          this.db
            .prepare("UPDATE phases SET held_json = ? WHERE id = ?")
            .run(JSON.stringify([...held, { service: stop.service, stopId: stop.id }]), row.id);
          this.retireTargets(row.id, [
            ...retirements,
            {
              target: { service: stop.service, repo: stop.repo },
              retire: { code: "held", forks: [stop.service] },
            },
          ]);
          const after = retirements
            .filter(
              ({ target, retire }) =>
                target.service !== stop.service &&
                retire?.code === "held" &&
                retire.forks.includes(stop.service),
            )
            .map(({ target }) => target.service);
          note = `${stop.service} held by you. Carrying on with the others.${after.length ? ` ${after.join(", ")} ${after.length === 1 ? "waits" : "wait"} for ${stop.service}.` : ""}`;
          break;
        }
        case "supersede":
          if (!newer || newer === row.commit_sha)
            throw new Error("A newer rollout has not been proved.");
          this.db.prepare("UPDATE phases SET superseded_by = ? WHERE id = ?").run(newer, row.id);
          this.setState(row.id, "superseded", closing);
          break;
        case "finish-first":
          if (
            !newer ||
            row.newer ||
            card.kind !== "merge" ||
            row.approved_at === null ||
            (row.state !== "active" && row.state !== "paused")
          )
            throw new Error("Finish first is no longer offered.");
          this.requireSender(row);
          this.db.prepare("UPDATE phases SET newer = 'finish-first' WHERE id = ?").run(row.id);
          this.setState(row.id, "active");
          this.writeData(row.id, "app-pause", null);
          note = `Finishing ${card.commit.label} first, chosen by you. Only the merges you started go on. Nothing more is delivered. ${newer.slice(0, 7)} waits.`;
          break;
        case "keep-waiting": {
          const refusal = stops.find(
            ({ id, code }) => id === input.stopId && code === "local-refusal",
          );
          if (refusal) {
            this.updateStops(
              row.id,
              storedStops(row.stops_json).filter(({ id }) => id !== refusal.id),
            );
            note = `Keeping the wait for ${refusal.service}, chosen by you. The next read checks whether sending can go on.`;
            break;
          }
          if (!limit || limit.id !== input.stopId)
            throw new Error("This limit is no longer offered.");
          const state = this.waitState(row.id);
          const key = limit.id.slice(0, limit.id.lastIndexOf(":"));
          const clock = state.clocks[key];
          if (!clock || `${key}:${clock.start + clock.ms}` !== limit.id)
            throw new Error("This limit is no longer offered.");
          clock.start = this.now();
          this.saveWaitState(row.id, state);
          note = `Keeping the wait for ${limit.service}, chosen by you. The same time limit starts again.`;
          break;
        }
        case "read-again": {
          const stop = stops.find(({ id, code }) => id === input.stopId && code === "send-unknown");
          if (!stop || this.noteData(row.id, `read-again:${stop.id}`))
            throw new Error("Read again is no longer offered for this send.");
          this.writeData(row.id, `read-again:${stop.id}`, true);
          this.db
            .prepare(`
            UPDATE phase_targets SET state = 'unknown' WHERE fork = ? AND state = 'sending'
          `)
            .run(stop.repo.toLowerCase());
          note = `Reading GitHub again for ${stop.service}, chosen by you. This send is not repeated.`;
          break;
        }
        case "end":
          this.setState(row.id, "ended", closing);
          break;
      }
      this.emit(
        emit,
        card,
        action,
        by,
        action === "end"
          ? "Ended by you. Nothing more is sent. Open pull requests stay open on GitHub."
          : action === "supersede"
            ? `Superseded by ${newer?.slice(0, 7)}, chosen by you. Nothing more is sent.`
            : note,
      );
    });
  }

  private writeData(id: string, key: string, value: unknown) {
    this.db
      .prepare(`
      INSERT INTO phase_receipts (phase_id, event, data) VALUES (?, ?, ?)
      ON CONFLICT(phase_id, event) DO UPDATE SET data = excluded.data
    `)
      .run(id, key, JSON.stringify(value));
  }

  private waitState(id: string) {
    return waitState.parse(this.noteData(id, "wait-clocks") ?? { seen: {}, clocks: {} });
  }

  private saveWaitState(id: string, state: z.infer<typeof waitState>) {
    this.writeData(id, "wait-clocks", state);
  }

  limits(id: string, waits: readonly PhaseWait[]): PhaseStepLimit[] {
    const { clocks } = this.waitState(id);
    return waits.flatMap(({ id: key, since: _, ...wait }) => {
      const clock = clocks[key];
      if (!clock) return [];
      const deadline = clock.start + clock.ms;
      return [{ ...wait, id: `${key}:${deadline}`, deadline: new Date(deadline).toISOString() }];
    });
  }

  measureWaits(
    id: string,
    waits: readonly PhaseWait[],
    read: ReadonlyMap<string, number>,
    measured: ReadonlyMap<string, number>,
    at: number,
    scheduledRead: ReadonlySet<string> = new Set(),
  ) {
    const phase = this.read(id);
    if (!phase?.authorization || (phase.state !== "active" && phase.state !== "paused")) return;
    const approvedAt = phase.authorization.at;
    const state = this.waitState(id);
    for (const [repo, seen] of read) state.seen[repo] = Math.max(seen, state.seen[repo] ?? 0);
    state.clocks = Object.fromEntries([
      ...Object.entries(state.clocks).filter(([key]) => {
        const repo = key.slice(0, key.indexOf(":"));
        return !(key.includes(":sync:scheduled:") ? scheduledRead : read).has(repo);
      }),
      ...waits.map((wait) => {
        const since = Date.parse(wait.since ?? "");
        const start =
          wait.step === "read"
            ? (state.seen[wait.repo] ?? approvedAt)
            : Number.isFinite(since)
              ? Math.min(at, since)
              : at;
        return [
          wait.id,
          state.clocks[wait.id] ?? {
            start,
            ms: measured.get(wait.id) ?? 60 * 60_000,
          },
        ] as const;
      }),
    ]);
    this.saveWaitState(id, state);
  }

  bindingWait(
    id: string,
    target: { service: string; repo: string },
    wait?: { fact: string; ms: number },
  ) {
    const key = `${target.repo}:binding:live`;
    const state = this.waitState(id);
    if (wait) state.clocks[key] ??= { start: this.now(), ms: wait.ms };
    else if (!state.clocks[key]) return;
    else delete state.clocks[key];
    this.saveWaitState(id, state);
    this.writeData(id, key, wait ? this.safeValue({ fact: wait.fact }) : null);
  }

  bindingFact(id: string, key: string) {
    return z.object({ fact: z.string() }).nullable().optional().parse(this.noteData(id, key))?.fact;
  }

  updateStops(id: string, stops: readonly PhaseStop[]) {
    const row = this.row(id);
    if (!row) throw new Error("Unknown rollout phase.");
    const held = holdList.parse(JSON.parse(row.held_json));
    const keep = held.filter(
      (h) => !h.stopId.includes(":unknown:") || stops.some((stop) => stop.id === h.stopId),
    );
    this.db
      .prepare("UPDATE phases SET stops_json = ?, held_json = ? WHERE id = ?")
      .run(
        JSON.stringify(stopList.parse(stops.filter((stop) => stop.code !== "step-limit"))),
        JSON.stringify(keep),
        id,
      );
  }

  markSeen(): void {
    if (!this.enabled || this.suspendedAt !== undefined) return;
    const now = this.now();
    this.pauseIfAway(now);
    this.db
      .prepare(`UPDATE phases SET last_seen_at = ? WHERE state IN ${live} OR state = 'finished'`)
      .run(now);
  }

  pauseIfAway(now = this.now()): boolean {
    return this.returned("away", now);
  }

  power(asleep: boolean) {
    if (!this.enabled) return;
    if (asleep) this.suspendedAt ??= this.now();
    else {
      const start = this.suspendedAt;
      this.suspendedAt = undefined;
      this.returned("asleep", this.now(), true, start);
    }
  }

  readAfterReturn(readAt: number) {
    return this.suspendedAt === undefined && readAt >= this.readFloor;
  }

  isQuitting() {
    return this.quitting;
  }

  returning(id: string | undefined) {
    return this.suspendedAt !== undefined || (id !== undefined && !!this.reopenedAt(id));
  }

  private returned(
    kind: z.infer<typeof absenceRecord>["kind"],
    at: number,
    force = false,
    suspendedAt?: number,
  ) {
    if (!this.enabled || this.suspendedAt !== undefined) return false;
    const ids = new Set(this.livePhases().map(({ id }) => id));
    const rows = this.rows().filter(
      (row) => ids.has(row.id) && (force || at - row.last_seen_at > awayLimit),
    );
    if (!rows.length) return false;
    this.readFloor = Math.max(this.readFloor, at);
    return this.journal.transactCards((emit) => {
      for (const row of rows) {
        const lastSeen = this.reopenedAt(row.id)?.lastSeen ?? suspendedAt ?? row.last_seen_at;
        this.writeData(row.id, "return-pending", {
          lastSeen,
          kind,
          inFlight: this.targets(row.id).filter(({ state }) =>
            ["sending", "sent", "unknown"].includes(state),
          ).length,
        });
        if (
          at - lastSeen > awayLimit ||
          (kind === "closed" && this.appPause(row.id)?.reason === "quit")
        )
          this.pauseForReturn(row.id, kind, emit);
      }
      this.db
        .prepare(`UPDATE phases SET last_seen_at = ? WHERE state IN ${live} OR state = 'finished'`)
        .run(at);
      return true;
    });
  }

  private pauseForReturn(
    id: string,
    reason: z.infer<typeof absenceRecord>["kind"] | "quit",
    emit: Emit,
  ) {
    const row = this.row(id);
    if (!row) return;
    const active = row.state === "active";
    if (
      !active &&
      !(row.state === "paused" && reason !== "quit" && this.appPause(id)?.reason === "quit")
    )
      return;
    if (active) this.setState(id, "paused");
    const reopened = this.reopenedAt(id);
    this.writeData(id, "app-pause", {
      reason,
      ...(reopened ? { ms: this.now() - reopened.lastSeen } : {}),
    });
    if (!active) return;
    emit(
      {
        type: "phase.changed",
        phaseId: id,
        threadId: row.thread_id,
        action: "pause",
        by: "SPI Code",
      },
      reason === "quit" ? "SPI Code paused the rollout for quit. Nothing more is sent." : undefined,
    );
  }

  /** The line is already durable, so nothing that hears of it may fail the read or send that wrote it. */
  private tell(line: PhaseLine) {
    try {
      this.onNote?.(line);
    } catch (error) {
      console.error("Could not tell a rollout line.", error);
    }
  }

  note(
    id: string,
    event: string | readonly string[],
    text: string | ((fresh: readonly string[]) => string),
    kind: NoteKind = "progress",
    data?: object,
  ): void {
    if (!this.enabled || event.length === 0) return;
    const written = this.journal.transactCards((emit) => {
      const card = this.get(id);
      if (!card || !this.journal.hasThread(card.threadId)) return;
      const keys = typeof event === "string" ? [event] : event;
      const seen = new Set(
        keys.filter(
          (key) =>
            this.onNote && /^(?:stop|newer):/u.test(key) && this.threadNoted(card.threadId, key),
        ),
      );
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO phase_receipts (phase_id, event, data) VALUES (?, ?, ?)",
      );
      const json = data ? JSON.stringify(this.safeValue(data)) : null;
      const fresh = keys.filter((key) => insert.run(id, key, json).changes);
      if (fresh.length) {
        const words = typeof text === "string" ? text : text(fresh);
        emit({ type: "thread.note", threadId: card.threadId, kind, text: words });
        return { card, words, events: fresh.filter((key) => !seen.has(key)) };
      }
    });
    if (written?.events.length)
      this.tell({
        phaseId: id,
        threadId: written.card.threadId,
        commit: written.card.commit.sha,
        events: written.events,
        kind,
        text: written.words,
      });
  }

  /** Whether any phase of this thread has recorded the event. */
  threadNoted(threadId: string, event: string): boolean {
    return !!this.db
      .prepare(`
      SELECT 1 FROM phase_receipts r JOIN phases p ON p.id = r.phase_id
      WHERE p.thread_id = ? AND r.event = ? LIMIT 1
    `)
      .get(threadId, event);
  }

  noteData(id: string, event: string): unknown {
    const data = this.db
      .prepare("SELECT data FROM phase_receipts WHERE phase_id = ? AND event = ?")
      .get(id, event)?.data;
    return typeof data === "string" ? JSON.parse(data) : undefined;
  }

  notedStops(id: string): string[] {
    return this.db
      .prepare(`
      SELECT json_extract(data, '$.service') AS service FROM phase_receipts
      WHERE phase_id = ? AND event GLOB 'stop:*' ORDER BY json_extract(data, '$.at'), event
    `)
      .all(id)
      .flatMap(({ service }) => (typeof service === "string" ? [service] : []));
  }

  reopenedAt(id: string) {
    const data = this.noteData(id, "return-pending");
    return data ? absenceRecord.parse(data) : undefined;
  }

  appPause(id: string) {
    return z
      .object({
        reason: z.enum(["closed", "away", "asleep", "quit"]),
        ms: z.number().optional(),
      })
      .nullish()
      .parse(this.noteData(id, "app-pause"));
  }

  pauseSending(): void {
    if (!this.enabled) return;
    this.quitting = true;
    this.journal.transactCards((emit) => {
      for (const row of this.rows()) {
        if (row.state !== "active" || !this.threadMatches(row.thread_id, row.commit_sha)) continue;
        this.pauseForReturn(row.id, "quit", emit);
        this.quitPaused.add(row.id);
      }
    });
  }

  cancelQuit() {
    this.journal.transactCards((emit) => {
      for (const row of this.rows()) {
        if (
          !this.quitPaused.has(row.id) ||
          row.state !== "paused" ||
          this.appPause(row.id)?.reason !== "quit"
        )
          continue;
        const reopened = this.reopenedAt(row.id);
        if (reopened) {
          this.writeData(row.id, "app-pause", {
            reason: reopened.kind,
            ms: this.now() - reopened.lastSeen,
          });
          continue;
        }
        this.setState(row.id, "active");
        this.writeData(row.id, "app-pause", null);
        this.emit(
          emit,
          this.card(row),
          "resume",
          "SPI Code",
          "SPI Code stayed open. The quit pause was lifted.",
        );
      }
    });
    this.quitPaused.clear();
    this.quitting = false;
  }

  completeReturn(id: string, needsResume: boolean) {
    this.journal.transactCards((emit) => {
      const reopened = this.reopenedAt(id);
      if (needsResume && reopened) this.pauseForReturn(id, reopened.kind, emit);
      this.writeData(id, "return-pending", null);
    });
  }

  rememberPullRequests(id: string, data: object) {
    this.writeData(id, "last-prs", data);
  }

  rememberSilence(id: string, event: `silence:${string}`, data: object | null) {
    this.writeData(id, event, data);
  }

  retireTargets(id: string, waiting: Retirements) {
    const state = this.row(id)?.state;
    if (state !== "active" && state !== "paused") return;
    const retire = this.db.prepare(`
      UPDATE phase_targets SET state = 'left-out', retirement_json = ?
      WHERE phase_id = ? AND service = ? AND fork = ? AND state = 'pending'
    `);
    for (const { target, retire: reason } of waiting) {
      if (reason)
        retire.run(
          JSON.stringify(PhaseRetirementSchema.parse(reason)),
          id,
          target.service,
          target.repo.toLowerCase(),
        );
    }
  }

  finish(id: string, done: boolean, closing?: ClosingCount, doneLine?: string): void {
    const closed = this.journal.transactCards((emit) => {
      const row = this.row(id);
      if (
        !row ||
        row.state === "void" ||
        closedState(row.state) ||
        (!done && row.state === "finished")
      )
        return;
      if (
        !done &&
        (row.state === "not-approved" || this.targets(id).some((t) => t.state === "sending"))
      )
        return;
      const card = this.card(row);
      const own =
        done &&
        doneLine !== undefined &&
        this.db
          .prepare(
            "INSERT OR IGNORE INTO phase_receipts (phase_id, event, data) VALUES (?, 'merge-done', '{}')",
          )
          .run(id).changes > 0;
      if (own) emit({ type: "thread.note", threadId: card.threadId, kind: "done", text: doneLine });
      this.setState(id, done ? "done" : "finished", closing);
      const text =
        done && (card.kind !== "merge" || this.noteData(id, "merge-done") === undefined)
          ? "Rollout done."
          : undefined;
      this.emit(emit, card, done ? "done" : "finished", "SPI Code", text);
      if (done) return { card, event: own ? "merge-done" : "done", text: own ? doneLine : text };
    });
    if (closed)
      this.tell({
        phaseId: id,
        threadId: closed.card.threadId,
        commit: closed.card.commit.sha,
        events: [closed.event],
        kind: "done",
        ...(closed.text ? { text: closed.text } : {}),
      });
  }

  blocksSettlement(threadId: string): boolean {
    return phaseBlocksSettlement(this.db, threadId, this.enabled);
  }

  closingThreads(): string[] {
    if (!this.enabled) return [];
    return this.db
      .prepare("SELECT DISTINCT thread_id FROM phases WHERE closing_receipt = 1")
      .all()
      .map(({ thread_id }) => String(thread_id))
      .filter((id) => !this.blocksSettlement(id));
  }

  closedThread(threadId: string): void {
    this.db.prepare("UPDATE phases SET closing_receipt = 0 WHERE thread_id = ?").run(threadId);
  }

  deleteThread(threadId: string): void {
    if (!this.db.isTransaction) throw new Error("Thread deletion needs a transaction.");
    for (const row of this.rows()) {
      if (row.thread_id === threadId && ["not-approved", "active", "paused"].includes(row.state))
        this.setState(row.id, "ended");
    }
    this.closedThread(threadId);
  }

  queued(id: string) {
    if (!this.enabled) return [];
    const row = this.row(id);
    if (row?.state !== "active" || !this.threadMatches(row.thread_id, row.commit_sha)) return [];
    const phase = this.read(id);
    return phase?.targets.filter(({ service }) => phase.ledger[service]?.state === "pending") ?? [];
  }

  recordIntent(id: string, service: string, input: PhaseIntent): void {
    this.requireEnabled();
    const intent = PhaseIntentSchema.parse(input);
    this.requireSafe(intent);
    this.journal.transactCards(() => {
      const phase = this.read(id);
      const card = this.get(id);
      const target = card?.targets.find((entry) => entry.service === service);
      const merge =
        card?.kind === "merge" && card.targets.find((entry) => entry.service === service);
      if (
        !card ||
        !target ||
        !phase?.authorization ||
        phase.state !== "active" ||
        !this.threadMatches(card.threadId, card.commit.sha) ||
        phase.ledger[service]?.state !== "pending" ||
        phase.held?.some((h) => h.service === service) ||
        phase.stops?.some(
          (stop) => !phase.held?.some((h) => h.stopId === stop.id && h.service === stop.service),
        ) ||
        phaseReservation(this.db, target.repo, this.enabled, id) ||
        liveSingleCard(this.db, target.repo) ||
        intent.receipt ||
        (merge
          ? intent.tool !== "merge_pr" ||
            intent.mergePr?.repo !== merge.repo ||
            intent.mergePr.number !== merge.number ||
            intent.mergePr.headSha !== merge.headSha ||
            JSON.stringify(intent.argv) !== JSON.stringify(mergeArgv(intent.mergePr))
          : intent.tool !== "sync_template" ||
            !!intent.mergePr ||
            !deliverBoundTo(intent, target.repo))
      )
        throw new Error("This phase cannot commit an intent for this target.");
      this.db
        .prepare(
          "UPDATE phase_targets SET state = 'sending', intent_json = ? WHERE phase_id = ? AND service = ?",
        )
        .run(JSON.stringify(intent), id, service);
    });
  }

  failBinding(id: string, service: string, reason: string): void {
    this.requireEnabled();
    this.journal.transactCards(() => {
      const phase = this.read(id);
      const card = this.get(id);
      if (
        !phase ||
        !card ||
        !this.threadMatches(card.threadId, phase.commit.sha) ||
        (phase.state !== "active" && !(phase.kind === "merge" && phase.state === "paused")) ||
        phase.ledger[service]?.state !== "pending"
      )
        throw new Error("This phase cannot fail a binding for this target.");
      const outcome = CardOutcomeSchema.parse(this.safeValue({ reason }));
      this.db
        .prepare(
          "UPDATE phase_targets SET state = 'failed', outcome_json = ? WHERE phase_id = ? AND service = ?",
        )
        .run(JSON.stringify(outcome), id, service);
    });
  }

  deliveryCharges(covered: (repo: string, intent: PhaseIntent) => boolean): string[] {
    return (
      this.db
        .prepare(`
        SELECT t.* FROM phase_targets t JOIN phases p ON p.id = t.phase_id
        WHERE json_extract(p.card_json, '$.kind') = 'deliver'
          AND t.state IN ('sending', 'sent', 'unknown', 'applied') AND t.intent_json IS NOT NULL
      `)
        .all() as TargetRow[]
    ).flatMap((row) => {
      const intent = PhaseIntentSchema.parse(JSON.parse(row.intent_json ?? "null"));
      return row.state === "applied" && covered(row.fork, intent) ? [] : [row.fork];
    });
  }

  mergeAttempts(commit?: string) {
    const rows = this.db
      .prepare(`
      SELECT t.* FROM phase_targets t JOIN phases p ON p.id = t.phase_id
      WHERE json_extract(p.card_json, '$.kind') = 'merge'
        AND (? IS NULL OR p.commit_sha = ? OR t.state IN ('sending', 'sent', 'unknown'))
        AND t.state IN ('sending', 'sent', 'unknown', 'applied') AND t.intent_json IS NOT NULL
    `)
      .all(commit ?? null, commit ?? null) as TargetRow[];
    return rows.map(({ phase_id: id, service, state, intent_json, outcome_json }) => ({
      id,
      service,
      state,
      intent: PhaseIntentSchema.parse(JSON.parse(intent_json ?? "null")),
      outcome: outcome_json ? CardOutcomeSchema.parse(JSON.parse(outcome_json)) : undefined,
    }));
  }

  unresolved() {
    return this.db
      .prepare(
        "SELECT phase_id AS phaseId, service FROM phase_targets WHERE state IN ('unknown', 'sent')",
      )
      .all() as { phaseId: string; service: string }[];
  }

  attempt(id: string, service: string) {
    const row = this.db
      .prepare("SELECT * FROM phase_targets WHERE phase_id = ? AND service = ?")
      .get(id, service) as TargetRow | undefined;
    return (
      row && {
        state: row.state,
        intent: row.intent_json ? PhaseIntentSchema.parse(JSON.parse(row.intent_json)) : null,
        outcome: row.outcome_json ? CardOutcomeSchema.parse(JSON.parse(row.outcome_json)) : null,
      }
    );
  }

  hasCommittedReads(): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM phase_targets WHERE state IN ('unknown', 'sent') LIMIT 1")
      .get();
  }

  recordLocalRefusal(id: string, service: string, reason: string) {
    return this.journal.transactCards(() => {
      const phase = this.read(id);
      const target = phase?.targets.find((entry) => entry.service === service);
      const attempt = this.attempt(id, service);
      if (phase?.kind !== "merge" || !target || attempt?.state !== "sending")
        throw new Error("This phase target cannot record a local merge refusal.");
      const stop = {
        service,
        repo: target.repo,
        code: "local-refusal" as const,
        reason,
        id: `local-refusal:${reason}`,
        at: new Date(this.now()).toISOString(),
      };
      this.requireSafe(stop);
      this.updateStops(id, [...(phase.stops ?? []), stop]);
      this.db
        .prepare(
          "UPDATE phase_targets SET state = 'pending', intent_json = NULL, outcome_json = NULL WHERE phase_id = ? AND service = ?",
        )
        .run(id, service);
      return stop;
    });
  }

  recordResult(id: string, service: string, { state, outcome, receipt }: Result): void {
    this.journal.transactCards(() => {
      const target = this.targets(id).find((row) => row.service === service);
      if (!target?.intent_json) throw new Error("This phase target has no committed intent.");
      const intent = PhaseIntentSchema.parse(JSON.parse(target.intent_json));
      const failedDelivery =
        target.state === "applied" && intent.tool === "sync_template" && state === "failed";
      if (
        (!failedDelivery && !["sending", "unknown", "sent"].includes(target.state)) ||
        (state === "sent" &&
          (target.state !== "sending" ||
            receipt?.exitCode !== 0 ||
            (intent.tool === "sync_template" &&
              (receipt.sendEndedAt === undefined || receipt.sendEndedAt < intent.intentAt))))
      )
        throw new Error("This phase target cannot record that result.");
      if (receipt && intent.receipt) throw new Error("This phase intent already has a receipt.");
      if (state === "failed" && !outcome?.reason) throw new Error("A failed send needs a reason.");
      const next = receipt
        ? PhaseIntentSchema.parse({ ...intent, receipt: this.safeValue(receipt) })
        : intent;
      this.db
        .prepare(`
        UPDATE phase_targets SET state = ?, intent_json = ?, outcome_json = ?
        WHERE phase_id = ? AND service = ?
      `)
        .run(
          state,
          JSON.stringify(next),
          outcome ? JSON.stringify(CardOutcomeSchema.parse(this.safeValue(outcome))) : null,
          id,
          service,
        );
    });
  }

  private requireEnabled(): void {
    if (!this.enabled) throw new Error("Rollout phases are disabled.");
  }

  private requireSafe(value: object): void {
    if (JSON.stringify(value) !== JSON.stringify(this.safeValue(value)))
      throw new Error("Rollout phase data contains credentials.");
  }

  private safeValue(value: object) {
    return this.redact(JSON.parse(JSON.stringify(value)));
  }

  threadMatches(threadId: string, sha: string, allowSettled = false): boolean {
    return this.journal
      .list()
      .some(
        ({ id, thread, status }) =>
          id === threadId &&
          thread.rollout === sha &&
          (allowSettled || status !== "Settled") &&
          status !== "Can't be read",
      );
  }

  private requireThread(threadId: string, sha: string, allowSettled = false): void {
    if (!this.threadMatches(threadId, sha, allowSettled))
      throw new Error("No open rollout for this phase in this thread.");
  }

  private owned(
    { threadId, phaseId }: z.infer<typeof PhaseReadSchema>,
    allowSettled = false,
  ): PhaseRow {
    const row = this.row(phaseId);
    if (!row || row.thread_id !== threadId || this.latest(threadId) !== phaseId)
      throw new Error("Unknown phase in this thread.");
    this.requireThread(threadId, row.commit_sha, allowSettled);
    return row;
  }

  private requireSender(row: PhaseRow): void {
    const other = this.sender(row.commit_sha, row.id);
    if (other) throw new Error(`Rollout ${String(other.commit_sha).slice(0, 7)} is sending.`);
  }

  private sender(commit: string, except?: string) {
    return this.db
      .prepare(`
      SELECT p.commit_sha FROM phases p WHERE
        (CASE WHEN ? IS NULL THEN p.commit_sha != ? ELSE p.id != ? END)
        AND (p.state = 'active' OR EXISTS (
        SELECT 1 FROM phase_targets t WHERE t.phase_id = p.id AND t.state = 'sending'
      )) LIMIT 1
    `)
      .get(except ?? null, commit, except ?? null);
  }

  private setState(id: string, state: State, closing?: ClosingCount): void {
    const closed = closedState(state);
    if (closed) this.writeData(id, "closing-count", closing ?? null);
    this.db
      .prepare(
        "UPDATE phases SET state = ?1, last_seen_at = ?2, closing_receipt = ?3, held_json = CASE WHEN ?1 = 'ended' THEN '[]' ELSE held_json END WHERE id = ?4",
      )
      .run(state, this.now(), Number(!!closed), id);
    if (state !== "paused" && state !== "active")
      this.db
        .prepare(
          "UPDATE phase_targets SET state = 'left-out' WHERE phase_id = ? AND state = 'pending'",
        )
        .run(id);
  }

  private emit(emit: Emit, card: PhaseStartCard, action: Action, by: string, note?: string): void {
    if (action === "pause" && !note) {
      const n = this.targets(card.id).filter((row) =>
        ["sending", "sent", "unknown"].includes(row.state),
      ).length;
      const merge = card.kind === "merge";
      const read = merge
        ? `${n} committed ${n === 1 ? "merge is" : "merges are"}`
        : `${n} already sent ${n === 1 ? "is" : "are"}`;
      const pausedBy =
        by === "SPI Code"
          ? "Paused after time away"
          : by === "Copilot"
            ? "Paused by Copilot"
            : "Paused by you";
      note = `${pausedBy}. Nothing more is sent.${n ? ` ${read} still read.` : ""}`;
    }
    if (card.kind === "merge" && action === "resume" && !note) note = "Resumed by you.";
    emit({ type: "phase.changed", phaseId: card.id, threadId: card.threadId, action, by }, note);
  }
}
