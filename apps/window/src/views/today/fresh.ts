// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CanWaitCause } from "@spi-code/contracts";
import { clockTime } from "../../time.js";

type Fork = CanWaitCause["forks"][number];

/** New only against the last look on an earlier day; with either time missing, nothing is. */
export const isNew = (since: string | undefined, newFrom: string | undefined) =>
  since !== undefined && newFrom !== undefined && Date.parse(since) > Date.parse(newFrom);

/** The PRs opened since the last look, only where this sweep fully read the repository's PRs. */
export const newIn = (
  forks: readonly Fork[],
  newFrom: string | undefined,
  groups: readonly Fork["group"][],
) =>
  forks
    .filter(({ group, notRead, putOff }) => !notRead && !putOff && groups.includes(group))
    .flatMap(({ objects }) => objects)
    .filter(({ since }) => isNew(since, newFrom)).length;

export const newWords = (count: number, newFrom: string | undefined) =>
  count && newFrom ? `${count} new since ${clockTime(newFrom, { hint: false })}` : undefined;
