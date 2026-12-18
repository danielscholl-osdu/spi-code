// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { stripVTControlCharacters } from "node:util";
import type { Card } from "@spi-code/contracts";
import {
  type Exec,
  evaluateTemplateMerge,
  Gh,
  projectTemplateMerges,
  type ReadRecord,
  readDispatchAccount,
  readMergePull,
  readTemplateMergeProof,
} from "@spi-code/core";
import type { ActionEvidence } from "../threads/context/sweep.js";
import { mergePrArgs } from "../tools/merge-pr.js";
import type { CardExecutor, IntentWriter } from "./store.js";
import { commitSha, readSyncMode } from "./sync-template-bindings.js";
import {
  type AdmissionOptions,
  admitTemplateWrite,
  bindingExec,
  type TemplateWriteBinding,
} from "./template-admission.js";

const SEND_TIMEOUT_MS = 30_000;
const REFUSED_STATUS = /^GraphQL: HTTP (400|401|403|404|422|429)\b[^\r\n]* \(mergePullRequest\)$/u;
const HEAD_REFUSAL =
  /^GraphQL: Head (?:sha|branch) was modified\.(?: Review and try the merge again\.)? \(mergePullRequest\)$/iu;

interface Options extends AdmissionOptions {
  exec: Exec;
  latest: () => ActionEvidence | undefined;
  reconcile: (id: string) => void;
}

async function bind(
  card: Card,
  exec: Exec,
  latest: Options["latest"],
): Promise<TemplateWriteBinding> {
  const { repo } = card.target;
  const args = mergePrArgs.safeParse(card.args);
  const bindings = new Map(card.bindings.map(({ name, value }) => [name, value]));
  const head = commitSha.safeParse(bindings.get("headSha"));
  const base = commitSha.safeParse(bindings.get("baseSha"));
  if (
    !args.success ||
    !head.success ||
    !base.success ||
    repo.split("/").some((part) => part === "." || part === "..")
  )
    return { reason: "Merge PR bindings not read." };
  const { number } = args.data;
  const mergePr = { repo, number, headSha: head.data, baseSha: base.data };
  const source = latest();
  if (!source?.context.fleet.forks.some((fork) => fork.repo === repo))
    return { reason: "Fleet fork not read." };

  const clock = source.context.clock;
  const gh = new Gh(exec);
  const [live, sync, accountId] = await Promise.all([
    readMergePull(gh, repo, number, clock.now()).catch(() => undefined),
    readSyncMode(exec, repo),
    readDispatchAccount(exec).catch(() => undefined),
  ]);
  if (!live) return { reason: "Pull request not read." };
  const observedAt = clock.now();
  const collected = await readTemplateMergeProof(gh, repo, live.pr, observedAt);
  const current = latest();
  if (!current?.context.fleet.forks.some((fork) => fork.repo === repo))
    return { reason: "Fleet fork not read." };
  const projected = projectTemplateMerges(current.facts, current.context, current.reads);
  const held = projected.pullRequests.find(
    (row) => row.repo === repo && row.number === number,
  )?.held;
  const syncVariablesRead: ReadRecord = {
    source: repo,
    object: "actions/variables",
    observedAt: observedAt.toISOString(),
    completeness: { kind: "complete" },
  };
  const evaluated = evaluateTemplateMerge({
    pr: live.pr,
    prRead: live.prRead,
    ...(live.forkHead === undefined ? {} : { forkHead: live.forkHead }),
    repo,
    ...(held ? { held } : {}),
    binding: mergePr,
    ...(collected.proof ? { proof: collected.proof } : {}),
    proofReads: collected.reads,
    ...(sync
      ? {
          syncVariables: sync.mode === undefined ? {} : { syncMode: sync.mode },
          syncVariablesRead,
        }
      : {}),
    now: clock.now().getTime(),
  });
  if (!evaluated.eligible) return { reason: evaluated.heldReason ?? "Merge bindings not proved." };
  if (live.pr.headMarker !== bindings.get("templateCommit"))
    return { reason: "Template commit moved or is not read." };
  if (!accountId) return { reason: "GitHub account id not read." };
  const { borrow } = collected;
  return {
    intent: {
      argv: [
        "pr",
        "merge",
        String(number),
        "-R",
        repo,
        "--merge",
        "--match-head-commit",
        head.data,
      ],
      mergePr,
      bindings: card.bindings,
      accountId,
    },
    borrow:
      !borrow.proved.run || !borrow.proved.merge
        ? "unread"
        : !borrow.run
          ? "no run"
          : borrow.merge
            ? "borrows"
            : "no borrow",
  };
}

async function send(exec: Exec, argv: string[], writes: IntentWriter) {
  writes.executing();
  let sendEndedAt: number | undefined;
  let stderr = "";
  const result = await exec.runText("gh", argv, {
    env: { GH_FORCE_TTY: "true", GH_PROMPT_DISABLED: "1", GH_DEBUG: "" },
    acceptNonZeroExit: true,
    timeoutMs: SEND_TIMEOUT_MS,
    onExit: () => {
      sendEndedAt = Date.now();
    },
    onOutput: (stream, chunk) => {
      if (stream !== "stderr") return;
      stderr = (stderr + chunk).slice(-4001);
    },
  });
  const exitCode = result.ok ? (result.exitCode ?? null) : null;
  if (exitCode !== null) sendEndedAt ??= Date.now();
  // A clipped line must not acquire the beginning of a receipt or refusal.
  const output =
    stderr.length <= 4000
      ? stderr
      : stderr.startsWith("\n")
        ? stderr.slice(1)
        : `…${stderr.slice(2)}`;
  const receipt = {
    exitCode,
    ...(sendEndedAt !== undefined ? { sendEndedAt } : {}),
    ...(output ? { output } : {}),
  };
  const diagnostic = stripVTControlCharacters(output).trimEnd().split(/\r?\n/u).at(-1) ?? "";
  if (
    exitCode !== null &&
    exitCode !== 0 &&
    (REFUSED_STATUS.test(diagnostic) || HEAD_REFUSAL.test(diagnostic))
  )
    writes.close({ state: "not applied", outcome: { reason: diagnostic.slice(0, 300) } }, receipt);
  else writes.attachReceipt(receipt);
}

export function mergePrSender(options: Options): CardExecutor {
  return async (card, writes) => {
    const intent = await admitTemplateWrite(options, writes, (signal) =>
      bind(card, bindingExec(options.exec, signal), options.latest),
    );
    if (!intent) return;
    try {
      await send(options.exec, intent.argv, writes);
    } catch {
      writes.markUnknown({ reason: "Merge acceptance not confirmed." });
    }
    options.reconcile(card.id);
  };
}
