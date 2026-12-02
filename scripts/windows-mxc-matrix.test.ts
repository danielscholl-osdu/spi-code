// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import { runMatrix } from "./windows-mxc-matrix.mjs";

type Variant = Parameters<typeof runMatrix>[0][number];
type Observation = Awaited<ReturnType<Parameters<typeof runMatrix>[1]>>;

const baseline: Variant = { setting: "baseline", command: "powershell", request: {} };
const crashed: Observation = {
  exitCode: -1073741502,
  timedOut: false,
  stdout: "",
  stderr: "",
  warnings: [],
  error: null,
  marker: null,
  fileExists: false,
};
const wrote: Observation = { ...crashed, exitCode: 0, marker: "wrote", fileExists: true };
const denied: Observation = { ...crashed, exitCode: 0, marker: "denied", fileExists: false };

describe("Windows MXC matrix", () => {
  it("records all startup failures and skips the unavailable packaged executor", async () => {
    const matrix = await runMatrix(
      [
        baseline,
        { ...baseline, setting: "ui omitted" },
        { ...baseline, setting: "packaged", skip: "absent" },
      ],
      async () => crashed,
    );
    expect(matrix.rows.map(({ phase, exitCode, skip }) => [phase, exitCode, skip])).toEqual([
      ["baseline", -1073741502, undefined],
      ["variant", -1073741502, undefined],
      ["variant", null, "absent"],
    ]);
    expect(matrix.minimum).toBeNull();
  });

  it("requires an inside file and an absent outside file before accepting a change", async () => {
    const matrix = await runMatrix(
      [
        baseline,
        { ...baseline, setting: "inside missing" },
        { ...baseline, setting: "outside exists" },
        { ...baseline, setting: "ui omitted" },
      ],
      async ({ setting }, phase) => {
        if (setting === "baseline") return crashed;
        if (phase === "outside") {
          return setting === "outside exists" ? { ...denied, fileExists: true } : denied;
        }
        return setting === "inside missing" ? { ...wrote, fileExists: false } : wrote;
      },
    );
    expect(matrix.rows.slice(-4).map(({ setting, phase }) => [setting, phase])).toEqual([
      ["inside missing", "outside"],
      ["outside exists", "outside"],
      ["ui omitted", "outside"],
      ["ui omitted", "minimum"],
    ]);
    expect(matrix.minimum).toEqual({ setting: "ui omitted", outsideDenied: true, repeated: true });
  });

  it("leaves a native-only startup unconfirmed when its companion cannot write inside", async () => {
    const matrix = await runMatrix(
      [baseline, { ...baseline, setting: "native", command: "native" }],
      async ({ command }, phase) => {
        if (command === "native") return { ...crashed, exitCode: 0, fileExists: null };
        return phase === "outside" ? denied : crashed;
      },
    );
    expect(matrix.rows.slice(-3).map(({ phase, workload }) => [phase, workload])).toEqual([
      ["write-control", "cmd"],
      ["outside", "cmd"],
      ["minimum", "native"],
    ]);
    expect(matrix.minimum).toEqual({ setting: "native", outsideDenied: false, repeated: true });
  });
});
