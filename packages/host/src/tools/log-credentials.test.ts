// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { createToolOutputRedactor } from "@spi-code/threads";
import { describe, expect, it } from "vitest";
import { cleanLogText } from "./log-credentials.js";

const KNOWN = "fixture-host-secret";
const { journal, model, known } = createToolOutputRedactor([KNOWN]);
const clean = (text: string) =>
  cleanLogText(text, { known, text: (value) => model.text(journal.text(value)) });
const stamp = "2026-12-01T10:10:04.0010000Z ";
const VALUE = "SYNTHETICvalueZZZZZZZZZZ";
const ESC = "\u001b[31m";

/** The value is written in full: no four characters of it in a row may survive. */
function leaks(output: string, value: string) {
  return Array.from({ length: value.length - 3 }, (_, i) => value.slice(i, i + 4)).filter(
    (part) => !part.includes(" ") && output.includes(part),
  );
}

const credentials: [label: string, before: string, value: string, after: string][] = [
  ["a host-known secret", "", KNOWN, ""],
  ["a classic GitHub token", "", `ghp_${"Zq7".repeat(12)}`, ""],
  ["a fine-grained GitHub token", "", `github_pat_${"Zq7_".repeat(20)}`, ""],
  ["a GitLab token", "", `glpat-${"Zq7x".repeat(5)}`, ""],
  ["a Bearer header", "Authorization: Bearer ", VALUE, ""],
  ["a Bearer token with no header", "Bearer ", VALUE, ""],
  [
    "a Bearer token with an odd character",
    "Authorization: Bearer ",
    "SYNTHETICvalue!Zq7suffix",
    "",
  ],
  ["a SAS signature", "https://fixture.invalid/c?sv=2026&sig=", "SYNTHETIC%2Bvalue%3D", "&se=2026"],
  ["an encoded SAS signature", "url%3Fsig%3D", "SYNTHETICvalue", ""],
  ["a token assignment", "token=", VALUE, ""],
  ["a lower-case token at the end of a line", "token: ", "syntheticvalue", ""],
  ["a prefixed token", "export SONAR_TOKEN=", VALUE, ""],
  ["an Azure key", "AccountKey=", VALUE, ""],
  ["a Maven settings password", "<password>", "Syn7hetic", "</password>"],
  ["a Maven password in CDATA", "<password><![CDATA[", "Syn7<het]ic", "]]></password>"],
  ["a Maven password on its own line", `<password>\n${stamp}  `, "Syn7hetic", "\n</password>"],
  [
    "a Maven password in CDATA on its own line",
    `<password>\n${stamp}  <![CDATA[`,
    "Syn7heticValue",
    `]]>\n${stamp}</password>`,
  ],
  ["text after a CDATA section", "<password><![CDATA[one]]>", "SYNTHETICsuffix", "</password>"],
  ["a comment before a Maven password", "<password><!-- a -->\n", "Syn7hetic", "</password>"],
  ["an unclosed Maven password on its own line", `<password>\n${stamp}  `, "Syn7heticValue", ""],
  ["a Maven passphrase", "<gpg.passphrase>", "Syn7 hetic", "</gpg.passphrase>"],
  ["an unclosed Maven password", "<password>", "Syn7<hetic", ""],
  ["a Maven header token", `<name>Job-Token</name>\n${stamp}  <value>`, "Syn7hetic", "</value>"],
  ["an AWS secret key", "AWS_SECRET_ACCESS_KEY=", "wSyn7/hetic+Key/EXAMPLEKEY0123456789abcd", ""],
  ["an AWS key in a profile", "aws_secret_access_key = ", "wSyn7/hetic+Key/EXAMPLE", ""],
  ["an AWS key in JSON", '{"SecretAccessKey": "', "wSyn7/hetic+Key/EXAMPLE", '"}'],
  ["an AWS key in prose", "AWS secret access key: ", "wSyn7/hetic+Key/EXAMPLE", ""],
  ["an unquoted password", "db connect password=", "Syn7hetic$with!suffix", " user=fixture"],
  ["a short password", "DB_PASSWORD=", "Zq7x", ""],
  ["a password with spaces", "spring.datasource.password=", "correct Zq7horse battery", ""],
  ["a quoted password", "-Dpassword='", "Zq7 horse battery", "' -DskipTests"],
  ["an unclosed quoted password", 'connect password="', "Zq7 horse battery", ""],
  ["a password in nested JSON", '"{\\"password\\":\\"', "Zq7 horse", '\\"}"'],
  ["a password with an escaped space", "mvn -Dpassword=", "Zq7pre\\ SYNTHETICsuffix", " verify"],
  ["a flag with an escaped space", "mysql --password ", "Zq7pre\\ SYNTHETICsuffix", " -h host"],
  ["a password quoted in part", "mvn -Dpassword=", 'Zq7"SYN thetic"suffix', " verify"],
  ["a short token flag", "curl --token ", "Zq7abcd", " https://fixture.invalid/"],
  ["a short token flag with an equals sign", "curl --token=", "ZZZZ123", ""],
  ["a short key", "API_KEY=", "Zq7abcd", ""],
  ["a short secret key", "SECRET_KEY=", "foobar", ""],
  ["a short Bearer token", "Bearer ", "Zq7abcd", ""],
  ["a token named with its tool, before prose", "SONAR_TOKEN: ", "syntheticvalue", " is invalid"],
  ["a curl user", "curl -u fixture:", "Syn7heticValue", " https://fixture.invalid/"],
  ["a curl user joined to its flag", "curl -ufixture:", "Syn7heticValue", " -o a"],
  ["a curl user among other flags", "curl -sSfu fixture:", "Syn7heticValue", " -o a"],
  ["a quoted curl user", 'curl --user "fixture:', "Syn7 heticValue", '" -o a'],
  ["a curl user with an escaped space", "curl --user=fixture:", "Syn7\\ heticValue", " -o a"],
  ["a password flag", "mysql --password ", "Zq7horse!x", " -h host"],
  ["a password in a URL", "https://user:", "Zq7@horse", "@fixture.invalid/a.git"],
];

describe("credentials in a job log", () => {
  it.each(credentials)("masks %s", (_label, before, value, after) => {
    const output = clean(`${stamp}${before}${value}${after}\n${stamp}next line`);
    expect(output).toContain("[redacted]");
    expect(leaks(output, value)).toEqual([]);
    expect(output).toContain(`${stamp}next line`);
  });

  it.each(credentials)("masks %s when a colour code splits it", (_label, before, value, after) => {
    for (const at of [1, 2, Math.floor(value.length / 2), value.length - 1]) {
      const split = `${value.slice(0, at)}${ESC}${value.slice(at)}`;
      const output = clean(`${stamp}${before}${split}${after}`);
      expect({ at, leaks: leaks(output, value) }).toEqual({ at, leaks: [] });
    }
  });

  it("masks a host-known secret that a cut-off control would have eaten into", () => {
    expect(leaks(clean(`${stamp}\u001b[${KNOWN}`), KNOWN)).toEqual([]);
  });

  it.each([
    "[INFO] Downloading from community-maven-via-job-token: https://fixture.invalid/maven/a-1.0.pom",
    "[ERROR] Example.java:[4,12] unexpected token: )",
    "[ERROR] Failed to read artifact descriptor for example.group:example-rules:jar:2.0.2",
    "failed to get token: expected an empty error but received: AzureCLICredential",
    "design=blue config=main",
    "[ERROR] Password: authentication failed for database",
    "[ERROR] token: expired",
    "[ERROR] Could not transfer artifact example:rules:pom:2.0.2 from/to community-maven-via-job-token (https://fixture.invalid/maven): status code: 401",
    "[ERROR] Missing <password> element in settings.xml",
    "Bearer authentication is required",
    "docker run -u 1000:1000 example",
    "mvn -U org.example:example-plugin:1.0:check",
    String.raw`pattern=^[\w\-\.]+:reference-data\-\-ResourceStatus:[\w]+ description=Example`,
    "The password was rejected by the server.",
    "https://fixture.invalid/a@b",
  ])("keeps the evidence in %s", (line) => {
    expect(clean(stamp + line)).toBe(stamp + line);
  });

  it("stays quick on long lines and repeated labels", () => {
    for (const text of [
      "x",
      "-",
      "<password>",
      "<password><![CDATA[",
      "<password><!--",
      "password",
      "password=",
      "-u a:",
      "://a:",
      '\\"',
    ])
      clean(text.repeat(Math.floor(1_000_000 / text.length)));
  }, 10_000);
});
