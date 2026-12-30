// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import type { Card } from "./cards.js";
import {
  cardFacts,
  changesBar,
  openingWords,
  ownerMismatch,
  type PlaceFacts,
  threadJourney,
  threadStations,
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
const rail = (over: Partial<PlaceFacts>) =>
  threadStations(facts(over)).map(({ id, tone, value, sub, joint, dashed, mark }) => [
    id,
    tone,
    value,
    sub,
    joint,
    dashed === true,
    mark?.words,
  ]);

describe("the rail", () => {
  it("puts an Asking thread on the shared copy, with the branch not reached", () => {
    expect(rail({ live: "reading" })).toEqual([
      [
        "upstream",
        "upstream",
        "osdu/platform/system/storage",
        undefined,
        undefined,
        false,
        undefined,
      ],
      [
        "fork",
        "fork",
        "Azure/osdu-spi-storage",
        "main · a shared copy, read only",
        "0 behind at the 09:27 sweep",
        false,
        "Reading",
      ],
      [
        "branch",
        "off",
        "None yet",
        "Choose Lands in to start one",
        "Lands in starts a branch",
        true,
        undefined,
      ],
    ]);
  });

  it("says nothing of the lag the sweep did not read", () => {
    const { behind: _, ...unread } = facts().upstream ?? { project: "", url: "" };
    expect(threadStations(facts({ upstream: unread }))[1]?.joint).toBeUndefined();
    expect(threadStations(facts({ fork: undefined }))[1]).toMatchObject({
      value: "Not read yet",
      tone: "off",
    });
  });

  it("keeps an opened request pending and blue until a sweep reads it, and never green", () => {
    const thread = { landsIn: forkMain, request: pr(127), pushedHead: PUSHED };
    const opened = { type: "thread.pushed", opened: true, request: pr(127) } as never;
    const journey = { writes: [], push: opened, opened };
    const changes = read(undefined, PUSHED, false);
    const last = (requestState?: "draft" | "open" | "finished") =>
      threadStations(facts({ thread, journey, changes, requestState })).at(-1);
    expect(last()).toMatchObject({
      tone: "work",
      value: "Draft PR #127",
      sub: "Into main · pending until the next sweep reads it",
    });
    expect(last("open")).toMatchObject({
      value: "PR #127",
      sub: "Into main · open at the last sweep",
    });
    expect(last("finished")).toMatchObject({ tone: "off", value: "PR #127" });
    const replaced = facts({ thread: { ...thread, request: pr(128) }, journey, changes });
    expect(threadStations(replaced).at(-1)?.value).toBe("PR #128");
    expect(changesBar(replaced)?.request?.words).toBe("PR #128");
    expect(changesBar({ ...replaced, thread })?.request?.words).toBe("PR #127 · Draft");
    const regular = { ...thread, request: { ...thread.request, draft: false } };
    expect(threadStations(facts({ thread: regular, journey, changes })).at(-1)).toMatchObject({
      value: "PR #127",
      sub: "Into main · pending until the next sweep reads it",
    });
    expect(changesBar(facts({ thread: regular, journey, changes }))?.request?.words).toBe(
      "PR #127",
    );
  });

  it.each([
    ["PR", forkMain],
    ["MR", upstream],
  ])("never says a pushed branch has no %s while none is confirmed", (short, landsIn) => {
    const thread = { landsIn, pushedHead: PUSHED };
    const words = (changes: PlaceFacts["changes"]) => {
      const stations = threadStations(facts({ thread, changes }));
      return [stations.find(({ id }) => id === "branch")?.sub, stations.at(-1)?.value];
    };
    expect(words(read(undefined, PUSHED, false))).toEqual([
      `Pushed · ${short} not confirmed`,
      "Not confirmed",
    ]);
    expect(words(read())).toEqual(["Changed since the last push", "Not confirmed"]);
    expect(threadStations(facts({ thread: { landsIn }, changes: read() })).at(-1)?.value).toBe(
      "Not opened",
    );
  });

  it.each([
    ["finished", "merged or closed", ready, "none"],
    ["open", "open", { ...ready, opens: "none", request: pr(127) }, "pull-request"],
  ] as const)(
    "credits the sweep with a request that is %s only when the host did not say so",
    (requestState, words, publication, opens) => {
      const thread = { landsIn: forkMain, request: pr(127), pushedHead: PUSHED };
      const last = (publication?: PlaceFacts["publication"]) =>
        threadStations(facts({ thread, requestState, publication })).at(-1)?.sub;
      expect(last()).toBe(`Into main · ${words} at the last sweep`);
      expect(last(publication)).toBe(`Into main · ${words}`);
      expect(last({ ...publication, opens })).toBe(`Into main · ${words} at the last sweep`);
    },
  );

  it("goes amber on the branch when a changed file's owner is not where the work lands", () => {
    const changes = read([file("a"), file("core/B.java", "fork")]);
    const thread = { landsIn: upstream };
    expect(ownerMismatch(changes, upstream)).toEqual({ path: "core/B.java", owner: "fork" });
    expect(ownerMismatch(changes, forkMain)).toBeUndefined();
    expect(threadStations(facts({ thread, changes }))[1]).toMatchObject({
      id: "branch",
      tone: "warn",
      sub: "Not pushed · the fork owns a changed file",
    });
  });

  it("tells no push remote from a push remote that was not read", () => {
    const thread = { landsIn: upstream };
    const push = (publication: PlaceFacts["publication"]) =>
      threadStations(facts({ thread, changes: read(), publication }))[2];
    expect(
      push({ state: "unavailable", reason: "none", url: "https://community.opengroup.org/x" }),
    ).toMatchObject({ value: "None", tone: "warn", actions: ["open-upstream", "check-again"] });
    expect(push({ state: "not read", reason: "GitLab did not answer." })).toMatchObject({
      value: "Not read",
      tone: "off",
      sub: "GitLab did not answer.",
      actions: ["check-again"],
    });
    expect(
      push({
        ...ready,
        opens: "merge-request",
        base: "master",
        repository: "osdu/platform/system/storage",
        pushRepository: "me/storage",
      }),
    ).toMatchObject({ value: "me/storage", joint: "Pushes to your GitLab fork" });
  });

  it("puts an existing request before the branch it was checked out from", () => {
    const thread = { landsIn: existing, request: pr(121) };
    expect(rail({ thread, changes: read() }).map(([id]) => id)).toEqual([
      "upstream",
      "fork",
      "request",
      "branch",
    ]);
    expect(threadStations(facts({ thread, changes: read() })).at(-1)?.sub).toBe(
      "Not pushed · Push to PR #121 updates it",
    );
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
    expect(rail({ scope: "program", journey }).map(([, tone, value]) => [tone, value])).toEqual([
      ["fork", "No local code"],
      ["warn", "Merge PR #273"],
      ["ok", "PR #273 merged"],
      ["off", "PR #273 still open"],
      ["warn", "Merge PR #273"],
    ]);
    expect(rail({ scope: "template" }).map(([id]) => id)).toEqual(["fork", "branch"]);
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
    expect(threadStations(back)[2]?.sub).toBe("Not pushed");
    const on = facts({ thread, changes, publication: at });
    expect(changesBar(on)).toMatchObject({ where: "Pushed · up to date" });
    expect(changesBar(on)?.action).toBeUndefined();
    const again = { ...at, observedHead: PUSHED, movedBack: true } as const;
    expect(changesBar({ ...on, publication: again })?.action).toBeUndefined();
  });

  it.each([
    ["in the fork", forkMain, "Pushed · PR not confirmed"],
    ["upstream", upstream, "Pushed · MR not confirmed"],
  ])(
    "takes a push nobody recorded from the remote %s, and offers no Discard",
    (_, landsIn, sub) => {
      const thread = { landsIn };
      const at = (observedHead: string | null, head = HEAD) =>
        facts({
          thread,
          changes: read(undefined, head, false),
          publication: { ...ready, observedHead },
        });
      const branch = (of: PlaceFacts) => threadStations(of).find(({ id }) => id === "branch")?.sub;
      expect(changesBar(at(null))).toMatchObject({ discards: true });
      expect(branch(at(null))).toBe("Not pushed");
      expect(changesBar(at(HEAD))).toMatchObject({
        where: "Pushed · up to date",
        discards: false,
        action: { kind: "open" },
      });
      expect(branch(at(HEAD))).toBe(sub);
      expect(changesBar(at(HEAD, PUSHED))).toMatchObject({ discards: false });
      expect(branch(at(HEAD, PUSHED))).toBe("Changed since the last push");
    },
  );

  it("takes no push for the thread's own from the request it started from", () => {
    const publication = { ...ready, opens: "none", observedHead: HEAD } as const;
    const thread = { landsIn: existing, request: pr(121) };
    const changes = read(undefined, PUSHED, false);
    expect(threadStations(facts({ thread, changes, publication })).at(-1)?.sub).toBe(
      "Not pushed · Push to PR #121 updates it",
    );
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
    ["in the fork", forkMain, pr(42), "PR #42", "PR → other", "Into other · open", "PR into other"],
    [
      "upstream",
      upstream,
      { ...pr(73), forge: "gitlab" },
      "MR !73",
      "MR → other",
      "Into upstream other · open",
      "MR into upstream other",
    ],
  ] as const)(
    "says the base a request %s is really open into, and why nothing may be pushed",
    (_, landsIn, request, name, where, sub, joint) => {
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
      const stations = threadStations(facts(over));
      expect(stations.at(-1)).toMatchObject({ value: name, sub, joint });
      expect(stations.find(({ id }) => id === "branch")?.joint).toMatch(/main$/u);
      if (landsIn === upstream)
        expect(stations.find(({ id }) => id === "push")?.label).toBe(
          "Push remote · GitLab · upstream",
        );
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
    const sub = (more: Partial<PlaceFacts>) =>
      threadStations(facts({ ...over, changes: read(), ...more })).at(-1)?.sub;
    expect(sub({})).toBe("Not pushed");
    expect(
      sub({
        thread: { ...over.thread, pushedHead: PUSHED },
        changes: read(undefined, PUSHED, false),
      }),
    ).toBe("Pushed · up to date");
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
      threadStations(facts({ thread, changes: read(), ...over })),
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
    expect(threadStations(facts(over))[1]?.joint).toBe("Branched from master");
    expect(threadStations(facts(over)).at(-1)?.sub).toBe("Into upstream master");
    expect(words({ publication: observed })).not.toContain("refs/");
  });

  it("is said to be unread until the host reads it", () => {
    const over = { thread, changes: read() };
    expect(changesBar(facts(over))?.where).toBe("MR → upstream");
    expect(threadStations(facts(over))[0]?.sub).toBe("Default branch not read yet");
    expect(threadStations(facts(over))[1]?.joint).toBe("Branched from upstream");
    expect(threadStations(facts(over)).at(-1)?.sub).toBe("Into upstream");
    expect(words({})).not.toContain("refs/");
  });

  it("still names it when there is no remote to push to", () => {
    const publication = { state: "unavailable", reason: "No fork.", base: "master" } as const;
    expect(threadStations(facts({ thread, changes: read(), publication })).at(-1)?.sub).toBe(
      "Into upstream master · needs a push remote",
    );
  });
});
