// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Exec, type ExecResult, readDispatchAccount } from "@spi-code/core";

const GITHUB = "github.com";
// Git runs this through its own shell on every platform, so nothing but Git's environment holds the token.
const HELPER =
  '!f() { test "$1" = get && printf "username=%s\\npassword=%s\\n" "$SPI_CODE_PUSH_USER" "$SPI_CODE_PUSH_TOKEN"; }; f';

/** One host's sign-in, read before a send so that ending the send cannot lose a renewed one. */
export class SendCredential {
  readonly #username: string;
  readonly #token: string;

  constructor(
    readonly host: string,
    username: string,
    token: string,
  ) {
    this.#username = username;
    this.#token = token;
  }

  /** gh uses this before the sign-in it stores, and never renews it. */
  env(): Record<string, string> {
    return {
      GH_HOST: this.host,
      GH_TOKEN: this.#token,
      // gh runs Git, whose trace can hold named variables. Only "0" beats a target in Git's config.
      GIT_TRACE2: "0",
      GIT_TRACE2_PERF: "0",
      GIT_TRACE2_EVENT: "0",
    };
  }

  gitArgs(): string[] {
    const helper = `credential.https://${this.host}.helper`;
    return ["-c", `${helper}=`, "-c", `${helper}=${HELPER}`];
  }

  gitEnv(): Record<string, string> {
    return { SPI_CODE_PUSH_USER: this.#username, SPI_CODE_PUSH_TOKEN: this.#token };
  }
}

/** The forge tools, and the sign-in a send carries. */
export interface SendExec extends Exec {
  sendCredential(host: string, signal?: AbortSignal): Promise<ExecResult<SendCredential>>;
}

/** The account comes from the token the send carries, so a switch of accounts cannot part them. */
export async function readGithubSender(exec: SendExec) {
  const read = await exec.sendCredential(GITHUB).catch(() => undefined);
  if (!read?.ok) return { unread: "GitHub token not read" };
  const credential = read.data;
  const accountId = await readDispatchAccount({
    ...exec,
    runJSON: (cmd, args, opts) => exec.runJSON(cmd, args, { ...opts, credential }),
  }).catch(() => undefined);
  return accountId ? { credential, accountId } : { unread: "GitHub account id not read" };
}

/** Why a send that never ran did not start, or undefined for one that ran. */
export function neverStarted(result: ExecResult<string>): string | undefined {
  if (result.ok || !result.notStarted) return;
  return result.error === "spawn gh ENOENT" ? "gh executable not found" : "stopped before sending";
}

/** Reads the stored sign-in of gh or glab, which renews it when it is due and is left to finish. */
export async function readSendCredential(
  exec: Pick<Exec, "runText">,
  host: string,
  cwd: string,
  remember: (secret: string) => void,
  signal?: AbortSignal,
): Promise<ExecResult<SendCredential>> {
  const github = host === GITHUB;
  const opts = { cwd, ...(signal ? { signal } : {}) };
  const read = github
    ? await exec.runText("gh", ["auth", "token", "--hostname", host], opts)
    : await exec.runText("glab", ["auth", "git-credential", "get"], {
        ...opts,
        stdin: `protocol=https\nhost=${host}\n\n`,
      });
  if (!read.ok) return read;
  const fields = new Map(
    read.data.split(/\r?\n/u).map((line) => {
      const at = line.indexOf("=");
      return [line.slice(0, at), line.slice(at + 1)] as const;
    }),
  );
  const token = github ? read.data.trim() : (fields.get("password") ?? "");
  const username = github ? "x-access-token" : (fields.get("username") ?? "");
  for (const secret of [token, fields.get("oauth_refresh_token")]) if (secret) remember(secret);
  return /^[\x21-\x7e]+$/u.test(token) && username
    ? { ok: true, data: new SendCredential(host, username, token) }
    : { ok: false, error: `${github ? "gh" : "glab"} gave no token for ${host}.`, code: null };
}
