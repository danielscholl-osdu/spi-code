// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { fileURLToPath } from "node:url";
import type { LifecycleRun } from "@spi-code/core";
import { projectWatch, type WatchInput } from "../../src/watch/project.js";
import { appStyle, calmInput } from "./snapshot-fixture.js";

export const RESET_FIXTURES = Object.freeze([
  "running",
  "stuck",
  "unread",
  "unread-settled",
  "failed-running",
] as const);
export type ResetFixture = (typeof RESET_FIXTURES)[number];

export const resetFixturePath = (name: ResetFixture) =>
  fileURLToPath(
    new URL(`../../../../fixtures/watch/generated/reset/${name}.json`, import.meta.url),
  );

const RUN = 46_298_877_101;
const URL_BASE = "https://github.com/Azure/osdu-spi-stack/actions/runs";
/** 12 minutes before the calm morning's sweep. */
const DISPATCHED = Date.parse("2026-11-06T13:50:00Z");
const at = (seconds: number) => new Date(DISPATCHED + seconds * 1000).toISOString();

type Job = NonNullable<LifecycleRun["jobs"]>[number];
type Step = readonly [name: string, conclusion: string | undefined, from: number, to?: number];

function job(name: string, steps: readonly Step[]): Job {
  const end = steps.at(-1)?.[3];
  const open = end === undefined;
  const failed = steps.some(([, conclusion]) => conclusion === "failure");
  return {
    id: RUN + (steps[0]?.[2] ?? 0),
    attempt: 1,
    name,
    status: open ? "in_progress" : "completed",
    ...(open ? {} : { conclusion: failed ? "failure" : "success", completedAt: at(end) }),
    startedAt: at(steps[0]?.[2] ?? 0),
    url: `${URL_BASE}/${RUN}/job/${name}`,
    steps: steps.map(([step, conclusion, from, to], index) => ({
      number: index + 1,
      name: step,
      status: conclusion ? "completed" : "in_progress",
      ...(conclusion ? { conclusion } : {}),
      startedAt: at(from),
      ...(to === undefined ? {} : { completedAt: at(to) }),
    })),
  };
}

/** Environment Reset #5's jobs, in its order and with its offsets, up to the environment's deletion. */
function reset(stuck: boolean): LifecycleRun {
  return {
    id: RUN,
    kind: "reset",
    name: "Environment Reset",
    path: ".github/workflows/env-reset.yml",
    event: "workflow_dispatch",
    status: stuck ? "completed" : "in_progress",
    ...(stuck ? { conclusion: "failure" } : {}),
    createdAt: at(0),
    updatedAt: at(stuck ? 640 : 600),
    branch: "main",
    sha: "1a4730d",
    title: "Environment Reset",
    url: `${URL_BASE}/${RUN}`,
    attempt: 1,
    jobs: [
      job("declare", [["Gate on declaration presence and confirmation", "success", 5, 18]]),
      job("verify-release", [["Verify the release and wheel asset exist", "success", 21, 25]]),
      job("detect-existing-environment", [
        ["Detect existing resource group and AKS cluster", "success", 31, 46],
      ]),
      job("quiesce-and-drain", [
        ["Set maintenance", "success", 79, 82],
        ["Sweep stale pins and drain fork deploys", "success", 82, 574],
      ]),
      job("teardown", [stuck ? ["spi down", "failure", 598, 640] : ["spi down", undefined, 598]]),
    ],
  };
}

/** The last green refresh's successor, stopped after it set maintenance. */
function stoppedRefresh(green: LifecycleRun, dispatched = 0): LifecycleRun {
  const after = (seconds: number) => at(dispatched + seconds);
  const step = (name: string, conclusion: string, seconds: number) => ({
    number: seconds,
    name,
    status: "completed",
    conclusion,
    startedAt: after(seconds),
    completedAt: after(seconds),
  });
  return {
    ...green,
    id: RUN - 1,
    attempt: 1,
    url: `${URL_BASE}/${RUN - 1}`,
    status: "completed",
    conclusion: "failure",
    createdAt: after(0),
    updatedAt: after(300),
    jobs: [
      {
        id: RUN - 1,
        attempt: 1,
        name: "refresh",
        status: "completed",
        conclusion: "failure",
        startedAt: after(5),
        completedAt: after(300),
        url: `${URL_BASE}/${RUN - 1}/job/refresh`,
        steps: [
          step("Quiesce (set maintenance)", "success", 20),
          step("Wait for Flux Kustomizations to be Ready", "failure", 290),
          step("Clear maintenance", "skipped", 300),
        ],
      },
    ],
  };
}

/**
 * The calm morning with a reset deleting the environment, with a reset that failed and left
 * maintenance set, or with no reset listing read: maintenance left by a refresh, or settled.
 * The last is a reset deleting the environment after a refresh failed half an hour earlier.
 */
export function resetInput(name: ResetFixture): WatchInput {
  const input = calmInput();
  const lifecycle = input.facts.lifecycle.data;
  const green = lifecycle?.refresh.find(({ conclusion, jobs }) => conclusion === "success" && jobs);
  if (!lifecycle || !green) throw new Error("The calm morning must carry a green refresh");
  if (name === "unread" || name === "unread-settled") {
    delete lifecycle.reset;
    if (name === "unread") lifecycle.refresh = [stoppedRefresh(green), ...lifecycle.refresh];
  } else if (name === "failed-running") {
    lifecycle.refresh = [stoppedRefresh(green, -1800), ...lifecycle.refresh];
    lifecycle.reset = [reset(false)];
  } else lifecycle.reset = [reset(name === "stuck")];
  return input;
}

export const resetSnapshot = (name: ResetFixture) =>
  projectWatch(appStyle(resetInput(name), "America/Chicago"));
