// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

/** Freezes a value and all it holds, so a projection that writes to its input throws. */
export function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const held of Object.values(value)) deepFreeze(held);
  return value;
}
