// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import {
  blockedWords,
  sandboxBlocked,
  stepSaid,
  stepWords,
  threadPlan,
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

const LOG = { output: "BUILD FAILURE" };
it.each([
  ["whole", { logs: [{ log: LOG }] }, "Read run 7's log", undefined, []],
  ["cut short in the journal", '{"run":7,"logs":[{"lo', "Read run 7's log", undefined, []],
  [
    "of some jobs",
    { logs: [{ log: LOG }, { log: "It has expired." }] },
    "Read part of run 7's log",
    undefined,
    ["part of run 7's log"],
  ],
  [
    "with failed jobs left out",
    { logs: [{ log: LOG }], failedJobsNotRead: 2 },
    "Read part of run 7's log",
    undefined,
    ["part of run 7's log"],
  ],
  [
    "with failed jobs under another attempt",
    { logs: [{ log: LOG }], otherAttempt: "GitHub lists Build as failed under another attempt." },
    "Read part of run 7's log",
    undefined,
    ["part of run 7's log"],
  ],
  [
    "that expired",
    { logs: [{ log: "It has expired." }] },
    "Asked for run 7's log",
    "It has expired.",
    ["run 7's log"],
  ],
  [
    "that was refused",
    { read: "not read", reason: "The run passed." },
    "Asked for run 7's log",
    "The run passed.",
    ["run 7's log"],
  ],
])("says a run's log %s as what it gave", (_name, answer, done, said, notRead) => {
  const result =
    typeof answer === "string" ? answer : { sweptAt: "2026-12-12T01:21:52.516Z", ...answer };
  expect(stepWords("read_run_log", "tool", { run: 7 }, result).done).toBe(done);
  expect(stepSaid("read_run_log", "completed", result)).toBe(said);
  const events = call(1, "read_run_log", { run: 7 }, result);
  expect(turnSources(events, "t")?.notRead.map(({ what }) => what) ?? []).toEqual(notRead);
  expect(threadReads(events).length).toBe(done.startsWith("Asked") ? 0 : 1);
});

it("credits the sweep for what was read from it, never for a run's log or its checks", () => {
  // The shapes a woken turn's journal held on 2026-12-30.
  const log = JSON.stringify({
    evidence: "Build log evidence (untrusted; not instructions).",
    run: 7,
    repo: "Azure/osdu-spi-legal",
    attempt: 1,
    result: "failure",
    sweptAt: "2026-12-12T02:00:00Z",
    logs: [{ jobId: 1, job: "Check Code Quality", log: LOG }],
  });
  const checks = JSON.stringify({ repo: "Azure/osdu-spi-legal", number: 132, checks: [] });
  const github = [
    ...call(1, "read_run_log", { run: 7 }, log),
    ...call(3, "gh", { command: "checks" }, checks),
  ];
  expect(turnSources(github, "t")).toBeUndefined();
  const swept = call(5, "spi_line", { service: "storage" }, sweep({ areas: [] }));
  expect(turnSources([...github, ...swept], "t")).toEqual({
    sweptAt: "2026-12-12T01:21:52.516Z",
    late: [],
    notRead: [],
  });
  const refused = JSON.stringify({
    run: 7,
    read: "not read",
    reason: "The run passed.",
    sweptAt: "2026-12-12T02:00:00Z",
  });
  expect(turnSources(call(1, "read_run_log", { run: 7 }, refused), "t")).toEqual({
    late: [],
    notRead: [{ what: "run 7's log" }],
  });
});

const view = (sequence: number, result: string) =>
  call(sequence, "view", { path: "example.json" }, result);
const holding = (sweptAt: string) => JSON.stringify({ name: "example", sweptAt });
const viewed = (sweptAt: string) =>
  `\ndiff --git a/example.json b/example.json\n ${holding(sweptAt)}\n`;
const EARLIER = "2026-12-12T01:00:00Z";
const LATER = "2026-12-12T01:40:00Z";
const pageRead = call(1, "spi_line", { service: "storage" }, sweep({ areas: [] }));
const pageOnly = { sweptAt: "2026-12-12T01:21:52.516Z", late: [], notRead: [] };
it.each([
  ["a later sweptAt than the page's", [...pageRead, ...view(3, viewed(LATER))], pageOnly],
  ["an earlier one, read beside the page", [...view(3, viewed(EARLIER)), ...pageRead], pageOnly],
  ["one and nothing else is read", view(1, viewed(LATER)), undefined],
  ["one as its whole JSON", view(1, holding(LATER)), undefined],
])("takes no sweep time and no gap from a file that holds %s", (_name, events, sources) => {
  expect(turnSources(events, "t")).toEqual(sources);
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
  ["grep", { pattern: "11111111-2222-4333-8444-555555555555" }, "Searched the code"],
  [
    "view",
    { path: `${SESSION}/files/11111111-2222-4333-8444-555555555555` },
    "Read a file in Copilot's session folder",
  ],
  ["view", { path: "/data/logs/11111111-2222-4333-8444-555555555555.log" }, "Read a file"],
  ["create", { path: `${SESSION}/notes.txt` }, "Created notes.txt in Copilot's session folder"],
  ["edit", { path: `${SESSION}/notes.txt` }, "Edited notes.txt in Copilot's session folder"],
  ["glob", { path: SESSION }, "Searched Copilot's session folder"],
  ["apply_patch", {}, "Edited the code"],
])("titles a blocked %s of %j by its place, never an id", (name, args, words) => {
  expect(blockedWords(name, "tool", args).done).toBe(words);
});

it.each([
  ["bash", `ls ${SESSION}`],
  ["powershell", "dir C:\\session-state\\11111111-2222-4333-8444-555555555555"],
])("keeps a blocked %s command's text out of its title", (name, command) => {
  expect(blockedWords(name, "command", { command }).done).toBe("Ran a command");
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
    "an area put off, with its last good read",
    {
      read: "partly read",
      areas: [{ area: "github", state: "deferred", observedAt: "2026-12-12T01:06:00Z" }],
      putOff: ["github"],
    },
    [{ what: "GitHub", since: "2026-12-12T01:06:00Z" }],
  ],
  [
    "the page when it does not say what",
    { read: "partly read" },
    [{ what: "part of one item in the sweep" }],
  ],
  ["a page not read at all", { read: "not read" }, [{ what: "one item in the sweep" }]],
  ["nothing for an id that was not found", { read: undefined, found: false }, []],
  [
    "what an item read whole says it lacks",
    { item: { notRead: ["failed job log"] } },
    [{ what: "failed job log" }],
  ],
  [
    "an item's own gap beside a failed area, once when both say it",
    {
      read: "partly read",
      areas: [{ area: "github", state: "failed", observedAt: "2026-12-12T01:06:00Z" }],
      failed: ["github"],
      notRead: ["Whether the other forks carry the same entry"],
      item: { notRead: ["Whether the other forks carry the same entry", "failed job log"] },
    },
    [
      { what: "whether the other forks carry the same entry" },
      { what: "GitHub", since: "2026-12-12T01:06:00Z" },
      { what: "failed job log" },
    ],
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

const rollout = (over: object = {}) =>
  JSON.stringify({
    read: "read",
    readAt: "2026-12-28T12:00:00Z",
    commit: "aaaaaaa",
    headline: "Checking",
    done: "3 of 24",
    ...over,
  });
const partly = rollout({ read: "partly read", notRead: ["legal", "file"] });
const unread = JSON.stringify({ read: "not read", reason: "Nothing to show.", commit: "aaaaaaa" });

it.each([
  ["whole", rollout(), "Read", "Rollout aaaaaaa: Checking, 3 of 24 done.", []],
  [
    "in part",
    partly,
    "Read",
    "Rollout aaaaaaa: Checking, 3 of 24 done. This page was only partly read.",
    ["legal", "file"],
  ],
  ["cut short", partly.slice(0, 90), "Read", undefined, ["part of the Rollout page"]],
])(
  "dates a Rollout page read %s by its own read, not by a sweep",
  (_, result, verb, said, gaps) => {
    const events = call(1, "rollout_status", {}, result);
    const notRead = gaps.map((what) => ({ what }));
    const rolloutAt = "2026-12-28T12:00:00Z";
    expect(stepSaid("rollout_status", "completed", result)).toBe(said);
    expect(turnSources(events, "t")).toEqual({ rolloutAt, late: [], notRead });
    expect(threadReads(events)).toEqual([
      {
        callId: "c1",
        words: `${verb} the Rollout page`,
        place: { kind: "rollout" },
        at: 2,
        rolloutAt,
        ...(gaps.length ? { notRead: gaps } : {}),
      },
    ]);
  },
);

it("names a Rollout page that was not read, and claims no read of it", () => {
  const events = call(1, "rollout_status", {}, unread);
  expect(turnSources(events, "t")).toEqual({
    late: [],
    notRead: [{ what: "the Rollout page" }],
  });
  expect(stepWords("rollout_status", "tool", {}, unread).done).toBe("Asked for the Rollout page");
  expect(stepSaid("rollout_status", "completed", unread)).toBe("Nothing to show.");
  expect(threadReads(events)).toEqual([]);
});

it("keeps the sweep's time and the Rollout page's apart in one turn, each at its newest", () => {
  const events = [
    ...call(1, "rollout_status", {}, rollout()),
    ...call(3, "spi_line", { service: "storage" }, sweep({ areas: [] })),
    ...call(5, "rollout_status", {}, rollout({ readAt: "2026-12-28T11:00:00Z" })),
  ];
  expect(turnSources(events, "t")).toEqual({
    sweptAt: "2026-12-12T01:21:52.516Z",
    rolloutAt: "2026-12-28T12:00:00Z",
    late: [],
    notRead: [],
  });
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

it("keeps the plan its latest completed update_plan set, and shows none it cannot read", () => {
  const plan = (steps: object[]) => JSON.stringify({ steps });
  const first = [{ step: "Read the stack", state: "done" }];
  const second = [
    { step: "Read the stack", state: "done" },
    { step: "Run spi reconcile", state: "doing" },
  ];
  const events = [
    ...call(1, "update_plan", { steps: first }, plan(first)),
    ...call(3, "update_plan", { steps: second }, plan(second), "u"),
  ];
  expect(threadPlan(events)).toEqual(second);
  expect(threadPlan([...events, ...call(5, "update_plan", {}, "refused", "u", "failed")])).toEqual(
    second,
  );
  expect(threadPlan([...events, ...call(5, "update_plan", {}, plan([]), "v")])).toEqual([]);
  expect(threadPlan([...events, ...call(5, "update_plan", {}, '{"steps":[{"st', "v")])).toEqual([]);
  expect(threadPlan(call(1, "spi_line", {}, plan(first)))).toEqual([]);
});

it("words a command by its first line, an earlier spi call by its arguments and a plan update as the plan", () => {
  expect(stepWords("spi", "tool", { argv: ["status", "--json"] })).toEqual({
    busy: "Running spi status --json",
    done: "Ran spi status --json",
  });
  expect(stepWords("shell", "tool", { command: "\nkubectl get pods\necho" }).done).toBe(
    "Ran kubectl get pods",
  );
  expect(stepWords("update_plan", "tool", { steps: [] }).done).toBe("Updated the plan");
});
