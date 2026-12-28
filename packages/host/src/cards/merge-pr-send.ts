// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { stripVTControlCharacters } from "node:util";
import type { Card, CardIntent, IntentReceipt } from "@spi-code/contracts";
import {
  buildModel,
  type Exec,
  evaluateTemplateMerge,
  Gh,
  projectTemplateMerges,
  type ReadRecord,
  readMergePull,
  readTemplateMergeProof,
} from "@spi-code/core";
import { journalOutputRedactor } from "@spi-code/threads";
import {
  neverStarted,
  readGithubSender,
  type SendCredential,
  type SendExec,
} from "../exec/send-credential.js";
import { pressedTemplateMerges, templateMergeBorrow } from "../sweep/template-dispatch.js";
import type { ActionEvidence, LatestSweep } from "../threads/context/sweep.js";
import { mergePrArgs } from "../tools/merge-pr.js";
import type { CardExecutor, CardStore } from "./store.js";
import { commitSha, readSyncMode } from "./sync-template-bindings.js";
import {
  type AdmissionOptions,
  admitTemplateWrite,
  bindingExec,
  type TemplateWriteBinding,
} from "./template-admission.js";

export const MERGE_SEND_TIMEOUT_MS = 30_000;
const REFUSED_STATUS = /^GraphQL: HTTP (400|401|403|404|422|429)\b[^\r\n]* \(mergePullRequest\)$/u;
const HEAD_REFUSAL =
  /^GraphQL: Head (?:sha|branch) was modified\.(?: Review and try the merge again\.)? \(mergePullRequest\)$/iu;
const AUTH_REQUIRED =
  /^(?:To get started with GitHub CLI, please run: {2}gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token\.|gh: To use GitHub CLI in automation, set the GH_TOKEN environment variable\.)$/u;
const BAD_FLAG = /^(?:unknown flag|flag needs an argument): --[\w-]+$/u;
const BAD_ARGUMENT_COUNT = /^accepts at most 1 arg\(s\), received (?:[2-9]|[1-9]\d+)$/u;

interface Options extends AdmissionOptions {
  cards: AdmissionOptions["cards"] & Pick<CardStore, "listCards">;
  exec: SendExec;
  latest: LatestSweep;
  reconcile: (id: string) => void;
}

type MergeBinding = NonNullable<CardIntent["mergePr"]>;
type MergeRow = ReturnType<typeof projectTemplateMerges>["pullRequests"][number];

export function mergeArgv({ repo, number, headSha }: MergeBinding) {
  return ["pr", "merge", String(number), "-R", repo, "--merge", "--match-head-commit", headSha];
}

export async function bindMergePr(
  mergePr: MergeBinding,
  bindings: Card["bindings"],
  exec: SendExec,
  evidence: () => { source: ActionEvidence; row: () => MergeRow | undefined } | undefined,
  approvedBefore?: number,
): Promise<TemplateWriteBinding & { merged?: true }> {
  const { repo, number, headSha, baseSha } = mergePr;
  const binding = bindings.find(({ name }) => name === "templateCommit");
  const source = evidence()?.source;
  if (!source?.context.fleet.forks.some((fork) => fork.repo === repo))
    return { kind: "unread", reason: "Fleet fork not read." };

  const clock = source.context.clock;
  const gh = new Gh(exec);
  const [live, sync, sender] = await Promise.all([
    readMergePull(gh, repo, number, clock.now()).catch(() => undefined),
    readSyncMode(exec, repo),
    readGithubSender(exec),
  ]);
  if (!live) return { kind: "unread", reason: "Pull request not read." };
  const observedAt = clock.now();
  const collected = await readTemplateMergeProof(gh, repo, live.pr, observedAt);
  const current = evidence();
  if (!current?.source.context.fleet.forks.some((fork) => fork.repo === repo))
    return { kind: "unread", reason: "Fleet fork not read." };
  const row = current.row();
  const now = clock.now();
  const held = row?.held;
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
    ...(approvedBefore !== undefined
      ? { approvedBefore, rolloutHolds: [] }
      : row
        ? { rolloutHolds: row.rolloutHolds }
        : {}),
    binding: { headSha, baseSha },
    ...(collected.proof ? { proof: collected.proof } : {}),
    proofReads: collected.reads,
    ...(sync
      ? {
          syncVariables: sync.mode === undefined ? {} : { syncMode: sync.mode },
          syncVariablesRead,
        }
      : {}),
    now: +now,
  });
  const unread = (reason: string) => ({ kind: "unread" as const, reason });
  const fail = (reason: string) => ({ kind: "false" as const, reason });
  const observedMarker = commitSha.safeParse(live.pr.headMarker);
  const approvedMarker = commitSha.safeParse(binding?.value);
  if (approvedBefore !== undefined) {
    if (live.pr.state === "MERGED") return { ...fail("already merged on GitHub"), merged: true };
    if (evaluated.phaseRefusals?.length)
      return fail([...new Set(evaluated.phaseRefusals)].join("; "));
    if (
      observedMarker.success &&
      approvedMarker.success &&
      observedMarker.data !== approvedMarker.data
    )
      return fail(`on ${observedMarker.data.slice(0, 7)}, not ${approvedMarker.data.slice(0, 7)}`);
    if (!evaluated.eligible) return unread(evaluated.heldReason ?? "Merge bindings not proved.");
  }
  if (!evaluated.eligible) {
    const disproved = evaluated.bindingHolds.filter(
      (hold) => !hold.unread && !row?.rolloutHolds.includes(hold),
    );
    if (disproved.length)
      return fail([...new Set(disproved.map(({ reason }) => reason))].join(". "));
    return unread(evaluated.heldReason ?? "Merge bindings not proved.");
  }
  if (!observedMarker.success || !approvedMarker.success)
    return unread("Template commit moved or is not read.");
  if (observedMarker.data !== approvedMarker.data)
    return fail("Template commit moved or is not read.");
  if ("unread" in sender) return unread(`${sender.unread}.`);
  const { borrow } = collected;
  return {
    kind: "holds",
    intent: {
      argv: mergeArgv(mergePr),
      mergePr,
      bindings,
      accountId: sender.accountId,
    },
    credential: sender.credential,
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

export function mergeBinding(card: Card) {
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
    return;
  return { repo, number: args.data.number, headSha: head.data, baseSha: base.data };
}

export async function sendMergePr(
  exec: Exec,
  argv: string[],
  credential: SendCredential,
  now = Date.now,
) {
  let sendEndedAt: number | undefined;
  let stderr = "";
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
      stderr += chunk;
    },
  });
  const exitCode = result.ok ? (result.exitCode ?? null) : null;
  if (exitCode !== null) sendEndedAt ??= now();
  // A clipped line must not acquire the beginning of a receipt or refusal.
  const said = journalOutputRedactor.text(stderr);
  const output =
    said.length <= 4000
      ? said
      : said.at(-4001) === "\n"
        ? said.slice(-4000)
        : `…${said.slice(-3999)}`;
  const receipt: IntentReceipt = {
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
    return { receipt, refusal: journalOutputRedactor.text(diagnostic).slice(0, 300) };
  const unsent = neverStarted(result);
  if (unsent) return { receipt, localRefusal: unsent, unsent };
  if (result.ok && !result.data.trim() && stderr.length <= 4000) {
    const text = stripVTControlCharacters(stderr).trimEnd().replace(/\r\n/gu, "\n");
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

export function mergePrSender(options: Options): CardExecutor {
  return async (card, writes) => {
    const admitted = await admitTemplateWrite(
      options,
      card,
      writes,
      (signal) => {
        const target = mergeBinding(card);
        if (!target)
          return Promise.resolve({ kind: "unread", reason: "Merge PR bindings not read." });
        return bindMergePr(target, card.bindings, bindingExec(options.exec, signal), () => {
          const sweep = options.latest();
          const source = sweep?.actionEvidence;
          if (!sweep || !source) return;
          return {
            source,
            row: () => {
              const { facts, context, reads, modelReads } = source;
              const now = context.clock.now();
              const pressed = pressedTemplateMerges(options.cards.listCards(), sweep.view.sweptAt);
              const model = buildModel(
                facts,
                now,
                { reads: modelReads ?? reads, pressed },
                context,
              );
              return projectTemplateMerges(facts, context, reads, +now, model).pullRequests.find(
                (row) => row.repo === target.repo && row.number === target.number,
              );
            },
          };
        });
      },
      () => {
        const binding = mergeBinding(card);
        return binding ? templateMergeBorrow(options.latest()?.actionEvidence, binding) : "unread";
      },
    );
    if (!admitted) return;
    try {
      writes.executing();
      const { argv, credential } = admitted;
      const { receipt, refusal, unsent } = await sendMergePr(options.exec, argv, credential);
      if (unsent) writes.close({ state: "not applied", outcome: { reason: unsent } });
      else if (refusal)
        writes.close({ state: "not applied", outcome: { reason: refusal } }, receipt);
      else writes.attachReceipt(receipt);
    } catch {
      writes.markUnknown({ reason: "Merge acceptance not confirmed." });
    }
    options.reconcile(card.id);
  };
}
