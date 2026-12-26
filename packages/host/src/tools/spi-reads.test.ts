// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import type { Card, InspectResult, ViewSnapshot } from "@spi-code/contracts";
import {
  AUTOMATION_APP,
  buildModel,
  emptyFacts,
  fleetOf,
  projectTemplateMerges,
  type ReadRecord,
  SWEEP_MS,
  TEMPLATE_REPO,
  templateProofKey,
} from "@spi-code/core";
import {
  journalOutputRedactor,
  type ToolOutputRedactor,
  type TurnRequest,
} from "@spi-code/threads";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  appStyle,
  beforeUpstreamPane,
  detailFeedPath,
  fixtureInput,
  mixedFixtureInput,
  recordedInput,
  recordedSnapshotPath,
  unverifiedForkInput,
} from "../../test/watch/snapshot-fixture.js";
import { FakeSession } from "../testing/fake-session.js";
import { type CollectorReads, latestSweep, type SavedSweep } from "../threads/context/sweep.js";
import { projectWatch, type WatchInput } from "../watch/project.js";
import { buildPermissionGate } from "./permission-gate.js";
import { buildGatedTool, type TierCheck } from "./registry.js";
import { SPI_RESULT_BYTE_BUDGET, spiReadTools, spiToolProvider } from "./spi-reads.js";

const view: ViewSnapshot = JSON.parse(readFileSync(recordedSnapshotPath, "utf8"));
const feed: InspectResult[] = JSON.parse(readFileSync(detailFeedPath, "utf8"));
const plain: Pick<ToolOutputRedactor, "value"> = {
  value: (value) => value,
};
const recorded = appStyle(recordedInput());
const collected = ({ reads, releaseRecords }: WatchInput): CollectorReads => ({
  ...reads,
  releases: releaseRecords,
});
const saved = (snapshot: ViewSnapshot = view, reads = collected(recorded)): SavedSweep => ({
  view: snapshot,
  reads,
  inspect: async (id) => {
    const result = feed.find((entry) => entry.id === id);
    return result && { kind: "queue item", result };
  },
});
const projected = (input: WatchInput) => saved(projectWatch(input), collected(input));

function session(
  sweep: SavedSweep | undefined,
  redactor: typeof plain = journalOutputRedactor,
  check?: TierCheck,
  cards?: () => readonly Card[],
) {
  const tools = spiToolProvider(spiReadTools(() => sweep, redactor, check, cards)).offer();
  return new FakeSession({
    tools,
    availableTools: tools.map(({ name }) => `custom:${name}`),
    onPermissionRequest: buildPermissionGate(),
  });
}
async function call(name: string, args: object = {}, ...sweep: [SavedSweep | undefined] | []) {
  const output = await session(sweep.length ? sweep[0] : saved()).callTool(name, args);
  if (typeof output !== "string") throw new Error(`${name} answered ${typeof output}`);
  return JSON.parse(output);
}
async function callWithCards(
  name: string,
  args: object,
  sweep: SavedSweep,
  cards: () => readonly Card[],
) {
  const output = await session(sweep, plain, undefined, cards).callTool(name, args);
  if (typeof output !== "string") throw new Error(`${name} answered ${typeof output}`);
  return JSON.parse(output);
}

const releasesRead = structuredClone(view);
for (const source of releasesRead.provenance) {
  if (source.envelope?.source === "releases") {
    source.envelope = {
      source: "releases",
      state: "fresh",
      observedAt: view.sweptAt,
      completeness: { kind: "complete" },
    };
  }
}
const reading = (kind: string) => view.readings.find(({ anchor }) => anchor.kind === kind)?.content;
const legal = view.services?.find(({ service }) => service === "legal");
const ALL = [
  "spi_brief",
  "spi_line",
  "spi_radar",
  "spi_template",
  "spi_stack",
  "spi_release_notes",
  "spi_security",
  "spi_inspect",
  "spi_evidence",
];
const ARGS: Record<string, object> = {
  spi_line: { service: "legal" },
  spi_inspect: { id: "radar:partition" },
  spi_evidence: { path: "/services/2/home" },
};

it("reports the recorded template PRs and says when their merge evidence was not read", async () => {
  const { context, reads } = recorded;
  const facts = structuredClone(recorded.facts);
  delete facts.github.data?.lists;
  const candidates = context.fleet.forks.flatMap(({ repo }) =>
    (facts.github.data?.repos[repo]?.prs ?? [])
      .filter(
        ({ head, labels }) => head.startsWith("template-sync/") || labels.includes("template-sync"),
      )
      .map(({ number }) => ({ repo, number })),
  );
  expect(candidates.length).toBeGreaterThan(0);
  const out = await call(
    "spi_template",
    {},
    {
      ...saved(),
      actionEvidence: { facts, context, reads },
    },
  );
  expect(out.templatePullRequests).toHaveLength(candidates.length);
  expect(out.templatePullRequests).toMatchObject(
    candidates.map((candidate) => ({
      ...candidate,
      eligible: false,
      heldReason: expect.stringContaining("not read"),
      evidence: "not read",
    })),
  );
  expect(out.templatePrsNotRead).toEqual(context.fleet.forks.map(({ repo }) => repo));
  const first = candidates[0]?.repo;
  expect(
    await call(
      "spi_template",
      { service: first },
      {
        ...saved(),
        actionEvidence: { facts, context, reads },
      },
    ),
  ).toMatchObject({
    templatePullRequests: candidates.filter(({ repo }) => repo === first),
    templatePrsNotRead: [first],
  });
  expect(await call("spi_template")).toMatchObject({ templatePullRequests: "not read" });
});

function eligibleTemplateSweep(
  count = 2,
  ready = new Set(Array.from({ length: count }, (_, i) => i)),
) {
  const facts = structuredClone(recorded.facts);
  const github = facts.github.data;
  const template = facts.template.data;
  if (!github || !template) throw new Error("Expected recorded GitHub and template facts");

  const sourceForks = recorded.context.fleet.forks.filter(
    ({ id }) => id === "legal" || id === "schema",
  );
  const forks = Array.from({ length: count }, (_, index) => {
    const source = sourceForks[index % sourceForks.length];
    if (!source) throw new Error("Expected recorded legal and schema forks");
    return count <= sourceForks.length
      ? source
      : {
          ...source,
          id: `fork-${index}`,
          repo: `danielscholl-osdu/test-fork-${index}`,
        };
  });
  const read = (source: string, object: string): ReadRecord => ({
    source,
    object,
    observedAt: view.sweptAt,
    completeness: { kind: "complete" },
  });
  let now = Date.parse(view.sweptAt);
  const context = {
    ...recorded.context,
    fleet: fleetOf(forks),
    clock: { now: () => new Date(now) },
    rollout: { lanes: 5 },
  };
  const reads = {
    github: [read("github", TEMPLATE_REPO)],
    template: [read(TEMPLATE_REPO, "compare")],
    fleet: [read(TEMPLATE_REPO, ".github/fleet/rollout.json")],
  };
  const vars: NonNullable<typeof facts.fleet.data>["vars"] = {};
  github.lists = {};
  template.proofs = {};
  const check = {
    id: 101,
    name: "Validation Summary",
    workflow: "Validation",
    status: "COMPLETED",
    conclusion: "SUCCESS",
  };

  for (const [index, { repo }] of forks.entries()) {
    const source = sourceForks[index % sourceForks.length];
    const original = source && github.repos[source.repo];
    const fork = original
      ? { ...structuredClone(original), prs: structuredClone(original.prs) }
      : undefined;
    const candidate = fork?.prs.find(({ head }) => head.startsWith("template-sync/"));
    if (!source || !fork?.head || !candidate)
      throw new Error(`Expected a recorded template PR for ${repo}`);
    const baseSha = fork.head.sha;
    const pr = {
      ...candidate,
      repo,
      baseSha,
      state: "OPEN",
      headRepo: repo,
      baseRepo: repo,
      author: AUTOMATION_APP,
      authorApp: true,
      draft: false,
      mergeState: "CLEAN",
      reviewDecision: ready.has(index) ? "APPROVED" : "REVIEW_REQUIRED",
      queueRequired: false,
      queueEntry: null,
      checks: [check],
    };
    fork.prs = [pr];
    github.repos[repo] = fork;
    const listRead = read("github-list", `${repo}@pullRequests`);
    github.lists[repo] = {
      pullRequests: { read: listRead, data: { total: 1, rows: [pr] } },
      issues: { read: read("github-list", `${repo}@issues`) },
      pastPrs: { read: read("github-list", `${repo}@pastPrs`), data: { rows: [] } },
      closedIssues: { read: read("github-list", `${repo}@closedIssues`) },
    };
    const key = templateProofKey(repo, pr.number);
    const object = (part: string) => `proof:${key}:${part}`;
    const objects = {
      pull: object("pull"),
      delta: [
        object(`delta:${baseSha}:${pr.headSha}`),
        object(`tree:${baseSha}`),
        object(`tree:${pr.headSha}`),
      ],
      rules: object("rules"),
      reviews: object("reviews"),
      checks: [object("checks"), object("statuses")],
      owner: [],
    };
    template.proofs[key] = {
      repo,
      number: pr.number,
      headSha: pr.headSha,
      baseSha,
      mergeBaseSha: baseSha,
      pullState: "OPEN",
      pullRefs: { head: pr.head, base: pr.base, headRepo: repo, baseRepo: repo },
      autoMerge: false,
      delta: [],
      rules: {
        codeOwnerReview: true,
        dismissStaleReviews: true,
        lastPushApproval: true,
        strict: true,
        requiredChecks: [{ context: check.name, integrationId: check.id }],
      },
      reviews: [
        { headSha: pr.headSha, state: "APPROVED", reviewer: 71, authorAssociation: "OWNER" },
      ],
      checks: { runs: [{ ...check, context: check.name, appId: check.id }], statuses: [] },
      reads: objects,
    };
    reads.github.push(read("github", repo));
    reads.template.push(
      ...Object.values(objects)
        .flat()
        .map((part) => read(TEMPLATE_REPO, part)),
    );
    reads.fleet.push(read(repo, "actions/variables"));
    vars[repo] = {};
  }
  facts.fleet = {
    at: view.sweptAt,
    data: { vars, rollout: JSON.stringify({ schema: 1, ...context.rollout }) },
  };
  const sweep = { ...saved(), actionEvidence: { facts, context, reads } };
  return {
    sweep,
    forks,
    check,
    setNow(value: number) {
      now = value;
    },
    now,
  };
}

it("returns eligible template merge rows while their saved evidence is fresh", async () => {
  const { sweep, forks, check, setNow, now } = eligibleTemplateSweep();
  const out = await call("spi_template", {}, sweep);
  expect(out.templatePullRequests).toMatchObject(
    forks.map(({ repo, id }) => ({
      repo,
      service: id,
      eligible: true,
      evidence: {
        approvalAtHead: true,
        autoMerge: false,
        queueRequired: false,
        queueEntry: null,
        requiredChecks: [{ context: check.name, integrationId: check.id, state: "green" }],
        coreHeldGates: [],
      },
    })),
  );
  expect(out).not.toHaveProperty("templatePrsNotRead");
  const legal = await call("spi_template", { service: "legal" }, sweep);
  expect(legal.templatePullRequests).toMatchObject([{ service: "legal", eligible: true }]);
  expect(await call("spi_template", { service: "nope" }, sweep)).toMatchObject({ found: false });

  setNow(now + 2 * SWEEP_MS + 1);
  const aged = await call("spi_template", {}, sweep);
  expect(aged.templatePullRequests).toMatchObject(
    forks.map(({ repo }) => ({
      repo,
      eligible: false,
      heldReason: "pull request not read",
      evidence: "not read",
    })),
  );
  expect(aged.templatePrsNotRead).toEqual(forks.map(({ repo }) => repo));
  expect(aged.templatePullRequestCounts).toEqual({
    merged: 0,
    verified: 0,
    ready: 0,
    needsReview: 0,
    held: 0,
    running: 0,
    notRead: 2,
  });
});

it("keeps eligible rows from a 17-row result that the byte budget trims", async () => {
  const ready = new Set([15, 16]);
  const { sweep, forks } = eligibleTemplateSweep(17, ready);
  const out = await call("spi_template", {}, sweep);

  expect(out.templatePullRequestCounts).toEqual({
    merged: 0,
    verified: 0,
    ready: 2,
    needsReview: 15,
    held: 0,
    running: 0,
    notRead: 0,
  });
  expect(
    out.templatePullRequests.slice(0, 2).map(({ service }: { service: string }) => service),
  ).toEqual([...ready].map((index) => forks[index]?.id));
  expect(out.leftOut.templatePullRequests).toBeGreaterThan(0);
});

it("overlays an applied merge card on an older template sweep", async () => {
  const { sweep, forks } = eligibleTemplateSweep();
  const fork = forks[0];
  const row = sweep.actionEvidence
    ? await call("spi_template", {}, sweep).then((output) =>
        output.templatePullRequests.find(({ repo }: { repo: string }) => repo === fork?.repo),
      )
    : undefined;
  if (!fork || !row) throw new Error("Expected a template pull request row");
  const mergeSha = "e".repeat(40);
  const card: Card = {
    id: "merge-card",
    threadId: "thread",
    tool: "merge_pr",
    tier: "change",
    target: { repo: fork.repo, label: `${fork.repo}#${row.number} → main` },
    args: { number: row.number },
    bindings: [
      { name: "templateCommit", value: row.templateCommit },
      { name: "headSha", value: row.evidence.headSha },
    ],
    state: "applied",
    outcome: { mergeSha },
  };

  const out = await callWithCards("spi_template", {}, sweep, () => [card]);
  expect(out.templatePullRequests).toContainEqual(
    expect.objectContaining({
      repo: fork.repo,
      number: row.number,
      state: "merged",
      mergeCommit: mergeSha,
      mergedByCard: card.id,
      eligible: false,
    }),
  );
  expect(out.templatePullRequestCounts).toMatchObject({ merged: 1, ready: 1 });

  const movedHead = await callWithCards("spi_template", {}, sweep, () => [
    {
      ...card,
      bindings: [
        { name: "templateCommit", value: row.templateCommit },
        { name: "headSha", value: "f".repeat(40) },
      ],
    },
  ]);
  expect(movedHead.templatePullRequests).toContainEqual(
    expect.objectContaining({ repo: fork.repo, state: "ready", eligible: true }),
  );
  expect(movedHead.templatePullRequests).not.toContainEqual(
    expect.objectContaining({ repo: fork.repo, mergedByCard: card.id }),
  );
});

it("counts every fleet fork when merged and unread PRs are absent from open rows", async () => {
  const input = unverifiedForkInput();
  const initial = buildModel(
    input.facts,
    input.context.clock.now(),
    { reads: input.reads },
    input.context,
  );
  const rollout = initial.rollout;
  if (!rollout) throw new Error("Expected the recorded rollout");
  const merged = rollout.forks.find(({ stage }) => stage === "Verify" || stage === "Current");
  const unread = rollout.forks.find(
    ({ repo, stage }) => stage !== "Verify" && stage !== "Current" && repo !== merged?.repo,
  );
  if (!merged || !unread) throw new Error("Expected merged and pending rollout forks");
  const github = input.facts.github.data;
  if (!github) throw new Error("Expected GitHub facts");
  delete github.repos[unread.repo];

  const mergeProjection = projectTemplateMerges(input.facts, input.context, input.reads);
  const cardRow = mergeProjection.pullRequests.find(
    ({ repo }) => repo !== merged.repo && repo !== unread.repo,
  );
  if (!cardRow?.templateCommit)
    throw new Error("Expected an open template PR with a target for the applied card");
  const cardRepo = github.repos[cardRow.repo];
  if (!cardRepo) throw new Error("Expected card-only repository");
  const cardList = github.lists?.[cardRow.repo]?.pullRequests;
  cardRepo.prs = cardRepo.prs.filter(({ number }) => number !== cardRow.number);
  if (cardList?.data) {
    cardList.data.rows = cardList.data.rows.filter(({ number }) => number !== cardRow.number);
    cardList.data.total = cardList.data.rows.length;
  }

  const card: Card = {
    id: "closed-merge-card",
    threadId: "thread",
    tool: "merge_pr",
    tier: "change",
    target: { repo: cardRow.repo, label: `${cardRow.repo}#${cardRow.number} → main` },
    args: { number: cardRow.number },
    bindings: [{ name: "templateCommit", value: cardRow.templateCommit }],
    state: "applied",
    outcome: { mergeSha: "e".repeat(40) },
  };
  const savedSweep = {
    ...projected(input),
    actionEvidence: {
      facts: input.facts,
      context: input.context,
      reads: input.reads,
    },
  };
  const out = await callWithCards("spi_template", {}, savedSweep, () => [card]);

  expect(out.templatePullRequests.map(({ repo }: { repo: string }) => repo)).not.toContain(
    merged.repo,
  );
  expect(out.templatePullRequests.map(({ repo }: { repo: string }) => repo)).not.toContain(
    cardRow.repo,
  );
  expect(out.templatePullRequestCounts.merged).toBeGreaterThanOrEqual(
    rollout.forks.filter(({ stage }) => stage === "Verify").length + 1,
  );
  expect(out.templatePullRequestCounts.verified).toBe(
    rollout.forks.filter(({ stage }) => stage === "Current").length,
  );
  expect(out.templatePullRequestCounts.notRead).toBeGreaterThanOrEqual(1);
  expect(
    Object.values(out.templatePullRequestCounts).reduce(
      (sum: number, count) => sum + Number(count),
      0,
    ),
  ).toBe(input.context.fleet.forks.length);
  expect(out.templateMergeOrder).toEqual(rollout.ordering);
});

describe("SPI read tools over the saved sweep", () => {
  it.each([
    ["spi_brief", (out: never) => expect(out).toMatchObject({ headline: view.briefing.headline })],
    ["spi_line", (out: never) => expect(out).toMatchObject({ home: legal?.home })],
    [
      "spi_radar",
      (out: never) =>
        expect(out).toMatchObject({
          at: "/upstreamPlace",
          reading: {
            stages: [
              { id: "open", value: { count: { n: 93, atLeast: false } } },
              expect.anything(),
              expect.anything(),
            ],
          },
        }),
    ],
    [
      "spi_template",
      (out: never) => expect(out).toMatchObject({ reading: reading("engineering") }),
    ],
    [
      "spi_stack",
      (out: never) => expect(out).toMatchObject({ facts: view.briefing.environment.facts }),
    ],
    [
      "spi_inspect",
      (out: never) =>
        expect(out).toMatchObject({ item: feed.find(({ id }) => id === "radar:partition") }),
    ],
  ])("%s answers with the snapshot's value and its sweep time", async (name, check) => {
    const out = await call(name, ARGS[name]);
    expect(out.sweptAt).toBe(view.sweptAt);
    check(out as never);
  });

  it("says 'not read' for an area the sweep did not read, never zero or empty", async () => {
    const security = await call("spi_security");
    expect(security).toMatchObject({
      place: "Security",
      sweptAt: view.sweptAt,
      at: "/security",
      read: "not read",
      areas: [{ area: "security", state: "unread" }],
      notRead: ["security"],
      headline: "Security not read.",
    });
    expect(security.listsNotRead).toHaveLength(view.security?.unread.length ?? -1);
    for (const counted of ["totals", "lanes", "rules"])
      expect(security).not.toHaveProperty(counted);
    const releases = await call("spi_release_notes");
    expect(releases).toMatchObject({ read: "not read", notRead: ["releases"] });
    expect(releases).not.toHaveProperty("lines");
    const month = await call("spi_release_notes", { month: "1999-01" }, saved(releasesRead));
    expect(month).toMatchObject({ read: "read", lines: view.releases.lines, month: "not read" });
    const radar = await call("spi_radar");
    expect(radar).toMatchObject({ read: "partly read", failed: ["radar"] });
    expect(radar.areas.find(({ area }: { area: string }) => area === "radar").records).toEqual({
      read: (recorded.reads.radar?.length ?? 0) - 3,
      retained: [],
      lost: 3,
    });

    const index = view.services?.findIndex(({ service }) => service === "legal") ?? -1;
    const unreadWork = structuredClone(view);
    const entry = unreadWork.services?.[index];
    if (!entry?.work) throw new Error("Fixture legal has no work");
    entry.work.pulls = { ...entry.work.pulls, read: false, count: null, rows: [] };
    const line = await call("spi_line", { service: "legal" }, saved(unreadWork));
    expect(line.pulls).toBe("not read");
    delete entry.home;
    const homeless = await call("spi_line", { service: "legal" }, saved(unreadWork));
    expect(homeless).toMatchObject({ read: "not read", sweptAt: view.sweptAt });
    expect(homeless).not.toHaveProperty("home");
  });

  it("masks what an unread area would have said, and keeps what was read", async () => {
    const { radar: _radar, ...reads } = recorded.reads;
    const sweep = projected({
      ...recorded,
      facts: { ...recorded.facts, radar: emptyFacts().radar },
      reads,
    });
    const upstream = await call(
      "spi_radar",
      {},
      { ...sweep, view: beforeUpstreamPane(sweep.view) },
    );
    expect(upstream).toMatchObject({ read: "partly read", notRead: ["radar"] });
    const tiles = Object.fromEntries(
      upstream.reading.tiles.map(({ label, value }: { label: string; value: string }) => [
        label,
        value,
      ]),
    );
    expect(tiles).toEqual({ Incoming: "110", Toolchain: "not read", Largest: "not read" });
    expect(upstream.reading.folded).toBe("not read");

    const lineless = structuredClone(view);
    delete lineless.briefing.lines;
    expect((await call("spi_brief", {}, saved(lineless))).lines).toBe("not read");
  });

  it.each(ALL)("%s says 'not read', with no time, when no sweep has been saved", async (name) => {
    expect(await call(name, ARGS[name], undefined)).toEqual({
      read: "not read",
      reason: "No sweep has been saved.",
    });
  });

  it.each([
    ["spi_line", { service: "nope" }],
    ["spi_inspect", { id: "nope:1" }],
    ["spi_evidence", { path: "/services/99" }],
    ["spi_evidence", { path: "/readings/0" }],
  ])("%s answers %j as not found rather than empty", async (name, args) => {
    expect(await call(name, args)).toMatchObject({ sweptAt: view.sweptAt, found: false });
  });

  it.each(["place:upstream", "place:security"])(
    "spi_inspect refuses the place id %s",
    async (id) => {
      expect(await call("spi_inspect", { id })).toEqual({
        sweptAt: "2026-11-06T14:02:00.133Z",
        found: false,
        reason: `Nothing in the saved sweep has the id ${id}.`,
        ids: expect.arrayContaining(["conflict:entitlements:121"]),
      });
    },
  );

  it("answers an id it does not find with ids of the thread's own scope that it does find", async () => {
    const input = fixtureInput();
    const latest = latestSweep(
      () => ({
        view: projectWatch(input),
        facts: input.facts,
        releases: { ...input.releases, records: input.releaseRecords },
        reads: {},
      }),
      { ctx: input.context, appData: input.appData },
    );
    const provider = spiToolProvider((scope) =>
      spiReadTools(latest, plain, undefined, undefined, scope),
    );
    const ask = async (scope: string, id: string) => {
      const tools = provider.offer({
        threadId: "thread",
        thread: { scope },
        turnId: "turn",
        message: { prompt: "Look." },
        signal: new AbortController().signal,
      });
      const fake = new FakeSession({
        tools,
        availableTools: tools.map(({ name }) => `custom:${name}`),
        onPermissionRequest: buildPermissionGate(),
      });
      return JSON.parse(String(await fake.callTool("spi_inspect", { id })));
    };
    const listed = async (scope: string): Promise<string[]> => {
      const missing = await ask(scope, "nope:1");
      expect(missing).toMatchObject({ found: false });
      expect(missing.ids.length).toBeGreaterThan(0);
      for (const id of missing.ids) expect(await ask(scope, id)).not.toHaveProperty("found");
      return missing.ids;
    };
    const legal = await listed("legal");
    expect(legal).toContain("station:legal:sync");
    expect(legal.filter((id) => /partition|storage/u.test(id))).toEqual([]);
    expect(await listed("template")).toContain("repo:osdu-spi");
    expect(await listed("environment")).toContain("repo:osdu-spi-stack");
    expect(await listed("program")).toContain("upstream");
  });

  it.each(ALL.filter((name) => name !== "spi_inspect"))(
    "%s gives an at that spi_evidence can answer",
    async (name) => {
      const out = await call(name, ARGS[name], saved(releasesRead));
      if (out.at === undefined) return;
      expect(await call("spi_evidence", { path: out.at })).toMatchObject({ place: "Evidence" });
    },
  );

  it("names the areas and each collector's reads behind one value", async () => {
    const out = await call("spi_evidence", { path: "/services/2/home/stations/0" });
    const source = view.provenance.find(({ path }) => path === "/services/2/home");
    expect(out).toMatchObject({ at: "/services/2/home/stations/0", recordedAt: source?.path });
    expect(out.areas.map(({ area }: { area: string }) => area)).toEqual(source?.areas);
    const github = out.reads.filter(
      ({ collector }: { collector: string }) => collector === "github",
    );
    expect(github.map(({ collector: _c, ...read }: { collector: string }) => read)).toEqual(
      recorded.reads.github,
    );
    for (const read of out.reads) expect(source?.areas).toContain(read.collector);
  });

  it("names the Releases reader's own records with its state, read or not", async () => {
    const mixed = appStyle(mixedFixtureInput());
    const out = await call("spi_evidence", { path: "/releases/lines" }, projected(mixed));
    expect(out.collectors).toContainEqual({ collector: "releases", state: "fresh", reads: 2 });
    expect(out.reads).toContainEqual(
      expect.objectContaining({ collector: "releases", source: "github-releases" }),
    );

    const unread = await call("spi_evidence", { path: "/releases/lines" });
    expect(unread).toMatchObject({ read: "not read" });
    expect(unread.collectors).toContainEqual({
      collector: "releases",
      state: "unread",
      reads: "not read",
    });
  });

  it("bounds a result by whole items and names what it left out", async () => {
    const output = await session(saved()).callTool("spi_line", { service: "legal" });
    const out = JSON.parse(String(output));
    expect(Buffer.byteLength(String(output))).toBeLessThanOrEqual(SPI_RESULT_BYTE_BUDGET);
    const rows = legal?.work?.pulls.rows ?? [];
    expect(out.leftOut["pulls.rows"]).toBe(rows.length - out.pulls.rows.length);
    expect(out.pulls.rows).toEqual(rows.slice(0, out.pulls.rows.length));
  });

  const fake = ["gh", "p_", "FAKE".repeat(9)].join("");
  const masking: typeof plain = {
    value: (value) => (typeof value === "string" ? value.replaceAll(fake, "[redacted]") : value),
  };
  const failing: SavedSweep = {
    ...saved(),
    inspect: () => Promise.reject(new Error(`token ${fake} leaked`)),
  };
  const refusing: TierCheck = () => ({ allowed: false, reason: `held ${fake}` });
  it.each([
    ["an inspection error", failing, undefined, "token [redacted] leaked"],
    ["a policy refusal", saved(), refusing, "spi_inspect: refused: held [redacted]"],
  ] as const)("sends %s through the SPI redactor", async (_name, sweep, check, message) => {
    const run = session(sweep, masking, check).callTool("spi_inspect", { id: "rollout" });
    await expect(run).rejects.toThrow(message);
  });

  it.each([
    ["result", saved()],
    ["error", failing],
  ] as const)("withholds a %s when the redactor throws", async (_name, sweep) => {
    const redactor = {
      value: () => {
        throw new Error("fixture-private-value");
      },
    };
    const run = session(sweep, redactor).callTool("spi_inspect", { id: "rollout" });
    await expect(run).rejects.toThrow("SPI tool output withheld.");
    await expect(run).rejects.not.toThrow("fixture-private-value");
  });

  it.each(ALL)("%s returns what the SPI redactor returned", async (name) => {
    const marked: typeof plain = { value: () => ({ marked: name }) };
    expect(await session(saved(), marked).callTool(name, ARGS[name] ?? {})).toBe(
      JSON.stringify({ marked: name }),
    );
  });
});

it.each([
  ["wrong_name", "Change"],
  ["merge_pr", "Consequential"],
] as const)("rejects a second tool whose bound name or tier differs (%s, %s)", (name, tier) => {
  const request: TurnRequest = {
    threadId: "thread",
    thread: { scope: "program" },
    turnId: "turn",
    message: { prompt: "Raise a card." },
    signal: new AbortController().signal,
  };
  const bound = (tool: string, level: typeof tier | "Change") =>
    buildGatedTool(
      { name: tool, tier: level, milestone: "M4" },
      z.strictObject({}),
      () => ({ allowed: true }),
      () => ({}),
    );
  const provider = spiToolProvider([], () => [
    {
      description: { name: "sync_template", tier: "Change", description: "Sync the fork." },
      bind: () => bound("sync_template", "Change"),
    },
    {
      description: { name: "merge_pr", tier: "Change", description: "Merge the template PR." },
      bind: () => bound(name, tier),
    },
  ]);
  expect(provider.describe(request.thread).map((tool) => tool.name)).toEqual([
    "sync_template",
    "merge_pr",
  ]);
  expect(() => provider.offer(request)).toThrow("The card tool does not match its offer.");
});
