// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { RolloutBar, RolloutNotice, RolloutPage } from "@spi-code/contracts";
import {
  type ExecOptions,
  type ExecOutput,
  type RolloutHeld,
  type RolloutSend,
  textResult,
} from "@spi-code/core";
import { type RolloutRules, RolloutSender } from "../src/rollout/sender.js";
import { openStore } from "../src/store/open.js";
import type { LatestSweep } from "../src/threads/context/sweep.js";
import { sendToken } from "./send-credential.js";

export const T = "a".repeat(40);
export const MINUTE = 60_000;
export const repoOf = (service: string) => `Azure/osdu-spi-${service}`;
export const headOf = (service: string) =>
  Buffer.from(service).toString("hex").padEnd(40, "0").slice(0, 40);

export const READ_AT = Date.parse("2026-12-28T12:00:00Z");
export const bar = (
  service: string,
  state: RolloutBar["state"],
  more: Partial<RolloutBar> = {},
) => ({
  repo: `Azure/osdu-spi-${service}`,
  service,
  state,
  word: state,
  facts: [],
  ...more,
});
export const page = (bars: RolloutBar[], more: Partial<RolloutPage> = {}): RolloutPage => ({
  target: { sha: T, short: "aaaaaaa", url: "https://github.com/t" },
  readAt: new Date(READ_AT).toISOString(),
  headline: { text: "", icon: "running", tone: "work" },
  done: bars.filter(({ state }) => state === "done").length,
  total: bars.length,
  bars,
  selected: [],
  auto: { on: false },
  time: {},
  activity: [],
  sends: true,
  ...more,
});

/** One fork as GitHub has it. `shownAt` holds back what a read can see until then. */
export interface Fork {
  service: string;
  number: number;
  head?: string;
  checks?: "passed" | "different";
  approved?: string;
  review?: { headSha: string; at: string; state: "APPROVED" | "DISMISSED" };
  merged?: boolean;
  /** The sync run, or main CI once merged. */
  run?: { id: number; attempt: number; state: "running" | "failed" | "passed" };
  shownAt?: number;
}
export type Verb = "send" | "merge" | "rerun" | "approve";
export type Death =
  | "before the line"
  | "before the send"
  | "before the answer"
  | "after the answer";

const ok = (stdout: string): ExecOutput => ({ stdout, stderr: "", exit: 0 });
const never = () => new Promise<never>(() => {});

/** A made-up GitHub behind a gh that answers in this process, and the reads the app makes of it. */
export class FakeGithub {
  target = T;
  readonly forks = new Map<string, Fork>();
  /** What the last read of each fork saw. */
  private readonly seen = new Map<string, Fork & { readAt: number }>();
  /** Every command that would have changed GitHub. */
  readonly sent: string[][] = [];
  readonly reads: (readonly string[] | undefined)[] = [];
  unreadable = new Set<string>();
  signedIn = true;
  death: Death | undefined;
  died = false;
  answer: ((argv: string[]) => ExecOutput | undefined) | undefined;
  onSend: ((argv: string[]) => void) | undefined;
  beforeRead: (() => void) | undefined;
  onSignIn: (() => void) | undefined;

  add(service: string, fork: Partial<Fork> = {}) {
    const added = { service, number: 10 + this.forks.size, ...fork };
    this.forks.set(repoOf(service), added);
    return added;
  }

  private die() {
    this.died = true;
    return never();
  }

  read(repos: readonly string[] = [...this.forks.keys()]) {
    this.beforeRead?.();
    this.reads.push(repos);
    for (const repo of repos) {
      const fork = this.forks.get(repo);
      const before = this.seen.get(repo);
      // As core does, a fork whose read failed keeps its last row and that row's time.
      if (!fork || this.unreadable.has(repo)) continue;
      if ((fork.shownAt ?? 0) > Date.now() && before)
        this.seen.set(repo, { ...before, readAt: Date.now() });
      else this.seen.set(repo, { ...structuredClone(fork), readAt: Date.now() });
    }
  }

  latest: LatestSweep = () =>
    ({
      actionEvidence: {
        facts: {
          github: { data: { repos: {} } },
          rolloutPage: {
            target: this.target,
            templateMain: this.target,
            forks: Object.fromEntries(
              [...this.seen].map(([repo, { readAt, head, review }]) => [
                repo,
                {
                  readAt: new Date(readAt).toISOString(),
                  pulls: head ? [{ reviews: review ? [review] : [] }] : [],
                },
              ]),
            ),
          },
        },
        context: { fleet: { forks: [...this.forks.keys()].map((repo) => ({ repo })) } },
        reads: {},
      },
    }) as unknown as ReturnType<LatestSweep>;

  /** What GitHub does with a send it takes. */
  apply(verb: Verb, repo: string) {
    const fork = this.forks.get(repo);
    if (!fork) throw new Error("No such fork.");
    if (verb === "send") fork.run = { id: 900, attempt: 1, state: "running" };
    if (verb === "approve") {
      const headSha = fork.head ?? "";
      const at = new Date().toISOString();
      Object.assign(fork, { approved: headSha, review: { headSha, at, state: "APPROVED" } });
    }
    if (verb === "merge") {
      fork.merged = true;
      fork.run = { id: 901, attempt: 1, state: "running" };
    }
    if (verb === "rerun" && fork.run)
      fork.run = { ...fork.run, attempt: fork.run.attempt + 1, state: "running" };
  }

  readonly exec = {
    runText: async (_cmd: string, argv: string[], opts: ExecOptions = {}) =>
      textResult(await this.run(argv, opts), opts),
    runJSON: async <D>(_cmd: string, argv: string[], opts: ExecOptions = {}) => {
      const { stdout } = await this.run(argv, opts);
      return { ok: true as const, data: JSON.parse(stdout) as D };
    },
  };

  private async run(argv: string[], opts: ExecOptions): Promise<ExecOutput> {
    if (opts.signal?.aborted)
      return { stdout: "", stderr: "", exit: null, error: "Command aborted.", notStarted: true };
    const line = argv.join(" ");
    if (line.startsWith("auth token")) {
      this.onSignIn?.();
      if (this.death === "before the line") return this.die();
      return this.signedIn ? ok(`${sendToken}\n`) : { stdout: "", stderr: "no token", exit: 1 };
    }
    if (/^api repos\/[^/]+\/[^/]+$/u.test(line)) return ok('{"default_branch":"main"}');
    const verb: Verb | undefined = line.startsWith("workflow run")
      ? "send"
      : line.startsWith("pr merge")
        ? "merge"
        : line.startsWith("run rerun")
          ? "rerun"
          : line.startsWith("api --method POST")
            ? "approve"
            : undefined;
    if (!verb) throw new Error(`Unexpected gh command: ${line}`);
    if (opts.credential?.env().GH_TOKEN !== sendToken) throw new Error("Sent without its sign-in.");
    this.sent.push(argv);
    this.onSend?.(argv);
    if (this.death === "before the send") return this.die();
    const repo = /Azure\/[\w-]+/u.exec(line)?.[0] ?? "";
    const other = this.answer?.(argv);
    if (other) {
      if (other.stderr) opts.onOutput?.("stderr", other.stderr);
      return other;
    }
    this.apply(verb, repo);
    if (this.death === "before the answer") return this.die();
    if (this.death === "after the answer") this.died = true;
    if (verb === "send") return ok(`https://github.com/${repo}/actions/runs/900\n`);
    const commit_id = argv.find((arg) => arg.startsWith("commit_id="))?.slice(10);
    const submitted_at = this.forks.get(repo)?.review?.at;
    return ok(
      verb === "approve" ? JSON.stringify({ state: "APPROVED", commit_id, submitted_at }) : "",
    );
  }

  /** A small stand-in for core's rules, over what the last read saw. */
  readonly rules: RolloutRules = (() => {
    const line = (held: RolloutHeld, repo: string) => held.sends.find((s) => s.repo === repo);
    const stateOf = (repo: string, held: RolloutHeld, now: Date): RolloutBar["state"] => {
      const fork = this.seen.get(repo);
      const sent = line(held, repo);
      if (!fork) return "not-read";
      if (sent?.refused || (sent && +now - Date.parse(sent.at) > 10 * MINUTE)) return "stuck";
      if (sent) return sent.verb === "merge" ? "merging" : "checking";
      if (fork.run?.state === "failed") return "failed";
      if (fork.merged) return fork.run?.state === "running" ? "merging" : "done";
      if (fork.run?.state === "running") return "checking";
      if (!fork.head) return "unsent";
      if (fork.checks === "different") return "different";
      return fork.approved === fork.head ? "approved" : "to-approve";
    };
    const verbs: Partial<Record<RolloutBar["state"], Verb>> = {
      unsent: "send",
      approved: "merge",
      failed: "rerun",
      "to-approve": "approve",
    };
    const bound = { send: [], merge: ["head"], approve: ["head"], rerun: ["run"] };
    const settled = (sent: RolloutSend) => {
      const fork = this.seen.get(sent.repo);
      if (!fork || fork.readAt < Date.parse(sent.at)) return false;
      if (sent.verb === "send") return !!fork.run;
      if (sent.verb === "merge") return !!fork.merged;
      return (fork.run?.attempt ?? 0) > (sent.run?.attempt ?? 0);
    };
    return {
      // As core does, a fork the context does not know keeps its lines.
      unsettledSends: (_facts, _reads, held, _now, context) =>
        held.sends.filter(
          (sent) => !context?.fleet.forks.some(({ repo }) => repo === sent.repo) || !settled(sent),
        ),
      nextMoves: (_facts, _reads, held, now) =>
        [...this.forks.keys()].flatMap((repo) => {
          const verb = verbs[stateOf(repo, held, now)];
          return held.auto && (verb === "send" || verb === "merge") ? [{ repo, verb }] : [];
        }),
      mayPress: (_facts, _reads, held, now, _context, { repo, verb, on }) => {
        const state = stateOf(repo, held, now);
        const fork = this.seen.get(repo);
        const again = state === "stuck" && line(held, repo)?.verb === verb;
        if (!again && verbs[state] !== verb) return { ok: false, why: `it is ${state}` };
        if (!isDeepStrictEqual(Object.keys(on ?? {}), bound[verb]))
          return { ok: false, why: "nothing says what it was drawn from" };
        if (on?.head && on.head !== fork?.head) return { ok: false, why: "its head changed" };
        if (on?.run && (on.run.id !== fork?.run?.id || on.run.attempt !== fork.run.attempt))
          return { ok: false, why: "its run changed" };
        return {
          ok: true,
          ...(fork?.head ? { head: fork.head, number: fork.number } : {}),
          ...(fork?.run ? { run: fork.run.id } : {}),
        };
      },
      rolloutPage: (_facts, _reads, held, now) => {
        const bars = [...this.forks].map(([repo, { service }]): RolloutBar => {
          const state = stateOf(repo, held, now);
          const fork = this.seen.get(repo);
          const url = `https://github.com/${repo}`;
          const verb = verbs[state] ?? (state === "stuck" ? line(held, repo)?.verb : undefined);
          return {
            repo,
            service,
            state,
            word: state,
            facts: [],
            ...(fork?.head ? { pr: { number: fork.number, url, head: fork.head } } : {}),
            ...(state === "failed" && fork?.run ? { run: { id: fork.run.id, url } } : {}),
            ...(verb ? { press: { verb, label: `${verb} ${service}` } } : {}),
          };
        });
        const toApprove = bars.filter(({ state }) => state === "to-approve");
        return {
          target: { sha: this.target, short: this.target.slice(0, 7), url: "https://github.com/t" },
          readAt: now.toISOString(),
          headline: { text: "", icon: "running", tone: "work" },
          done: bars.filter(({ state }) => state === "done").length,
          total: bars.length,
          bars,
          selected: [],
          ...(toApprove.length
            ? {
                approve: {
                  label: `Approve ${toApprove.length}`,
                  services: toApprove.map(({ service }) => service),
                },
              }
            : {}),
          auto: { on: !!held.auto },
          ...(held.sender?.undo ? { undo: held.sender.undo } : {}),
          ...(held.sender?.approving ? { approving: held.sender.approving } : {}),
          time: {},
          activity: [],
          sends: held.sender?.sends ?? false,
        } satisfies RolloutPage;
      },
    };
  })();
}

/** Opens the app's sender over one store on disk, as many times as a test starts it. */
export function rolloutApp(github: FakeGithub) {
  const directory = mkdtempSync(join(tmpdir(), "spi-rollout-"));
  const path = join(directory, "runs.sqlite");
  const open: { sender: RolloutSender; db: ReturnType<typeof openStore> }[] = [];
  const notices: RolloutNotice[] = [];
  const awake: boolean[] = [];
  const errors: unknown[] = [];
  const start = (sends = true) => {
    const db = openStore(path);
    const sender: RolloutSender = new RolloutSender({
      db,
      exec: github.exec,
      cwd: join(directory, "forge"),
      latest: github.latest,
      read: async (repos) => {
        if (github.died) return never();
        github.read(repos);
        sender.afterRead();
      },
      now: () => new Date(),
      sends,
      changed: () => {},
      notice: (notice) => notices.push(notice),
      awake: (active) => awake.push(active),
      onError: (error) => errors.push(error),
      rules: github.rules,
    });
    open.push({ sender, db });
    return sender;
  };
  return {
    path,
    notices,
    awake,
    errors,
    start,
    sweep(sender: RolloutSender) {
      github.read();
      sender.afterRead(true);
    },
    /** What was running stops where it is, and its store closes under it. */
    kill(sender: RolloutSender) {
      const at = open.findIndex((entry) => entry.sender === sender);
      const [entry] = open.splice(at, 1);
      void sender.stop();
      entry?.db.close();
      github.died = false;
      github.death = undefined;
    },
    close() {
      for (const { sender, db } of open.splice(0)) {
        void sender.stop();
        db.close();
      }
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
