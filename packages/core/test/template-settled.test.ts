// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { rolloutMove, rolloutProjection } from "../src/brief/rollout.js";
import { PAST_PR_PAGE } from "../src/config.js";
import type { ReadRecord } from "../src/evidence/index.js";
import type { Facts, ForkRuns, PastPrFact, RunFact } from "../src/facts.js";
import {
  forkBorrow,
  mergeBorrows,
  parseValidation,
  prBorrows,
  pushStartsRun,
} from "../src/model/borrow.js";
import { PATH_FILTER_GRACE_MS, settleMerge } from "../src/model/settled.js";
import { templateReads } from "../src/readings/engineering.js";
import {
  capturedLiveFacts,
  collectedLiveModel,
  FLEET,
  forkMergeSha,
  LIVE_NOW,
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
    expect(
      settle({
        runs: runs([], { from: "2026-12-10T11:00:00.000Z", complete: false }),
        borrow: filtered,
      }),
    ).toEqual({ state: "held", reason: "main run history capped", atLeast: true });
  });

  test("a history that reaches back past the merge proves a run absent", () => {
    expect(
      settle({
        runs: runs([], { from: "2026-12-10T09:00:00.000Z", complete: false }),
        borrow: filtered,
      }),
    ).toMatchObject({ state: "settled", how: "unvalidated" });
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
    expect(rolloutProjection(absent.rollout).lanes).toBeUndefined();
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
    expect(rolloutMove(rollout).headline).toContain(SERVICE);
    expect(
      rolloutProjection(rollout).rows.find(({ service }) => service === SERVICE)?.mainRun,
    ).toBe("not-read");
  });

  test("a run in flight or retried keeps the fork Verifying", async () => {
    for (const run of ["running", "retry-running"] as const) {
      const { fork, rollout } = await campaign((facts) => merged(facts, SERVICE, { run }), {
        route: proofs({}, () => DEPLOYING),
      });
      expect(fork.settle).toMatchObject({ state: "pending", why: "running" });
      expect(fork.stage).toBe("Verify");
      expect(rollout.next).toBe("wait");
      expect(
        rolloutProjection(rollout).rows.find(({ service }) => service === SERVICE)?.mainRun,
      ).toBe("running");
    }
    const retried = await campaign((facts) => merged(facts, SERVICE, { run: "retry-success" }));
    expect(retried.fork.settle).toMatchObject({ state: "settled", how: "green" });
  });

  test("a red main run on the merge stops the rollout", async () => {
    const { rollout, fork } = await campaign((facts) => merged(facts, SERVICE, { run: "failure" }));
    expect(fork.settle).toMatchObject({ state: "red" });
    expect(fork.stage).toBe("Stopped");
    expect(rollout.phase).toBe("stopped");
    expect(
      rolloutProjection(rollout).rows.find(({ service }) => service === SERVICE)?.mainRun,
    ).toBe("red");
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

    const capped = await campaign((facts) =>
      merged(facts, SERVICE, {
        run: "none",
        history: { from: "2026-12-10T12:00:00.000Z", complete: false },
      }),
    );
    expect(capped.fork.settle).toEqual({
      state: "held",
      reason: "main run history capped",
      atLeast: true,
    });
    expect(rolloutMove(capped.rollout).headline).toContain(SERVICE);
    const projection = rolloutProjection(capped.rollout);
    expect(projection.move.atLeast).toBe(true);
    expect(projection.move.status).toMatchObject({ atLeast: true });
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
      expect(rolloutProjection(rollout).move.atLeast).toBe(true);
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
        expect(rolloutProjection(rollout).move.atLeast).toBe(true);
        expect(
          rolloutProjection(rollout).rows?.find(({ service }) => service === SERVICE)?.mainRun,
        ).toBeUndefined();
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
        expect(rolloutProjection(rollout).move.atLeast).toBe(true);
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
    expect(rollout.hold).toBeUndefined();
    expect(rollout.phase).toBe("done");
    expect(
      rolloutProjection(rollout).rows.find(({ service }) => service === "dataset")?.wave,
    ).toBeUndefined();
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
    expect(rollout.lanes).toMatchObject({ cap: 5, needed: 14 });
    expect(rollout.mergeNext).toHaveLength(5);
    expect(rollout.mergeNext.map(({ service }) => service)).not.toContain("search");
    const search = required(rollout.forks.find(({ service }) => service === "search"));
    expect(search.heldBy.sort()).toEqual(["indexer", "storage"]);
    expect(search.merge.text).toBe("held");

    const projection = rolloutProjection(rollout);
    expect(projection.lanes).toEqual({ borrows: true, busy: 0, cap: 5 });
    const waves = new Map(projection.rows.map(({ service, wave }) => [service, wave]));
    const storage = required(waves.get("storage"));
    const indexer = required(waves.get("indexer"));
    const later = required(waves.get("search"));
    expect(later.n).toBeGreaterThan(Math.max(storage.n, indexer.n));
    expect(later.after).toMatch(/storage/);
    expect(later.after).toMatch(/indexer/);
    expect(storage.after).toBeUndefined();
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
    expect(rollout.reviewNext).toHaveLength(14);
    expect(rolloutMove(rollout).status).toEqual({ n: 14, word: "to do" });
    const projection = rolloutProjection(rollout);
    expect(projection.lanes).toMatchObject({ borrows: false });
    expect(projection.rows.every(({ wave }) => wave === undefined)).toBe(true);
  });
});
