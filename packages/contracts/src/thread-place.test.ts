// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import type { Card } from "./cards.js";
import type { CheckRead, CheckRow } from "./jobs.js";
import {
  cardFacts,
  changesBar,
  openingWords,
  ownerMismatch,
  type PlaceFacts,
  threadJourney,
  threadRail,
} from "./thread-place.js";
import type { ThreadWireEvent } from "./threads.js";

const HEAD = "a".repeat(40);
const PUSHED = "b".repeat(40);
const forkMain = {
  target: "fork-main",
  branch: "spi/arithmetic-check",
  baseRef: "refs/remotes/origin/main",
  worktree: "/w",
  head: HEAD,
} as const;
const upstream = {
  ...forkMain,
  target: "upstream",
  baseRef: "refs/spi/upstream",
} as const;
const existing = {
  ...forkMain,
  target: "request",
  branch: "spi/query-fixes",
  baseRef: "refs/spi/requests/github/121",
  forge: "github",
  repository: "Azure/osdu-spi-storage",
  requestNumber: 121,
  sourceBranch: "spi/query-fixes",
} as const;
const pr = (requestNumber: number) =>
  ({
    forge: "github",
    repository: "Azure/osdu-spi-storage",
    requestNumber,
    url: `https://github.com/Azure/osdu-spi-storage/pull/${requestNumber}`,
  }) as const;
const file = (path: string, owner?: "fork" | "upstream") => ({
  path,
  added: 6,
  removed: 1,
  untracked: false,
  ...(owner ? { owner } : {}),
});
const read = (files = [file("A.java")], head = HEAD, uncommitted = true) =>
  ({ state: "read", head, ahead: 0, uncommitted, files }) as const;
const ready = {
  state: "ready",
  remote: "origin",
  branch: "spi/arithmetic-check",
  base: "main",
  opens: "pull-request",
  repository: "Azure/osdu-spi-storage",
} as const;

const facts = (over: Partial<PlaceFacts> = {}): PlaceFacts => ({
  scope: "service",
  thread: { landsIn: { target: "asking" } },
  journey: { writes: [] },
  fork: {
    repository: "Azure/osdu-spi-storage",
    url: "https://github.com/Azure/osdu-spi-storage",
  },
  upstream: {
    project: "osdu/platform/system/storage",
    url: "https://community.opengroup.org/osdu/platform/system/storage",
    behind: 0,
    at: "2026-12-23T09:27:00Z",
  },
  clock: (at) => (typeof at === "string" ? at.slice(11, 16) : `@${at}`),
  ...over,
});
const NOW = Date.UTC(2026, 11, 30, 9, 0);
const lines = (over: Partial<PlaceFacts> = {}) => threadRail(facts(over), NOW);
const line = (id: string, over: Partial<PlaceFacts>) => lines(over).find((each) => each.id === id);
const branchNote = (over: Partial<PlaceFacts>) => line("branch", over)?.note;

describe("the rail", () => {
  it("puts upstream and the fork on one line that opens, over the place Copilot reads", () => {
    const [source, branch, ...rest] = lines({ live: "reading" });
    expect(source).toMatchObject({
      value: "osdu/…/storage",
      to: "Azure/osdu-spi-storage",
      note: "main",
      opens: [
        { value: "osdu/platform/system/storage", sub: "0 behind at the 09:27 sweep" },
        { value: "Azure/osdu-spi-storage", sub: "main" },
      ],
    });
    expect(branch).toMatchObject({
      value: "main",
      note: "no branch yet",
      mark: { words: "Reading", spin: true },
    });
    expect(rest).toEqual([]);
  });

  it("says nothing of the lag the sweep did not read, nor of a fork not read", () => {
    const { behind: _, ...unread } = facts().upstream ?? { project: "", url: "" };
    expect(lines({ upstream: unread })[0]?.opens?.[0]?.sub).toBeUndefined();
    expect(lines({ fork: undefined })[0]?.to).toBe("fork not read yet");
    expect(lines({ scope: "template", fork: undefined })[0]).toMatchObject({
      value: "Not read yet",
      dim: true,
    });
  });

  it("says where Copilot is, and that it waits for the operator in amber", () => {
    const mark = (live?: PlaceFacts["live"]) =>
      line("branch", { thread: { landsIn: forkMain }, changes: read(), live })?.mark;
    expect(mark()).toEqual({ words: "Here", tone: "work" });
    expect(mark("editing")).toEqual({ words: "Editing", tone: "work", spin: true });
    expect(mark("waiting")).toEqual({ words: "Waiting for you", tone: "warning" });
  });

  it.each([
    ["PR into main", forkMain],
    ["MR into main", upstream],
  ])("never says a pushed branch has no request while none is confirmed: %s", (value, landsIn) => {
    const words = (pushedHead: string | undefined, changes: PlaceFacts["changes"]) => {
      const over = {
        thread: { landsIn, ...(pushedHead ? { pushedHead } : {}) },
        changes,
        publication: ready,
      };
      return [branchNote(over), line("request", over)?.value, line("request", over)?.note];
    };
    expect(words(PUSHED, read(undefined, PUSHED, false))).toEqual([
      "Pushed",
      value,
      "not confirmed",
    ]);
    expect(words(PUSHED, read())).toEqual(["changed since the push", value, "not confirmed"]);
    expect(words(undefined, read())).toEqual(["not pushed", value, "not opened"]);
  });

  it("goes amber on the branch when a changed file's owner is not where the work lands", () => {
    const changes = read([file("a"), file("core/B.java", "fork")]);
    const thread = { landsIn: upstream };
    expect(ownerMismatch(changes, upstream)).toEqual({ path: "core/B.java", owner: "fork" });
    expect(ownerMismatch(changes, forkMain)).toBeUndefined();
    expect(line("branch", { thread, changes })).toMatchObject({
      note: "not pushed",
      mark: { tone: "warning" },
      detail: "The fork owns a changed file",
    });
  });

  it("tells no push remote from a push remote that was not read", () => {
    const thread = { landsIn: upstream };
    const at = (publication: PlaceFacts["publication"]) => {
      const over = { thread, changes: read(), publication };
      return [line("push", over), lines(over).map(({ id }) => id)] as const;
    };
    const [none, drawn] = at({ state: "unavailable", reason: "none", url: "https://x.org/y" });
    expect(none).toMatchObject({
      value: "Push remote: none",
      actions: ["open-upstream", "check-again"],
    });
    expect(drawn).toEqual(["source", "branch", "push"]);
    expect(at({ state: "not read", reason: "GitLab did not answer." })[0]).toMatchObject({
      value: "Push remote: not read",
      detail: "GitLab did not answer.",
      actions: ["check-again"],
    });
    const ownFork = at({ ...ready, opens: "merge-request", pushRepository: "me/storage" })[0];
    expect(ownFork).toMatchObject({ value: "me/storage", note: "your fork" });
    expect(at({ ...ready, opens: "merge-request" })[0]).toBeUndefined();
  });

  it("shows a program thread's writes and gives Template no upstream", () => {
    const card = (state: Card["state"]) =>
      ({
        id: state,
        threadId: "t",
        tool: "merge_pr",
        tier: "change",
        state,
        target: { repo: "Azure/osdu-spi-partition", label: "x" },
        args: { number: 273 },
        bindings: [],
        ...(state === "applied" ? { outcome: { mergedAt: 7 } } : {}),
      }) as unknown as Card;
    const journey = {
      writes: [card("pending"), card("applied"), card("declined"), card("unknown")],
    };
    expect(
      lines({ scope: "program", journey }).map(({ tone, value, detail }) => [tone, value, detail]),
    ).toEqual([
      ["fork", "Every fork", "Reads the sweep. Writes go through approvals."],
      ["warn", "Merge PR #273", "partition · into main"],
      ["ok", "PR #273 merged", "partition · into main · @7"],
      ["off", "PR #273 still open", "partition · you declined"],
      ["warn", "Merge PR #273", "partition · its outcome is not known"],
    ]);
    expect(lines({ scope: "template" })[0]).toMatchObject({ value: "Azure/osdu-spi-storage" });
    expect(lines({ scope: "template" })[0]?.opens).toBeUndefined();
  });
});

describe("the request line", () => {
  const OLD = "c".repeat(40);
  const minutes = (count: number) => NOW - count * 60_000;
  const rows = (failed: number, running: number, passed: number): CheckRow[] => [
    ...Array.from({ length: failed }, (_, at) => ({
      name: `Failed ${at + 1}`,
      group: "failed" as const,
      link: at ? `https://github.com/x/${at}` : null,
    })),
    ...Array.from({ length: running }, () => ({
      name: "r",
      group: "running" as const,
      link: null,
    })),
    ...Array.from({ length: passed }, () => ({ name: "p", group: "skipped" as const, link: null })),
  ];
  type Read = Extract<CheckRead, { state: "read" }>;
  const good = (of: CheckRow[], over: Partial<Read> = {}): Read => ({
    state: "read",
    at: minutes(1),
    head: PUSHED,
    settled: !of.some(({ group }) => group === "running"),
    rows: of,
    ...over,
  });
  const unread = { state: "not_read", at: minutes(0), reason: "signed out of GitHub" } as const;
  const thread = { landsIn: forkMain, request: pr(132), pushedHead: PUSHED };
  const request = { forge: "github", repository: "azure/osdu-spi-storage", number: 132 } as const;
  const push = (head: string, at: number) =>
    ({ writes: [], push: { type: "thread.pushed", head, at, request: pr(132) } }) as never;
  const over = (last?: Read, latest: CheckRead | undefined = last, more = {}) => ({
    thread,
    requestState: "open" as const,
    requestSweptAt: "2026-12-30T08:35:00Z",
    requestRead: { request, last, latest },
    ...more,
  });
  const said = (facts: Partial<PlaceFacts>) => {
    const drawn = line("request", facts);
    const { checks } = drawn ?? {};
    return [
      drawn?.tone,
      drawn?.note,
      checks?.mark,
      [checks?.lead, checks?.rest].filter(Boolean).join(" · "),
    ];
  };
  const open = "into main · open";

  it.each([
    [
      "fresh and running",
      over(good(rows(0, 6, 9))),
      ["work", open, "spin", "6 running · 9 done · reading every minute"],
    ],
    [
      "running, read a while ago",
      over(good(rows(0, 6, 9), { at: minutes(5) })),
      ["fork", open, "waiting", `6 running · 9 done · read @${minutes(5)}`],
    ],
    [
      "failed with others running",
      over(good(rows(1, 6, 8))),
      ["error", open, "failed", "1 failed · 6 running · 8 done · reading every minute"],
    ],
    [
      "failed and settled, however old the read",
      over(good(rows(1, 0, 14), { at: minutes(9) })),
      ["error", open, "failed", `1 failed · 14 done · read @${minutes(9)}`],
    ],
    [
      "passed",
      over(good(rows(0, 0, 15))),
      ["ok", open, "passed", `Passed · 15 done · read @${minutes(1)}`],
    ],
    ["no checks", over(good([])), ["fork", open, undefined, `No checks · read @${minutes(1)}`]],
    [
      "nothing listed yet but something unfinished",
      over(good([], { settled: false })),
      ["work", open, "spin", "running · reading every minute"],
    ],
    [
      "listed rows done, something unfinished",
      over(good(rows(0, 0, 3), { settled: false })),
      ["work", open, "spin", "running · 3 done · reading every minute"],
    ],
    [
      "never read",
      over(undefined, unread),
      ["warn", `${open} · at the 08:35 sweep`, "unread", "Checks not read · signed out of GitHub"],
    ],
    [
      "a later read that failed",
      over(good(rows(1, 0, 14)), unread),
      ["fork", open, "waiting", `1 failed · 14 done · read @${minutes(1)}`],
    ],
    [
      "a new push",
      over(good(rows(0, 0, 15), { head: OLD }), undefined, { journey: push(PUSHED, minutes(0)) }),
      ["fork", open, "waiting", "No result for bbbbbbb yet"],
    ],
    [
      "a new head GitHub has listed nothing for",
      over(good([]), undefined, { journey: push(PUSHED, minutes(1.5)) }),
      ["fork", open, "waiting", "No result for bbbbbbb yet"],
    ],
    [
      "a new head with nothing listed and a workflow unfinished",
      over(good([], { settled: false }), undefined, { journey: push(PUSHED, minutes(1.5)) }),
      ["work", open, "spin", "running · reading every minute"],
    ],
    [
      "a failure while something no row shows is unfinished",
      over(good(rows(1, 0, 14), { settled: false })),
      ["error", open, "failed", "1 failed · running · 14 done · reading every minute"],
    ],
    [
      "the same failure, read a while ago",
      over(good(rows(1, 0, 14), { settled: false, at: minutes(5) })),
      ["fork", open, "waiting", `1 failed · running · 14 done · read @${minutes(5)}`],
    ],
    [
      "one failure alone, settled",
      over(good(rows(1, 0, 0))),
      ["error", open, "failed", `1 failed · read @${minutes(1)}`],
    ],
    [
      "closed, by a sweep later than the read that said open",
      over(good(rows(1, 0, 14)), undefined, {
        requestRead: {
          request: { ...request, state: "open" },
          last: good(rows(1, 0, 14)),
          latest: good(rows(1, 0, 14)),
        },
        requestState: "finished",
        requestSweptAt: new Date(minutes(0)).toISOString(),
        finished: { as: "closed", at: "2026-12-30T09:25:00Z" },
      }),
      ["error", "into main · closed 09:25", "failed", `1 failed · 14 done · read @${minutes(1)}`],
    ],
    [
      "merged, by the read, with the sweep's time",
      over(good(rows(0, 0, 15)), undefined, {
        requestRead: {
          request: { ...request, state: "merged", base: "main" },
          last: good(rows(0, 0, 15)),
          latest: good(rows(0, 0, 15)),
        },
        requestState: "finished",
        finished: { as: "merged", at: "2026-12-30T09:20:00Z" },
      }),
      ["ok", "into main · merged 09:20", "passed", `Passed · 15 done · read @${minutes(1)}`],
    ],
    [
      "closed, by the sweep",
      over(undefined, undefined, {
        requestState: "finished",
        finished: { as: "closed", at: "2026-12-30T09:25:00Z" },
      }),
      ["fork", "into main · closed 09:25", undefined, ""],
    ],
    [
      "draft and reopened, by the read over the sweep",
      over(good(rows(0, 6, 9)), undefined, {
        requestRead: {
          request: { ...request, state: "draft" },
          last: good(rows(0, 6, 9)),
          latest: good(rows(0, 6, 9)),
        },
        requestState: "finished",
        finished: { as: "closed" },
      }),
      ["work", "into main · draft", "spin", "6 running · 9 done · reading every minute"],
    ],
  ] as const)("%s", (_, facts, expected) => expect(said(facts)).toEqual(expected));

  it("gives three failed checks a row, then the forge's page, which also stands in for a missing link", () => {
    const checks = line("request", over(good(rows(4, 0, 11))))?.checks;
    const page = `${pr(132).url}/checks`;
    expect(checks?.failed).toEqual([
      { name: "Failed 1", url: page },
      { name: "Failed 2", url: "https://github.com/x/1" },
      { name: "Failed 3", url: "https://github.com/x/2" },
    ]);
    expect(checks?.more).toEqual({ count: 1, url: page });
  });

  it("takes no read of another request, and no checks from a merge request's sweep", () => {
    const other = over(good(rows(1, 0, 0)));
    other.requestRead = { ...other.requestRead, request: { ...request, number: 9 } as never };
    expect(line("request", other)?.checks).toBeUndefined();
    const gitlab = {
      thread: { landsIn: upstream, request: { ...pr(87), forge: "gitlab" as const } },
      publication: { ...ready, base: "master" },
      requestState: "open" as const,
      requestSweptAt: "2026-12-30T08:35:00Z",
    };
    expect(line("request", gitlab)).toMatchObject({
      value: "MR !87",
      note: "into master · open · at the 08:35 sweep",
    });
    expect(line("request", gitlab)?.checks).toBeUndefined();
  });

  it("says when it was opened until a sweep or the host reads its state", () => {
    const opened = { type: "thread.pushed", opened: true, at: 5, request: pr(132) } as never;
    const fresh = { thread, journey: { writes: [], push: opened, opened } };
    expect(line("request", fresh)?.note).toBe("into main · draft opened @5");
    const regular = { ...thread, request: { ...thread.request, draft: false } };
    expect(line("request", { ...fresh, thread: regular })?.note).toBe("into main · opened @5");
    expect(line("request", { thread: regular })?.note).toBe("into main · not read yet");
    expect(
      line("request", { thread: regular, publication: { ...ready, opens: "none" } })?.note,
    ).toBe(open);
  });
});

describe("the journal", () => {
  const at = (sequence: number, event: object) =>
    ({ threadId: "t", sequence, at: sequence, ...event }) as ThreadWireEvent;

  it("forgets a failed copy once a later turn copies the code, and a push once the branch goes", () => {
    const failed = at(1, { type: "workspace.finished", turnId: "a", failure: "no sign-in" });
    expect(threadJourney([failed]).notCopied).toBe("no sign-in");
    expect(
      threadJourney([failed, at(2, { type: "workspace.finished", turnId: "b" })]).notCopied,
    ).toBeUndefined();
    const pushed = at(3, { type: "thread.pushed", head: HEAD, opened: true });
    const gone = at(4, { type: "thread.discarded", branch: "spi/a" });
    expect(threadJourney([pushed]).opened).toBeDefined();
    expect(threadJourney([pushed, gone])).toEqual({
      writes: [],
      discarded: { branch: "spi/a", at: 4 },
    });
  });
});

describe("the changes bar", () => {
  const bar = (over: Partial<PlaceFacts>) =>
    changesBar(
      facts({ thread: { landsIn: forkMain }, publication: ready, changes: read(), ...over }),
    );

  it("shows only when the branch holds changes it has read", () => {
    expect(bar({ changes: read([]) })).toBeUndefined();
    expect(bar({ changes: { state: "not read", reason: "x" } })).toBeUndefined();
    expect(bar({ thread: { landsIn: { target: "asking" } } })).toBeUndefined();
    expect(bar({})).toMatchObject({
      where: "PR → main",
      discards: true,
      action: { kind: "open", words: "Create draft PR…" },
    });
  });

  it("holds the action until the destination is read, and names a missing push remote", () => {
    expect(bar({ publication: undefined })?.action?.disabled).toBeDefined();
    expect(
      bar({
        thread: { landsIn: upstream },
        publication: { state: "unavailable", reason: "none", url: "https://x.org/y" },
      }),
    ).toMatchObject({
      where: "No push remote",
      action: { words: "Create draft MR…", disabled: "No remote to push to" },
    });
  });

  it("offers the push again only when the branch holds something its remote does not", () => {
    const thread = { landsIn: forkMain, request: pr(127), pushedHead: PUSHED };
    expect(bar({ thread, changes: read(undefined, PUSHED, false) })).toMatchObject({
      where: "Pushed · up to date",
      discards: false,
    });
    expect(bar({ thread, changes: read(undefined, PUSHED, false) })?.action).toBeUndefined();
    expect(bar({ thread, changes: read(undefined, PUSHED, true) })?.action?.words).toBe(
      "Push to PR #127",
    );
  });

  it("offers the push again when the remote branch went back, and not when it moved on", () => {
    const thread = { landsIn: forkMain, request: pr(127), pushedHead: PUSHED };
    const at = { ...ready, opens: "none", request: pr(127), observedHead: HEAD } as const;
    const changes = read(undefined, PUSHED, false);
    const back = facts({ thread, changes, publication: { ...at, movedBack: true } });
    expect(changesBar(back)).toMatchObject({
      where: "Updates PR #127",
      action: { words: "Push to PR #127" },
    });
    expect(branchNote(back)).toBe("not pushed");
    const on = facts({ thread, changes, publication: at });
    expect(changesBar(on)).toMatchObject({ where: "Pushed · up to date" });
    expect(changesBar(on)?.action).toBeUndefined();
    const again = { ...at, observedHead: PUSHED, movedBack: true } as const;
    expect(changesBar({ ...on, publication: again })?.action).toBeUndefined();
  });

  it.each([
    ["in the fork", forkMain],
    ["upstream", upstream],
  ])("takes a push nobody recorded from the remote %s, and offers no Discard", (_, landsIn) => {
    const thread = { landsIn };
    const at = (observedHead: string | null, head = HEAD) =>
      facts({
        thread,
        changes: read(undefined, head, false),
        publication: { ...ready, observedHead },
      });
    expect(changesBar(at(null))).toMatchObject({ discards: true });
    expect(branchNote(at(null))).toBe("not pushed");
    expect(changesBar(at(HEAD))).toMatchObject({
      where: "Pushed · up to date",
      discards: false,
      action: { kind: "open" },
    });
    expect(branchNote(at(HEAD))).toBe("Pushed");
    expect(changesBar(at(HEAD, PUSHED))).toMatchObject({ discards: false });
    expect(branchNote(at(HEAD, PUSHED))).toBe("changed since the push");
  });

  it("takes no push for the thread's own from the request it started from", () => {
    const publication = { ...ready, opens: "none", observedHead: HEAD } as const;
    const thread = { landsIn: existing, request: pr(121) };
    const changes = read(undefined, PUSHED, false);
    expect(branchNote({ thread, changes, publication })).toBe("not pushed");
  });

  it("knows the thread's own push of a request it started from by the branch it holds", () => {
    const publication = { ...ready, opens: "none", observedHead: PUSHED } as const;
    const thread = { landsIn: existing, request: pr(121) };
    const on = (head: string, uncommitted: boolean, landsIn = existing) =>
      bar({
        thread: { ...thread, landsIn },
        changes: read(undefined, head, uncommitted),
        publication,
      })?.pushed;
    expect(on(PUSHED, false)).toBe("read");
    expect(on(PUSHED, true)).toBeUndefined();
    expect(on(HEAD, false)).toBeUndefined();
    expect(on(PUSHED, false, { ...existing, head: PUSHED })).toBeUndefined();
  });

  it("does not say a branch is pushed once its remote dropped it", () => {
    const thread = { landsIn: forkMain, pushedHead: PUSHED };
    const changes = read(undefined, PUSHED, false);
    const publication = { state: "unavailable", reason: "Deleted." } as const;
    expect(bar({ thread, changes, publication })?.pushed).toBe("recorded");
    expect(bar({ thread, changes, publication: { ...publication, gone: true } })).toMatchObject({
      where: "No push remote",
      blocked: "Deleted.",
    });
  });

  it.each([
    ["in the fork", forkMain, pr(42), "PR #42", "PR → other", "into other · open"],
    [
      "upstream",
      upstream,
      { ...pr(73), forge: "gitlab" },
      "MR !73",
      "MR → other",
      "into other · open",
    ],
  ] as const)(
    "says the base a request %s is really open into, and why nothing may be pushed",
    (_, landsIn, request, name, where, note) => {
      const reason = `${name} is open from spi/arithmetic-check into other.`;
      const over = {
        thread: { landsIn, request, pushedHead: PUSHED },
        changes: read(),
        publication: {
          ...ready,
          opens: "none",
          observedHead: PUSHED,
          request,
          elsewhere: { base: "other", reason },
        },
      } as const;
      expect(bar(over)).toMatchObject({ where, blocked: reason, action: { disabled: reason } });
      expect(line("request", over)).toMatchObject({ value: name, note });
    },
  );

  it("gives the reason an action is off a line only when the bar does not say it already", () => {
    const blocked = (publication: PlaceFacts["publication"]) => bar({ publication })?.blocked;
    expect(blocked({ state: "not read", reason: "Offline." })).toBe("Offline.");
    expect(blocked({ state: "unavailable", reason: "Deleted." })).toBe("Deleted.");
    expect(
      blocked({ state: "unavailable", reason: "none", url: "https://x.org/y" }),
    ).toBeUndefined();
    expect(blocked({ state: "reading" })).toBeUndefined();
    expect(blocked({ ...ready, observedHead: null })).toBeUndefined();
    const pushed = { landsIn: forkMain, request: pr(127), pushedHead: PUSHED };
    const publication = { state: "not read", reason: "Offline." } as const;
    const all = read(undefined, PUSHED, false);
    expect(bar({ thread: pushed, changes: all, publication })?.blocked).toBeUndefined();
  });

  it.each([
    ["in the fork", forkMain, "Create draft PR…"],
    ["upstream", upstream, "Create draft MR…"],
  ])(
    "still offers the request %s once everything is pushed and none is open",
    (_, landsIn, words) => {
      const pushed = { landsIn, pushedHead: PUSHED };
      const changes = read(undefined, PUSHED, false);
      expect(bar({ thread: pushed, changes })).toMatchObject({
        where: "Pushed · up to date",
        discards: false,
        action: { kind: "open", words },
      });
      expect(
        bar({ thread: pushed, changes, publication: { state: "not read", reason: "Offline." } })
          ?.action?.disabled,
      ).toBe("Offline.");
    },
  );

  describe.each([
    ["in the fork", forkMain, pr(127), "PR #127", "PR → main", "Create draft PR…"],
    [
      "upstream",
      upstream,
      { ...pr(412), forge: "gitlab" },
      "MR !412",
      "MR → main",
      "Create draft MR…",
    ],
  ] as const)("on a request opened %s", (_, landsIn, request, name, into, create) => {
    const thread = { landsIn, request, pushedHead: PUSHED };
    const on = (requestState: PlaceFacts["requestState"], uncommitted: boolean) =>
      bar({ thread, requestState, changes: read(undefined, PUSHED, uncommitted) });

    it.each(["open", "draft", undefined] as const)("updates it while it is %s", (state) => {
      expect(on(state, true)).toMatchObject({
        where: `Updates ${name}`,
        action: { kind: "push", words: `Push to ${name}`, updates: request.requestNumber },
      });
      expect(on(state, false)?.action).toBeUndefined();
    });

    it("opens another for new work once it finished, and nothing without", () => {
      expect(on("finished", true)).toMatchObject({
        where: into,
        action: { kind: "open", words: create },
      });
      expect(on("finished", false)).toMatchObject({
        where: "Pushed · up to date",
        request: { words: name },
      });
      expect(on("finished", false)?.action).toBeUndefined();
    });
  });

  it("claims no update to a finished request the thread started from, and opens no other", () => {
    const over = {
      thread: { landsIn: existing, request: pr(121) },
      requestState: "finished",
    } as const;
    const pushing = bar(over);
    expect(pushing).toMatchObject({
      where: "Merged or closed",
      action: { kind: "push", words: "Push to PR #121's branch" },
    });
    expect(pushing?.action).not.toHaveProperty("updates");
    const note = (more: Partial<PlaceFacts>) => branchNote({ ...over, changes: read(), ...more });
    expect(note({})).toBe("not pushed");
    expect(
      note({
        thread: { ...over.thread, pushedHead: PUSHED },
        changes: read(undefined, PUSHED, false),
      }),
    ).toBe("Pushed");
  });

  it.each([
    ["merged", "42", "none", "finished", "Create draft PR…", "branch", "main"],
    ["reopened", "main", "pull-request", "open", "Push to PR #42", "request", "42"],
  ] as const)(
    "asks for the word of the step it shows after a request %s, not the host's older %s",
    (_, value, opens, requestState, words, kind, expects) => {
      const older = { kind: kind === "branch" ? "request" : "branch", value } as const;
      const shown = bar({
        thread: { landsIn: forkMain, request: pr(42), pushedHead: PUSHED },
        publication: { ...ready, opens, githubConfirmation: older, guardedPath: ".github/x.yml" },
        requestState,
      });
      expect(shown?.action?.words).toBe(words);
      expect(shown?.guard).toEqual({ path: ".github/x.yml", expects, kind });
    },
  );

  it("asks for the typed value when the push changes .github, by the path the host named", () => {
    const publication = {
      ...ready,
      githubConfirmation: { kind: "branch", value: "main" },
      guardedPath: ".github/workflows/build.yml",
    } as const;
    expect(bar({ publication })?.guard).toEqual({
      path: ".github/workflows/build.yml",
      expects: "main",
      kind: "branch",
    });
  });

  it("names where an upstream branch goes before it opens anything", () => {
    const words = openingWords(
      facts({
        thread: { landsIn: upstream },
        publication: {
          ...ready,
          opens: "merge-request",
          base: "master",
          repository: "osdu/platform/system/storage",
          pushRepository: "me/storage",
        },
      }),
    );
    expect(words?.title).toBe(
      "Push spi/arithmetic-check to your GitLab fork and open a draft merge request",
    );
    expect(words?.rows).toEqual([
      ["Into", "GitLab · osdu/platform/system/storage · master"],
      ["Push to", "your fork · me/storage"],
    ]);
  });
});

it("says checks passed only when every required check the card binds is green", () => {
  const card = (checks: string) =>
    ({
      bindings: [
        { name: "templateCommit", value: "77e1a05".padEnd(40, "0") },
        { name: "headSha", value: "9993678".padEnd(40, "0") },
        { name: "Required checks", value: checks },
      ],
    }) as unknown as Card;
  expect(cardFacts(card("CodeQL: green (a), Validation Summary: green (b)"))).toEqual([
    "Template 77e1a05",
    "head 9993678",
    "checks passed",
  ]);
  expect(cardFacts(card("CodeQL: green (a), Validation Summary: pending (b)")).at(-1)).toBe(
    "checks not all passed",
  );
});

describe("upstream's default branch", () => {
  const thread = { landsIn: upstream };
  const words = (over: Partial<PlaceFacts>) =>
    JSON.stringify([
      changesBar(facts({ thread, changes: read(), ...over })),
      lines({ thread, changes: read(), ...over }),
      openingWords(facts({ thread, changes: read(), ...over })),
    ]);
  const observed = {
    ...ready,
    base: "master",
    remote: "upstream",
    opens: "merge-request",
  } as const;

  it("is the one the host read, never the ref the worktree was cut from", () => {
    const over = { thread, changes: read(), publication: observed };
    expect(changesBar(facts(over))?.where).toBe("MR → master");
    expect(line("source", over)?.note).toBe("master");
    expect(line("request", over)?.value).toBe("MR into master");
    expect(words({ publication: observed })).not.toContain("refs/");
  });

  it("is said to be unread until the host reads it", () => {
    const over = { thread, changes: read() };
    expect(changesBar(facts(over))?.where).toBe("MR → upstream");
    expect(line("source", over)?.note).toBe("default branch not read yet");
    expect(line("request", over)?.value).toBe("MR into upstream");
    expect(words({})).not.toContain("refs/");
  });

  it("still names it when there is no remote to push to", () => {
    const publication = { state: "unavailable", reason: "No fork.", base: "master" } as const;
    expect(line("source", { changes: read(), publication, thread })?.note).toBe("master");
  });
});
