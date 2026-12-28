// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  carriesTemplateTarget,
  forkFacts,
  nextFire,
  type PhasePlan,
  toCrons,
} from "@spi-code/core";
import { z } from "zod";
import { type PhaseEvidence, phaseCrons } from "./phase-evidence.js";
import type { PhaseStore } from "./phase-store.js";

type Phase = NonNullable<ReturnType<PhaseStore["read"]>>;
type Read = NonNullable<PhaseEvidence>;

const MINUTE = 60_000;
const SILENT_MS = 10 * MINUTE;
const WARN_MS = 2 * 60 * MINUTE;
/** The most one tick can add, so time the computer slept never counts as time without a read. */
const TICK_MS = MINUTE;

const READ = "silence:read";
const lastRead = z.object({
  at: z.number(),
  blocked: z.string().optional(),
  /** The newest read seen, whatever it lacked. */
  seen: z.number(),
  missing: z.record(
    z.string(),
    z.object({
      since: z.number(),
      service: z.string(),
      what: z.string().optional(),
      blocks: z.boolean(),
    }),
  ),
});
const sendSilence = z.object({ since: z.number() }).nullish();

export const clockAt = (at: number, evidence?: PhaseEvidence) =>
  new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    ...(evidence ? { timeZone: evidence.source.context.timeZone } : {}),
  }).format(at);

/** One event per approved pull request head on the commit, so a rebuilt head approved again is told again. */
export function approvedHeads(evidence: Read, { commit }: Pick<Phase, "commit">): string[] {
  const proof = evidence.model?.phaseEvidence;
  if (!proof) return [];
  return (evidence.model?.forks ?? []).flatMap(({ service, phaseEvidence: fork }) => {
    const pr = fork?.prsRead && fork.pr;
    return pr &&
      pr.reviewDecision === "APPROVED" &&
      carriesTemplateTarget({ ...proof, target: commit }, pr.headMarker)
      ? [`approved:${service}:${pr.number}:${pr.headSha}`]
      : [];
  });
}

/** Two hours before the scheduled sync, what it would find: only what this read proved. */
export function noteSyncWarning(phases: PhaseStore, evidence: Read, phase: Phase, plan: PhasePlan) {
  const { model } = evidence;
  const threadId = phases.get(phase.id)?.threadId;
  if (!phase.authorization || !model || !threadId || plan.word === "done") return;
  const crons = phaseCrons(evidence, phase.targets);
  const parsed = toCrons(crons);
  if (!crons?.length || parsed.length !== crons.length) return;
  const slot = nextFire(parsed, evidence.now);
  if (slot === undefined || slot - +evidence.now > WARN_MS) return;
  const event = `sync-soon:${new Date(slot).toISOString()}`;
  if (phases.threadNoted(threadId, event)) return;
  const { approved } = plan.counts;
  const without = model.forks.filter((fork) => {
    const { member, data, pr, on } = forkFacts(fork, model, phase);
    return member === "in" && data?.prsRead && !pr && !on;
  }).length;
  const found = [
    approved && `${approved} approved pull request${approved === 1 ? " is" : "s are"} not merged`,
    without && `${without} fork${without === 1 ? " has" : "s have"} no pull request`,
  ].filter(Boolean);
  if (!found.length) return;
  const at = clockAt(slot, evidence);
  phases.note(
    phase.id,
    event,
    `${found.join(" and ")}. The scheduled sync runs at ${at}${
      approved ? " and rebuilds every open template pull request, which dismisses its approval" : ""
    }.`,
    "receipt",
  );
}

/** Records the last read a phase could act on, why the newest one could not be, and which reads it lacked. */
export function rememberRead(
  phases: PhaseStore,
  evidence: PhaseEvidence,
  phase: Phase,
  { missingReads }: PhasePlan,
  blocked: string | undefined,
) {
  if (!phases.enabled || !phase.authorization || !evidence?.targetRead) return;
  const at = Date.parse(evidence.schedule.currentReadAt ?? evidence.source.facts.sweep?.at ?? "");
  if (!Number.isFinite(at)) return;
  const known = lastRead.safeParse(phases.noteData(phase.id, READ)).data;
  if (known && at < known.seen) return;
  const missing = Object.fromEntries(
    missingReads.map(({ id, ...read }) => [
      id,
      { ...read, since: known?.missing[id]?.since ?? at },
    ]),
  );
  phases.rememberSilence(phase.id, READ, {
    ...(blocked ? { at: known?.at ?? phase.authorization.at, blocked } : { at }),
    seen: at,
    missing,
  });
}

function missingWords(reads: readonly { service: string; what?: string | undefined }[]) {
  const names =
    reads.length === 1
      ? reads.map(({ service, what }) => (what ? `${service}'s ${what}` : service))
      : [...new Set(reads.map(({ service }) => service))];
  const one = names.length === 1;
  return `${names.join(", ")} ${one ? "has" : "have"} not been read for 10 minutes. The rollout waits until ${one ? "it is" : "they are"} read.`;
}

/** Tells each started rollout once when GitHub, or one read it waits on, stays unread for 10 minutes. */
export function phaseSilence(phases: PhaseStore) {
  const silent = new Map<string, { since: number; ms: number }>();
  let last = phases.now();
  return () => {
    if (!phases.enabled) return;
    const now = phases.now();
    const passed = Math.min(Math.max(0, now - last), TICK_MS);
    last = now;
    const watched = new Set<string>();
    const unreadFor = (key: string, since: number) => {
      watched.add(key);
      const known = silent.get(key);
      const ms = known?.since === since ? known.ms + passed : 0;
      silent.set(key, { since, ms });
      return ms >= SILENT_MS;
    };
    for (const { id } of phases.livePhases()) {
      const phase = phases.read(id);
      if (!phase?.authorization) continue;
      const known = lastRead.safeParse(phases.noteData(id, READ)).data;
      const since = known?.at ?? phase.authorization.at;
      const missing = Object.entries(known?.missing ?? {}).flatMap(([key, read]) =>
        unreadFor(`${id}:${key}`, read.since) && read.blocks
          ? [[`unread:${key}:${read.since}`, read] as const]
          : [],
      );
      phases.note(
        id,
        missing.map(([event]) => event),
        (fresh) =>
          missingWords(missing.flatMap(([event, read]) => (fresh.includes(event) ? [read] : []))),
        "receipt",
      );
      if (unreadFor(id, since) && !missing.length)
        phases.note(
          id,
          `unread:${since}`,
          `${
            known?.blocked
              ? `${known.blocked} for 10 minutes.`
              : `GitHub has not been read for 10 minutes.${known ? ` Last read ${clockAt(since)}.` : ""}`
          } Nothing is sent until it is read.`,
          "receipt",
        );
      for (const { service, repo } of phase.targets) {
        if (phase.state !== "active") break;
        const event = `silence:send:${service}` as const;
        const fact = phases.bindingFact(id, `${repo}:binding:live`);
        const record = sendSilence.safeParse(phases.noteData(id, event)).data;
        if (!fact || phase.ledger[service]?.state !== "pending") {
          if (record) phases.rememberSilence(id, event, null);
          continue;
        }
        if (!record) phases.rememberSilence(id, event, { since: now });
        const from = record?.since ?? now;
        if (unreadFor(`${id}:${service}:send`, from))
          phases.note(
            id,
            `unread:${service}:${from}`,
            `${service}'s send checks have not been read for 10 minutes. ${fact} It is not sent until they are.`,
            "receipt",
          );
      }
    }
    for (const key of silent.keys()) if (!watched.has(key)) silent.delete(key);
  };
}
