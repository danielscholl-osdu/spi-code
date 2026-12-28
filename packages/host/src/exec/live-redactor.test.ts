// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { textResult } from "@spi-code/core";
import { expect, it } from "vitest";
import { credentials, knownValue, showsCredential } from "../../test/split-tokens.js";
import { failureText, liveText, remember } from "./live-redactor.js";

const shapes = ["github", "gitlab", "runner token", "JWT", "AWS key", "URL sign-in"] as const;

it.each(shapes)("masks a %s in the journal's text and in core's reasons alike", (kind) => {
  const text = `gh: before ${credentials[kind]}`;
  expect(showsCredential(liveText(text)), liveText(text)).toBe(false);
  const reason = textResult({ stdout: "", stderr: text, exit: 1 }, {});
  expect(reason).toMatchObject({ ok: false, error: expect.stringContaining("gh: before") });
  expect(showsCredential(reason), JSON.stringify(reason)).toBe(false);
});

it("leaves an ordinary word the host was given in a failure, and masks what can be a credential", () => {
  const words = [
    "partition",
    "critical",
    "secondary",
    "12345678",
    "a phrase with spaces and 1 digit",
  ];
  remember(...words);
  const said = words.join(", ");
  expect(failureText(said)).toBe(said);
  expect(liveText(said)).not.toMatch(/partition|critical|secondary|12345678|phrase/u);
  const opaque = `9${knownValue}`;
  remember(opaque);
  expect(failureText(`fatal: ${opaque} refused`)).toBe("fatal: [redacted] refused");
});

it("masks a longer token whole when the host knows only its first part", () => {
  const start = ["gh", "p_", "QZ".repeat(9), "7"].join("");
  remember(start);
  for (const text of [
    `gh: ${start}${"QZ".repeat(18)} refused`,
    `gh: token=${start}+${"QZ".repeat(18)}`,
  ])
    for (const mask of [failureText, liveText]) expect(mask(text)).not.toContain("QZ");
});
