// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Exec, jsonResult, tokenShapes } from "@spi-code/core";
import { createToolOutputRedactor } from "@spi-code/threads";

type Profiles = ReturnType<typeof createToolOutputRedactor>;
const secrets = new Set<string>();
/** The journal's and Copilot's redactors, with every value this process knows. Read it at each use. */
export let profiles: Profiles = createToolOutputRedactor([], tokenShapes);

/** The whole redactor, for text about to be cut, split or joined. */
export const liveText = (text: string) => profiles.journal.text(text);

/** The exec core reads through: a value the host knows is gone before core can cut a text that holds it. */
export function maskedExec(exec: Exec): Exec {
  const runText: Exec["runText"] = async (cmd, args, opts) => {
    const result = await exec.runText(cmd, args, opts);
    if (!result.ok) return result;
    const { data, stderr } = result;
    const known = { data: profiles.known(data), ...(stderr && { stderr: profiles.known(stderr) }) };
    return { ...result, ...known };
  };
  return {
    runText,
    runJSON: async (cmd, args, opts) => jsonResult(await runText(cmd, args, opts)),
  };
}

export function remember(...values: (string | undefined)[]) {
  for (const value of values) if (value) secrets.add(value);
  profiles = createToolOutputRedactor(secrets, tokenShapes);
}

const tokenNames =
  /^(?:COPILOT_GITHUB_TOKEN|GH_TOKEN|GITHUB_TOKEN|GITLAB_TOKEN|GLAB_TOKEN|GITLAB_ACCESS_TOKEN)$/iu;
export const rememberEnvironment = (env: NodeJS.ProcessEnv) =>
  remember(...Object.keys(env).map((name) => (tokenNames.test(name) ? env[name] : undefined)));
