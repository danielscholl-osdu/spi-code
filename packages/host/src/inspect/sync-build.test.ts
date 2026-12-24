// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { JobDetail, RunFact } from "@spi-code/core";
import { describe, expect, it } from "vitest";
import { fixtureInput } from "../../test/watch/snapshot-fixture.js";
import { latestSweep } from "../threads/context/sweep.js";
import { spiReadTools } from "../tools/spi-reads.js";
import { projectWatch, type WatchInput } from "../watch/project.js";

const RUN = 990_041;
const REASON = "Could not find artifact com.example:build-rules:jar:1.0.0";
const PATH = `actions/runs/${RUN}/attempts/2/jobs?per_page=100&page=1`;

/** A fork whose sync PR fails the Sync Build an older run posted, read through spi_inspect. */
async function inspected(
  job: Partial<JobDetail> | undefined,
  change?: (run: RunFact) => void,
  first: JobDetail[] = [],
) {
  const input: WatchInput = structuredClone({ ...fixtureInput(), context: undefined }) as never;
  Object.assign(input, { context: fixtureInput().context });
  const fork = input.context.fleet.forks.find(({ id }) => id === "legal");
  const runs = fork && input.facts.runs.data?.[fork.repo];
  const github = fork && input.facts.github.data?.repos[fork.repo];
  if (!fork || !runs || !github) throw new Error("the fixture has legal");
  // The recorded sweep is older than the fleet area, which would read as a gap of its own.
  Object.assign(input, { reads: { ...input.reads, fleet: input.reads.github } });
  const url = `https://github.com/${fork.repo}`;
  const at = "2026-11-05T00:06:00.000Z";
  const run: RunFact = {
    id: RUN,
    name: "Sync Upstream",
    path: ".github/workflows/sync.yml",
    event: "schedule",
    status: "completed",
    conclusion: "failure",
    createdAt: "2026-11-05T00:04:00.000Z",
    updatedAt: at,
    branch: "main",
    sha: "b".repeat(40),
    title: "Sync Upstream",
    url: `${url}/actions/runs/${RUN}`,
    attempt: 2,
  };
  change?.(run);
  runs.syncBuildRuns = [run];
  const jobUrl = `${run.url}/job/83`;
  if (job)
    runs.syncRunJobs = {
      [`${RUN}#2`]: [
        ...first,
        {
          id: 83,
          name: "Sync Build",
          status: "completed",
          conclusion: "failure",
          url: jobUrl,
          steps: [],
          failedStep: "Build",
          ...job,
        },
      ],
    };
  github.prs = [
    {
      repo: fork.repo,
      number: 126,
      title: "Sync with upstream",
      url: `${url}/pull/126`,
      createdAt: run.createdAt,
      updatedAt: at,
      draft: false,
      head: "sync/upstream-20261105",
      base: "fork_upstream",
      headSha: "a".repeat(40),
      labels: [],
      checks: [
        {
          id: RUN,
          name: "Sync Build",
          posted: true,
          runId: RUN,
          status: "COMPLETED",
          conclusion: "FAILURE",
          url: run.url,
          description: "Generated upstream tree failed to build",
        },
      ],
    },
  ];
  const record = (object: string, failure?: string) => ({
    source: "github",
    object: `repos/${fork.repo}/${object}`,
    observedAt: at,
    completeness: { kind: "complete" as const },
    ...(failure ? { failure } : {}),
  });
  const log = record("actions/jobs/83/logs", job?.log === "failed" ? "HTTP 404" : undefined);
  const reads = { runs: [record(PATH), log, record("actions/jobs/84/logs")] };
  const { facts, context, appData } = input;
  const tools = spiReadTools(
    latestSweep(() => ({ view: projectWatch(input), facts, releases: undefined, reads }), {
      ctx: context,
      appData,
    }),
    { value: (value) => value },
  );
  const tool = tools.find(({ name }) => name === "spi_inspect")?.tool;
  const ask = async (id: string) =>
    JSON.parse(String(await tool?.handler?.({ id }, { toolCallId: "1" } as never)));
  return {
    run: await ask(`run:${RUN}`),
    pr: await ask("gate1:legal"),
    station: await ask("station:legal:sync"),
    jobUrl,
    reads: reads.runs.slice(0, job ? 2 : 1),
  };
}

describe("the run behind a failed Sync Build status", () => {
  it("answers with its job, step, reason, next step and reads", async () => {
    const { run, pr, station, jobUrl, reads } = await inspected({ log: "read", reason: REASON });
    expect(run.item).toMatchObject({
      class: "BUILD",
      cause: `Sync Upstream #${RUN} on Azure/osdu-spi-legal failed at Sync Build › Build: ${REASON}`,
      next: "Open the failed job (Sync Build › Build); the reason is in the cause above.",
      why: expect.stringContaining("attempt 2"),
      evidence: reads,
      notRead: [],
    });
    expect(run.item.related).toEqual(
      expect.arrayContaining([
        { text: "Sync Build › Build", state: "Failed job", url: jobUrl },
        expect.objectContaining({ inspect: "gate1:legal" }),
      ]),
    );
    expect(pr.item).toMatchObject({ cause: `${REASON}.`, notRead: [] });
    expect(station.item.why).toBe(`Sync Build › Build: ${REASON}`);
    for (const { read, notRead } of [run, pr, station]) {
      expect(read).toBe("read");
      expect(notRead).toBeUndefined();
    }
  });

  it.each([
    ["log", { log: "failed" } as const, "Open the failed job (Sync Build › Build); no reason was"],
    ["job", undefined, "Open the failed check on GitHub; "],
  ])("never says read when its %s was not", async (_case, job, next) => {
    const { run, pr, station, reads } = await inspected(job);
    expect(run.item.next).toContain(next);
    expect(pr.item.next).toContain(next);
    expect(run.item.evidence).toEqual(reads);
    expect(JSON.stringify([run, pr])).not.toContain("the reason is in the cause above");
    for (const answer of [run, pr, station]) {
      expect(answer.read).toBe("partly read");
      expect(answer.notRead).toEqual(["failed job log"]);
      expect(answer.item.notRead).toEqual(["failed job log"]);
    }
  });

  it.each([
    ["still running", { status: "in_progress", conclusion: undefined }],
    ["passed on a re-run", { status: "completed", conclusion: "success" }],
  ])("takes nothing from the PR's old status once the run is %s", async (_case, change) => {
    const { run, pr, station } = await inspected(undefined, (fact) => Object.assign(fact, change));
    expect(run.item).toMatchObject({ class: "READY", next: "" });
    expect(JSON.stringify(run)).not.toContain("fails Sync Build");
    expect(run.item.related.some(({ inspect }: { inspect?: string }) => inspect)).toBe(false);
    for (const { notRead } of [pr, station]) expect(notRead).toEqual(["failed job log"]);
  });

  it("keeps Sync Build's gap when another failed job was read", async () => {
    const preparation: JobDetail = {
      id: 82,
      name: "Preparation",
      status: "completed",
      conclusion: "failure",
      url: "https://github.com/Azure/osdu-spi-legal/actions/runs/990041/job/82",
      steps: [],
      failedStep: "Prepare",
      log: "read",
      reason: "Preparation failed",
    };
    const { run, pr, station } = await inspected({ log: "failed" }, undefined, [preparation]);
    expect(run.item.cause).toMatch(/failed at Sync Build › Build$/);
    for (const { read, notRead } of [run, pr, station]) {
      expect(read).toBe("partly read");
      expect(notRead).toEqual(["failed job log"]);
    }
  });

  it("does not take an annotation for its log", async () => {
    const { run, pr, station } = await inspected({ reason: "Missing artifact" });
    expect(run.item.cause).toMatch(/: Missing artifact$/);
    for (const { read, notRead } of [run, pr, station]) {
      expect(read).toBe("partly read");
      expect(notRead).toEqual(["failed job log"]);
    }
  });
});
