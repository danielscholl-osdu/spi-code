// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { stripVTControlCharacters } from "node:util";
import type { CardIntent, IntentReceipt } from "@spi-code/contracts";
import type { Exec } from "@spi-code/core";
import { liveText } from "../exec/live-redactor.js";
import { neverStarted, type SendCredential } from "../exec/send-credential.js";

export const MERGE_SEND_TIMEOUT_MS = 30_000;
const REFUSED_STATUS = /^GraphQL: HTTP (400|401|403|404|422|429)\b[^\r\n]* \(mergePullRequest\)$/u;
const HEAD_REFUSAL =
  /^GraphQL: Head (?:sha|branch) was modified\.(?: Review and try the merge again\.)? \(mergePullRequest\)$/iu;
const AUTH_REQUIRED =
  /^(?:To get started with GitHub CLI, please run: {2}gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token\.|gh: To use GitHub CLI in automation, set the GH_TOKEN environment variable\.)$/u;
const BAD_FLAG = /^(?:unknown flag|flag needs an argument): --[\w-]+$/u;
const BAD_ARGUMENT_COUNT = /^accepts at most 1 arg\(s\), received (?:[2-9]|[1-9]\d+)$/u;

type MergeBinding = NonNullable<CardIntent["mergePr"]>;

export function mergeArgv({ repo, number, headSha }: Omit<MergeBinding, "baseSha">) {
  return ["pr", "merge", String(number), "-R", repo, "--merge", "--match-head-commit", headSha];
}

export async function sendMergePr(
  exec: Exec,
  argv: string[],
  credential: SendCredential,
  now = Date.now,
) {
  let sendEndedAt: number | undefined;
  let said = "";
  const result = await exec.runText("gh", argv, {
    env: { GH_FORCE_TTY: "true", GH_PROMPT_DISABLED: "1", GH_DEBUG: "" },
    credential,
    acceptNonZeroExit: true,
    timeoutMs: MERGE_SEND_TIMEOUT_MS,
    onExit: () => {
      sendEndedAt = now();
    },
    onOutput: (stream, chunk) => {
      if (stream !== "stderr") return;
      said += chunk;
    },
  });
  const exitCode = result.ok ? (result.exitCode ?? null) : null;
  if (exitCode !== null) sendEndedAt ??= now();
  // A clipped line must not acquire the beginning of a receipt or refusal.
  const stderr = liveText(said).slice(-4001);
  const output =
    stderr.length <= 4000
      ? stderr
      : stderr.startsWith("\n")
        ? stderr.slice(1)
        : `…${stderr.slice(2)}`;
  const receipt: IntentReceipt = {
    exitCode,
    ...(sendEndedAt !== undefined ? { sendEndedAt } : {}),
    ...(output ? { output } : {}),
  };
  const diagnostic = stripVTControlCharacters(said).trimEnd().split(/\r?\n/u).at(-1) ?? "";
  if (
    exitCode !== null &&
    exitCode !== 0 &&
    (REFUSED_STATUS.test(diagnostic) || HEAD_REFUSAL.test(diagnostic))
  )
    return { receipt, refusal: liveText(diagnostic).slice(0, 300) };
  const unsent = neverStarted(result);
  if (unsent) return { receipt, localRefusal: unsent, unsent };
  if (result.ok && !result.data.trim() && said.length <= 4000) {
    const text = stripVTControlCharacters(said).trimEnd().replace(/\r\n/gu, "\n");
    const first = text.split("\n", 1)[0] ?? "";
    if (exitCode === 4 && AUTH_REQUIRED.test(text))
      return { receipt, localRefusal: "gh is not signed in" };
    if (
      exitCode === 1 &&
      ((BAD_FLAG.test(first) && text.includes("\n\nUsage:  gh pr merge ")) ||
        BAD_ARGUMENT_COUNT.test(text))
    )
      return { receipt, localRefusal: `gh rejected its arguments: ${first}` };
  }
  return { receipt };
}
