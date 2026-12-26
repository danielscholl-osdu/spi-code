// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ExecOptions, ExecResult } from "@spi-code/core";

export type Reply = {
  json?: unknown;
  stdout?: string;
  stderr?: string;
  exit?: number;
  kill?: boolean;
  wait?: number;
};

export function fakeForge(options: {
  replyTo: (args: string[]) => Reply | undefined;
  answered: (args: string[], opts: ExecOptions) => void;
  spawned: (args: string[], opts: ExecOptions) => Promise<ExecResult<string>>;
  /** Sends every read to `spawned` while it returns true. */
  everyRead?: () => boolean;
}): {
  runText: (args: string[], opts?: ExecOptions) => Promise<ExecResult<string>>;
  runJSON: <T>(args: string[], opts?: ExecOptions) => Promise<ExecResult<T>>;
};
