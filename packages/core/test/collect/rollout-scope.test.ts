// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import type { RawPr, RawRepo } from "../../src/collect/github-parse.js";
import {
  GITHUB_LIST_SOURCE,
  githubListKey,
  readRolloutFork,
} from "../../src/collect/github-read.js";
import { keepRolloutFork } from "../../src/collect/rollout-scope.js";
import { fleetOf, MARKER_PATH, TEMPLATE_REPO } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import type { Exec } from "../../src/exec/index.js";
import { emptyFacts, type Facts, type GithubLists } from "../../src/facts.js";
import { factsSchema } from "../../src/facts-schema.js";
import { BUDGET_KEY, Gh } from "../../src/forge.js";
import { buildModel } from "../../src/model/index.js";
import { projectTemplateMerges } from "../../src/model/template-merge.js";
import { readRecordSchema } from "../../src/sweep/record.js";
import type { SweepReads } from "../../src/sweep/sweeper.js";
import captures from "../fixtures/template-merge-1219.json";
import capturedMergeSweep from "../fixtures/template-merge-sweep-1219.json";
import {
  capturedLiveFacts,
  githubEvidence,
  LIVE_NOW,
  liveContext,
  liveServices,
  required,
  templateEvidence,
} from "../live-template.js";

const repo = "Azure/osdu-spi-crs-catalog";
const pr = structuredClone(captures["crs-catalog-94"].pr) as RawPr;
const now = new Date("2026-12-20T02:00:00.000Z");
const complete = { kind: "complete" as const };

interface ExecOptions {
  pulls?: RawPr[];
  /** What the fork's own answer says in place of the usual one. */
  fork?: object;
  errors?: object[];
}

type RawPast = NonNullable<NonNullable<NonNullable<RawRepo["pastPrs"]>["nodes"]>[number]>;

function rawPast(overrides: Partial<RawPast> = {}): RawPast {
  return {
    number: 93,
    title: "chore: sync template",
    url: `https://github.com/${repo}/pull/93`,
    headRefName: "template-sync/previous",
    baseRefName: "main",
    createdAt: "2026-12-18T08:00:00Z",
    updatedAt: "2026-12-18T09:00:20Z",
    mergedAt: "2026-12-18T09:00:00Z",
    closedAt: "2026-12-18T09:00:00Z",
    mergeCommit: { oid: "merge-93", file: { object: { text: "marker-93\n" } } },
    ...overrides,
  };
}

function exec(options: ExecOptions = {}): Exec {
  const pulls = options.pulls ?? [pr];
  return {
    runJSON: async () => ({ ok: false, code: 1, error: "not asked" }),
    runText: async () => ({
      ok: true,
      data: JSON.stringify({
        data: {
          fork: {
            nameWithOwner: repo,
            url: `https://github.com/${repo}`,
            main: { target: { oid: pr.baseRefOid, committedDate: "2026-12-20T01:00:00Z" } },
            pullRequests: { totalCount: pulls.length, nodes: pulls },
            marker: { text: "marker-93\n" },
            pastPrs: { nodes: [rawPast()] },
            ...options.fork,
          },
          [BUDGET_KEY]: { cost: 1, remaining: 500, resetAt: "2026-12-20T03:00:00Z" },
        },
        ...(options.errors ? { errors: options.errors } : {}),
      }),
      stderr: "",
    }),
  };
}

/** One fork read again between sweeps, as the Rollout page does it. */
async function readAgain(facts: Facts, options: ExecOptions = {}, name = repo, at = now) {
  keepRolloutFork(facts, name, await readRolloutFork(new Gh(exec(options)), name, at));
}

function emptyLists(at: string): GithubLists {
  return {
    pullRequests: {
      read: {
        source: GITHUB_LIST_SOURCE,
        object: githubListKey(repo, "pullRequests"),
        observedAt: at,
        completeness: complete,
      },
      data: { rows: [], total: 0 },
    },
    issues: {
      read: {
        source: GITHUB_LIST_SOURCE,
        object: githubListKey(repo, "issues"),
        observedAt: at,
        completeness: complete,
      },
      data: { rows: [], total: 0 },
    },
    pastPrs: {
      read: {
        source: GITHUB_LIST_SOURCE,
        object: githubListKey(repo, "pastPrs"),
        observedAt: at,
        completeness: complete,
      },
      data: { rows: [] },
    },
    closedIssues: {
      read: {
        source: GITHUB_LIST_SOURCE,
        object: githubListKey(repo, "closedIssues"),
        observedAt: at,
        completeness: complete,
      },
      data: { rows: [] },
    },
  };
}

function swept(): Facts {
  const oldAt = "2026-12-20T01:59:00.000Z";
  const facts = emptyFacts();
  facts.github = {
    data: {
      lists: { [repo]: emptyLists(oldAt) },
      repos: {
        [repo]: {
          repo,
          url: `https://github.com/${repo}`,
          prs: [],
          issues: [],
          deployments: [],
        },
      },
      planned: {},
    },
  };
  return facts;
}

it("puts a fork read again in the last sweep's place, and keeps what it did not ask for", async () => {
  const facts = swept();
  const previous = required(facts.github.data?.repos[repo]);
  previous.prsUnread = true;
  previous.issues = [
    {
      repo,
      number: 7,
      title: "kept issue",
      url: `https://github.com/${repo}/issues/7`,
      createdAt: "2026-12-19T00:00:00Z",
      updatedAt: "2026-12-19T00:00:00Z",
      labels: [],
      comments: 0,
    },
  ];
  previous.deployments = [
    {
      createdAt: "2026-12-19T00:00:00Z",
      sha: "deployment-head",
      state: "SUCCESS",
    },
  ];
  const oldLists = structuredClone(required(facts.github.data?.lists?.[repo]));
  await readAgain(facts);
  expect(facts.github.data?.repos[repo]).toMatchObject({
    prs: [{ number: pr.number, headSha: pr.headRefOid, reviewDecision: "APPROVED" }],
    openPrs: 1,
  });
  expect(facts.github.data?.repos[repo]?.prsUnread).toBeUndefined();
  expect(facts.github.data?.repos[repo]).toMatchObject({
    issues: previous.issues,
    deployments: previous.deployments,
    marker: "marker-93",
    pastPrs: [{ number: 93, mergeSha: "merge-93", templateCommit: "marker-93" }],
  });
  expect(facts.github.data?.lists?.[repo]?.pullRequests).toMatchObject({
    read: {
      source: GITHUB_LIST_SOURCE,
      object: githubListKey(repo, "pullRequests"),
      observedAt: now.toISOString(),
      completeness: complete,
    },
    data: { rows: [{ number: pr.number, reviewDecision: "APPROVED" }], total: 1 },
  });
  expect(facts.github.data?.lists?.[repo]?.issues).toEqual(oldLists.issues);
  expect(facts.github.data?.lists?.[repo]?.pastPrs).toEqual({
    read: { ...oldLists.pastPrs.read, observedAt: now.toISOString() },
    data: { rows: facts.github.data?.repos[repo]?.pastPrs, wholeSince: null },
  });
  expect(facts.github.data?.lists?.[repo]?.closedIssues).toEqual(oldLists.closedIssues);
});

const missing = (...path: (string | number)[]) => ({
  type: "NOT_FOUND",
  message: `Could not resolve file for path '${MARKER_PATH}'.`,
  path: ["fork", ...path],
});
const pastFile = ["pastPrs", "nodes", 0, "mergeCommit", "file"];
const failedPart = (field: string) => ({
  type: "INTERNAL",
  message: "Something went wrong",
  path: ["fork", field],
});

it.each<[string, Pick<ExecOptions, "fork" | "errors">]>([
  ["a marker GitHub failed to read", { fork: { marker: null }, errors: [failedPart("marker")] }],
  ["an answer with no marker field", { fork: { marker: undefined } }],
  ["a missing-marker error beside a marker", { errors: [missing("marker")] }],
  [
    "a past list GitHub failed to read",
    { fork: { pastPrs: null }, errors: [failedPart("pastPrs")] },
  ],
  ["a past list with no error and no rows", { fork: { pastPrs: null } }],
  ["an answer with no past list field", { fork: { pastPrs: undefined } }],
  ["a null row in the past list", { fork: { pastPrs: { nodes: [rawPast(), null] } } }],
  [
    "a null row in the open list, with no error",
    { fork: { pullRequests: { totalCount: 1, nodes: [null] } } },
  ],
  ["a past list with no nodes, with no error", { fork: { pastPrs: {} } }],
  ["a missing-marker error beside a past row's marker", { errors: [missing(...pastFile)] }],
])("does not read the fork for %s", async (_label, answer) => {
  await expect(readAgain(swept(), { pulls: [], ...answer })).rejects.toThrow();
});

it("reads a fork whose main and past merge never carried a marker", async () => {
  const facts = swept();
  required(facts.github.data?.repos[repo]).marker = "old-marker";
  await readAgain(facts, {
    fork: {
      marker: null,
      pastPrs: { nodes: [rawPast({ mergeCommit: { oid: "merge-93", file: null } })] },
    },
    errors: [missing("marker"), missing(...pastFile)],
  });
  const read = required(facts.github.data?.repos[repo]);
  expect(read.marker).toBeUndefined();
  expect(read.pastPrs?.[0]).toMatchObject({ number: 93, mergeSha: "merge-93" });
  expect(read.pastPrs?.[0]).not.toHaveProperty("templateCommit");
  expect(factsSchema.parse(JSON.parse(JSON.stringify(facts)))).toBeDefined();
});

it("dates a full past page by its oldest update", async () => {
  const nodes = Array.from({ length: 100 }, (_, i) =>
    rawPast({ number: 200 - i, updatedAt: new Date(Date.UTC(2026, 11, 18, 0, -i)).toISOString() }),
  );
  const facts = swept();
  await readAgain(facts, { fork: { pastPrs: { nodes } } });
  expect(facts.github.data?.lists?.[repo]?.pastPrs.data?.wholeSince).toBe(
    "2026-12-17T22:21:00.000Z",
  );
});

it("leaves GitHub's facts alone when no sweep read the fork first", async () => {
  const facts = swept();
  required(facts.github.data).repos = {};
  required(facts.github.data).lists = {};
  const before = structuredClone(facts.github);
  await readAgain(facts);
  expect(facts.github).toEqual(before);
});

it("projects an approval read after the last full sweep through the template merge row", async () => {
  const { reads: savedReads, ...saved } = structuredClone(capturedMergeSweep);
  const facts = factsSchema.parse({ ...emptyFacts(), ...saved });
  const scopeAt = new Date(required(facts.github.at));
  const projectionContext = createContext({
    fleet: fleetOf(
      liveServices.filter(
        ({ repo: name }) => name === repo || name === "Azure/osdu-spi-crs-conversion",
      ),
    ),
    clock: { now: () => scopeAt },
  });
  const rolloutFacts = capturedLiveFacts();
  for (const entry of Object.values(required(rolloutFacts.github.data).repos)) entry.pastPrs ??= [];
  const model = buildModel(rolloutFacts, LIVE_NOW, {}, projectionContext);
  required(facts.fleet.data).rollout = null;
  const savedPull = required(
    required(required(facts.github.data?.lists?.[repo]).pullRequests.data).rows[0],
  );
  savedPull.reviewDecision = "REVIEW_REQUIRED";
  const reads: SweepReads = {
    github: savedReads.github.map((record) => readRecordSchema.parse(record)),
    template: savedReads.template.map((record) => readRecordSchema.parse(record)),
    fleet: savedReads.fleet.map((record) => readRecordSchema.parse(record)),
  };
  reads.github = [
    ...(reads.github ?? []),
    {
      source: "github",
      object: TEMPLATE_REPO,
      observedAt: scopeAt.toISOString(),
      completeness: complete,
    },
  ];
  reads.fleet = [
    ...(reads.fleet ?? []),
    {
      source: TEMPLATE_REPO,
      object: ".github/fleet/rollout.json",
      observedAt: scopeAt.toISOString(),
      completeness: complete,
    },
  ];
  const row = () =>
    required(
      projectTemplateMerges(
        facts,
        projectionContext,
        reads,
        scopeAt.getTime(),
        model,
      ).pullRequests.find((candidate) => candidate.repo === repo && candidate.number === pr.number),
    );
  expect(row().heldReason).toContain("needs review");

  const { marker } = required(facts.github.data?.repos[repo]);
  await readAgain(facts, { fork: { marker: { text: marker } } }, repo, scopeAt);
  expect(row().bindingHolds).toEqual([]);
  expect(row()).toMatchObject({
    eligible: true,
    evidence: { reviewDecision: "APPROVED", approvalAtHead: true },
  });
});

describe("a template pull request merged by hand between sweeps", () => {
  const service = "storage";
  const storage = `Azure/osdu-spi-${service}`;
  const mergeSha = "e".repeat(40);
  const mergedAt = new Date(LIVE_NOW.getTime() - 60_000).toISOString();

  function live() {
    const facts = capturedLiveFacts();
    const reads: SweepReads = {
      github: githubEvidence(facts),
      template: templateEvidence(facts),
      runs: liveServices.map(({ repo: name }) => ({
        source: name,
        object: "fork-runs",
        observedAt: LIVE_NOW.toISOString(),
        completeness: complete,
      })),
    };
    const github = required(facts.github.data);
    github.lists = Object.fromEntries(
      Object.values(github.repos).map(({ repo: name, prs, pastPrs }) => {
        const read = (field: keyof GithubLists) => ({
          source: GITHUB_LIST_SOURCE,
          object: githubListKey(name, field),
          observedAt: LIVE_NOW.toISOString(),
          completeness: complete,
        });
        return [
          name,
          {
            pullRequests: { read: read("pullRequests"), data: { rows: prs, total: prs.length } },
            issues: { read: read("issues"), data: { rows: [], total: 0 } },
            pastPrs: { read: read("pastPrs"), data: { rows: pastPrs ?? [], wholeSince: null } },
            closedIssues: { read: read("closedIssues"), data: { rows: [], wholeSince: null } },
          },
        ];
      }),
    );
    return { facts, reads, pull: required(required(github.repos[storage]).prs[0]) };
  }

  const read = (state: ReturnType<typeof live>, options: ExecOptions) =>
    readAgain(state.facts, options, storage, LIVE_NOW);

  const merged = ({ pull }: ReturnType<typeof live>): ExecOptions => ({
    pulls: [],
    fork: {
      nameWithOwner: storage,
      url: `https://github.com/${storage}`,
      main: { target: { oid: mergeSha, committedDate: mergedAt } },
      marker: { text: `${pull.headMarker}\n` },
      pastPrs: {
        nodes: [
          rawPast({
            number: pull.number,
            url: pull.url,
            headRefName: pull.head,
            createdAt: pull.createdAt,
            updatedAt: mergedAt,
            mergedAt,
            mergeCommit: {
              oid: mergeSha,
              file: { object: { text: `${pull.headMarker}\n` } },
            },
          }),
        ],
      },
    },
  });

  function openOnTarget({ pull }: ReturnType<typeof live>): RawPr {
    const next = structuredClone(pr);
    next.number = pull.number + 1;
    next.headRefName = pull.head;
    required(required(next.headRef ?? undefined).target ?? undefined).file = {
      object: { text: required(pull.headMarker) },
    };
    return next;
  }

  function rolloutOf({ facts, reads }: ReturnType<typeof live>) {
    const rollout = required(
      buildModel(facts, LIVE_NOW, { reads, rolloutPhaseEvidence: true }, liveContext).rollout,
    );
    return {
      rollout,
      fork: required(rollout.forks.find(({ repo: name }) => name === storage)),
      offered: [...rollout.dispatchNext, ...rollout.dispatchWaits].some(
        ({ repo: name }) => name === storage,
      ),
    };
  }

  it("shows the fork as Verify and never offers it for Sync Template", async () => {
    const state = live();
    expect(rolloutOf(state).fork.stage).toBe("Review");
    await read(state, merged(state));
    const { fork, offered } = rolloutOf(state);
    expect(fork).toMatchObject({
      stage: "Verify",
      unread: false,
      onTarget: true,
      settle: { state: "held" },
      merged: { number: state.pull.number },
    });
    expect(offered).toBe(false);
  });

  it.each<[string, (state: ReturnType<typeof live>) => ExecOptions]>([
    [
      "main went back to its previous marker",
      (state) => {
        const answer = merged(state);
        const marker = { text: required(state.facts.github.data?.repos[storage]).marker };
        return { ...answer, fork: { ...answer.fork, marker } };
      },
    ],
    [
      "the merge carried an older marker",
      (state) => {
        const older = required(state.facts.github.data?.repos[storage]).marker;
        return merged({ ...state, pull: { ...state.pull, headMarker: required(older) } });
      },
    ],
    [
      "main went back and another pull request is open on the target",
      (state) => {
        const answer = merged(state);
        const marker = { text: required(state.facts.github.data?.repos[storage]).marker };
        return {
          ...answer,
          fork: {
            ...answer.fork,
            marker,
            pullRequests: { totalCount: 1, nodes: [openOnTarget(state)] },
          },
        };
      },
    ],
    [
      "another pull request is open on the target",
      (state) => {
        const answer = merged(state);
        return {
          ...answer,
          fork: { ...answer.fork, pullRequests: { totalCount: 1, nodes: [openOnTarget(state)] } },
        };
      },
    ],
    [
      "its open pull requests are read in part",
      (state) => {
        const answer = merged(state);
        return { ...answer, fork: { ...answer.fork, pullRequests: { totalCount: 1, nodes: [] } } };
      },
    ],
  ])("reads the fork as Not read and offers nothing when %s", async (_label, answer) => {
    const state = live();
    await read(state, answer(state));
    const { fork, offered } = rolloutOf(state);
    expect(fork).toMatchObject({
      stage: "Not read",
      unread: true,
      onTarget: false,
      settle: { state: "held" },
    });
    expect(offered).toBe(false);
  });

  it("does not read a fresh open list beside the marker of an older read as Deliver", async () => {
    const state = live();
    const old = structuredClone(required(state.facts.github.data?.repos[storage]));
    await read(state, merged(state));
    const row = required(state.facts.github.data?.repos[storage]);
    row.marker = old.marker as string;
    row.pastPrs = old.pastPrs ?? [];
    required(state.facts.github.data?.lists?.[storage]).pastPrs.data = {
      rows: row.pastPrs,
      wholeSince: null,
    };
    const { fork, offered } = rolloutOf(state);
    expect(fork).toMatchObject({ stage: "Not read", unread: true });
    expect(offered).toBe(false);
  });
});
