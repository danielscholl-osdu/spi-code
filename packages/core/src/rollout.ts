// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { JobDetail } from "./facts.js";
import { APP_VOICE, type Voice } from "./voice.js";
import { z } from "zod";

// The fleet rollout file in osdu-spi. Core reads `lanes` and `ordering`; other fields pass unread.
export const ROLLOUT_SCHEMA = 1;

// A fork that merges only once each fork it names has merged and its main run is green.
export interface OrderRule {
  service: string;
  after: readonly string[];
  reason?: string;
}

export interface Rollout {
  lanes?: number;
  ordering?: readonly OrderRule[];
  orderingUnread?: true;
}

export const rolloutSchema = z.strictObject({
  lanes: z.int().positive().optional(),
  orderingUnread: z.literal(true).optional(),
  ordering: z.array(z.strictObject({
    service: z.string(),
    after: z.array(z.string()),
    reason: z.string().optional(),
  })).readonly().optional(),
}).transform((value): Rollout => ({
  ...(value.lanes === undefined ? {} : { lanes: value.lanes }),
  ...(value.orderingUnread ? { orderingUnread: true as const } : {}),
  ...(value.ordering === undefined
    ? {}
    : {
        ordering: value.ordering.map((rule) => ({
          service: rule.service,
          after: rule.after,
          ...(rule.reason === undefined ? {} : { reason: rule.reason }),
        })),
      }),
}));

function orderingOf(raw: unknown, voice: Voice): { ordering?: OrderRule[]; warnings: string[] } {
  if (raw === undefined) return { warnings: [] };
  const rules = Array.isArray(raw) ? raw : [];
  const ordering: OrderRule[] = [];
  for (const r of rules) {
    const rule = (r ?? {}) as { service?: unknown; after?: unknown; reason?: unknown };
    if (
      typeof rule.service !== "string" ||
      !Array.isArray(rule.after) ||
      !rule.after.every((a) => typeof a === "string")
    )
      continue;
    ordering.push({
      service: rule.service,
      after: rule.after as string[],
      ...(typeof rule.reason === "string" ? { reason: rule.reason } : {}),
    });
  }
  const dropped = Array.isArray(raw) ? rules.length - ordering.length : 1;
  return {
    ordering,
    warnings:
      dropped > 0
        ? [
            `rollout file has ${dropped === 1 ? "an ordering rule" : `${dropped} ordering rules`} ${voice.name} cannot read`,
          ]
        : [],
  };
}

export interface ParsedRollout {
  rollout?: Rollout;
  warnings: string[];
}

export function parseRollout(text: string, voice: Voice = APP_VOICE): ParsedRollout {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { warnings: [`rollout file is not JSON: ${(err as Error).message}`] };
  }
  const doc = (raw ?? {}) as { schema?: unknown; lanes?: unknown; ordering?: unknown };
  if (doc.schema !== ROLLOUT_SCHEMA) {
    return {
      warnings: [
        `rollout file has schema ${JSON.stringify(doc.schema)}, ${voice.name} reads ${ROLLOUT_SCHEMA}; fleet buttons unpaced`,
      ],
    };
  }
  const order = orderingOf(doc.ordering, voice);
  const ordering = {
    ...(order.ordering?.length ? { ordering: order.ordering } : {}),
    ...(order.warnings.length ? { orderingUnread: true as const } : {}),
  };
  if (doc.lanes === undefined) return { rollout: { ...ordering }, warnings: order.warnings };
  if (typeof doc.lanes !== "number" || !Number.isSafeInteger(doc.lanes) || doc.lanes < 1) {
    return {
      rollout: { ...ordering },
      warnings: [
        `rollout file has lanes ${JSON.stringify(doc.lanes)}, not a positive whole number; fleet buttons unpaced`,
        ...order.warnings,
      ],
    };
  }
  return { rollout: { lanes: doc.lanes, ...ordering }, warnings: order.warnings };
}

// The annotation title validate.yml gives its shared-environment timeouts.
export const ENVIRONMENT_TITLE = "Environment";

// What to do about a failed run: an environment failure is re-run once, anything else stops the line.
export interface Judgement {
  class: "environment" | "real";
  response: "rerun-failed" | "stop";
  // The first Environment annotation's message.
  cause?: string;
  note?: string;
}

// A run is environment-class when any failed job carries a failure-level annotation titled
// Environment; undefined until every failed job's annotations are read.
export function judgeRun(jobs: readonly (JobDetail | undefined)[]): Judgement | undefined {
  if (jobs.length === 0 || jobs.some((j) => j?.environment === undefined)) return undefined;
  const messages = jobs.flatMap((j) => j?.environment ?? []);
  if (messages.length === 0) return { class: "real", response: "stop" };
  const cause = messages[0];
  const attempt = Math.max(...jobs.map((j) => j?.attempt ?? 1));
  if (attempt > 1) return { class: "real", response: "stop", cause, note: "already rerun once" };
  return { class: "environment", response: "rerun-failed", cause };
}

// The judgement that frames an item folding several runs: any real failure stops the line.
export function governing(judgements: readonly (Judgement | undefined)[]): Judgement | undefined {
  const found = judgements.filter((j): j is Judgement => !!j);
  return found.find((j) => j.response === "stop") ?? found[0];
}
