// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { namedElectron } from "./start-desktop.mjs";

const root = mkdtempSync(join(tmpdir(), "spi-start-desktop-"));
afterEach(() => rmSync(root, { recursive: true, force: true }));

function harness(failing?: string) {
  const source = join(root, "Electron.app");
  const binary = join(source, "Contents", "MacOS", "Electron");
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(binary, "electron");
  const calls: string[] = [];
  const run = (command: string, args: string[]) => {
    calls.push(command);
    if (command === failing) throw new Error(`${command} failed`);
    if (command === "cp") cpSync(String(args[1]), String(args[2]), { recursive: true });
  };
  const directory = join(root, "build");
  return {
    calls,
    directory,
    named: (version: string) => namedElectron({ source, version, directory, run }),
  };
}

it("copies Electron once per version and runs the copy", () => {
  const { calls, named } = harness();
  const first = named("44.10.0");
  expect(first).toContain(join("SPI Code.app", "Contents", "MacOS", "Electron"));
  expect(existsSync(first)).toBe(true);
  const made = calls.length;
  expect(named("44.10.0")).toBe(first);
  expect(calls).toHaveLength(made);
  const next = named("44.11.0");
  expect(next).not.toBe(first);
  expect(existsSync(next)).toBe(true);
});

it.each(["cp", "plutil", "codesign"])("leaves no copy to run when %s fails", (command) => {
  const { directory, named } = harness(command);
  expect(() => named("44.10.0")).toThrow(`${command} failed`);
  expect(readdirSync(directory)).toEqual([]);
  expect(existsSync(harness().named("44.10.0"))).toBe(true);
});
