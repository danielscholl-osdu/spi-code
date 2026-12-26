// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Reply } from "./fake-forge.mjs";

export function replyTo(
  argv: string[],
  answers: { replies: Record<string, Reply>; dispatch: Record<string, Reply> },
): Reply | undefined;
