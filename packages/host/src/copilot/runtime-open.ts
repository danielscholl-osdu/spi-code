// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

const runtimeOpenMs = 15_000;

export class RuntimeOpenTimeout extends Error {
  constructor(action: string) {
    super(`Copilot ${action} timed out after ${runtimeOpenMs / 1000} seconds. Try again.`);
  }
}

export async function openWithin<T>(
  action: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort = () => {};
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new RuntimeOpenTimeout(action)), runtimeOpenMs);
      abort = () => reject(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
    });
    return await Promise.race([operation(), deadline]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
