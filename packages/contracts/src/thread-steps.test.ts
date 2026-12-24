// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import {
  blockedWords,
  sandboxBlocked,
  stepSaid,
  stepWords,
  threadReads,
  turnSources,
} from "./thread-steps.js";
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
  expect(stepWords("read_run_log", "tool", { run: 123 }).done).toBe("Read run 123's log");
  expect(stepWords("read_run_log", "tool", {}).busy).toBe("Reading the failed jobs' logs");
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
  expect(
    stepSaid("read_run_log", "completed", { run: 1, read: "not read", reason: "It passed." }),
  ).toBe("It passed.");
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
    notRead: [],
  });
  expect(turnSources(call(1, "view", { path: "a" }, "text"), "t")).toBeUndefined();
});

const SESSION = "/data/copilot/session-state/11111111-2222-4333-8444-555555555555";

it.each([
  ["view", { path: SESSION }, "Read Copilot's session folder"],
  ["view", { path: `${SESSION}/` }, "Read Copilot's session folder"],
  [
    "view",
    { path: `${SESSION}/checkpoints/index.md` },
    "Read index.md in Copilot's session folder",
  ],
  [
    "view",
    { path: "C:\\data\\session-state\\11111111-2222-4333-8444-555555555555" },
    "Read Copilot's session folder",
  ],
  ["view", { path: "/data/thread-temp/11111111-2222-4333-8444-555555555555" }, "Read a folder"],
  ["view", { path: "/etc/hosts" }, "Read hosts"],
  ["grep", { pattern: "token", path: SESSION }, "Searched Copilot's session folder"],
  ["grep", { pattern: "token", paths: "/etc" }, "Searched etc"],
  ["glob", { pattern: "**/*.md" }, "Looked for files"],
])("titles a blocked %s of %j by its place, never an id", (name, args, words) => {
  expect(blockedWords(name, "tool", args).done).toBe(words);
});

it("knows a sandbox refusal by the host's mark, or by its text in an older journal", () => {
  const finished = (over: object) =>
    ({ ...call(1, "view", {}, "Path does not exist", "t", "failed")[1], ...over }) as Extract<
      ThreadWireEvent,
      { type: "tool.finished" }
    >;
  const old = "<sandbox is active and blocked this command. Do not attempt workarounds>";
  expect(sandboxBlocked(finished({}))).toBe(false);
  expect(sandboxBlocked(finished({ blocked: "sandbox" }))).toBe(true);
  expect(sandboxBlocked(finished({ result: old }))).toBe(true);
  expect(sandboxBlocked(finished({ outcome: "completed", result: old }))).toBe(false);
});

it.each([
  [
    "gaps a page counts, once each",
    { read: "partly read", notRead: ["merge request diffs: 1 fork", "sync range: 2 forks"] },
    [{ what: "merge request diffs (1 fork)" }, { what: "sync range (2 forks)" }],
  ],
  [
    "an area with nothing kept",
    { read: "partly read", areas: [{ area: "radar", state: "unread" }], notRead: ["radar"] },
    [{ what: "upstream" }],
  ],
  [
    "a security list",
    { read: "partly read", listsNotRead: ["Dependabot alerts in Azure/osdu-spi-legal"] },
    [{ what: "Dependabot alerts in Azure/osdu-spi-legal" }],
  ],
  [
    "part of an area whose read was cut",
    { areas: [{ area: "runs", state: "incomplete", observedAt: "2026-12-12T01:21:50Z" }] },
    [{ what: "part of runs" }],
  ],
  [
    "the page when it does not say what",
    { read: "partly read" },
    [{ what: "part of one item in the sweep" }],
  ],
  ["a page not read at all", { read: "not read" }, [{ what: "one item in the sweep" }]],
  ["nothing for an id that was not found", { read: undefined, found: false }, []],
  ["nothing for a run log read whole", { read: undefined, logs: [{ log: { output: "x" } }] }, []],
  [
    "a run log GitHub did not give",
    { read: undefined, logs: [{ log: "It has expired." }] },
    [{ what: "part of one item in the sweep" }],
  ],
])("names what a turn did not read: %s", (_name, over, notRead) => {
  const result = sweep({ areas: [], ...over });
  const events = [
    ...call(1, "spi_inspect", { id: "x" }, result),
    ...call(3, "spi_inspect", { id: "x" }, result),
  ];
  expect(turnSources(events, "t")?.notRead).toEqual(notRead);
});

it("names an area that failed with its last read, and a page whose result was cut short", () => {
  const failed = sweep({
    read: "partly read",
    failed: ["security"],
    areas: [{ area: "security", state: "failed", observedAt: "2026-12-12T01:21:50Z" }],
  });
  expect(turnSources(call(1, "spi_line", {}, failed), "t")).toMatchObject({
    late: [],
    notRead: [{ what: "security", since: "2026-12-12T01:21:50Z" }],
  });
  expect(turnSources(call(1, "spi_line", {}, sweep().slice(0, 120)), "t")).toEqual({
    sweptAt: "2026-12-12T01:21:52.516Z",
    late: [],
    notRead: [{ what: "part of a service page" }],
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
