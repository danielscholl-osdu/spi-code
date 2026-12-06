// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ReadRecord } from "../evidence/index.js";

export const DEFAULT_BRANCH_OBJECT = "project default branch";
const BRANCH_PREFIX = "repository/branches/";

export function branchObject(branch: string): string {
  return `${BRANCH_PREFIX}${encodeURIComponent(branch)}`;
}

export function branchFromObject(object: string): string | undefined {
  const target = /(?:^|&)target_branch=([^&]+)/.exec(object)?.[1];
  const encoded = object.startsWith(BRANCH_PREFIX)
    ? object.slice(BRANCH_PREFIX.length)
    : target;
  if (!encoded) return undefined;
  try {
    const branch = decodeURIComponent(encoded);
    return branch || undefined;
  } catch {
    return undefined;
  }
}

export function upstreamBranch(
  reads: readonly ReadRecord[] | undefined,
  source: string,
  held?: string,
): string | undefined {
  const own = reads?.filter((read) => read.source === source);
  const branch = own?.flatMap((read) => branchFromObject(read.object) ?? []).at(-1);
  if (branch) return branch;
  return own?.some(
    (read) => read.object === DEFAULT_BRANCH_OBJECT && read.failure !== undefined,
  ) ? undefined : held;
}

export function mergeRequestListObject(branch?: string): string {
  const target = branch ? `&target_branch=${encodeURIComponent(branch)}` : "";
  return `merge_requests?state=opened${target}`;
}

export function isMergeRequestListObject(object: string): boolean {
  return object === "merge_requests?state=opened" ||
    /^merge_requests\?state=opened&target_branch=/.test(object);
}
