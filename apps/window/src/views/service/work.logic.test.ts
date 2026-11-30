// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import type { TabProps } from "./tabs.js";
import { workChips, workCount, workPartial } from "./work.logic.js";

type Pair = [n: number, atLeast?: boolean];
it.each<[Pair, Pair, Pair, string[], number | string | null, boolean]>([
  [[0], [0], [0], [], 0, false],
  [[0], [0], [3], ["3 open"], 3, false],
  [[0], [0], [3, true], ["3+ open"], "3+", true],
  [[0, true], [0, true], [0, true], [], null, true],
  [[0], [0, true], [3], ["3 open"], 3, false],
  [[0], [2], [5], ["2 to do"], 2, false],
  [[0, true], [2], [5, true], ["2 to do"], "2+", true],
  [[1], [2, true], [5], ["1 blocked", "2+ to do"], "3+", true],
])("says %j blocked, %j to do and %j open", (blocked, todo, open, chips, count, partial) => {
  const pair = ([n, atLeast = false]: Pair) => ({ n, atLeast });
  const work = {
    chip: { blocked: pair(blocked), todo: pair(todo), open: pair(open) },
    sections: [],
  };
  const props = {
    id: "file",
    snapshot: { services: [{ service: "file", view: { work } }] },
  } as unknown as TabProps;
  expect(workChips(props).map(({ figure, word }) => `${figure} ${word}`)).toEqual(chips);
  expect(workCount(props)).toBe(count);
  expect(workPartial(props)).toBe(partial);
});
