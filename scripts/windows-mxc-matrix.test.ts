// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import { runMatrix } from "./windows-mxc-matrix.mjs";

type Program = Parameters<typeof runMatrix>[0][number];
type Variant = Parameters<typeof runMatrix>[3][number];
type Observation = Awaited<ReturnType<Parameters<typeof runMatrix>[4]>>;

const cmd: Program = { name: "cmd", executable: "C:/Windows/System32/cmd.exe" };
const where: Program = { name: "where", executable: "C:/Windows/System32/where.exe" };
const powershell: Program = {
  name: "powershell",
  executable: "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
};
const git: Program = { name: "git", executable: "C:/Program Files/Git/cmd/git.exe" };
const sh: Program = { name: "sh", executable: null, skip: "absent" };
const baseline = { ui: { disable: true }, inheritDefaultEnvironment: false };
const environments = { extended: { SystemDrive: "C:" }, profile: { APPDATA: "temp" } };
const packaged: Variant[] = [{ setting: "packaged", request: baseline, skip: "absent" }];

const exited: Observation = {
  exitCode: 0,
  timedOut: false,
  stdout: "",
  stderr: "",
  warnings: [],
  error: null,
  marker: null,
  permissionDenied: false,
  fileExists: null,
};
const crashed: Observation = { ...exited, exitCode: -1073741502 };
const wrote: Observation = { ...exited, fileExists: true };
const denied: Observation = { ...exited, fileExists: false, permissionDenied: true };

describe("Windows MXC matrix", () => {
  it("crosses only startup failures and records signed and unsigned exits in hex", async () => {
    const matrix = await runMatrix(
      [cmd, where, powershell, git, sh],
      baseline,
      environments,
      packaged,
      async ({ name }, _, phase) => {
        if (phase === "outside") return { ...exited, marker: "failed", fileExists: false };
        if (name === "cmd") return wrote;
        if (name === "where") return crashed;
        if (name === "powershell") return { ...exited, exitCode: null, error: "CreateProcessW" };
        return { ...crashed, exitCode: 0xc0000142 };
      },
    );
    expect(
      matrix.rows.filter(({ phase }) => phase === "baseline").map(({ exitCodeHex }) => exitCodeHex),
    ).toEqual(["0x00000000", "0xC0000142", null, "0xC0000142", null]);
    expect(
      matrix.rows.filter(({ phase }) => phase === "variant").map(({ program }) => program),
    ).toEqual([...Array(5).fill("where"), ...Array(5).fill("powershell"), ...Array(5).fill("git")]);
    expect(matrix.rows.find(({ phase }) => phase === "packaged")?.skip).toBe("absent");
    expect(matrix.programs.map(({ started, outsideDenied }) => [started, outsideDenied])).toEqual([
      [true, true],
      [false, null],
      [false, null],
      [false, null],
      [null, null],
    ]);
  });

  it("tests all single settings, then combines the successful UI choice with both environment changes", async () => {
    const matrix = await runMatrix(
      [powershell],
      baseline,
      environments,
      [],
      async (_, variant, phase) => {
        if (phase === "baseline") return crashed;
        if (phase === "variant") return variant.setting === "ui omitted" ? exited : crashed;
        if (phase === "combination") {
          expect(variant.request).toEqual({
            inheritDefaultEnvironment: true,
            environment: environments.profile,
          });
          return exited;
        }
        expect(variant.request).toEqual({ inheritDefaultEnvironment: false });
        return phase === "outside" ? denied : wrote;
      },
    );
    expect(
      matrix.rows.filter(({ phase }) => phase === "variant").map(({ setting }) => setting),
    ).toEqual([
      "ui.disable = false",
      "ui omitted",
      "extended Windows environment",
      "extended Windows environment with profile paths",
      "inheritDefaultEnvironment = true",
    ]);
    expect(matrix.programs).toEqual([
      {
        program: "powershell",
        executable: powershell.executable,
        started: true,
        setting: "ui omitted",
        outsideDenied: true,
      },
    ]);
  });

  it("uses the combination when it alone starts Git, then runs the commit and both object writes", async () => {
    const matrix = await runMatrix([git], baseline, environments, [], async (_, variant, phase) => {
      if (phase === "baseline" || phase === "variant") return crashed;
      expect(variant.request).toEqual({
        ui: { disable: false },
        inheritDefaultEnvironment: true,
        environment: environments.profile,
      });
      if (phase === "commit") return { ...exited, headMoved: true };
      if (phase === "outside") return { ...denied, exitCode: 128 };
      if (phase === "write-control") return wrote;
      return exited;
    });
    expect(matrix.rows.slice(-4).map(({ phase }) => phase)).toEqual([
      "combination",
      "commit",
      "write-control",
      "outside",
    ]);
    expect(matrix.rows.find(({ phase }) => phase === "commit")?.headMoved).toBe(true);
    expect(matrix.programs[0]).toMatchObject({ started: true, outsideDenied: true });
  });

  it.each([
    [{ ...exited, fileExists: false }, denied, null],
    [wrote, { ...denied, fileExists: null }, null],
    [wrote, { ...denied, permissionDenied: false }, null],
    [wrote, wrote, false],
  ] as const)(
    "checks both host files and the denial evidence",
    async (inside, outside, expected) => {
      const matrix = await runMatrix(
        [powershell],
        baseline,
        environments,
        [],
        async (_, __, phase) => {
          if (phase === "write-control") return inside;
          return phase === "outside" ? outside : exited;
        },
      );
      expect(matrix.programs[0]?.outsideDenied).toBe(expected);
    },
  );

  it("uses cmd for the read-only where.exe write checks and does not cross a timeout", async () => {
    const matrix = await runMatrix(
      [cmd, where, powershell],
      baseline,
      environments,
      [],
      async ({ name }, _, phase) => {
        if (name === "powershell")
          return { ...exited, exitCode: null, timedOut: true, error: "deadline" };
        if (name === "where") return exited;
        return phase === "outside" ? denied : wrote;
      },
    );
    expect(
      matrix.rows
        .filter(({ program }) => program === "where")
        .map(({ phase, workload }) => [phase, workload]),
    ).toEqual([
      ["baseline", "where"],
      ["write-control", "cmd"],
      ["outside", "cmd"],
    ]);
    expect(matrix.rows.filter(({ program }) => program === "powershell")).toHaveLength(1);
    expect(matrix.programs[2]?.started).toBeNull();
  });
});
