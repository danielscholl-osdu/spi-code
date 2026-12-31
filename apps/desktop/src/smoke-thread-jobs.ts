// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CheckRead,
  type CheckRow,
  type JobSummary,
  type Message,
  PROTOCOL_VERSION,
  parseMessage,
  type RequestChecks,
  type ThreadWireEvent,
  type ViewSnapshot,
} from "@spi-code/contracts";
import type { BrowserWindow, IpcMain, IpcMainEvent } from "electron";

type Payload<T extends Message["type"]> = Extract<Message, { type: T }>["payload"];
type Summary = Payload<"threads.result">["threads"][number];
type Definition = Summary["thread"];
type Checks = Omit<RequestChecks, "threadId">;
type Ended = Extract<JobSummary, { state: "ended" }>;

/** 09:06:10 in the smoke's time zone, on the day of its sweep. */
const at = (time: string) => Date.parse(`2026-11-06T${time}-06:00`);
const HEAD = `3f9c2ab${"0".repeat(33)}`;
const NEXT = `7d2e9f1${"0".repeat(33)}`;
const OTHER = `9b1e04c${"0".repeat(33)}`;
const FORK = "Azure/osdu-spi-legal";
const PULL = `https://github.com/${FORK}/pull/132`;
const REQUEST = {
  forge: "github",
  repository: FORK,
  requestNumber: 132,
  url: PULL,
  draft: false,
} as const;
const OUTPUT = "[INFO] Running org.opengroup.osdu.legal.acceptance.ListLegalTagApiAcceptanceTests";

const branched = (branch: string, target: "fork-main" | "upstream" = "fork-main") =>
  ({ target, branch, baseRef: "origin/main", worktree: "/worktree", head: HEAD }) as const;

interface Scene {
  name: string;
  now: number;
  thread: Partial<Definition>;
  status?: Summary["status"];
  unread?: true;
  events?: readonly ThreadWireEvent[];
  jobs?: readonly JobSummary[];
  /** Ended commands whose log the host no longer holds. */
  dropped?: readonly string[];
  checks?: Checks;
  changed?: boolean;
  publication?: Payload<"thread.publication.result">["publication"];
  /** Only the card is captured. */
  card?: true;
  width?: number;
  height?: number;
  /** Clicked in order once the thread is drawn. */
  press?: readonly string[];
  /** Escape then closes the card, gives focus back to the chip and stops nothing. */
  escapes?: true;
  /** The host goes away once the thread is drawn. */
  lost?: true;
  /** What the sweep says of PR #132; absent when it holds no such request. */
  swept?: { state: "open" } | { state: "merged" | "closed"; finishedAt: string };
  /** Drawn before the capture. */
  shows: readonly string[];
  hides?: readonly string[];
}

type Unstamped = ThreadWireEvent extends infer E
  ? E extends ThreadWireEvent
    ? Omit<E, "threadId" | "sequence">
    : never
  : never;
const journal = (events: readonly Unstamped[]) =>
  events.map((event, index) => ({
    ...event,
    threadId: "scene",
    sequence: index + 1,
  })) as ThreadWireEvent[];

const row = (group: CheckRow["group"], name: string): CheckRow => ({
  name,
  group,
  link: `https://github.com/${FORK}/actions/runs/1/job/${name.length}`,
});
const FAILED = ["Check Code Quality", "CodeQL", "Deploy and Test", "Validate"];
const rows = (failed: number, running: number, done: number) => [
  ...FAILED.slice(0, failed).map((name) => row("failed", name)),
  ...Array.from({ length: running }, (_, index) => row("running", `Build ${index + 1}`)),
  ...Array.from({ length: done }, (_, index) => row("passed", `Test ${index + 1}`)),
];
const read = (time: string, counts: [number, number, number], head = HEAD): CheckRead => ({
  state: "read",
  at: at(time),
  head,
  settled: counts[1] === 0,
  rows: rows(...counts),
});
const checks = (
  value: CheckRead | null,
  state: "open" | "draft" | "merged" | "closed" = "open",
): Checks => ({
  request: {
    forge: "github",
    repository: FORK,
    number: 132,
    ...(value?.state === "read" ? { state, base: "main" } : {}),
  },
  read: value,
});

const key = (jobId: string) => ({ threadId: "scene", jobId });
const command = (jobId: string, argv: string[], started: string) => ({
  ...key(jobId),
  kind: "command" as const,
  argv,
  startedAt: at(started),
  elapsedMs: 0,
});
const wait = (jobId: string, started: string, head = HEAD, number = 132, repository = FORK) => ({
  ...key(jobId),
  kind: "wait" as const,
  argv: ["checks", "wait"],
  wait: { forge: "github" as const, repository, number, head },
  startedAt: at(started),
  elapsedMs: 0,
});
const ended = (
  job: ReturnType<typeof command> | ReturnType<typeof wait>,
  time: string,
  ending: NonNullable<Ended["ending"]>,
  more: Partial<Ended> = {},
): Ended => ({
  ...job,
  state: "ended",
  endedAt: at(time),
  outcome:
    ending === "exited" || ending === "passed" || ending === "no_checks"
      ? "succeeded"
      : ["stopped", "cancelled", "quit", "head_moved"].includes(ending)
        ? "cancelled"
        : "failed",
  exitCode: ending === "exited" ? 0 : null,
  ending,
  delivery: "given",
  ...more,
});

const LEGAL = command("legal", ["test", "legal"], "09:04:00");
const RUNNING: JobSummary = { ...LEGAL, state: "running", lastLine: OUTPUT };
const QUEUED: JobSummary = {
  ...command("storage", ["test", "storage"], "09:06:00"),
  state: "queued",
  queuedAt: at("09:06:00"),
};
const WAITING: JobSummary = { ...wait("checks", "08:53:00"), state: "running" };
const WAIT_FAILED = ended(wait("checks", "08:53:00"), "08:59:02", "failed", {
  checks: read("08:59:02", [1, 0, 14]),
  delivery: "reported",
  reportedAt: at("08:59:20"),
});
const RAN = ended(LEGAL, "09:07:44", "exited", {
  lastLine: "Tests run: 86, Failures: 0, Errors: 0, Skipped: 3",
});

const TITLE =
  "Fix a small wording issue in the README, open a pull request, and wait for its checks";
const BRANCH = "spi/readme-wording";
const OWN: Partial<Definition> = {
  scope: "legal",
  title: TITLE,
  landsIn: branched(BRANCH),
  request: REQUEST,
  pushedHead: HEAD,
};

const turn = (
  id: string,
  started: string,
  finished: string | undefined,
  prompt: string | undefined,
  answer: string | undefined,
  steps: readonly Unstamped[] = [],
): Unstamped[] => [
  ...(prompt
    ? [
        {
          type: "message.sent",
          at: at(started),
          messageId: `m-${id}`,
          message: { prompt, fusionTier: "high" },
        } as Unstamped,
      ]
    : []),
  {
    type: "turn.started",
    at: at(started),
    turnId: id,
    messageId: `m-${id}`,
    ...(prompt ? {} : { host: true as const }),
  },
  ...steps,
  ...(answer
    ? [{ type: "assistant.delta", at: at(finished ?? started), turnId: id, text: answer } as const]
    : []),
  ...(finished
    ? [{ type: "turn.finished", at: at(finished), turnId: id, outcome: "completed" } as const]
    : []),
];
const editing = (turnId: string, time: string, done = false): Unstamped[] => [
  {
    type: "tool.started",
    at: at(time),
    turnId,
    callId: "edit",
    name: "edit",
    kind: "tool",
    arguments: { path: "README.md" },
  },
  ...(done
    ? [
        {
          type: "tool.finished",
          at: at(time),
          turnId,
          callId: "edit",
          outcome: "completed",
          result: null,
          resultBytes: 4,
          durationMs: 100,
        } as const,
      ]
    : []),
];
const spi = (turnId: string, time: string, argv: string[], jobId: string): Unstamped[] => [
  {
    type: "tool.started",
    at: at(time),
    turnId,
    callId: `call-${jobId}`,
    name: "spi",
    kind: "tool",
    arguments: { argv },
  },
  {
    type: "tool.finished",
    at: at(time),
    turnId,
    callId: `call-${jobId}`,
    outcome: "completed",
    result: { state: "running", jobId },
    resultBytes: 40,
    durationMs: 100,
  },
];
const CREATED = {
  type: "thread.created",
  at: at("08:52:00"),
  thread: { scope: "legal", title: TITLE },
} as const;
const FIRST = [
  CREATED,
  ...turn(
    "t1",
    "08:52:40",
    "08:53:01",
    "Fix a small wording issue in the README, open a pull request, and wait for its checks.",
    `Opened [PR #132](${PULL}) to clarify that the 2.0.0 version bump doesn't by itself indicate a breaking change. I'll report here when its checks end.`,
    [
      { type: "thread.landed", at: at("08:52:50"), landsIn: branched(BRANCH) },
      ...editing("t1", "08:52:51", true),
      {
        type: "thread.pushed",
        at: at("08:53:00"),
        by: "copilot",
        head: HEAD,
        request: REQUEST,
        branch: BRANCH,
        remote: "origin",
        opened: true,
      },
    ],
  ),
];
const SECOND = [
  ...FIRST,
  ...turn(
    "t2",
    "08:59:03",
    "08:59:08",
    undefined,
    `**Check Code Quality failed on** [PR #132](${PULL}); 8 checks passed and 6 were skipped. It stopped at its lint step: \`README.md\` line 42 runs past the line length limit. I can rewrap the line and push again.`,
  ),
  ...turn(
    "t3",
    "09:03:56",
    "09:04:00",
    "Leave that for now. Run the legal tests against my stack.",
    undefined,
    spi("t3", "09:04:00", ["test", "legal"], "legal"),
  ),
];
const REPORTED = [
  ...SECOND,
  ...turn(
    "t4",
    "09:07:45",
    "09:07:51",
    undefined,
    "**The legal tests pass on your stack:** 86 run, 0 failed, 3 skipped, in 3m 44s. PR #132 still has its failed check.",
  ),
];
const PUSHED_AGAIN: Unstamped = {
  type: "thread.pushed",
  at: at("09:02:30"),
  by: "copilot",
  head: NEXT,
  request: REQUEST,
  branch: BRANCH,
  remote: "origin",
};
const FAILED_READ = checks(read("08:59:02", [1, 0, 14]));

const command2 = {
  now: at("09:06:10"),
  thread: OWN,
  events: journal(SECOND),
  jobs: [WAIT_FAILED, RUNNING],
  checks: FAILED_READ,
} as const;
const quiet = {
  now: at("09:09:00"),
  thread: OWN,
  events: journal(REPORTED),
  checks: FAILED_READ,
  jobs: [
    WAIT_FAILED,
    { ...RAN, delivery: "reported" as const, reportedAt: at("09:07:51") } satisfies Ended,
  ],
};
const strip = (
  name: string,
  now: string,
  value: Checks,
  shows: readonly string[],
  more: Partial<Scene> = {},
): Scene => ({
  name: `7-${name}`,
  now: at(now),
  thread: OWN,
  checks: value,
  card: true,
  shows,
  ...more,
});
const edit = (branch: string): Unstamped[] => [
  CREATED,
  ...turn("t1", "08:52:40", undefined, "Fix a small wording issue in the README.", undefined, [
    { type: "thread.landed", at: at("08:52:44"), landsIn: branched(branch) },
    ...editing("t1", "08:52:46"),
  ]),
];

/** Each drawn state of the approved thread card, by the number of its frame in the mock. */
export const THREAD_JOB_SCENES: readonly Scene[] = [
  {
    name: "1-waiting",
    now: at("08:55:26"),
    thread: OWN,
    status: "Waiting on a job",
    events: journal(FIRST),
    jobs: [WAITING],
    checks: checks(read("08:55:20", [0, 6, 9])),
    shows: ["PR #132's checks", "Waiting · 2m 26s", "head 3f9c2ab", "6 running · 9 done"],
    hides: ["Show card"],
  },
  {
    ...command2,
    name: "2-command",
    status: "Waiting on a job",
    shows: ["spi test legal", "Running · 2m 10s", "1 failed on 3f9c2ab", "14 done · read 08:59"],
    hides: ["Show card"],
  },
  { ...quiet, name: "2-idle", card: true, shows: ["1 failed"], hides: ["Ended"] },
  {
    ...quiet,
    name: "2-opened",
    card: true,
    press: [".rail-fold"],
    shows: ["Upstream · GitLab · read only"],
  },
  {
    ...command2,
    name: "2-together",
    status: "Waiting on a job",
    now: at("09:06:10"),
    jobs: [{ ...WAITING, startedAt: at("09:03:44") }, RUNNING, QUEUED],
    checks: checks(read("09:06:00", [1, 6, 8])),
    shows: ["Stop waiting", "queued 09:06", "1 failed · 6 running · 8 done"],
  },
  {
    name: "2-other-request",
    now: at("09:06:10"),
    thread: { scope: "program", title: "Watch the storage sync" },
    status: "Waiting on a job",
    jobs: [{ ...wait("sync", "09:05:05", OTHER, 88, "Azure/osdu-spi-storage"), state: "running" }],
    card: true,
    shows: ["PR #88's checks", "Azure/osdu-spi-storage · head 9b1e04c"],
  },
  {
    ...quiet,
    name: "4-reporting",
    now: at("09:07:47"),
    status: "Working",
    events: journal([...SECOND, ...turn("t4", "09:07:45", undefined, undefined, undefined)]),
    jobs: [WAIT_FAILED, RAN],
    shows: ["Ended · exit 0 · ran 3m 44s · 09:07", "Tests run: 86", "Log"],
    hides: ["Output not kept"],
  },
  {
    ...quiet,
    name: "4-reported",
    unread: true,
    shows: ["The legal tests pass on your stack"],
    hides: ["Ended · exit 0"],
  },
  {
    ...quiet,
    name: "4-unreported",
    now: at("09:09:00"),
    events: journal(SECOND),
    jobs: [WAIT_FAILED, { ...RAN, delivery: "held" }],
    shows: ["Copilot reads this when you next send"],
  },
  {
    name: "4-head-moved",
    now: at("09:02:40"),
    thread: OWN,
    events: journal([...FIRST, PUSHED_AGAIN]),
    jobs: [
      ended(wait("checks", "08:53:00"), "08:59:02", "passed", {
        checks: read("08:59:02", [0, 0, 15]),
      }),
    ],
    checks: checks(read("08:59:02", [0, 0, 15])),
    shows: ["passed on 3f9c2ab", "No result for 7d2e9f1 yet"],
    hides: ["Passed on", "Copilot reads this"],
  },
  {
    ...quiet,
    name: "5-commands",
    status: "Working",
    height: 1240,
    events: journal([...SECOND, ...turn("t4", "09:07:45", undefined, undefined, undefined)]),
    jobs: [
      WAIT_FAILED,
      RAN,
      ended(command("failed", ["test", "legal"], "09:04:01"), "09:05:13", "exited", {
        outcome: "failed",
        exitCode: 1,
        lastLine: "ERROR Connection refused: legal.stack.local:443",
      }),
      ended(command("legl", ["test", "legl"], "09:04:02"), "09:04:02", "could_not_start", {
        reason: "no service named legl",
      }),
      ended(command("stopped", ["test", "legal"], "09:04:03"), "09:06:36", "stopped"),
      ended(command("cancelled", ["test", "storage"], "09:04:04"), "09:06:00", "cancelled"),
      ended(command("interrupted", ["test", "legal"], "09:04:05"), "09:05:00", "interrupted", {
        reason: "the command ended on a signal",
      }),
      ended(command("quit", ["test", "legal"], "09:04:06"), "09:05:00", "quit"),
    ],
    dropped: ["quit"],
    shows: [
      "Failed · exit 1",
      "Could not start · no service named legl",
      "Stopped · ran 2m 33s",
      "Output not kept",
    ],
  },
  {
    ...quiet,
    name: "5-waits",
    status: "Working",
    now: at("09:12:30"),
    height: 1440,
    // The endings below are all on the request's present head, so each stays in the now block.
    checks: checks(null),
    events: journal([...FIRST, ...turn("t4", "09:12:20", undefined, undefined, undefined)]),
    jobs: [
      ended(wait("passed", "08:53:01"), "08:59:03", "passed", {
        checks: read("08:59:00", [0, 0, 15]),
      }),
      ended(wait("one", "08:53:02"), "08:59:04", "failed", {
        checks: read("08:59:00", [1, 0, 14]),
      }),
      ended(wait("none", "08:53:03"), "08:55:00", "no_checks", {
        checks: read("08:55:00", [0, 0, 0]),
      }),
      ended(wait("unread", "08:53:04"), "09:03:00", "not_read", {
        checks: { state: "not_read", at: at("09:03:00"), reason: "GitHub said: rate limited" },
      }),
      ended(wait("stopped", "08:59:00"), "09:02:10", "stopped", {
        checks: read("09:02:00", [1, 6, 8]),
      }),
      ended(wait("timed", "09:02:00"), "09:12:00", "timed_out", {
        checks: read("09:12:00", [1, 6, 8]),
      }),
      ended(wait("moved", "08:53:07"), "08:58:00", "head_moved", {
        movedTo: NEXT,
        checks: read("08:57:50", [0, 9, 6]),
      }),
      ended(wait("quit", "08:53:08"), "08:58:00", "quit"),
    ],
    shows: ["Passed on 3f9c2ab", "Couldn't read the checks", "head moved to 7d2e9f1"],
    hides: ["Head moved to"],
  },
  {
    ...command2,
    name: "5-stopping",
    status: "Waiting on a job",
    now: at("09:06:31"),
    press: ['.now-block [aria-label="Stop spi test legal"]'],
    shows: ["Stopping… · 2m 31s"],
    hides: ["Running · "],
  },
  {
    ...command2,
    name: "6-line",
    status: "Waiting on a job",
    width: 740,
    shows: ["spi test legal · Running · "],
    hides: ["Show card"],
  },
  {
    ...command2,
    name: "6-chip",
    status: "Waiting on a job",
    width: 740,
    press: ["scroll-top"],
    shows: ["spi test legal running · 2m 10s", "Show card"],
  },
  {
    ...command2,
    name: "6-chip-two",
    status: "Waiting on a job",
    width: 740,
    height: 560,
    jobs: [{ ...WAITING, startedAt: at("09:03:44") }, RUNNING],
    press: ["scroll-top"],
    shows: ["2 running · spi test legal, PR #132's checks", "Show card"],
  },
  {
    ...command2,
    name: "6-card",
    status: "Waiting on a job",
    width: 740,
    press: ["scroll-top", ".job-chip"],
    escapes: true,
    shows: ["Thread card", "Running · 2m 10s"],
    hides: ["Show card"],
  },
  {
    ...quiet,
    name: "6-card-idle",
    width: 740,
    press: ['[aria-controls="thread-card"]'],
    shows: ["Thread card", "1 failed"],
  },
  strip("running", "08:55:26", checks(read("08:55:20", [0, 6, 9])), ["reading every minute"]),
  strip("running-old", "09:10:00", checks(read("08:55:20", [0, 6, 9])), ["read 08:55"]),
  strip("failed-running", "08:55:26", checks(read("08:55:20", [1, 6, 8])), ["Check Code Quality"]),
  strip("four-failed", "09:03:00", checks(read("09:02:00", [4, 0, 11])), ["+1 more"]),
  strip("passed", "09:03:00", checks(read("09:02:00", [0, 0, 15])), ["Passed · 15 done"]),
  strip("none", "09:03:00", checks(read("09:02:00", [0, 0, 0])), ["No checks · read 09:02"]),
  strip(
    "new-push",
    "09:03:00",
    checks(read("08:59:02", [0, 0, 15])),
    ["No result for 7d2e9f1 yet"],
    {
      events: journal([...FIRST, PUSHED_AGAIN]),
      hides: ["Passed"],
    },
  ),
  strip(
    "not-read",
    "09:03:00",
    checks({ state: "not_read", at: at("09:02:00"), reason: "signed out of GitHub" }),
    ["Checks not read · signed out of GitHub"],
    { hides: ["No checks", "into main", "sweep"], swept: { state: "open" } },
  ),
  strip("draft", "08:55:26", checks(read("08:55:20", [0, 6, 9]), "draft"), ["into main · draft"]),
  strip("merged", "09:21:00", checks(read("09:18:00", [0, 0, 15]), "merged"), ["merged 09:20"], {
    swept: { state: "merged", finishedAt: "2026-11-06T15:20:00Z" },
  }),
  strip("closed", "09:26:00", checks(read("08:59:02", [1, 0, 14]), "closed"), ["closed 09:25"], {
    swept: { state: "closed", finishedAt: "2026-11-06T15:25:00Z" },
  }),
  {
    name: "9-editing",
    now: at("08:52:49"),
    thread: { scope: "legal", title: TITLE, landsIn: branched(BRANCH) },
    status: "Working",
    events: journal(edit(BRANCH)),
    changed: false,
    height: 700,
    shows: ["Editing", "not pushed", "PR into main", "not opened"],
  },
  {
    name: "9-reading",
    now: at("08:52:49"),
    thread: { scope: "legal", title: TITLE },
    status: "Working",
    card: true,
    events: journal([CREATED, ...turn("t1", "08:52:40", undefined, "Read the README.", undefined)]),
    shows: ["Reading", "no branch yet"],
  },
  {
    ...quiet,
    name: "9-waiting-for-you",
    status: "Waiting on you",
    card: true,
    shows: ["Waiting for you"],
  },
  {
    ...quiet,
    name: "9-long-branch",
    card: true,
    thread: { ...OWN, landsIn: branched("spi/fix-legal-tag-validation-for-expired-tags") },
    shows: ["Here", "Pushed"],
  },
  {
    name: "9-upstream",
    now: at("08:52:49"),
    thread: {
      scope: "legal",
      title: "Fix a typo upstream",
      landsIn: branched("spi/fix-legal-typo", "upstream"),
    },
    status: "Working",
    events: journal(edit("spi/fix-legal-typo")),
    card: true,
    changed: false,
    publication: {
      state: "unavailable",
      base: "master",
      reason: "You have no fork of this project.",
      url: "https://community.opengroup.org/osdu/platform/security-and-compliance/legal",
    },
    shows: ["Push remote: none", "master"],
  },
  {
    ...command2,
    name: "5-host-lost",
    lost: true,
    shows: ["State unknown · reconnecting"],
    hides: ["Running · "],
  },
];

export interface ThreadJobsCapture {
  window: BrowserWindow;
  ipc: Pick<IpcMain, "on" | "removeListener">;
  output: string;
  appearance: "light" | "dark";
  rendered(condition: string): Promise<void>;
  /** The sweep the threads are drawn over; each push of it needs a later cursor. */
  snapshot: ViewSnapshot;
  push(snapshot: ViewSnapshot): void;
  scenes?: readonly Scene[];
}

/** The thread card, its now block, the job rows and the chip in every state the mock draws. */
export async function captureThreadJobs(context: ThreadJobsCapture): Promise<string[]> {
  const {
    window,
    ipc,
    output,
    appearance,
    rendered,
    snapshot,
    push,
    scenes: drawn = THREAD_JOB_SCENES,
  } = context;
  const { webContents } = window;
  const js = async <T>(source: string): Promise<T> => {
    try {
      return await webContents.executeJavaScript(source);
    } catch (cause) {
      throw new Error(`Thread jobs could not run: ${source}`, { cause });
    }
  };
  const send = (type: Message["type"], payload: unknown, replyTo?: string) => {
    const response = replyTo !== undefined || type.endsWith(".result");
    const parsed = parseMessage({
      version: PROTOCOL_VERSION,
      id: replyTo ?? "smoke-thread-jobs",
      kind: response ? "response" : "event",
      type,
      payload,
    });
    assert(parsed.ok, `Invalid thread job fixture: ${type}`);
    webContents.send("smoke:fixture", parsed.message);
  };
  const threadId = ({ name }: Scene) => `smoke-job-${name}`;
  const scenes = new Map(drawn.map((scene) => [threadId(scene), scene]));
  let away = false;
  let stops = 0;
  let cursor = snapshot.cursor;
  const sweep = (swept: Scene["swept"]) => {
    const body = structuredClone(snapshot);
    body.cursor = ++cursor;
    const pulls = body.services?.find(({ service }) => service === "legal")?.work?.pulls;
    assert(pulls?.rows, "The smoke's sweep must hold legal's pull requests");
    if (swept)
      pulls.rows = [
        {
          number: 132,
          url: PULL,
          title: TITLE,
          createdAt: "2026-11-06T14:53:00Z",
          head: BRANCH,
          base: "main",
          ...(swept.state === "open"
            ? {
                ...swept,
                draft: false,
                labels: [],
                checks: { state: null, passed: 0, failed: [] },
              }
            : swept),
        },
        ...pulls.rows,
      ];
    push(body);
  };
  const jobsOf = (scene: Scene) =>
    (scene.jobs ?? []).map((job) => ({ ...job, threadId: threadId(scene) }));
  const answer = (event: IpcMainEvent, input: unknown) => {
    const parsed = event.sender === webContents ? parseMessage(input) : undefined;
    if (!parsed?.ok) return;
    const { id, type, payload } = parsed.message;
    const thread = "threadId" in payload ? payload.threadId : undefined;
    const scene = thread ? scenes.get(thread) : undefined;
    if (!scene || away) return;
    if (type === "thread.job.stop") stops++;
    if (type === "thread.jobs")
      send("thread.jobs.result", { threadId: thread, jobs: jobsOf(scene) }, id);
    else if (type === "thread.job.log") {
      const { jobId, stream } = payload;
      const kept = !scene.dropped?.includes(jobId);
      const lastLine = jobsOf(scene).find((job) => job.jobId === jobId)?.lastLine;
      const text = kept && stream === "stdout" && lastLine ? `${lastLine}\n` : "";
      send(
        "thread.job.log.result",
        {
          ...{ threadId: thread, jobId, stream, text, eof: true },
          nextOffset: Buffer.byteLength(text),
          ...(kept ? {} : { available: false }),
        },
        id,
      );
    } else if (type === "thread.request.checks")
      send(
        "thread.request.checks.result",
        { threadId: thread, ...(scene.checks ?? { request: null, read: null }) },
        id,
      );
    else if (type === "thread.changes")
      send(
        "thread.changes.result",
        {
          threadId: thread,
          changes: {
            state: "read",
            head: HEAD,
            ahead: scene.changed === false ? 0 : 1,
            uncommitted: false,
            files:
              scene.changed === false
                ? []
                : [{ path: "README.md", added: 1, removed: 1, untracked: false, owner: "fork" }],
          },
        },
        id,
      );
    else if (type === "thread.publication")
      send(
        "thread.publication.result",
        {
          threadId: thread,
          publication: scene.publication ?? {
            state: "ready",
            remote: "origin",
            branch: BRANCH,
            base: "main",
            opens: scene.thread.request ? "none" : "pull-request",
            observedHead: scene.thread.pushedHead ?? null,
            ...(scene.thread.request ? { request: scene.thread.request } : {}),
          },
        },
        id,
      );
  };
  const [width = 1440, height = 800] = window.getContentSize();
  const files: string[] = [];
  await js("void (globalThis.smokeThreadJobsNow = Date.now)");
  ipc.on("smoke:request", answer);
  try {
    for (const scene of drawn) {
      const id = threadId(scene);
      away = false;
      const thread = { scope: "legal", ...scene.thread };
      const events = (scene.events ?? journal([{ ...CREATED, thread }])).map((event) => ({
        ...event,
        threadId: id,
      }));
      await js(`void (Date.now = () => ${scene.now})`);
      window.setContentSize(scene.width ?? 1240, scene.height ?? 880);
      await rendered(`innerWidth === ${scene.width ?? 1240}`);
      const work = (scene.jobs ?? [])
        .filter(({ state }) => state === "running")
        .map(({ jobId, kind = "command", argv, wait }) => ({
          jobId,
          kind,
          label: ["spi", ...argv].join(" "),
          ...(wait ? { head: wait.head } : {}),
        }));
      send("threads.result", {
        threads: [
          {
            id,
            thread,
            status: scene.status ?? "Open",
            sequence: events.length,
            updatedAt: scene.now - 120_000,
            activeAt: scene.now - 120_000,
            settledAt: null,
            unread: scene.unread ?? false,
            ...(work.length ? { jobRunning: true, work } : {}),
          },
        ],
      });
      await js(`location.hash = ${JSON.stringify(`#thread/${id}`)}`);
      send("thread.events", { threadId: id, events });
      if (scene.swept) sweep(scene.swept);
      await rendered(`document.querySelector(".thread-area")`);
      if (scene.lost) {
        await rendered(`document.querySelector(".now-block")`);
        away = true;
        send("error", { code: "host_unavailable", message: "The host is not connected." }, "gone");
      }
      if (scene.card && !(await js(`!!document.querySelector("#thread-card")`)))
        await js(`document.querySelector('[aria-controls="thread-card"]').click()`);
      for (const step of scene.press ?? []) {
        if (step === "scroll-top") {
          await rendered(`document.querySelector(".job-line, .cmd-line")`);
          await js(`document.querySelector(".thread-scroll").scrollTop = 0`);
          continue;
        }
        const target = `document.querySelector(${JSON.stringify(step)})`;
        await rendered(target);
        await js(`${target}.click()`);
      }
      const text = `document.querySelector(".thread-area").innerText.replace(/\\s+/g, " ")`;
      try {
        await rendered(
          [
            ...scene.shows.map((words) => `${text}.includes(${JSON.stringify(words)})`),
            ...(scene.hides ?? []).map((words) => `!${text}.includes(${JSON.stringify(words)})`),
          ].join(" && "),
        );
      } catch (error) {
        throw new Error(`Thread jobs ${scene.name}: ${await js<string>(text)}`, { cause: error });
      }
      const sideways = await js<number>(
        `Math.max(...[".thread-area", "#thread-card", ".thread-scroll"].map((part) => document.querySelector(part)).filter(Boolean).map((part) => part.scrollWidth - part.clientWidth))`,
      );
      assert.equal(sideways, 0, `Thread jobs ${scene.name} scrolls sideways`);
      const file = `thread-jobs-${scene.name}-${appearance}.png`;
      const area = scene.card
        ? await js<Electron.Rectangle>(`(() => {
            const { x, y, width, height } = document.querySelector("#thread-card").getBoundingClientRect();
            return { x: Math.floor(x) - 8, y: Math.floor(y) - 8, width: Math.ceil(width) + 16, height: Math.ceil(height) + 16 };
          })()`)
        : undefined;
      writeFileSync(join(output, file), (await webContents.capturePage(area)).toPNG());
      files.push(file);
      if (scene.swept) sweep(undefined);
      if (scene.escapes) {
        const stopped = stops;
        await rendered(`document.activeElement?.matches(".now-block")`);
        await js(
          `void document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
        );
        await rendered(
          `!document.querySelector("#thread-card") && document.activeElement?.matches(".job-chip")`,
        );
        assert.equal(stops, stopped, "Closing the card stopped a job");
      }
    }
  } finally {
    ipc.removeListener("smoke:request", answer);
    send("threads.result", { threads: [] });
    await js("void (Date.now = globalThis.smokeThreadJobsNow, location.hash = '#today')");
    window.setContentSize(width, height);
    await rendered(`innerWidth === ${width}`);
  }
  writeFileSync(
    join(output, `thread-jobs-${appearance}.html`),
    `<!doctype html><meta charset="utf-8"><title>Thread jobs</title><style>body{font:14px system-ui;padding:24px}figure{margin:24px 0}img{max-width:100%}</style><h1>Thread jobs / ${appearance}</h1>${files
      .map((file) => `<figure><figcaption>${file}</figcaption><img src="${file}" alt=""></figure>`)
      .join("")}`,
  );
  return files;
}
