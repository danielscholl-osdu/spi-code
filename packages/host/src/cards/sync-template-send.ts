// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Card } from "@spi-code/contracts";
import {
  type Exec,
  githubUrl,
  readTemplateActiveRuns,
  redact,
  SYNC_TEMPLATE_WORKFLOW,
  templateDispatchRunId,
} from "@spi-code/core";
import { journalOutputRedactor } from "@spi-code/threads";
import {
  neverStarted,
  readGithubSender,
  type SendCredential,
  type SendExec,
} from "../exec/send-credential.js";
import { ghScopeFix, ghStatus, missingGhScopes } from "../setup/status.js";
import { readSyncTemplateRef } from "../tools/sync-template.js";
import type { CardExecutor, IntentWriter } from "./store.js";
import {
  commitSha,
  currentnessFailure,
  readSyncMode,
  readTemplateMain,
} from "./sync-template-bindings.js";
import {
  type AdmissionOptions,
  admitTemplateWrite,
  bindingExec,
  type TemplateWriteBinding,
} from "./template-admission.js";

const POSITIVE_REFUSAL =
  /^could not create workflow dispatch event: HTTP (400|401|403|404|422|429)(?=[:\s(]|$)/u;
export const SEND_TIMEOUT_MS = 30_000;

interface Options extends AdmissionOptions {
  exec: SendExec;
  reconcile: (id: string) => void;
}

export async function bindSyncTemplate(
  card: Pick<Card, "target" | "bindings">,
  exec: SendExec,
  phase = false,
): Promise<TemplateWriteBinding> {
  const bindings = new Map(card.bindings.map(({ name, value }) => [name, value]));
  const main = commitSha.safeParse(bindings.get("templateMain"));
  const target = commitSha.safeParse(bindings.get("templateTarget"));
  const ref = bindings.get("workflowRef");
  const { repo } = card.target;
  const unread = (reason: string) => ({ kind: "unread" as const, reason });
  const fail = (reason: string) => ({ kind: "false" as const, reason });
  if (repo.split("/").some((part) => part === "." || part === "..")) return fail("fork not read");
  if (!main.success || !target.success || (!phase && (typeof ref !== "string" || !ref)))
    return unread("Sync Template bindings not read");

  const status = await ghStatus(exec).catch(() => undefined);
  if (!status) return unread("gh did not report its sign-in state.");
  if (status.state === "classic-token") {
    const missing = missingGhScopes(status.scopes ?? []);
    if (missing.length) return fail(ghScopeFix(missing));
  } else if (status.state !== "ready") {
    const reason = status.reason ?? "GitHub credentials not read";
    return status.state === "signed-out" || status.state === "scope-missing"
      ? fail(reason)
      : unread(reason);
  }
  const sender = await readGithubSender(exec);
  if ("unread" in sender) return unread(sender.unread);

  if (!phase) {
    const observedMain = await readTemplateMain(exec);
    if (!observedMain) return unread("template main not read");
    if (observedMain !== main.data)
      return fail(`template main moved ${main.data} to ${observedMain}`);
  }
  const active = await readTemplateActiveRuns(exec, repo);
  if (!active.ok) return unread("runs not read");
  const run = active.runs[0];
  if (run)
    return fail(`Sync Template run #${run.id} is ${run.status.replaceAll("_", " ")} (${run.url})`);

  const mode = await readSyncMode(exec, repo);
  if (!mode) return unread("SYNC_MODE not read");
  if (mode.mode === "mirror") return fail("SYNC_MODE changed to mirror");
  const observedRef = await readSyncTemplateRef(exec, repo, {});
  if (!observedRef) return unread("default branch not read");
  if (phase && observedRef.startsWith("-")) return fail("invalid default branch");
  if (!phase && observedRef !== ref) return fail(`default branch moved ${ref} to ${observedRef}`);
  const currentness = await currentnessFailure(exec, repo, main.data, target.data);
  if (currentness) return currentness;

  return {
    kind: "holds",
    intent: {
      argv: ["workflow", "run", SYNC_TEMPLATE_WORKFLOW, "-R", repo, "--ref", observedRef],
      bindings: phase
        ? [...card.bindings, { name: "workflowRef", value: observedRef }]
        : card.bindings,
      accountId: sender.accountId,
    },
    credential: sender.credential,
    borrow: "borrows",
  };
}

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
      ...(diagnostic ? { output: journalOutputRedactor.text(diagnostic).slice(0, 4000) } : {}),
    };
    if (refusal && stderr) {
      const [first = ""] = stderr.split("\n", 1);
      const reason = journalOutputRedactor.text(first).slice(0, 300);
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

async function send(
  exec: Exec,
  { argv, credential }: { argv: string[]; credential: SendCredential },
  repo: string,
  writes: IntentWriter,
) {
  try {
    writes.executing();
    const result = await dispatchSyncTemplate(exec, argv, repo, credential, Date.now);
    if (result.kind === "refused")
      writes.close({ state: "not applied", outcome: { reason: result.reason } }, result.receipt);
    else {
      if (result.receipt) writes.attachReceipt(result.receipt);
      if (result.kind === "unknown") writes.markUnknown({ reason: result.reason });
    }
  } catch {
    writes.markUnknown({ reason: "dispatch acceptance not confirmed" });
  }
}

export function syncTemplateSender(options: Options): CardExecutor {
  return async (card, writes) => {
    const admitted = await admitTemplateWrite(options, card, writes, (signal) =>
      bindSyncTemplate(card, bindingExec(options.exec, signal)),
    );
    if (!admitted) return;
    await send(options.exec, admitted, card.target.repo, writes);
    options.reconcile(card.id);
  };
}
