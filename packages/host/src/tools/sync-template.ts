// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdir } from "node:fs/promises";
import {
  buildModel,
  carriesTemplateTarget,
  classifyPr,
  DECLARATION_PATH,
  type Exec,
  type ExecOptions,
  envelopeOf,
  GITLAB_EVERY_MS,
  githubUrl,
  type ReadRecord,
  readTemplateActiveRuns,
  SWEEP_MS,
  SYNC_TEMPLATE_WORKFLOW,
  TEMPLATE_REPO,
  templatePosition,
} from "@spi-code/core";
import type { TurnRequest } from "@spi-code/threads";
import { z } from "zod";
import type { CardStore } from "../cards/store.js";
import type { ActionEvidence, LatestSweep } from "../threads/context/sweep.js";
import type { ResolveCardFork } from "./card-offers.js";
import { buildGatedTool } from "./registry.js";
import { SYNC_TEMPLATE_TOOL, type ToolMetadata } from "./tool-names.js";

const metadata = {
  name: SYNC_TEMPLATE_TOOL,
  tier: "Change",
  milestone: "M4",
} satisfies ToolMetadata;
export const syncTemplateDescription = {
  name: metadata.name,
  description: "Check a fork and raise a Sync Template card for the operator to decide.",
  tier: metadata.tier,
} as const;

type RefReadOptions = Pick<ExecOptions, "cwd" | "signal">;
interface Dependencies {
  readonly cards: Pick<CardStore, "raise" | "liveCard">;
  readonly latest: LatestSweep;
  readonly exec: Pick<Exec, "runJSON">;
  readonly forgeCwd: string;
}

const repoSchema = z.object({
  default_branch: z
    .string()
    .min(1)
    .refine((name) => !/\s/u.test(name)),
});

export async function readSyncTemplateRef(
  exec: Pick<Exec, "runJSON">,
  repo: string,
  options: RefReadOptions,
): Promise<string | undefined> {
  try {
    const result = await exec.runJSON("gh", ["api", `repos/${repo}`], {
      ...options,
      timeoutMs: 15_000,
    });
    if (!result.ok) return undefined;
    const parsed = repoSchema.safeParse(result.data);
    return parsed.success ? parsed.data.default_branch : undefined;
  } catch {
    return undefined;
  }
}

const liveCardReason = "This fork already has a live card.";
const refused = (reason: string) => ({ raised: false as const, reason });
const observedRun = ({ id, status, url }: { id: number; status: string; url: string }) => ({
  raised: false as const,
  reason: `Sync Template run #${id} is ${status.replaceAll("_", " ")}`,
  runUrl: url,
});

function evidenceAt(records: readonly ReadRecord[], now: number, intervalMs = SWEEP_MS) {
  const envelope = envelopeOf(records, { intervalMs, now });
  return {
    fresh:
      envelope.state === "fresh" &&
      !records.some((record) => record.retainedFrom !== undefined || record.inferred),
    lastRead: envelope.observedAt ?? "never",
  };
}

function unread(area: string, at: { lastRead: string }) {
  return refused(`${area} not read (last read: ${at.lastRead})`);
}

type Eligibility =
  | { main: string; target: string }
  | (ReturnType<typeof refused> & { prUrl?: string });

function savedEligibility(source: ActionEvidence, repo: string): Eligibility {
  const { facts, context, reads } = source;
  const now = context.clock.now();
  const area = (name: keyof typeof reads, test: (record: ReadRecord) => boolean) =>
    (reads[name] ?? []).filter((record) => test(record) || record.object === name);
  const fleet = evidenceAt(
    area(
      "fleet",
      (record) =>
        record.object === DECLARATION_PATH ||
        (record.source === "file" && record.object === context.paths.servicesFile),
    ),
    now.getTime(),
  );
  if (!fleet.fresh) return unread("fleet", fleet);
  const repository = facts.github.data?.repos[repo];
  if (!repository || !context.fleet.forks.some((fork) => fork.repo === repo))
    return refused("fork not read");

  const variables = facts.fleet.data?.vars[repo];
  const variableRead = evidenceAt(
    area("fleet", (record) => record.source === repo && record.object === "actions/variables"),
    now.getTime(),
    GITLAB_EVERY_MS,
  );
  if (!variableRead.fresh || !variables) return unread("sync mode", variableRead);
  if (variables.syncMode === "mirror") return refused("mirror: never runs Sync Template");

  const prRead = facts.github.data?.lists?.[repo]?.pullRequests.read;
  const githubAreaReads = (reads.github ?? []).filter(({ object }) => object === "github");
  const prs = evidenceAt(prRead ? [prRead, ...githubAreaReads] : [], now.getTime());
  if (
    !prs.fresh ||
    repository.prsUnread ||
    repository.openPrs === undefined ||
    repository.prs.length !== repository.openPrs ||
    repository.prs.some(({ labelsCut }) => labelsCut)
  )
    return unread("GitHub PRs", prs);
  const runs = evidenceAt(
    area("runs", (record) => record.source === repo && record.object === "fork-runs"),
    now.getTime(),
  );
  if (!runs.fresh || !facts.runs.data?.[repo]) return unread("fork runs", runs);

  const templateReads = area(
    "template",
    (record) =>
      !record.object.startsWith("borrow:") &&
      !record.object.startsWith("proof:") &&
      (record.source === TEMPLATE_REPO || record.source === repo || record.object === repo),
  );
  const template = evidenceAt(templateReads, now.getTime());
  if (!template.fresh) return unread("template", template);
  const githubRepo = (name: string) =>
    evidenceAt(
      area("github", (record) => record.source === "github" && record.object === name),
      now.getTime(),
    );
  const head = githubRepo(TEMPLATE_REPO);
  if (!head.fresh) return unread("template", head);
  const sweepModel = buildModel(
    facts,
    now,
    { reads: { ...reads, template: templateReads } },
    context,
  ).template;
  const row = sweepModel.rows.find((candidate) => candidate.repo === repo);
  if (!row) return refused("fork not read");
  if (
    !sweepModel.head ||
    !sweepModel.target ||
    !/^(?:[a-f\d]{40}|[a-f\d]{64})$/iu.test(sweepModel.head.sha)
  )
    return unread("template", template);
  if (row.behind === undefined || !githubRepo(repo).fresh) return refused("behind not read");

  const templatePrs = repository.prs.filter((pr) => classifyPr(pr) === "template");
  for (const pr of templatePrs) {
    if (templatePosition(sweepModel, pr.headMarker) === undefined)
      return refused(`template PR marker not read (PR #${pr.number})`);
    if (carriesTemplateTarget(sweepModel, pr.headMarker)) {
      return { ...refused(`template PR #${pr.number} already carries the target`), prUrl: pr.url };
    }
  }
  if (row.behind === 0 || templatePrs.length === 0) {
    const projection = sweepModel.nextSyncProjection?.forks.find(
      ({ service }) => service === row.service,
    );
    if (!projection || projection.state === "unknown" || projection.state === "stale")
      return refused("projection not read");
    if (projection.state !== "stage") {
      return refused(
        row.behind === 0 ? `already current at ${row.marker}` : "not projected to stage",
      );
    }
  }
  return { main: sweepModel.head.sha, target: sweepModel.target.sha };
}

export function syncTemplateTool(
  { cards, latest, exec, forgeCwd }: Dependencies,
  fork: string | ResolveCardFork,
  { threadId, signal }: Pick<TurnRequest, "threadId" | "signal">,
) {
  async function raise(repo: string) {
    const existing = cards.liveCard(repo);
    if (existing) return { ...refused(liveCardReason), ...existing };
    const sweep = latest();
    if (!sweep) return refused("not read yet");
    const source = sweep.actionEvidence;
    const observed = source?.facts.runs.data?.[repo]?.template.find(
      ({ status }) => status !== "completed",
    );
    if (observed) return observedRun(observed);
    const service = source?.context.fleet.forks.find((fork) => fork.repo === repo)?.id;
    const visual = sweep.view.briefing.places?.find(({ place }) => place === "engineering")?.visual;
    const dispatched =
      visual?.kind === "rollout" &&
      visual.projection?.forks.some(
        (fork) => fork.service === service && fork.stage === "dispatching",
      );
    const options = { cwd: forgeCwd, signal };
    const targeted = await mkdir(forgeCwd, { recursive: true, mode: 0o700 }).then(
      () => readTemplateActiveRuns(exec, repo, options),
      () => ({ ok: false as const, runs: [] }),
    );
    const run = targeted.runs[0];
    if (run) return observedRun(run);
    if (dispatched)
      return {
        ...refused("Sync Template dispatched"),
        workflowUrl: githubUrl(repo, `/actions/workflows/${SYNC_TEMPLATE_WORKFLOW}`),
      };
    if (!source) return refused("fleet not read (last read: never)");
    const eligibility = savedEligibility(source, repo);
    if (!("main" in eligibility)) return eligibility;
    if (!targeted.ok) {
      const savedRuns =
        source.reads.runs?.filter(
          ({ source: owner, object }) => owner === repo && object === "fork-runs",
        ) ?? [];
      return unread("fork runs", evidenceAt(savedRuns, source.context.clock.now().getTime()));
    }
    const ref = await readSyncTemplateRef(exec, repo, options);
    if (!ref) return refused("default branch not read");
    signal.throwIfAborted();
    const result = cards.raise({
      threadId,
      tool: metadata.name,
      tier: "change",
      target: { repo, label: repo },
      args: {},
      bindings: [
        { name: "templateMain", value: eligibility.main },
        { name: "templateTarget", value: eligibility.target },
        { name: "workflowRef", value: ref },
        { name: "noActiveRun", value: true },
        { name: "notMirror", value: true },
        { name: "laneRoom", value: "checked on approval" },
      ],
    });
    if (!result.raised) return "reason" in result ? result : { ...result, reason: liveCardReason };
    return { raised: true, id: result.card.id, state: result.card.state, reason: "waiting on you" };
  }

  const calls = new Map<string, ReturnType<typeof raise>>();
  function call(
    repo: string,
    { sessionId, toolCallId }: { sessionId: string; toolCallId: string },
  ) {
    const key = JSON.stringify([sessionId, toolCallId]);
    const existing = calls.get(key);
    if (existing) return existing;
    const result = raise(repo);
    calls.set(key, result);
    return result;
  }

  if (typeof fork === "string")
    return buildGatedTool(
      metadata,
      z.strictObject({}),
      () => ({ allowed: true }),
      (_args, invocation) => call(fork, invocation),
      syncTemplateDescription.description,
    );

  return buildGatedTool(
    metadata,
    z.strictObject({ fork: z.string().min(1).describe("Fleet service ID or GitHub owner/repo") }),
    () => ({ allowed: true }),
    ({ fork: name }, invocation) => {
      const selected = fork(name);
      return "repo" in selected ? call(selected.repo, invocation) : refused(selected.reason);
    },
    syncTemplateDescription.description,
  );
}
