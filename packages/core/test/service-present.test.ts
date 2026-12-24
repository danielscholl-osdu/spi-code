// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, test } from "vitest";
import type { ServiceRow } from "../src/brief/service/contract";
import type { ViewInput } from "../src/brief/service/index";
import { backlogRow, movingRow, needRow } from "../src/brief/service/present";
import type { FormingEntry } from "../src/model/releases";

const URL = "https://github.com/Azure/osdu-spi-legal/pull/126";
type Status = ServiceRow["status"][number];
const count = (n: number, word: string, atLeast = false): Status => ({
  count: { n, atLeast },
  word,
});
const row = (edit: Partial<ServiceRow> = {}): ServiceRow =>
  ({
    id: "gate1:legal",
    icon: "git-pull-request",
    part: "Sync PR",
    what: "10 commits",
    status: [count(1, "failing")],
    link: { kind: "pr", label: "PR #126", url: URL },
    ...edit,
  }) as ServiceRow;

const failed = (edit: object = {}) => ({
  ...{ id: 1, name: "Sync Build", status: "COMPLETED", conclusion: "FAILURE" },
  ...edit,
});
const input = ({
  checks = [],
  failures = [],
  overview = [],
  pr = {},
  forming,
}: {
  checks?: object[];
  failures?: object[];
  overview?: object[];
  pr?: object;
  forming?: object;
} = {}) =>
  ({
    fork: "legal",
    home: { overview },
    line: { prs: [{ pr: { url: URL, checks, ...pr }, failures }] },
    forming,
  }) as unknown as ViewInput;
const words = ({ states }: ServiceRow) => states?.map(({ text, tone }) => `${text} (${tone})`);

test.each<[string, "blocked" | "waiting", Status[], string[] | undefined]>([
  ["a lone failing request", "waiting", [count(1, "failing")], ["Failing (bad)"]],
  ["one to review", "waiting", [count(1, "to review")], ["Review (line)"]],
  ["one to do", "waiting", [count(1, "to do")], ["To do (line)"]],
  ["one failed under Blocked", "blocked", [count(1, "failed")], ["Failed (bad)"]],
  ["one critical under Blocked", "blocked", [count(1, "critical")], ["Critical (bad)"]],
  ["none behind", "waiting", [count(0, "behind")], ["Latest (ok)"]],
  ["one behind, which is a distance", "waiting", [count(1, "behind")], undefined],
  ["two", "waiting", [count(2, "to review")], undefined],
  ["one of which more may exist", "waiting", [count(1, "to review", true)], undefined],
  ["none of which some may exist", "waiting", [count(0, "behind", true)], undefined],
  ["a word beside a count", "waiting", [count(1, "failing"), count(2, "running")], undefined],
  [
    "a failure while it runs again",
    "waiting",
    [count(1, "failing"), count(1, "running")],
    ["Failing (bad)", "Running (work)"],
  ],
])("Status says %s", (_, where, status, expected) => {
  expect(words(needRow(input(), where, row({ status })))).toEqual(expected);
});

test("a held row's Status has no colour", () => {
  expect(words(needRow(input(), "waiting", row({ held: true })))).toEqual(["Failing (quiet)"]);
});

test("a posted status is not a cause, even with a reason beside it", () => {
  const checks = [failed({ posted: true })];
  const failures = [{ check: "Sync Build", reason: "Sync Build failed" }];
  const next = "Open the failed job and fix the pull request.";
  const { hover } = needRow(input({ checks, failures }), "waiting", row({ next }));
  expect(hover).toEqual({ lead: "Cause not read", groups: [{ lines: [{ text: next }] }] });
});

test("the reason read behind a posted status wins, and replaces a next move that only says to look", () => {
  const overview = [
    {
      id: "gate1:legal",
      steps: [],
      failure: { path: "Sync Build › Compile", reason: "No symbol" },
    },
  ];
  const checks = [failed({ posted: true })];
  const at = (next: string) => needRow(input({ checks, overview }), "waiting", row({ next })).hover;
  expect(at("Open the failed job and fix it.")).toEqual({
    lead: "No symbol",
    note: "Sync Build · Compile",
  });
  expect(at("Re-run the failed jobs once.")?.groups).toEqual([
    { lines: [{ text: "Re-run the failed jobs once." }] },
  ]);
});

test("a failed job with no reason is named, and its log is not said to be unread", () => {
  const overview = [{ id: "gate1:legal", steps: [], failure: { path: "Sync Build › Compile" } }];
  const checks = [failed({ posted: true })];
  const next = "Open the failed job (Sync Build).";
  expect(needRow(input({ checks, overview }), "waiting", row({ next })).hover).toEqual({
    lead: "Cause not known",
    note: "Sync Build · Compile",
    groups: [{ lines: [{ text: next }] }],
  });
});

test("a check's own reason is used, never the summary job's or a hidden one", () => {
  const checks = [failed({ name: "Build" })];
  const own = { check: "Build", step: "Compile", reason: "No symbol" };
  const lead = (failures: object[]) =>
    needRow(input({ checks, failures }), "waiting", row()).hover?.lead;
  expect(lead([own])).toBe("No symbol");
  expect(lead([{ ...own, reason: "the acceptance suite" }])).toBe("The acceptance suite failed");
  expect(lead([{ ...own, reason: "org.example:lib missing" }])).toBe("org.example:lib missing");
  expect(lead([{ ...own, hidden: true }])).toBe("Cause not read");
  expect(lead([{ ...own, check: "Validation Summary" }])).toBe("Cause not read");
});

test("a row that fails nothing leads with its next move, and one with nothing to add has no card", () => {
  const status = [count(1, "to review")];
  expect(needRow(input(), "waiting", row({ status, next: "Review it." })).hover).toEqual({
    lead: "Review it.",
  });
  expect(needRow(input(), "waiting", row({ status })).hover).toBeUndefined();
});

test("an Automation row's words are quiet but for what runs", () => {
  const at = (word: string) =>
    words(movingRow(input(), row({ id: "automation:lane", status: [count(1, word)] }), new Set()));
  expect(at("scheduled")).toEqual(["Scheduled (quiet)"]);
  expect(at("running")).toEqual(["Running (work)"]);
});

test.each<[string, object, Status[], string]>([
  ["its gate", { reviewDecision: "REVIEW_REQUIRED" }, [count(1, "open")], "Needs review (quiet)"],
  ["a draft", { draft: true }, [count(1, "open")], "Draft (quiet)"],
  ["no gate", {}, [count(1, "open")], "Open (quiet)"],
  [
    "failing before its gate, in grey",
    { reviewDecision: "REVIEW_REQUIRED" },
    [count(1, "failing")],
    "Failing (quiet)",
  ],
])("a lone Backlog request says %s", (_, pr, status, expected) => {
  const notes = [{ text: "Review required" }, { text: "minor release" }];
  const got = backlogRow(input({ pr }), row({ status, notes }));
  expect(words(got)).toEqual([expected]);
  expect(got.notes?.some(({ text }) => text === "Review required")).toBe(!("reviewDecision" in pr));
});

const release = (entries: FormingEntry[], state = "read") =>
  backlogRow(
    input({
      forming: {
        prs: [{ kind: "service", service: "legal", pr: { number: 126 }, state, entries }],
      },
    }),
    row({ icon: "tag", what: "v1.6.0", status: [count(1, "open")] }),
  ).hover;

test("a release says what it would hold, by kind, a repeat once, and counts what it leaves out", () => {
  const entries: FormingEntry[] = [
    { kind: "other", title: "bump netty" },
    { kind: "new", title: "add tags" },
    { kind: "new", title: "add tags" },
    { kind: "security", title: "update jackson" },
  ];
  expect(release(entries)).toEqual({
    lead: "What v1.6.0 would release",
    groups: [
      { label: "Security", lines: [{ text: "Update jackson" }] },
      { label: "Features", lines: [{ text: "Add tags", note: "×2" }] },
      { label: "Upkeep", lines: [{ text: "Bump netty" }] },
    ],
  });
  const many = Array.from(
    { length: 11 },
    (_, n): FormingEntry => ({ kind: "new", title: `a${n}` }),
  );
  const groups = release(many)?.groups ?? [];
  expect(groups[0]?.lines).toHaveLength(8);
  expect(groups.at(-1)).toEqual({ lines: [{ text: "and 3 more" }] });
});

test("a release whose notes were not read has no card", () => {
  expect(release([{ kind: "new", title: "a" }], "not-read")).toBeUndefined();
  expect(release([])).toBeUndefined();
  expect(backlogRow(input(), row({ icon: "tag" })).hover).toBeUndefined();
});
