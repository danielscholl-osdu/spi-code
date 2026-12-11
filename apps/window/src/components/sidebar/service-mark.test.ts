// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { expect, it } from "vitest";
import recorded from "../../../../../fixtures/watch/snapshot-1106.json?raw";
import { readGenerated } from "../../../../../scripts/watch-generated.mjs";
import nov16 from "../../views/today/snapshot-1116.json?raw";
import { serviceMark } from "./service-mark.js";

const sixth = ViewSnapshotSchema.parse(JSON.parse(recorded));
const legacy = ViewSnapshotSchema.parse(JSON.parse(nov16));
const none: ViewSnapshot = { ...sixth, services: [] };
const generated = () =>
  ViewSnapshotSchema.parse(JSON.parse(readGenerated("service/snapshot-1116.json")));

type Found = NonNullable<ViewSnapshot["services"]>[number];
type View = NonNullable<Found["view"]>;
type Change = (view: View, found: Found) => void;

/** partition on 16 Nov: one To do, every source read, and an Integration PR its Automation runs. */
const SERVICE = "partition";
const counts =
  (blocked: number, todo: number, atLeast: { blocked?: true; todo?: true } = {}): Change =>
  (view) => {
    view.chips = {
      blocked: { n: blocked, atLeast: atLeast.blocked ?? false },
      todo: { n: todo, atLeast: atLeast.todo ?? false },
    };
  };
const quiet: Change = (view) => {
  counts(0, 0)(view, undefined as never);
  for (const section of view.overview.sections)
    section.rows = section.rows.filter(({ tone }) => tone !== "work");
};
const gap: Change = (view) => {
  view.gaps = [{ id: `${SERVICE}:security`, text: "security" }];
};
const running: Change = (view) => {
  const moving = view.overview.sections.find(({ id }) => id === "moving");
  const row = moving?.rows[0];
  if (!moving || !row) throw new Error("16 Nov has partition's Automation");
  moving.rows = [{ ...row, tone: "work" }];
};
const held: Change = (view) => {
  const moving = view.overview.sections.find(({ id }) => id === "moving");
  if (!moving) throw new Error("16 Nov has partition's Automation");
  moving.rows = moving.rows.map((row) => ({ ...row, tone: "work", held: true }));
};
const after = (view: View, id: "can-wait" | "history") => {
  const section = view.overview.after?.find((entry) => entry.id === id);
  if (!section?.rows[0]) throw new Error(`16 Nov has partition's ${id}`);
  return section;
};
const heldBacklog: Change = (view) => {
  const backlog = after(view, "can-wait");
  backlog.held = [{ text: "the repository's record", rows: backlog.rows }];
  backlog.rows = [];
};
const heldActivity: Change = (view) => {
  const activity = after(view, "history");
  activity.rows = activity.rows.map((row, i) => (i ? row : { ...row, held: true }));
};
const calmPartial: Change = (view) => {
  view.overview.calm = "partial";
};
const unread: Change = (_view, found) => {
  if (found.home) found.home.mark = { kind: "unread" };
};
const workCell: Change = (view) => {
  for (const cell of view.cells) if (cell.id === "integration") cell.tone = "work";
};

const RED = (count: number, atLeast = false) => ({ kind: "count", tone: "error", count, atLeast });
const AMBER = (count: number, atLeast = false) => ({
  kind: "count",
  tone: "warning",
  count,
  atLeast,
});
const TRIANGLE = { kind: "alert" };

it.each([
  ["Blocked and To do, summed and red", [counts(1, 2)], RED(3)],
  ["To do alone, amber", [counts(0, 1)], AMBER(1)],
  ["a gap that could hide either bucket", [counts(1, 2, { todo: true })], RED(3, true)],
  [
    "To do with Blocked not read: amber, not red",
    [counts(0, 2, { blocked: true })],
    AMBER(2, true),
  ],
  ["a count beside a gap that hides neither", [counts(0, 1), gap], AMBER(1)],
  ["a count beside running work", [counts(0, 1), running], AMBER(1)],
  ["nothing to do and a source not read", [quiet, gap], TRIANGLE],
  ["nothing to do and a total that may hide more", [quiet, counts(0, 0, { todo: true })], TRIANGLE],
  ["nothing to do and rows kept from an older read", [quiet, held], TRIANGLE],
  ["an old row that says running, kept from an older read", [quiet, held, running], TRIANGLE],
  ["nothing to do and a Backlog entry kept from an older read", [quiet, heldBacklog], TRIANGLE],
  ["nothing to do and an Activity row kept from an older read", [quiet, heldActivity], TRIANGLE],
  ["nothing to do on a partial read", [quiet, calmPartial], TRIANGLE],
  ["nothing to do and a home not read", [quiet, unread], TRIANGLE],
  ["a gap before running work", [quiet, running, gap], TRIANGLE],
  ["fork work in flight, everything read", [quiet, running], { kind: "refresh" }],
  ["a running flow cell with no running row", [quiet, workCell], { kind: "check" }],
  ["everything read and quiet", [quiet], { kind: "check" }],
] as const)("marks %s", (_, changes, expected) => {
  const body = generated();
  const found = body.services?.find(({ service }) => service === SERVICE);
  if (!found?.view) throw new Error("16 Nov has partition's page");
  for (const change of changes) change(found.view, found);
  const { atLeast, ...shape } = { atLeast: false, ...expected };
  const mark = serviceMark(body, SERVICE);
  expect(mark).toMatchObject(shape);
  if (mark?.kind === "count") expect(mark.atLeast ?? false).toBe(atLeast);
});

it.each([
  ["a count from before the page", legacy, "indexer", { kind: "count", tone: "error", count: 2 }],
  ["a check from before the page", legacy, "file", undefined],
  ["no home and no page", none, "unit", undefined],
  [
    "a home not read",
    ViewSnapshotSchema.parse(JSON.parse(readGenerated("snapshot-1106-unread.json"))),
    "crs-catalog",
    TRIANGLE,
  ],
  ["a count beside an unread area", sixth, "unit", { ...AMBER(1), atLeast: true }],
] as const)("marks %s", (_, body, service, expected) => {
  const mark = serviceMark(body, service);
  if (expected === undefined) expect(mark).toBeUndefined();
  else expect(mark).toMatchObject(expected);
});

it("keeps unit's count although its read failed on 6 Nov", () => {
  expect(sixth.tree.find(({ id }) => id === "service:unit")?.status).toBe("failed");
});
