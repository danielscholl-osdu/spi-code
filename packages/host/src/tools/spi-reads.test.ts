// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import type { InspectResult, ViewSnapshot } from "@spi-code/contracts";
import {
  AUTOMATION_APP,
  emptyFacts,
  fleetOf,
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
  detailFeedPath,
  mixedFixtureInput,
  recordedInput,
  recordedSnapshotPath,
} from "../../test/watch/snapshot-fixture.js";
import { FakeSession } from "../testing/fake-session.js";
import type { CollectorReads, SavedSweep } from "../threads/context/sweep.js";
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
) {
  const tools = spiToolProvider(spiReadTools(() => sweep, redactor, check)).offer();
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
  const { facts, context, reads } = recorded;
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

it("returns eligible template merge rows while their saved evidence is fresh", async () => {
  const facts = structuredClone(recorded.facts);
  const github = facts.github.data;
  const template = facts.template.data;
  if (!github || !template) throw new Error("Expected recorded GitHub and template facts");

  const forks = recorded.context.fleet.forks.filter(({ id }) => id === "legal" || id === "schema");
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
  };
  const reads = {
    github: [] as ReadRecord[],
    template: [] as ReadRecord[],
    fleet: [] as ReadRecord[],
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

  for (const { repo } of forks) {
    const fork = github.repos[repo];
    const candidate = fork?.prs.find(({ head }) => head.startsWith("template-sync/"));
    if (!fork?.head || !candidate) throw new Error(`Expected a recorded template PR for ${repo}`);
    const baseSha = fork.head.sha;
    const pr = {
      ...candidate,
      baseSha,
      state: "OPEN",
      headRepo: repo,
      baseRepo: repo,
      headMarker: "target-marker",
      author: AUTOMATION_APP,
      authorApp: true,
      draft: false,
      mergeState: "CLEAN",
      reviewDecision: "APPROVED",
      queueRequired: false,
      queueEntry: null,
      checks: [check],
    };
    fork.marker = "current-marker";
    const listRead = read("github-list", `${repo}@pullRequests`);
    github.lists[repo] = {
      pullRequests: { read: listRead, data: { total: 1, rows: [pr] } },
      issues: { read: read("github-list", `${repo}@issues`) },
      pastPrs: { read: read("github-list", `${repo}@pastPrs`) },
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
  facts.fleet = { at: view.sweptAt, data: { vars } };
  const sweep = { ...saved(), actionEvidence: { facts, context, reads } };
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

  now += 2 * SWEEP_MS + 1;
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
    delete sweep.view.upstreamPlace;
    const upstream = await call("spi_radar", {}, sweep);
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
      });
    },
  );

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
