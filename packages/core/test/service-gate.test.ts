// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, test } from "vitest";
import { holding } from "../src/brief/service/after";
import { prGate } from "../src/brief/service/gate";
import type { CheckFact, PrFact } from "../src/facts";

const START = "2026-11-17T00:20:00Z";
let id = 0;
const check = (edit: Partial<CheckFact> = {}): CheckFact => ({
  ...{ id: ++id, name: `Check ${id}`, workflow: "Validation" },
  ...{ status: "COMPLETED", conclusion: "SUCCESS" },
  ...edit,
});
const pass = check();
const fail = check({ name: "Build", conclusion: "FAILURE" });
const skipped = check({ conclusion: "SKIPPED" });
const pending = (edit: Partial<CheckFact> = {}): CheckFact => {
  const { conclusion: _, ...rest } = check();
  return { ...rest, status: "IN_PROGRESS", startedAt: START, ...edit };
};
const outside = (edit: Partial<CheckFact>): CheckFact => {
  const { workflow: _, ...rest } = check();
  return { ...rest, ...edit };
};
const neutral = outside({ name: "CodeQL", conclusion: "NEUTRAL" });
const cla: CheckFact = { id: 900, name: "license/cla", status: "QUEUED" };
const posted: CheckFact = { id: 901, name: "sync/validate", posted: true, status: "IN_PROGRESS" };

const APPROVED = { reviewDecision: "APPROVED", mergeState: "CLEAN" };
const pr = (edit: Partial<PrFact>): PrFact => ({
  ...{ repo: "Azure/osdu-spi-file", number: 127, title: "Change", url: "https://example.test/127" },
  ...{ createdAt: START, updatedAt: START, head: "change", base: "main", headSha: "abc" },
  ...{ draft: false, labels: [], checks: [] },
  ...edit,
});
const none = { requested: [], latest: [], cut: false };
const REVIEW = { reviewDecision: "REVIEW_REQUIRED" };

/** The gate as one line: its Status, its tone where that is not grey, its grey line and its triangle. */
function said(edit: Partial<PrFact>, held = false, integration = false): string {
  const { state, notes, gap } = prGate(pr(edit), { held, integration });
  const mark = state.mark ? { cross: "✕ ", run: "◐ ", tick: "✓ " }[state.mark] : "";
  return [
    `${mark}${state.text}${state.tone === "quiet" ? "" : ` (${state.tone})`}`,
    ...notes.map(({ text, at, as }) => text ?? `${as} ${at}`),
    ...(gap ? [`△ ${gap}`] : []),
  ].join(" · ");
}
const RUNNING = `◐ Checks running (work) · Validation · age ${START}`;
const CHECKS_CUT = "Approved · checks not all read · △ PR #127's checks";
const NO_STATE = "Approved · merge state not known · △ PR #127's merge state";
const BLOCKED = "Approved · GitHub blocks the merge";

test.each<[string, Partial<PrFact>, string]>([
  ["1 a red check", { ...APPROVED, checks: [fail, pass] }, "✕ Failing · Build"],
  [
    "1 the summary job is not named",
    { checks: [{ ...fail, name: "Validation Summary" }] },
    "✕ Failing",
  ],
  ["1 before 2, a draft", { draft: true, checks: [fail] }, "✕ Failing · Build"],
  ["1 before 2, a review", { ...REVIEW, checks: [fail] }, "✕ Failing · Build"],
  ["1 before 3", { ...APPROVED, checks: [fail, pending()] }, "✕ Failing · Build"],
  ["2 a draft", { draft: true }, "Draft"],
  ["2 conflicts", { mergeState: "DIRTY" }, "Merge conflicts"],
  ["2 behind", { mergeState: "BEHIND" }, "Update branch"],
  ["2 changes requested", { reviewDecision: "CHANGES_REQUESTED" }, "Changes requested"],
  ["2 a review", { ...REVIEW, reviewers: { ...none, requested: ["a"] } }, "Needs review"],
  ["2 a review, its reviewers not read", REVIEW, "Needs review"],
  ["2 no reviewer", { ...REVIEW, reviewers: none }, "Needs reviewer"],
  ["2 before 3, a draft", { ...APPROVED, draft: true, checks: [pending()] }, "Draft"],
  [
    "2 before 3, behind",
    { ...APPROVED, mergeState: "BEHIND", checks: [pending()] },
    "Update branch",
  ],
  ["2 before 3, not approved", { ...REVIEW, checks: [pending()] }, "Needs review"],
  ["2 before 6", { ...REVIEW, checksCut: true }, "Needs review"],
  ["no review decision", {}, "Open"],
  ["no review decision, checks pending", { mergeState: "CLEAN", checks: [pending()] }, "Open"],
  ["no review decision, a draft", { draft: true }, "Draft"],
  ["3 a check that runs", { ...APPROVED, checks: [pass, pending()] }, RUNNING],
  [
    "3 the check that started first names it",
    {
      ...APPROVED,
      checks: [
        pending({ workflow: "CodeQL", startedAt: "2026-11-17T00:40:00Z" }),
        pending(),
        pending({ workflow: "Later", status: "QUEUED", startedAt: undefined }),
      ],
    },
    RUNNING,
  ],
  [
    "3 no start",
    { ...APPROVED, checks: [pending({ status: "QUEUED", startedAt: undefined })] },
    "◐ Checks running (work) · Validation · queued",
  ],
  [
    "3 a queued check's date is no start",
    { ...APPROVED, checks: [pending({ status: "QUEUED" })] },
    "◐ Checks running (work) · Validation · queued",
  ],
  [
    "3 a queued check's date is not the first start",
    {
      ...APPROVED,
      checks: [
        pending({ workflow: "Later", status: "QUEUED", startedAt: "2026-11-17T00:10:00Z" }),
        pending(),
      ],
    },
    RUNNING,
  ],
  ["3 before 5", { ...APPROVED, mergeState: "BLOCKED", checks: [pending()] }, RUNNING],
  ["3 before 6", { ...APPROVED, checksCut: true, checks: [pending()] }, RUNNING],
  ["3 before 7", { reviewDecision: "APPROVED", checks: [pending()] }, RUNNING],
  ["4 every check passed", { ...APPROVED, checks: [pass, check()] }, "Ready to merge"],
  ["4 beside a skipped one", { ...APPROVED, checks: [pass, skipped] }, "Ready to merge"],
  ["4 beside a neutral report", { ...APPROVED, checks: [pass, neutral] }, "Ready to merge"],
  ["4 beside license/cla, queued for ever", { ...APPROVED, checks: [pass, cla] }, "Ready to merge"],
  ["4 beside a posted status", { ...APPROVED, checks: [pass, posted] }, "Ready to merge"],
  [
    "not 4, a neutral workflow",
    { ...APPROVED, checks: [pass, check({ conclusion: "NEUTRAL" })] },
    "Approved",
  ],
  ["5 blocked", { ...APPROVED, mergeState: "BLOCKED", checks: [pass] }, BLOCKED],
  ["5 before 6", { ...APPROVED, mergeState: "BLOCKED", checksCut: true, checks: [pass] }, BLOCKED],
  ["6 a cut list", { ...APPROVED, checksCut: true, checks: [pass] }, CHECKS_CUT],
  ["6 before 7", { ...APPROVED, mergeState: "UNKNOWN", checksCut: true }, CHECKS_CUT],
  ["6 before 8", { ...APPROVED, mergeState: "UNSTABLE", checksCut: true }, CHECKS_CUT],
  ["7 unknown", { ...APPROVED, mergeState: "UNKNOWN", checks: [pass] }, NO_STATE],
  ["7 no merge state", { reviewDecision: "APPROVED", checks: [pass] }, NO_STATE],
  ["8 every check skipped", { ...APPROVED, checks: [skipped] }, "Approved"],
  ["8 no checks", APPROVED, "Approved"],
  ["8 only checks with no workflow", { ...APPROVED, checks: [neutral, cla, posted] }, "Approved"],
  ["8 unstable", { ...APPROVED, mergeState: "UNSTABLE", checks: [pass] }, "Approved"],
  ["8 hooks", { ...APPROVED, mergeState: "HAS_HOOKS", checks: [pass] }, "Approved"],
])("%s", (_, edit, expected) => {
  expect(said(edit)).toBe(expected);
});

test.each<[string, Partial<PrFact>, string]>([
  ["a red one still fails", { ...APPROVED, checks: [fail] }, "✕ Failing · Build"],
  ["one to review still is", REVIEW, "Needs review"],
  ["checks that ran", { ...APPROVED, checks: [pending()] }, "Approved"],
  ["one that was ready", { ...APPROVED, checks: [pass] }, "Approved"],
  ["one GitHub blocked", { ...APPROVED, mergeState: "BLOCKED" }, "Approved"],
  ["a cut list", { ...APPROVED, checksCut: true }, "Approved"],
  ["no merge state", { reviewDecision: "APPROVED" }, "Approved"],
])("kept from an older read: %s", (_, edit, expected) => {
  expect(said(edit, true)).toBe(expected);
});

test("an integration PR behind main says no more than any other", () => {
  expect(said({ mergeState: "BEHIND" }, false, true)).toBe("Update branch");
});

const alert = (id: string, n: number) => ({
  id,
  status: [{ count: { n, atLeast: false }, word: "open" }],
});
const waits = (...kinds: ("failing" | "running" | "ready" | "review" | "update" | undefined)[]) =>
  kinds.map((kind) => ({ held: false, kind }));
test.each([
  [
    "criticals first, then every word in order",
    [alert("backlog:critical", 2), alert("backlog:alerts", 9)],
    waits("update", "review", "ready", "failing", "review"),
    "2 critical, 1 failing, 1 ready to merge, 2 to review, 1 to update",
  ],
  ["criticals alone", [alert("backlog:critical", 1)], [], "1 critical"],
  [
    "no criticals kept from an older read",
    [alert("backlog:critical:code", 1)],
    waits("review"),
    "1 to review",
  ],
  [
    "no highs, no other gate and no running checks",
    [alert("backlog:alerts", 9)],
    waits(undefined, "running"),
    "",
  ],
  ["no pull request kept from an older read", [], [{ held: true, kind: "review" as const }], ""],
])("the calm line names %s", (_, alerts, requests, said) => {
  expect(holding(alerts, requests)).toBe(said);
});
