// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { expandArchiveCommand, expandWindowsArchive, pnpmCommand } from "./package.mjs";
import { windowsPowerShellEnvironment, windowsPowerShellPath } from "./windows-powershell.mjs";

const powerShell7 = [
  String.raw`C:\Users\dev\Documents\PowerShell\Modules`,
  String.raw`C:\Program Files\PowerShell\Modules`,
  String.raw`c:\program files\powershell\7\Modules`,
  String.raw`C:\Program Files\WindowsPowerShell\Modules`,
  String.raw`C:\WINDOWS\system32\WindowsPowerShell\v1.0\Modules`,
].join(";");

describe("pnpm on Windows", () => {
  it("runs a native pnpm.exe directly", () => {
    const pnpm = String.raw`C:\Users\dev\AppData\Local\Microsoft\WinGet\Packages\pnpm\pnpm.EXE`;
    expect(pnpmCommand(["install"], { npm_execpath: pnpm }, "win32", "node.exe")).toEqual({
      file: pnpm,
      args: ["install"],
    });
  });

  it("runs a JavaScript pnpm through node", () => {
    const pnpm = String.raw`C:\pnpm\bin\pnpm.cjs`;
    expect(pnpmCommand(["install"], { npm_execpath: pnpm }, "win32", "node.exe")).toEqual({
      file: "node.exe",
      args: [pnpm, "install"],
    });
  });

  it("leaves macOS on the pnpm in PATH", () => {
    expect(pnpmCommand(["install"], { npm_execpath: "/opt/pnpm.exe" }, "darwin")).toEqual({
      file: "pnpm",
      args: ["install"],
    });
  });
});

describe("Windows PowerShell", () => {
  const env = {
    SystemRoot: String.raw`D:\Win`,
    ProgramFiles: String.raw`D:\Apps`,
    PSModulePath: powerShell7,
    psmodulepath: powerShell7,
    PATH: String.raw`C:\Program Files\PowerShell\7`,
  };
  const modules = String.raw`D:\Win\System32\WindowsPowerShell\v1.0\Modules;D:\Apps\WindowsPowerShell\Modules`;

  it("starts the System32 powershell.exe with only its own module folders", () => {
    const command = expandArchiveCommand(env, "app.zip", "out");
    expect(command.file).toBe(String.raw`D:\Win\System32\WindowsPowerShell\v1.0\powershell.exe`);
    const moduleKeys = Object.keys(command.env).filter((key) => /^psmodulepath$/i.test(key));
    expect(moduleKeys).toEqual(["PSModulePath"]);
    expect(command.env.PSModulePath).toBe(modules);
    expect(command.env).toMatchObject({
      PATH: env.PATH,
      SPI_CODE_ZIP: "app.zip",
      SPI_CODE_EXTRACTED: "out",
    });
  });

  it("falls back to the default folders for a missing or relative root", () => {
    const fallback = { systemroot: "Windows", PSModulePath: powerShell7 };
    expect(windowsPowerShellPath(fallback)).toBe(
      String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
    );
    expect(windowsPowerShellEnvironment(fallback).PSModulePath).toBe(
      String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\Modules;C:\Program Files\WindowsPowerShell\Modules`,
    );
  });
});

describe.skipIf(process.platform !== "win32")("Expand-Archive under PowerShell 7", () => {
  const fixtures: string[] = [];
  afterEach(async () => {
    await Promise.all(fixtures.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  it("extracts with PowerShell 7's PSModulePath in the parent environment", async () => {
    const root = await mkdtemp(join(tmpdir(), "spi-expand-"));
    fixtures.push(root);
    const zip = join(root, "app.zip");
    const destination = join(root, "out");
    await writeFile(join(root, "probe.txt"), "probe\n");
    execFileSync(
      windowsPowerShellPath(process.env),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference = 'Stop'; Compress-Archive -LiteralPath $env:SPI_CODE_FILE -DestinationPath $env:SPI_CODE_ZIP",
      ],
      {
        env: {
          ...windowsPowerShellEnvironment(process.env),
          SPI_CODE_FILE: join(root, "probe.txt"),
          SPI_CODE_ZIP: zip,
        },
        timeout: 60_000,
      },
    );
    const programFiles = process.env.ProgramFiles ?? String.raw`C:\Program Files`;
    const parent = {
      ...process.env,
      PSModulePath: `${win32.join(programFiles, "PowerShell", "7", "Modules")};${powerShell7}`,
    };
    expandWindowsArchive(parent, zip, destination);
    expect(await readFile(join(destination, "probe.txt"), "utf8")).toBe("probe\n");
  }, 120_000);
});
