// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ExecResult, SYNC_TEMPLATE_WORKFLOW } from "@spi-code/core";
import { z } from "zod";
import { mergeArgv, sendMergePr } from "../cards/merge-pr-send.js";
import { dispatchSyncTemplate } from "../cards/sync-template-send.js";
import { neverStarted, type SendCredential, type SendExec } from "../exec/send-credential.js";
import { readSyncTemplateRef } from "../tools/sync-template.js";

const SEND_TIMEOUT_MS = 30_000;
// Any other status can follow a send GitHub took.
const HTTP_REFUSED = /HTTP (?:400|401|403|404|409|422|429)\b/u;
const RERUN_REFUSED = /^run \d+ cannot be rerun;/mu;
const reviewSchema = z.object({
  state: z.string(),
  commit_id: z.string(),
  submitted_at: z.string().optional(),
});

/** `unknown` is a send GitHub may have taken; `review` is when GitHub says it took an approval. */
export type Sent = "sent" | "unknown" | { refused: string } | { review: string | undefined };
export type Sending =
  | { verb: "send"; repo: string }
  | { verb: "merge" | "approve"; repo: string; number: number; head: string }
  | { verb: "rerun"; repo: string; run: number };

/** The only words kept or told of a refusal: GitHub's own text can hold anything. The first that fits. */
const REASONS: readonly (readonly [RegExp, string])[] = [
  [/gh executable not found/u, "gh was not found"],
  [/stopped before sending/u, "SPI Code was closing"],
  [/rate limit|HTTP 429\b/iu, "Too many requests, try later"],
  [/not signed in|HTTP 401\b/iu, "gh is not signed in"],
  [/approve your own pull request/iu, "You opened this pull request"],
  [/head (?:sha|branch) was modified/iu, "The pull request has new commits"],
  [/workflow is disabled|disabled workflow/iu, "The workflow is disabled"],
  [/cannot be rerun/iu, "The run can no longer be re-run"],
  [/HTTP 403\b/u, "Your account may not do this"],
  [/HTTP 404\b/u, "GitHub did not find it"],
];
const reason = (said: string) =>
  REASONS.find(([words]) => words.test(said))?.[1] ?? "GitHub refused it";
const refusal = (said: string) => ({ refused: reason(said) });

function result(ran: ExecResult<string>, refused: RegExp): Sent {
  const unsent = neverStarted(ran);
  if (unsent) return refusal(unsent);
  if (!ran.ok || ran.exitCode == null) return "unknown";
  if (ran.exitCode === 0) return "sent";
  return refused.test(ran.stderr ?? "") ? refusal(ran.stderr ?? "") : "unknown";
}

function reviewed(ran: ExecResult<string>, head: string): Sent {
  const sent = result(ran, HTTP_REFUSED);
  if (!ran.ok || sent === "unknown") return sent;
  // GitHub says why in the body, and gh's own line has the status.
  if (sent !== "sent") return refusal(`${ran.data} ${ran.stderr ?? ""}`);
  try {
    const review = reviewSchema.safeParse(JSON.parse(ran.data)).data;
    return review?.state === "APPROVED" && review.commit_id === head
      ? { review: review.submitted_at }
      : "unknown";
  } catch {
    return "unknown";
  }
}

/** Reads what a send needs first, so nothing is left to fail between the line on disk and GitHub. */
export async function prepareSend(
  exec: SendExec,
  sending: Sending,
): Promise<(() => Promise<Sent>) | { unready: string }> {
  const { repo, verb } = sending;
  const read = await exec.sendCredential("github.com").catch(() => undefined);
  if (!read?.ok) return { unready: "gh gave no GitHub sign-in" };
  const credential: SendCredential = read.data;
  const run = (args: string[]) =>
    exec.runText("gh", args, {
      credential,
      acceptNonZeroExit: true,
      timeoutMs: SEND_TIMEOUT_MS,
    });
  switch (verb) {
    case "send": {
      const ref = await readSyncTemplateRef(exec, repo, {});
      if (!ref || ref.startsWith("-")) return { unready: "The fork's default branch was not read" };
      const args = ["workflow", "run", SYNC_TEMPLATE_WORKFLOW, "-R", repo, "--ref", ref];
      return async () => {
        const { kind, ...sent } = await dispatchSyncTemplate(exec, args, repo, credential);
        if (kind === "refused" && "reason" in sent) return refusal(sent.reason);
        return kind === "accepted" ? "sent" : "unknown";
      };
    }
    case "merge":
      return async () => {
        const args = mergeArgv({ repo, number: sending.number, headSha: sending.head });
        const {
          receipt,
          refusal: refused,
          localRefusal,
        } = await sendMergePr(exec, args, credential);
        const said = refused ?? localRefusal;
        return said ? refusal(said) : receipt.exitCode === 0 ? "sent" : "unknown";
      };
    case "rerun": {
      const args = ["run", "rerun", String(sending.run), "--failed", "-R", repo];
      return async () =>
        result(await run(args), new RegExp(`${RERUN_REFUSED.source}|${HTTP_REFUSED.source}`, "mu"));
    }
    case "approve": {
      const { number, head } = sending;
      const path = `repos/${repo}/pulls/${number}/reviews`;
      const fields = ["-f", "event=APPROVE", "-f", `commit_id=${head}`];
      return async () => reviewed(await run(["api", "--method", "POST", path, ...fields]), head);
    }
  }
}
