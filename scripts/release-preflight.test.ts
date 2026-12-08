// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import { preflight } from "./release-preflight.mjs";

// GitHub API projection from Packaged smoke run 47958761376, attempt 1.
const sha = "f124a59f308d880848640e37ab042c0563725311";
const run = { id: 47958761376, head_sha: sha, run_attempt: 1, status: "completed" };
const jobs = [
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
}));

const input = { version: "0.1.0", ref: "refs/heads/main", sha };
const counted = <T>(key: string, rows: T[]) => ({ total_count: rows.length, [key]: rows });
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
    const page = new URLSearchParams(query).get("page");
    const endpoint =
      endpoints[`${path}#${page}`] ?? (page === "2" ? undefined : endpoints[path ?? ""]);
    if (!endpoint) throw new Error("unexpected request");
    return endpoint();
  };
}

const jobsPath = `actions/runs/${run.id}/attempts/1/jobs`;
const runsPath = "actions/workflows/packaged-smoke.yml/runs";

describe("release preflight", () => {
  it("pins the CI-passed head with no releases", () => {
    expect(preflight(input, github())).toEqual({
      sha,
      version: "0.1.0",
      runId: run.id,
      attempt: 1,
    });
  });

  it.each(["v0.1.0", "0.1", "0.1.0-rc.1", "0.0.0"])("refuses version %s", (version) => {
    expect(() => preflight({ ...input, version }, github())).toThrow(/release version/i);
  });

  it("refuses a dispatch from another ref", () => {
    expect(() => preflight({ ...input, ref: "refs/heads/bead/other" }, github())).toThrow(
      /dispatch.*main/i,
    );
  });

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
    expect(() => preflight(input, github({ tags: () => response([{ name }]) }))).toThrow(/tag/i);
  });

  it("refuses a tag on the next page", () => {
    const gh = github({
      tags: () => response([{ name: "v0.0.1" }], next("tags")),
      "tags#2": () => response([{ name: "v0.2.0" }]),
    });
    expect(() => preflight(input, gh)).toThrow(/tag v0\.2\.0/i);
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
      expect(() => preflight(input, gh)).toThrow(/six jobs/i);
    },
  );

  it.each(["failure", "skipped", "neutral", "cancelled"])("refuses a job with %s", (conclusion) => {
    const gh = github({
      [jobsPath]: () => response(counted("jobs", [{ ...jobs[0], conclusion }, ...jobs.slice(1)])),
    });
    expect(() => preflight(input, gh)).toThrow(/six jobs/i);
  });

  it("refuses a run still in progress", () => {
    const gh = github({
      [runsPath]: () => response(counted("workflow_runs", [{ ...run, status: "in_progress" }])),
    });
    expect(() => preflight(input, gh)).toThrow(/six jobs/i);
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
    expect(() => preflight(input, gh)).toThrow(/six jobs/i);
  });

  it("does not combine jobs from different attempts of one run", () => {
    const gh = github({
      [runsPath]: () => response(counted("workflow_runs", [{ ...run, run_attempt: 2 }])),
      [jobsPath]: () => response(counted("jobs", jobs.slice(0, 3))),
      [`actions/runs/${run.id}/attempts/2/jobs`]: () => response(counted("jobs", jobs.slice(3))),
    });
    expect(() => preflight(input, gh)).toThrow(/six jobs/i);
  });

  it("uses a complete older attempt independently", () => {
    const gh = github({
      [runsPath]: () => response(counted("workflow_runs", [{ ...run, run_attempt: 2 }])),
      [`actions/runs/${run.id}/attempts/2/jobs`]: () => response(counted("jobs", jobs.slice(3))),
    });
    expect(preflight(input, gh).attempt).toBe(1);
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
    ["truncated", () => response({ total_count: 2, workflow_runs: [run] })],
    ["later page fails", () => response({ total_count: 2, workflow_runs: [run] }, next(runsPath))],
  ])("refuses an %s run listing", (_label, listing) => {
    expect(() => preflight(input, github({ [runsPath]: listing }))).toThrow(/Packaged smoke runs/i);
  });

  it("reads every page of the selected attempt", () => {
    const gh = github({
      [jobsPath]: () => response({ total_count: 6, jobs: jobs.slice(0, 3) }, next(jobsPath)),
      [`${jobsPath}#2`]: () => response({ total_count: 6, jobs: jobs.slice(3) }),
    });
    expect(preflight(input, gh).runId).toBe(run.id);
  });
});
