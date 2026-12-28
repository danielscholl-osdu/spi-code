// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import {
  credentialKinds,
  credentials,
  knownValue,
  showsCredential,
} from "../../test/split-tokens.js";
import { failureText, liveText, remember } from "./live-redactor.js";

it.each(credentialKinds)("masks a %s in a failure and in the journal's text", (kind) => {
  for (const mask of [failureText, liveText]) {
    const text = mask(`gh: before ${credentials[kind]}`);
    expect(text).toMatch(/^gh: before /u);
    expect(showsCredential(text), text).toBe(false);
  }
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
