// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT
// @vitest-environment node

import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { scopesNamed } from "./ContinueIn.js";

type Instructions = { scopeInstructions(scope: object, fleet: [], tools: []): string };

it("matches every scope the host tells Copilot to name in an All services answer", async () => {
  const source = fileURLToPath(
    new URL("../../../../packages/host/src/threads/context/instructions.ts", import.meta.url),
  );
  const { scopeInstructions } = (await import(/* @vite-ignore */ source)) as Instructions;
  const told = scopeInstructions({ kind: "program", id: "program", title: "Program" }, [], []);
  const words = /name the service, (.+) it belongs in/u.exec(told)?.[1]?.split(/, | or /u) ?? [];
  expect(words.map((word) => scopesNamed(`It belongs in ${word}.`, []))).toEqual([
    ["template"],
    ["environment"],
  ]);
});
