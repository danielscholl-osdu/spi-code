// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { preflight } from "./release-preflight.mjs";
import { classify } from "./smoke-evidence.mjs";

// GitHub API projection from Packaged smoke run 47958761376, attempt 1.
const sha = "f124a59f308d880848640e37ab042c0563725311";
const run = { id: 47958761376, head_sha: sha, run_attempt: 1, status: "completed" };
const checks = [
  [147115381808, "package / macos-latest / arm64"],
  [147115381856, "check / macos-latest / arm64 / as-is"],
  [147115382010, "check / macos-latest / arm64 / shifted"],
  [147115382025, "check / windows-latest / x64 / as-is"],
  [147115382089, "package / windows-latest / x64"],
  [147115382092, "check / windows-latest / x64 / shifted"],
].map(([id, name]) => ({
  id,
  name,
  run_id: run.id,
  head_sha: sha,
  status: "completed",
  conclusion: "success",
  steps: [
    {
      name: String(name).startsWith("package / ")
        ? "Build unsigned artifacts and smoke the extracted ZIP"
        : `Check (${String(name).split(" / ").at(-1)} pass)`,
      status: "completed",
      conclusion: "success",
    },
  ],
}));
type JobRow = (typeof checks)[number];
const only = checks[0] as JobRow;
/** The test jobs behind the four check jobs, as Packaged smoke names them since. */
const shards: JobRow[] = [
  ...[1, 2, 3].map((n) => `macos-latest / arm64 / as-is shifted-mac / ${n} of 3`),
  ...[1, 2, 3, 4, 5].map((n) => `windows-latest / x64 / as-is shifted / ${n} of 5`),
].map((name, i) => ({
  ...only,
  id: 3000 + i,
  name: `tests / ${name}`,
  steps: [{ name: "Run this shard of each pass", status: "completed", conclusion: "success" }],
}));
const jobs = [...checks, ...shards];

const input = { version: "0.1.0", ref: "refs/heads/main", sha };
const counted = (key: string, rows: readonly unknown[]) => ({
  total_count: rows.length,
  [key]: rows,
});
const next = (path: string) =>
  `Link: <https://api.github.com/repositories/1447209730/${path}?per_page=100&page=2>; rel="next"\r\n`;
const response = (body: unknown, headers = "") =>
  `HTTP/2.0 200 OK\n${headers}\r\n${JSON.stringify(body)}`;

function github(overrides: Record<string, () => string> = {}) {
  const endpoints: Record<string, () => string> = {
    "git/ref/heads/main": () => response({ ref: input.ref, object: { sha, type: "commit" } }),
    "actions/workflows/packaged-smoke.yml/runs": () => response(counted("workflow_runs", [run])),
    [`actions/runs/${run.id}/attempts/1/jobs`]: () => response(counted("jobs", jobs)),
    releases: () => response([]),
    tags: () => response([]),
    ...overrides,
  };
  return (file: string, args: string[]) => {
    expect(file).toBe("gh");
    expect(args[0]).toBe("api");
    expect(args).toContain("--include");
    const [path, query] = args[1]?.replace("repos/{owner}/{repo}/", "").split("?") ?? [];
    const params = new URLSearchParams(query);
    const page = params.get("page");
    const endpoint =
      endpoints[`${path}#${page}`] ??
      endpoints[`${path}@${params.get("head_sha")}`] ??
      (page === "1" || page === null ? endpoints[path ?? ""] : undefined);
    if (!endpoint) throw new Error("unexpected request");
    return endpoint();
  };
}

const jobsPath = `actions/runs/${run.id}/attempts/1/jobs`;
const runsPath = "actions/workflows/packaged-smoke.yml/runs";
const published = { id: 468519089, draft: false, prerelease: true, target_commitish: sha };
const hundredTags = () => Array.from({ length: 100 }, (_, i) => ({ name: `v0.0.${i + 1}` }));

const inheritedStep = (source: string) => ({
  name: `smoke inherited from ${source}`,
  status: "completed",
  conclusion: "success",
});
const skippedSteps = (job: JobRow) => job.steps.map((step) => ({ ...step, conclusion: "skipped" }));

/** The repository after one series of steps, shared by the cases that take them and never written to again. */
type Stage = { cwd: string; head?: string; next: Map<string, Stage>; reads: Map<string, string> };
let directory = "";
let blank: Stage;
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "spi-smoke-"));
  blank = { cwd: mkdtempSync(join(directory, "stage-")), next: new Map(), reads: new Map() };
  runGit(blank.cwd, "init", "--quiet", "-b", "main");
  runGit(blank.cwd, "config", "user.name", "Fixture");
  runGit(blank.cwd, "config", "user.email", "fixture@example.com");
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

// Background maintenance would write to a repository while it is copied.
const runGit = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "maintenance.auto=false", ...args], { cwd, encoding: "utf8" });

function copyOf({ cwd: from }: Stage) {
  const cwd = mkdtempSync(join(directory, "stage-"));
  cpSync(from, cwd, { recursive: true, preserveTimestamps: true });
  // The index records inodes, which a copy changes.
  runGit(cwd, "update-index", "-q", "--refresh");
  return cwd;
}

// Only these answers are kept: no ref, index or file can change them. They are matched whole, since a
// flag such as --format=%D reads refs. Every other read runs in the case's own copy.
const fixedReads = new Set([
  "--no-replace-objects show -s --format=%P SHA --",
  "--no-replace-objects diff --raw --no-renames --no-abbrev --no-ext-diff --ignore-submodules=none -z SHA SHA --",
]);
const isFixedRead = (args: string[]) =>
  fixedReads.has(args.map((arg) => (/^[0-9a-f]{40}$/.test(arg) ? "SHA" : arg)).join(" "));

function history() {
  let stage = blank;
  let own: string | undefined;
  const step = (args: string[], change: (cwd: string) => void) => {
    const key = JSON.stringify(args);
    let after = stage.next.get(key);
    if (!after) {
      after = { cwd: copyOf(stage), next: new Map(), reads: new Map() };
      change(after.cwd);
      stage.next.set(key, after);
    }
    stage = after;
    own = undefined;
  };
  const git = (...args: string[]) => step(["git", ...args], (cwd) => runGit(cwd, ...args));
  const read = (args: string[]) => {
    if (!isFixedRead(args)) {
      own ??= copyOf(stage);
      return runGit(own, ...args);
    }
    const key = JSON.stringify(args);
    const answer = stage.reads.get(key) ?? runGit(stage.cwd, ...args);
    stage.reads.set(key, answer);
    return answer;
  };
  const commit = (...paths: string[]) => {
    step(["commit", ...paths], (cwd) => {
      for (const path of paths) {
        const target = join(cwd, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, `change to ${path}\n`);
      }
      runGit(cwd, "add", ".");
      runGit(cwd, "commit", "--quiet", "--no-gpg-sign", "-m", paths.join(", "));
    });
    stage.head ??= runGit(stage.cwd, "rev-parse", "HEAD").trim();
    return stage.head;
  };
  const source = commit("src/app.ts");
  const attempts: Record<string, () => string> = {
    [`${runsPath}@${source}`]: () =>
      response(counted("workflow_runs", [{ ...run, head_sha: source }])),
    [jobsPath]: () =>
      response(
        counted(
          "jobs",
          jobs.map((job) => ({ ...job, head_sha: source })),
        ),
      ),
  };
  const full = (
    head: string,
    runId: number,
    listings: ((rows: JobRow[]) => unknown[])[] = [(rows) => rows],
  ) => {
    attempts[`${runsPath}@${head}`] = () =>
      response(
        counted("workflow_runs", [
          { ...run, id: runId, head_sha: head, run_attempt: listings.length },
        ]),
      );
    for (const [index, listing] of listings.entries()) {
      attempts[`actions/runs/${runId}/attempts/${index + 1}/jobs`] = () =>
        response(
          counted(
            "jobs",
            listing(
              jobs.map((job) => ({
                ...job,
                run_id: runId,
                head_sha: head,
              })),
            ),
          ),
        );
    }
  };
  const inherited = (head: string, from: string, runId: number) => {
    full(head, runId, [
      (rows) => [
        ...rows.slice(0, checks.length).map((job) => ({
          ...job,
          steps: [...skippedSteps(job), inheritedStep(from)],
        })),
        skippedTests(rows),
        { ...rows[0], id: 2000, name: "classify" },
      ],
    ]);
  };
  const execute = (head: string, overrides: Record<string, () => string> = {}) => {
    const gh = github({
      "git/ref/heads/main": () =>
        response({ ref: input.ref, object: { sha: head, type: "commit" } }),
      ...attempts,
      ...overrides,
    });
    return (file: string, args: string[]) => (file === "git" ? read(args) : gh(file, args));
  };
  return { source, commit, inherited, full, execute, git };
}

const passThrough = (rows: JobRow[]) => rows;
const failed = (rows: JobRow[]) =>
  rows.map((job, i) => (i === 0 ? { ...job, conclusion: "failure" } : job));

/** GitHub lists a skipped matrix job once, with its name not filled in. */
const skippedTests = (rows: JobRow[], conclusion = "skipped") => ({
  ...rows[0],
  id: 3000,
  name: `tests / \${{ matrix.os }} / \${{ matrix.arch }}`,
  conclusion,
  steps: [],
});

/** Listings of a run whose six jobs all passed, over tests that did not all run. */
const lastShard = shards.length - 1;
const incompleteTests: [string, (rows: JobRow[]) => JobRow[]][] = [
  ["no test shard", (rows) => rows.slice(0, checks.length)],
  ["one test shard", (rows) => rows.slice(0, checks.length + 1)],
  [
    "a platform's shards missing",
    (rows) => rows.filter(({ name }) => !/^tests.*windows/.test(String(name))),
  ],
  ["the last shard missing", (rows) => rows.slice(0, -1)],
  [
    "one shard listed twice",
    (rows) => changeShard(rows, lastShard, { name: String(shards[lastShard - 1]?.name) }),
  ],
  [
    "a shard of another split",
    (rows) =>
      changeShard(rows, lastShard, {
        name: "tests / windows-latest / x64 / as-is shifted / 5 of 6",
      }),
  ],
  [
    "shards of one pass only",
    (rows) =>
      rows.map((job) => ({ ...job, name: String(job.name).replace("as-is shifted /", "as-is /") })),
  ],
  [
    "an unknown group of tests",
    (rows) => [
      ...rows,
      {
        ...only,
        ...shards[0],
        run_id: rows[0]?.run_id ?? 0,
        head_sha: rows[0]?.head_sha ?? "",
        id: 4000,
        name: "tests / ubuntu-latest / x64 / as-is / 1 of 1",
      },
    ],
  ],
  [
    "a shard whose tests were skipped",
    (rows) => changeShard(rows, 0, { steps: skippedSteps(shards[0] as JobRow) }),
  ],
  ["a shard without a step for its tests", (rows) => changeShard(rows, 0, { steps: [] })],
  ...["failure", "cancelled", "skipped", "timed_out", "neutral"].map(
    (conclusion): [string, (rows: JobRow[]) => JobRow[]] => [
      `a shard that ended ${conclusion}`,
      (rows) => changeShard(rows, lastShard, { conclusion }),
    ],
  ),
];
function changeShard(rows: JobRow[], shard: number, change: Partial<JobRow>) {
  return rows.map((job, i) => (i === checks.length + shard ? { ...job, ...change } : job));
}

describe("Packaged smoke classification", () => {
  it.each(incompleteTests)("runs full smoke when the parent's run lists %s", (_what, listing) => {
    const repo = history();
    repo.full(repo.source, run.id, [listing]);
    const head = repo.commit("README.md");
    expect(classify(head, repo.execute(head))).toBeUndefined();
  });

  it.each([
    ["skipped", true],
    ["success", false],
    ["failure", false],
  ])("follows an inherited parent whose tests ended %s: %s", (conclusion, follows) => {
    const repo = history();
    const parent = repo.commit("docs/parent.md");
    repo.full(parent, run.id + 1, [
      (rows) => [
        ...rows.slice(0, checks.length).map((job) => ({
          ...job,
          steps: [...skippedSteps(job), inheritedStep(repo.source)],
        })),
        skippedTests(rows, conclusion),
      ],
    ]);
    const head = repo.commit("README.md");
    expect(classify(head, repo.execute(head))).toBe(follows ? repo.source : undefined);
  });

  it("inherits smoke for a docs-only commit with a green parent", () => {
    const repo = history();
    const head = repo.commit("README.md", "design/mock.html", "docs/notes/handoff.md");
    expect(classify(head, repo.execute(head))).toBe(repo.source);
  });

  it.each(["red", "missing", "unknown", "unreadable"])(
    "runs full smoke when the parent has %s smoke evidence",
    (state) => {
      const repo = history();
      const head = repo.commit("README.md");
      const overrides: Record<string, () => string> = {};
      if (state === "red") {
        overrides[jobsPath] = () =>
          response(
            counted(
              "jobs",
              jobs.map((job) => ({ ...job, head_sha: repo.source, conclusion: "failure" })),
            ),
          );
      } else {
        overrides[`${runsPath}@${repo.source}`] = () => {
          if (state === "unreadable") throw new Error("network unavailable");
          return response(
            counted(
              "workflow_runs",
              state === "missing"
                ? []
                : [
                    { ...run, id: run.id + 1, head_sha: repo.source, status: "unexpected" },
                    { ...run, head_sha: repo.source },
                  ],
            ),
          );
        };
      }
      expect(classify(head, repo.execute(head, overrides))).toBeUndefined();
    },
  );

  it.each([
    "src/other.ts",
    "docs/release-notes-limits.md",
    "docs/notes/check.mjs",
    "design/spi-code-prd.md",
    "design/spi-code-visual-design.html",
    "design/spi-code-window-layout.html",
    "docs/sdlc.md",
  ])("runs full smoke when a docs commit also changes %s", (path) => {
    const repo = history();
    const head = repo.commit("README.md", path);
    expect(classify(head, repo.execute(head))).toBeUndefined();
  });

  it("follows inherited parents back to the commit that ran full smoke", () => {
    const repo = history();
    const first = repo.commit("README.md");
    repo.inherited(first, repo.source, run.id + 1);
    const second = repo.commit("docs/guide.md");
    repo.inherited(second, first, run.id + 2);
    const head = repo.commit("design/mock.html");
    expect(classify(head, repo.execute(head))).toBe(repo.source);
  });

  it.each(["missing", "in progress"])(
    "requires full smoke when the docs parent's run is %s",
    (state) => {
      const repo = history();
      const parent = repo.commit("docs/parent.md");
      const head = repo.commit("README.md");
      const execute = repo.execute(head, {
        [`${runsPath}@${parent}`]: () =>
          response(
            counted(
              "workflow_runs",
              state === "missing"
                ? []
                : [{ ...run, id: run.id + 1, head_sha: parent, status: "in_progress" }],
            ),
          ),
      });
      expect(classify(head, execute)).toBeUndefined();
    },
  );

  it.each(["sibling", "descendant", "self", "red", "across code", "verified"])(
    "classifies a docs parent with inherited evidence marked %s",
    (state) => {
      const repo = history();
      let sibling = "";
      if (state === "sibling") {
        sibling = repo.commit("docs/sibling.md");
        repo.full(sibling, run.id + 2);
        repo.git("switch", "--detach", repo.source);
      }
      const code =
        state === "across code" || state === "verified" ? repo.commit("src/other.ts") : undefined;
      const parent = repo.commit("docs/parent.md");
      const head = repo.commit("README.md");
      if (state === "red") repo.full(repo.source, run.id, [failed]);
      if (state === "verified" && code) repo.full(code, run.id + 2);
      const sources: Record<string, string | undefined> = {
        sibling,
        descendant: head,
        self: parent,
        verified: code,
      };
      const source = sources[state] ?? repo.source;
      repo.inherited(parent, source, run.id + 1);
      expect(classify(head, repo.execute(head))).toBe(state === "verified" ? code : undefined);
    },
  );

  it("requires full smoke for code on a green inherited docs commit", () => {
    const repo = history();
    const first = repo.commit("docs/first.md");
    repo.inherited(first, repo.source, run.id + 1);
    const second = repo.commit("docs/second.md");
    repo.inherited(second, repo.source, run.id + 2);
    const head = repo.commit("src/other.ts");
    expect(classify(head, repo.execute(head))).toBeUndefined();
  });

  it.each([
    ["skipped full steps and no marker", (job: JobRow) => ({ ...job, steps: skippedSteps(job) })],
    [
      "successful full step and marker",
      (job: JobRow) => ({
        ...job,
        steps: [...job.steps, inheritedStep("b".repeat(40))],
      }),
    ],
    [
      "five full jobs and one inherited job",
      (job: JobRow) => ({
        ...job,
        steps: [...skippedSteps(job), inheritedStep("b".repeat(40))],
      }),
    ],
    [
      "non-SHA marker",
      (job: JobRow) => ({
        ...job,
        steps: [...skippedSteps(job), inheritedStep("main")],
      }),
    ],
    [
      "marker containing shell text",
      (job: JobRow) => ({
        ...job,
        steps: [...skippedSteps(job), inheritedStep("$(printf invalid)")],
      }),
    ],
    ["job from another SHA", (job: JobRow) => ({ ...job, head_sha: "b".repeat(40) })],
    ["unknown job status", (job: JobRow) => ({ ...job, status: "unexpected" })],
    ["missing steps field", ({ steps: _, ...job }: JobRow) => job],
  ] as const)("requires full smoke for an attempt with %s", (_label, change) => {
    const repo = history();
    repo.full(repo.source, run.id, [
      (rows) => rows.map((job, i) => (i === checks.length - 1 ? change(job) : job)),
    ]);
    const head = repo.commit("README.md");
    expect(classify(head, repo.execute(head))).toBeUndefined();
  });

  it("requires full smoke when inherited jobs disagree on the source SHA", () => {
    const repo = history();
    const parent = repo.commit("docs/parent.md");
    repo.full(parent, run.id + 1, [
      (rows) =>
        rows.slice(0, checks.length).map((job, i) => ({
          ...job,
          steps: [...skippedSteps(job), inheritedStep(i === 5 ? "b".repeat(40) : repo.source)],
        })),
    ]);
    const head = repo.commit("README.md");
    expect(classify(head, repo.execute(head))).toBeUndefined();
  });

  it.each([
    [
      "an extra non-classify job",
      (rows: JobRow[]) => [...rows, { ...rows[0], id: 2, name: "extra" }],
    ],
    ["fewer than six jobs", (rows: JobRow[]) => rows.slice(1)],
  ] as const)("requires full smoke for an attempt with %s", (_label, listing) => {
    const repo = history();
    repo.full(repo.source, run.id, [listing]);
    const head = repo.commit("README.md");
    expect(classify(head, repo.execute(head))).toBeUndefined();
  });

  it.each([
    [
      "workflow listing error",
      (source: string) => ({
        [`${runsPath}@${source}`]: () => {
          throw new Error("network unavailable");
        },
      }),
    ],
    [
      "jobs listing error",
      () => ({
        [jobsPath]: () => {
          throw new Error("network unavailable");
        },
      }),
    ],
    [
      "HTTP 500 with a body",
      (source: string) => ({
        [`${runsPath}@${source}`]: () =>
          response({ message: "Unavailable" }).replace("200 OK", "500 Error"),
      }),
    ],
  ] as const)("requires full smoke after a GitHub %s", (_label, overrides) => {
    const repo = history();
    const head = repo.commit("README.md");
    expect(classify(head, repo.execute(head, overrides(repo.source)))).toBeUndefined();
  });

  it.each([
    ["prior green attempt", [passThrough, failed]],
    [
      "latest green attempt",
      [(rows: JobRow[]) => rows.map((job) => ({ ...job, conclusion: "cancelled" })), passThrough],
    ],
  ] as const)("inherits smoke from a %s independently of its other attempt", (_label, listings) => {
    const repo = history();
    repo.full(repo.source, run.id, [...listings]);
    const head = repo.commit("README.md");
    expect(classify(head, repo.execute(head))).toBe(repo.source);
  });
});

// GitHub API projection from Packaged smoke run 47061951550, attempts 1 and 2.
const rerun = {
  ...run,
  id: 47061951550,
  head_sha: "7b24c6ddf94e4fa4501661e901577ea24d1a2734",
  run_attempt: 2,
  run_started_at: "2026-12-03T08:08:54Z",
};
const firstJobIds = [
  144099361948, 144099362319, 144099362351, 144099362292, 144099362259, 144099362394,
];
const secondJobIds = [
  144106007559, 144106007953, 144106083633, 144106008186, 144106008297, 144106005642,
];
const firstJobs = jobs.map((job, i) => ({
  ...job,
  id: firstJobIds[i] ?? 3000 + i,
  run_id: rerun.id,
  head_sha: rerun.head_sha,
  run_attempt: 1,
  started_at: i === 2 ? "2026-12-03T07:55:25Z" : "2026-12-03T07:55:24Z",
  conclusion: i === 5 ? "failure" : "success",
}));
const secondJobs = firstJobs.map((job, i) => ({
  ...job,
  id: secondJobIds[i] ?? 4000 + i,
  run_attempt: 2,
  started_at: i === 5 ? "2026-12-03T08:09:00Z" : job.started_at,
  conclusion: "success",
}));

function rerunGitHub(first = firstJobs, second = secondJobs) {
  return github({
    "git/ref/heads/main": () =>
      response({ ref: input.ref, object: { sha: rerun.head_sha, type: "commit" } }),
    [runsPath]: () => response(counted("workflow_runs", [rerun])),
    [`actions/runs/${rerun.id}/attempts/1/jobs`]: () => response(counted("jobs", first)),
    [`actions/runs/${rerun.id}/attempts/2/jobs`]: () => response(counted("jobs", second)),
  });
}

describe("release preflight", () => {
  it("follows inherited smoke and reports the actual packaging SHA and attempt", () => {
    const repo = history();
    const parent = repo.commit("docs/guide.md");
    repo.inherited(parent, repo.source, run.id + 1);
    const head = repo.commit("README.md");
    repo.inherited(head, parent, run.id + 2);
    expect(preflight({ ...input, sha: head }, repo.execute(head))).toEqual({
      sha: head,
      smokeSha: repo.source,
      version: input.version,
      runId: run.id,
      attempt: 1,
    });
  });

  it.each(["src/other.ts", "docs/notes/check.mjs", "docs/release-notes-limits.md"])(
    "refuses inherited smoke that crosses a commit changing %s",
    (path) => {
      const repo = history();
      repo.commit(path);
      const head = repo.commit("README.md");
      repo.inherited(head, repo.source, run.id + 1);
      expect(() => preflight({ ...input, sha: head }, repo.execute(head))).toThrow(
        /six required jobs/i,
      );
    },
  );

  it("refuses inherited smoke even when an intervening code commit was reverted", () => {
    const repo = history();
    repo.commit("src/other.ts");
    repo.git("revert", "--no-edit", "--no-gpg-sign", "HEAD");
    const head = repo.commit("README.md");
    repo.inherited(head, repo.source, run.id + 1);
    expect(() => preflight({ ...input, sha: head }, repo.execute(head))).toThrow(
      /six required jobs/i,
    );
  });

  it("refuses inherited smoke when the recorded source has no packaging attempt", () => {
    const repo = history();
    const head = repo.commit("README.md");
    repo.inherited(head, repo.source, run.id + 1);
    const execute = repo.execute(head, {
      [`${runsPath}@${repo.source}`]: () => response(counted("workflow_runs", [])),
    });
    expect(() => preflight({ ...input, sha: head }, execute)).toThrow(/six required jobs/i);
  });

  it.each(["unreadable", "inherited from a sibling"])(
    "refuses an inherited release when the source run is %s",
    (state) => {
      const repo = history();
      const head = repo.commit("README.md");
      repo.inherited(head, repo.source, run.id + 1);
      if (state === "inherited from a sibling") {
        repo.git("switch", "--detach", repo.source);
        const sibling = repo.commit("docs/sibling.md");
        repo.full(sibling, run.id + 2);
        repo.inherited(repo.source, sibling, run.id);
        expect(() => preflight({ ...input, sha: head }, repo.execute(head))).toThrow(
          /six required jobs/i,
        );
      } else {
        const execute = repo.execute(head, {
          [`${runsPath}@${repo.source}`]: () => {
            throw new Error("network unavailable");
          },
        });
        expect(() => preflight({ ...input, sha: head }, execute)).toThrow(/Packaged smoke runs/i);
      }
    },
  );

  it("pins the CI-passed head with no releases", () => {
    expect(preflight(input, github())).toEqual({
      sha,
      smokeSha: sha,
      version: "0.1.0",
      runId: run.id,
      attempt: 1,
    });
  });

  it.each([
    "v0.1.0",
    "0.1",
    "0.1.0-rc.1",
    "0.0.0",
    "0.1.0\n",
    "0.1.0\r",
    "0.1.0\nx",
    " 0.1.0",
    "0.1.0 ",
    "01.0.0",
    "01.1.0",
    "0.1.0;rm",
    "0.1.0;id",
    "$(id)",
    "`id`",
    "１.0.0",
    "0.1.0\u0000",
    "-1.0.0",
    "1e3.0.0",
    "0x1.0.0",
    "0.1.0\nsha=deadbeef",
    "0.1.0 --latest",
    "",
  ])("refuses version %j", (version) => {
    expect(() => preflight({ ...input, version }, github())).toThrow(/release version/i);
  });

  it.each([
    "refs/heads/bead/other",
    "refs/tags/main",
    "main",
    "refs/heads/main\n",
    "refs/heads/main/x",
    undefined,
  ])("refuses dispatch ref %j", (ref) => {
    expect(() => preflight({ ...input, ref }, github())).toThrow(/dispatch.*main/i);
  });

  it.each([sha.toUpperCase(), sha.slice(0, 39), `${sha}\n`, "main", undefined])(
    "refuses malformed SHA %j",
    (value) => {
      expect(() => preflight({ ...input, sha: value }, github())).toThrow(/pin a commit SHA/i);
    },
  );

  it("refuses a SHA that differs from main's head", () => {
    expect(() => preflight({ ...input, sha: "b".repeat(40) }, github())).toThrow(/head of main/i);
  });

  it.each([
    ["v0.1.0", false],
    ["v0.2.0", false],
    ["v0.2.0", true],
  ])("refuses published %s (pre-release %s)", (tag_name, prerelease) => {
    const gh = github({
      releases: () =>
        response([
          {
            id: 468519089,
            tag_name,
            name: "SPI Code",
            draft: false,
            prerelease,
            target_commitish: sha,
          },
        ]),
    });
    expect(() => preflight(input, gh)).toThrow(/newer than release/i);
  });

  it.each(["v0.1.0", "v0.2.0"])("refuses standalone tag %s", (name) => {
    expect(() => preflight(input, github({ tags: () => response([{ name }]) }))).toThrow(/Tag v/);
  });

  it("compares versions beyond Number.MAX_SAFE_INTEGER", () => {
    const gh = github({ tags: () => response([{ name: "v9007199254740993.0.0" }]) });
    expect(() => preflight({ ...input, version: "9007199254740992.0.0" }, gh)).toThrow(
      /Tag v9007199254740993\.0\.0/i,
    );
    expect(preflight({ ...input, version: "9007199254740994.0.0" }, gh).version).toBe(
      "9007199254740994.0.0",
    );
  });

  it.each(["V0.2.0", "0.2.0", "v0.2.0-beta"])(
    "ignores a standalone tag %s outside vX.Y.Z",
    (name) => {
      expect(preflight(input, github({ tags: () => response([{ name }]) })).version).toBe("0.1.0");
    },
  );

  it.each(["nightly", "v0.1.0-rc.1"])(
    "refuses an uncomparable published pre-release %s by name",
    (tag_name) => {
      const gh = github({ releases: () => response([{ ...published, tag_name }]) });
      expect(() => preflight(input, gh)).toThrow(
        `Cannot compare the version of release "${tag_name}"`,
      );
    },
  );

  it("leaves the draft question to the draft job", () => {
    const gh = github({
      releases: () => response([{ ...published, tag_name: "v9.9.9", draft: true }]),
    });
    expect(preflight(input, gh).version).toBe("0.1.0");
  });

  it("refuses a tag on the next page", () => {
    const gh = github({
      tags: () => response([{ name: "v0.0.1" }], next("tags")),
      "tags#2": () => response([{ name: "v0.2.0" }]),
    });
    expect(() => preflight(input, gh)).toThrow(/tag v0\.2\.0/i);
  });

  it.each(["v0.1.0", "v0.2.0"])("reads %s on page two after a full headerless page", (name) => {
    const gh = github({
      tags: () => response(hundredTags()),
      "tags#2": () => response([{ name }]),
    });
    expect(() => preflight(input, gh)).toThrow(`Tag ${name} already exists`);
  });

  const tagListings: [string, Record<string, () => string>][] = [
    ["page two unreadable", { tags: () => response(hundredTags()) }],
    [
      "next link skips page two",
      { tags: () => response(hundredTags(), next("tags").replace("page=2", "page=3")) },
    ],
    [
      "cursor-based next link",
      { tags: () => response(hundredTags(), next("tags").replace("page=2", "after=abc")) },
    ],
    [
      "tag appears on two pages",
      {
        tags: () => response(hundredTags(), next("tags")),
        "tags#2": () => response([{ name: "v0.0.1" }]),
      },
    ],
    ["no HTTP status line", { tags: () => "\r\n\r\n[]" }],
    ["object instead of list", { tags: () => response({ message: "Not Found" }) }],
  ];
  it.each(tagListings)("refuses a tag listing with %s", (_label, overrides) => {
    expect(() => preflight(input, github(overrides))).toThrow(/Could not read all tags/i);
  });

  it("refuses a release listing without a draft flag", () => {
    const gh = github({
      releases: () => response([{ id: published.id, tag_name: "v0.0.1", target_commitish: sha }]),
    });
    expect(() => preflight(input, gh)).toThrow(/Could not read all releases/i);
  });

  it("refuses a tag object as main's head even with the matching SHA", () => {
    const gh = github({
      "git/ref/heads/main": () => response({ ref: input.ref, object: { sha, type: "tag" } }),
    });
    expect(() => preflight(input, gh)).toThrow(/head of main/i);
  });

  it.each([
    [
      "HTTP 304",
      () =>
        response({ ref: input.ref, object: { sha, type: "commit" } }).replace(
          "200 OK",
          "304 Not Modified",
        ),
    ],
    [
      "an array of matching refs",
      () => response([{ ref: input.ref, object: { sha, type: "commit" } }]),
    ],
  ] as const)("refuses main's head returned as %s", (_label, read) => {
    expect(() => preflight(input, github({ "git/ref/heads/main": read }))).toThrow(
      /Could not read the head of main/i,
    );
  });

  it("finishes on an exactly full advertised last page", () => {
    const pageTags = (index: number) =>
      Array.from({ length: 100 }, (_, i) => ({ name: `v0.0.${index * 100 + i}` }));
    const link = next("tags").replace(
      'rel="next"',
      'rel="next", <https://api.github.com/repositories/1447209730/tags?per_page=100&page=2>; rel="last"',
    );
    const gh = github({
      tags: () => response(pageTags(0), link),
      "tags#2": () => response(pageTags(1)),
    });
    expect(preflight(input, gh).version).toBe("0.1.0");
  });

  it("refuses a listing that stops before its advertised last page", () => {
    const link =
      'Link: <https://api.github.com/repositories/1447209730/tags?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/1447209730/tags?per_page=100&page=3>; rel="last"\r\n';
    const gh = github({
      tags: () => response([{ name: "v0.0.1" }], link),
      "tags#2": () => response([{ name: "v0.0.2" }]),
    });
    expect(() => preflight(input, gh)).toThrow(/Could not read all tags/i);
  });

  it.each(jobs.map(({ name }, index) => [index, name] as const))(
    "refuses missing job %s (%s)",
    (index) => {
      const gh = github({
        [jobsPath]: () =>
          response(
            counted(
              "jobs",
              jobs.filter((_, i) => i !== index),
            ),
          ),
      });
      expect(() => preflight(input, gh)).toThrow(/six required jobs/i);
    },
  );

  it.each(["failure", "skipped", "neutral", "cancelled", "timed_out", "action_required", null])(
    "refuses a job with %s",
    (conclusion) => {
      const gh = github({
        [jobsPath]: () => response(counted("jobs", [{ ...jobs[0], conclusion }, ...jobs.slice(1)])),
      });
      expect(() => preflight(input, gh)).toThrow(/six required jobs/i);
    },
  );

  it.each([
    [
      "an extra failed job",
      [...jobs, { ...jobs[0], id: 2000, name: "extra", conclusion: "failure" }],
    ],
    ["an extra successful job", [...jobs, { ...jobs[0], id: 2000, name: "extra" }]],
    ["a duplicate job name", [{ ...jobs[1], id: 2000 }, ...jobs.slice(1)]],
    [
      "an unfinished job",
      [{ ...jobs[0], status: "in_progress", conclusion: null }, ...jobs.slice(1)],
    ],
    [
      "a different name casing",
      [{ ...jobs[0], name: String(jobs[0]?.name).toUpperCase() }, ...jobs.slice(1)],
    ],
  ] as const)("refuses an attempt listing with %s", (_label, listing) => {
    const gh = github({ [jobsPath]: () => response(counted("jobs", listing)) });
    expect(() => preflight(input, gh)).toThrow(/six required jobs/i);
  });

  it.each(incompleteTests)("refuses a run whose listing has %s", (_what, listing) => {
    const gh = github({ [jobsPath]: () => response(counted("jobs", listing(jobs))) });
    expect(() => preflight(input, gh)).toThrow(/six required jobs/i);
  });

  it.each([{ head_sha: "b".repeat(40) }, { run_id: run.id + 1 }])(
    "refuses a job from a different SHA or run (%j)",
    (change) => {
      const gh = github({
        [jobsPath]: () => response(counted("jobs", [{ ...jobs[0], ...change }, ...jobs.slice(1)])),
      });
      expect(() => preflight(input, gh)).toThrow(/Could not read all jobs for run/i);
    },
  );

  it("refuses a run still in progress", () => {
    const gh = github({
      [runsPath]: () => response(counted("workflow_runs", [{ ...run, status: "in_progress" }])),
    });
    expect(() => preflight(input, gh)).toThrow(/six required jobs/i);
  });

  it("does not combine jobs from separate runs", () => {
    const second = { ...run, id: run.id + 1 };
    const gh = github({
      [runsPath]: () => response(counted("workflow_runs", [run, second])),
      [jobsPath]: () => response(counted("jobs", jobs.slice(0, 3))),
      [`actions/runs/${second.id}/attempts/1/jobs`]: () =>
        response(
          counted(
            "jobs",
            jobs.slice(3).map((job) => ({ ...job, run_id: second.id })),
          ),
        ),
    });
    expect(() => preflight(input, gh)).toThrow(/six required jobs/i);
  });

  it.each([
    ["five carried over from the first attempt", firstJobs],
    [
      "no successes in the first attempt",
      firstJobs.map((job) => ({ ...job, conclusion: "failure" })),
    ],
  ] as const)("accepts a re-run listing six successes with %s", (_label, first) => {
    expect(preflight({ ...input, sha: rerun.head_sha }, rerunGitHub(first))).toEqual({
      version: input.version,
      sha: rerun.head_sha,
      smokeSha: rerun.head_sha,
      runId: rerun.id,
      attempt: 2,
    });
  });

  it("does not combine successes from different listings of one run", () => {
    const second = secondJobs.map((job, i) => ({
      ...job,
      conclusion: i === 0 ? "failure" : "success",
    }));
    expect(() =>
      preflight({ ...input, sha: rerun.head_sha }, rerunGitHub(firstJobs, second)),
    ).toThrow(/six required jobs/i);
  });

  it("uses an older listing with six successes independently", () => {
    const first = firstJobs.map((job) => ({ ...job, conclusion: "success" }));
    const second = secondJobs.map((job, i) => ({
      ...job,
      conclusion: i === 0 ? "failure" : "success",
    }));
    expect(preflight({ ...input, sha: rerun.head_sha }, rerunGitHub(first, second)).attempt).toBe(
      1,
    );
  });

  it.each([
    [
      "unreadable",
      () => {
        throw new Error("network unavailable");
      },
    ],
    ["unparseable", () => "HTTP/2.0 200 OK\n\r\nnot JSON"],
    ["wrong shape", () => response({ total_count: 1, workflow_runs: null })],
    ["total below returned count", () => response({ total_count: 0, workflow_runs: [run] })],
    [
      "unrelated SHA",
      () => response(counted("workflow_runs", [{ ...run, head_sha: "b".repeat(40) }])),
    ],
    ["truncated", () => response({ total_count: 2, workflow_runs: [run] })],
    ["later page fails", () => response({ total_count: 2, workflow_runs: [run] }, next(runsPath))],
  ])("refuses an %s run listing", (_label, listing) => {
    expect(() => preflight(input, github({ [runsPath]: listing }))).toThrow(/Packaged smoke runs/i);
  });

  it("reads every page of the selected attempt", () => {
    const gh = github({
      [jobsPath]: () =>
        response({ total_count: jobs.length, jobs: jobs.slice(0, 3) }, next(jobsPath)),
      [`${jobsPath}#2`]: () => response({ total_count: jobs.length, jobs: jobs.slice(3) }),
    });
    expect(preflight(input, gh).runId).toBe(run.id);
  });
});
