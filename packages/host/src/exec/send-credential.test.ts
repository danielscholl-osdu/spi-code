// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import { inspect } from "node:util";
import type { ExecOptions, ExecResult } from "@spi-code/core";
import { expect, it } from "vitest";
import { readSendCredential, SendCredential } from "./send-credential.js";

const TOKEN = "made-up-access-token";
const REFRESH = "made-up-refresh-token";
const GITLAB = "gitlab.example.invalid:8443";

const { signal } = new AbortController();
async function read(host: string, answer: ExecResult<string>) {
  const calls: [string, string[], ExecOptions | undefined][] = [];
  const remembered: string[] = [];
  const runText = async (tool: string, args: string[], opts?: ExecOptions) => {
    calls.push([tool, args, opts]);
    return answer;
  };
  const remember = (secret: string) => remembered.push(secret);
  const result = await readSendCredential({ runText }, host, "/forge", remember, signal);
  return { calls, remembered, result };
}
const said = (data: string): ExecResult<string> => ({ ok: true, data, exitCode: 0 });

it("reads gh's token for github.com, which goes to gh and Git and is never printed", async () => {
  const { calls, remembered, result } = await read("github.com", said(`${TOKEN}\n`));
  expect(calls).toEqual([
    ["gh", ["auth", "token", "--hostname", "github.com"], { cwd: "/forge", signal }],
  ]);
  expect(remembered).toEqual([TOKEN]);
  if (!result.ok) throw new Error(result.error);
  expect(result.data.env()).toMatchObject({ GH_HOST: "github.com", GH_TOKEN: TOKEN });
  expect(result.data.gitEnv()).toEqual({
    SPI_CODE_PUSH_USER: "x-access-token",
    SPI_CODE_PUSH_TOKEN: TOKEN,
  });
  const printed = [inspect(result, { depth: null, showHidden: true }), JSON.stringify(result)];
  for (const text of [...printed, ...result.data.gitArgs()]) expect(text).not.toContain(TOKEN);
});

it("reads glab's sign-in as Git would, and keeps the refresh token only to redact it", async () => {
  const { calls, remembered, result } = await read(
    GITLAB,
    said(
      `capability[]=authtype\r\noauth_refresh_token=${REFRESH}\npassword=${TOKEN}\nusername=oauth2\n`,
    ),
  );
  expect(calls).toEqual([
    [
      "glab",
      ["auth", "git-credential", "get"],
      { cwd: "/forge", signal, stdin: `protocol=https\nhost=${GITLAB}\n\n` },
    ],
  ]);
  expect(remembered).toEqual([TOKEN, REFRESH]);
  if (!result.ok) throw new Error(result.error);
  expect(result.data.gitEnv()).toEqual({
    SPI_CODE_PUSH_USER: "oauth2",
    SPI_CODE_PUSH_TOKEN: TOKEN,
  });
});

it.each([
  ["github.com", said("\n"), "gh gave no token for github.com."],
  ["github.com", said("two\nlines"), "gh gave no token for github.com."],
  [GITLAB, said("username=glab\n"), `glab gave no token for ${GITLAB}.`],
  [GITLAB, said(`password=${TOKEN}\n`), `glab gave no token for ${GITLAB}.`],
  [GITLAB, { ok: false, error: "exit 1", code: 1 } as const, "exit 1"],
])("gives no sign-in for %s from an answer without one", async (host, answer, error) => {
  expect((await read(host, answer)).result).toMatchObject({ ok: false, error });
});

it("answers Git itself, for its own host only", async () => {
  const token = `${TOKEN}%s$HOME"'`;
  const credential = new SendCredential(GITLAB, "oauth2", token);
  const fill = (host: string) =>
    new Promise<string>((resolve) => {
      const child = execFile(
        "git",
        ["-c", "credential.helper=", ...credential.gitArgs(), "credential", "fill"],
        {
          env: {
            PATH: process.env.PATH ?? process.env.Path,
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "spi-code-no-such-config",
            GIT_TERMINAL_PROMPT: "0",
            GIT_ASKPASS: "",
            ...credential.gitEnv(),
          },
        },
        (_error, stdout) => resolve(stdout),
      );
      child.stdin?.end(`protocol=https\nhost=${host}\n\n`);
    });
  expect((await fill(GITLAB)).split(/\r?\n/u)).toEqual(
    expect.arrayContaining(["username=oauth2", `password=${token}`]),
  );
  expect(await fill("other.invalid")).not.toContain(TOKEN);
});
