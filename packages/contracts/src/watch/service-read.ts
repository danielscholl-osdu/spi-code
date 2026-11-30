// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { ObservedAtSchema } from "./evidence.js";

export const PullSchema = z.strictObject({ number: z.int().positive(), url: z.string() });

/** Read this sweep, or not; `at` is when the rows shown were read, absent when none ever were. */
export const ReadFields = { read: z.boolean(), at: ObservedAtSchema.optional() };
