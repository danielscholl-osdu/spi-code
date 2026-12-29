// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutBar, RolloutPage } from "@spi-code/contracts";
import type { TurnRequest } from "@spi-code/threads";
import { expect, it } from "vitest";
import { bar, page } from "../../test/rollout-fixture.js";
import { rolloutStatusOffers } from "./rollout-status.js";
import { SPI_RESULT_BYTE_BUDGET } from "./spi-reads.js";

async function ask(shown: RolloutPage | undefined, redact = (value: unknown) => value) {
  const [offer] = rolloutStatusOffers({ page: () => shown, redact });
  if (!offer) throw new Error("rollout_status was not offered");
  const request: TurnRequest = {
    thread: { scope: "legal" },
    threadId: "thread",
    turnId: "turn",
    message: { prompt: "" },
    signal: new AbortController().signal,
  };
  const { tool, name } = offer.bind(request);
  const text = await tool.handler({} as never, {
    sessionId: "fake",
    toolCallId: "read",
    toolName: name,
    arguments: {},
  });
  if (typeof text !== "string") throw new Error("The reader answers with text.");
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(SPI_RESULT_BYTE_BUDGET);
  return JSON.parse(text);
}

const run = { id: 7, url: "https://github.com/Azure/osdu-spi-legal/actions/runs/7" };
const failed: RolloutBar = {
  ...bar("legal", "failed"),
  word: "Failed",
  run,
  facts: [{ label: "Job", text: "Java Build" }],
  press: { verb: "rerun", label: "Re-run after indexer", off: true },
};

it("gives each fork's state, facts, failed run and button as the Rollout page shows them", async () => {
  const shown = page([failed, bar("storage", "done")], { sends: false });
  expect(await ask(shown)).toMatchObject({
    commit: shown.target.short,
    headline: shown.headline.text,
    done: `${shown.done} of ${shown.total}`,
    readOnly: true,
    forks: [
      {
        service: "legal",
        state: "Failed",
        facts: ["Job: Java Build"],
        failedRun: run.url,
        button: "Re-run after indexer (not now)",
      },
      { service: "storage" },
    ],
  });
});

it("never says a rollout is over when there is no page to read", async () => {
  expect(await ask(undefined)).toEqual({
    read: "not read",
    reason: expect.stringContaining("does not say which"),
  });
});

it("keeps what failed when the forks' facts are too long, and says how many it left out", async () => {
  const facts = [{ label: "Why", text: "x".repeat(900) }];
  const done = Array.from({ length: 30 }, (_, i) => ({ ...bar(`fork-${i}`, "done"), facts }));
  const cut = await ask(page([failed, ...done]));
  expect(cut.forks).toHaveLength(31);
  expect(cut.forks[0].facts).toEqual(["Job: Java Build"]);
  expect(cut).not.toHaveProperty("forksLeftOut");

  const many = Array.from({ length: 400 }, (_, i) => bar(`fork-${i}`, "done"));
  const left = await ask(page([failed, ...many]));
  expect(left.forks[0].service).toBe("legal");
  expect(left.forks.length + left.forksLeftOut).toBe(401);
});

it("passes the whole answer through the redactor", async () => {
  expect(await ask(page([failed]), () => ({ hidden: true }))).toEqual({ hidden: true });
});
