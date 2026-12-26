// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

/**
 * Freezes plain objects and arrays all the way down, so a projection that writes to one throws.
 * The contents of a Map, Set or Date can still change.
 */
export function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const held of Object.values(value)) deepFreeze(held);
  return value;
}
