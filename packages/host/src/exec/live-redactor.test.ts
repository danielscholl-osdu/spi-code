// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Exec, textResult } from "@spi-code/core";
import { expect, it } from "vitest";
import {
  credentialKinds,
  credentials,
  knownValue,
  showsCredential,
} from "../../test/split-tokens.js";
import { liveText, maskedExec } from "./live-redactor.js";

const shapes = credentialKinds.filter((kind) => credentials[kind] !== knownValue);

it.each(shapes)("masks a %s in the journal's text and in core's reasons alike", (kind) => {
  const text = `gh: before ${credentials[kind]}`;
  expect(showsCredential(liveText(text)), liveText(text)).toBe(false);
  const reason = textResult({ stdout: "", stderr: text, exit: 1 }, {});
  expect(reason).toMatchObject({ ok: false, error: expect.stringContaining("gh: before") });
  expect(showsCredential(reason), JSON.stringify(reason)).toBe(false);
});

// The names packages/threads/src/redaction.ts labels a credential with.
const labels = `AccountKey SharedAccessKey SharedAccessSignature AZURE_OPENAI_API_KEY AZURE_API_KEY
  AZURE_STORAGE_KEY AZURE_STORAGE_ACCOUNT_KEY AZURE_STORAGE_SAS_TOKEN Ocp-Apim-Subscription-Key
  x-functions-key x-api-key api_key apikey access_token access-token client-certificate-data
  client-key-data client-secret clientsecret foo_client_secret gh_token gitlab_token private-token
  job-token id-token password refresh-token refreshtoken token sig`.split(/\s+/u);

it.each(labels)(
  "masks a value labelled %s in core's reasons wherever the journal does",
  (label) => {
    const value = "QZ".repeat(12);
    const written = [`=${value}`, `: ${value}`, `='${value}'`, ` = "${value} ${value}"`];
    const texts = [...written.map((said) => `gh: ${label}${said}`), `gh: {"${label}": "${value}"}`];
    const masked = texts.filter((text) => !liveText(text).includes("QZ"));
    expect(masked.length).toBeGreaterThan(0);
    for (const stderr of masked)
      expect(JSON.stringify(textResult({ stdout: "", stderr, exit: 1 }, {}))).not.toContain("QZ");
  },
);

it("gives core no value the host knows, in a reply or in what a command said", async () => {
  const data = JSON.stringify({ title: `Rotate ${knownValue} now` });
  const exec: Exec = {
    runText: async () => ({ ok: true, data, stderr: `gh: HTTP 404 ${knownValue}`, exitCode: 1 }),
    runJSON: () => Promise.reject(new Error("not used")),
  };
  expect(await maskedExec(exec).runText("gh", [])).toEqual({
    ok: true,
    data: '{"title":"Rotate [redacted] now"}',
    stderr: "gh: HTTP 404 [redacted]",
    exitCode: 1,
  });
  expect(await maskedExec(exec).runJSON("gh", [])).toMatchObject({
    ok: true,
    data: { title: "Rotate [redacted] now" },
  });
});
