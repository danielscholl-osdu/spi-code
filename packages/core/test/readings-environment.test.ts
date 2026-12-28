// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { environmentOwnOpen } from "../src/brief/environment.js";
import { buildBriefing, type FocusItem } from "../src/brief/index.js";
import { GITHUB_LIST_SOURCE, githubListKey } from "../src/collect/github-read.js";
import { builtInFleet, fleetOf } from "../src/config.js";
import { createContext } from "../src/context.js";
import type { ReadRecord } from "../src/evidence/index.js";
import { emptyFacts, type Facts, type IssueFact } from "../src/facts.js";
import { buildModel, type Model } from "../src/model/index.js";
import { environmentReading } from "../src/readings/environment.js";
import { NOT_READ } from "../src/readings/index.js";
import type { SweepReads } from "../src/sweep/index.js";
import sweep from "./fixtures/upstream-1106.json";
import { withAlertSources } from "./harness.js";
import { internalNames, readingText } from "./reading-text.js";
import { sweep1116Context, sweep1116Facts, sweep1116Model } from "./sweep-1116.js";

const recorded1116: SweepReads = JSON.parse(
  readFileSync(new URL("./fixtures/upstream-1116-reads.json", import.meta.url), "utf8"),
);

const previous = process.env.TZ;
process.env.TZ = "America/Chicago";
afterAll(() => {
  if (previous === undefined) delete process.env.TZ;
  else process.env.TZ = previous;
});

const context = createContext({
  fleet: fleetOf(
    builtInFleet(fileURLToPath(new URL("./fixtures/upstream-services.json", import.meta.url))),
  ),
});
const facts: Facts = { ...emptyFacts(), ...(structuredClone(sweep) as unknown as Partial<Facts>) };
const now = new Date(facts.sweep?.at ?? "");
const model = buildModel(facts, now, {}, context);
const briefing = buildBriefing(model, { state: "clear", problems: [] }, now, context);
const items: FocusItem[] = [...briefing.focus, ...briefing.rest];
const stackRepo = context.stackRepo;

const environment = (
  over: {
    model?: Model;
    items?: readonly FocusItem[];
    reads?: readonly ReadRecord[];
    lifecycle?: readonly ReadRecord[];
  } = {},
) =>
  environmentReading({
    model: over.model ?? model,
    items: over.items ?? items,
    facts,
    lifecycle: over.lifecycle ?? [],
    reads: over.reads ?? [],
    stackRepo,
    now,
  });

const read = (object: string, extra: Partial<ReadRecord> = {}): ReadRecord => ({
  source: "github",
  object,
  observedAt: now.toISOString(),
  completeness: { kind: "complete" },
  ...extra,
});

const envItem = (n: number, rung: FocusItem["rung"]): FocusItem => ({
  ...(items[0] as FocusItem),
  id: `stack:extra-${n}`,
  ids: [`stack:extra-${n}`],
  rung,
  scope: "Environment",
  title: `Environment item ${n}`,
});

describe("Environment reading on the recorded 6 Nov sweep", () => {
  it("reads the stack repository's open work", () => {
    const reading = environment();
    for (const text of [
      reading.headline,
      ...reading.tiles.flatMap((t) => [t.label, t.value, t.counts]),
    ])
      expect(text).not.toMatch(/deployable|Lane|Stopped/);
    expect(reading.tiles[0]).toEqual({
      label: "Stack repository",
      value: "2",
      counts: "open · 2 issues (1 bug) · 0 pull requests",
    });
    expect(reading.folded).toBe(
      "Open in osdu-spi-stack: [bug] spi build fails on Dockerfiles with FROM --platform: ACR dependency scan rejects it #463, and 1 more.",
    );
  });

  it("counts and folds a pipeline pull request on the stack repository", () => {
    const repos = facts.github.data?.repos ?? {};
    const pr = Object.values(repos).flatMap((r) => r.prs)[0];
    const repo = repos[stackRepo];
    if (!pr || !repo) throw new Error("no recorded pull request or stack repository");
    const release = {
      ...pr,
      number: 999,
      title: "chore: release 0.36.0",
      head: "release-please--branches--main",
    };
    const github = facts.github.data;
    if (!github) throw new Error("no github read");
    const withRelease: Facts = {
      ...facts,
      github: {
        ...facts.github,
        data: {
          ...github,
          repos: {
            ...repos,
            [stackRepo]: { ...repo, prs: [release], issues: [], openPrs: 1, openIssues: 0 },
          },
        },
      },
    };
    const reading = environmentReading({
      model: buildModel(withRelease, now, {}, context),
      items: [],
      facts: withRelease,
      lifecycle: [],
      reads: [],
      stackRepo,
      now,
    });
    expect(reading.tiles[0]).toEqual({
      label: "Stack repository",
      value: "1",
      counts: "open · 0 issues · 1 pull request",
    });
    expect(reading.folded).toBe("Open in osdu-spi-stack: chore: release 0.36.0 #999.");
  });

  it("shows no internal names", () => {
    const reading = environment();
    expect(readingText(reading).flatMap(internalNames)).toEqual([]);
    expect(reading).not.toHaveProperty("qualifier");
  });

  it("stays within five items and shows no internal names", () => {
    const reading = environment();
    expect(reading.items.length).toBeLessThanOrEqual(5);
    expect(readingText(reading).flatMap(internalNames)).toEqual([]);
    expect(reading).not.toHaveProperty("qualifier");
  });

  it("caps environment items at five, grouped by when they bite, and folds the rest", () => {
    const extra = [
      envItem(1, 2),
      envItem(2, 0),
      envItem(3, 1),
      envItem(4, 2),
      envItem(5, 2),
      envItem(6, 2),
      envItem(7, 2),
    ];
    const service = { ...envItem(8, 0), id: "other", ids: ["other"], scope: "entitlements" };
    const reading = environment({ items: [...items, service, ...extra] });
    expect(reading.items.map((i) => [i.id, i.group])).toEqual([
      ["stack:extra-2", "Stopped"],
      ["stack:extra-3", "Waiting on you"],
      ["stack:extra-1", "Ready to move"],
      ["stack:extra-4", "Ready to move"],
      ["stack:extra-5", "Ready to move"],
    ]);
    expect(reading.folded).toMatch(/^2 more items: Environment environment item 6, /);
  });

  it("publishes ownEmpty only from fresh whole list records and empty full membership", () => {
    const at = "2026-11-06T14:02:30.000Z";
    const record = (list: "pullRequests" | "issues"): ReadRecord => ({
      source: GITHUB_LIST_SOURCE,
      object: githubListKey(stackRepo, list),
      observedAt: at,
      completeness: { kind: "complete" },
    });
    const proved = structuredClone(facts);
    const stack = proved.github.data?.repos[stackRepo];
    if (!stack || !proved.github.data) throw new Error("The recorded sweep has Stack");
    proved.sweep = { at: now.toISOString(), ms: 30_000, calls: 1, errors: 0 };
    proved.github = {
      ...proved.github,
      at,
      data: {
        ...proved.github.data,
        repos: {
          ...proved.github.data.repos,
          [stackRepo]: { ...stack, prs: [], issues: [], openPrs: 0, openIssues: 0 },
        },
        programReads: {
          ...proved.github.data.programReads,
          [stackRepo]: { pullRequests: record("pullRequests"), issues: record("issues") },
        },
      },
    };
    proved.lifecycle = { ...proved.lifecycle, at, error: undefined };
    proved.security = { at, data: { [stackRepo]: { dependabot: [], code: [] } } };
    const emptyModel: Model = {
      ...buildModel(withAlertSources(proved), now, {}, context),
      queue: { ...model.queue, items: [], dismissed: [] },
    };
    const complete = (source: string, object: string): ReadRecord => ({
      source,
      object,
      observedAt: at,
      completeness: { kind: "complete" },
    });
    const reads: SweepReads = {
      lifecycle: [complete("lifecycle", "lifecycle")],
      security: [complete(stackRepo, "security")],
    };
    const provedRepo = () => {
      const repo = proved.github.data?.repos[stackRepo];
      if (!repo) throw new Error("The proof has a Stack repository");
      return repo;
    };
    const provedLists = () => {
      const lists = proved.github.data?.programReads?.[stackRepo];
      if (!lists) throw new Error("The proof has Stack list records");
      return lists;
    };
    const lifecycleRead = () => {
      const read = reads.lifecycle?.[0];
      if (!read) throw new Error("The proof has a lifecycle read");
      return read;
    };
    const briefingOf = (evidence = true) =>
      buildBriefing(
        emptyModel,
        { state: "clear", problems: [] },
        now,
        context,
        evidence ? { facts: proved, reads } : undefined,
      );
    expect(briefingOf().environment.ownEmpty).toBe(true);
    expect(briefingOf().environment).not.toHaveProperty("ownIssues");
    expect(briefingOf(false).environment).not.toHaveProperty("ownEmpty");

    const issue: IssueFact = {
      repo: stackRepo,
      number: 552,
      title: "[feat] Upgrade Elasticsearch to 9.x and the ECK operator to 3.x",
      url: `https://github.com/${stackRepo}/issues/552`,
      createdAt: at,
      updatedAt: at,
      labels: ["enhancement"],
      comments: 0,
    };
    Object.assign(provedRepo(), { issues: [issue], openIssues: 1 });
    expect(briefingOf().environment).toMatchObject({ ownIssues: 1 });
    expect(briefingOf().environment).not.toHaveProperty("ownEmpty");
    provedRepo().openIssues = 2;
    expect(briefingOf().environment).not.toHaveProperty("ownIssues");
    Object.assign(provedRepo(), { issues: [], openIssues: 0 });

    for (const change of [
      () => {
        delete proved.sweep;
      },
      () => {
        delete proved.github.at;
      },
      () => {
        delete proved.github.data?.programReads?.[stackRepo]?.issues;
      },
      () => {
        provedRepo().openPrs = 1;
      },
      () => {
        provedRepo().openIssues = 1;
      },
      () => {
        provedLists().issues = {
          ...record("issues"),
          completeness: { kind: "cut", reason: "issues", read: 0, total: 1 },
        };
      },
      () => {
        provedLists().issues = {
          ...record("issues"),
          retainedFrom: "2026-11-05T14:02:30.000Z",
        };
      },
      () => {
        provedLists().issues = {
          ...record("issues"),
          observedAt: "2026-11-05T14:02:30.000Z",
        };
      },
      () => {
        reads.lifecycle = [
          {
            ...lifecycleRead(),
            failure: "GitHub did not read lifecycle work",
            retainedFrom: "2026-11-05T14:02:30.000Z",
          },
        ];
      },
      () => {
        const member = model.queue.items[0];
        if (!member) throw new Error("The recorded sweep has a queue member");
        emptyModel.queue.items = [{ ...member, scope: "Environment" }];
      },
    ]) {
      const before = structuredClone({ proved, reads, model: emptyModel });
      change();
      expect(briefingOf().environment).not.toHaveProperty("ownEmpty");
      Object.assign(proved, before.proved);
      Object.assign(reads, before.reads);
      emptyModel.queue.items = before.model.queue.items;
    }
    const row = emptyModel.repositories.rows.find(({ repo }) => repo === stackRepo);
    if (!row) throw new Error("The proof has a Stack row");
    for (const list of ["dependabot", "code"] as const)
      for (const read of ["hidden", "capped", "retained", "unread"] as const) {
        const { reads: whole } = row;
        row.reads = { ...whole, [list]: read };
        expect(briefingOf().environment, `${list} ${read}`).not.toHaveProperty("ownEmpty");
        row.reads = whole;
      }
    expect(briefingOf().environment.ownEmpty).toBe(true);
  });

  it("publishes ownEmpty from current 16 Nov work areas with reused complete records", () => {
    const proved = sweep1116Facts();
    const stack = sweep1116Context.stackRepo;
    const at = "2026-11-17T01:06:20.000Z";
    const record = (list: "pullRequests" | "issues"): ReadRecord => ({
      source: GITHUB_LIST_SOURCE,
      object: githubListKey(stack, list),
      observedAt: at,
      completeness: { kind: "complete" },
    });
    const data = proved.github.data;
    const repo = data?.repos[stack];
    if (!data || !repo) throw new Error("The recorded 16 Nov sweep has Stack");
    data.repos[stack] = { ...repo, prs: [], issues: [], openPrs: 0, openIssues: 0 };
    data.programReads = {
      ...data.programReads,
      [stack]: { pullRequests: record("pullRequests"), issues: record("issues") },
    };
    delete proved.github.error;
    delete proved.lifecycle.error;
    const recordedModel = sweep1116Model(withAlertSources(proved));
    const empty: Model = {
      ...recordedModel,
      queue: { ...recordedModel.queue, items: [], dismissed: [] },
    };
    const reads = structuredClone(recorded1116);

    expect(environmentOwnOpen(empty, proved, reads, stack)).toBe(0);
    const member = recordedModel.queue.items[0];
    if (!member) throw new Error("The recorded 16 Nov sweep has queue membership");
    expect(
      environmentOwnOpen(
        {
          ...empty,
          queue: { ...empty.queue, items: [{ ...member, scope: "Environment" }] },
        },
        proved,
        reads,
        stack,
      ),
    ).toBeUndefined();

    const failedArea = structuredClone(proved);
    failedArea.security.error = "GitHub did not read security work";
    expect(environmentOwnOpen(empty, failedArea, reads, stack)).toBeUndefined();

    const staleSecurity = structuredClone(proved);
    const staleReads = structuredClone(reads);
    const securityAt = new Date(Date.parse(at) - 31 * 60_000).toISOString();
    staleSecurity.security.at = securityAt;
    staleReads.security = staleReads.security?.map((read) => ({
      ...read,
      observedAt: securityAt,
    }));
    expect(environmentOwnOpen(empty, staleSecurity, staleReads, stack)).toBeUndefined();

    for (const extra of [
      { failure: "GitHub did not read lifecycle work" },
      { completeness: { kind: "cut" as const, reason: "page limit", read: 0, total: 1 } },
      { retainedFrom: "2026-11-05T22:58:04.884Z" },
      { inferred: true },
    ]) {
      const spoiled = structuredClone(reads);
      spoiled.lifecycle = spoiled.lifecycle?.map((read, index) =>
        index === 0 ? { ...read, ...extra } : read,
      );
      expect(environmentOwnOpen(empty, proved, spoiled, stack)).toBeUndefined();
    }
  });

  it("names v0.35.3 ready with its green time", () => {
    const reading = environment();
    expect(reading.headline).toBe("v0.35.3 is ready, green since 11-05 22:20.");
  });

  it("qualifies itself only on failed or cut reads of the environment", () => {
    expect(
      environment({ reads: [read("Azure/osdu-spi-partition", { failure: "boom" })] }),
    ).not.toHaveProperty("qualifier");
    expect(environment({ reads: [read(stackRepo, { failure: "boom" })] }).qualifier).toBe(
      "A read failed for the environment, so this reading could be missing something.",
    );
    expect(
      environment({
        lifecycle: [
          read(`repos/${stackRepo}/actions/runs`, {
            completeness: { kind: "cut", reason: "page limit", read: 100, total: 240 },
          }),
        ],
      }).qualifier,
    ).toBe(
      "GitHub truncated a read of the environment, so this reading could be missing something.",
    );
    expect(
      environment({
        reads: [read(stackRepo, { failure: "HTTP 502" })],
        lifecycle: [
          read(`repos/${stackRepo}/actions/runs`, {
            completeness: { kind: "cut", reason: "page limit", read: 100, total: 240 },
          }),
        ],
      }).qualifier,
    ).toBe(
      "GitHub truncated a read of the environment and a read failed, so this reading could be missing something.",
    );
  });

  it("does not call a read that was put off failed", () => {
    const retainedFrom = "2026-11-05T22:20:00.000Z";
    const skipped = {
      ...read("lifecycle", { failure: "Read deferred: insufficient budget", retainedFrom }),
      source: "lifecycle",
    };
    const throttled = read(`repos/${stackRepo}/actions/runs`, {
      failure: "GitHub throttled REST until later",
      retainedFrom,
    });
    for (const lifecycle of [[skipped], [throttled], [skipped, throttled]])
      expect(environment({ lifecycle }).qualifier).toBe(
        "Some reads were put off for the environment, so this reading could be missing something.",
      );
    expect(
      environment({ reads: [read(stackRepo, { failure: "boom" })], lifecycle: [skipped] })
        .qualifier,
    ).toBe(
      "A read failed and some reads were put off for the environment, so this reading could be missing something.",
    );
  });

  it("words a held or running environment's headline", () => {
    const run = model.stack.lastGreen;
    if (!run) throw new Error("no green run");
    const inflight = {
      ...model,
      stack: {
        ...model.stack,
        deployable: { state: "no" as const, reason: "env-upgrade in flight" },
        inflight: { run: { ...run, kind: "upgrade" as const, target: "v0.36.0" }, stages: [] },
      },
    };
    const held = {
      ...model,
      stack: {
        ...model.stack,
        deployable: { state: "no" as const, reason: "The environment is in maintenance." },
      },
    };
    const since = now.getTime() - (2 * 24 + 13) * 3_600_000;
    const timed = {
      ...held,
      stack: {
        ...held.stack,
        availability: { share: 0.9, long: 1, longMs: 0, heldNow: true, since },
      },
    };
    const running = environment({ model: inflight }).headline;
    const unknownStart = environment({ model: held }).headline;
    const long = environment({ model: timed }).headline;
    expect(running).toBe("v0.35.3 is in maintenance while an upgrade to v0.36.0 runs.");
    expect(unknownStart).toBe("v0.35.3 is in maintenance, no run in flight.");
    expect(long).toBe("v0.35.3 in maintenance for 2\u00a0d 13\u00a0h, no run in flight.");
  });
});

describe("Environment reading before anything was read", () => {
  const empty = emptyFacts();
  const unread = environmentReading({
    model: buildModel(empty, now, {}, context),
    items: [],
    facts: empty,
    lifecycle: [],
    reads: [],
    stackRepo,
    now,
  });

  it("reads the stack repository as not read yet, never as zero", () => {
    expect(unread.headline).toBe(`The environment is ${NOT_READ}.`);
    expect(unread.tiles.map((t) => t.value)).toEqual([NOT_READ]);
    expect(readingText(unread).join(" ")).not.toMatch(/\b0\b/);
    expect(unread.folded).toBeNull();
  });
});
