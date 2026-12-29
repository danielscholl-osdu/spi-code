// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Exec, ExecOptions } from "@spi-code/core";
import { expect, it } from "vitest";
import { sendCredential, sendToken } from "../../test/send-credential.js";
import { credentialKinds, showsCredential, splitFromEnd } from "../../test/split-tokens.js";
import { remember } from "../exec/live-redactor.js";
import { mergeArgv, sendMergePr } from "./merge-pr-send.js";

const argv = mergeArgv({ repo: "Azure/osdu-spi-legal", number: 84, headSha: "a".repeat(40) });
const noGhAuth =
  "To get started with GitHub CLI, please run:  gh auth login\n" +
  "Alternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n";
const ghUsage = "\nUsage:  gh pr merge [<number> | <url> | <branch>] [flags]\n\nFlags:\n";
const unused = { runJSON: () => Promise.reject(new Error("not used")) };
const answering = (stderr: string, exitCode: number): Exec => ({
  ...unused,
  async runText(_cmd, _args, opts) {
    opts?.onOutput?.("stderr", stderr);
    opts?.onExit?.();
    return { ok: true, data: "", stderr, exitCode };
  },
});

it("binds the merge to the exact head, with gh's prompts off", async () => {
  const calls: { cmd: string; args: string[]; opts: ExecOptions | undefined }[] = [];
  await sendMergePr(
    {
      ...unused,
      async runText(cmd, args, opts) {
        calls.push({ cmd, args, opts });
        return { ok: true, data: "", exitCode: 0 };
      },
    },
    argv,
    sendCredential,
  );
  expect(calls).toEqual([
    {
      cmd: "gh",
      args: [
        ...["pr", "merge", "84", "-R", "Azure/osdu-spi-legal"],
        ...["--merge", "--match-head-commit", "a".repeat(40)],
      ],
      opts: {
        env: { GH_FORCE_TTY: "true", GH_PROMPT_DISABLED: "1", GH_DEBUG: "" },
        credential: sendCredential,
        acceptNonZeroExit: true,
        timeoutMs: 30_000,
        onExit: expect.any(Function),
        onOutput: expect.any(Function),
      },
    },
  ]);
});

it.each([
  ...[400, 401, 403, 404, 422, 429].map(
    (status) => [`GraphQL: HTTP ${status}: rejected (mergePullRequest)`, true] as const,
  ),
  ["GraphQL: Head sha was modified. Review and try the merge again. (mergePullRequest)", true],
  ["GraphQL: HTTP 403: rejected (repository.pullRequest)", false],
  ["HTTP 403: Forbidden (https://api.github.com/graphql)", false],
  ["GraphQL: HTTP 500: unavailable (mergePullRequest)", false],
] as const)("handles only a proved send refusal: %s", async (stderr, refused) => {
  const sent = await sendMergePr(answering(`${stderr}\n`, 1), argv, sendCredential);
  expect(sent.refusal).toBe(refused ? stderr : undefined);
  expect(sent.receipt).toMatchObject({ exitCode: 1, output: `${stderr}\n` });
});

it.each([
  [4, noGhAuth, "gh is not signed in"],
  [
    1,
    `unknown flag: --match-head-commit\n${ghUsage}`,
    "gh rejected its arguments: unknown flag: --match-head-commit",
  ],
] as const)("names what gh itself refused at exit %i", async (exit, stderr, localRefusal) => {
  expect(await sendMergePr(answering(stderr, exit), argv, sendCredential)).toMatchObject({
    localRefusal,
  });
});

it("says when the merge never started", async () => {
  const exec: Exec = {
    ...unused,
    runText: async () => ({ ok: false, error: "spawn gh ENOENT", code: null, notStarted: true }),
  };
  expect(await sendMergePr(exec, argv, sendCredential)).toMatchObject({
    unsent: "gh executable not found",
    receipt: { exitCode: null },
  });
});

it("keeps the token it sends with out of the receipt", async () => {
  remember(sendToken);
  const { receipt } = await sendMergePr(answering(`token ${sendToken}\n`, 1), argv, sendCredential);
  expect(receipt.output).toMatch(/^token .?redacted.?$/mu);
});

it.each([
  [1, noGhAuth],
  [4, "HTTP 401: Bad credentials"],
  [1, "unknown flag: --match-head-commit"],
  [1, "error connecting to api.github.com"],
  [97, ""],
] as const)(
  "does not mistake an unproved Merge error at exit %i for a local refusal",
  async (exit, stderr) => {
    expect(await sendMergePr(answering(stderr, exit), argv, sendCredential)).toEqual({
      receipt: expect.anything(),
    });
  },
);

it.each([
  [null, false, ""],
  [null, false, "x"],
  [null, true, ""],
  [1, false, ""],
] as const)(
  "does not mistake an ambiguous spawn failure for a local refusal (%s, %s, %s)",
  async (code, exited, output) => {
    const exec: Exec = {
      ...unused,
      async runText(_cmd, _args, opts) {
        if (output) opts?.onOutput?.("stderr", output);
        if (exited) opts?.onExit?.();
        return { ok: false, code, error: "spawn gh ENOENT" };
      },
    };
    expect(await sendMergePr(exec, argv, sendCredential)).toEqual({
      receipt: expect.anything(),
    });
  },
);

it.each([
  [4, noGhAuth, "output"],
  [4, noGhAuth.padEnd(4_001, "\n"), ""],
  [4, `unknown flag: --match-head-commit\n${ghUsage}`, ""],
  [1, "accepts at most 1 arg(s), received 1\n", ""],
] as const)(
  "does not accept an invalid local refusal diagnosis (%s, %s)",
  async (exitCode, stderr, data) => {
    const exec: Exec = {
      ...unused,
      async runText(_cmd, _args, opts) {
        opts?.onOutput?.("stderr", stderr);
        opts?.onExit?.();
        return { ok: true, data, exitCode };
      },
    };
    expect(await sendMergePr(exec, argv, sendCredential)).toEqual({
      receipt: expect.anything(),
    });
  },
);

it.each(credentialKinds)("keeps no part of a %s where the receipt is cut", async (kind) => {
  for (const stderr of splitFromEnd(4000, kind)) {
    const exec: Exec = {
      ...unused,
      async runText(_cmd, _args, opts) {
        for (let at = 0; at < stderr.length; at += 1000)
          opts?.onOutput?.("stderr", stderr.slice(at, at + 1000));
        opts?.onExit?.();
        return { ok: true, data: "", exitCode: 1 };
      },
    };
    const { receipt } = await sendMergePr(exec, argv, sendCredential);
    expect(receipt.output).toMatch(/y{50}$/u);
    expect(receipt.output?.length).toBeLessThanOrEqual(4000);
    expect(showsCredential(receipt), receipt.output?.slice(0, 80)).toBe(false);
  }
});

it("decides a refusal on what GitHub said, not on the masked text", async () => {
  const send = (stderr: string) =>
    sendMergePr(
      {
        ...unused,
        async runText(_cmd, _args, opts) {
          opts?.onOutput?.("stderr", stderr);
          opts?.onExit?.();
          return { ok: true, data: "", exitCode: 1 };
        },
      },
      argv,
      sendCredential,
    );
  const key = (between: string) =>
    [`-----BEGIN ${"PRIVATE KEY"}-----`, "QZ".repeat(20), `-----END ${"PRIVATE KEY"}-----`].join(
      between,
    );
  const split = await send(`GraphQL: HTTP 403: ${key("\n")} (mergePullRequest)\n`);
  expect(split.receipt.output).toContain("GraphQL: HTTP 403: [redacted] (mergePullRequest)");
  expect(split).not.toHaveProperty("refusal");
  const whole = await send(`GraphQL: HTTP 403: ${key(" ")} (mergePullRequest)\n`);
  expect(whole.refusal).toBe("GraphQL: HTTP 403: [redacted] (mergePullRequest)");
});
