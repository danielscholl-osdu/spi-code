// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CopilotClient } from "@microsoft/copilot-sdk";
import { expect, it } from "vitest";
import { credentialKinds, showsCredential, splitAt } from "../../test/split-tokens.js";
import { sandboxHostRefusal } from "../copilot/sandbox.js";
import { copyFailure } from "./wiring.js";

it.each(credentialKinds)("keeps no part of a %s where a copy's failure is cut", (kind) => {
  for (const text of splitAt(200, kind, "fatal: ")) {
    const said = copyFailure(text);
    expect(said).toMatch(/^fatal: x/u);
    expect(said.length).toBeLessThanOrEqual(200);
    expect(showsCredential(said), said).toBe(false);
  }
});

it.each(credentialKinds)(
  "keeps no part of a %s where the sandbox's reason is cut",
  async (kind) => {
    for (const reason of splitAt(240, kind)) {
      const client = {
        rpc: { sandbox: { getHostSupport: async () => ({ supported: false, reason }) } },
      } as unknown as CopilotClient;
      const refusal = await sandboxHostRefusal(client, "");
      expect(refusal?.detail).toMatch(/^x/u);
      expect(refusal?.detail.length).toBeLessThanOrEqual(240);
      expect(showsCredential(refusal), refusal?.detail).toBe(false);
    }
  },
);

it("masks a longer token whole in the sandbox's reason when the session's is its first part", async () => {
  const token = ["gh", "p_", "QZ".repeat(9)].join("");
  const reason = `refused ${token}${"QZ".repeat(18)}`;
  const client = {
    rpc: { sandbox: { getHostSupport: async () => ({ supported: false, reason }) } },
  } as unknown as CopilotClient;
  expect((await sandboxHostRefusal(client, token))?.detail).toBe("refused [redacted]");
});
