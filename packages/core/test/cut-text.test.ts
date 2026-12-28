// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import { readSecurity } from "../src/collect/security.js";
import { createContext } from "../src/context.js";
import { RecordingExec } from "../src/exec/index.js";
import { textResult } from "../src/exec/port.js";
import { redactReason } from "../src/model/log-text.js";
import { clip } from "../src/util.js";

// Joined here so the source holds no credential; every value is made of Q and Z.
const value = "QZ".repeat(18);
const credentials = {
  github: ["gh", "p_", value].join(""),
  gitlab: ["gl", "pat-", value].join(""),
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
