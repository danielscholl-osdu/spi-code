// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { secondsOf } from "./test-shards.mjs";
import { holdSlot, LARGE, takeTurn } from "./test-slots.mjs";

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "spi-test-slots-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const quick = { wait: 40, poll: 5 };

it("gives two runs a slot, and lets a third go on only after it has waited", async () => {
  const log = vi.fn();
  await holdSlot({ directory, ...quick, log });
  await holdSlot({ directory, ...quick, log });
  expect(log).not.toHaveBeenCalled();
  const release = await holdSlot({ directory, ...quick, log });
  expect(log.mock.calls.map(([line]) => line)).toEqual([
    expect.stringContaining("waiting"),
    expect.stringContaining("running anyway"),
  ]);
  release();
  expect(readdirSync(directory)).toHaveLength(2);
});

it("hands a released slot to a waiting run", async () => {
  const release = await holdSlot({ directory, slots: 1 });
  const log = vi.fn();
  const waiting = holdSlot({ directory, slots: 1, wait: 60_000, poll: 5, log });
  release();
  (await waiting)();
  expect(log).toHaveBeenCalledTimes(1);
  expect(readdirSync(directory)).toEqual([]);
});

it("takes the slot of a run that exited without releasing it", async () => {
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(join(directory, "slot-0"), String(gone));
  const log = vi.fn();
  await holdSlot({ directory, slots: 1, ...quick, log });
  expect(log).not.toHaveBeenCalled();
});

// The slowest file here; a file one platform skips records no time there.
const { files } = JSON.parse(
  readFileSync(new URL("./test-weights.json", import.meta.url), "utf8"),
) as { files: Record<string, number[]> };
const slow = Object.keys(files).reduce((a, b) => (secondsOf(b) > secondsOf(a) ? b : a));
const large = Array.from({ length: Math.ceil(LARGE / secondsOf(slow)) }, () => slow);

it.each<[string, string[], Parameters<typeof takeTurn>[1], boolean]>([
  ["a large local run", large, { env: {} }, true],
  ["one slow file", [slow], { env: {} }, false],
  ["CI", large, { env: { CI: "true" } }, false],
  ["watch mode", large, { env: {}, watch: true }, false],
  ["a run another run started", large, { env: { SPI_TEST_SLOT: "held" } }, false],
])("queues only a large local run: %s", async (_case, files, options, queued) => {
  await takeTurn(files, { ...options, directory });
  expect(existsSync(join(directory, "slot-0"))).toBe(queued);
});
