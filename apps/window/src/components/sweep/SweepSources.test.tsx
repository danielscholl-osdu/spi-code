// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type SweepProgress, SweepProgressSchema } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { clockTime } from "../../time.js";
import { SweepSources } from "./SweepSources.js";
import { after, midSweep, SWEEP_START } from "./test-helper.js";
import { failedCount, sourceOutcome } from "./words.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function render(progress: SweepProgress, seconds = 130) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onOpenSettings = vi.fn();
  await act(async () =>
    root.render(
      <SweepSources
        progress={progress}
        now={SWEEP_START + seconds * 1000}
        onOpenSettings={onOpenSettings}
      />,
    ),
  );
  cleanups.push(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  return { container, onOpenSettings };
}

const all = (container: Element, selector: string) =>
  [...container.querySelectorAll(selector)].map((element) => element.textContent);
const row = (container: Element, source: string) =>
  container.querySelector(`.sweep-row[data-source="${source}"]`);
const clock = (at: string) => clockTime(at, { now: SWEEP_START + 130_000, hint: false });

function withSource(source: SweepProgress["sources"][number]): SweepProgress {
  const progress = midSweep();
  return SweepProgressSchema.parse({
    ...progress,
    sources: progress.sources.map((entry) => (entry.source === source.source ? source : entry)),
  });
}

it("draws twelve rows in sweep order in the Evidence names, what each reads and how it went", async () => {
  const { container } = await render(midSweep());
  expect(all(container, ".sweep-name")).toEqual([
    "Sign-in",
    "Fleet membership",
    "GitHub issues and PRs",
    "Workflow runs",
    "Run approvals",
    "Stack lifecycle runs",
    "Template",
    "Run details",
    "Upstream GitLab",
    "Upstream radar",
    "Security alerts",
    "Release lines",
  ]);
  expect(all(container, ".sweep-what")).toEqual([
    "gh and glab",
    "forks, stack and rollout",
    "pull requests and checks",
    "main and cascade on each fork",
    "runs waiting for approval",
    "deploys on the stack repo",
    "template revision per fork",
    "logs of failed checks",
    "GitLab master per fork",
    "open merge requests upstream",
    "code scanning on each fork",
    "release PRs and tags",
  ]);
  expect(all(container, ".sweep-outcome")).toEqual([
    "read · 3\u00a0s",
    "read · 9\u00a0s",
    "read · 31\u00a0s",
    "read · 52\u00a0s · 6 run lists cut short; rest read",
    "read · 4\u00a0s",
    "read · 12\u00a0s",
    "read · 6\u00a0s · 2 reads failed",
    `waits for GitHub budget · after ${clock("2026-11-09T09:10:00Z")}`,
    "failed · 1\u00a0s",
    "reading · 14\u00a0s",
    "waiting",
    "waiting",
  ]);
  expect(all(container, ".sweep-after")).toEqual([`after ${clock("2026-11-09T09:10:00Z")}`]);
  expect(all(container, ".sweep-mark")).toEqual([
    "✓",
    "✓",
    "✓",
    "⚠",
    "✓",
    "✓",
    "⚠",
    "–",
    "✕",
    "◐",
    "○",
    "○",
  ]);
  expect(row(container, "details")?.querySelector("time")?.getAttribute("datetime")).toBe(
    "2026-11-09T09:10:00Z",
  );
  expect(container.querySelector(".sweep-meta")?.textContent).toBe(
    "2\u00a0min 10\u00a0s so far · 1 source failed",
  );
});

it.each([
  {
    source: "lifecycle",
    cutKind: "job-log",
    count: 1,
    total: 69,
    reason: "Job log character limit: 64,000 of 92,438 characters read.",
    outcome: "read · 12\u00a0s · 1 job log cut short; rest read",
    detail: "68 of 69 reads complete. Job log character limit: 64,000 of 92,438 characters read.",
  },
  {
    source: "radar",
    cutKind: "diff",
    count: 14,
    total: 200,
    reason: "Oversized or collapsed diffs: 1,607 of 1,696 files read.",
    outcome: "read · 12\u00a0s · 14 diffs cut short; rest read",
    detail: "186 of 200 reads complete. Oversized or collapsed diffs: 1,607 of 1,696 files read.",
  },
  {
    source: "lifecycle",
    cutKind: "job-log",
    count: 2,
    total: 2,
    reason: "Job log character limit: 128,000 of 184,876 characters read.",
    outcome: "read · 12\u00a0s · 2 job logs cut short",
    detail: "0 of 2 reads complete. Job log character limit: 128,000 of 184,876 characters read.",
  },
  {
    source: "lifecycle",
    cutKind: "job-log",
    count: 1,
    total: 1,
    reason: "Job log character limit: 64,000 of 92,438 characters read.",
    outcome: "read · 12\u00a0s · 1 job log cut short",
    detail: "0 of 1 read complete. Job log character limit: 64,000 of 92,438 characters read.",
  },
] as const)(
  "names the cut reads and what was read for $count of $total $cutKind cuts",
  async (example) => {
    const { container } = await render(
      withSource({
        source: example.source,
        state: "cut",
        startedAt: after(0),
        endedAt: after(12),
        code: "limit",
        reason: example.reason,
        cutKind: example.cutKind,
        incomplete: { count: example.count, total: example.total },
      }),
    );
    const outcome = row(container, example.source)?.querySelector(".sweep-outcome");
    expect(outcome?.textContent).toBe(example.outcome);
    expect(outcome?.getAttribute("title")).toBe(example.detail);
    expect(outcome?.getAttribute("aria-description")).toBe(example.detail);
    expect(container.textContent).not.toContain("incomplete");
  },
);

it.each([
  {
    name: "the recorded radar sweep",
    source: "radar",
    cut: {
      code: "limit",
      cutKind: "diff",
      reason: "Oversized or collapsed diffs: 1,607 of 1,696 files read.",
    },
    incomplete: { count: 14, total: 361, failed: 3 },
    failure: "Reads failed for 3 services: unit, crs-catalog, crs-conversion.",
    outcome: "read · 12\u00a0s · 14 diffs cut short; 3 reads failed",
    detail: "344 of 361 reads complete. Oversized or collapsed diffs: 1,607 of 1,696 files read.",
  },
  {
    name: "one failed read and no cut",
    source: "template",
    cut: {},
    incomplete: { count: 0, total: 24, failed: 1 },
    failure: "Reads failed for 1 service: unit.",
    outcome: "read · 12\u00a0s · 1 read failed",
    detail: "23 of 24 reads complete.",
  },
] as const)(
  "marks a partly failed source as partial and names what failed: $name",
  async (example) => {
    const progress = withSource({
      source: example.source,
      state: "cut",
      startedAt: after(0),
      endedAt: after(12),
      ...example.cut,
      incomplete: example.incomplete,
      failure: example.failure,
    });
    const { container } = await render(progress);
    const line = row(container, example.source);
    const outcome = line?.querySelector(".sweep-outcome");
    expect(line?.querySelector(".sweep-mark")?.textContent).toBe("⚠");
    expect(line?.getAttribute("data-tone")).toBe("warn");
    expect(outcome?.textContent).toBe(example.outcome);
    expect(outcome?.getAttribute("aria-description")).toBe(example.detail);
    expect(line?.querySelector(".sweep-why")?.textContent).toBe(example.failure);
    expect(line?.textContent).not.toMatch(/rest read|Today will say|could not complete/);
    expect(failedCount(progress)).toBe(1);
    expect(container.querySelector(".sweep-meta")?.textContent).toMatch(/· 1 source failed$/);
  },
);

it("tones one bar segment per source like its row, with no percentage or countdown", async () => {
  const { container } = await render(midSweep());
  const bar = container.querySelector(".sweep-bar");
  expect(bar?.getAttribute("aria-hidden")).toBe("true");
  expect([...(bar?.children ?? [])].map((segment) => segment.getAttribute("data-tone"))).toEqual([
    "ok",
    "ok",
    "ok",
    "warn",
    "ok",
    "ok",
    "warn",
    "warn",
    "bad",
    "run",
    "wait",
    "wait",
  ]);
  expect(bar?.textContent).toBe("");
  expect(container.textContent).not.toMatch(/%|left|remaining/);
});

it("puts a sign-in failure's reason on the next line with Open Settings, branching on the code", async () => {
  const { container, onOpenSettings } = await render(midSweep());
  const upstream = row(container, "upstream");
  expect(upstream?.querySelector(".sweep-why")?.textContent).toBe(
    "GitLab refused a read. Check your glab sign-in in Settings.Open Settings",
  );
  await act(async () => upstream?.querySelector("button")?.click());
  expect(onOpenSettings).toHaveBeenCalledOnce();
  const other = await render(
    withSource({
      source: "upstream",
      state: "failed",
      startedAt: after(117),
      endedAt: after(118),
      code: "unavailable",
      reason: "glab is not signed in, says GitLab",
    }),
  );
  const failed = row(other.container, "upstream");
  expect(failed?.querySelector("button")).toBeNull();
  expect(failed?.querySelector(".sweep-why")?.textContent).toBe(
    "glab is not signed in, says GitLab. Today will say what is missing.",
  );
});

it("says still reading past a minute and counts the meta line's sources failed", async () => {
  const progress = midSweep();
  const { container } = await render(
    SweepProgressSchema.parse({
      ...progress,
      sources: progress.sources.map((source) =>
        source.source === "auth"
          ? { ...source, state: "failed", code: "timeout", reason: "gh did not answer" }
          : source,
      ),
    }),
    186,
  );
  expect(row(container, "radar")?.querySelector(".sweep-outcome")?.textContent).toBe(
    "still reading · 1\u00a0min 10\u00a0s",
  );
  expect(container.querySelector(".sweep-meta")?.textContent).toBe(
    "3\u00a0min 6\u00a0s so far · 2 sources failed",
  );
});

it("tells a throttled source to wait for its resume time under the meta line", async () => {
  const { container } = await render(
    withSource({
      source: "radar",
      state: "throttled",
      startedAt: after(116),
      code: "throttled",
      reason: "Rate limited.",
      resumeAt: "2026-11-09T08:04:00Z",
    }),
  );
  expect(row(container, "radar")?.querySelector(".sweep-outcome")?.textContent).toBe(
    "reading · 14\u00a0s",
  );
  expect(container.querySelector(".sweep-throttled")?.textContent).toBe(
    `GitLab asked SPI Code to slow down. Resumes at ${clock("2026-11-09T08:04:00Z")}.`,
  );
  const github = await render(
    withSource({
      source: "security",
      state: "throttled",
      startedAt: after(120),
      code: "throttled",
      reason: "Rate limited.",
      resumeAt: "2026-11-09T08:04:00Z",
    }),
  );
  expect(github.container.querySelector(".sweep-throttled")?.textContent).toBe(
    `GitHub asked SPI Code to slow down. Resumes at ${clock("2026-11-09T08:04:00Z")}.`,
  );
});

it("marks not-due and put-off sources, with a put-off reason on the next line", async () => {
  const progress = midSweep();
  const { container } = await render(
    SweepProgressSchema.parse({
      ...progress,
      sources: [
        { source: "auth", state: "skipped" },
        {
          source: "fleet",
          state: "deferred",
          code: "cadence",
          reason: "Read less often",
          resumeAt: "2026-11-09T09:30:00Z",
        },
        { source: "github", state: "reading", startedAt: after(125) },
      ],
    }),
  );
  expect(all(container, ".sweep-outcome")).toEqual([
    "not due",
    `put off · after ${clock("2026-11-09T09:30:00Z")}`,
    "reading · 5\u00a0s",
  ]);
  expect(all(container, ".sweep-mark")).toEqual(["–", "–", "◐"]);
  expect(
    [...container.querySelectorAll(".sweep-segment")].map((s) => s.getAttribute("data-tone")),
  ).toEqual(["idle", "warn", "run"]);
  expect(row(container, "auth")?.getAttribute("data-tone")).toBe("idle");
  expect(row(container, "fleet")?.querySelector(".sweep-why")?.textContent).toBe(
    "Read less often.",
  );
  expect(container.querySelector(".sweep-meta")?.textContent).toBe("2\u00a0min 10\u00a0s so far");
});

it("says how long a source that gave no read had been reading", () => {
  const times = { source: "history", startedAt: after(0), endedAt: after(40) };
  const text = (source: Parameters<typeof sourceOutcome>[0]) => sourceOutcome(source, 0).text;
  expect(text({ ...times, state: "failed", code: "other", reason: "Timed out." })).toBe(
    "failed · 40\u00a0s",
  );
  expect(text({ ...times, state: "deferred", code: "throttled", reason: "Slow down." })).toBe(
    "put off · 40\u00a0s",
  );
});
