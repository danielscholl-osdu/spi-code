// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { LifecycleData, LifecycleKind } from "./config.js";
import type { ReadRecord } from "./evidence/index.js";
import type { ServiceRunsFact } from "./service-runs.js";

// What the sweep read, before any judgment. The model module turns these into
// lines, incidents and the queue; nothing here is derived.

export interface CheckFact {
  id: number;
  name: string;
  workflow?: string;
  // A commit status one of the repository's own runs posted; its id is that run's and it has no job.
  posted?: true;
  // What the run said of a posted status.
  description?: string;
  runId?: number;
  status: string;
  conclusion?: string;
  startedAt?: string;
  completedAt?: string;
  url?: string;
}

export interface PrFact {
  repo: string;
  number: number;
  title: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  draft: boolean;
  draftUnread?: true;
  head: string;
  base: string;
  headSha: string;
  state?: string;
  baseSha?: string;
  headRepo?: string;
  baseRepo?: string;
  queueRequired?: boolean;
  // Null proves no entry. An omitted field says the queue entry was not read.
  queueEntry?: string | null;
  // The head commit's committer date; undefined unless the last commit read is the head.
  headAt?: string;
  // The template marker at the PR head: where a template-sync PR takes the fork.
  headMarker?: string;
  mergeState?: string;
  reviewDecision?: string;
  author?: string;
  // True when GitHub reads the author as a Bot (an app), undefined when not read.
  authorApp?: boolean;
  // GitHub's authorAssociation: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE...
  association?: string;
  labels: string[];
  // GitHub holds more labels, or more check contexts, than the page read.
  labelsCut?: true;
  checks: CheckFact[];
  checksCut?: true;
  reviewers?: { requested: string[]; latest: { login: string; state: string }[]; cut: boolean };
}

export interface IssueFact {
  repo: string;
  number: number;
  title: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  author?: string;
  association?: string;
  // Opened by a GitHub App, such as the sync engine.
  bot?: boolean;
  labels: string[];
  // The label list read is short of the issue's labels, so a label's absence is not proved.
  labelsCut?: true;
  comments: number;
  halt?: string;
}

// A merged or closed PR, for the 21-day history of each line's gates.
export interface PastPrFact {
  number: number;
  title: string;
  url: string;
  head: string;
  base: string;
  createdAt: string;
  updatedAt?: string;
  mergedAt?: string;
  closedAt?: string;
  author?: string;
  // The merge commit a merged PR left on its base; the one a main run is matched to.
  mergeSha?: string;
  templateCommit?: string;
}

export interface ClosedIssueFact extends IssueFact {
  closedAt?: string;
}

export interface PastIssueFact {
  number: number;
  url: string;
  createdAt: string;
  closedAt?: string;
  labels: string[];
}

export interface ReleaseFact {
  tag: string;
  at: string;
  url: string;
}

export type DeploymentRead = "unread" | "complete" | "capped";

export interface DeploymentFact {
  id?: string;
  runUrl?: string;
  // The job the deployment ran in; job ids are unique to one run attempt.
  jobId?: number;
  deploymentUrl?: string;
  createdAt: string;
  ref?: string;
  sha?: string;
  state?: string;
  statusAt?: string;
  // An INACTIVE deployment's last success or failure status before a newer one replaced it.
  endState?: string;
  endedAt?: string;
}

export interface Declaration {
  stackVersion?: string;
  location?: string;
  profile?: string;
  forks: string[];
}

export interface RepoFact {
  repo: string;
  url: string;
  autoMergeAllowed?: boolean;
  head?: { sha: string; at: string };
  release?: { tag: string; at: string; url: string };
  marker?: string;
  upstreamSha?: { sha: string; at: string };
  declaration?: Declaration;
  prs: PrFact[];
  issues: IssueFact[];
  // Open totals, which can exceed the page of PRs and issues read.
  openPrs?: number;
  prsUnread?: true;
  openIssues?: number;
  issuesUnread?: true;
  closedIssues?: ClosedIssueFact[];
  deployments: DeploymentFact[];
  deploymentRead?: DeploymentRead;
  pastPrs?: PastPrFact[];
  pastIssues?: PastIssueFact[];
  releases?: ReleaseFact[];
  // Cron expressions per lifecycle workflow, read from the workflow files on main.
  schedules?: Partial<Record<LifecycleKind, string[]>>;
  // Sync Template's cron expressions, read from the fork's workflow file on main.
  syncCrons?: string[];
}

export interface GithubList<T> {
  read: ReadRecord;
  data?: { rows: T[]; total?: number; wholeSince?: string | null };
}

export interface GithubLists {
  pullRequests: GithubList<PrFact>;
  issues: GithubList<IssueFact>;
  pastPrs: GithubList<PastPrFact>;
  closedIssues: GithubList<ClosedIssueFact>;
}

export interface GithubFacts {
  lists?: Record<string, GithubLists>;
  // How each program repository's lists were read, each apart from the others.
  programReads?: Record<string, Partial<Record<"pullRequests" | "issues" | "pastPrs", ReadRecord>>>;
  repos: Record<string, RepoFact>;
  planned: Record<string, boolean>;
  // `cost` is what this sweep's query spent, so the rib's own share is visible.
  rate?: { remaining: number; resetAt: string; cost?: number };
}

export type ScheduledTemplateRunState = "ended" | "running" | "never started" | "not read";

export interface RolloutReadFork {
  repo: string;
  slot: string | null;
  readAt: string | null;
  scheduledRun: ScheduledTemplateRunState;
  checksEnded: boolean;
}

export interface RolloutRead {
  at: string;
  templateMain: string | null;
  forks: Record<string, RolloutReadFork>;
}

export interface RolloutRun extends RunFact {
  /** When its newest attempt began. */
  startedAt?: string;
  /** The login that started it. */
  by?: string;
}

/** One template-sync pull request updated since the rollout's commit landed, open or not. */
export interface RolloutPull {
  number: number;
  url: string;
  state: string;
  base: string;
  branch: string;
  headSha: string;
  headAt?: string;
  marker?: string;
  closedAt?: string;
  mergedAt?: string;
  mergedBy?: string;
  mergeSha?: string;
  files: number;
  added: number;
  removed: number;
  mergeState: string;
  draft: boolean;
  decision?: string;
  /** Since when every read found GitHub still working out whether it merges. */
  unknownSince?: string;
  autoMerge: boolean;
  openThreads: number;
  reviews: { headSha: string; state: string; at: string; by?: string }[];
  /** Paths that keep it from being exactly the template, for this base and head; empty when it is. */
  exact?: { base: string; differs: string[] };
}

export interface RolloutPageFork {
  /** When the read began. */
  readAt: string;
  sync: RolloutRun[];
  /** Validation runs since the commit landed: pull requests and main. */
  validation: RolloutRun[];
  /** Older Validation runs since the commit were not read. */
  validationCut?: true;
  pulls: RolloutPull[];
  /** main's head, and the last commit there to change its template marker. */
  main: string;
  marked?: { sha: string; at: string; url: string; by?: string };
}

/** What the rollout page reads beside the sweep, for one osdu-spi commit. */
export interface RolloutPageFacts {
  target: string;
  /** osdu-spi main's head when it was last read. */
  templateMain?: string;
  /** osdu-spi's blobs at the commit, as "mode sha" by path. */
  tree?: Record<string, string>;
  forks: Record<string, RolloutPageFork>;
  /** Forks whose reads fail, and since when. */
  failing?: Record<string, string>;
  /** Median milliseconds of each step's last green runs. */
  usual?: Record<string, { at: string; sync?: number; checks?: number; main?: number }>;
}

export interface RunFact {
  id: number;
  name: string;
  path: string;
  event: string;
  status: string;
  conclusion?: string;
  createdAt: string;
  updatedAt: string;
  branch?: string;
  sha: string;
  title: string;
  url: string;
  attempt: number;
  /** What a poll read besides, to place the attempt in the sweep's run history. */
  polled?: { workflowId: number; startedAt?: string | undefined; prNumber?: number | undefined };
}

// An open PR from outside the repository, as a maintainer weighs approving its runs.
export interface OutsidePr {
  number: number;
  title: string;
  url: string;
  author: string;
  association: string;
  draft: boolean;
  headSha: string;
  files: string[];
  changedFiles: number;
  additions: number;
  deletions: number;
}

// `pr` is null when no open PR has the run's head any more, and absent when unread.
export interface WaitingRun extends RunFact {
  pr?: OutsidePr | null;
}

export interface StepFact {
  number: number;
  name: string;
  status: string;
  conclusion?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface JobDetail {
  id: number;
  name: string;
  status: string;
  conclusion?: string;
  startedAt?: string;
  completedAt?: string;
  url: string;
  steps: StepFact[];
  failedStep?: string;
  reason?: string;
  // Messages of failure-level annotations titled Environment; undefined while annotations are unread.
  environment?: string[];
  attempt?: number;
  // Whether its log was read; absent when the log was never asked for.
  log?: "read" | "failed";
}

// The fork workflows the sweep follows per repository.
export interface RunHistory {
  from?: string;
  complete: boolean;
}

export interface MainRepair {
  head: string;
  marker: string;
  mergeSha: string;
  mergeRun: number;
  mergeAttempt: number;
  run: number;
  attempt: number;
  sha: string;
}

export interface ForkRuns {
  history?: { sync: RunHistory; template: RunHistory; main?: RunHistory };
  sync: RunFact[];
  template: RunFact[];
  cascade: RunFact[];
  // A cut cascade list cannot establish that no run started.
  cascadeReadAt?: string | null;
  main: RunFact[];
  mainRepair?: MainRepair;
  // Jobs of the completed main runs read, newest first, by run id.
  mainRunJobs?: Record<string, JobDetail[]>;
  // Run attempts ("id#attempt") whose job list was cut or failed to read.
  mainJobsCut?: string[];
  // Jobs of the newest cascade run, read only when it failed.
  cascadeRunJobs?: Record<string, JobDetail[]>;
  /**
   * Jobs of the latest failed Sync Upstream run and of each run a failing Sync Build status names,
   * keyed by run id and its current attempt, so a run has one entry.
   */
  syncRunJobs?: Record<string, JobDetail[]>;
  /** Runs a failing Sync Build status names that are older than the `sync` list. */
  syncBuildRuns?: RunFact[];
  // fork_integration's head, read only while the newest cascade run failed.
  integration?: { sha: string; at: string };
}

export interface LifecycleRun extends RunFact {
  kind: LifecycleKind;
  jobs?: JobDetail[];
  target?: string;
}

export interface UpstreamCommit {
  sha: string;
  title: string;
  at: string;
  url: string;
  merge?: boolean;
  // First parent first; undefined on a commit kept from before they were read.
  parents?: string[];
}

export interface SyncRange {
  pr: number;
  fromSha: string;
  toSha: string;
  commits: UpstreamCommit[];
}

/** A merged sync's range and its compare's own record; no commits were read when that failed or was cut. */
export interface SyncRangeRead extends Omit<SyncRange, "commits"> {
  mergedAt: string;
  commits?: UpstreamCommit[];
  read?: ReadRecord;
}

export interface UpstreamFact {
  service: string;
  branch?: string;
  head?: { sha: string; at: string; url: string };
  synced?: string;
  evaluated?: string;
  lag?: number;
  commits: UpstreamCommit[];
  syncRange?: SyncRange;
}

export interface TemplateChange {
  sha: string;
  parent?: string;
  title: string;
  pr?: number;
  url: string;
  at: string;
}

export interface TemplateCompare {
  marker: string;
  head: string;
  label: string;
  aheadBy: number;
  shas: string[];
  changes: TemplateChange[];
  netPaths?: string[];
}

export interface TemplateSyncEvidence {
  head: string;
  forkHead: string;
  markerRead: boolean;
  marker?: string | null;
  observedAt: string;
  paths?: string[];
  pathRead: "complete" | "cut" | "retained" | "unread";
  tracked?: string[];
  treeRead: "complete" | "cut" | "retained" | "unread";
  codeowners?: boolean;
  notice?: boolean;
  dependabot?: boolean;
  dropped?: string[];
  approvalDismissalRead?: boolean;
  dismissesApproval?: boolean;
}

export interface TemplateDeltaFile {
  path: string;
  status: string;
  before?: string;
  after?: string;
  previousPath?: string;
}

export interface TemplateRequiredCheck {
  context: string;
  integrationId?: number;
}

export interface TemplateProofFact {
  repo: string;
  number: number;
  headSha: string;
  baseSha: string;
  mergeBaseSha?: string;
  pullState?: string;
  pullRefs?: { head: string; base: string; headRepo: string; baseRepo: string };
  autoMerge?: boolean;
  delta?: TemplateDeltaFile[];
  rules?: {
    codeOwnerReview: boolean;
    dismissStaleReviews: boolean;
    lastPushApproval: boolean;
    mergeQueueRequired?: boolean;
    strict: boolean;
    requiredChecks: TemplateRequiredCheck[];
  };
  reviews?: { headSha: string; state: string; reviewer?: number; authorAssociation?: string; submittedAt?: string }[];
  checks?: {
    runs: {
      context: string;
      conclusion?: string;
      status: string;
      appId?: number;
      appSlug?: string;
      title?: string;
    }[];
    statuses: { context: string; state: string }[];
  };
  operatorCodeOwner?: boolean;
  reads: {
    pull: string;
    delta: string[];
    rules: string;
    reviews: string;
    checks: string[];
    owner: string[];
  };
}

// The template paths .github/sync-config.json copies into every fork.
export interface SyncedPaths {
  dirs: string[];
  files: string[];
}

// What one fork's validate.yml decides about a path set: whether a push of it starts a run, and which
// changes are config-only and so borrow nothing (Check Paths).
export interface ValidationRules {
  pushIgnore: string[];
  configRegex: string;
  never: string[];
  legal: string[];
  // A config-only push still builds and takes a lane; false when the workflow says it never borrows.
  pushBorrowsConfigOnly: boolean;
}

export interface TemplateBorrowEvidence {
  forkHead: string;
  // validate.yml at the fork's main head, and at the open PR's head when the PR changes it.
  main?: { rules?: ValidationRules; read: string };
  pr?: { number: number; headSha: string; rules?: ValidationRules; read: string };
  // The fork's newest template merge, however old: its push delta and the validate.yml it ran.
  merge?: {
    number: number;
    sha: string;
    files?: { path: string; removed?: boolean }[];
    rules?: ValidationRules;
    reads: { rules: string; delta: string };
  };
  // The marker at the fork's latest release tag; null when the tag has none.
  release?: { tag: string; marker: string | null; read: string };
}

// One release of the template: its tag and every first-parent change since the release before it,
// newest first, so the first change is the release's own commit.
export interface TemplateRelease {
  tag: string;
  changes: TemplateChange[];
}

export interface TemplateFacts {
  latestTag?: string;
  mainAhead?: number;
  // The newest releases, newest first, and the first-parent changes on main past the newest one.
  releases?: TemplateRelease[];
  sinceRelease?: TemplateChange[];
  compares: Record<string, TemplateCompare>;
  targets?: Record<string, string>;
  markers?: Record<string, TemplateChange>;
  synced?: SyncedPaths;
  files?: Record<string, string[]>;
  templatePaths?: string[];
  syncs?: Record<string, TemplateSyncEvidence>;
  proofs?: Record<string, TemplateProofFact>;
  borrow?: Record<string, TemplateBorrowEvidence>;
}

export interface AuthFacts {
  gh: { ok: boolean; detail: string; scopes?: string[] };
  glab: { ok: boolean; detail: string };
}

// One area of the last sweep: the last good data, and the newest failure when
// the latest read did not succeed. A failed read never erases good data.
export interface Measured<T> {
  at?: string;
  data?: T;
  error?: string;
  errorAt?: string;
}

// An upstream change's paths; undefined until its diff was read, never an empty stand-in.
export interface DiffFact extends UpstreamCommit {
  paths?: string[];
  // The + and - lines of each pom.xml and .fossa.yml it changes.
  hunks?: Record<string, string[]>;
  cut?: true;
}

export interface MrFact {
  iid: number;
  title: string;
  author: string;
  draft: boolean;
  labels: string[];
  createdAt: string;
  updatedAt: string;
  headSha: string | null;
  url: string;
  mergeStatus?: string;
  hasConflicts?: boolean;
  paths?: string[];
  hunks?: Record<string, string[]>;
  cut?: true;
}

// An upstream MR merged to master since the fork was seeded.
export interface MergedMrFact {
  iid: number;
  title: string;
  url: string;
  mergedAt: string;
  headSha: string | null;
  paths?: string[];
  deleted?: string[];
  cut?: true;
}

export interface LibraryPins {
  osCoreCommon?: string;
  coreLibAzure?: string;
}

// A fork PR, open or merged since the seed, and the upstream MRs its body or commits cite.
export interface ForkPrFact {
  number: number;
  url: string;
  state: "open" | "merged";
  // "osdu/platform/system/partition!826"
  refs: string[];
}

export interface RadarFacts {
  services: Record<
    string,
    {
      project: string;
      mrs: MrFact[];
      queued: DiffFact[];
      // Undefined while unread; a list cut short by paging stays unread.
      merged?: MergedMrFact[];
      forkPrs?: ForkPrFact[];
      // Library pins read from the fork's root and Azure provider poms and upstream's root pom.
      pins?: { fork?: LibraryPins; upstream?: LibraryPins };
    }
  >;
  filters: Record<string, { sha: string; text: string }>;
  // The SPI fork labels on the M28 removal issues, by upstream project, and the milestone's due date.
  removal?: { due?: string; labels: Record<string, "pending" | "established"> };
  // The newest release of each library, from its GitLab tags.
  latest?: LibraryPins;
  // How many fork PRs and commit messages the port match read this time.
  portRead?: { prs: number; commits: number };
}

export type Severity = "critical" | "high" | "medium" | "low";

export interface DependencyAlertFact {
  number: number;
  severity: Severity;
  package: string;
  ecosystem: string;
  manifest: string;
  scope?: "runtime" | "development";
  // The first patched version; undefined while no fix is published.
  fixed?: string;
  advisory: string;
  cve?: string;
  summary: string;
  url: string;
  createdAt: string;
}

export interface CodeAlertFact {
  number: number;
  // Undefined for a rule that carries no security severity.
  severity?: Severity;
  ruleSeverity?: string;
  rule: string;
  description: string;
  /** The rule's help on one line, capped; absent in facts from an older sweep. */
  fullDescription?: string;
  /** The help differs from the scanner's: changed on one line, cut, or left out. */
  cut?: true;
  /** The help is the scanner's full_description byte for byte; an older sweep never says so. */
  verbatim?: true;
  /** The rule's tags, such as external/cwe/cwe-352. */
  tags?: string[];
  tool: string;
  path?: string;
  url: string;
  createdAt: string;
}

// A list is undefined when the repository does not show it to this token.
export interface RepoAlerts {
  dependabot?: DependencyAlertFact[];
  code?: CodeAlertFact[];
}

/** One alert list's own read; hidden is a list GitHub does not show this token, with no rows kept. */
export interface AlertSource<T> {
  read: ReadRecord;
  hidden?: true;
  rows?: T[];
}

export interface AlertSources {
  dependabot: AlertSource<DependencyAlertFact>;
  code: AlertSource<CodeAlertFact>;
}

// One fork as the stack declares it in `forks:`.
export interface FleetEntry {
  service: string;
  repo: string;
  canonicalSource?: string;
}

// A fork's repository variables the rib reads; null is a fork whose variables it cannot see.
export interface ForkVars {
  upstreamUrl?: string;
  syncMode?: string;
}

export interface FleetFacts {
  // Undefined when RIB_SPI_SERVICES_FILE pins the fleet.
  forks?: FleetEntry[];
  vars: Record<string, ForkVars | null>;
  varsAt?: string;
  // The sync's last handled SHA, read separately because an absent variable is normal.
  evaluated?: Record<string, string>;
  // The rollout file's text, null when it does not exist; undefined when RIB_SPI_ROLLOUT_FILE is set.
  rollout?: string | null;
  rolloutFrom?: string;
}

export interface RolloutStopFact {
  where: "PR" | "main";
  why: "real" | "environment";
  // When the failed run failed: the stop's length runs from here.
  at: string;
  run: number;
  url?: string;
  pr?: number;
  // The PR head that failed; its replacement carries another.
  head?: string;
  // The target the stopped fork failed at; a sync to it again repeats the failure.
  target?: string;
  // When the campaign began, so a retarget keeps the merges made before it.
  from?: string;
  // The target its green fix PR carried; a newer target makes that PR stale.
  fix?: string;
  // A stop before merge cleared at its fix PR's green; the fork stays in recovery until it settles.
  recovering?: true;
}

export interface Facts {
  fleet: Measured<FleetFacts>;
  github: Measured<GithubFacts>;
  runs: Measured<Record<string, ForkRuns>>;
  serviceRuns?: Record<string, ServiceRunsFact> | undefined;
  approvals: Measured<Record<string, WaitingRun[]>>;
  lifecycle: Measured<LifecycleData<LifecycleRun[]>>;
  details: Measured<Record<string, JobDetail>>;
  upstream: Measured<Record<string, UpstreamFact>>;
  /** The ranges of each fork's merged syncs before its newest. */
  syncRanges?: Record<string, SyncRangeRead[]> | undefined;
  radar: Measured<RadarFacts>;
  template: Measured<TemplateFacts>;
  auth: Measured<AuthFacts>;
  security: Measured<Record<string, RepoAlerts>>;
  securitySources?: Record<string, AlertSources> | undefined;
  /** The template rollout's proved stops by fork repository, kept until each fork settles on its fix. */
  rolloutStops?: Record<string, RolloutStopFact> | undefined;
  /** A retargeted campaign's start, kept after its stops clear until the merges made since it settle. */
  rolloutCampaign?: { from: string } | undefined;
  rolloutRead?: RolloutRead | undefined;
  rolloutPage?: RolloutPageFacts | undefined;
  sweep?: { at: string; ms: number; calls: number; errors: number };
}

export const AREAS = Object.freeze([
  "fleet",
  "github",
  "runs",
  "approvals",
  "lifecycle",
  "details",
  "upstream",
  "radar",
  "template",
  "auth",
  "security",
] as const);
export type AreaName = (typeof AREAS)[number];

export function emptyFacts(): Facts {
  return {
    fleet: {},
    github: {},
    runs: {},
    approvals: {},
    lifecycle: {},
    details: {},
    upstream: {},
    radar: {},
    template: {},
    auth: {},
    security: {},
  };
}
