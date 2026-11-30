// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
  const icon = join(root, "icon.icns");
  writeFileSync(icon, "icon");
  const calls: string[] = [];
  let iconFile: string | undefined;
  let sealed: string | undefined;
  const run = (command: string, args: string[]) => {
    calls.push(command);
    if (command === failing) throw new Error(`${command} failed`);
    if (command === "cp") cpSync(String(args[1]), String(args[2]), { recursive: true });
    if (command === "plutil" && args[1] === "CFBundleIconFile") iconFile = args[3];
    if (command === "codesign")
      sealed = readFileSync(
        join(String(args.at(-1)), "Contents", "Resources", String(iconFile)),
        "utf8",
      );
  };
  const directory = join(root, "build");
  return {
    calls,
    directory,
    sealed: () => sealed,
    named: (version: string) => namedElectron({ source, icon, version, directory, run }),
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

it("signs the copy with the icon its plist names", () => {
  const { named, sealed } = harness();
  named("44.10.0");
  expect(sealed()).toBe("icon");
});

it.each(["cp", "plutil", "codesign"])("leaves no copy to run when %s fails", (command) => {
  const { directory, named } = harness(command);
  expect(() => named("44.10.0")).toThrow(`${command} failed`);
  expect(readdirSync(directory)).toEqual([]);
  expect(existsSync(harness().named("44.10.0"))).toBe(true);
});
