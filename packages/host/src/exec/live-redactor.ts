// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { createToolOutputRedactor } from "@spi-code/threads";

/** Credentials with no label that the journal's own shapes leave out: a URL's sign-in, a JWT and an AWS key. */
const tokenShapes = [
  /(?<=:\/\/)[^\s/@]+(?=@)/gu,
  /\beyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?/gu,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu,
];
const secrets = new Set<string>();
type Profiles = ReturnType<typeof createToolOutputRedactor>;
const build = (values: readonly string[]): Profiles =>
  createToolOutputRedactor(values, tokenShapes);
/** The journal's and Copilot's redactors, with every value this process knows. Read it at each use. */
export let profiles: Profiles = build([]);
let failures = profiles.journal;

/** The whole redactor, for text about to be cut, split or joined. */
export const liveText = (text: string) => profiles.journal.text(text);

/** For a command's error, which the app reads to sort failures: an ordinary word someone submitted stays. */
export const failureText = (text: string) => failures.text(text);

const credentialLike = (value: string) =>
  value.length >= 20 && !/\s/u.test(value) && /\p{L}/u.test(value) && /\d/u.test(value);

export function remember(...values: (string | undefined)[]) {
  for (const value of values) if (value) secrets.add(value);
  profiles = build([...secrets]);
  failures = build([...secrets].filter(credentialLike)).journal;
}

const tokenNames =
  /^(?:COPILOT_GITHUB_TOKEN|GH_TOKEN|GITHUB_TOKEN|GITLAB_TOKEN|GLAB_TOKEN|GITLAB_ACCESS_TOKEN)$/iu;
export const rememberEnvironment = (env: NodeJS.ProcessEnv) =>
  remember(...Object.keys(env).map((name) => (tokenNames.test(name) ? env[name] : undefined)));
