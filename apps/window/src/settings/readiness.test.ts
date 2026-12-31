// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { SetupState } from "@spi-code/contracts";
import { describe, expect, it } from "vitest";
import {
  needsOperator,
  type ReadinessInput,
  type RowTone,
  readinessCount,
  readinessDot,
  readinessRows,
  rowStatus,
  type Tool,
} from "./readiness.js";

const ready = (tool: Tool["tool"]): Tool => ({ tool, state: "ready", action: null });
const input = (tools: Tool[], signin: Partial<ReadinessInput> = {}): ReadinessInput => ({
  setup: {
    tools,
    watchReady: false,
    disabledReason: "Watch needs gh",
  } satisfies SetupState,
  signin: {},
  signinOutcome: {},
  signinRequest: {},
  ...signin,
});
const copilotOut: Tool = { tool: "copilot", state: "signed-out", action: "signin" };
const ghOut: Tool = { tool: "gh", state: "signed-out", action: "signin" };
const glabOut: Tool = { tool: "glab", state: "signed-out", action: "signin" };

/** The mock's boards, with each row's tone and the header's count. */
const boards: [
  string,
  ReadinessInput,
  Record<string, RowTone>,
  ReturnType<typeof readinessCount>,
][] = [
  [
    "Main: all ready",
    input([ready("copilot"), ready("git"), ready("gh"), ready("glab")]),
    { copilot: "ready", git: "ready", gh: "ready", glab: "ready" },
    null,
  ],
  [
    "FirstRun1: only git installed",
    input([
      copilotOut,
      ready("git"),
      { tool: "gh", state: "missing", action: "install" },
      { tool: "glab", state: "missing", action: "install" },
    ]),
    { copilot: "waiting", git: "ready", gh: "attention", glab: "attention" },
    { tone: "attention", count: 2 },
  ],
  [
    "FirstRun2: installing gh",
    input([
      copilotOut,
      ready("git"),
      { tool: "gh", state: "installing", action: null },
      { tool: "glab", state: "missing", action: "install" },
    ]),
    { copilot: "waiting", git: "ready", gh: "busy", glab: "attention" },
    { tone: "attention", count: 1 },
  ],
  [
    "FirstRun3: all installed, all signed out",
    input([copilotOut, ready("git"), ghOut, glabOut]),
    { copilot: "attention", git: "ready", gh: "attention", glab: "attention" },
    { tone: "attention", count: 3 },
  ],
  [
    "FirstRun4: gh browser sign-in",
    input([copilotOut, ready("git"), ghOut, glabOut], {
      signin: {
        gh: {
          tool: "gh",
          state: "device-code",
          deviceCode: "8F2C-41KD",
          url: "https://github.com/login/device",
          requestId: "req-gh",
        },
      },
      signinRequest: { gh: "req-gh" },
    }),
    { copilot: "waiting", git: "ready", gh: "attention", glab: "attention" },
    { tone: "attention", count: 2 },
  ],
  [
    "FirstRun5: gh signed in, Watch ready",
    input([copilotOut, ready("git"), ready("gh"), glabOut]),
    { copilot: "attention", git: "ready", gh: "ready", glab: "attention" },
    { tone: "attention", count: 2 },
  ],
  [
    "GeneralFailed: gh failed, glab needs an update",
    input([
      copilotOut,
      ready("git"),
      {
        tool: "gh",
        state: "failed",
        action: "attention",
        reason: "gh auth status did not answer within 30 seconds",
      },
      { tool: "glab", state: "needs-update", action: "install" },
    ]),
    { copilot: "waiting", git: "ready", gh: "failure", glab: "attention" },
    { tone: "failure", count: 2 },
  ],
  [
    "gh holds a classic token",
    input([
      { tool: "copilot", state: "classic-token", action: "attention" },
      ready("git"),
      { tool: "gh", state: "classic-token", action: "attention" },
      ready("glab"),
    ]),
    { copilot: "waiting", git: "ready", gh: "attention", glab: "ready" },
    { tone: "attention", count: 1 },
  ],
  [
    "a glab token being checked",
    input([ready("copilot"), ready("git"), ready("gh"), glabOut], {
      signin: { glab: { tool: "glab", state: "waiting", requestId: "req-glab" } },
      signinRequest: { glab: "req-glab" },
    }),
    { copilot: "ready", git: "ready", gh: "ready", glab: "busy" },
    null,
  ],
  [
    "a failed Copilot sign-in",
    input([copilotOut, ready("git"), ready("gh"), ready("glab")], {
      signinOutcome: {
        copilot: {
          tool: "copilot",
          state: "failed",
          reason: "gh sign-in did not complete.",
          requestId: "req-copilot",
        },
      },
    }),
    { copilot: "failure", git: "ready", gh: "ready", glab: "ready" },
    { tone: "failure", count: 1 },
  ],
];

describe.each(boards)("%s", (_name, state, tones, count) => {
  const rows = readinessRows(state);

  it("gives each row its tone", () => {
    expect(Object.fromEntries(rows.map(({ id, status }) => [id, status?.tone]))).toEqual(tones);
  });

  it("counts only the amber and red rows", () => {
    expect(readinessCount(state)).toEqual(count);
    const counted = rows.filter(({ status }) => status && needsOperator(status.tone));
    expect(counted.map(({ id }) => id)).toEqual(
      Object.entries(tones)
        .filter(([, tone]) => tone === "attention" || tone === "failure")
        .map(([id]) => id),
    );
    expect(counted).toHaveLength(count?.count ?? 0);
  });

  it("gives the sidebar's dot the count's tone", () => {
    expect(readinessDot(state)).toBe(count?.tone ?? null);
  });
});

it("counts ready, busy and waiting rows as needing nothing", () => {
  expect((["ready", "busy", "waiting"] as const).map(needsOperator)).toEqual([false, false, false]);
  expect((["attention", "failure"] as const).map(needsOperator)).toEqual([true, true]);
});

it("counts nothing before the host reports its tools", () => {
  const state = { ...input([]), setup: null };
  expect(readinessRows(state).every(({ status }) => status === null)).toBe(true);
  expect(readinessCount(state)).toBeNull();
  expect(readinessDot(state)).toBeNull();
});

it("never offers Copilot an install, and gives a waiting row no action", () => {
  const missing: Tool = { tool: "copilot", state: "missing", action: "install" };
  expect(rowStatus(missing, input([missing, ready("git"), ready("gh")])).action).toBeNull();
  const waits = rowStatus(
    copilotOut,
    input([copilotOut, ready("git"), { tool: "gh", state: "missing", action: "install" }]),
  );
  expect(waits).toMatchObject({ tone: "waiting", text: "Waits on gh", action: null });
});

it("has a Copilot seat the host still reads as ready wait on a gh that failed, and counts only gh", () => {
  const copilot: Tool = { tool: "copilot", state: "ready", action: null };
  const gh: Tool = {
    tool: "gh",
    state: "failed",
    action: "attention",
    reason: "gh auth status did not answer within 30 seconds",
  };
  const rows = input([copilot, ready("git"), gh, ready("glab")]);
  expect(rowStatus(copilot, rows)).toMatchObject({
    tone: "waiting",
    text: "Waits on gh",
    action: null,
  });
  expect(readinessCount(rows)).toMatchObject({ count: 1, tone: "failure" });
});
