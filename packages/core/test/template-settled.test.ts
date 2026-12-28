// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import { rolloutMove, rolloutProjection, verifyWait } from "../src/brief/rollout.js";
import { templateTimeline } from "../src/brief/template-timeline.js";
import { mainRepairRead, readMainRepair } from "../src/collect/main-repair.js";
import { mainRunsPath, readForkRuns } from "../src/collect/runs.js";
import { fleetOf, PAST_PR_PAGE } from "../src/config.js";
import { createContext } from "../src/context.js";
import type { ReadRecord } from "../src/evidence/index.js";
import type { Facts, ForkRuns, JobDetail, PastPrFact, RunFact } from "../src/facts.js";
import { factsSchema } from "../src/facts-schema.js";
import { Gh } from "../src/forge.js";
import {
  forkBorrow,
  mergeBorrows,
  parseValidation,
  prBorrows,
  pushStartsRun,
} from "../src/model/borrow.js";
import { keepStops } from "../src/model/rollout-stop.js";
import { PATH_FILTER_GRACE_MS, settleHead, settleMerge } from "../src/model/settled.js";
import { projectTemplateMerges } from "../src/model/template-merge.js";
import { templateReads } from "../src/readings/engineering.js";
import { cacheSchema, emptyCache } from "../src/sweep/cache.js";
import { Sweeper, type SweepState } from "../src/sweep/sweeper.js";
import fileRepair from "./fixtures/file-main-repair.json";
import {
  capturedLiveFacts,
  collectedLiveModel,
  FLEET,
  forkMergeSha,
  githubEvidence,
  LIVE_NOW,
  landFix,
  livePr,
  liveServices,
  type ProofRoute,
  required,
  type TemplateRead,
  templateBase,
} from "./live-template.js";

const VALIDATE = readFileSync(
  new URL("./fixtures/validation/validate-1210.yml", import.meta.url),
  "utf8",
);
// Before the push classifier learned to skip the borrow for a config-only push.
const OLDER_VALIDATE = VALIDATE.replace("BORROW=false", "BORROW=true");

const MERGED_AT = "2026-12-10T10:00:00.000Z";
const MERGED_MS = Date.parse(MERGED_AT);
const GRACE = new Date(MERGED_MS + PATH_FILTER_GRACE_MS);
const BEFORE_GRACE = new Date(MERGED_MS + PATH_FILTER_GRACE_MS / 2);
const AFTER_GRACE = new Date(MERGED_MS + PATH_FILTER_GRACE_MS + 60_000);
const DOCS = ["docs/adr.md"];
const DEPLOYING = ["build/Dockerfile"];
const OTHER_SHA = "c".repeat(40);

interface Merge {
  files?: string[];
  at?: string;
  // `null`: the merge's SHA was not read.
  sha?: string | null;
  run?: "none" | "success" | "failure" | "running" | "retry-running" | "retry-success" | "other";
  history?: { from?: string; complete: boolean };
}

const SERVICE = "legal";
const OTHERS = FLEET.filter((service) => service !== SERVICE);

const FILE = "Azure/osdu-spi-file";
// Validation push window: Oct 19 through this instant. Check suites 107029717749 (repair)
// and 107046546967 (next push) agree on the repair SHA as main between those pushes.
const FILE_AT = new Date("2026-10-20T21:02:00Z");
const FILE_MARKER = Buffer.from(fileRepair.marker.content, "base64").toString("utf8").trim();
const FILE_MERGE = fileRepair.merge.sha;
const FILE_REPAIR = fileRepair.head.sha;
const REPAIR_RUN = required(fileRepair.runs.runs[0]);
const RED_RUN = required(fileRepair.runs.runs[1]);
const FILE_COMPARE = `/compare/${FILE_MERGE}...${FILE_REPAIR}?per_page=1`;
const FILE_JOB = `/runs/${REPAIR_RUN.id}/attempts/1/jobs?per_page=100`;
type RepairRunPage = {
  total: number;
  runs: Array<Omit<typeof REPAIR_RUN, "conclusion"> & { conclusion: string | null }>;
};

function installFileMerge(
  facts: Facts,
  marker = FILE_MARKER,
  at = fileRepair.merge.at,
  head = FILE_REPAIR,
) {
  const repo = required(facts.github.data?.repos[FILE]);
  repo.marker = marker;
  repo.head = { sha: head, at };
  repo.prs = [];
  repo.openPrs = 0;
  repo.pastPrs = [
    {
      number: fileRepair.merge.number,
      mergeSha: FILE_MERGE,
      mergedAt: at,
      updatedAt: at,
      title: "chore(template-sync): sync template updates 2026-10-20",
      head: "template-sync/20261020-194452",
      base: "main",
      createdAt: "2026-10-20T19:44:56Z",
      url: fileRepair.merge.url,
      author: "osdu-spi-automation",
    },
  ];
}

async function collectRepair(
  facts: Facts,
  options: {
    initial?: RepairRunPage;
    later?: RepairRunPage;
    route?: ProofRoute;
    runRead?: Partial<ReadRecord>;
    marker?: string;
    at?: Date;
  } = {},
) {
  const at = options.at ?? FILE_AT;
  const ctx = createContext({
    clock: { now: () => at },
    fleet: fleetOf(liveServices.filter((service) => service.id === "file")),
  });
  let fetches = 0;
  const paths: string[] = [];
  function response(path: string) {
    if (path === mainRunsPath(FILE)) {
      if (++fetches > 1 && options.later) return options.later;
      return options.initial ?? fileRepair.runs;
    }
    if (/^repos\/[^/]+\/[^/]+\/actions\/workflows\//.test(path)) return { total: 0, runs: [] };
    if (path.endsWith(FILE_COMPARE)) return fileRepair.comparison;
    if (path.endsWith(FILE_JOB)) return fileRepair.jobs;
    if (path.includes("/contents/.github/.template-sync-commit?ref=")) {
      return options.marker
        ? { ...fileRepair.marker, content: Buffer.from(`${options.marker}\n`).toString("base64") }
        : fileRepair.marker;
    }
    if (path.endsWith("/commits/main?per_page=1")) return fileRepair.head;
    throw new Error(`unexpected REST read: ${path}`);
  }
  const gh = new Gh({
    async runJSON<T>(_tool: string, args: string[]) {
      const path = required(args[1]);
      paths.push(path);
      const result = options.route?.(path) ?? response(path);
      return result instanceof Error
        ? { ok: false as const, error: result.message, code: 1 }
        : { ok: true as const, data: result as T };
    },
    async runText() {
      throw new Error("unexpected text read");
    },
  });
  const listed = await readForkRuns(gh, ctx);
  const runRead = { ...required(listed.reads[0]), ...options.runRead };
  const runs = required(listed.data[FILE]);
  const settled = await readMainRepair(
    gh,
    ctx,
    FILE,
    runs,
    runRead,
    facts.github,
    githubEvidence(facts),
  );
  const records = [runRead, ...settled.reads];
  if (settled.proof) runs.mainRepair = settled.proof;
  facts.runs.data = { ...facts.runs.data, [FILE]: runs };
  // The persisted schema is the boundary between the sweep and the model.
  const parsed = required(factsSchema.parse(facts).runs.data?.[FILE]);
  const repo = required(facts.github.data?.repos[FILE]);
  return {
    records,
    paths,
    proof: settled.proof,
    runs: parsed,
    settle: settleMerge({
      merge: fileRepair.merge,
      runs: parsed,
      runsRead: runRead.failure === undefined,
      now: at,
      repair: { read: mainRepairRead(records, FILE), head: repo.head?.sha, marker: repo.marker },
    }),
  };
}

function fileFacts() {
  const facts = capturedLiveFacts();
  installFileMerge(facts);
  return facts;
}

describe("later main repair (Azure/osdu-spi-file, replayed as of 2026-10-20)", () => {
  test("real red merge and green descendant with a whole successful deploy attempt", async () => {
    const result = await collectRepair(fileFacts());
    expect(result.settle).toMatchObject({
      state: "settled",
      how: "green",
      at: REPAIR_RUN.updated_at,
      run: { id: REPAIR_RUN.id },
      repairedFrom: { id: RED_RUN.id },
    });
    expect(result.records.slice(1)).toHaveLength(6);
  });

  test.each([
    ["capped before the merge", 40, [4, 3, 2, 1], "failure", "held"],
    ["capped with a run before the merge", 40, [2, 1, 0, -1], "failure", "settled"],
    ["capped at the merge", 40, [3, 2, 1, 0], "failure", "settled"],
    ["whole through the merge", 5, [3, 2, 1, 0], "failure", "settled"],
    ["capped at the merge after several green pushes", 40, [3, 2, 1, 0], "success", "settled"],
    ["capped with a tie at the merge", 40, [2, 1, 0, "tie"], "failure", "red"],
    ["cut short of the five runs asked for", 40, [2, 1, 0], "failure", "red"],
  ] as const)(
    "reads coverage from the run window: %s",
    async (_which, total, offsets, conclusion, state) => {
      const runs = [
        REPAIR_RUN,
        ...offsets.map((n, i) =>
          n === 0
            ? RED_RUN
            : {
                ...RED_RUN,
                id: RED_RUN.id + i + 1,
                head_sha: OTHER_SHA,
                conclusion,
                created_at: new Date(
                  Date.parse(RED_RUN.created_at) + (n === "tie" ? 0 : n) * 60_000,
                ).toISOString(),
              },
        ),
      ];
      const result = await collectRepair(fileFacts(), { initial: { total, runs } });
      expect(result.settle.state).toBe(state);
      if (state === "held")
        expect(result.settle).toMatchObject({ reason: "main run history capped", atLeast: true });
      else
        expect(result.settle).toMatchObject({
          run: { id: state === "settled" ? REPAIR_RUN.id : RED_RUN.id },
        });
      expect(result.records).toHaveLength(state === "settled" ? 7 : 1);
    },
  );

  test("a template merge into another branch at the same time changes nothing", async () => {
    const facts = fileFacts();
    const past = required(facts.github.data?.repos[FILE]?.pastPrs);
    past.unshift({
      ...required(past[0]),
      number: 999,
      base: "fork_integration",
      mergeSha: OTHER_SHA,
    });
    const result = await collectRepair(facts);
    expect(result.settle).toMatchObject({ state: "settled", run: { id: REPAIR_RUN.id } });
  });

  test.each([
    "head",
    "marker",
    "mergeSha",
    "mergeRun",
    "mergeAttempt",
    "run",
    "attempt",
    "sha",
    "read",
  ] as const)("keeps the merge red when its repair proof no longer binds %s", async (field) => {
    const { runs, proof } = await collectRepair(fileFacts());
    const input = {
      merge: fileRepair.merge,
      runs,
      runsRead: true,
      now: FILE_AT,
      repair: { head: FILE_REPAIR, marker: FILE_MARKER, read: true },
    };
    expect(settleMerge(input)).toMatchObject({
      state: "settled",
      repairedFrom: { id: RED_RUN.id },
    });
    if (field === "head" || field === "marker") input.repair[field] = OTHER_SHA;
    else if (field === "read") input.repair.read = false;
    else if (field === "mergeAttempt" || field === "attempt") {
      const id = field === "mergeAttempt" ? RED_RUN.id : REPAIR_RUN.id;
      required(runs.main.find((run) => run.id === id)).attempt++;
    } else {
      const moved = {
        mergeSha: OTHER_SHA,
        mergeRun: RED_RUN.id + 1,
        run: REPAIR_RUN.id + 1,
        sha: OTHER_SHA,
      };
      runs.mainRepair = { ...required(proof), [field]: moved[field] };
    }
    expect(settleMerge(input)).toMatchObject({
      state: "red",
      run: { id: RED_RUN.id },
      repairUnread: true,
    });
  });

  test.each(["newer running push", "newer green push", "failed repair retry"] as const)(
    "keeps red with an earlier repair proof and a %s",
    async (which) => {
      const { runs } = await collectRepair(fileFacts());
      const repair = required(runs.main[0]);
      if (which === "failed repair retry") {
        repair.attempt++;
        repair.conclusion = "failure";
      } else {
        runs.main.unshift({
          ...repair,
          id: repair.id + 1,
          sha: OTHER_SHA,
          createdAt: FILE_AT.toISOString(),
          updatedAt: FILE_AT.toISOString(),
          ...(which === "newer running push"
            ? { status: "in_progress", conclusion: undefined }
            : {}),
        });
      }
      const settlement = settleMerge({
        merge: fileRepair.merge,
        runs,
        runsRead: true,
        now: FILE_AT,
        repair: { head: FILE_REPAIR, marker: FILE_MARKER, read: true },
      });
      expect(settlement).toMatchObject({ state: "red", run: { id: RED_RUN.id } });
    },
  );

  test("no extra reads on an ordinary fork", async () => {
    const initial = { total: 1, runs: [{ ...RED_RUN, conclusion: "success" }] };
    const result = await collectRepair(fileFacts(), { initial });
    expect(result.settle).toMatchObject({ state: "settled", run: { id: RED_RUN.id } });
    expect(result.paths).toHaveLength(4);
    expect(result.records).toHaveLength(1);
  });

  test.each(["skipped", "absent", "null", "wrong attempt", "cut", "not read"])(
    "keeps red when the repair deploy is %s",
    async (which) => {
      const jobs = structuredClone(fileRepair.jobs);
      const deploy = required(jobs.jobs.find((job) => job.name === "Deploy and Test"));
      let payload: unknown = jobs;
      if (which === "skipped") deploy.conclusion = "skipped";
      if (which === "absent") {
        jobs.jobs = jobs.jobs.filter((job) => job !== deploy);
        jobs.total_count--;
      }
      if (which === "null") payload = { ...jobs, jobs: null };
      if (which === "wrong attempt") deploy.run_attempt = 2;
      if (which === "cut") jobs.total_count = 101;
      if (which === "not read") payload = new Error("HTTP 502");
      const result = await collectRepair(fileFacts(), {
        route: (path) => (path.endsWith(FILE_JOB) ? payload : undefined),
      });
      expect(result.settle).toMatchObject({ state: "red", repairUnread: true });
      if (which === "cut")
        expect(result.records.at(-1)?.completeness).toMatchObject({
          kind: "cut",
          read: 10,
          total: 101,
        });
      if (["not read", "null", "wrong attempt"].includes(which))
        expect(result.records.at(-1)?.failure).toBeDefined();
    },
  );

  test.each(["in_progress", "queued", "failure", "tied"])(
    "keeps red when a newer Validation run is %s",
    async (which) => {
      const newest = {
        ...REPAIR_RUN,
        id: REPAIR_RUN.id + 1,
        created_at: which === "tied" ? REPAIR_RUN.created_at : "2026-10-20T21:02:00Z",
        status: which === "failure" || which === "tied" ? "completed" : which,
        conclusion: which === "tied" ? "success" : which === "failure" ? "failure" : null,
      };
      // The proof must see the move even if it first happened during the read.
      const result = await collectRepair(fileFacts(), {
        later: { total: 3, runs: [newest, REPAIR_RUN, RED_RUN] },
      });
      expect(result.settle).toMatchObject({ state: "red", run: { id: RED_RUN.id } });
    },
  );

  test("does not investigate an older green run when the newest run is already red", async () => {
    const newest = {
      ...REPAIR_RUN,
      id: REPAIR_RUN.id + 1,
      head_sha: OTHER_SHA,
      created_at: "2026-10-20T21:02:00Z",
      conclusion: "failure",
    };
    const result = await collectRepair(fileFacts(), {
      initial: { total: 3, runs: [newest, REPAIR_RUN, RED_RUN] },
    });
    expect(result.settle).toMatchObject({ state: "red", run: { id: RED_RUN.id } });
    expect(result.paths).toHaveLength(4);
  });

  test.each(["diverged", "wrong base", "not read"])(
    "does not prove descent when the comparison is %s",
    async (which) => {
      const comparison =
        which === "not read"
          ? new Error("HTTP 502")
          : {
              ...fileRepair.comparison,
              ...(which === "diverged"
                ? { status: "diverged", behind_by: 1 }
                : { merge_base_commit: { sha: OTHER_SHA } }),
            };
      const result = await collectRepair(fileFacts(), {
        route: (path) => (path.endsWith(FILE_COMPARE) ? comparison : undefined),
      });
      expect(result.settle).toMatchObject({ state: "red", repairUnread: true });
    },
  );

  test.each(["short", "failed", "retained"])("does not use a %s run list", async (which) => {
    const result = await collectRepair(fileFacts(), {
      later: which === "short" ? { ...fileRepair.runs, total: 6 } : undefined,
      runRead:
        which === "failed"
          ? { failure: "HTTP 502" }
          : which === "retained"
            ? { retainedFrom: FILE_AT.toISOString() }
            : undefined,
    });
    expect(result.settle.state).toBe(which === "failed" ? "held" : "red");
    if (which !== "short") expect(result.records).toHaveLength(1);
  });

  test.each(["merge", "repair", "null marker", "current main", "no main descent", "main moved"])(
    "requires the original marker and current main proof: %s",
    async (which) => {
      const facts = fileFacts();
      const advance = ["current main", "no main descent"].includes(which);
      if (advance) installFileMerge(facts, FILE_MARKER, fileRepair.merge.at, OTHER_SHA);
      const moved =
        which === "merge"
          ? FILE_MERGE
          : ["repair", "null marker"].includes(which)
            ? FILE_REPAIR
            : OTHER_SHA;
      const result = await collectRepair(facts, {
        route: (path) => {
          if (path.endsWith(`/compare/${FILE_REPAIR}...${OTHER_SHA}?per_page=1`))
            return {
              ...fileRepair.comparison,
              base_commit: { sha: FILE_REPAIR },
              merge_base_commit: { sha: which === "no main descent" ? FILE_MERGE : FILE_REPAIR },
            };
          if (which !== "no main descent" && path.endsWith(`.template-sync-commit?ref=${moved}`))
            return {
              ...fileRepair.marker,
              content:
                which === "null marker" ? null : Buffer.from(`${OTHER_SHA}\n`).toString("base64"),
            };
          if (path.endsWith("/commits/main?per_page=1") && (advance || which === "main moved"))
            return { sha: OTHER_SHA };
          return undefined;
        },
      });
      expect(result.settle).toMatchObject({ state: "red", repairUnread: true });
    },
  );

  test("a descendant main head with the same marker can keep the repair green", async () => {
    const facts = fileFacts();
    installFileMerge(facts, FILE_MARKER, fileRepair.merge.at, OTHER_SHA);
    const result = await collectRepair(facts, {
      route: (path) =>
        path.endsWith(`/compare/${FILE_REPAIR}...${OTHER_SHA}?per_page=1`)
          ? {
              ...fileRepair.comparison,
              base_commit: { sha: FILE_REPAIR },
              merge_base_commit: { sha: FILE_REPAIR },
            }
          : path.endsWith("/commits/main?per_page=1")
            ? { sha: OTHER_SHA }
            : undefined,
    });
    expect(result.settle).toMatchObject({ state: "settled", run: { id: REPAIR_RUN.id } });
    expect(result.records.slice(1)).toHaveLength(8);
  });

  test("a newer template merge is judged by its own run", async () => {
    const facts = fileFacts();
    const past = required(facts.github.data?.repos[FILE]?.pastPrs);
    past.push({
      ...required(past[0]),
      number: 61,
      mergeSha: FILE_REPAIR,
      mergedAt: REPAIR_RUN.created_at,
    });
    const result = await collectRepair(facts);
    expect(result.paths).toHaveLength(4);
    const settlement = settleMerge({
      merge: { ...fileRepair.merge, sha: FILE_REPAIR, at: REPAIR_RUN.created_at },
      runs: result.runs,
      runsRead: true,
      now: FILE_AT,
    });
    expect(settlement).toMatchObject({ state: "settled", run: { id: REPAIR_RUN.id } });
    expect(settlement).not.toHaveProperty("repairedFrom");
  });
});

function mainRun(
  base: RunFact,
  service: string,
  sha: string,
  status: string,
  conclusion?: string,
  attempt = 1,
) {
  return {
    ...base,
    id: 90_000 + (attempt - 1) * 7 + service.length,
    status,
    ...(conclusion ? { conclusion } : { conclusion: undefined }),
    sha,
    branch: "main",
    event: "push",
    attempt,
    createdAt: MERGED_AT,
    updatedAt: new Date(MERGED_MS + 8 * 60_000).toISOString(),
  } satisfies RunFact;
}

function merged(facts: Facts, service: string, merge: Merge = {}) {
  const repoName = `Azure/osdu-spi-${service}`;
  const repo = required(facts.github.data?.repos[repoName]);
  const target = required(templateBase(facts));
  const at = merge.at ?? MERGED_AT;
  const sha = forkMergeSha(service);
  repo.marker = target.sha;
  repo.prs = [];
  repo.openPrs = 0;
  repo.head = { sha, at };
  repo.pastPrs = [
    {
      number: 400 + service.length,
      title: "chore: sync template",
      url: `https://github.com/${repoName}/pull/${400 + service.length}`,
      head: "template-sync/live",
      base: "main",
      createdAt: "2026-12-10T09:00:00.000Z",
      mergedAt: at,
      ...(merge.sha === null ? {} : { mergeSha: merge.sha ?? sha }),
      author: "osdu-spi-automation",
    },
    ...(repo.pastPrs ?? []).filter((past) => !past.head.startsWith("template-sync/")),
  ];
  const runs: ForkRuns = required(facts.runs.data?.[repoName]);
  const base = required(runs.main[0]);
  const run = merge.run ?? "success";
  const make = {
    none: [],
    success: [mainRun(base, service, sha, "completed", "success")],
    failure: [mainRun(base, service, sha, "completed", "failure")],
    running: [mainRun(base, service, sha, "in_progress")],
    "retry-running": [mainRun(base, service, sha, "in_progress", undefined, 2)],
    "retry-success": [mainRun(base, service, sha, "completed", "success", 2)],
    other: [mainRun(base, service, OTHER_SHA, "completed", "success")],
  }[run];
  runs.main = [...make, ...runs.main.filter((candidate) => candidate.sha !== sha)].slice(0, 5);
  runs.history = {
    sync: runs.history?.sync ?? { complete: true },
    template: runs.history?.template ?? { complete: true },
    main: merge.history ?? { from: "2026-12-01T00:00:00.000Z", complete: true },
  };
}

// A failed job as the sweep reads it: annotated with Environment messages, or with none.
function failedJob(
  id: number,
  environment: string[] = [],
  attempt = 1,
  service = SERVICE,
): JobDetail {
  const env = environment.length > 0;
  return {
    id,
    name: "Deploy and Test",
    status: "completed",
    conclusion: "failure",
    url: `https://github.com/Azure/osdu-spi-${service}/actions/runs/${id}/job/${id}`,
    steps: [],
    failedStep: env ? "Confirm environment deployable" : "Prove",
    reason: env ? "environment is not deployable after 10 minutes" : "expected 200 but was 500",
    environment,
    attempt,
  };
}

// The failed jobs of a fork's newest main run.
function mainJobs(facts: Facts, service: string, jobs: JobDetail[]) {
  const runs = required(facts.runs.data?.[`Azure/osdu-spi-${service}`]);
  const run = required(runs.main[0]);
  runs.mainRunJobs = { ...runs.mainRunJobs, [String(run.id)]: jobs };
  delete runs.mainJobsCut;
  return run;
}

// One file of a merge commit as GitHub lists it; a rename names where the file came from.
type CommitFile = string | { path: string; status: string; previous?: string | null };

interface Proofs {
  validate?: string | Error;
  files?: Record<string, CommitFile[] | Error>;
  marker?: string | Error | null;
  // `null`: the release tag is gone, which GitHub answers with a 404.
  tag?: string | Error | null;
  // The tag is annotated: its ref names a tag object, which names the commit.
  annotated?: boolean;
  approved?: boolean;
}

const TAG_COMMIT = "d".repeat(40);
const TAG_OBJECT = "f".repeat(40);

function commitFile(file: CommitFile) {
  return typeof file === "string"
    ? { path: file, status: "modified", previous: null }
    : { previous: null, ...file };
}

function proofs(
  spec: Proofs = {},
  filesFor: (service: string) => string[] = () => DOCS,
): ProofRoute {
  return (path) => {
    if (/\/contents\/\.github\/workflows\/validate\.yml\?ref=/.test(path)) {
      const validate = spec.validate ?? VALIDATE;
      return validate instanceof Error ? validate : { text: validate };
    }
    const commit = /^repos\/Azure\/osdu-spi-([a-z0-9-]+)\/commits\/([0-9a-f]{40})$/.exec(path);
    if (commit) {
      const [, service = "", sha = ""] = commit;
      const files = spec.files?.[service] ?? filesFor(service);
      if (files instanceof Error) return files;
      return {
        parents: [`${sha.slice(1)}d`],
        files: files.map(commitFile),
      };
    }
    const review = /^repos\/Azure\/osdu-spi-([a-z0-9-]+)\/pulls\/\d+\/reviews\?/.exec(path);
    if (review && spec.approved) {
      return [{ commit_id: `pr-${review[1]}`.padEnd(40, "0"), state: "APPROVED" }];
    }
    const tagged = typeof spec.tag === "string" ? spec.tag : TAG_COMMIT;
    if (/\/git\/ref\/tags\/[^/]+$/.test(path)) {
      if (spec.tag === null) return new Error("HTTP 404: Not Found");
      if (spec.tag instanceof Error) return spec.tag;
      return spec.annotated ? { sha: TAG_OBJECT, type: "tag" } : { sha: tagged, type: "commit" };
    }
    if (path.endsWith(`/git/tags/${TAG_OBJECT}`)) return { sha: tagged, type: "commit" };
    const marker = /\/contents\/\.github\/\.template-sync-commit\?ref=(.+)$/.exec(path);
    if (marker) {
      const text = spec.marker;
      if (text === undefined || text === null || spec.tag === null || marker[1] !== tagged) {
        return new Error("HTTP 404: Not Found");
      }
      return text instanceof Error ? text : { text: `${text}\n` };
    }
    return undefined;
  };
}

async function campaign(
  setup: (facts: Facts) => void,
  options: { route?: ProofRoute; at?: Date; runs?: ReadRecord[]; previous?: TemplateRead } = {},
) {
  const facts = capturedLiveFacts();
  for (const service of OTHERS) merged(facts, service);
  setup(facts);
  const collected = await collectedLiveModel(facts, options.route ?? proofs(), options.previous, {
    at: options.at ?? AFTER_GRACE,
    ...(options.runs ? { runs: options.runs } : {}),
  });
  const rollout = required(collected.model.rollout);
  const fork = required(rollout.forks.find((candidate) => candidate.service === SERVICE));
  return { ...collected, rollout, fork };
}

describe("the validate.yml rules", () => {
  test("reads the push filter and the Check Paths classifier from the real workflow", () => {
    const rules = required(parseValidation(VALIDATE));
    expect(rules.pushIgnore).toContain("docs/**");
    expect(rules.never).toEqual([".mvn/", ".spi/"]);
    expect(rules.legal).toEqual(["LICENSE", "NOTICE", "NOTICE-OSDU-SPI"]);
    expect(rules.pushBorrowsConfigOnly).toBe(false);
    expect(required(parseValidation(OLDER_VALIDATE)).pushBorrowsConfigOnly).toBe(true);
  });

  test.each([
    ["unparseable", "on: [push\n  : :"],
    ["not a workflow", "- just\n- a list\n"],
    ["a push filtered by paths", VALIDATE.replace("paths-ignore:", "paths:")],
    ["a glob it cannot read", VALIDATE.replace("'docs/**'", "'docs/{a,b}/**'")],
    ["a classifier it does not recognise", VALIDATE.replace("grep -qE", "grep -qP")],
  ])("reads nothing from %s", (_name, text) => {
    expect(parseValidation(text)).toBeUndefined();
  });

  const rules = required(parseValidation(VALIDATE));
  test.each([
    [".github/workflows/ci.yml", false],
    [".github/template-workflows/sync.yml", false],
    ["docs/adr.md", false],
    ["README.md", false],
    [".github/CODEOWNERS", true],
    ["build/Dockerfile", true],
    ["src/main/App.java", true],
  ])("a push of %s starts a run: %s", (path, starts) => {
    expect(pushStartsRun(rules, [{ path }])).toBe(starts);
  });

  test("one path outside the filter starts the run", () => {
    expect(pushStartsRun(rules, [{ path: "docs/adr.md" }, { path: "build/Dockerfile" }])).toBe(
      true,
    );
  });

  test("the config-only classifier keeps .mvn and .spi borrowing and a deleted notice borrowing", () => {
    expect(prBorrows(rules, [{ path: ".github/CODEOWNERS" }])).toBe(false);
    expect(prBorrows(rules, [{ path: ".mvn/maven.config" }])).toBe(true);
    expect(prBorrows(rules, [{ path: ".spi/acceptance.json" }])).toBe(true);
    expect(prBorrows(rules, [{ path: "NOTICE-OSDU-SPI" }])).toBe(false);
    expect(prBorrows(rules, [{ path: "NOTICE-OSDU-SPI", removed: true }])).toBe(true);
    expect(prBorrows(rules, [])).toBe(true);
  });
});

describe("the three borrow facts", () => {
  const current = required(parseValidation(VALIDATE));
  const older = required(parseValidation(OLDER_VALIDATE));
  const codeowners = [{ path: ".github/CODEOWNERS" }];

  test("a config-only path takes no lane on the PR yet starts a borrowing main run before the classifier skipped the borrow", () => {
    const borrow = forkBorrow(
      { rules: older, files: codeowners },
      { rules: older, files: codeowners },
      "m",
    );
    expect(borrow).toMatchObject({
      pr: false,
      merge: true,
      run: true,
      proved: { pr: true, merge: true, run: true },
    });
    expect(mergeBorrows(older, codeowners)).toBe(true);
  });

  test("a push that starts no run borrows nothing, whatever the classifier does with config", () => {
    expect(
      mergeBorrows(
        older,
        DOCS.map((path) => ({ path })),
      ),
    ).toBe(false);
  });

  test("with today's classifier the same push starts a run and borrows nothing", () => {
    expect(
      forkBorrow({ rules: current, files: codeowners }, { rules: current, files: codeowners }),
    ).toMatchObject({
      pr: false,
      merge: false,
      run: true,
    });
  });

  test("a push of ignored paths starts no run, a changed validate.yml included", () => {
    const files = [{ path: ".github/workflows/validate.yml" }, { path: "docs/adr.md" }];
    expect(forkBorrow(undefined, { rules: current, files })).toMatchObject({
      merge: false,
      run: false,
      proved: { run: true },
    });
  });

  test("the merge's push names its top folders, a root file by its name", () => {
    const files = [
      { path: ".github/workflows/validate.yml" },
      { path: "docs/adr.md" },
      { path: ".github/CODEOWNERS" },
      { path: "README.md" },
    ];
    expect(forkBorrow(undefined, { rules: current, files }, "abc").push?.folders).toEqual([
      ".github/",
      "README.md",
      "docs/",
    ]);
    expect(forkBorrow(undefined, { rules: current }, "abc").push).not.toHaveProperty("folders");
  });

  test("facts that were not read borrow and are not proved", () => {
    expect(forkBorrow(undefined, undefined)).toEqual({
      pr: true,
      merge: true,
      run: true,
      proved: { pr: false, merge: false, run: false },
    });
    expect(forkBorrow(undefined, { files: DOCS.map((path) => ({ path })) }).proved.run).toBe(false);
    expect(forkBorrow(undefined, { rules: current }).proved.run).toBe(false);
  });
});

describe("a fork settles on its own merge", () => {
  const merge = { number: 1, at: MERGED_AT, url: "u", sha: forkMergeSha(SERVICE) };
  const history = { sync: { complete: true }, template: { complete: true } };
  const run = (status: string, conclusion: string | undefined, sha = merge.sha, attempt = 1) =>
    ({
      id: 1,
      name: "Validation",
      path: "",
      event: "push",
      status,
      ...(conclusion ? { conclusion } : {}),
      createdAt: MERGED_AT,
      updatedAt: GRACE.toISOString(),
      sha,
      title: "",
      url: "",
      attempt,
    }) satisfies RunFact;
  const runs = (
    main: RunFact[],
    mainHistory = { complete: true } as { from?: string; complete: boolean },
  ) =>
    ({
      main,
      sync: [],
      template: [],
      cascade: [],
      history: { ...history, main: mainHistory },
    }) as ForkRuns;
  /** Five later pushes: all the read asks for, with older runs GitHub was not asked for. */
  const later = [5, 4, 3, 2, 1].map((n) => ({
    ...run("completed", "success", String(n).repeat(40)),
    id: 10 + n,
    createdAt: `2026-12-10T1${n}:30:00.000Z`,
  }));
  const filtered = forkBorrow(
    undefined,
    {
      rules: required(parseValidation(VALIDATE)),
      files: DOCS.map((path) => ({ path })),
    },
    merge.sha,
  );
  const settle = (input: Partial<Parameters<typeof settleMerge>[0]>) =>
    settleMerge({ merge, runs: runs([]), runsRead: true, now: AFTER_GRACE, ...input });

  test("a green run on the merge SHA settles it", () => {
    expect(settle({ runs: runs([run("completed", "success")]) })).toMatchObject({
      state: "settled",
      how: "green",
    });
  });

  test("a green run on another SHA settles nothing", () => {
    expect(settle({ runs: runs([run("completed", "success", OTHER_SHA)]) })).toEqual({
      state: "held",
      reason: "expected main run absent",
    });
  });

  test("a run in flight, queued or retried is not yet settled", () => {
    for (const status of ["in_progress", "queued", "waiting"]) {
      expect(settle({ runs: runs([run(status, undefined)]) })).toMatchObject({
        state: "pending",
        why: "running",
      });
    }
    expect(settle({ runs: runs([run("in_progress", undefined, merge.sha, 2)]) })).toMatchObject({
      state: "pending",
      why: "running",
    });
  });

  test("the latest attempt decides", () => {
    const first = { ...run("completed", "failure"), createdAt: "2026-12-10T10:00:00.000Z" };
    const second = {
      ...run("completed", "success", merge.sha, 2),
      createdAt: "2026-12-10T10:00:00.000Z",
    };
    expect(settle({ runs: runs([first, second]) })).toMatchObject({
      state: "settled",
      how: "green",
    });
    expect(settle({ runs: runs([second, first].reverse()) })).toMatchObject({
      state: "settled",
      how: "green",
    });
  });

  test("a red run stops it", () => {
    expect(settle({ runs: runs([run("completed", "failure")]) })).toMatchObject({ state: "red" });
  });

  test("the merge SHA unread holds, adding a plus", () => {
    expect(settle({ merge: { ...merge, sha: undefined } })).toEqual({
      state: "held",
      reason: "merge SHA not read",
      atLeast: true,
    });
  });

  test("runs not read, or a history that does not reach back to the merge, hold", () => {
    expect(settle({ runs: undefined })).toMatchObject({ state: "held", atLeast: true });
    expect(settle({ runsRead: false, runs: runs([run("completed", "success")]) })).toMatchObject({
      state: "held",
      reason: "main runs not read",
    });
    for (const from of ["2026-12-10T11:00:00.000Z", MERGED_AT])
      for (const now of [BEFORE_GRACE, AFTER_GRACE])
        expect(settle({ runs: runs(later, { from, complete: false }), now })).toEqual({
          state: "held",
          reason: "main run history capped",
          atLeast: true,
        });
  });

  test("a proved filtered push settles even when the history does not reach back to the merge", () => {
    const capped = runs(later, {
      from: "2026-12-10T11:00:00.000Z",
      complete: false,
    });
    expect(settle({ runs: capped, borrow: filtered, now: BEFORE_GRACE })).toEqual({
      state: "pending",
      why: "filtered",
    });
    expect(settle({ runs: capped, borrow: filtered })).toMatchObject({
      state: "settled",
      how: "unvalidated",
    });
  });

  test("a history that reaches back past the merge proves a run absent", () => {
    expect(
      settle({
        runs: runs(later, { from: "2026-12-10T09:00:00.000Z", complete: false }),
        borrow: filtered,
      }),
    ).toMatchObject({ state: "settled", how: "unvalidated" });
  });

  test("a list GitHub cut short of the five runs asked for settles nothing, and keeps a red run red", () => {
    const short = (list: RunFact[]) =>
      runs([...list, ...later].slice(0, 4), { from: "2026-12-10T09:00:00.000Z", complete: false });
    const held = { state: "held", reason: "main run list cut short", atLeast: true };
    for (const now of [BEFORE_GRACE, AFTER_GRACE])
      expect(settle({ runs: short([]), borrow: filtered, now })).toEqual(held);
    expect(settle({ runs: short([run("completed", "success")]) })).toEqual(held);
    expect(settle({ runs: short([run("in_progress", undefined)]) })).toMatchObject({
      state: "pending",
      why: "running",
    });
    expect(settle({ runs: short([run("completed", "failure")]) })).toMatchObject({ state: "red" });
  });

  test("a proved filtered push waits out the grace, then settles as unvalidated", () => {
    expect(settle({ borrow: filtered, now: BEFORE_GRACE })).toEqual({
      state: "pending",
      why: "filtered",
    });
    expect(settle({ borrow: filtered, now: AFTER_GRACE })).toEqual({
      state: "settled",
      how: "unvalidated",
      at: GRACE.toISOString(),
    });
  });

  test("a push proved filtered at another SHA does not settle this merge", () => {
    const other = forkBorrow(
      undefined,
      { rules: required(parseValidation(VALIDATE)), files: DOCS.map((path) => ({ path })) },
      OTHER_SHA,
    );
    expect(settle({ borrow: other, now: AFTER_GRACE })).toEqual({
      state: "held",
      reason: "expected main run absent",
    });
  });

  test("an absent run with the push not proved filtered waits, then holds", () => {
    expect(settle({ now: BEFORE_GRACE })).toEqual({ state: "pending", why: "awaiting" });
    expect(
      settle({ borrow: forkBorrow(undefined, undefined, merge.sha), now: AFTER_GRACE }),
    ).toEqual({
      state: "held",
      reason: "expected main run absent",
    });
  });

  test("a run that does start is never filtered, even when the push delta says nothing runs", () => {
    expect(settle({ runs: runs([run("in_progress", undefined)]), borrow: filtered })).toMatchObject(
      {
        state: "pending",
        why: "running",
      },
    );
  });

  test("main's head is judged by its own newest Validation run alone, read whole and lately", () => {
    const head = (list: RunFact[], read = true, history?: { from?: string; complete: boolean }) =>
      settleHead(merge.sha, runs(list, history), read);
    const push = (...of: Parameters<typeof run>): RunFact => ({
      ...run(...of),
      branch: "main",
      path: ".github/workflows/validate.yml",
    });
    const own = push("completed", "success");
    const absent = { state: "held", reason: "expected main run absent" };
    const unread = { state: "held", reason: "main runs not read", atLeast: true };
    expect(head([own])).toMatchObject({ state: "settled", how: "green" });
    expect(head([push("in_progress", undefined)])).toMatchObject({ state: "pending" });
    for (const conclusion of ["failure", "cancelled", "skipped"])
      expect(head([push("completed", conclusion)])).toMatchObject({ state: "red" });
    // A revert leaves the first merge's green run in the list; it says nothing of the head after it.
    const before = { ...push("completed", "success", OTHER_SHA), id: 9 };
    expect(head([push("completed", "failure"), before])).toMatchObject({ state: "red" });
    expect(head([before])).toEqual(absent);
    expect(head(later)).toEqual(absent);
    for (const other of [{ name: "Build" }, { branch: "dev" }, { event: "pull_request" }])
      expect(head([{ ...own, ...other }])).toEqual(absent);
    const red = { ...push("completed", "failure"), id: 2, createdAt: "2026-12-10T11:00:00.000Z" };
    for (const list of [
      [own, red],
      [red, own],
    ])
      expect(head(list)).toMatchObject({ state: "red" });
    expect(head([own], false)).toEqual(unread);
    expect(head([own], true, { from: MERGED_AT, complete: false })).toEqual(unread);
    expect(settleHead(undefined, runs([own]), true)).toEqual(unread);
    expect(settleHead(merge.sha, undefined, true)).toEqual(unread);
  });
});

describe("the collector reads what each merge borrows", () => {
  test("a config-only push that starts no run settles as unvalidated once the grace has passed", async () => {
    const { fork, rollout, reads } = await campaign(
      (facts) => merged(facts, SERVICE, { run: "none" }),
      { route: proofs({}, () => [".github/workflows/ci.yml"]) },
    );
    expect(fork.borrow).toMatchObject({
      merge: false,
      run: false,
      proved: { merge: true, run: true },
    });
    expect(fork.settle).toMatchObject({ state: "settled", how: "unvalidated" });
    expect(fork.stage).toBe("Current");
    expect(rollout.hold).toBeUndefined();
    expect(
      reads.template.some(
        ({ object }) =>
          object === `borrow:Azure/osdu-spi-${SERVICE}:merge:${forkMergeSha(SERVICE)}`,
      ),
    ).toBe(true);
  });

  test("the same push is pending, not settled, before the grace", async () => {
    const { fork, rollout } = await campaign((facts) => merged(facts, SERVICE, { run: "none" }), {
      at: BEFORE_GRACE,
    });
    expect(fork.settle).toEqual({ state: "pending", why: "filtered" });
    expect(fork.stage).toBe("Verify");
    expect(rollout.phase).toBe("rolling");
    expect(rollout.next).toBe("wait");
    expect(verifyWait(fork)).toEqual({
      state: "filtered",
      until: GRACE.toISOString(),
      folders: ["docs/"],
    });
  });

  test("a deploying path borrows and settles only on a green main run on its merge SHA", async () => {
    const route = proofs({}, () => DEPLOYING);
    const absent = await campaign((facts) => merged(facts, SERVICE, { run: "none" }), { route });
    expect(absent.fork.borrow).toMatchObject({ merge: true, run: true });
    expect(absent.fork.settle).toEqual({ state: "held", reason: "expected main run absent" });
    expect(absent.rollout.hold).toEqual([{ service: SERVICE, reason: "expected main run absent" }]);
    expect(absent.rollout.phase).not.toBe("done");

    const other = await campaign((facts) => merged(facts, SERVICE, { run: "other" }), { route });
    expect(other.fork.settle).toMatchObject({ state: "held" });

    const green = await campaign((facts) => merged(facts, SERVICE, { run: "success" }), { route });
    expect(green.fork.settle).toMatchObject({ state: "settled", how: "green" });
    expect(green.rollout.phase).toBe("done");
  });

  test("a validate.yml that was not read borrows and settles only on a green run", async () => {
    const route = proofs({ validate: new Error("HTTP 502: Bad Gateway") });
    const absent = await campaign((facts) => merged(facts, SERVICE, { run: "none" }), { route });
    expect(
      absent.reads.template.some(({ object, failure }) => object.startsWith("borrow:") && failure),
    ).toBe(true);
    expect(
      templateReads("template", absent.reads.template, absent.model.template.rows).failed,
    ).toBe(false);
    expect(absent.fork.borrow).toMatchObject({ merge: true, run: true, proved: { run: false } });
    expect(absent.fork.settle).toEqual({ state: "held", reason: "expected main run absent" });
    const green = await campaign((facts) => merged(facts, SERVICE, { run: "success" }), { route });
    expect(green.fork.settle).toMatchObject({ state: "settled", how: "green" });
  });

  test("a push delta that was not read does not prove the filtered case", async () => {
    const route = proofs({ files: { [SERVICE]: new Error("HTTP 500") } });
    const { fork } = await campaign((facts) => merged(facts, SERVICE, { run: "none" }), { route });
    expect(fork.borrow.proved.run).toBe(false);
    expect(fork.settle).toEqual({ state: "held", reason: "expected main run absent" });
  });

  test("a push delta cut at the commit file limit does not prove the filtered case", async () => {
    const many = Array.from({ length: 300 }, (_, index) => `docs/page-${index}.md`);
    const { fork } = await campaign((facts) => merged(facts, SERVICE, { run: "none" }), {
      route: proofs({ files: { [SERVICE]: many } }),
    });
    expect(fork.borrow.proved.run).toBe(false);
    expect(fork.settle).toMatchObject({ state: "held" });
  });

  test("a changed validate.yml in a docs-only push still proves no run from the workflow at the merge SHA", async () => {
    const { fork } = await campaign((facts) => merged(facts, SERVICE, { run: "none" }), {
      route: proofs({}, () => [".github/workflows/validate.yml", "docs/adr.md"]),
    });
    expect(fork.borrow).toMatchObject({ run: false, proved: { run: true } });
    expect(fork.settle).toMatchObject({ state: "settled", how: "unvalidated" });
  });

  test("a rename out of a deploying path borrows: both of its paths are classified", async () => {
    const rename = { path: ".github/CODEOWNERS", status: "renamed", previous: ".mvn/build.xml" };
    const { fork, reads } = await campaign((facts) => merged(facts, SERVICE, { run: "none" }), {
      route: proofs({ files: { [SERVICE]: [rename] } }),
    });
    expect(fork.borrow).toMatchObject({
      merge: true,
      run: true,
      proved: { merge: true, run: true },
    });
    expect(fork.settle).toEqual({ state: "held", reason: "expected main run absent" });
    expect(
      reads.template.some(({ object, failure }) => object.includes(":merge:") && failure),
    ).toBe(false);
  });

  test("a rename whose source GitHub did not name is not proved", async () => {
    const rename = { path: ".github/CODEOWNERS", status: "renamed", previous: null };
    const { fork } = await campaign((facts) => merged(facts, SERVICE, { run: "none" }), {
      route: proofs({ files: { [SERVICE]: [rename] } }),
    });
    expect(fork.borrow).toMatchObject({
      merge: true,
      run: true,
      proved: { merge: false, run: false },
    });
    expect(fork.settle).toEqual({ state: "held", reason: "expected main run absent" });
  });

  test("a merge SHA that was not read holds the wave and names the fork", async () => {
    const { rollout, fork } = await campaign((facts) => merged(facts, SERVICE, { sha: null }));
    expect(fork.settle).toEqual({ state: "held", reason: "merge SHA not read", atLeast: true });
    expect(rollout.hold).toEqual([
      { service: SERVICE, reason: "merge SHA not read", atLeast: true },
    ]);
    expect(rollout.phase).not.toBe("done");
    expect(rolloutMove(rollout).headline).toBe("Can't check CI");
    expect(verifyWait(fork)).toEqual({ state: "held", reason: "The merge commit was not read" });
  });

  test("a run in flight or retried keeps the fork Verifying", async () => {
    for (const run of ["running", "retry-running"] as const) {
      const { fork, rollout } = await campaign((facts) => merged(facts, SERVICE, { run }), {
        route: proofs({}, () => DEPLOYING),
      });
      expect(fork.settle).toMatchObject({ state: "pending", why: "running" });
      expect(fork.stage).toBe("Verify");
      expect(rollout.next).toBe("wait");
    }
    const retried = await campaign((facts) => merged(facts, SERVICE, { run: "retry-success" }));
    expect(retried.fork.settle).toMatchObject({ state: "settled", how: "green" });
  });

  test("a red main run on the merge stops the rollout", async () => {
    const { rollout, fork } = await campaign((facts) => {
      merged(facts, SERVICE, { run: "failure" });
      mainJobs(facts, SERVICE, [failedJob(1)]);
    });
    expect(fork.settle).toMatchObject({ state: "red" });
    expect(fork.stage).toBe("Stopped");
    expect(rollout.phase).toBe("stopped");
  });

  test("main runs that were retained or capped hold with a plus", async () => {
    const retained = await campaign((facts) => merged(facts, SERVICE, { run: "success" }), {
      runs: [
        {
          source: `Azure/osdu-spi-${SERVICE}`,
          object: "fork-runs",
          observedAt: LIVE_NOW.toISOString(),
          completeness: { kind: "complete" },
          failure: "HTTP 502",
          retainedFrom: "2026-12-10T09:00:00.000Z",
        },
      ],
    });
    expect(retained.fork.settle).toEqual({
      state: "held",
      reason: "main runs not read",
      atLeast: true,
    });

    const capped = await campaign(
      (facts) =>
        merged(facts, SERVICE, {
          run: "none",
          history: { from: "2026-12-10T12:00:00.000Z", complete: false },
        }),
      { route: proofs({}, () => DEPLOYING) },
    );
    expect(capped.fork.settle).toEqual({
      state: "held",
      reason: "main run history capped",
      atLeast: true,
    });
    expect(rolloutMove(capped.rollout).headline).toBe("Can't check CI");
    expect(verifyWait(capped.fork)).toEqual({
      state: "held",
      reason: "Main's run history ends before the merge",
    });
    expect(rolloutMove(capped.rollout)).toMatchObject({
      atLeast: true,
      status: { atLeast: true },
    });
  });

  test("a template-only merge pushed out of the main run window by later green pushes is Current", async () => {
    const { fork, rollout } = await campaign((facts) => {
      merged(facts, SERVICE, {
        run: "other",
        history: { from: "2026-12-10T12:00:00.000Z", complete: false },
      });
      const runs = required(facts.runs.data?.[`Azure/osdu-spi-${SERVICE}`]);
      const later = required(runs.main[0]);
      runs.main = [5, 4, 3, 2, 1].map((n) => ({
        ...later,
        id: later.id + n,
        sha: String(n).repeat(40),
        createdAt: `2026-12-1${n === 1 ? 0 : 1}T1${n}:00:00.000Z`,
      }));
    });
    expect(fork.borrow).toMatchObject({ push: { run: false, proved: { run: true } } });
    expect(fork.settle).toMatchObject({ state: "settled", how: "unvalidated" });
    expect(fork.stage).toBe("Current");
    expect(rollout.hold ?? []).not.toContainEqual(expect.objectContaining({ service: SERVICE }));
  });

  describe("a merge older than a week while its campaign stays open", () => {
    const DAY = 86_400_000;
    const DAY_EIGHT = new Date(MERGED_MS + 8 * DAY);
    const capped = (facts: Facts) => {
      for (const service of FLEET) {
        merged(facts, service, {
          run: "other",
          history: { from: new Date(MERGED_MS + 7 * DAY).toISOString(), complete: false },
        });
        const repo = `Azure/osdu-spi-${service}`;
        required(facts.github.data?.repos[repo]).head = {
          sha: "5".repeat(40),
          at: new Date(MERGED_MS + 7 * DAY).toISOString(),
        };
        const runs = required(facts.runs.data?.[repo]);
        const later = required(runs.main[0]);
        runs.main = [5, 4, 3, 2, 1].map((n) => ({
          ...later,
          id: later.id + n,
          sha: String(n).repeat(40),
          createdAt: new Date(MERGED_MS + 7 * DAY + n * 60_000).toISOString(),
        }));
      }
    };
    const LEGAL = `repos/Azure/osdu-spi-${SERVICE}/`;
    const counted = (route: ProofRoute) => {
      const paths: string[] = [];
      return {
        paths,
        route: (path: string) => {
          if (path.startsWith(LEGAL) && path.includes(forkMergeSha(SERVICE))) paths.push(path);
          return route(path);
        },
      };
    };

    test.each([6, 8, 40])("a proved path-filtered merge stays Current on day %i", async (day) => {
      const { fork, rollout, model } = await campaign(capped, {
        at: new Date(MERGED_MS + day * DAY),
      });
      expect(fork.settle).toMatchObject({ state: "settled", how: "unvalidated" });
      expect(fork.stage).toBe("Current");
      expect(rollout.forks.filter(({ stage }) => stage === "Current")).toHaveLength(FLEET.length);
      expect(rollout.hold).toBeUndefined();
      expect(model.template.rows).toHaveLength(FLEET.length);
    });

    test("a later template merge into fork_integration settles nothing and is not read", async () => {
      const paths: string[] = [];
      const { fork } = await campaign(
        (facts) => {
          capped(facts);
          const repo = `Azure/osdu-spi-${SERVICE}`;
          const main = required(facts.runs.data?.[repo]).main;
          main.splice(4, 1, {
            ...required(main[4]),
            sha: forkMergeSha(SERVICE),
            conclusion: "failure",
            createdAt: MERGED_AT,
          });
          const past = required(facts.github.data?.repos[repo]?.pastPrs);
          past.unshift({
            ...required(past[0]),
            number: 999,
            base: "fork_integration",
            mergedAt: new Date(MERGED_MS + DAY).toISOString(),
            mergeSha: OTHER_SHA,
          });
        },
        {
          at: DAY_EIGHT,
          route: (path) => {
            paths.push(path);
            return proofs()(path);
          },
        },
      );
      expect(fork.settle).toMatchObject({ state: "red", run: { sha: forkMergeSha(SERVICE) } });
      expect(fork.stage).not.toBe("Current");
      expect(paths.filter((path) => path.startsWith(LEGAL) && path.includes(OTHER_SHA))).toEqual(
        [],
      );
    });

    test("a main run list GitHub cut short holds the proof a full window settles", async () => {
      const { fork, rollout } = await campaign(
        (facts) => {
          capped(facts);
          required(facts.runs.data?.[`Azure/osdu-spi-${SERVICE}`]).main.pop();
        },
        { at: DAY_EIGHT },
      );
      expect(fork.borrow.push).toMatchObject({ run: false, proved: { run: true } });
      expect(fork.settle).toEqual({
        state: "held",
        reason: "main run list cut short",
        atLeast: true,
      });
      expect(fork.stage).toBe("Verify");
      expect(verifyWait(fork)).toEqual({
        state: "held",
        reason: "GitHub returned only part of main's runs",
      });
      expect(rollout.forks.filter(({ stage }) => stage === "Current")).toHaveLength(
        FLEET.length - 1,
      );
    });

    test.each([
      ["workflow was not read", proofs({ validate: new Error("HTTP 502") })],
      ["workflow was not understood", proofs({ validate: "on: push" })],
      ["files were not read", proofs({ files: { [SERVICE]: new Error("HTTP 500") } })],
      [
        "files were cut at the commit limit",
        proofs({ files: { [SERVICE]: Array.from({ length: 300 }, (_, n) => `docs/${n}.md`) } }),
      ],
    ])("a merge whose %s still holds", async (_which, route) => {
      const { fork } = await campaign(capped, { at: DAY_EIGHT, route });
      expect(fork.borrow.push?.proved.run ?? false).toBe(false);
      expect(fork.settle).toEqual({
        state: "held",
        reason: "main run history capped",
        atLeast: true,
      });
      expect(fork.stage).toBe("Verify");
    });

    test("the first sweep reads the merge once and a later sweep reads nothing more", async () => {
      const first = counted(proofs());
      const read = await campaign(capped, { at: DAY_EIGHT, route: first.route });
      expect(first.paths).toEqual([
        `${LEGAL}contents/.github/workflows/validate.yml?ref=${forkMergeSha(SERVICE)}`,
        `${LEGAL}commits/${forkMergeSha(SERVICE)}`,
      ]);
      const next = counted(proofs());
      const again = await campaign(capped, {
        at: new Date(+DAY_EIGHT + DAY),
        route: next.route,
        previous: read.templateRead,
      });
      expect(next.paths).toEqual([]);
      expect(again.fork.settle).toEqual(read.fork.settle);
    });

    test("a commit cut at the file limit is not read again on every sweep", async () => {
      const route = proofs({
        files: { [SERVICE]: Array.from({ length: 300 }, (_, n) => `docs/${n}.md`) },
      });
      const read = await campaign(capped, { at: DAY_EIGHT, route });
      const next = counted(route);
      const again = await campaign(capped, {
        at: new Date(+DAY_EIGHT + DAY),
        route: next.route,
        previous: read.templateRead,
      });
      expect(next.paths).toEqual([]);
      expect(again.fork.settle).toMatchObject({ state: "held" });
    });

    test("a cache saved without the merge gains it, and either cache parses", async () => {
      const read = await campaign(capped, { at: DAY_EIGHT });
      const older = structuredClone(read.templateRead);
      for (const key of Object.keys(older.state))
        if (key.startsWith(`borrow:Azure/osdu-spi-${SERVICE}:`)) delete older.state[key];
      for (const { state } of [older, read.templateRead])
        expect(cacheSchema.parse({ ...emptyCache(), template: state }).template).toEqual(state);
      const route = counted(proofs());
      const { fork } = await campaign(capped, {
        at: DAY_EIGHT,
        route: route.route,
        previous: older,
      });
      expect(route.paths).toHaveLength(2);
      expect(fork.stage).toBe("Current");
    });
  });

  describe("the past PRs a campaign merge is looked for in", () => {
    const target = () => required(templateBase(capturedLiveFacts()));
    const page = (count: number, oldest: string) =>
      Array.from({ length: count }, (_, index) => ({
        number: 700 + index,
        title: `chore(deps): bump lib-${index}`,
        url: `https://github.com/Azure/osdu-spi-${SERVICE}/pull/${700 + index}`,
        head: `dependabot/maven/lib-${index}`,
        base: "main",
        createdAt: "2026-12-01T08:00:00.000Z",
        updatedAt: index === count - 1 ? oldest : "2026-12-10T12:00:00.000Z",
        mergedAt: "2026-12-10T12:00:00.000Z",
        author: "dependabot[bot]",
      }));
    const read = (past: PastPrFact[]) =>
      campaign((facts) => {
        merged(facts, SERVICE, { run: "success" });
        required(facts.github.data?.repos[`Azure/osdu-spi-${SERVICE}`]).pastPrs = past;
      });

    test("a full page that stops short of the campaign cannot say a merge fell outside it", async () => {
      const { fork, rollout } = await read(page(PAST_PR_PAGE, "2026-12-10T08:00:00.000Z"));
      expect(Date.parse("2026-12-10T08:00:00.000Z")).toBeGreaterThan(Date.parse(target().at));
      expect(fork.settle).toEqual({
        state: "held",
        reason: "merge history not read",
        atLeast: true,
      });
      expect(fork.stage).toBe("Verify");
      expect(rollout.hold).toEqual([
        { service: SERVICE, reason: "merge history not read", atLeast: true },
      ]);
      expect(rollout.phase).not.toBe("done");
      expect(rolloutMove(rollout).atLeast).toBe(true);
    });

    test("a full page that reaches back past the campaign start, or a short one, proves none", async () => {
      for (const past of [
        page(PAST_PR_PAGE, "2026-12-09T00:00:00.000Z"),
        page(PAST_PR_PAGE - 1, "2026-12-10T08:00:00.000Z"),
      ]) {
        const { fork, rollout } = await read(past);
        expect(fork.settle).toBeUndefined();
        expect(rollout.hold).toBeUndefined();
        expect(rollout.phase).toBe("done");
      }
    });

    test("a page whose rows carry no update time proves nothing", async () => {
      const past = page(PAST_PR_PAGE, "2026-12-09T00:00:00.000Z").map(
        ({ updatedAt: _updatedAt, ...row }) => row,
      );
      const { fork } = await read(past);
      expect(fork.settle).toMatchObject({ state: "held", reason: "merge history not read" });
    });
  });

  describe("a fork's history must reach back to the campaign before a merge settles or is offered", () => {
    const START = () => required(templateBase(capturedLiveFacts())).at;
    const row = (index: number, updatedAt: string) => ({
      number: 700 + index,
      title: `chore(deps): bump lib-${index}`,
      url: `https://github.com/Azure/osdu-spi-${SERVICE}/pull/${700 + index}`,
      head: `dependabot/maven/lib-${index}`,
      base: "main",
      createdAt: "2026-12-01T08:00:00.000Z",
      updatedAt,
      mergedAt: updatedAt,
      author: "dependabot[bot]",
    });
    // Newest first, as the read returns them; the last row is the page's oldest.
    const page = (count: number, oldest: string, lead: PastPrFact[] = []): PastPrFact[] => [
      ...lead,
      ...Array.from({ length: count - lead.length }, (_, index) =>
        row(index, index === count - lead.length - 1 ? oldest : "2026-12-10T12:00:00.000Z"),
      ),
    ];
    const repoOf = (facts: Facts) =>
      required(facts.github.data?.repos[`Azure/osdu-spi-${SERVICE}`]);

    describe("a fork still behind", () => {
      const read = (oldest: string, length = PAST_PR_PAGE) =>
        collectedLiveModel(capturedLiveFacts(), proofs({ approved: true }), undefined, {
          at: AFTER_GRACE,
          setup: (facts) => {
            for (const service of FLEET) {
              for (const pr of required(facts.github.data?.repos[`Azure/osdu-spi-${service}`])
                .prs) {
                pr.reviewDecision = "APPROVED";
              }
            }
            repoOf(facts).pastPrs = page(length, oldest);
          },
        });

      test("a page that stops short of the campaign start offers no merge", async () => {
        const control = required((await read("2026-12-09T00:00:00.000Z")).model.rollout);
        expect(control.hold).toBeUndefined();
        expect(control.mergeNext.map(({ service }) => service)).toContain(SERVICE);

        const rollout = required((await read("2026-12-10T08:00:00.000Z")).model.rollout);
        expect(rollout.hold).toEqual([
          { service: SERVICE, reason: "merge history not read", atLeast: true },
        ]);
        expect(rollout.mergeNext).toEqual([]);
        expect(rollout.next).toBe("wait");
        expect(rolloutMove(rollout).atLeast).toBe(true);
      });

      test("a page whose oldest row was updated at the campaign start does not cover it", async () => {
        const start = START();
        const tied = required((await read(start)).model.rollout);
        expect(tied.hold).toEqual([
          { service: SERVICE, reason: "merge history not read", atLeast: true },
        ]);
        expect(tied.mergeNext).toEqual([]);

        const before = new Date(Date.parse(start) - 1).toISOString();
        expect(required((await read(before)).model.rollout).hold).toBeUndefined();
      });

      test("a short page covers it", async () => {
        const rollout = required(
          (await read("2026-12-10T08:00:00.000Z", PAST_PR_PAGE - 1)).model.rollout,
        );
        expect(rollout.hold).toBeUndefined();
        expect(rollout.mergeNext.map(({ service }) => service)).toContain(SERVICE);
      });
    });

    describe("a fork on the target with a green merge in sight", () => {
      const read = (oldest: string, length = PAST_PR_PAGE) =>
        campaign((facts) => {
          merged(facts, SERVICE, { run: "success" });
          const repo = repoOf(facts);
          const merge = required(repo.pastPrs?.find((pr) => pr.head.startsWith("template-sync/")));
          repo.pastPrs = page(length, oldest, [{ ...merge, updatedAt: MERGED_AT }]);
        });

      test("a newer red merge may have fallen off the page, so the green one does not settle", async () => {
        const control = await read("2026-12-09T00:00:00.000Z");
        expect(control.fork.settle).toMatchObject({ state: "settled", how: "green" });
        expect(control.rollout.phase).toBe("done");

        const { fork, rollout } = await read("2026-12-10T08:00:00.000Z");
        expect(fork.settle).toEqual({
          state: "held",
          reason: "merge history not read",
          atLeast: true,
        });
        expect(fork.stage).toBe("Verify");
        expect(rollout.hold).toEqual([
          { service: SERVICE, reason: "merge history not read", atLeast: true },
        ]);
        expect(rollout.phase).not.toBe("done");
        expect(rollout.next).not.toBe("release");
        expect(rolloutMove(rollout).atLeast).toBe(true);
      });

      test("a page whose oldest row was updated at the campaign start does not settle it", async () => {
        const start = START();
        expect((await read(start)).fork.settle).toMatchObject({ state: "held" });
        const before = new Date(Date.parse(start) - 1).toISOString();
        expect((await read(before)).fork.settle).toMatchObject({ state: "settled" });
      });
    });

    describe("a short page from a read that did not finish", () => {
      const asRead = async (record: Partial<ReadRecord>) => {
        const collected = await campaign((facts) => {
          merged(facts, SERVICE, { run: "success" });
          const repo = repoOf(facts);
          repo.pastPrs = repo.pastPrs?.map((pr) => ({ ...pr, updatedAt: MERGED_AT }));
          const empty = {
            read: {
              source: "github-list",
              object: "",
              observedAt: "",
              completeness: { kind: "complete" as const },
            },
          };
          required(facts.github.data).lists = {
            [repo.repo]: {
              pullRequests: empty,
              issues: empty,
              closedIssues: empty,
              pastPrs: {
                read: {
                  source: "github-list",
                  object: `${repo.repo}@pastPrs`,
                  observedAt: AFTER_GRACE.toISOString(),
                  completeness: { kind: "complete" as const },
                  ...record,
                },
                data: { rows: repo.pastPrs ?? [] },
              },
            },
          };
        });
        return collected.fork;
      };

      test("a whole read proves the short page", async () => {
        expect((await asRead({})).settle).toMatchObject({ state: "settled", how: "green" });
      });

      test.each([
        ["failed", { failure: "GraphQL did not return all pastPrs nodes" }],
        ["held from an earlier sweep", { retainedFrom: "2026-12-10T09:00:00.000Z" }],
      ])("a read that %s proves nothing", async (_name, record) => {
        expect((await asRead(record)).settle).toEqual({
          state: "held",
          reason: "merge history not read",
          atLeast: true,
        });
      });
    });
  });

  test("a fork that was Current before the campaign owes nothing and does not block done", async () => {
    const { rollout } = await campaign((facts) => {
      merged(facts, SERVICE, { run: "success" });
      merged(facts, "dataset", {
        at: "2026-12-09T17:00:00.000Z",
        run: "running",
      });
    });
    const dataset = required(rollout.forks.find(({ service }) => service === "dataset"));
    expect(dataset.settle).toBeUndefined();
    expect(dataset.wave).toBeUndefined();
    expect(rollout.hold).toBeUndefined();
    expect(rollout.phase).toBe("done");
  });

  test("fourteen path-filtered merges reach done after the grace, and finished includes it", async () => {
    const fleet = async (at: Date) =>
      campaign(
        (facts) => {
          merged(facts, SERVICE, { run: "none" });
          for (const service of OTHERS) merged(facts, service, { run: "none" });
        },
        { at, route: proofs({}, () => DOCS) },
      );
    const early = await fleet(BEFORE_GRACE);
    expect(early.rollout.phase).toBe("rolling");
    expect(early.rollout.finished).toBeUndefined();

    const late = await fleet(AFTER_GRACE);
    expect(late.rollout.phase).toBe("done");
    expect(late.rollout.forks.every(({ stage }) => stage === "Current")).toBe(true);
    expect(late.rollout.finished).toBe(GRACE.toISOString());
    expect(late.rollout.mainGreen).toBeLessThan(late.rollout.merged);
  });
});

describe("the wave still to merge", () => {
  const WAVE = ["legal", "storage", "indexer"];
  const approve = (facts: Facts) => {
    for (const service of FLEET) {
      const repo = required(facts.github.data?.repos[`Azure/osdu-spi-${service}`]);
      for (const pr of repo.prs) pr.reviewDecision = "APPROVED";
    }
  };
  const wave = (facts: Facts, run: Merge["run"]) => {
    approve(facts);
    for (const service of WAVE) merged(facts, service, { run });
  };
  const read = (
    setup: (facts: Facts) => void,
    options: { pressed?: Record<string, string>; route?: ProofRoute; at?: Date } = {},
  ) =>
    collectedLiveModel(
      capturedLiveFacts(),
      options.route ?? proofs({ approved: true }, () => DEPLOYING),
      undefined,
      {
        at: options.at ?? AFTER_GRACE,
        prFiles: DEPLOYING,
        ...(options.pressed ? { pressed: options.pressed } : {}),
        setup,
      },
    );

  test("a mixed wave with an unmerged member and borrowing members holds the next merge", async () => {
    const control = await read((facts) => wave(facts, "success"));
    expect(required(control.model.rollout).mergeNext.length).toBeGreaterThan(0);

    const { model } = await read((facts) => wave(facts, "running"));
    const rollout = required(model.rollout);
    expect(rollout.borrows).toBe(true);
    expect(rollout.hold?.map(({ service }) => service).sort()).toEqual([...WAVE].sort());
    expect(rollout.mergeNext).toEqual([]);
    expect(rollout.next).toBe("wait");
  });

  test("a press the sweep has not seen land holds the next merge, and an open PR alone does not", async () => {
    const quiet = await read(approve);
    expect(required(quiet.model.rollout).hold).toBeUndefined();
    expect(required(quiet.model.rollout).mergeNext.length).toBeGreaterThan(0);

    const pressed = await read(approve, {
      pressed: { "Azure/osdu-spi-search": "2026-12-10T17:00:00.000Z" },
    });
    expect(required(pressed.model.rollout).hold).toEqual([
      { service: "search", reason: "merge not seen yet" },
    ]);
    expect(required(pressed.model.rollout).mergeNext).toEqual([]);
  });

  test("a campaign merge stays subject to settlement once the stop window has passed", async () => {
    const later = new Date(AFTER_GRACE.getTime() + 8 * 86_400_000);
    const control = await read((facts) => wave(facts, "success"), { at: later });
    expect(required(control.model.rollout).hold).toBeUndefined();
    expect(required(control.model.rollout).mergeNext.length).toBeGreaterThan(0);

    const { model } = await read((facts) => wave(facts, "failure"), { at: later });
    const rollout = required(model.rollout);
    expect(rollout.stops).toEqual([]);
    expect(rollout.hold?.map(({ reason }) => reason)).toEqual([
      "main run red",
      "main run red",
      "main run red",
    ]);
    expect(rollout.mergeNext).toEqual([]);
    expect(rollout.phase).not.toBe("done");
  });

  test("a held environment holds only when something borrows", async () => {
    const hold = (facts: Facts) => {
      approve(facts);
      const run = required(
        ["upgrade", "refresh", "smoke", "reset", "sweeper"]
          .flatMap((kind) => facts.lifecycle.data?.[kind as "upgrade"] ?? [])
          .find(() => true),
      );
      run.status = "in_progress";
      run.conclusion = undefined;
      run.updatedAt = new Date(AFTER_GRACE.getTime() - 60_000).toISOString();
    };
    const deploying = await read(hold);
    expect(required(deploying.model.rollout).held).toBeDefined();
    expect(required(deploying.model.rollout).borrows).toBe(true);
    expect(required(deploying.model.rollout).next).toBe("env");

    const docs = await collectedLiveModel(capturedLiveFacts(), proofs(), undefined, {
      at: AFTER_GRACE,
      setup: hold,
    });
    expect(required(docs.model.rollout).held).toBeDefined();
    expect(required(docs.model.rollout).borrows).toBe(false);
    expect(required(docs.model.rollout).next).not.toBe("env");
  });

  test("the move and the cells agree on what the held environment holds", async () => {
    const hold = (facts: Facts) => {
      approve(facts);
      const run = required(
        ["upgrade", "refresh", "smoke", "reset", "sweeper"]
          .flatMap((kind) => facts.lifecycle.data?.[kind as "upgrade"] ?? [])
          .find(() => true),
      );
      run.status = "in_progress";
      run.conclusion = undefined;
      run.updatedAt = new Date(AFTER_GRACE.getTime() - 60_000).toISOString();
    };
    const docs = required(
      (
        await collectedLiveModel(capturedLiveFacts(), proofs({ approved: true }), undefined, {
          at: AFTER_GRACE,
          setup: hold,
        })
      ).model.rollout,
    );
    expect(docs.next).toBe("merge");
    expect(docs.mergeNext.length).toBeGreaterThan(0);
    expect(
      docs.mergeNext.every(({ merge, borrow }) => merge.text === "next" && !borrow.merge),
    ).toBe(true);

    const deploying = required((await read(hold)).model.rollout);
    expect(deploying.next).toBe("env");
    expect(deploying.mergeNext).toEqual([]);
    expect(deploying.mergeWaits.length).toBeGreaterThan(0);
    expect(deploying.mergeWaits.every(({ merge }) => merge.text === "env")).toBe(true);
  });
});

describe("a deploying change", () => {
  const ORDER = { lanes: 5, ordering: [{ service: "search", after: ["storage", "indexer"] }] };
  const approve = (facts: Facts) => {
    for (const service of FLEET) {
      for (const pr of required(facts.github.data?.repos[`Azure/osdu-spi-${service}`]).prs) {
        pr.reviewDecision = "APPROVED";
      }
    }
  };
  const read = (setup: (facts: Facts) => void) =>
    collectedLiveModel(
      capturedLiveFacts(),
      proofs({ approved: true }, () => DEPLOYING),
      undefined,
      { at: AFTER_GRACE, prFiles: DEPLOYING, rollout: ORDER, setup },
    );

  test("caps at five lanes and plans search after storage and indexer", async () => {
    const { model } = await read(approve);
    const rollout = required(model.rollout);
    expect(rollout.borrows).toBe(true);
    expect(rollout.lanes).toMatchObject({ busy: 0, cap: 5, needed: 14 });
    expect(rollout.mergeNext).toHaveLength(5);
    expect(rollout.mergeNext.map(({ service }) => service)).not.toContain("search");
    const search = required(rollout.forks.find(({ service }) => service === "search"));
    expect(search.heldBy.sort()).toEqual(["indexer", "storage"]);
    expect(search.merge.text).toBe("held");

    const wave = (service: string) =>
      required(required(rollout.forks.find((f) => f.service === service)).wave);
    expect(wave("search").n).toBeGreaterThan(Math.max(wave("storage").n, wave("indexer").n));
    expect(wave("search").after).toMatch(/storage/);
    expect(wave("search").after).toMatch(/indexer/);
    expect(wave("storage").after).toBeUndefined();
  });

  test("search waits until storage and indexer are settled, not merely merged", async () => {
    for (const [run, heldBy] of [
      ["running", ["indexer", "storage"]],
      ["success", []],
    ] as const) {
      const { model } = await read((facts) => {
        approve(facts);
        for (const service of ["storage", "indexer"]) merged(facts, service, { run });
      });
      const search = required(
        required(model.rollout).forks.find(({ service }) => service === "search"),
      );
      expect(search.heldBy.sort()).toEqual([...heldBy]);
    }
  });

  describe("with a docs-only merge already behind one fork", () => {
    const previous = (facts: Facts) => {
      approve(facts);
      const repo = required(facts.github.data?.repos["Azure/osdu-spi-partition"]);
      const { prs, openPrs, marker } = repo;
      merged(facts, "partition", { run: "none" });
      Object.assign(repo, { prs, openPrs, marker });
    };
    const route = () => proofs({ approved: true, files: { partition: DOCS } }, () => DEPLOYING);
    const collect = (pressed?: Record<string, string>) =>
      collectedLiveModel(capturedLiveFacts(), route(), undefined, {
        at: AFTER_GRACE,
        prFiles: DEPLOYING,
        rollout: ORDER,
        ...(pressed ? { pressed } : {}),
        setup: previous,
      });

    test("the next PR is estimated on its own paths, so five lanes offer five merges", async () => {
      const rollout = required((await collect()).model.rollout);
      const partition = required(rollout.forks.find(({ service }) => service === "partition"));
      expect(partition.settle).toMatchObject({ state: "settled", how: "unvalidated" });
      expect(partition.borrow).toMatchObject({
        pr: true,
        merge: true,
        run: true,
        push: { run: false, proved: { merge: true, run: true } },
      });
      expect(rollout.lanes.cap).toBe(5);
      expect(rollout.mergeNext).toHaveLength(5);
    });

    test("a press newer than the observed merge holds, and an older one does not", async () => {
      const newer = required(
        (await collect({ "Azure/osdu-spi-partition": "2026-12-10T17:00:00.000Z" })).model.rollout,
      );
      expect(newer.hold).toEqual([{ service: "partition", reason: "merge not seen yet" }]);
      expect(newer.mergeNext).toEqual([]);

      const older = required(
        (await collect({ "Azure/osdu-spi-partition": "2026-12-10T09:00:00.000Z" })).model.rollout,
      );
      expect(older.hold).toBeUndefined();
      expect(older.mergeNext.length).toBeGreaterThan(0);
    });
  });

  test("each open PR's Validation borrows a lane, and a config-only PR does not", async () => {
    const deploying = await read(approve);
    expect(
      required(deploying.model.rollout)
        .forks.filter(({ pr }) => pr)
        .every(({ borrow }) => borrow.pr),
    ).toBe(true);

    const config = await collectedLiveModel(capturedLiveFacts(), proofs(), undefined, {
      at: AFTER_GRACE,
      prFiles: [".github/CODEOWNERS"],
    });
    const forks = required(config.model.rollout).forks.filter(({ pr }) => pr);
    expect(forks.length).toBe(14);
    expect(forks.every(({ borrow }) => !borrow.pr && borrow.proved.pr)).toBe(true);
    expect(required(config.model.rollout).borrows).toBe(false);
  });
});

describe("the releases that carry the target", () => {
  const release = (facts: Facts) => {
    for (const service of FLEET) {
      required(facts.github.data?.repos[`Azure/osdu-spi-${service}`]).release = {
        tag: "v1.2.0",
        at: "2026-12-10T12:00:00.000Z",
        url: "https://github.com/Azure/osdu-spi-legal/releases/tag/v1.2.0",
      };
    }
  };
  const collect = (spec: Proofs, previous?: TemplateRead, at = AFTER_GRACE) =>
    campaign(release, { route: proofs(spec), at, ...(previous ? { previous } : {}) });
  const releases = async (marker: Proofs["marker"], at = AFTER_GRACE) => {
    const target = required(templateBase(capturedLiveFacts())).sha;
    return (await collect({ marker: marker === "target" ? target : marker }, undefined, at))
      .rollout;
  };

  test("a tag whose marker is the target counts", async () => {
    const rollout = await releases("target");
    expect(rollout.released).toBe(17);
    expect(rollout.releasedAtLeast).toBeUndefined();
  });

  test("a tag whose marker is past the target counts", async () => {
    const head = required(capturedLiveFacts().github.data?.repos["Azure/osdu-spi"]?.head).sha;
    const rollout = await releases(head);
    expect(rollout.released).toBe(17);
    expect(rollout.releasedAtLeast).toBeUndefined();
  });

  test("a newer tag with an older marker does not count", async () => {
    const rollout = await releases("e".repeat(40));
    expect(rollout.released).toBe(0);
    expect(rollout.releasedAtLeast).toBe(true);
  });

  test("a marker GitHub answers 404 for was not read, so it counts zero and adds a plus", async () => {
    const rollout = await releases(null);
    expect(rollout.released).toBe(0);
    expect(rollout.releasedAtLeast).toBe(true);
    expect(rollout.forks.every(({ release }) => release === "unread")).toBe(true);
  });

  test("a release tag that cannot be resolved was not read, whatever the marker would say", async () => {
    const target = required(templateBase(capturedLiveFacts())).sha;
    for (const tag of [null, new Error("HTTP 502: Bad Gateway")]) {
      const { rollout } = await collect({ marker: target, tag });
      expect(rollout.released).toBe(0);
      expect(rollout.releasedAtLeast).toBe(true);
    }
  });

  test("an annotated tag is followed to its commit before the marker is read", async () => {
    const target = required(templateBase(capturedLiveFacts())).sha;
    const { rollout } = await collect({ marker: target, annotated: true });
    expect(rollout.released).toBe(17);
    expect(rollout.releasedAtLeast).toBeUndefined();
  });

  test("a deleted tag stops counting even when its publish time has not moved", async () => {
    const target = required(templateBase(capturedLiveFacts())).sha;
    const first = await collect({ marker: target });
    expect(first.rollout.released).toBe(17);

    const gone = await collect({ marker: target, tag: null }, first.templateRead);
    expect(gone.rollout.released).toBe(0);
    expect(gone.rollout.releasedAtLeast).toBe(true);
    expect(gone.rollout.forks.every(({ release }) => release === "unread")).toBe(true);
  });

  test("a tag that moved is read again at its new commit, and an unmoved one is not", async () => {
    const target = required(templateBase(capturedLiveFacts())).sha;
    const first = await collect({ marker: target });
    const moved = "9".repeat(40);
    const seen: string[] = [];
    const watching = (spec: Proofs): ProofRoute => {
      const route = proofs(spec);
      return (path) => {
        if (path.includes("/contents/.github/.template-sync-commit?ref=")) seen.push(path);
        return route(path);
      };
    };
    const again = await campaign(release, {
      route: watching({ marker: target }),
      previous: first.templateRead,
    });
    expect(again.rollout.released).toBe(17);
    expect(seen).toEqual([]);

    const newer = await campaign(release, {
      route: watching({ marker: "e".repeat(40), tag: moved }),
      previous: again.templateRead,
    });
    expect(seen).toHaveLength(17);
    expect(seen.every((path) => path.endsWith(`ref=${moved}`))).toBe(true);
    expect(newer.rollout.released).toBe(0);
  });

  test("a marker that could not be read counts zero and adds a plus", async () => {
    const rollout = await releases(new Error("HTTP 502: Bad Gateway"));
    expect(rollout.released).toBe(0);
    expect(rollout.releasedAtLeast).toBe(true);
    expect(rollout.forks.every(({ release }) => release === "unread")).toBe(true);
  });

  test("a fork with no release at all counts zero without a plus", async () => {
    const { rollout } = await campaign((facts) => {
      for (const service of FLEET) {
        delete required(facts.github.data?.repos[`Azure/osdu-spi-${service}`]).release;
      }
    });
    expect(rollout.released).toBe(0);
    expect(rollout.releasedAtLeast).toBeUndefined();
  });
});

describe("the 2026-12-10 fixture", () => {
  test("takes no lanes and offers one wave of 14", async () => {
    const { model } = await collectedLiveModel(capturedLiveFacts(), proofs());
    const rollout = required(model.rollout);
    expect(rollout.borrows).toBe(false);
    expect(rollout.lanes.waves).toBe(1);
    expect(rollout.forks.every(({ wave }) => wave === undefined)).toBe(true);
    expect(rollout.reviewNext).toHaveLength(14);
    expect(rolloutMove(rollout).status).toEqual({ n: 14, word: "to review" });
  });
});

describe("a stopped rollout recovers forward", () => {
  const repoOf = (service: string) => `Azure/osdu-spi-${service}`;
  // When the main run on a merge at MERGED_AT failed, as mainRun writes it.
  const RED_AT = new Date(MERGED_MS + 8 * 60_000).toISOString();
  const PR_FAILED_AT = "2026-12-10T10:30:00.000Z";
  const FIX_AT = "2026-12-10T11:00:00.000Z";
  const FIX_MERGED_AT = "2026-12-10T12:00:00.000Z";
  const NOW = new Date("2026-12-10T14:00:00.000Z");
  const BASE_PR = required(
    capturedLiveFacts().github.data?.repos[repoOf("partition")]?.prs.find(({ head }) =>
      head.startsWith("template-sync/"),
    ),
  );

  type Validation =
    | "green"
    | "running"
    | "rerunning"
    | "red"
    | "env"
    | "mixed"
    | "second-env"
    | "unclassified"
    | "unread";

  // A fork's open template PR, its newest Validation checks and the failed jobs the sweep read for them.
  function pr(
    facts: Facts,
    service: string,
    run: Validation,
    options: { head?: string; marker?: string; approved?: boolean; generation?: number } = {},
  ) {
    const repo = required(facts.github.data?.repos[repoOf(service)]);
    const marker = options.marker ?? required(templateBase(facts)).sha;
    const open = livePr(BASE_PR, repo.repo, service, marker);
    repo.prs = [open, ...repo.prs.filter(({ head }) => !head.startsWith("template-sync/"))];
    repo.openPrs = repo.prs.length;
    open.headMarker = marker;
    open.headSha = options.head ?? `pr-${service}`.padEnd(40, "0");
    open.reviewDecision = options.approved ? "APPROVED" : "REVIEW_REQUIRED";
    const generation = options.generation ?? 0;
    const runId = 30_000 + open.number * 10 + generation;
    const id = (k: number) => open.number * 1_000 + generation * 10 + k;
    const check = (k: number, name: string, status: string, conclusion?: string) => ({
      id: id(k),
      name,
      workflow: "Validation",
      runId,
      status,
      ...(conclusion ? { conclusion } : {}),
      ...(status === "COMPLETED" ? { completedAt: PR_FAILED_AT } : {}),
      url: `https://github.com/${repo.repo}/actions/runs/${runId}/job/${id(k)}`,
    });
    const build = check(1, "Java Build", "COMPLETED", "SUCCESS");
    const failed = check(2, "Deploy and Test", "COMPLETED", "FAILURE");
    const summary = check(3, "Validation Summary", "COMPLETED", "FAILURE");
    facts.details.data ??= {};
    const details = facts.details.data;
    const detail = (k: number, job: JobDetail) => {
      details[`${repo.repo}#${id(k)}`] = { ...job, id: id(k) };
    };
    const ENV = ["Shared environment did not answer within 20m"];
    open.checks = {
      green: [
        build,
        check(2, "Deploy and Test", "COMPLETED", "SUCCESS"),
        check(3, "Validation Summary", "COMPLETED", "SUCCESS"),
      ],
      running: [build, check(2, "Deploy and Test", "IN_PROGRESS")],
      // GitHub lists only the newest check of each job: a re-run shows its running job alone.
      rerunning: [build, check(5, "Deploy and Test", "IN_PROGRESS")],
      red: [build, failed, summary],
      env: [build, failed, summary],
      unclassified: [build, failed, summary],
      unread: [build, failed, summary],
      mixed: [build, failed, check(4, "Docker Push", "COMPLETED", "FAILURE"), summary],
      "second-env": [build, check(5, "Deploy and Test", "COMPLETED", "FAILURE"), summary],
    }[run];
    if (run === "red") detail(2, failedJob(0, [], 1, service));
    if (run === "env" || run === "mixed") detail(2, failedJob(0, ENV, 1, service));
    if (run === "mixed") {
      detail(4, {
        ...failedJob(0, [], 1, service),
        name: "Docker Push",
        failedStep: "Push",
        reason: "denied: requested access to the resource is denied",
      });
    }
    if (run === "second-env") detail(5, failedJob(0, ENV, 2, service));
    const running = (attempt: number): JobDetail => ({
      ...failedJob(0, [], attempt, service),
      status: "in_progress",
      conclusion: undefined,
      steps: [],
    });
    if (run === "running") detail(2, running(1));
    if (run === "rerunning") detail(5, running(2));
    if (run === "unclassified")
      detail(2, { ...failedJob(0, [], 1, service), failedStep: "Connect to cluster" });
    return { pr: open, failed: id(2), runId, id };
  }

  function approve(facts: Facts, ...services: string[]) {
    for (const service of services) {
      for (const open of required(facts.github.data?.repos[repoOf(service)]).prs) {
        open.reviewDecision = "APPROVED";
      }
    }
  }

  // The fork's merge at `at`, and the failed jobs of its main run when it is red.
  function mergedAt(
    facts: Facts,
    service: string,
    run: Merge["run"],
    options: { at?: string; jobs?: JobDetail[]; attempt?: number } = {},
  ) {
    merged(facts, service, { run, ...(options.at ? { at: options.at } : {}) });
    const runs = required(facts.runs.data?.[repoOf(service)]);
    const main = required(runs.main[0]);
    if (options.at) {
      main.createdAt = options.at;
      main.updatedAt = new Date(Date.parse(options.at) + 8 * 60_000).toISOString();
    }
    if (options.attempt) main.attempt = options.attempt;
    if (options.jobs) mainJobs(facts, service, options.jobs);
    return main;
  }

  interface Sweep {
    at?: Date;
    route?: ProofRoute;
    details?: (facts: Facts) => ReadRecord[];
    github?: (facts: Facts) => ReadRecord[];
    runs?: ReadRecord[];
    pressed?: Record<string, string>;
    rollout?: { lanes: number; ordering: { service: string; after: string[] }[] };
  }

  // One sweep through the collector and the model, keeping its stops for the next as the sweeper does.
  async function sweep(
    setup: (facts: Facts) => void,
    kept?: Facts["rolloutStops"],
    options: Sweep = {},
  ) {
    const facts = capturedLiveFacts();
    for (const service of FLEET) {
      const repo = required(facts.github.data?.repos[repoOf(service)]);
      repo.pastPrs = (repo.pastPrs ?? []).map((past) => ({
        ...past,
        updatedAt: past.mergedAt ?? past.createdAt,
      }));
    }
    setup(facts);
    if (kept) facts.rolloutStops = kept;
    const collected = await collectedLiveModel(
      facts,
      options.route ?? proofs({ approved: true }),
      undefined,
      {
        at: options.at ?? NOW,
        ...(options.details ? { details: options.details(facts) } : {}),
        ...(options.github ? { github: options.github(facts) } : {}),
        ...(options.runs ? { runs: options.runs } : {}),
        ...(options.pressed ? { pressed: options.pressed } : {}),
        ...(options.rollout ? { rollout: options.rollout } : {}),
      },
    );
    keepStops(collected.facts, collected.model);
    const rollout = required(collected.model.rollout);
    const at = (service: string) => required(rollout.forks.find((f) => f.service === service));
    return { ...collected, rollout, at, kept: collected.facts.rolloutStops };
  }

  // The move the card shows and what the primary press would act on name the same forks.
  function agrees({ rollout }: Pick<Awaited<ReturnType<typeof sweep>>, "rollout">) {
    const move = rolloutMove(rollout);
    const planned = {
      retarget: rollout.dispatchNext,
      merge: rollout.mergeNext,
      review: [...rollout.reviewNext, ...rollout.mergeNext],
    };
    if (rollout.next === "retarget" || rollout.next === "merge" || rollout.next === "review")
      expect(move.forks).toEqual(services(planned[rollout.next]));
    return move;
  }

  const services = (forks: readonly { service: string }[]) => forks.map(({ service }) => service);

  async function fileRepairSweep() {
    const fixture = capturedLiveFacts();
    const marker = required(templateBase(fixture)).sha;
    installFileMerge(fixture, marker, MERGED_AT);
    const repairAt = "2026-12-10T12:05:00Z";
    const initial = {
      total: 2,
      runs: [
        { ...REPAIR_RUN, created_at: "2026-12-10T11:40:00Z", updated_at: repairAt },
        { ...RED_RUN, created_at: MERGED_AT, updated_at: RED_AT },
      ],
    };
    const collected = await collectRepair(fixture, { initial, marker, at: NOW });
    const setup = (facts: Facts, repaired: boolean) => {
      for (const service of FLEET.filter((service) => !["search", "schema"].includes(service)))
        merged(facts, service);
      installFileMerge(facts, marker, MERGED_AT);
      const { mainRepair: _proof, ...original } = collected.runs;
      required(facts.runs.data)[FILE] = repaired
        ? structuredClone(collected.runs)
        : {
            ...original,
            main: original.main.filter((run) => run.id === RED_RUN.id),
          };
      const runs = required(facts.runs.data?.[FILE]);
      runs.mainRunJobs = { [RED_RUN.id]: [failedJob(1, [], 1, "file")] };
      pr(facts, "search", "green", { approved: true });
      pr(facts, "schema", "green", { approved: true });
    };
    const rollout = { lanes: 2, ordering: [{ service: "search", after: ["file"] }] };
    return {
      setup,
      repairAt,
      rollout,
      options: {
        rollout,
        route: proofs({ approved: true }, () => DEPLOYING),
        runs: collected.records,
      },
    };
  }

  test("a later main repair clears the main stop and releases the ordered merge across sweeps", async () => {
    const { setup, options, repairAt, rollout } = await fileRepairSweep();
    const before = await sweep((facts) => setup(facts, false), undefined, options);
    expect(before.kept?.[FILE]).toMatchObject({ where: "main", run: RED_RUN.id });
    expect(before.at("search").heldBy).toContain("file");
    expect(before.rollout.mergeNext).toEqual([]);
    const after = await sweep((facts) => setup(facts, true), before.kept, options);
    expect(after.at("file")).toMatchObject({
      stage: "Current",
      main: { url: REPAIR_RUN.html_url, tone: "ok" },
    });
    expect(after.at("file").settle).toMatchObject({ at: repairAt });
    expect(after.rollout.mainGreen).toBe(before.rollout.mainGreen + 1);
    expect(after.kept).toBeUndefined();
    expect(after.at("search").heldBy).toEqual([]);
    expect(after.at("search").gates).toEqual([]);
    expect(services(after.rollout.mergeNext)).toContain("search");
    expect(agrees(after).forks).toContain("search");
    const tab = (state: typeof before) =>
      templateTimeline({
        rollout: state.rollout,
        template: state.model.template,
        facts: state.facts.template.data,
        mergeReads: { model: true, order: true },
      });
    expect(tab(before).todo.rows).toContainEqual(
      expect.objectContaining({ name: "file", tone: "failed" }),
    );
    expect(tab(after).todo.rows.some((row) => row.name === "file")).toBe(false);
    expect(tab(after).todo.rows).toContainEqual(
      expect.objectContaining({
        verb: "Merge",
        members: expect.arrayContaining([expect.objectContaining({ service: "search" })]),
      }),
    );

    const context = createContext({
      fleet: fleetOf(liveServices),
      clock: { now: () => NOW },
      rollout,
    });
    const mergeHolds = (state: typeof before) =>
      required(
        projectTemplateMerges(
          state.facts,
          context,
          state.reads,
          NOW.getTime(),
          state.model,
        ).pullRequests.find(({ service }) => service === "search"),
      ).bindingHolds;
    expect(mergeHolds(before)).toContainEqual({ reason: "merges after file", unread: false });
    expect(mergeHolds(after).some(({ reason }) => reason.includes("file"))).toBe(false);

    const at = new Date(NOW.getTime() + 5 * 60_000);
    for (const failedJobsRead of [true, false]) {
      const facts = structuredClone(after.facts);
      if (!failedJobsRead) delete required(facts.runs.data?.[FILE]).mainRunJobs;
      const next = await resweep(
        { facts, reads: after.reads, cache: emptyCache() },
        { at, rollout },
      );
      expect(next.saved.facts.sweep).toMatchObject({ at: at.toISOString(), calls: 0 });
      expect(next.saved.facts.rolloutStops).toBeUndefined();
      expect(next.rollout.forks.find(({ service }) => service === "file")).toMatchObject({
        stage: "Current",
        settle: { state: "settled", run: { id: REPAIR_RUN.id } },
      });
      expect(services(next.rollout.mergeNext)).toEqual(services(after.rollout.mergeNext));
    }

    const late = await resweep(
      { facts: after.facts, reads: after.reads, cache: emptyCache() },
      { at: new Date(NOW.getTime() + 16 * 60_000), rollout },
    );
    expect(late.rollout.forks.filter(({ stage }) => stage === "Current")).toEqual([]);
    expect(late.rollout.forks.find(({ service }) => service === "file")).toMatchObject({
      stage: "Verify",
      settle: { state: "held", reason: "main runs not read" },
    });
    expect(late.rollout.mergeNext).toEqual([]);
  });

  test("a later main repair does not clear a stop on a different main run", async () => {
    const { setup, options } = await fileRepairSweep();
    const before = await sweep((facts) => setup(facts, false), undefined, options);
    const stop = { ...required(before.kept?.[FILE]), run: RED_RUN.id - 1 };
    const after = await sweep((facts) => setup(facts, true), { [FILE]: stop }, options);
    expect(after.at("file").settle).toMatchObject({
      state: "settled",
      repairedFrom: { id: RED_RUN.id },
    });
    expect(after.kept?.[FILE]).toEqual(stop);
  });

  test("a newer running push holds a repaired fork without restoring an unread stop", async () => {
    const { setup, options } = await fileRepairSweep();
    const repaired = await sweep((facts) => setup(facts, true), undefined, options);
    expect(repaired.at("file").settle?.state).toBe("settled");

    const next = await sweep(
      (facts) => {
        setup(facts, true);
        const runs = required(facts.runs.data?.[FILE]);
        runs.main.unshift({
          ...required(runs.main[0]),
          id: REPAIR_RUN.id + 1,
          sha: OTHER_SHA,
          createdAt: "2026-12-10T13:00:00Z",
          status: "in_progress",
          conclusion: undefined,
        });
        delete runs.mainRepair;
        delete runs.mainRunJobs;
      },
      repaired.kept,
      {
        ...options,
        runs: options.runs.filter(({ object }) => object === "fork-runs"),
      },
    );
    expect(next.at("file").settle).toMatchObject({ state: "red", run: { id: RED_RUN.id } });
    expect(next.kept).toBeUndefined();
    expect(next.rollout.hold).toContainEqual(
      expect.objectContaining({
        service: "file",
        reason: "newer main run running",
      }),
    );
    expect(next.rollout.mergeNext).toEqual([]);
  });

  test("a later main repair leaves an open PR stop on that same fork in place", async () => {
    const { setup, options } = await fileRepairSweep();
    const before = await sweep(
      (facts) => {
        setup(facts, false);
        pr(facts, "file", "red");
      },
      undefined,
      options,
    );
    const stop = required(before.kept?.[FILE]);
    expect(stop.where).toBe("PR");
    stop.at = "2026-12-10T09:30:00Z";
    const after = await sweep(
      (facts) => {
        setup(facts, true);
        pr(facts, "file", "red");
      },
      before.kept,
      options,
    );
    expect(after.at("file").settle).toMatchObject({ state: "settled", run: { id: REPAIR_RUN.id } });
    expect(after.kept?.[FILE]).toEqual(stop);
    expect(after.rollout.mergeNext).toEqual([]);
  });

  // One offline sweep by the real Sweeper from saved state, returning its model and what it saved.
  async function resweep(
    state: SweepState<ReturnType<typeof emptyCache>>,
    { at = NOW, rollout }: Pick<Sweep, "at" | "rollout"> = {},
  ) {
    let saved: SweepState<ReturnType<typeof emptyCache>> | undefined;
    const sweeper = new Sweeper({
      ctx: createContext({
        fleet: fleetOf(liveServices),
        clock: { now: () => at },
        ...(rollout ? { rollout } : {}),
      }),
      clock: { now: () => at },
      exec: {
        runJSON: async () => ({ ok: false, error: "offline", code: null }),
        runText: async () => ({ ok: false, error: "offline", code: null }),
      },
      persist: {
        load: async () => structuredClone(state),
        save: async (next) => {
          saved = structuredClone(next);
        },
      },
      areas: [],
      factsSchema,
      cacheSchema,
      emptyCache,
    });
    await sweeper.sweep();
    const { model } = sweeper;
    return {
      model,
      saved: required(saved),
      get rollout() {
        return required(model.rollout);
      },
      get bound() {
        return agrees({ rollout: this.rollout }).forks;
      },
    };
  }

  test("a merged fork's real red main stops the rollout: fix forward, no wave or sync", async () => {
    const control = await sweep((facts) => {
      mergedAt(facts, SERVICE, "success");
      approve(facts, "search");
    });
    expect(control.rollout.phase).not.toBe("stopped");
    expect(services(control.rollout.mergeNext)).toContain("search");

    const found = await sweep((facts) => {
      mergedAt(facts, SERVICE, "failure", { jobs: [failedJob(1)] });
      approve(facts, "search");
    });
    const { rollout } = found;
    expect(found.at(SERVICE)).toMatchObject({
      stage: "Stopped",
      stop: { where: "main", why: "real", at: RED_AT, state: "stopped" },
    });
    expect(rollout.phase).toBe("stopped");
    expect(rollout.next).toBe("stopped");
    expect(rollout.mergeNext).toEqual([]);
    expect(rollout.reviewNext).toEqual([]);
    expect(rollout.dispatchNext).toEqual([]);
    expect(found.at("search").merge.text).toBe("paused");
    const projection = rolloutProjection(rollout);
    expect(projection.status).toEqual({
      state: "stopped",
      since: RED_AT,
      started: rollout.campaignFrom ?? rollout.target.at,
      last: "legal's main run failed",
    });
    expect(rolloutMove(rollout)).toMatchObject({
      next: "stopped",
      forks: [SERVICE],
      status: { n: 1, word: "blocked" },
    });
    expect(agrees(found).forks).toEqual([SERVICE]);
    expect(found.kept?.[repoOf(SERVICE)]).toMatchObject({ where: "main", at: RED_AT });
  });

  test("a first environment failure is owed one re-run, offered once the lanes drain", async () => {
    const env = (busy: boolean) =>
      sweep((facts) => {
        mergedAt(facts, SERVICE, "failure", {
          jobs: [failedJob(1, ["Shared environment did not answer"])],
        });
        if (busy) {
          const runs = required(facts.runs.data?.[repoOf("storage")]);
          runs.template = [
            {
              ...required(runs.main[0]),
              id: 77,
              name: "Sync Template",
              status: "in_progress",
              conclusion: undefined,
            },
            ...runs.template,
          ];
        }
      });
    const busy = await env(true);
    expect(busy.rollout.phase).not.toBe("stopped");
    expect(busy.at(SERVICE).stop).toBeUndefined();
    expect(busy.rollout.envReruns).toMatchObject([{ service: SERVICE, where: "main" }]);
    expect(busy.rollout.next).not.toBe("rerun");
    expect(busy.kept).toBeUndefined();

    const drained = await env(false);
    expect(drained.rollout.next).toBe("rerun");
    expect(drained.rollout.envReruns).toMatchObject([
      { repo: repoOf(SERVICE), runId: drained.at(SERVICE).mainRun?.id },
    ]);
  });

  test("a re-run in flight is no stop: the card waits and names it", async () => {
    const found = await sweep((facts) => mergedAt(facts, SERVICE, "retry-running"));
    expect(found.rollout.phase).not.toBe("stopped");
    expect(found.at(SERVICE).rerunning).toBe(true);
    expect(found.rollout.next).toBe("wait");
    expect(rolloutMove(found.rollout).headline).toBe("Re-run in flight on legal");
  });

  test("a second environment failure stops", async () => {
    const found = await sweep((facts) =>
      mergedAt(facts, SERVICE, "failure", {
        attempt: 2,
        jobs: [failedJob(1, ["Shared environment did not answer"], 2)],
      }),
    );
    expect(found.at(SERVICE).stop).toMatchObject({
      where: "main",
      why: "environment",
      state: "stopped",
    });
    expect(found.rollout.envReruns).toEqual([]);
    expect(found.rollout.phase).toBe("stopped");
  });

  test("a PR's own Validation red stops before merge, and a known real failure wins over an annotated job", async () => {
    for (const run of ["red", "mixed"] as const) {
      const found = await sweep((facts) => pr(facts, SERVICE, run));
      expect(found.at(SERVICE)).toMatchObject({
        stage: "Stopped",
        stop: { where: "PR", why: "real", at: PR_FAILED_AT, state: "stopped" },
      });
      expect(found.rollout.envReruns).toEqual([]);
      expect(found.rollout.reviewNext).toEqual([]);
      expect(found.rollout.next).toBe("stopped");
      expect(rolloutProjection(found.rollout).status).toMatchObject({
        since: PR_FAILED_AT,
        last: "legal's Validation failed",
      });
    }
    const env = await sweep((facts) => pr(facts, SERVICE, "env"));
    expect(env.at(SERVICE).stop).toBeUndefined();
    expect(env.rollout.envReruns).toMatchObject([{ service: SERVICE, where: "PR" }]);
    const second = await sweep((facts) => pr(facts, SERVICE, "second-env"));
    expect(second.at(SERVICE).stop).toMatchObject({ where: "PR", why: "environment" });
  });

  test("failure evidence capped, retained or unclassified offers neither a re-run nor a stop", async () => {
    const unread = await sweep((facts) => pr(facts, SERVICE, "unread"));
    expect(unread.at(SERVICE)).toMatchObject({ stage: "Not read", note: "Evidence", unread: true });
    expect(unread.at(SERVICE).stop).toBeUndefined();
    expect(unread.rollout.envReruns).toEqual([]);
    expect(rolloutProjection(unread.rollout).status).toEqual({ state: "not-read" });

    let failed = 0;
    const retained = await sweep(
      (facts) => {
        failed = pr(facts, SERVICE, "env").failed;
      },
      undefined,
      {
        details: () => [
          {
            source: "github",
            object: `repos/${repoOf(SERVICE)}/actions/jobs/${failed}`,
            observedAt: NOW.toISOString(),
            completeness: { kind: "complete" },
            failure: "HTTP 502",
            retainedFrom: "2026-12-10T09:00:00.000Z",
          },
        ],
      },
    );
    expect(retained.at(SERVICE)).toMatchObject({ stage: "Not read" });
    expect(retained.rollout.envReruns).toEqual([]);

    const cut = await sweep((facts) => {
      const main = mergedAt(facts, SERVICE, "failure", { jobs: [failedJob(1)] });
      required(facts.runs.data?.[repoOf(SERVICE)]).mainJobsCut = [`${main.id}#${main.attempt}`];
    });
    expect(cut.at(SERVICE)).toMatchObject({ stage: "Not read" });
    expect(cut.at(SERVICE).stop).toBeUndefined();
    expect(cut.rollout.hold).toContainEqual({
      service: SERVICE,
      reason: "failed jobs not read",
      atLeast: true,
    });
    expect(cut.rollout.phase).not.toBe("stopped");

    // A job read before annotations were read with it is undecided, not unread.
    const unannotated = await sweep((facts) => {
      const { pr: open, failed: id } = pr(facts, SERVICE, "red");
      delete required(facts.details.data?.[`${open.repo}#${id}`]).environment;
    });
    expect(unannotated.at(SERVICE).stage).not.toBe("Not read");
    expect(unannotated.at(SERVICE).stop).toBeUndefined();
    expect(unannotated.rollout.envReruns).toEqual([]);

    const unclassified = await sweep((facts) => pr(facts, SERVICE, "unclassified"));
    expect(unclassified.at(SERVICE).stop).toBeUndefined();
    expect(unclassified.at(SERVICE).stage).toBe("Review");
    expect(unclassified.rollout.envReruns).toEqual([]);
  });

  test("a stop before merge holds through its PR's replacement and an unread job until the fix PR is green", async () => {
    const BAD = "bad-legal".padEnd(40, "0");
    const first = await sweep((facts) => pr(facts, SERVICE, "red", { head: BAD }));
    expect(first.at(SERVICE).stop?.state).toBe("stopped");

    // Without the kept stop the replacement alone reads as an ordinary PR.
    const forgetful = await sweep((facts) => pr(facts, SERVICE, "running", { generation: 1 }));
    expect(forgetful.rollout.phase).not.toBe("stopped");

    const pending = await sweep(
      (facts) => pr(facts, SERVICE, "running", { generation: 1 }),
      first.kept,
    );
    expect(pending.at(SERVICE)).toMatchObject({ stage: "Stopped", stop: { at: PR_FAILED_AT } });
    expect(pending.rollout.next).toBe("wait");

    const unread = await sweep(
      (facts) => pr(facts, SERVICE, "unread", { head: BAD }),
      pending.kept,
    );
    expect(unread.at(SERVICE).stop?.state).toBe("stopped");

    const red = await sweep((facts) => pr(facts, SERVICE, "red", { generation: 2 }), unread.kept);
    expect(red.at(SERVICE).stop).toMatchObject({ state: "stopped", at: PR_FAILED_AT });
    expect(red.rollout.next).toBe("stopped");

    // A green re-run of the same failed head is no fix.
    const rerun = await sweep((facts) => pr(facts, SERVICE, "green", { head: BAD }), first.kept);
    expect(rerun.at(SERVICE).stop?.state).toBe("stopped");
  });

  test("a fix that reaches forks becomes the target: the campaign takes its name and only the stopped forks sync", async () => {
    const before = await sweep((facts) => {
      mergedAt(facts, SERVICE, "failure", { jobs: [failedJob(1)] });
      mergedAt(facts, "storage", "success");
    });
    const found = await sweep((facts) => {
      mergedAt(facts, SERVICE, "failure", { jobs: [failedJob(1)] });
      mergedAt(facts, "storage", "success");
      landFix(facts, FIX_AT);
    }, before.kept);
    const { rollout } = found;
    expect(rollout.target).toMatchObject({ sha: "e".repeat(40), label: "v2.0.0 +9" });
    expect(before.rollout.target.label).toBe("v2.0.0 +7");
    // A newer reaching target alone does not clear the stop.
    expect(found.at(SERVICE).stop?.state).toBe("stopped");
    expect(found.at("storage").stage).toBe("Deliver");
    expect(rollout.next).toBe("retarget");
    expect(services(rollout.dispatchNext)).toEqual([SERVICE]);
    expect(agrees(found)).toMatchObject({
      headline: "Sync 1 stopped fork to v2.0.0 +9",
      forks: [SERVICE],
    });

    // A stopped fork whose sync is underway, or that already has a PR carrying the fix, is not synced again.
    const syncing = await sweep((facts) => {
      mergedAt(facts, SERVICE, "failure", { jobs: [failedJob(1)] });
      landFix(facts, FIX_AT);
      const runs = required(facts.runs.data?.[repoOf(SERVICE)]);
      runs.template = [
        {
          ...required(runs.main[0]),
          id: 78,
          name: "Sync Template",
          status: "in_progress",
          conclusion: undefined,
        },
        ...runs.template,
      ];
    }, before.kept);
    expect(syncing.rollout.dispatchNext).toEqual([]);
    expect(syncing.rollout.next).toBe("wait");
    const carrying = await sweep((facts) => {
      mergedAt(facts, SERVICE, "failure", { jobs: [failedJob(1)] });
      landFix(facts, FIX_AT);
      pr(facts, SERVICE, "running", { marker: "e".repeat(40) });
    }, before.kept);
    expect(carrying.rollout.dispatchNext).toEqual([]);
    expect(carrying.at(SERVICE).stop?.state).toBe("stopped");

    // Dispatch admission still counts lanes: with the one lane busy nothing is offered.
    const full = await sweep(
      (facts) => {
        mergedAt(facts, SERVICE, "failure", { jobs: [failedJob(1)] });
        landFix(facts, FIX_AT);
        const runs = required(facts.runs.data?.[repoOf("search")]);
        runs.template = [
          {
            ...required(runs.main[0]),
            id: 79,
            name: "Sync Template",
            status: "in_progress",
            conclusion: undefined,
          },
          ...runs.template,
        ];
      },
      before.kept,
      { rollout: { lanes: 1, ordering: [] } },
    );
    expect(full.rollout.dispatchNext).toEqual([]);
    expect(services(full.rollout.dispatchWaits)).toEqual([SERVICE]);
    expect(full.rollout.next).toBe("wait");
  });

  test("a stop after merge: its green fix PR alone is reviewed and merged, past its own red merge but not past others", async () => {
    const stopped = await sweep((facts) =>
      mergedAt(facts, SERVICE, "failure", { jobs: [failedJob(1)] }),
    );
    const fixPr = (approved: boolean, storage: Merge["run"]) => (facts: Facts) => {
      mergedAt(facts, SERVICE, "failure", { jobs: [failedJob(1)] });
      mergedAt(facts, "storage", storage, { at: FIX_MERGED_AT });
      landFix(facts, FIX_AT);
      pr(facts, SERVICE, "green", { marker: "e".repeat(40), approved });
    };
    const review = await sweep(fixPr(false, "success"), stopped.kept, { route: proofs({}) });
    expect(review.at(SERVICE).stop?.state).toBe("stopped");
    expect(review.rollout.phase).toBe("stopped");
    expect(review.rollout.next).toBe("review");
    expect(services(review.rollout.reviewNext)).toEqual([SERVICE]);
    agrees(review);

    const merge = await sweep(fixPr(true, "success"), stopped.kept);
    expect(merge.rollout.next).toBe("merge");
    expect(services(merge.rollout.mergeNext)).toEqual([SERVICE]);
    expect(merge.rollout.hold).toContainEqual({ service: SERVICE, reason: "main run red" });
    expect(agrees(merge).forks).toEqual([SERVICE]);

    const held = await sweep(fixPr(true, "running"), stopped.kept, {
      route: proofs({ approved: true }, () => DEPLOYING),
    });
    expect(held.rollout.hold?.map(({ service }) => service)).toContain("storage");
    expect(held.rollout.mergeNext).toEqual([]);
    expect(held.at(SERVICE).merge.text).toBe("held");
  });

  test("a stop before merge clears at its fix PR's green, while the recovery cohort still holds unrelated work", async () => {
    const BAD = (service: string) => `bad-${service}`.padEnd(40, "0");
    const cohort = [SERVICE, "storage"];
    const first = await sweep((facts) => {
      for (const service of cohort) pr(facts, service, "red", { head: BAD(service) });
    });
    expect(services(first.rollout.stops)).toEqual(["legal", "storage"]);
    const fixed =
      (run: Validation, generation = 1) =>
      (facts: Facts) => {
        landFix(facts, FIX_AT);
        for (const service of cohort)
          pr(facts, service, run, { marker: "e".repeat(40), generation });
      };
    const green = await sweep(fixed("green"), first.kept, { route: proofs({}) });
    for (const service of cohort) {
      expect(green.at(service).stop).toMatchObject({ state: "recovering", at: PR_FAILED_AT });
      expect(green.at(service).stage).toBe("Review");
      expect(green.kept?.[repoOf(service)]).toMatchObject({ recovering: true });
    }
    expect(green.rollout.stops).toEqual([]);
    expect(green.rollout.phase).toBe("stopped");
    expect(green.rollout.next).toBe("review");
    expect(services(green.rollout.reviewNext)).toEqual(["legal", "storage"]);
    expect(green.rollout.dispatchNext).toEqual([]);
    agrees(green);

    // Its next check run going back to pending does not reopen a cleared stop.
    const again = await sweep(fixed("running", 3), green.kept);
    expect(again.at(SERVICE).stop?.state).toBe("recovering");

    const settledFix = await sweep((facts) => {
      landFix(facts, FIX_AT);
      for (const service of cohort) mergedAt(facts, service, "success", { at: FIX_MERGED_AT });
    }, again.kept);
    expect(settledFix.at(SERVICE).stop).toBeUndefined();
    expect(settledFix.kept).toBeUndefined();
    expect(settledFix.rollout.phase).not.toBe("stopped");
    expect(settledFix.rollout.dispatchNext.length).toBeGreaterThan(0);
  });

  test("a lone fix PR from the shared marker still needs its delta proved before review", async () => {
    const first = await sweep((facts) =>
      pr(facts, SERVICE, "red", { head: "bad-legal".padEnd(40, "0") }),
    );
    const lone = await sweep(
      (facts) => {
        landFix(facts, FIX_AT);
        pr(facts, SERVICE, "green", { marker: "e".repeat(40) });
      },
      first.kept,
      { route: proofs({}) },
    );
    expect(lone.at(SERVICE).stop?.state).toBe("recovering");
    expect(lone.at(SERVICE).gateReasons).toMatchObject({
      "not read": "a singleton cannot prove a shared delta",
    });
    expect(lone.rollout.reviewNext).toEqual([]);
    expect(lone.rollout.dispatchNext).toEqual([]);
    expect(lone.rollout.next).toBe("wait");
    const fix = required(lone.at(SERVICE).pr);
    expect(rolloutMove(lone.rollout)).toMatchObject({
      next: "wait",
      headline: `Review ${SERVICE} #${fix.number} on its own on GitHub`,
      line: "Its fix PR is the only one from its marker, so no group proves its diff: review it on its own",
      count: 0,
      forks: [],
    });
  });

  test("several stopped forks recover on their own, keeping the stop's time and the wave numbers", async () => {
    const both = (facts: Facts) => {
      mergedAt(facts, SERVICE, "failure", { jobs: [failedJob(1)] });
      mergedAt(facts, "storage", "failure", {
        jobs: [failedJob(2, [], 1, "storage")],
        at: "2026-12-10T10:20:00.000Z",
      });
      mergedAt(facts, "search", "success");
    };
    const route = proofs({ approved: true }, () => DEPLOYING);
    const lanes = { rollout: { lanes: 2, ordering: [{ service: "file", after: ["schema"] }] } };
    const healthy = await sweep((facts) => mergedAt(facts, "search", "success"), undefined, {
      route,
      ...lanes,
    });
    const waves = (r: typeof healthy.rollout) =>
      ["schema", "file"].map((service) => r.forks.find((f) => f.service === service)?.wave?.n);
    expect(waves(healthy.rollout)).toEqual([2, 3]);

    const stopped = await sweep(both, undefined, { route, ...lanes });
    expect(services(stopped.rollout.stops)).toEqual(
      ["storage", SERVICE].sort((a, b) => FLEET.indexOf(a) - FLEET.indexOf(b)),
    );
    expect(rolloutProjection(stopped.rollout).status).toMatchObject({ since: RED_AT });
    expect(waves(stopped.rollout)).toEqual([2, 3]);

    const retarget = await sweep(
      (facts) => {
        both(facts);
        landFix(facts, FIX_AT);
      },
      stopped.kept,
      { route, ...lanes },
    );
    expect(services(retarget.rollout.dispatchNext).sort()).toEqual([SERVICE, "storage"].sort());
    expect(agrees(retarget).forks.sort()).toEqual([SERVICE, "storage"].sort());

    // legal's fix merge settles first; storage's fix PR is still running.
    const one = await sweep(
      (facts) => {
        both(facts);
        landFix(facts, FIX_AT);
        mergedAt(facts, SERVICE, "success", { at: FIX_MERGED_AT });
        pr(facts, "storage", "running", { marker: "e".repeat(40) });
      },
      retarget.kept,
      { route, ...lanes },
    );
    expect(one.at(SERVICE).stop).toBeUndefined();
    expect(one.at("storage").stop?.state).toBe("stopped");
    expect(one.rollout.phase).toBe("stopped");
    expect(one.rollout.dispatchNext).toEqual([]);
    expect(one.rollout.mergeNext).toEqual([]);
    expect(rolloutProjection(one.rollout).status).toMatchObject({
      since: "2026-12-10T10:28:00.000Z",
    });

    // storage's green, approved fix PR is the only merge on offer.
    const two = await sweep(
      (facts) => {
        both(facts);
        landFix(facts, FIX_AT);
        mergedAt(facts, SERVICE, "success", { at: FIX_MERGED_AT });
        pr(facts, "storage", "green", { marker: "e".repeat(40), approved: true });
      },
      one.kept,
      { route, ...lanes },
    );
    expect(services(two.rollout.mergeNext)).toEqual(["storage"]);
    expect(agrees(two).forks).toEqual(["storage"]);

    const done = await sweep(
      (facts) => {
        both(facts);
        landFix(facts, FIX_AT);
        mergedAt(facts, SERVICE, "success", { at: FIX_MERGED_AT });
        mergedAt(facts, "storage", "success", { at: "2026-12-10T12:30:00.000Z" });
      },
      two.kept,
      { route, ...lanes },
    );
    expect(done.kept).toBeUndefined();
    expect(done.rollout.phase).not.toBe("stopped");
    expect(done.rollout.dispatchNext.length).toBeGreaterThan(0);
    expect(waves(done.rollout)).toEqual([2, 3]);
  });

  test("only a PR read whole this sweep diagnoses a failure or moves a recovery", async () => {
    const retained = (facts: Facts): ReadRecord[] =>
      githubEvidence(facts).map((record) =>
        record.object === repoOf(SERVICE)
          ? { ...record, failure: "HTTP 502", retainedFrom: "2026-12-10T09:00:00.000Z" }
          : record,
      );

    const offered = await sweep((facts) => pr(facts, SERVICE, "env"));
    expect(offered.rollout.envReruns).toMatchObject([{ service: SERVICE, where: "PR" }]);
    // An annotated failure on a PR whose checks were cut short is no diagnosis.
    const cut = await sweep((facts) => {
      pr(facts, SERVICE, "env").pr.checksCut = true;
    });
    expect(cut.rollout.envReruns).toEqual([]);
    expect(cut.rollout.next).not.toBe("rerun");
    expect(cut.at(SERVICE)).toMatchObject({ stage: "Not read", unread: true });
    expect(cut.at(SERVICE).stop).toBeUndefined();

    // A red PR kept from an earlier read proves no new stop.
    const red = await sweep((facts) => pr(facts, SERVICE, "red"));
    expect(red.at(SERVICE).stop?.state).toBe("stopped");
    const old = await sweep((facts) => pr(facts, SERVICE, "red"), undefined, { github: retained });
    expect(old.at(SERVICE).stop).toBeUndefined();
    expect(old.at(SERVICE).stage).toBe("Not read");
    expect(old.kept).toBeUndefined();
    expect(old.rollout.phase).not.toBe("stopped");

    // A kept green replacement does not move a proved stop into recovery, nor is it offered.
    const BAD = "bad-legal".padEnd(40, "0");
    const first = await sweep((facts) => pr(facts, SERVICE, "red", { head: BAD }));
    const fresh = await sweep(
      (facts) => pr(facts, SERVICE, "green", { generation: 1 }),
      first.kept,
    );
    expect(fresh.at(SERVICE).stop?.state).toBe("recovering");
    const kept = await sweep(
      (facts) => pr(facts, SERVICE, "green", { generation: 1, approved: true }),
      first.kept,
      { github: retained },
    );
    expect(kept.at(SERVICE).stop).toMatchObject({ state: "stopped", at: PR_FAILED_AT });
    expect(kept.kept?.[repoOf(SERVICE)]?.recovering).toBeUndefined();
    expect(kept.rollout.reviewNext).toEqual([]);
    expect(kept.rollout.mergeNext).toEqual([]);
    expect(kept.rollout.dispatchNext).toEqual([]);
  });

  test("a PR's Validation is judged on its newest run and each job's own attempt", async () => {
    // Only the re-run's running job is listed: its own attempt names the re-run.
    const rerunning = await sweep((facts) => pr(facts, SERVICE, "rerunning"));
    expect(rerunning.at(SERVICE).rerunning).toBe(true);
    expect(rerunning.at(SERVICE).stop).toBeUndefined();
    expect(rerunning.rollout.envReruns).toEqual([]);
    expect(services(rerunning.rollout.reviewNext)).not.toContain(SERVICE);
    expect(rerunning.rollout.next).not.toBe("rerun");
    const firstRun = await sweep((facts) => pr(facts, SERVICE, "running"));
    expect(firstRun.at(SERVICE).rerunning).toBeUndefined();
    // A running job whose detail was not read this sweep proves no re-run and offers nothing.
    let running = 0;
    const unread = await sweep(
      (facts) => {
        running = pr(facts, SERVICE, "rerunning").id(5);
      },
      undefined,
      {
        details: () => [
          {
            source: "github",
            object: `repos/${repoOf(SERVICE)}/actions/jobs/${running}`,
            observedAt: NOW.toISOString(),
            completeness: { kind: "complete" },
            failure: "HTTP 502",
            retainedFrom: "2026-12-10T09:00:00.000Z",
          },
        ],
      },
    );
    expect(unread.at(SERVICE).rerunning).toBeUndefined();
    expect(unread.rollout.envReruns).toEqual([]);

    // The re-run failing again shows as one failed job on attempt 2: that is the second failure.
    const second = await sweep((facts) => pr(facts, SERVICE, "second-env"));
    expect(second.at(SERVICE).stop).toMatchObject({ where: "PR", why: "environment" });
    expect(second.rollout.envReruns).toEqual([]);

    // An older run's annotated failure beside a newer run on the same head is no re-run to offer.
    const newer = (status: string, conclusion?: string) => (facts: Facts) => {
      const { pr: open, runId } = pr(facts, SERVICE, "env");
      open.checks = [
        ...open.checks,
        {
          id: open.number * 1_000 + 90,
          name: "Java Build",
          workflow: "Validation",
          runId: runId + 5,
          status,
          ...(conclusion ? { conclusion, completedAt: "2026-12-10T10:50:00.000Z" } : {}),
          url: `https://github.com/${open.repo}/actions/runs/${runId + 5}/job/90`,
        },
      ];
    };
    for (const stale of [newer("IN_PROGRESS"), newer("COMPLETED", "SUCCESS")]) {
      const found = await sweep(stale);
      expect(found.rollout.envReruns).toEqual([]);
      expect(found.at(SERVICE).stop).toBeUndefined();
      expect(found.rollout.next).not.toBe("rerun");
    }
  });

  test("a stopped fork syncs only to a target newer than the one it failed at", async () => {
    const BAD = "bad-legal".padEnd(40, "0");
    const first = await sweep((facts) => pr(facts, SERVICE, "red", { head: BAD }));
    const base = first.rollout.target.sha;
    expect(first.kept?.[repoOf(SERVICE)]).toMatchObject({
      target: base,
      from: first.rollout.target.at,
    });

    const closed = (facts: Facts) => {
      const repo = required(facts.github.data?.repos[repoOf(SERVICE)]);
      repo.prs = repo.prs.filter(({ head }) => !head.startsWith("template-sync/"));
      repo.openPrs = repo.prs.length;
    };
    // Its red PR closed, the target unchanged: a sync would only repeat the failure.
    const gone = await sweep(closed, first.kept);
    expect(gone.at(SERVICE).stop?.state).toBe("stopped");
    expect(gone.rollout.dispatchNext).toEqual([]);
    expect(gone.rollout.next).toBe("stopped");

    const fixed = await sweep((facts) => {
      closed(facts);
      landFix(facts, FIX_AT);
    }, first.kept);
    expect(services(fixed.rollout.dispatchNext)).toEqual([SERVICE]);
    expect(fixed.rollout.target.sha).toBe("e".repeat(40));
    agrees(fixed);
  });

  test("a recovering fork whose fix a newer target supersedes syncs again, and only it", async () => {
    const BAD = "bad-legal".padEnd(40, "0");
    const NEXT = "b".repeat(40);
    const first = await sweep((facts) => pr(facts, SERVICE, "red", { head: BAD }));
    const green = await sweep((facts) => {
      landFix(facts, FIX_AT);
      pr(facts, SERVICE, "green", { marker: "e".repeat(40), generation: 1 });
    }, first.kept);
    expect(green.at(SERVICE).stop?.state).toBe("recovering");
    expect(green.kept?.[repoOf(SERVICE)]).toMatchObject({ fix: "e".repeat(40), recovering: true });
    expect(green.rollout.dispatchNext).toEqual([]);

    const later = await sweep((facts) => {
      landFix(facts, FIX_AT);
      landFix(facts, "2026-12-10T13:00:00.000Z", NEXT);
      pr(facts, SERVICE, "green", { marker: "e".repeat(40), generation: 1 });
    }, green.kept);
    expect(later.rollout.target.sha).toBe(NEXT);
    expect(later.at(SERVICE).carries).toBe(false);
    expect(later.at(SERVICE).stop?.state).toBe("recovering");
    expect(later.rollout.phase).toBe("stopped");
    expect(later.rollout.next).toBe("retarget");
    expect(services(later.rollout.dispatchNext)).toEqual([SERVICE]);
    expect(agrees(later).forks).toEqual([SERVICE]);
  });

  test("a retarget keeps the campaign's start: a merge made before it still holds the wave", async () => {
    const BEFORE_FIX = "2026-12-10T10:45:00.000Z";
    const route = proofs({ approved: true }, () => DEPLOYING);
    const setup = (storage: Merge["run"], fix: boolean) => (facts: Facts) => {
      mergedAt(facts, SERVICE, "failure", { jobs: [failedJob(1)] });
      mergedAt(facts, "storage", storage, { at: BEFORE_FIX });
      if (fix) {
        landFix(facts, FIX_AT);
        pr(facts, SERVICE, "green", { marker: "e".repeat(40), approved: true });
      }
    };
    const stopped = await sweep(setup("running", false), undefined, { route });
    expect(stopped.rollout.hold).toContainEqual({ service: "storage", reason: "main run running" });
    expect(stopped.kept?.[repoOf(SERVICE)]?.from).toBe(stopped.rollout.target.at);

    const retarget = await sweep(setup("running", true), stopped.kept, { route });
    expect(Date.parse(retarget.rollout.target.at)).toBe(Date.parse(FIX_AT));
    expect(retarget.rollout.hold).toContainEqual({
      service: "storage",
      reason: "main run running",
    });
    expect(retarget.rollout.mergeNext).toEqual([]);
    expect(retarget.at(SERVICE).merge.text).toBe("held");
    expect(retarget.kept?.[repoOf(SERVICE)]?.from).toBe(stopped.rollout.target.at);

    const settledStorage = await sweep(setup("success", true), stopped.kept, { route });
    expect(services(settledStorage.rollout.mergeNext)).toEqual([SERVICE]);
    expect(agrees(settledStorage).forks).toEqual([SERVICE]);
  });

  test("a retarget's start outlives its last stop until the merges made since it settle", async () => {
    const route = proofs({ approved: true }, () => DEPLOYING);
    const start = (facts: Facts) => {
      mergedAt(facts, SERVICE, "failure", { jobs: [failedJob(1)] });
      mergedAt(facts, "storage", "running", { at: "2026-12-10T10:45:00.000Z" });
    };
    const stopped = await sweep(start, undefined, { route });
    const retarget = await sweep(
      (facts) => {
        start(facts);
        landFix(facts, FIX_AT);
        pr(facts, SERVICE, "green", { marker: "e".repeat(40), approved: true });
      },
      stopped.kept,
      { route },
    );
    // legal's fix lands by hand on its own merge, which settles green: its last stop clears.
    const repair = await sweep(
      (facts) => {
        start(facts);
        landFix(facts, FIX_AT);
        const legal = required(facts.github.data?.repos[repoOf(SERVICE)]);
        const runs = required(facts.runs.data?.[repoOf(SERVICE)]);
        const [failed, failedRun] = [required(legal.pastPrs?.[0]), required(runs.main[0])];
        const run = mergedAt(facts, SERVICE, "success", { at: FIX_MERGED_AT });
        const sha = "f".repeat(40);
        required(legal.head).sha = sha;
        Object.assign(required(legal.pastPrs?.[0]), { number: failed.number + 1, mergeSha: sha });
        Object.assign(run, { id: run.id + 2_000, sha });
        legal.pastPrs?.splice(1, 0, failed);
        runs.main.splice(1, 0, failedRun);
        for (const service of ["search", "indexer", "schema", "file"])
          pr(facts, service, "green", { marker: "e".repeat(40), approved: true });
      },
      retarget.kept,
      { route },
    );
    const storageRunning = { service: "storage", reason: "main run running" };
    expect(repair.kept).toBeUndefined();
    expect(repair.rollout.hold).toContainEqual(storageRunning);
    expect(repair.facts.rolloutCampaign).toEqual({ from: stopped.rollout.target.at });

    // The next sweep, from the saved state alone, still holds the four merges behind storage.
    const state = { facts: repair.facts, cache: emptyCache(), reads: repair.reads };
    const next = await resweep(state);
    expect(next.rollout.hold).toContainEqual(storageRunning);
    expect(next.rollout.mergeNext).toEqual([]);
    const four = ["file", "indexer", "schema", "search"];
    expect(services(next.rollout.mergeWaits).sort()).toEqual(four);
    expect(next.rollout.next).toBe("dispatch");
    expect(next.bound).toEqual(services(next.rollout.dispatchNext));
    expect(next.bound).not.toEqual(expect.arrayContaining(["file"]));
    expect(next.saved.facts.rolloutCampaign).toEqual(repair.facts.rolloutCampaign);
    // Losing storage's runs proves nothing settled: the hold and the kept start stay.
    const lost = structuredClone(next.saved);
    delete lost.facts.runs.data?.[repoOf("storage")];
    const unread = await resweep(lost);
    expect(unread.rollout.hold).toEqual([
      { service: "storage", reason: "main runs not read", atLeast: true },
    ]);
    expect(unread.rollout.mergeNext).toEqual([]);
    expect(unread.saved.facts.rolloutCampaign).toEqual(repair.facts.rolloutCampaign);
    delete lost.facts.template.data;
    const blind = await resweep(lost);
    expect(blind.model.rollout).toBeUndefined();
    expect(blind.saved.facts.rolloutCampaign).toEqual(repair.facts.rolloutCampaign);

    // storage settles green: the four merge, and the kept start is gone for whatever comes after.
    const green = structuredClone(next.saved);
    const storageRun = required(green.facts.runs.data?.[repoOf("storage")]?.main[0]);
    Object.assign(storageRun, { status: "completed", conclusion: "success" });
    const control = await resweep(green);
    expect(control.rollout.hold).toBeUndefined();
    expect(control.rollout.next).toBe("merge");
    expect(control.bound.sort()).toEqual(four);
    expect(control.saved.facts.rolloutCampaign).toBeUndefined();
  });

  test("two stopped forks repair their own red merges together, but a press not yet seen still holds", async () => {
    const STORAGE_RED = "2026-12-10T10:20:00.000Z";
    const both = (facts: Facts) => {
      mergedAt(facts, SERVICE, "failure", { jobs: [failedJob(1)] });
      mergedAt(facts, "storage", "failure", {
        jobs: [failedJob(2, [], 1, "storage")],
        at: STORAGE_RED,
      });
    };
    const stopped = await sweep(both);
    expect(services(stopped.rollout.stops).sort()).toEqual([SERVICE, "storage"].sort());
    const fixes = (facts: Facts) => {
      both(facts);
      landFix(facts, FIX_AT);
      for (const service of [SERVICE, "storage"])
        pr(facts, service, "green", { marker: "e".repeat(40), approved: true });
    };
    const repair = await sweep(fixes, stopped.kept);
    expect(repair.rollout.next).toBe("merge");
    expect(services(repair.rollout.mergeNext).sort()).toEqual([SERVICE, "storage"].sort());
    expect(agrees(repair).forks.sort()).toEqual([SERVICE, "storage"].sort());

    // A storage press the sweep has not seen land holds both, whatever its older red merge.
    const pressed = await sweep(fixes, stopped.kept, {
      pressed: { [repoOf("storage")]: "2026-12-10T13:00:00.000Z" },
    });
    expect(pressed.rollout.hold).toContainEqual({
      service: "storage",
      reason: "merge not seen yet",
    });
    expect(pressed.rollout.mergeNext).toEqual([]);
    expect(pressed.rollout.next).not.toBe("merge");
  });

  test.each([
    ["the same run goes green", true],
    ["the same run goes green after a newer target was published", true],
    ["the rerun is running", false],
    ["the rerun is queued", false],
    ["main runs were not read", false],
    ["the green rerun was retained from an earlier read", false],
    ["main history is capped before the failed merge", false],
    ["merge history is capped before the campaign start", false],
    ["an older attempt was green but the latest is red", false],
    ["the green attempt predates the stop", false],
    ["a newer merge is still running", false],
    ["a newer merge settles green", true],
    ["the failed merge was reverted", false],
    ["an unrelated main run goes green", false],
    ["a different run on the same SHA goes green", false],
    ["the failed SHA is missing", false],
  ] as const)("retained main stop when %s: clear = %s", async (evidence, clears) => {
    const repoName = repoOf(SERVICE);
    const failed = (facts: Facts) => {
      const run = mergedAt(facts, SERVICE, "failure", { jobs: [failedJob(1)] });
      if (evidence === "the same run goes green after a newer target was published") {
        landFix(facts, FIX_AT);
      }
      return run;
    };
    const first = await sweep(failed);
    const stop = required(first.kept?.[repoName]);
    expect(stop).toMatchObject({ where: "main", at: RED_AT });
    if (evidence === "the same run goes green after a newer target was published") {
      expect(Date.parse(required(stop.from))).toBeGreaterThan(MERGED_MS);
    }

    const later = await sweep(
      (facts) => {
        const run = failed(facts);
        const runs = required(facts.runs.data?.[repoName]);
        const repo = required(facts.github.data?.repos[repoName]);
        const green = {
          ...run,
          attempt: 2,
          conclusion: "success",
          updatedAt: "2026-12-10T10:20:00.000Z",
        };
        runs.main[0] = green;
        switch (evidence) {
          case "the same run goes green": {
            repo.head = { sha: OTHER_SHA, at: green.updatedAt };
            runs.main.unshift({
              ...green,
              id: run.id + 1,
              sha: OTHER_SHA,
              createdAt: green.updatedAt,
            });
            break;
          }
          case "the same run goes green after a newer target was published":
          case "the green rerun was retained from an earlier read":
            break;
          case "the rerun is running":
          case "the rerun is queued":
            runs.main[0] = {
              ...green,
              status: evidence === "the rerun is running" ? "in_progress" : "queued",
              conclusion: undefined,
            };
            break;
          case "main runs were not read":
            delete facts.runs.data?.[repoName];
            break;
          case "main history is capped before the failed merge":
            runs.main = runs.main.filter(({ sha }) => sha !== run.sha);
            required(runs.history).main = { complete: false, from: green.updatedAt };
            break;
          case "merge history is capped before the campaign start": {
            const merge = required(repo.pastPrs?.[0]);
            repo.pastPrs = [
              { ...merge, updatedAt: MERGED_AT },
              ...Array.from({ length: PAST_PR_PAGE - 1 }, (_, i) => ({
                ...merge,
                number: merge.number + 1 + i,
                head: "other",
                mergedAt: green.updatedAt,
                updatedAt: green.updatedAt,
              })),
            ];
            break;
          }
          case "an older attempt was green but the latest is red":
            runs.main.unshift({
              ...run,
              attempt: 3,
              updatedAt: "2026-12-10T10:30:00.000Z",
            });
            break;
          case "the green attempt predates the stop":
            green.updatedAt = "2026-12-10T10:05:00.000Z";
            break;
          case "a newer merge is still running":
          case "a newer merge settles green": {
            const prior = required(repo.pastPrs?.[0]);
            const newer = mergedAt(
              facts,
              SERVICE,
              evidence === "a newer merge settles green" ? "success" : "running",
              { at: FIX_MERGED_AT },
            );
            Object.assign(newer, { id: run.id + 1, sha: OTHER_SHA });
            required(repo.head).sha = newer.sha;
            Object.assign(required(repo.pastPrs?.[0]), {
              number: prior.number + 1,
              mergeSha: newer.sha,
            });
            repo.pastPrs?.push(prior);
            runs.main.splice(1, 0, green);
            break;
          }
          case "the failed merge was reverted":
            repo.marker = required(capturedLiveFacts().github.data?.repos[repoName]).marker;
            repo.head = { sha: OTHER_SHA, at: green.updatedAt };
            break;
          case "an unrelated main run goes green":
            green.sha = OTHER_SHA;
            break;
          case "a different run on the same SHA goes green":
            green.id += 1;
            break;
          case "the failed SHA is missing":
            delete required(repo.pastPrs?.[0]).mergeSha;
            break;
        }
      },
      first.kept,
      evidence === "the green rerun was retained from an earlier read"
        ? {
            runs: [
              {
                source: repoName,
                object: "fork-runs",
                observedAt: NOW.toISOString(),
                completeness: { kind: "complete" },
                failure: "offline",
                retainedFrom: RED_AT,
              },
            ],
          }
        : {},
    );
    expect(later.at(SERVICE).stage === "Stopped").toBe(!clears);
    expect(later.kept?.[repoName]).toEqual(clears ? undefined : stop);
  });

  test("the sweeper keeps a proved stop across sweeps that lose its evidence", async () => {
    const { facts, reads } = await collectedLiveModel(
      capturedLiveFacts(),
      proofs({ approved: true }),
      undefined,
      {
        at: NOW,
        setup: (seed) => mergedAt(seed, SERVICE, "failure", { jobs: [failedJob(1)] }),
      },
    );
    const first = await resweep({ facts, cache: emptyCache(), reads });
    expect(first.saved.facts.rolloutStops?.[repoOf(SERVICE)]).toMatchObject({
      where: "main",
      why: "real",
      at: RED_AT,
    });

    const lost = first.saved;
    const runs = required(lost.facts.runs.data?.[repoOf(SERVICE)]);
    delete runs.mainRunJobs;
    const later = await resweep(lost);
    const legal = required(later.model.rollout?.forks.find((f) => f.service === SERVICE));
    expect(legal).toMatchObject({ stage: "Stopped", stop: { at: RED_AT, state: "stopped" } });
    expect(later.model.rollout?.phase).toBe("stopped");
    expect(later.saved.facts.rolloutStops?.[repoOf(SERVICE)]).toMatchObject({ at: RED_AT });
  });

  test("the held environment's length runs from when it stopped reading deployable", async () => {
    const found = await sweep(
      (facts) => {
        const run = required(
          ["upgrade", "refresh", "smoke", "reset", "sweeper"]
            .flatMap((kind) => facts.lifecycle.data?.[kind as "upgrade"] ?? [])
            .find(() => true),
        );
        run.status = "in_progress";
        run.conclusion = undefined;
        run.createdAt = "2026-12-10T13:30:00.000Z";
        run.updatedAt = new Date(NOW.getTime() - 60_000).toISOString();
      },
      undefined,
      { route: proofs({ approved: true }, () => DEPLOYING) },
    );
    expect(found.rollout.next).toBe("env");
    expect(found.rollout.heldSince).toBe("2026-12-10T13:30:00.000Z");
    expect(rolloutProjection(found.rollout).status).toMatchObject({
      state: "held",
      since: "2026-12-10T13:30:00.000Z",
    });
  });
});
