// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import { readSecurity } from "../src/collect/security.js";
import { createContext } from "../src/context.js";
import { RecordingExec } from "../src/exec/index.js";
import { Gh } from "../src/forge.js";

const token = ["gh", "p_", "QZ".repeat(18)].join("");

it("says nothing of the content where output is not JSON", async () => {
  const broken = `${token} is not JSON`;
  const exec = new RecordingExec(
    async () => ({ stdout: `${broken}\n`, stderr: "", exit: 0 }),
    () => {},
  );
  const invalid = "invalid JSON: output could not be parsed";
  await expect(new Gh(exec).pages("repos/x/y", ".")).rejects.toThrow(invalid);
  const ctx = createContext({ clock: { now: () => new Date("2026-11-05T08:00:00.000Z") } });
  const oneBroken = new RecordingExec(
    async (_cmd, args) => ({
      stdout: args[2]?.startsWith(`repos/${ctx.fleet.repos[0]}/`) ? `${broken}\n` : "",
      stderr: "",
      exit: 0,
    }),
    () => {},
  );
  const { reads } = await readSecurity(oneBroken, undefined, ctx);
  expect(reads[0]?.failure).toContain(invalid);
  expect(JSON.stringify(reads)).not.toMatch(/QZ/);
});
