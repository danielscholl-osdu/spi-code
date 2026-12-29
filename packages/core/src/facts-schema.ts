// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { LIFECYCLE_WORKFLOWS, type LifecycleKind } from "./config.js";
import type { Facts } from "./facts.js";
import { serviceRunsFactSchema } from "./service-runs.js";
import { readRecordSchema } from "./sweep/record.js";

// Facts in facts.ts is the source of truth. The top level is closed; nested
// objects drop keys the type does not name, so an older snapshot still loads.

const LIFECYCLE_KINDS = Object.keys(LIFECYCLE_WORKFLOWS) as [LifecycleKind, ...LifecycleKind[]];
const lifecycleKind = z.enum(LIFECYCLE_KINDS);
const severity = z.enum(["critical", "high", "medium", "low"]);
const strings = z.array(z.string());
const hunks = z.record(z.string(), strings);
const commitAt = z.object({ sha: z.string(), at: z.string() });

function measured<T extends z.ZodType>(data: T) {
  return z.object({
    at: z.string().optional(),
    data: data.optional(),
    error: z.string().optional(),
    errorAt: z.string().optional(),
  });
}

const checkFact = z.object({
  id: z.number(),
  name: z.string(),
  workflow: z.string().optional(),
  posted: z.literal(true).optional(),
  description: z.string().optional(),
  runId: z.number().optional(),
  status: z.string(),
  conclusion: z.string().optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  url: z.string().optional(),
});

const prFact = z.object({
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  draft: z.boolean(),
  draftUnread: z.literal(true).optional(),
  head: z.string(),
  base: z.string(),
  headSha: z.string(),
  state: z.string().optional(),
  baseSha: z.string().optional(),
  headRepo: z.string().optional(),
  baseRepo: z.string().optional(),
  queueRequired: z.boolean().optional(),
  queueEntry: z.string().nullable().optional(),
  headAt: z.string().optional(),
  headMarker: z.string().optional(),
  mergeState: z.string().optional(),
  reviewDecision: z.string().optional(),
  author: z.string().optional(),
  authorApp: z.boolean().optional(),
  association: z.string().optional(),
  labels: strings,
  labelsCut: z.literal(true).optional(),
  checks: z.array(checkFact),
  checksCut: z.literal(true).optional(),
  reviewers: z.object({
    requested: strings,
    latest: z.array(z.object({ login: z.string(), state: z.string() })),
    cut: z.boolean(),
  }).optional(),
});

const issueFact = z.object({
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  author: z.string().optional(),
  association: z.string().optional(),
  bot: z.boolean().optional(),
  labels: strings,
  labelsCut: z.literal(true).optional(),
  comments: z.number(),
  halt: z.string().optional(),
});

const pastPrFact = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  head: z.string(),
  base: z.string(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
  mergedAt: z.string().optional(),
  closedAt: z.string().optional(),
  author: z.string().optional(),
  mergeSha: z.string().optional(),
  templateCommit: z.string().optional(),
});

const pastIssueFact = z.object({
  number: z.number(),
  url: z.string(),
  createdAt: z.string(),
  closedAt: z.string().optional(),
  labels: strings,
});

const releaseFact = z.object({ tag: z.string(), at: z.string(), url: z.string() });

const deploymentFact = z.object({
  id: z.string().optional(),
  runUrl: z.string().optional(),
  jobId: z.int().positive().optional(),
  deploymentUrl: z.string().optional(),
  createdAt: z.string(),
  ref: z.string().optional(),
  sha: z.string().optional(),
  state: z.string().optional(),
  statusAt: z.string().optional(),
  endState: z.string().optional(),
  endedAt: z.string().optional(),
});

const declaration = z.object({
  stackVersion: z.string().optional(),
  location: z.string().optional(),
  profile: z.string().optional(),
  forks: strings,
});

const repoFact = z.object({
  repo: z.string(),
  url: z.string(),
  autoMergeAllowed: z.boolean().optional(),
  head: commitAt.optional(),
  release: releaseFact.optional(),
  marker: z.string().optional(),
  upstreamSha: commitAt.optional(),
  declaration: declaration.optional(),
  prs: z.array(prFact),
  issues: z.array(issueFact),
  openPrs: z.number().optional(),
  prsUnread: z.literal(true).optional(),
  openIssues: z.number().optional(),
  issuesUnread: z.literal(true).optional(),
  closedIssues: z.array(issueFact.extend({ closedAt: z.string().optional() })).optional(),
  deployments: z.array(deploymentFact),
  deploymentRead: z.enum(["unread", "complete", "capped"]).optional(),
  pastPrs: z.array(pastPrFact).optional(),
  pastIssues: z.array(pastIssueFact).optional(),
  releases: z.array(releaseFact).optional(),
  schedules: z.partialRecord(lifecycleKind, strings).optional(),
  syncCrons: strings.optional(),
});

const githubList = <T extends z.ZodType>(row: T) => z.object({
  read: readRecordSchema,
  data: z.object({
    rows: z.array(row),
    total: z.int().nonnegative().optional(),
    wholeSince: z.iso.datetime({ offset: true }).nullable().optional(),
  }).optional(),
});

const githubFacts = z.object({
  lists: z.record(z.string(), z.object({
    pullRequests: githubList(prFact),
    issues: githubList(issueFact),
    pastPrs: githubList(pastPrFact),
    closedIssues: githubList(issueFact.extend({ closedAt: z.string().optional() })),
  })).optional(),
  programReads: z.record(z.string(), z.object({
    pullRequests: readRecordSchema.optional(),
    issues: readRecordSchema.optional(),
    pastPrs: readRecordSchema.optional(),
  })).optional(),
  repos: z.record(z.string(), repoFact),
  planned: z.record(z.string(), z.boolean()),
  rate: z
    .object({ remaining: z.number(), resetAt: z.string(), cost: z.number().optional() })
    .optional(),
});

export const runFact = z.object({
  id: z.number(),
  name: z.string(),
  path: z.string(),
  event: z.string(),
  status: z.string(),
  conclusion: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  branch: z.string().optional(),
  sha: z.string(),
  title: z.string(),
  url: z.string(),
  attempt: z.number(),
  polled: z.object({
    workflowId: z.number(), startedAt: z.string().optional(), prNumber: z.number().optional(),
  }).optional(),
});

const rolloutPull = z.object({
  number: z.number(),
  url: z.string(),
  state: z.string(),
  base: z.string(),
  branch: z.string(),
  headSha: z.string(),
  headAt: z.string().optional(),
  marker: z.string().optional(),
  closedAt: z.string().optional(),
  mergedAt: z.string().optional(),
  mergedBy: z.string().optional(),
  mergeSha: z.string().optional(),
  files: z.number(),
  added: z.number(),
  removed: z.number(),
  mergeState: z.string(),
  draft: z.boolean(),
  decision: z.string().optional(),
  unknownSince: z.string().optional(),
  autoMerge: z.boolean(),
  openThreads: z.number(),
  reviews: z.array(z.object({
    headSha: z.string(), state: z.string(), at: z.string(), by: z.string().optional(),
  })),
  exact: z.object({ base: z.string(), differs: strings }).optional(),
});
const rolloutRun = runFact.extend({ startedAt: z.string().optional(), by: z.string().optional() });
const rolloutPageFacts = z.object({
  target: z.string(),
  templateMain: z.string().optional(),
  tree: z.record(z.string(), z.string()).optional(),
  forks: z.record(z.string(), z.object({
    readAt: z.string(),
    sync: z.array(rolloutRun),
    validation: z.array(rolloutRun),
    validationCut: z.literal(true).optional(),
    pulls: z.array(rolloutPull),
    main: z.string(),
    marked: z.object({
      sha: z.string(), at: z.string(), url: z.string(), by: z.string().optional(),
    }).optional(),
  })),
  failing: z.record(z.string(), z.string()).optional(),
  usual: z.record(z.string(), z.object({
    at: z.string(), sync: z.number().optional(), checks: z.number().optional(), main: z.number().optional(),
  })).optional(),
});

const outsidePr = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  author: z.string(),
  association: z.string(),
  draft: z.boolean(),
  headSha: z.string(),
  files: strings,
  changedFiles: z.number(),
  additions: z.number(),
  deletions: z.number(),
});

const waitingRun = runFact.extend({ pr: outsidePr.nullable().optional() });

const stepFact = z.object({
  number: z.number(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
});

const jobDetail = z.object({
  id: z.number(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  url: z.string(),
  steps: z.array(stepFact),
  failedStep: z.string().optional(),
  reason: z.string().optional(),
  environment: strings.optional(),
  attempt: z.number().optional(),
  log: z.enum(["read", "failed"]).optional(),
});

const jobsByRun = z.record(z.string(), z.array(jobDetail));

const runHistory = z.object({ from: z.string().optional(), complete: z.boolean() });
const forkRuns = z.object({
  history: z.object({ sync: runHistory, template: runHistory, main: runHistory.optional() }).optional(),
  sync: z.array(runFact),
  template: z.array(runFact),
  cascade: z.array(runFact),
  cascadeReadAt: z.string().nullable().optional(),
  main: z.array(runFact),
  mainRepair: z.object({
    head: z.string(),
    marker: z.string(),
    mergeSha: z.string(),
    mergeRun: z.int().positive(),
    mergeAttempt: z.int().positive(),
    run: z.int().positive(),
    attempt: z.int().positive(),
    sha: z.string(),
  }).optional(),
  mainRunJobs: jobsByRun.optional(),
  mainJobsCut: z.array(z.string()).optional(),
  cascadeRunJobs: jobsByRun.optional(),
  syncRunJobs: jobsByRun.optional(),
  syncBuildRuns: z.array(runFact).optional(),
  integration: commitAt.optional(),
});

const lifecycleRun = runFact.extend({
  kind: lifecycleKind,
  jobs: z.array(jobDetail).optional(),
  target: z.string().optional(),
});

export const upstreamCommit = z.object({
  sha: z.string(),
  title: z.string(),
  at: z.string(),
  url: z.string(),
  merge: z.boolean().optional(),
  parents: z.array(z.string()).optional(),
});

const syncRange = z.object({
  pr: z.number(),
  fromSha: z.string(),
  toSha: z.string(),
  commits: z.array(upstreamCommit),
});

const upstreamFact = z.object({
  service: z.string(),
  branch: z.string().optional(),
  head: z.object({ sha: z.string(), at: z.string(), url: z.string() }).optional(),
  synced: z.string().optional(),
  evaluated: z.string().optional(),
  lag: z.number().optional(),
  commits: z.array(upstreamCommit),
  syncRange: syncRange.optional(),
});

const templateChange = z.object({
  sha: z.string(),
  parent: z.string().optional(),
  title: z.string(),
  pr: z.number().optional(),
  url: z.string(),
  at: z.string(),
});

const templateCompare = z.object({
  marker: z.string(),
  head: z.string(),
  label: z.string(),
  aheadBy: z.number(),
  shas: strings,
  changes: z.array(templateChange),
  netPaths: strings.optional(),
});

export const validationRules = z.object({
  pushIgnore: strings,
  configRegex: z.string(),
  never: strings,
  legal: strings,
  pushBorrowsConfigOnly: z.boolean(),
});
export const changedPath = z.object({ path: z.string(), removed: z.boolean().optional() });

const templateFacts = z.object({
  latestTag: z.string().optional(),
  mainAhead: z.number().optional(),
  releases: z.array(z.object({ tag: z.string(), changes: z.array(templateChange) })).optional(),
  sinceRelease: z.array(templateChange).optional(),
  compares: z.record(z.string(), templateCompare),
  targets: z.record(z.string(), z.string()).optional(),
  markers: z.record(z.string(), templateChange).optional(),
  synced: z.object({ dirs: strings, files: strings }).optional(),
  files: z.record(z.string(), strings).optional(),
  templatePaths: strings.optional(),
  borrow: z.record(
    z.string(),
    z.object({
      forkHead: z.string(),
      main: z.object({ rules: validationRules.optional(), read: z.string() }).optional(),
      pr: z.object({
        number: z.number(),
        headSha: z.string(),
        rules: validationRules.optional(),
        read: z.string(),
      }).optional(),
      merge: z.object({
        number: z.number(),
        sha: z.string(),
        files: z.array(changedPath).optional(),
        rules: validationRules.optional(),
        reads: z.object({ rules: z.string(), delta: z.string() }),
      }).optional(),
      release: z.object({
        tag: z.string(),
        marker: z.string().nullable(),
        read: z.string(),
      }).optional(),
    }),
  ).optional(),
  proofs: z.record(
    z.string(),
    z.object({
      repo: z.string(),
      number: z.number(),
      headSha: z.string(),
      baseSha: z.string(),
      mergeBaseSha: z.string().optional(),
      pullState: z.string().optional(),
      pullRefs: z.object({
        head: z.string(),
        base: z.string(),
        headRepo: z.string(),
        baseRepo: z.string(),
      }).optional(),
      autoMerge: z.boolean().optional(),
      delta: z
        .array(
          z.object({
            path: z.string(),
            status: z.string(),
            before: z.string().optional(),
            after: z.string().optional(),
            previousPath: z.string().optional(),
          }),
        )
        .optional(),
      rules: z
        .object({
          codeOwnerReview: z.boolean(),
          dismissStaleReviews: z.boolean(),
          lastPushApproval: z.boolean(),
          mergeQueueRequired: z.boolean().optional(),
          strict: z.boolean(),
          requiredChecks: z.array(
            z.object({ context: z.string(), integrationId: z.number().optional() }),
          ),
        })
        .optional(),
      reviews: z
        .array(z.object({
          headSha: z.string(),
          state: z.string(),
          reviewer: z.number().optional(),
          authorAssociation: z.string().optional(),
          submittedAt: z.string().optional(),
        }))
        .optional(),
      checks: z
        .object({
          runs: z.array(
            z.object({
              context: z.string(),
              conclusion: z.string().optional(),
              status: z.string(),
              appId: z.number().optional(),
              appSlug: z.string().optional(),
              title: z.string().optional(),
            }),
          ),
          statuses: z.array(z.object({ context: z.string(), state: z.string() })),
        })
        .optional(),
      operatorCodeOwner: z.boolean().optional(),
      reads: z.object({
        pull: z.string(),
        delta: strings,
        rules: z.string(),
        reviews: z.string(),
        checks: strings,
        owner: strings,
      }),
    }),
  ).optional(),
  syncs: z.record(
    z.string(),
    z.object({
      head: z.string(),
      forkHead: z.string(),
      markerRead: z.boolean(),
      marker: z.string().nullable().optional(),
      observedAt: z.string(),
      paths: strings.optional(),
      pathRead: z.enum(["complete", "cut", "retained", "unread"]),
      tracked: strings.optional(),
      treeRead: z.enum(["complete", "cut", "retained", "unread"]),
      codeowners: z.boolean().optional(),
      notice: z.boolean().optional(),
      dependabot: z.boolean().optional(),
      dropped: strings.optional(),
      approvalDismissalRead: z.boolean().optional(),
      dismissesApproval: z.boolean().optional(),
    }),
  ).optional(),
});

const authFacts = z.object({
  gh: z.object({ ok: z.boolean(), detail: z.string(), scopes: strings.optional() }),
  glab: z.object({ ok: z.boolean(), detail: z.string() }),
});

const diffFact = upstreamCommit.extend({
  paths: strings.optional(),
  hunks: hunks.optional(),
  cut: z.literal(true).optional(),
});

const mrFact = z.object({
  iid: z.number(),
  title: z.string(),
  author: z.string(),
  draft: z.boolean(),
  labels: strings,
  createdAt: z.string(),
  updatedAt: z.string(),
  headSha: z.string().nullable(),
  url: z.string(),
  mergeStatus: z.string().optional(),
  hasConflicts: z.boolean().optional(),
  paths: strings.optional(),
  hunks: hunks.optional(),
  cut: z.literal(true).optional(),
});

const mergedMrFact = z.object({
  iid: z.number(),
  title: z.string(),
  url: z.string(),
  mergedAt: z.string(),
  headSha: z.string().nullable(),
  paths: strings.optional(),
  deleted: strings.optional(),
  cut: z.literal(true).optional(),
});

const libraryPins = z.object({
  osCoreCommon: z.string().optional(),
  coreLibAzure: z.string().optional(),
});

const forkPrFact = z.object({
  number: z.number(),
  url: z.string(),
  state: z.enum(["open", "merged"]),
  refs: strings,
});

const radarFacts = z.object({
  services: z.record(
    z.string(),
    z.object({
      project: z.string(),
      mrs: z.array(mrFact),
      queued: z.array(diffFact),
      merged: z.array(mergedMrFact).optional(),
      forkPrs: z.array(forkPrFact).optional(),
      pins: z.object({ fork: libraryPins.optional(), upstream: libraryPins.optional() }).optional(),
    }),
  ),
  filters: z.record(z.string(), z.object({ sha: z.string(), text: z.string() })),
  removal: z
    .object({
      due: z.string().optional(),
      labels: z.record(z.string(), z.enum(["pending", "established"])),
    })
    .optional(),
  latest: libraryPins.optional(),
  portRead: z.object({ prs: z.number(), commits: z.number() }).optional(),
});

const dependencyAlertFact = z.object({
  number: z.number(),
  severity,
  package: z.string(),
  ecosystem: z.string(),
  manifest: z.string(),
  scope: z.enum(["runtime", "development"]).optional(),
  fixed: z.string().optional(),
  advisory: z.string(),
  cve: z.string().optional(),
  summary: z.string(),
  url: z.string(),
  createdAt: z.string(),
});

const codeAlertFact = z.object({
  number: z.number(),
  severity: severity.optional(),
  ruleSeverity: z.string().optional(),
  rule: z.string(),
  description: z.string(),
  fullDescription: z.string().optional(),
  cut: z.literal(true).optional(),
  verbatim: z.literal(true).optional(),
  tags: z.array(z.string()).optional(),
  tool: z.string(),
  path: z.string().optional(),
  url: z.string(),
  createdAt: z.string(),
});

const repoAlerts = z.object({
  dependabot: z.array(dependencyAlertFact).optional(),
  code: z.array(codeAlertFact).optional(),
});

const alertSource = <T extends z.ZodType>(row: T) => z.object({
  read: readRecordSchema, hidden: z.literal(true).optional(), rows: z.array(row).optional(),
});

const fleetFacts = z.object({
  forks: z
    .array(
      z.object({
        service: z.string(),
        repo: z.string(),
        canonicalSource: z.string().optional(),
      }),
    )
    .optional(),
  vars: z.record(
    z.string(),
    z.object({
      upstreamUrl: z.string().optional(),
      syncMode: z.string().optional(),
    }).nullable(),
  ),
  varsAt: z.string().optional(),
  evaluated: z.record(z.string(), z.string()).optional(),
  rollout: z.string().nullable().optional(),
  rolloutFrom: z.string().optional(),
});

const schema = z.strictObject({
  fleet: measured(fleetFacts),
  github: measured(githubFacts),
  runs: measured(z.record(z.string(), forkRuns)),
  serviceRuns: z.record(z.string(), serviceRunsFactSchema).optional(),
  approvals: measured(z.record(z.string(), z.array(waitingRun))),
  lifecycle: measured(z.strictObject({
    refresh: z.array(lifecycleRun), upgrade: z.array(lifecycleRun), sweeper: z.array(lifecycleRun),
    smoke: z.array(lifecycleRun).optional(), reset: z.array(lifecycleRun).optional(),
    retainedFrom: z.partialRecord(lifecycleKind, z.string().nullable()).optional(),
  })),
  details: measured(z.record(z.string(), jobDetail)),
  upstream: measured(z.record(z.string(), upstreamFact)),
  syncRanges: z.record(z.string(), z.array(syncRange.extend({
    mergedAt: z.string(), commits: z.array(upstreamCommit).optional(), read: readRecordSchema.optional(),
  }))).optional(),
  radar: measured(radarFacts),
  template: measured(templateFacts),
  auth: measured(authFacts),
  security: measured(z.record(z.string(), repoAlerts)),
  securitySources: z.record(z.string(), z.object({
    dependabot: alertSource(dependencyAlertFact), code: alertSource(codeAlertFact),
  })).optional(),
  rolloutStops: z.record(z.string(), z.object({
    where: z.enum(["PR", "main"]), why: z.enum(["real", "environment"]), at: z.string(),
    run: z.number(), url: z.string().optional(), pr: z.number().optional(), head: z.string().optional(),
    target: z.string().optional(), from: z.string().optional(), fix: z.string().optional(),
    recovering: z.literal(true).optional(),
  })).optional(),
  rolloutCampaign: z.object({ from: z.string() }).optional(),
  rolloutRead: z
    .object({
      at: z.string(),
      templateMain: z.string().nullable(),
      forks: z.record(
        z.string(),
        z.object({
          repo: z.string(),
          slot: z.string().nullable().default(null),
          readAt: z.string().nullable(),
          scheduledRun: z.enum(["ended", "running", "never started", "not read"]),
          checksEnded: z.boolean(),
        }),
      ),
    })
    .optional(),
  rolloutPage: rolloutPageFacts.optional(),
  sweep: z
    .object({ at: z.string(), ms: z.number(), calls: z.number(), errors: z.number() })
    .optional(),
});

// Identical, not merely mutually assignable: an optional field added to one side fails typecheck.
type Same<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const drift: Same<z.infer<typeof schema>, Facts> = true;
void drift;

/** Validates a whole Facts value at the sweep's commit, replay and load boundaries. */
export const factsSchema: z.ZodType<Facts> = schema;
