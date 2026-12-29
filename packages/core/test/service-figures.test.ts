// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, test } from "vitest";
import recorded from "./fixtures/service-figures.json";
import { SWEEPS, type SweepName, sweepFigures, sweepPages } from "./service-figures";

const names = Object.keys(SWEEPS) as SweepName[];

/** Recorded on fdd071ba0, before a pull request's Status was its gate. */
test.each(names)("%s: words move no count, chip, cell, mark, Blocked or To do row", (name) => {
  const got = JSON.parse(JSON.stringify(sweepFigures(name)));
  expect(got).toEqual(recorded[name]);
});

test("the sweeps with checks running do move rows to Automation, once each", () => {
  const moved = (name: SweepName) =>
    [...sweepPages(name).views.values()].flatMap(({ overview, work }) => {
      const at = (sections: { id: string; rows: { id: string }[] }[] = []) =>
        sections.flatMap(({ id, rows }) =>
          rows.filter((row) => row.id.startsWith("pulls:")).map((row) => `${id} ${row.id}`),
        );
      const shown = [...overview.sections, ...(overview.after ?? [])];
      const urls = shown
        .flatMap(({ rows }) => rows)
        .flatMap((row) => [row, ...(row.fold ?? []).flatMap((group) => group.rows)])
        .flatMap(({ link }) => (link?.kind === "pr" ? [link.url] : []));
      expect(urls.filter((url, i) => urls.indexOf(url) !== i)).toEqual([]);
      const drawn = at(shown);
      return drawn
        .filter((line) => line.startsWith("moving"))
        .map((line) => at(work?.sections).includes(line));
    });
  expect(names.map((name) => moved(name).length)).toEqual([0, 0, 13, 45]);
  expect(names.flatMap(moved).every(Boolean)).toBe(true);
});
