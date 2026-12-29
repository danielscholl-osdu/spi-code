// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Exec, githubUrl, redact, templateDispatchRunId } from "@spi-code/core";
import { liveText } from "../exec/live-redactor.js";
import { neverStarted, type SendCredential } from "../exec/send-credential.js";

const POSITIVE_REFUSAL =
  /^could not create workflow dispatch event: HTTP (400|401|403|404|422|429)(?=[:\s(]|$)/u;
export const SEND_TIMEOUT_MS = 30_000;

function receiptUrls(stdout: string, repo: string): string[] {
  const ids = stdout.split(/\r?\n/u).flatMap((line) => {
    const id = templateDispatchRunId(repo, line.trim());
    return id ? [id] : [];
  });
  return [...new Set(ids)].map((id) => githubUrl(repo, `/actions/runs/${id}`));
}

// https://github.com/cli/cli/blob/v2.103.3/pkg/cmd/workflow/run/run.go
export async function dispatchSyncTemplate(
  exec: Exec,
  argv: string[],
  repo: string,
  credential: SendCredential,
  now?: () => number,
) {
  try {
    const output = { stdout: "", stderr: "" };
    const result = await exec.runText("gh", argv, {
      credential,
      acceptNonZeroExit: true,
      timeoutMs: SEND_TIMEOUT_MS,
      onOutput: (stream, chunk) => {
        output[stream] += chunk;
      },
    });
    const unsent = neverStarted(result);
    if (unsent) return { kind: "refused" as const, reason: unsent };
    const exitCode = result.ok ? (result.exitCode ?? null) : null;
    const urls = result.ok ? receiptUrls(result.data, repo) : [];
    const runUrl = exitCode === 0 && urls.length === 1 ? urls[0] : undefined;
    const stderr = result.ok ? result.stderr?.trim() : undefined;
    const refusal =
      exitCode !== 0 &&
      exitCode !== null &&
      urls.length === 0 &&
      stderr &&
      POSITIVE_REFUSAL.test(stderr);
    const diagnostic = result.ok
      ? [output.stdout, output.stderr].filter(Boolean).join("\n")
      : redact(result.error);
    const receipt = {
      exitCode,
      ...(now ? { sendEndedAt: now() } : {}),
      ...(runUrl ? { runUrl } : {}),
      ...(diagnostic ? { output: liveText(diagnostic).slice(0, 4000) } : {}),
    };
    if (refusal && stderr) {
      const reason = liveText(stderr).split("\n", 1)[0]?.slice(0, 300) ?? "";
      return { kind: "refused" as const, reason, receipt };
    }
    if (runUrl) return { kind: "accepted" as const, receipt };
    return {
      kind: "unknown" as const,
      receipt,
      reason:
        exitCode === 0 ? "dispatch receipt has no run URL" : "dispatch acceptance not confirmed",
    };
  } catch {
    return { kind: "unknown" as const, reason: "dispatch acceptance not confirmed" };
  }
}
