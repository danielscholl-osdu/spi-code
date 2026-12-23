// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import { stepSaid, stepWords, threadReads, turnSources } from "./thread-steps.js";
import type { ThreadWireEvent } from "./threads.js";

const sweep = (over: object = {}) =>
  JSON.stringify({
    place: "Service storage",
    sweptAt: "2026-12-12T01:21:52.516Z",
    read: "read",
    areas: [
      { area: "github", state: "fresh", observedAt: "2026-12-12T01:22:00.369Z" },
      { area: "upstream", state: "fresh", observedAt: "2026-12-12T00:57:45.862Z" },
      { area: "radar", state: "fresh", observedAt: "2026-12-12T00:52:07.313Z" },
      { area: "security", state: "fresh", observedAt: "2026-12-12T01:04:19.432Z" },
    ],
    reading: { headline: "Sync PR #108 waits for review." },
    ...over,
  });

const call = (
  sequence: number,
  name: string,
  args: unknown,
  result: unknown,
  turnId = "t",
  outcome: "completed" | "failed" = "completed",
) =>
  [
    {
      threadId: "x",
      at: sequence,
      sequence,
      turnId,
      type: "tool.started",
      callId: `c${sequence}`,
      name,
      kind: "tool",
      arguments: args,
    },
    {
      threadId: "x",
      at: sequence + 1,
      sequence: sequence + 1,
      turnId,
      type: "tool.finished",
      callId: `c${sequence}`,
      outcome,
      result,
      resultBytes: 1,
      durationMs: 1,
    },
  ] as ThreadWireEvent[];

it("names a read by its page, and a tool it has no words for by its own name", () => {
  expect(stepWords("spi_line", "tool", { service: "storage" })).toEqual({
    busy: "Reading storage's service page",
    done: "Read storage's service page",
    place: { kind: "service", service: "storage" },
  });
  expect(stepWords("spi_inspect", "tool", { id: "station:storage:lane" }).done).toBe(
    "Checked storage's Stack lane",
  );
  expect(stepWords("spi_inspect", "tool", { id: "alert:7" }).done).toBe(
    "Checked one item in the sweep",
  );
  expect(stepWords("view", "tool", { path: "/work/a/QueryRepository.java" }).busy).toBe(
    "Reading QueryRepository.java",
  );
  expect(stepWords("new_tool", "tool", null).done).toBe("Used new tool");
  expect(stepWords("shell", "command", { command: "mvn -q test\necho done" }).done).toBe(
    "Ran mvn -q test",
  );
});

it("says a read's headline and that it was only partly read, and nothing for a result cut short", () => {
  expect(stepSaid("spi_line", "completed", sweep())).toBe("Sync PR #108 waits for review.");
  expect(stepSaid("spi_line", "completed", sweep({ read: "partly read" }))).toBe(
    "Sync PR #108 waits for review. This page was only partly read.",
  );
  expect(stepSaid("spi_line", "completed", sweep().slice(0, 90))).toBeUndefined();
  expect(stepSaid("view", "failed", "Path does not exist\nstack")).toBe("Path does not exist");
});

it("dates an answer by its turn's own sweep reads and names the areas read well before it", () => {
  const events = [
    ...call(1, "spi_line", { service: "storage" }, sweep()),
    ...call(3, "spi_line", {}, sweep({ sweptAt: "2026-12-13T01:00:00Z" }), "other"),
  ];
  expect(turnSources(events, "t")).toEqual({
    sweptAt: "2026-12-12T01:21:52.516Z",
    late: [
      { area: "upstream", observedAt: "2026-12-12T00:52:07.313Z" },
      { area: "security", observedAt: "2026-12-12T01:04:19.432Z" },
    ],
    partial: false,
  });
  expect(turnSources(call(1, "view", { path: "a" }, "text"), "t")).toBeUndefined();
});

it("calls a sweep partial when an area failed or its result was cut before the read could be proved", () => {
  const failed = sweep({
    read: "partly read",
    areas: [{ area: "security", state: "failed", observedAt: "2026-12-12T01:21:50Z" }],
  });
  expect(turnSources(call(1, "spi_line", {}, failed), "t")).toMatchObject({
    partial: true,
    late: [{ area: "security", failed: true }],
  });
  expect(turnSources(call(1, "spi_line", {}, sweep().slice(0, 120)), "t")).toEqual({
    sweptAt: "2026-12-12T01:21:52.516Z",
    late: [],
    partial: true,
  });
  expect(turnSources(call(1, "spi_line", {}, sweep(), "t", "failed"), "t")).toBeUndefined();
});

it("lists what the thread read, newest first, without the host's own calls or its edits", () => {
  const events = [
    ...call(1, "workspace.reading", null, { head: "a" }),
    ...call(3, "spi_line", { service: "storage" }, sweep()),
    ...call(5, "edit", { path: "A.java" }, "ok"),
    ...call(7, "view", { path: "A.java" }, "text"),
  ];
  expect(threadReads(events).map(({ words, sweptAt }) => [words, sweptAt])).toEqual([
    ["Read A.java", undefined],
    ["Read storage's service page", "2026-12-12T01:21:52.516Z"],
  ]);
});
