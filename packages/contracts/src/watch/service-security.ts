// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { PullSchema, ReadFields } from "./service-read.js";

const SeveritySchema = z.enum(["critical", "high", "medium", "low"]);

const AlertSchema = z.strictObject({
  number: z.int().positive(),
  severity: SeveritySchema.optional(),
  ruleSeverity: z.string().optional(),
  url: z.string(),
  path: z.string().optional(),
  closedPr: PullSchema.optional(),
});
const AlertRowSchema = z.strictObject({
  id: z.string(),
  source: z.enum(["dependabot", "code"]),
  group: z.enum(["spi", "upstream", "tests"]),
  tooling: z.literal(true).optional(),
  severity: SeveritySchema.optional(),
  title: z.string(),
  /** Dependabot: the version that fixes every alert in the row; null when one has none. */
  fix: z.string().nullable().optional(),
  detail: z.string().optional(),
  alerts: z.array(AlertSchema).min(1),
});

export const ServiceSecuritySchema = z.strictObject({
  /** Alerts in shipped code; null unless both lists were read this sweep. */
  count: z.int().nonnegative().nullable(),
  dependabot: z.strictObject(ReadFields),
  code: z.strictObject(ReadFields),
  rows: z.array(AlertRowSchema),
});

export type ServiceSecurity = z.infer<typeof ServiceSecuritySchema>;
export type ServiceAlertRow = z.infer<typeof AlertRowSchema>;
