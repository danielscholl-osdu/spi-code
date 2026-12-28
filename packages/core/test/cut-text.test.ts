// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import { parseCodeAlert, readSecurity } from "../src/collect/security.js";
import { createContext } from "../src/context.js";
import { RecordingExec } from "../src/exec/index.js";
import { textResult } from "../src/exec/port.js";
import { Gh } from "../src/forge.js";
import { redactReason } from "../src/model/log-text.js";
import { clip, clipWords } from "../src/util.js";

// Joined here so the source holds no credential; every value is made of Q and Z.
const value = "QZ".repeat(18);
const credentials = {
  github: ["gh", "p_", value].join(""),
  gitlab: ["gl", "pat-", value].join(""),
  "runner token": ["gl", "rt-", value].join(""),
  bearer: ["Authorization", `Bearer ${value}`].join(": "),
  password: ["password", value].join("="),
  "client secret": ["client_secret", value].join(": "),
  signature: ["sig", value].join("="),
  "URL sign-in": ["https://operator:", value, "@example.invalid/x"].join(""),
  JWT: ["eyJ", value, ".", value, ".", value].join(""),
  "AWS key": ["AK", "IA", value.slice(0, 16)].join(""),
  "private key": [`-----BEGIN ${"PRIVATE KEY"}-----`, value].join(" "),
};
const shown = /Q|Z/;
const alert = {
  number: 3,
  rule: "java/csrf",
  description: "Disabled CSRF protection",
  tool: "CodeQL",
  path: "src/main/java/Config.java",
  url: "https://github.com/x/y/security/code-scanning/3",
  createdAt: "2026-02-27T00:01:04.000+00:00",
};

/** Texts whose character at `cut` is each one of the credential in turn. */
const splits = (cut: number, credential: string, start = "") =>
  Array.from(
    credential,
    (_, at) => `${start}${"x".repeat(cut - at - start.length - 1)} ${credential} ${"y".repeat(50)}`,
  );

it.each(Object.entries(credentials))(
  "keeps no part of a %s where text is cut",
  async (_name, credential) => {
    for (const text of splits(219, credential)) {
      expect(clip(text, 220)).toMatch(/^x/);
      expect(clip(text, 220).length).toBeLessThanOrEqual(220);
      expect(clip(text, 220)).not.toMatch(shown);
    }
    for (const stderr of splits(200, credential)) {
      const refused = textResult({ stdout: "", stderr, exit: 1 }, {});
      expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/^x/) });
      expect(JSON.stringify(refused)).not.toMatch(shown);
    }
    for (const text of splits(300, credential).filter((_, at) => at % 9 === 8)) {
      const help = parseCodeAlert({ ...alert, fullDescription: text })?.fullDescription;
      expect(help).toMatch(/^x/);
      expect(help).not.toMatch(shown);
    }
    // A masked credential shortens the text, so the scan's own end can show.
    for (const text of splits(4096, credential)) expect(redactReason(text)).not.toMatch(shown);
  },
);

it.each(Object.entries(credentials))(
  "keeps no part of a %s where a security read's failure is cut",
  async (_name, credential) => {
    const ctx = createContext({ clock: { now: () => new Date("2026-11-05T08:00:00.000Z") } });
    for (const text of splits(200, credential, "gh: ").filter((_, at) => at % 9 === 8)) {
      const exec = new RecordingExec(
        async (_cmd, args) =>
          args[2]?.startsWith(`repos/${ctx.fleet.repos[0]}/`)
            ? { stdout: "", stderr: `${text}\n`, exit: 1 }
            : { stdout: "", stderr: "", exit: 0 },
        () => {},
      );
      const { reads } = await readSecurity(exec, undefined, ctx);
      expect(reads[0]?.failure).toContain("gh: x");
      expect(reads[0]?.failure).not.toMatch(shown);
    }
  },
);

it("keeps no part of a credential in one unbroken word longer than the scan", () => {
  const signIn = credentials["URL sign-in"];
  for (let at = 1; at < signIn.length; at += 1) {
    const lead = "token=xxxxxxxx,";
    const text = `${lead}${"x".repeat(4096 - at - lead.length)}${signIn}${"y".repeat(50)}`;
    expect(redactReason(text)).toBe("…");
    expect(redactReason(`failed ${text}`)).toBe("failed");
  }
});

it("keeps no part of a quoted password a cut between words would split", () => {
  const password = `password: "${"QZQZ ".repeat(8)}QZ"`;
  const help = parseCodeAlert({
    ...alert,
    fullDescription: `${"word ".repeat(54)}${password} ${"tail ".repeat(20)}`,
  })?.fullDescription;
  expect(help).toMatch(/^word /);
  expect(help).not.toMatch(shown);
  const title = `fix the sign-in of the nightly job with ${password} at once`;
  expect(clipWords(title)).toMatch(/^fix the sign-in/);
  expect(clipWords(title)).not.toMatch(shown);
});

it("says nothing of the content where output is not JSON", async () => {
  const broken = `${credentials.github} is not JSON`;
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
