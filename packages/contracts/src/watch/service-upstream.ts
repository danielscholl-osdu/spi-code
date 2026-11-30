// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { ObservedAtSchema } from "./evidence.js";
import { PullSchema, ReadFields } from "./service-read.js";

const PortMrSchema = z.strictObject({
  iid: z.int().positive(),
  title: z.string(),
  url: z.string(),
  mergedAt: ObservedAtSchema,
  trees: z.array(z.string()),
});
const OpenMrSchema = z.strictObject({
  iid: z.int().positive(),
  title: z.string(),
  url: z.string(),
  author: z.string().optional(),
  updatedAt: ObservedAtSchema,
});
const CommitSchema = z.strictObject({ sha: z.string(), title: z.string(), url: z.string() });

const OpenListSchema = z
  .strictObject({
    total: z.int().nonnegative(),
    shown: z.array(OpenMrSchema),
    drafts: z.int().nonnegative(),
    idle: z.int().nonnegative(),
  })
  .refine(({ total, shown, drafts, idle }) => shown.length + drafts + idle === total, {
    message: "Open upstream does not account for its total",
  });

export const ServiceUpstreamSchema = z.strictObject({
  /** Provider changes to port; null when not read this sweep. */
  count: z.int().nonnegative().nullable(),
  toPort: z.strictObject({ ...ReadFields, mrs: z.array(PortMrSchema).optional() }),
  nextSync: z.strictObject({
    ...ReadFields,
    queue: z
      .strictObject({
        behind: z.int().nonnegative(),
        head: z.string().optional(),
        held: z.strictObject({ count: z.int().positive(), pr: PullSchema }).optional(),
        next: z.array(CommitSchema),
      })
      .optional(),
  }),
  open: z.strictObject({ ...ReadFields, list: OpenListSchema.optional() }),
});

export const ServiceUpstreamSecuritySchema = z.strictObject({
  upstream: ServiceUpstreamSchema,
  /** What a sweep saved by an older version held; the fork's view has its alerts now. */
  security: z.unknown().optional(),
});

export type ServiceUpstream = z.infer<typeof ServiceUpstreamSchema>;
export type ServiceUpstreamSecurity = z.infer<typeof ServiceUpstreamSecuritySchema>;
