// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Message, RequestChecks, RequestRead } from "@spi-code/contracts";
import { createStore } from "zustand/vanilla";
import { hostMessages } from "../app/host-messages.js";

/** A thread's read with the newest answer in it: a failed read keeps the last good one. */
export function foldRead(
  held: RequestRead | undefined,
  { request, read }: RequestChecks,
): RequestRead {
  if (read?.state === "read") return { request, last: read, latest: read };
  return { request, last: held?.last, latest: read ?? held?.latest };
}

/** What the forge said of each thread's own request. */
export const requestReads = createStore<{ reads: Readonly<Record<string, RequestRead>> }>()(() => ({
  reads: {},
}));
hostMessages.subscribe((message: Message) => {
  if (message.type !== "thread.request.checks.result") return;
  const { payload } = message;
  requestReads.setState(({ reads }) => ({
    reads: { ...reads, [payload.threadId]: foldRead(reads[payload.threadId], payload) },
  }));
});
