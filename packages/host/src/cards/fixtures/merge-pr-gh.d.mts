// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Reply } from "./fake-forge.mjs";

export function replyTo(
  argv: string[],
  answers: { replies: Record<string, Reply> },
): Reply | undefined;

export function rightSignin(
  argv: string[],
  env: NodeJS.ProcessEnv,
  config: { forbidden: string[]; token: string },
): boolean;
