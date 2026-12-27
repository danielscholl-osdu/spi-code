// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { TemplateProjectionSchema } from "@spi-code/contracts";
import { describe, expect, test } from "vitest";
import { rolloutVisual } from "../src/brief/place-visuals.js";
import { headVersion } from "../src/brief/rollout.js";
import { templateTimeline } from "../src/brief/template-timeline.js";
import { ROLLOUT_PATH } from "../src/collect/fleet.js";
import { TEMPLATE_REPO } from "../src/config.js";
import type { PrFact, RunFact, TemplateChange, TemplateFacts } from "../src/facts.js";
import type { RolloutFork, RolloutModel } from "../src/model/rollout.js";
import type { TemplateModel, TemplateRow } from "../src/model/template.js";
import { templateMergeRolloutHolds } from "../src/model/template-merge.js";
import {
  capturedLiveFacts,
  githubEvidence,
  LIVE_NOW,
  liveContext,
  liveModel,
  required,
} from "./live-template.js";

const sha = (name: string) => name.padEnd(40, "0");
const SYNCED = { dirs: [".github/template-workflows"], files: [] };
const REACH = [".github/template-workflows/validate.yml"];
const OWN = ["doc/src/adr/046.md"];

/** A first-parent line, oldest first, as `name:pr` entries; each change's parent is the one before it. */
function line(...names: string[]): TemplateChange[] {
  return names.map((entry, at) => {
    const [name = "", pr] = entry.split(":");
    const before = names[at - 1]?.split(":")[0];
    return {
      sha: sha(name),
      ...(before ? { parent: sha(before) } : {}),
      title: pr ? `change ${name} (#${pr})` : `change ${name}`,
      ...(pr ? { pr: Number(pr) } : {}),
      url: `https://github.com/${TEMPLATE_REPO}/pull/${pr ?? 0}`,
      at: `2026-12-${String(at + 1).padStart(2, "0")}T00:00:00.000Z`,
    };
  });
}

const MAIN = ["v0", "v1:300", "a:301", "b:302", "v2:303", "c:311", "d:313", "e:314"];

/**
 * Main as v1 ← a ← b ← v2 ← c ← d ← e: v1 and v2 are releases, a, c and d reach forks, b and e
 * change only osdu-spi. The newest change that reaches forks is d.
 */
function history(over: Partial<TemplateFacts> = {}): TemplateFacts {
  const [v0, v1, a, b, v2, c, d, e] = line(...MAIN) as [
    TemplateChange,
    TemplateChange,
    TemplateChange,
    TemplateChange,
    TemplateChange,
    TemplateChange,
    TemplateChange,
    TemplateChange,
  ];
  return {
    latestTag: "v2.0.0",
    mainAhead: 3,
    compares: {},
    synced: SYNCED,
    files: {
      [a.sha]: REACH,
      [b.sha]: OWN,
      [v2.sha]: OWN,
      [c.sha]: REACH,
      [d.sha]: REACH,
      [e.sha]: OWN,
    },
    sinceRelease: [e, d, c],
    releases: [
      { tag: "v2.0.0", changes: [v2, b, a] },
      { tag: "v1.5.0", changes: [v1] },
    ],
    markers: { [v0.sha]: v0 },
    ...over,
  };
}

function fork(
  service: string,
  stage: RolloutFork["stage"],
  at: string,
  over: Partial<RolloutFork> = {},
): RolloutFork {
  return {
    service,
    repo: `Azure/osdu-spi-${service}`,
    position: { marker: sha(at), label: at },
    carries: false,
    onTarget: stage === "Current" || stage === "Verify",
    stage,
    gates: [],
    heldBy: [],
    mergeHolds: [],
    released: false,
    unread: false,
    validation: { text: "·", tone: "idle" },
    merge: { text: "·", tone: "idle" },
    ...over,
  } as RolloutFork;
}

const pr = (number: number, service: string) => ({
  number,
  url: `https://github.com/Azure/osdu-spi-${service}/pull/${number}`,
  headSha: sha(`pr${number}`),
});
const run = (id: number, over: Partial<RunFact> = {}): RunFact =>
  ({
    id,
    url: `https://github.com/Azure/osdu-spi-x/actions/runs/${id}`,
    status: "completed",
    conclusion: "failure",
    createdAt: "2026-12-14T09:00:00.000Z",
    updatedAt: "2026-12-14T09:10:00.000Z",
    sha: sha("merge"),
    attempt: 1,
    ...over,
  }) as RunFact;

function build(
  forks: RolloutFork[],
  over: {
    facts?: TemplateFacts | undefined;
    rollout?: Partial<RolloutModel>;
    template?: Partial<TemplateModel>;
    rows?: Partial<TemplateRow>[];
  } = {},
) {
  const rollout = {
    head: { sha: sha("e"), tag: "v2.0.0", ahead: 3 },
    target: { sha: sha("d"), at: "", label: "v2.0.0 +2", url: "" },
    forks,
    total: forks.length,
    released: 0,
    next: "wait",
    schedule: {
      templateOpens: 0,
      templateOpeners: [],
      upstreamForks: 0,
      upstreamMaybe: 0,
      upstreamHalts: [],
    },
    ...over.rollout,
  } as unknown as RolloutModel;
  const template = {
    rows: (over.rows ?? []).map((row) => ({
      failures: [],
      delivery: { state: "ok" },
      dependabot: [],
      ready: false,
      ...row,
    })),
    ...over.template,
  } as unknown as TemplateModel;
  return templateTimeline({
    rollout,
    template,
    facts: "facts" in over ? over.facts : history(),
    mergeReads: { model: true, order: true },
  });
}

const shape = (built: ReturnType<typeof build>) =>
  built.timeline?.nodes.map(({ label, groups }) =>
    [label, ...groups.map(({ label: group, tone }) => `${tone}=${group}`)].join(" "),
  );

describe("the timeline", () => {
  test("starts at the oldest fork, draws what reaches forks and the releases, and ends on latest", () => {
    const built = build([
      fork("old", "Review", "a", { pr: pr(114, "old"), carries: true, gates: ["needs review"] }),
      fork("one", "Current", "d"),
      fork("two", "Current", "e"),
    ]);
    expect(shape(built)).toEqual([
      `${sha("a").slice(0, 7)} behind=1 fork`,
      "v2.0.0",
      sha("c").slice(0, 7),
      "latest current=2 forks",
    ]);
    const [, release, , latest] = required(built.timeline).nodes;
    expect(release?.kind).toBe("release");
    expect(release?.items.map(({ pr: item, tag }) => [item?.number, tag])).toEqual([
      [303, "v2.0.0"],
      [302, undefined],
      [301, undefined],
    ]);
    expect(latest?.items.map(({ pr: item, title }) => [item?.number, title])).toEqual([
      [314, "change e"],
      [313, "change d"],
    ]);
    expect(latest?.groups[0]?.forks).toEqual([
      { service: "one", sha: sha("d").slice(0, 7) },
      { service: "two", sha: sha("e").slice(0, 7) },
    ]);
  });

  test("with every fork on latest it starts at the newest release latest does not hold", () => {
    const built = build([fork("one", "Current", "d")]);
    expect(shape(built)).toEqual(["v2.0.0", sha("c").slice(0, 7), "latest current=1 fork"]);
  });

  test("with the rollout's target on main's head, latest still begins at the newest change that reaches forks", () => {
    const built = build([fork("one", "Current", "d"), fork("two", "Current", "e")], {
      rollout: { target: { sha: sha("e"), at: "", label: "", url: "" } },
    });
    expect(shape(built)).toEqual(["v2.0.0", sha("c").slice(0, 7), "latest current=2 forks"]);
    expect(
      required(built.timeline)
        .nodes.at(-1)
        ?.items.map(({ pr: item }) => item?.number),
    ).toEqual([314, 313]);
  });

  test("a latest that is itself a release keeps the release before it as its start", () => {
    const [v0, v1, a, b, v2] = line("v0", "v1:300", "a:301", "b:302", "v2:303") as [
      TemplateChange,
      TemplateChange,
      TemplateChange,
      TemplateChange,
      TemplateChange,
    ];
    const facts = history({
      mainAhead: 0,
      sinceRelease: [],
      files: { [a.sha]: REACH, [b.sha]: OWN, [v2.sha]: OWN },
      releases: [
        { tag: "v2.0.0", changes: [v2, b, a] },
        { tag: "v1.5.0", changes: [v1] },
      ],
      markers: { [v0.sha]: v0 },
    });
    const built = build([fork("one", "Current", "a")], {
      facts,
      rollout: {
        head: { sha: v2.sha, tag: "v2.0.0", ahead: 0 },
        target: { sha: a.sha, at: "", label: "", url: "" },
      },
    });
    expect(shape(built)).toEqual(["v1.5.0", "latest · v2.0.0 current=1 fork"]);
    expect(required(built.timeline).nodes.at(-1)).toMatchObject({ kind: "latest", tag: "v2.0.0" });
    expect(
      required(built.timeline)
        .nodes.at(-1)
        ?.items.map(({ pr: item }) => item?.number),
    ).toEqual([303, 302, 301]);
  });

  test("a fork on a commit that only osdu-spi changed hangs on the node before it and keeps its own commit", () => {
    const built = build([fork("lag", "Deliver", "b"), fork("one", "Current", "d")]);
    expect(shape(built)).toEqual([
      `${sha("a").slice(0, 7)} behind=1 fork`,
      "v2.0.0",
      sha("c").slice(0, 7),
      "latest current=1 fork",
    ]);
    expect(required(built.timeline).nodes[0]?.groups[0]?.forks).toEqual([
      { service: "lag", sha: sha("b").slice(0, 7) },
    ]);
  });

  test("a merge whose main run is red or unsettled is never drawn current", () => {
    const built = build(
      [
        fork("green", "Current", "d"),
        fork("wait", "Verify", "d", {
          settle: { state: "pending", why: "running", run: run(7, { status: "in_progress" }) },
        }),
        fork("red", "Verify", "d", { settle: { state: "red", run: run(8) } }),
        fork("stop", "Stopped", "d", {
          onTarget: true,
          stop: {
            where: "main",
            why: "real",
            at: "2026-12-14T09:10:00.000Z",
            run: 9,
            url: "https://x/9",
            state: "stopped",
          } as RolloutFork["stop"],
        }),
        fork("sync", "Deliver", "v2"),
        fork("back", "Deliver", "v2"),
      ],
      { rows: [{ service: "sync", delivery: { state: "failed", run: run(5) } }] },
    );
    expect(shape(built)).toEqual([
      "v2.0.0 behind=1 behind failed=1 sync failed",
      sha("c").slice(0, 7),
      "latest current=1 fork verifying=1 verifying failed=2 CI failed",
    ]);
    expect(
      built.todo.rows.map(({ name, tone, status, link }) => [name, tone, status, link?.label]),
    ).toEqual([
      ["red", "failed", "CI failed on main", "CI run"],
      ["stop", "failed", "CI failed on main", "CI run"],
      ["sync", "failed", "sync failed", "Sync Template run"],
      ["back", "behind", "no PR", undefined],
      ["wait", "verifying", "CI running", "CI run"],
    ]);
  });

  test("a fork not read is never placed on the line", () => {
    const built = build([
      fork("gone", "Not read", "a"),
      fork("lost", "Review", "nowhere"),
      fork("one", "Current", "d"),
    ]);
    expect(required(built.timeline).notRead).toEqual([
      { service: "gone", reason: "not read" },
      { service: "lost", reason: "its commit is not on main's line" },
    ]);
    expect(shape(built)).toEqual(["v2.0.0", sha("c").slice(0, 7), "latest current=1 fork"]);
    expect(built.todo.rows.find(({ name }) => name === "gone")).toEqual({
      kind: "fork",
      name: "gone",
      version: sha("a").slice(0, 7),
      tone: "not-read",
      status: "not read",
    });
  });

  test("a fork older than the releases read still starts the line from its own compare", () => {
    const [older, v0, v1, a, b, v2, c, d, e] = line("older", ...MAIN) as TemplateChange[];
    const facts = history({
      markers: { [required(older).sha]: required(older) },
      compares: {
        [required(older).sha]: {
          marker: required(older).sha,
          head: sha("e"),
          label: "v1.4.0",
          aheadBy: 8,
          shas: [],
          changes: [e, d, c, v2, b, a, v1, v0].map(required),
        },
      },
    });
    const built = build([fork("stale", "Deliver", "older"), fork("one", "Current", "d")], {
      facts,
    });
    expect(shape(built)?.[0]).toBe(`${sha("older").slice(0, 7)} behind=1 fork`);
    expect(shape(built)?.at(-1)).toBe("latest current=1 fork");
  });

  test("a marker that is not the first parent of the change past it never joins the line", () => {
    const [v0, v1, a, b, v2, c, d, e] = line(...MAIN);
    const side: TemplateChange = { ...required(v0), sha: sha("side") };
    const facts = history({
      markers: { [side.sha]: side },
      compares: {
        [side.sha]: {
          marker: side.sha,
          head: sha("e"),
          label: "v1.4.0",
          aheadBy: 8,
          shas: [],
          changes: [e, d, c, v2, b, a, v1, v0].map(required),
        },
      },
    });
    const built = build([fork("side", "Deliver", "side"), fork("one", "Current", "d")], { facts });
    expect(required(built.timeline).notRead).toEqual([
      { service: "side", reason: "its commit is not on main's line" },
    ]);
    expect(required(built.timeline).unread).toBe("1 not read");
  });

  test("with no rollout under way every fork read sits on latest and nothing is owed", () => {
    const built = templateTimeline({
      rollout: undefined,
      template: {
        head: { sha: sha("e"), at: "" },
        target: { sha: sha("d"), at: "", label: "v2.0.0 +2" },
        rows: [
          { service: "one", marker: sha("d") },
          { service: "two", marker: sha("e") },
          { service: "gone" },
          { service: "stale", marker: sha("a") },
        ],
      } as unknown as TemplateModel,
      facts: history(),
      mergeReads: { model: true, order: true },
      current: new Set(["one", "two", "gone"]),
    });
    expect(shape(built)).toEqual(["v2.0.0", sha("c").slice(0, 7), "latest current=2 forks"]);
    expect(built.timeline?.notRead).toEqual([
      { service: "gone", reason: "not read" },
      { service: "stale", reason: "not read" },
    ]);
    expect(built.todo.rows.map(({ name, tone, status }) => [name, tone, status])).toEqual([
      ["gone", "not-read", "not read"],
      ["stale", "not-read", "not read"],
    ]);
  });

  test("past its node budget, runs of commits no fork sits on fold into one", () => {
    const names = ["v0", "v1:300", ...Array.from({ length: 12 }, (_, at) => `c${at}:${400 + at}`)];
    const all = line(...names);
    const [v0, v1, ...rest] = all as [TemplateChange, TemplateChange, ...TemplateChange[]];
    const facts: TemplateFacts = {
      latestTag: "v1.5.0",
      mainAhead: rest.length,
      compares: {},
      synced: SYNCED,
      files: Object.fromEntries(rest.map((change) => [change.sha, REACH])),
      sinceRelease: [...rest].reverse(),
      releases: [{ tag: "v1.5.0", changes: [v1] }],
      markers: { [v0.sha]: v0 },
    };
    const head = required(rest.at(-1));
    const built = build([fork("mid", "Deliver", "c5"), fork("one", "Current", "c11")], {
      facts,
      rollout: { head: { sha: head.sha }, target: { sha: head.sha, at: "", label: "", url: "" } },
    });
    const nodes = required(built.timeline).nodes;
    expect(nodes.length).toBeLessThanOrEqual(8);
    expect(nodes.map(({ kind, label }) => `${kind}:${label}`)).toEqual([
      "release:v1.5.0",
      "fold:5 commits",
      `commit:${sha("c5").slice(0, 7)}`,
      "fold:5 commits",
      "latest:latest",
    ]);
    expect(nodes[1]?.items).toHaveLength(5);
    expect(nodes[1]?.items[0]?.pr?.number).toBe(404);
  });

  test("without the release history there is no line, and Next move still lists every fork", () => {
    const built = build([fork("old", "Deliver", "a")], { facts: { compares: {} } });
    expect(built.timeline).toBeUndefined();
    expect(built.todo.rows.map(({ name }) => name)).toEqual(["old"]);
  });

  test("a line with a hole between two releases is not drawn past the hole", () => {
    const facts = history();
    const broken = required(facts.releases)[0];
    required(broken).changes = required(broken).changes.slice(0, 2);
    const built = build([fork("one", "Current", "d")], { facts });
    expect(shape(built)).toEqual(["v2.0.0", sha("c").slice(0, 7), "latest current=1 fork"]);
    expect(required(built.timeline).nodes[0]?.items).toHaveLength(2);
  });
});

describe("Next move", () => {
  const open = (service: string, number: number, gates: string[], createdAt: string) => ({
    fork: fork(service, gates.length ? "Review" : "Merge", "v2", {
      pr: pr(number, service),
      carries: true,
      gates,
    }),
    row: { service, pr: { createdAt } as PrFact },
  });

  test("forks behind from one node with the same move are one row that opens, merge before review", () => {
    const forks = [
      open("partition", 270, ["needs review"], "2026-12-15T08:05:00Z"),
      open("legal", 142, ["needs review"], "2026-12-15T08:01:00Z"),
      open("schema", 156, ["fails Validation", "needs review"], "2026-12-15T08:02:00Z"),
      open("file", 133, [], "2026-12-15T08:03:00Z"),
    ];
    const built = build(
      forks.map(({ fork: entry }) => entry),
      { rows: forks.map(({ row }) => row) },
    );
    expect(built.todo.rows).toEqual([
      {
        kind: "fork",
        verb: "Merge",
        name: "file",
        version: sha("v2").slice(0, 7),
        tone: "behind",
        status: "approved · checks passed",
        lead: { words: "approved", tone: "ok" },
        link: { kind: "pr", label: "PR #133", url: pr(133, "file").url },
        since: "2026-12-15T08:03:00Z",
      },
      {
        kind: "group",
        key: expect.any(String),
        verb: "Review",
        links: "2 PRs",
        name: "2 forks",
        version: "v2.0.0",
        tone: "behind",
        status: "review required · checks passed",
        lead: { words: "review required", tone: "plain" },
        since: "2026-12-15T08:01:00Z",
        members: [
          {
            service: "partition",
            version: sha("v2").slice(0, 7),
            link: { kind: "pr", label: "PR #270", url: pr(270, "partition").url },
          },
          {
            service: "legal",
            version: sha("v2").slice(0, 7),
            link: { kind: "pr", label: "PR #142", url: pr(142, "legal").url },
          },
        ],
      },
      {
        kind: "fork",
        name: "schema",
        version: sha("v2").slice(0, 7),
        tone: "behind",
        status: "checks failing · review required",
        link: { kind: "pr", label: "PR #156", url: pr(156, "schema").url },
        since: "2026-12-15T08:02:00Z",
      },
    ]);
  });

  test("a group's key follows its move and words, not its forks", () => {
    const keys = (...forks: ReturnType<typeof open>[]) =>
      build(
        forks.map(({ fork: entry }) => entry),
        { rows: forks.map(({ row }) => row) },
      ).todo.rows.map(({ key }) => key);
    const passed = (service: string, ...holds: string[]) =>
      open(service, 1, ["needs review", ...holds], "2026-12-15T08:01:00Z");
    const running = (service: string) => passed(service, "checks running: Validation");
    const [first, second, ...rest] = keys(
      passed("one"),
      running("two"),
      passed("three"),
      running("four"),
    );
    expect(rest).toEqual([]);
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    expect(keys(passed("three", "behind main"), passed("five", "behind main"))).toEqual([first]);
    expect(keys(running("four"), running("six"))).toEqual([second]);
    expect(keys(passed("one"))).toEqual([undefined]);
  });

  test("15 to review and 2 approved read as Review 15 forks and Merge 2 forks, merge first", () => {
    const review = Array.from({ length: 15 }, (_, at) =>
      open(`r${at}`, 100 + at, ["needs review"], "2026-12-18T22:00:00Z"),
    );
    const approved = ["a0", "a1"].map((service, at) =>
      open(service, 200 + at, ["mergeability not read"], "2026-12-18T23:00:00Z"),
    );
    const forks = [...review, ...approved];
    const built = build(
      forks.map(({ fork: entry }) => entry),
      { rows: forks.map(({ row }) => row) },
    );
    expect(
      built.todo.rows.map(({ verb, name, status, lead, hover }) => [
        verb,
        name,
        status,
        lead?.tone,
        hover,
      ]),
    ).toEqual([
      [
        "Merge",
        "2 forks",
        "approved · checks passed",
        "ok",
        "a0: mergeability not read\na1: mergeability not read",
      ],
      ["Review", "15 forks", "review required · checks passed", "plain", undefined],
    ]);
    expect(built.todo.rows[0]?.members?.map(({ service, note }) => [service, note])).toEqual([
      ["a0", "mergeability not read"],
      ["a1", "mergeability not read"],
    ]);
  });

  test.each([
    ["merge order", "merges after storage, indexer", false],
    ["an unsettled earlier merge", "merges after storage settles", true],
    ["a stop elsewhere in the fleet", "merges paused: legal stopped on main", false],
    ["rollout evidence not read", "storage: failed jobs not read", true],
  ])("an approved PR held by %s has no Merge move", (_name, reason, unread) => {
    const entry = open("one", 1, ["mergeability not read"], "2026-12-18T22:00:00Z");
    entry.fork.mergeHolds = [{ reason, unread }];
    const row = build([entry.fork], { rows: [entry.row] }).todo.rows[0];
    expect(row?.verb).toBeUndefined();
    expect(row?.tone).toBe("behind");
    expect(row?.status).toContain(reason);
    expect(row?.status).toContain("mergeability not read");
    if (unread) expect(row?.status).not.toMatch(/^not read/);
  });

  test("an unread rollout hold keeps Review and the checks words on a read fork", () => {
    const entry = open(
      "one",
      1,
      ["checks running: Validation", "needs review", "mergeability not read"],
      "2026-12-18T22:00:00Z",
    );
    entry.fork.mergeHolds = [{ reason: "merge ordering not read", unread: true }];
    const row = build([entry.fork], { rows: [entry.row] }).todo.rows[0];
    expect(row).toMatchObject({
      tone: "behind",
      status: "review required · checks running · merge ordering not read",
      hover: "mergeability not read",
    });
    expect(row?.verb).toBe("Review");
  });

  test("a stopped unread fork has the shared rollout not read hold", () => {
    const stopped = fork("one", "Stopped", "v2", { unread: true });
    expect(templateMergeRolloutHolds(stopped, { model: true, order: true })).toContainEqual({
      reason: "rollout not read",
      unread: true,
    });
  });

  test.each([{ gates: [] }, { gates: ["mergeability not read"] }])(
    "an approved PR with gates $gates still has the Merge move",
    ({ gates }) => {
      const entry = open("one", 1, gates, "2026-12-18T22:00:00Z");
      expect(build([entry.fork], { rows: [entry.row] }).todo.rows[0]?.verb).toBe("Merge");
    },
  );

  test("a rollout hold on some approved forks stays on their lines and out of the Merge count", () => {
    const entries = [
      open("one", 1, [], "2026-12-18T22:00:00Z"),
      open("two", 2, [], "2026-12-18T22:00:00Z"),
      open("held", 3, [], "2026-12-18T22:00:00Z"),
    ];
    entries[2]?.fork.mergeHolds.push({
      reason: "merges after storage, indexer",
      unread: false,
    });
    const built = build(
      entries.map(({ fork: entry }) => entry),
      { rows: entries.map(({ row }) => row) },
    );
    expect(
      built.todo.rows.map(({ kind, verb, name, status, members }) => [
        kind,
        verb,
        name,
        status,
        members?.map(({ service }) => service),
      ]),
    ).toEqual([
      ["group", "Merge", "2 forks", "approved · checks passed", ["one", "two"]],
      [
        "fork",
        undefined,
        "held",
        "checks passed · approved · merges after storage, indexer",
        undefined,
      ],
    ]);
  });

  test("a hold only some forks of a move have stays off the row and on their own lines", () => {
    const forks = [
      open("one", 1, ["needs review", "behind main"], "2026-12-18T22:00:00Z"),
      open("two", 2, ["needs review", "behind main", "conflicts"], "2026-12-18T22:00:00Z"),
      open("three", 3, ["checks running: Validation", "needs review"], "2026-12-18T22:00:00Z"),
      open("solo", 4, ["mergeability not read"], "2026-12-18T22:00:00Z"),
    ];
    const built = build(
      forks.map(({ fork: entry }) => entry),
      { rows: forks.map(({ row }) => row) },
    );
    expect(
      built.todo.rows.map(({ verb, name, status, hover }) => [verb, name, status, hover]),
    ).toEqual([
      ["Merge", "solo", "approved · checks passed", "mergeability not read"],
      ["Review", "2 forks", "review required · checks passed · behind main", "two: conflicts"],
      ["Review", "three", "review required · checks running", undefined],
    ]);
    expect(built.todo.rows[1]?.members?.map(({ note }) => note)).toEqual([undefined, "conflicts"]);
  });

  test("a fork with no PR says when the next sync opens one, and the release PR comes last", () => {
    const built = build([fork("legal", "Deliver", "v2"), fork("one", "Current", "d")], {
      rollout: {
        schedule: {
          template: "2026-12-16T08:00:00.000Z",
          templateOpens: 1,
          templateOpeners: ["legal"],
        } as RolloutModel["schedule"],
      },
      template: {
        releasePr: {
          number: 309,
          title: "chore: release 2.1.0",
          url: "https://github.com/Azure/osdu-spi/pull/309",
          createdAt: "2026-12-01T00:00:00Z",
          draft: false,
        } as PrFact,
      },
    });
    expect(built.todo.rows).toEqual([
      {
        kind: "fork",
        name: "legal",
        version: sha("v2").slice(0, 7),
        tone: "behind",
        status: "no PR",
        opens: "2026-12-16T08:00:00.000Z",
      },
      {
        kind: "release",
        name: "osdu-spi",
        version: "release 2.1.0",
        tone: "release",
        link: { kind: "pr", label: "PR #309", url: "https://github.com/Azure/osdu-spi/pull/309" },
        status: "open",
        since: "2026-12-01T00:00:00Z",
      },
    ]);
    expect(built.todo.idle).toBeUndefined();
  });

  test.each([
    [["checks not green", "needs review"], {}, "checks not green · review required"],
    [["not read", "own diff"], {}, "approved · checks passed"],
    [["changes requested"], {}, "checks passed · changes requested"],
    [["needs review"], {}, "review required · checks passed"],
    [["fails Validation", "needs review"], {}, "checks failing · review required"],
    [["conflicts"], {}, "checks passed · approved · conflicts"],
    [
      ["merge blocked", "held by policy"],
      {},
      "checks passed · approved · merge blocked · held by policy",
    ],
    [[], { merge: { text: "env", tone: "idle" } }, "checks passed · approved · environment held"],
  ] as const)("a PR held by %j reads %s", (gates, over, status) => {
    const built = build([
      fork("one", "Review", "a", {
        pr: pr(1, "one"),
        carries: true,
        gates: [...gates],
        ...over,
      } as Partial<RolloutFork>),
    ]);
    expect(built.todo.rows[0]?.status).toBe(status);
  });

  test("a fork with no PR held by the environment says so, and syncing forks count their links", () => {
    const syncing = (id: number) => ({
      validation: { text: "running", tone: "run", url: `https://github.com/x/actions/runs/${id}` },
    });
    const built = build([
      fork("held", "Deliver", "a", {
        validation: { text: "env", tone: "idle" },
      } as Partial<RolloutFork>),
      fork("one", "Deliver", "c", syncing(1) as Partial<RolloutFork>),
      fork("two", "Deliver", "c", syncing(2) as Partial<RolloutFork>),
    ]);
    expect(built.todo.rows.map(({ name, status, links }) => [name, status, links])).toEqual([
      ["held", "no PR · environment held", undefined],
      ["2 forks", "syncing", "2 links"],
    ]);
  });

  test("with every fork released there is no move to make", () => {
    const built = build([fork("one", "Current", "d")], {
      rollout: { next: "release", released: 1 } as Partial<RolloutModel>,
    });
    expect(built.todo).toEqual({ rows: [] });
  });

  test("with nothing left and the forks to release, it says Release the forks", () => {
    const built = build([fork("one", "Current", "d"), fork("two", "Current", "e")], {
      rollout: { next: "release", released: 0 } as Partial<RolloutModel>,
    });
    expect(built.todo).toEqual({
      rows: [],
      idle: {
        title: "Release the forks",
        note: "2 of 2 on latest · 0 of 2 released",
        link: {
          kind: "run",
          label: "Fleet Release",
          url: "https://github.com/Azure/osdu-spi/actions/workflows/fleet-release.yml",
        },
      },
    });
  });
});

test("the live 10 December rollout projects a timeline and rows the contract accepts", () => {
  const facts = capturedLiveFacts();
  const template = required(facts.template.data);
  const chain = required(
    Object.values(template.compares).sort((a, b) => b.changes.length - a.changes.length)[0],
  );
  const marker: TemplateChange = {
    sha: chain.marker,
    title: "base",
    url: "https://github.com/Azure/osdu-spi/commit/base",
    at: "2026-10-01T00:00:00.000Z",
  };
  const [docs, target, pin, ...older] = chain.changes;
  template.sinceRelease = [docs, target].map(required);
  template.releases = [{ tag: "v2.0.0", changes: [required(pin), ...older, marker] }];
  facts.fleet = {
    at: LIVE_NOW.toISOString(),
    data: { rollout: null, vars: {} },
  };
  const reads = {
    github: githubEvidence(facts),
    fleet: [
      {
        source: TEMPLATE_REPO,
        object: ROLLOUT_PATH,
        observedAt: LIVE_NOW.toISOString(),
        completeness: { kind: "complete" as const },
      },
    ],
  };
  const visual = required(
    rolloutVisual({
      model: liveModel(facts),
      facts,
      reads,
      context: liveContext,
    }),
  );
  const projection = TemplateProjectionSchema.parse(visual.projection);
  expect(
    projection.timeline?.nodes.map(({ kind, label, groups }) => [
      kind,
      label,
      groups.map(({ label: group }) => group).join(),
    ]),
  ).toEqual([
    ["commit", chain.marker.slice(0, 7), "13 forks"],
    ["commit", required(older[2]).sha.slice(0, 7), ""],
    ["commit", required(older[1]).sha.slice(0, 7), ""],
    ["release", "v2.0.0", ""],
    ["latest", "latest", "3 forks"],
  ]);
  expect(projection.timeline?.notRead).toEqual([
    { service: "secret", reason: "its commit is not on main's line" },
  ]);
  const linked = (at: number) =>
    projection.timeline?.nodes
      .at(at)
      ?.groups.flatMap(({ forks }) => forks.map(({ link }) => link?.kind));
  expect(new Set(linked(0))).toEqual(new Set(["pr"]));
  expect(new Set(linked(-1))).toEqual(new Set([undefined]));
  expect(
    projection.todo?.rows.map(({ kind, name, version, status }) => [kind, name, version, status]),
  ).toEqual([
    ["group", "13 forks", chain.marker.slice(0, 7), "review required · checks passed"],
    ["fork", "secret", "secret-", "review required · checks passed"],
    ["release", "osdu-spi", "release 2.1.0", "open"],
  ]);
});

test("the name line reads the tag, then main's commit once past it, or the commit alone", () => {
  const head = "dd100f6c3e5a7b9d1f20416385a7c9e1b3d5f708";
  expect(headVersion({ sha: head, tag: "v2.0.0", ahead: 8 }).label).toBe("v2.0.0+dd100f6");
  expect(headVersion({ sha: head, tag: "v2.0.0", ahead: 0 }).label).toBe("v2.0.0");
  expect(headVersion({ sha: head }).label).toBe("dd100f6");
});
