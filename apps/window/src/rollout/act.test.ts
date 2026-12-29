// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutPage } from "@spi-code/contracts";
import { expect, it } from "vitest";
import { type ActButton, actOf } from "./act.js";
import { rolloutState, type StateName } from "./states.test-helper.js";

const page = (name: StateName, change: Partial<RolloutPage> = {}): RolloutPage => ({
  ...rolloutState(name).page,
  ...change,
});
const drawn = (page: RolloutPage, selected = page.selected) =>
  actOf(page, selected).buttons.map(({ look, label, ...rest }) => [
    look,
    label,
    "command" in rest ? rest.command.type : "url" in rest ? "opens" : "off",
  ]);
const command = ([button]: ActButton[]) =>
  button && "command" in button ? button.command : undefined;

it.each<[StateName, string[][]]>([
  ["Opening", []],
  [
    "Ready",
    [
      ["quiet", "Send partition", "send"],
      ["primary", "Start Auto", "auto"],
    ],
  ],
  ["Checking", []],
  ["Approve some", [["slide", "Approve and merge 5", "approve"]]],
  ["Approve all", [["slide", "Approve and merge 23", "approve"]]],
  ["By hand", [["slide", "Approve 5", "approve"]]],
  ["Merging", []],
  ["Failed", [["primary", "Re-run after indexer", "off"]]],
  ["Slow", [["quiet", "Open run ↗", "opens"]]],
  ["Blocked", [["primary", "Send again", "send"]]],
  ["Stuck", [["primary", "Send again", "send"]]],
  ["Taken out", [["slide", "Approve 22", "approve"]]],
  ["Auto stopped", [["primary", "Re-run storage", "rerun"]]],
  ["Nightly", []],
  ["Resting", [["slide", "Approve 19", "approve"]]],
  ["Done", []],
])("offers what %s needs, on what its headline names", (name, buttons) => {
  expect(drawn(page(name))).toEqual(buttons);
});

it("approves exactly the forks and heads on screen", () => {
  const some = page("Approve some");
  expect(command(actOf(some, some.selected).buttons)).toEqual({
    type: "approve",
    target: some.target.sha,
    pulls: some.bars
      .filter(({ service }) => some.approve?.services.includes(service))
      .map(({ repo, pr }) => ({ repo, number: pr?.number, head: pr?.head })),
  });
  const [first, ...rest] = some.bars;
  if (!first) throw new Error("No forks");
  const { pr: _, ...unread } = first;
  expect(actOf({ ...some, bars: [unread, ...rest] }, some.selected).buttons).toEqual([]);
});

it("approves one fork alone, and nothing for a group core did not offer", () => {
  const some = page("Approve some");
  expect(command(actOf(some, ["legal"]).buttons)).toMatchObject({
    type: "approve",
    pulls: [{ repo: "Azure/osdu-spi-legal" }],
  });
  expect(actOf(some, ["legal", "file"]).buttons).toEqual([]);
  expect(actOf(some, []).buttons).toEqual([]);
});

it("sends back untouched what a press was drawn from", () => {
  const stopped = page("Auto stopped");
  const storage = stopped.bars.find(({ service }) => service === "storage");
  expect(command(actOf(stopped, ["storage"]).buttons)).toEqual({
    type: "rerun",
    target: stopped.target.sha,
    repo: "Azure/osdu-spi-storage",
    on: storage?.press?.on,
  });
  expect(storage?.press?.on?.run).toBeDefined();
});

it("offers the next move by hand only with nothing selected", () => {
  const press = { verb: "merge", label: "Merge partition" } as const;
  const resting = page("Merging", { next: { service: "partition", press }, auto: { on: false } });
  expect(drawn(resting, [])).toEqual([["primary", "Merge partition", "merge"]]);
  expect(drawn(resting, ["legal"])).toEqual([]);
});

it("holds nothing but Undo or the count while a press goes out", () => {
  const undo = { label: "Approve and merge 5", until: "2026-12-28T23:59:00.000Z" };
  expect(actOf(page("Approve some", { undo }), ["legal"])).toEqual({
    words: "Approve and merge 5",
    undo,
    buttons: [],
  });
  expect(actOf(page("Approve some", { approving: { done: 3, total: 5 } }), ["legal"])).toEqual({
    words: "Approving 3 of 5",
    buttons: [],
  });
});

it("leaves only links on a page that cannot send", () => {
  for (const name of ["Ready", "Approve all", "Failed", "Auto stopped", "Stuck"] as const)
    expect(drawn(page(name, { sends: false })), name).toEqual([]);
  expect(drawn(page("Slow", { sends: false }))).toEqual([["quiet", "Open run ↗", "opens"]]);
});
