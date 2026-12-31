// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";

export const IdentifierSchema = z.string().min(1);
export const ObservedAtSchema = z.iso.datetime({ offset: true });
// Mirrors core's AREAS; a core test keeps the two lists equal (contracts stay core-free).
export const AREAS = Object.freeze([
  "fleet",
  "github",
  "runs",
  "approvals",
  "lifecycle",
  "details",
  "upstream",
  "radar",
  "template",
  "auth",
  "security",
] as const);
export const AreaNameSchema = z.enum(AREAS);
export const EvidenceStateSchema = z.enum([
  "fresh",
  "stale",
  "incomplete",
  "deferred",
  "failed",
  "unread",
]);
export const CompletenessSchema = z.union([
  z.strictObject({ kind: z.literal("complete") }),
  z
    .strictObject({
      kind: z.literal("cut"),
      reason: IdentifierSchema,
      read: z.int().nonnegative(),
      total: z.int().nonnegative(),
    })
    .refine(({ read, total }) => read <= total, { message: "Read count exceeds total" }),
]);
export const ReadRecordSchema = z.strictObject({
  source: IdentifierSchema,
  object: IdentifierSchema,
  observedAt: ObservedAtSchema,
  completeness: CompletenessSchema,
  failure: IdentifierSchema.optional(),
  retainedFrom: ObservedAtSchema.optional(),
  inferred: z.boolean().optional(),
  area: z.enum([...AREAS, "persist"]).optional(),
});
/** How the record of an area the budget or a throttle put off begins; one whose read failed carries its own error. */
export const DEFERRED_READ = "Read deferred: ";
/** The one record that stands for an area put off; an area whose first read failed leaves one of the same shape. */
export const deferredRead = ({ source, object, failure }: z.infer<typeof ReadRecordSchema>) =>
  source === object && failure?.startsWith(DEFERRED_READ) === true;
export const THROTTLE_TEXT =
  /secondary rate limit|abuse detection|rate limit exceeded|too many requests/i;
/** Whether a read's failure is a throttle's own, in core's words or GitHub's. */
export const saysThrottled = (failure: string): boolean =>
  failure.includes("GitHub throttled") || THROTTLE_TEXT.test(failure);
/** Keep the glab account check as evidence. Only gh decides the Sign-in source's state. */
export const countsForSweepSource = ({ source, object }: z.infer<typeof ReadRecordSchema>) =>
  source !== "glab" || object !== "auth";
/** A read that truly failed: one the budget or a throttle stopped, with an earlier read kept, was put off. */
export const readFailed = (record: z.infer<typeof ReadRecordSchema>): boolean =>
  record.failure !== undefined &&
  !deferredRead(record) &&
  !(record.retainedFrom && saysThrottled(record.failure));
export const EnvelopeSchema = z.union([
  z.strictObject({
    source: IdentifierSchema,
    state: z.literal("unread"),
    // Core reports an unread area as complete and not inferred; a cut makes no sense with no read.
    completeness: z.strictObject({ kind: z.literal("complete") }).optional(),
    inferred: z.literal(false).optional(),
  }),
  z
    .strictObject({
      source: IdentifierSchema,
      state: z.enum(["fresh", "stale", "incomplete", "deferred", "failed"]),
      // Absent only when a read failed and nothing earlier was retained.
      observedAt: ObservedAtSchema.optional(),
      completeness: CompletenessSchema,
      inferred: z.boolean().optional(),
    })
    .refine(({ state, observedAt }) => observedAt !== undefined || state === "failed", {
      message: "Only a failed read may lack an observed time",
      path: ["observedAt"],
    })
    // EV-01: an area has one state, so a cut read cannot also claim to be fresh or stale.
    .refine(
      ({ state, completeness }) =>
        completeness.kind === "complete" || !["fresh", "stale"].includes(state),
      { message: "A cut read cannot be fresh or stale", path: ["state"] },
    ),
]);

export type ReadRecord = z.infer<typeof ReadRecordSchema>;
export type Envelope = z.infer<typeof EnvelopeSchema>;

export const AreaEnvelopeSchema = z.strictObject({
  area: AreaNameSchema,
  envelope: EnvelopeSchema,
});
export const JsonPointerSchema = z.string().regex(/^(\/([^~/]|~[01])*)+$/, {
  message: "Expected an RFC 6901 JSON pointer below the root",
});
export const ValueSourceSchema = z.strictObject({
  path: JsonPointerSchema,
  areas: z
    .array(AreaNameSchema)
    .min(1)
    .refine((areas) => new Set(areas).size === areas.length, { message: "Areas repeat" }),
  // Collectors outside Facts (the release reader) carry their own evidence alongside areas.
  envelope: EnvelopeSchema.optional(),
  attributed: z.enum(["item", "sweep"]).optional(),
});

/** Resolves an RFC 6901 pointer; array indices must be canonical and in range. */
export function resolvePointer(
  document: unknown,
  pointer: string,
): { found: boolean; value?: unknown } {
  if (pointer === "") return { found: true, value: document };
  if (!pointer.startsWith("/")) return { found: false };
  let current = document;
  for (const raw of pointer.slice(1).split("/")) {
    const token = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(token) || Number(token) >= current.length) return { found: false };
      current = current[Number(token)];
    } else if (current !== null && typeof current === "object" && Object.hasOwn(current, token)) {
      current = (current as Record<string, unknown>)[token];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: current };
}

export type AreaName = z.infer<typeof AreaNameSchema>;
export type AreaEnvelope = z.infer<typeof AreaEnvelopeSchema>;
export type ValueSource = z.infer<typeof ValueSourceSchema>;
