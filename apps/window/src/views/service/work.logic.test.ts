// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import type { TabProps } from "./tabs.js";
import { workFigures } from "./work.logic.js";

type Pair = [n: number, atLeast?: boolean];
it.each<[Pair, Pair, Pair, string[], boolean]>([
  [[0], [0], [0], [], false],
  [[0], [0], [3], ["3 open"], false],
  [[0], [0], [3, true], ["3+ open"], true],
  [[0, true], [0, true], [0, true], [], true],
  [[0], [0, true], [3], ["3 open"], false],
  [[0], [2], [5], ["2 to do"], false],
  [[0, true], [2], [5, true], ["2 to do"], true],
  [[1], [0, true], [5], ["1 blocked"], true],
  [[1], [2, true], [5], ["1 blocked", "2+ to do"], true],
])("says %j blocked, %j to do and %j open", (blocked, todo, open, chips, partial) => {
  const pair = ([n, atLeast = false]: Pair) => ({ n, atLeast });
  const work = {
    chip: { blocked: pair(blocked), todo: pair(todo), open: pair(open) },
    sections: [],
  };
  const props = {
    id: "file",
    snapshot: { services: [{ service: "file", view: { work } }] },
  } as unknown as TabProps;
  const figures = workFigures(props);
  expect(figures.chips.map(({ figure, word }) => `${figure} ${word}`)).toEqual(chips);
  expect(figures.partial).toBe(partial);
});
