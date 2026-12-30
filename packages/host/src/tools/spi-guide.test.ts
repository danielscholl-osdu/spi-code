// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { journalOutputRedactor } from "@spi-code/threads";
import { describe, expect, it } from "vitest";
import { FakeSession } from "../testing/fake-session.js";
import { type Guide, readGuides } from "../threads/context/guides.js";
import { buildPermissionGate } from "./permission-gate.js";
import { spiGuideTool } from "./spi-guide.js";
import { SPI_RESULT_BYTE_BUDGET } from "./spi-reads.js";

const { guides } = readGuides();

async function call(args: object, offered?: readonly Guide[]) {
  const { tool } = spiGuideTool(journalOutputRedactor, offered && { guides: offered });
  const session = new FakeSession({
    tools: [tool],
    availableTools: [`custom:${tool.name}`],
    onPermissionRequest: buildPermissionGate(),
  });
  const output = await session.callTool(tool.name, args);
  if (typeof output !== "string") throw new Error(`spi_guide answered ${typeof output}`);
  return { output, answer: JSON.parse(output) };
}

describe("spi_guide", () => {
  it.each(guides.map((guide) => [guide.id, guide] as const))(
    "answers %s with its steps and what they were checked against, inside the result budget",
    async (id, guide) => {
      const { output, answer } = await call({ id });
      expect(answer).toEqual({
        guide: id,
        title: guide.title,
        from: "SPI Code",
        checked: guide.checked,
        steps: guide.steps,
      });
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(SPI_RESULT_BYTE_BUDGET);
    },
  );

  it("answers an id it does not know with the ids it has, and finds one by any case", async () => {
    const { answer } = await call({ id: "ports" });
    expect(answer).toMatchObject({ found: false, reason: "No guide ports." });
    expect(answer.guides).toEqual(guides.map(({ id, when }) => ({ id, when })));
    expect((await call({ id: " Cascade " })).answer.guide).toBe("cascade");
  });

  it("is a Read tool", () => {
    expect(spiGuideTool(journalOutputRedactor).tier).toBe("Read");
  });

  it("refuses arguments it does not take", async () => {
    await expect(call({})).rejects.toThrow("arguments refused");
    await expect(call({ id: "cascade", service: "legal" })).rejects.toThrow("arguments refused");
  });

  it("answers the operator's guide as theirs, and claims no check it does not state", async () => {
    const own: Guide = {
      id: "oncall",
      title: "On call",
      when: "a lane is red",
      steps: "Page nobody.",
      from: "the operator",
    };
    expect((await call({ id: "oncall" }, [own])).answer).toEqual({
      guide: "oncall",
      title: "On call",
      from: "the operator",
      steps: "Page nobody.",
    });
  });

  it("masks a credential in the operator's guide, whether it is found or only listed", async () => {
    const connection = [
      "DefaultEndpointsProtocol=https",
      "AccountName=fixture",
      `Account${"Key"}=${"FAKE".repeat(8)}`,
      "EndpointSuffix=example.com",
    ].join(";");
    const leaky: Guide = {
      id: "storage",
      title: `Storage ${connection}`,
      when: `a blob is missing ${connection}`,
      checked: `by hand with ${connection}`,
      steps: `Connect with ${connection}\nThen list the blobs.`,
      from: "the operator",
    };
    expect((await call({ id: "storage" }, [leaky])).answer).toEqual({
      guide: "storage",
      title: "Storage [redacted]",
      from: "the operator",
      checked: "by hand with [redacted]",
      steps: "Connect with [redacted]\nThen list the blobs.",
    });
    expect((await call({ id: "ports" }, [leaky])).answer).toEqual({
      found: false,
      reason: "No guide ports.",
      guides: [{ id: "storage", when: "a blob is missing [redacted]" }],
    });
  });
});
