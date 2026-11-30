// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import { resetInput } from "../../test/watch/reset-fixture.js";
import { appStyle, calmInput } from "../../test/watch/snapshot-fixture.js";
import { projectWatch, type WatchInput } from "./project.js";
import { baselineItems, type SeenBaseline } from "./seen.js";

const FAILED = "stack:46298877100";

type View = ReturnType<typeof projectWatch>;
const project = (input: WatchInput, baseline: SeenBaseline) =>
  projectWatch({ ...appStyle(input), baseline });
const acknowledge = (view: View): SeenBaseline => ({
  cursor: 1,
  items: baselineItems(view.briefing),
});

it("a failure a running reset handles is offered once and listed, and no place asks for a re-dispatch", () => {
  const before = acknowledge(project(calmInput(), { cursor: 0, items: [] }));
  const running = project(resetInput("failed-running"), before);
  expect(running.seen.since).toEqual([FAILED]);
  expect(project(resetInput("failed-running"), acknowledge(running)).seen.since).toEqual([]);
  expect(JSON.stringify(running)).not.toMatch(/re-dispatch/i);
  const blocked = running.briefing.lines?.filter(({ section }) => section === "blocked");
  expect(blocked?.flatMap(({ members }) => members.map(({ id }) => id))).not.toContain(FAILED);
  const reading = running.readings.find(({ anchor }) => anchor.kind === "environment");
  expect(reading?.content?.itemIds).toContain(FAILED);
});
