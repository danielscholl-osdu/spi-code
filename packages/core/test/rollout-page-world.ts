// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutBinding } from "@spi-code/contracts";
import { ROLLOUT_PATH } from "../src/collect/fleet.js";
import { fleetOf, TEMPLATE_REPO } from "../src/config.js";
import { createContext } from "../src/context.js";
import type { ReadRecord } from "../src/evidence/index.js";
import type {
  CheckFact,
  Facts,
  PrFact,
  RolloutPageFork,
  RolloutPull,
  RolloutRun,
} from "../src/facts.js";
import {
  mayPress,
  nextMoves,
  type RolloutHeld,
  type RolloutSend,
  rolloutPage,
  unsettledSends,
} from "../src/model/rollout-page/index.js";
import type { SweepReads } from "../src/sweep/index.js";
import {
  capturedLiveFacts,
  githubEvidence,
  LIVE_NOW,
  landFix,
  liveServices,
  required,
  runsEvidence,
  templateEvidence,
} from "./live-template.js";

const MINUTE = 60_000;
const FORKS = [
  "partition",
  "entitlements",
  "legal",
  "schema",
  "file",
  "storage",
  "indexer",
  "search",
] as const;
export type Service = (typeof FORKS)[number];
export const T = "e".repeat(40);
const T_AT = "2026-12-10T10:00:00.000Z";
export const repoOf = (service: string) => `Azure/osdu-spi-${service}`;
const sha = (text: string) =>
  [...text]
    .reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 0xffffffff, 7)
    .toString(16)
    .padStart(40, "0");
const complete = { kind: "complete" as const };

export interface PullOptions extends Partial<RolloutPull> {
  approved?: boolean;
  checks?: "none" | "running" | "passed" | "failed";
  other?: Partial<CheckFact>;
  proof?: Record<string, unknown>;
}

/** A small fleet after a template change landed, each fork put where one line of the table is about. */
export class World {
  readonly facts: Facts;
  readonly reads: Record<"github" | "template" | "runs" | "fleet", ReadRecord[]>;
  readonly context;
  held: RolloutHeld = { sends: [] };
  now = LIVE_NOW;
  private id = 50_000;

  constructor(lanes = 5) {
    const facts = capturedLiveFacts();
    landFix(facts, T_AT, T);
    const services = liveServices.filter(({ id }) => FORKS.includes(id as Service));
    this.facts = facts;
    const rollout = {
      schema: 1,
      lanes,
      ordering: [{ service: "search", after: ["storage", "indexer"] }],
    };
    facts.fleet = {
      at: LIVE_NOW.toISOString(),
      data: { ...facts.fleet.data, rollout: JSON.stringify(rollout) } as never,
    };
    this.context = createContext({
      fleet: fleetOf(services),
      clock: { now: () => LIVE_NOW },
      rollout: { lanes: rollout.lanes, ordering: rollout.ordering },
    });
    facts.rolloutPage = {
      target: T,
      templateMain: T,
      forks: {},
      usual: Object.fromEntries(
        services.map(({ repo }) => [
          repo,
          { at: T_AT, sync: MINUTE, checks: MINUTE, main: 20 * MINUTE },
        ]),
      ),
    };
    for (const { repo } of services) {
      const fact = required(facts.github.data?.repos[repo]);
      Object.assign(fact, { prs: [], openPrs: 0, pastPrs: [] });
      const runs = required(facts.runs.data?.[repo]);
      Object.assign(runs, {
        main: [],
        template: [],
        cascade: [],
        sync: [],
        history: {
          main: { complete: true },
          sync: { complete: true },
          template: { complete: true },
        },
      });
      required(facts.rolloutPage).forks[repo] = {
        readAt: this.ago(1),
        sync: [],
        validation: [],
        pulls: [],
        main: required(fact.head).sha,
      };
      required(facts.template.data?.syncs?.[repo]).paths = ["build/acceptance.Dockerfile"];
    }
    this.reads = {
      github: githubEvidence(facts),
      template: templateEvidence(facts),
      runs: runsEvidence(),
      fleet: [
        {
          source: TEMPLATE_REPO,
          object: ROLLOUT_PATH,
          observedAt: LIVE_NOW.toISOString(),
          completeness: complete,
        },
      ],
    };
  }

  ago(minutes: number): string {
    return new Date(this.now.getTime() - minutes * MINUTE).toISOString();
  }
  readAgo(minutes: number): void {
    const observedAt = this.ago(minutes);
    for (const area of ["github", "fleet", "runs"] as const) {
      this.reads[area] = this.reads[area].map((read) => ({ ...read, observedAt }));
    }
  }
  row(service: Service): RolloutPageFork {
    return required(this.facts.rolloutPage?.forks[repoOf(service)]);
  }
  fact(service: Service) {
    return required(this.facts.github.data?.repos[repoOf(service)]);
  }
  run(over: Partial<RolloutRun>, minutes: number, took = 5): RolloutRun {
    const running = over.status !== undefined && over.status !== "completed";
    const id = this.id++;
    return {
      id,
      name: "Validation",
      path: ".github/workflows/validate.yml",
      event: "push",
      status: "completed",
      ...(running ? {} : { conclusion: "success" }),
      createdAt: this.ago(minutes),
      startedAt: this.ago(minutes),
      updatedAt: this.ago(running ? 0 : minutes - took),
      branch: "main",
      sha: sha("run"),
      title: "run",
      url: `https://github.com/Azure/osdu-spi/actions/runs/${id}`,
      attempt: 1,
      by: "octocat",
      ...over,
    };
  }
  /** A run only the sweep's own lists hold. */
  swept(service: Service, list: "main" | "template", run: RolloutRun): void {
    const runs = required(this.facts.runs.data?.[repoOf(service)]);
    runs[list] = [run, ...runs[list]];
  }
  syncRun(over: Partial<RolloutRun>, minutes: number, took = 1): RolloutRun {
    return this.run(
      {
        name: "Sync Template",
        path: ".github/workflows/sync-template.yml",
        event: "workflow_dispatch",
        ...over,
      },
      minutes,
      took,
    );
  }
  sync(service: Service, minutes: number, over: Partial<RolloutRun> = {}, took = 1): RolloutRun {
    const run = this.syncRun(over, minutes, took);
    this.row(service).sync.unshift(run);
    return run;
  }
  pull(service: Service, options: PullOptions = {}): RolloutPull {
    const { approved, checks = "passed", other, proof, ...over } = options;
    const repo = repoOf(service);
    const number = over.number ?? 900 + FORKS.indexOf(service);
    const headSha = over.headSha ?? sha(`${service}-head`);
    const row = this.row(service);
    const pull: RolloutPull = {
      number,
      url: `https://github.com/${repo}/pull/${number}`,
      state: "OPEN",
      base: "main",
      branch: "template-sync/20261210",
      headSha,
      headAt: this.ago(60),
      marker: T,
      files: 1,
      added: 2,
      removed: 1,
      mergeState: "BLOCKED",
      draft: false,
      decision: "REVIEW_REQUIRED",
      autoMerge: false,
      openThreads: 0,
      reviews: [],
      exact: { base: row.main, differs: [] },
      ...(approved
        ? {
            decision: "APPROVED",
            mergeState: "CLEAN",
            reviews: [{ headSha, state: "APPROVED", at: this.ago(5), by: "octocat" }],
          }
        : {}),
      ...over,
    };
    row.pulls.unshift(pull);
    const run =
      checks === "none"
        ? undefined
        : this.run(
            {
              event: "pull_request",
              branch: pull.branch,
              sha: headSha,
              ...(checks === "running"
                ? { status: "in_progress" }
                : { conclusion: checks === "failed" ? "failure" : "success" }),
            },
            checks === "running" ? 6 : 55,
            15,
          );
    if (run) row.validation.unshift(run);
    const check = {
      id: number,
      name: "Deploy and Test",
      workflow: "Validation",
      ...(run ? { runId: run.id } : {}),
      status: checks === "running" ? "IN_PROGRESS" : "COMPLETED",
      ...(checks === "running" ? {} : { conclusion: checks === "failed" ? "FAILURE" : "SUCCESS" }),
    };
    if (pull.state !== "OPEN") return pull;
    const fact = this.fact(service);
    fact.prs = [
      {
        repo,
        number,
        title: "chore: sync template",
        url: pull.url,
        createdAt: this.ago(60),
        updatedAt: this.ago(30),
        draft: pull.draft,
        head: pull.branch,
        headRepo: repo,
        base: "main",
        headSha,
        state: "OPEN",
        headMarker: pull.marker,
        mergeState: pull.mergeState,
        reviewDecision: pull.decision,
        author: "osdu-spi-automation",
        authorApp: true,
        labels: ["template-sync"],
        checks: [
          ...(run ? [check] : []),
          ...(other
            ? [{ id: 1, name: "Lint", workflow: "Lint", status: "COMPLETED", ...other }]
            : []),
        ],
      } as PrFact,
    ];
    fact.openPrs = 1;
    const template = required(this.facts.template.data);
    const objects = ["pull", "delta", "rules", "reviews", "checks", "statuses"].map(
      (kind) => `proof:${repo}#${number}:${kind}`,
    );
    this.reads.template.push(
      ...objects.map((object) => ({
        source: TEMPLATE_REPO,
        object,
        observedAt: LIVE_NOW.toISOString(),
        completeness: complete,
      })),
    );
    const [pullRead = "", delta = "", rules = "", reviews = "", checksRead = "", statuses = ""] =
      objects;
    template.proofs = {
      ...template.proofs,
      [`${repo}#${number}`]: {
        repo,
        number,
        headSha,
        baseSha: row.main,
        mergeBaseSha: row.main,
        autoMerge: false,
        delta: [],
        rules: {
          codeOwnerReview: true,
          dismissStaleReviews: true,
          lastPushApproval: true,
          strict: true,
          requiredChecks: [{ context: "Deploy and Test" }],
        },
        reviews: approved ? [{ headSha, state: "APPROVED" }] : [],
        checks: {
          runs: [{ context: "Deploy and Test", status: "COMPLETED", conclusion: "SUCCESS" }],
          statuses: [],
        },
        reads: {
          pull: pullRead,
          delta: [delta],
          rules,
          reviews,
          checks: [checksRead, statuses],
          owner: [],
        },
        ...proof,
      },
    };
    return pull;
  }
  /** Its pull request merged; `run` is main CI's own, absent when none has shown. */
  merge(
    service: Service,
    minutes: number,
    run?: Partial<RolloutRun>,
    took = 20,
  ): RolloutRun | undefined {
    const mergeSha = sha(`${service}-merge`);
    const at = this.ago(minutes);
    const pull = this.pull(service, {
      state: "MERGED",
      mergedAt: at,
      closedAt: at,
      mergedBy: "octocat",
      mergeSha,
    });
    const fact = this.fact(service);
    Object.assign(fact, {
      marker: T,
      head: { sha: mergeSha, at },
      pastPrs: [
        {
          number: pull.number,
          title: "chore: sync template",
          url: pull.url,
          head: pull.branch,
          base: "main",
          createdAt: this.ago(minutes + 60),
          updatedAt: at,
          mergedAt: at,
          closedAt: at,
          mergeSha,
          templateCommit: T,
          author: "osdu-spi-automation",
        },
      ],
    });
    const row = this.row(service);
    row.main = mergeSha;
    row.marked = { sha: mergeSha, at, url: pull.url, by: "octocat" };
    if (!run) return undefined;
    const main = this.run({ sha: mergeSha, ...run }, minutes, took);
    row.validation.unshift(main);
    return main;
  }
  done(...services: Service[]): this {
    for (const service of services) this.merge(service, 200, {});
    return this;
  }
  toApprove(...services: Service[]): this {
    for (const service of services) this.pull(service);
    return this;
  }
  approved(...services: Service[]): this {
    for (const service of services) this.pull(service, { approved: true });
    return this;
  }
  auto(since = 600): this {
    this.held = { ...this.held, auto: { target: T, since: this.ago(since) } };
    return this;
  }
  sent(
    service: Service,
    verb: RolloutSend["verb"],
    minutes: number,
    over: Partial<RolloutSend> = {},
  ): this {
    this.held = {
      ...this.held,
      sends: [{ repo: repoOf(service), target: T, verb, at: this.ago(minutes), ...over }],
    };
    this.row(service).readAt = this.ago(minutes + 1);
    return this;
  }

  get args() {
    return [this.facts, this.reads as SweepReads, this.held, this.now, this.context] as const;
  }
  /** The lines kept, which must agree with the bars and with what Auto would do. */
  kept(): RolloutSend[] {
    const [facts, reads, held, now, context] = this.args;
    const auto = { ...held, auto: { target: T, since: now.toISOString() } };
    const kept = unsettledSends(facts, reads, held, now, context);
    const bars = rolloutPage(facts, reads, held, now, context)?.bars ?? [];
    const holding = ["checking", "merging", "stuck", "not-read"];
    const wrong = [
      ...nextMoves(facts, reads, auto, now, context).filter(({ repo }) =>
        kept.some((line) => line.repo === repo),
      ),
      ...bars.filter(
        ({ repo, state }) => kept.some((line) => line.repo === repo) && !holding.includes(state),
      ),
    ];
    if (wrong.length > 0) throw new Error(`a kept line disagrees: ${JSON.stringify(wrong)}`);
    return kept;
  }
  page() {
    this.kept();
    return required(rolloutPage(...this.args));
  }
  bar(service: Service) {
    return required(this.page().bars.find((bar) => bar.service === service));
  }
  moves(): string[] {
    this.kept();
    return nextMoves(...this.args).map(
      ({ repo, verb }) => `${verb} ${repo.replace("Azure/osdu-spi-", "")}`,
    );
  }
  may(verb: "send" | "merge" | "rerun" | "approve", service: Service, on?: RolloutBinding) {
    return mayPress(...this.args, { repo: repoOf(service), verb, ...(on ? { on } : {}) });
  }
}
