// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { DatabaseSync } from "node:sqlite";
import type {
  RolloutBinding,
  RolloutCommandResult,
  RolloutNotice,
  RolloutPage,
  RolloutPageCommand,
} from "@spi-code/contracts";
import {
  type Exec,
  mayPress,
  nextFire,
  nextMoves,
  type RolloutHeld,
  type RolloutSend,
  rolloutPage,
  toCrons,
  unsettledSends,
} from "@spi-code/core";
import { type SendExec, sendExec } from "../exec/send-credential.js";
import type { LatestSweep } from "../threads/context/sweep.js";
import { prepareSend, type Sending, type Sent } from "./gh.js";
import { RolloutNotices } from "./notices.js";
import { RolloutStore } from "./store.js";

export const UNDO_MS = 8_000;
const LOOK_MS = 30_000;
const PLACES_MS = 60_000;
const core = { rolloutPage, nextMoves, mayPress, unsettledSends };
export type RolloutRules = typeof core;

type Approve = Extract<RolloutPageCommand, { type: "approve" }>;
interface Job {
  repo: string;
  target: string;
  verb: RolloutSend["verb"];
  at: string;
  on?: RolloutBinding | undefined;
  auto?: true;
}

export interface RolloutSenderOptions {
  db: DatabaseSync;
  exec: Exec;
  cwd: string;
  latest: LatestSweep;
  /** Reads these forks, or all of them, and osdu-spi main from now, and commits what it read. */
  read(repos?: readonly string[]): Promise<unknown>;
  now(): Date;
  /** False draws the page read only for as long as the app is open. */
  sends: boolean;
  changed(): void;
  notice(notice: RolloutNotice): void;
  awake(active: boolean): void;
  onError(error: unknown): void;
  rules?: RolloutRules;
}

/** The only thing that sends for a rollout. A press and Auto go through the same queue. */
export class RolloutSender {
  /** The page as last drawn; the window is sent this one. */
  page: RolloutPage | undefined;
  private readonly store: RolloutStore;
  private readonly rules: RolloutRules;
  private readonly exec: SendExec;
  private readonly notices = new RolloutNotices();
  private readonly aborted = new AbortController();
  private readonly timer: ReturnType<typeof setInterval>;
  /** A full read begun after the app opened has been committed. */
  private read = false;
  /** Auto's own Undo has run out since it was turned on or the app opened. */
  private armed = false;
  private undo:
    | {
        label: string;
        until: string;
        auto?: true;
        timer: ReturnType<typeof setTimeout>;
        back?: () => void;
      }
    | undefined;
  private approving: RolloutPage["approving"];
  private jobs: Job[] = [];
  private working = 0;
  private queue: Promise<void> = Promise.resolve();
  private active = false;

  constructor(private readonly options: RolloutSenderOptions) {
    this.store = new RolloutStore(options.db);
    this.rules = options.rules ?? core;
    this.exec = sendExec(options.exec, options.cwd, this.aborted.signal);
    this.timer = setInterval(() => {
      this.refresh();
      this.next();
    }, LOOK_MS);
    this.timer.unref();
    this.refresh(false);
  }

  /** Forks worth a read each minute: something runs there, or a merge is next. */
  watched(): string[] {
    const running = new Set(["checking", "merging", "approved"]);
    return [
      ...new Set([
        ...(this.page?.bars ?? []).flatMap(({ repo, state, slow }) =>
          running.has(state) || slow ? [repo] : [],
        ),
        ...this.guard(() => this.store.sends().map(({ repo }) => repo), []),
      ]),
    ];
  }

  /** After each committed read; the caller sends the window its new view, so nothing is pushed here. */
  afterRead(full = false): void {
    if (this.stopped) return;
    this.read ||= full;
    this.guard(() => {
      const at = this.evidence();
      if (at) this.store.keep(this.rules.unsettledSends(at.facts, at.reads, this.held(), at.now));
    });
    this.refresh(false);
    this.next();
  }

  command(command: RolloutPageCommand): RolloutCommandResult {
    const reason = this.guard(() => this.take(command), "SPI Code could not read its own store.");
    this.refresh();
    return reason ? { ok: false, reason } : { ok: true };
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    clearTimeout(this.undo?.timer);
    this.aborted.abort();
    await this.queue;
  }

  private get stopped() {
    return this.aborted.signal.aborted;
  }

  private guard<T>(run: () => T): T | undefined;
  private guard<T>(run: () => T, otherwise: T): T;
  private guard<T>(run: () => T, otherwise?: T): T | undefined {
    try {
      return run();
    } catch (error) {
      this.options.onError(error);
      return otherwise;
    }
  }

  private evidence() {
    const evidence = this.options.latest()?.actionEvidence;
    if (!evidence) return;
    const { facts, context, reads, modelReads } = evidence;
    return { facts, context, reads: modelReads ?? reads, now: this.options.now() };
  }

  private held(): RolloutHeld {
    const auto = this.store.auto();
    return { ...(auto ? { auto } : {}), sends: this.store.sends() };
  }

  /** What the page and a new press see: a press that is past Undo already counts as sent. */
  private shown(): RolloutHeld {
    const held = this.held();
    const { undo, approving } = this;
    const queued = this.jobs.map(({ repo, target, verb, at }) => ({ repo, target, verb, at }));
    return {
      ...held,
      sends: [
        ...held.sends.filter(({ repo }) => !queued.some((job) => job.repo === repo)),
        ...queued,
      ],
      sender: {
        sends: this.options.sends && this.read,
        ...(undo ? { undo: { label: undo.label, until: undo.until } } : {}),
        ...(approving ? { approving } : {}),
      },
    };
  }

  private refresh(push = true): void {
    if (this.stopped) return;
    const before = this.page;
    this.guard(() => {
      const at = this.evidence();
      if (!at) return;
      const { facts, reads, now, context } = at;
      const draw = () => this.rules.rolloutPage(facts, reads, this.shown(), now, context);
      this.page = undefined;
      let page = draw();
      const auto = this.store.auto();
      if (page && auto && auto.target !== page.target.sha) {
        this.autoOff();
        page = draw();
      }
      this.page = page;
      const awake =
        !!page?.auto.on &&
        (this.working > 0 ||
          page.bars.some(({ state }) => state === "checking" || state === "merging"));
      if (awake !== this.active) {
        this.active = awake;
        this.options.awake(awake);
      }
      if (!page || !this.read) return;
      const crons = context.fleet.forks.flatMap(
        ({ repo }) => facts.github.data?.repos[repo]?.syncCrons ?? [],
      );
      const notice = this.notices.look(page, now, nextFire(toCrons(crons), now));
      if (notice) this.options.notice(notice);
    });
    if (push && JSON.stringify(before) !== JSON.stringify(this.page)) this.options.changed();
  }

  /** Why the command was refused, or nothing once it is taken. */
  private take(command: RolloutPageCommand): string | undefined {
    if (command.type === "undo") {
      const { undo } = this;
      if (!undo) return "Nothing is waiting to be undone.";
      clearTimeout(undo.timer);
      this.undo = undefined;
      undo.back?.();
      return;
    }
    if (command.type === "auto" && !command.on) {
      this.autoOff();
      return;
    }
    if (!this.options.sends) return "Sending is turned off on this computer.";
    if (this.stopped) return "SPI Code is closing.";
    if (!this.read) return "GitHub has not been read since SPI Code opened.";
    if (this.page?.target.sha !== command.target) return "The rollout has moved to another commit.";
    if (this.undo) return "Another press is waiting out Undo.";
    if (command.type === "auto") {
      const before = this.store.auto();
      this.store.setAuto({ target: command.target, since: this.options.now().toISOString() });
      this.arm(before);
    } else if (command.type === "approve") {
      const { on, stopped } = this.page.auto;
      const label = on && !stopped ? "Approve and merge" : "Approve";
      this.wait(`${label} ${command.pulls.length}`, () => this.approve(command));
    } else {
      const { repo, target, on, type: verb } = command;
      const at = this.evidence();
      if (!at) return "GitHub is not read.";
      const press = { repo, verb, ...(on ? { on } : {}) };
      const may = this.rules.mayPress(at.facts, at.reads, this.shown(), at.now, at.context, press);
      if (!may.ok) return may.why;
      const { bars, next } = this.page;
      const bar = bars.find((bar) => bar.repo === repo);
      const label = bar?.press?.label ?? (next?.service === bar?.service && next?.press.label);
      this.wait(label || `${verb} ${bar?.service ?? repo}`, () =>
        this.send({ repo, target, verb, on }),
      );
    }
  }

  private wait(label: string, go: () => void, auto?: { back(): void }): void {
    const timer = setTimeout(() => {
      this.undo = undefined;
      go();
      this.refresh();
    }, UNDO_MS);
    this.undo = {
      label,
      until: new Date(+this.options.now() + UNDO_MS).toISOString(),
      timer,
      ...(auto ? { auto: true as const, back: auto.back } : {}),
    };
  }

  /** Undo gives back the switch as it was; for one found on at open, that is off. */
  private arm(before?: RolloutHeld["auto"]): void {
    this.armed = false;
    this.wait(
      "Start Auto",
      () => {
        this.armed = true;
        this.next();
      },
      {
        back: () => {
          this.store.setAuto(before);
          this.armed = !!before;
        },
      },
    );
  }

  private autoOff(): void {
    this.store.setAuto(undefined);
    this.armed = false;
    if (!this.undo?.auto) return;
    clearTimeout(this.undo.timer);
    this.undo = undefined;
  }

  /** Auto: the first allowed move, sent like a press. */
  private next(): void {
    if (this.stopped || !this.options.sends || !this.read || this.working || this.undo) return;
    this.guard(() => {
      const auto = this.store.auto();
      if (!auto) return;
      if (!this.armed) {
        this.arm();
        this.refresh();
        return;
      }
      const [move] = this.autoMoves();
      if (move) this.send({ ...move, target: auto.target, auto: true });
    });
  }

  /** Never a fork with a line on disk: only a person sends that one again. */
  private autoMoves() {
    const at = this.evidence();
    if (!at) return [];
    const held = this.held();
    return this.rules
      .nextMoves(at.facts, at.reads, held, at.now, at.context)
      .filter(({ repo }) => !held.sends.some((line) => line.repo === repo));
  }

  private enqueue(run: () => Promise<boolean>, done: () => void): void {
    this.working++;
    this.queue = this.queue
      .then(async () => {
        const again = await run().catch((error: unknown) => {
          this.options.onError(error);
          return false;
        });
        this.working--;
        done();
        this.refresh();
        if (again) this.next();
      })
      .catch(this.options.onError);
  }

  private send(sending: Omit<Job, "at">): void {
    const job: Job = { ...sending, at: this.options.now().toISOString() };
    this.jobs.push(job);
    // Auto that could not send waits for the next read, so a read that keeps failing cannot spin.
    this.enqueue(
      async () => (await this.sendNow(job)) || !job.auto,
      () => {
        this.jobs = this.jobs.filter((queued) => queued !== job);
      },
    );
    this.refresh();
  }

  private async sendNow(job: Job): Promise<boolean> {
    const { repo, target, verb, on, auto } = job;
    if (!(await this.fresh(repo))) return false;
    const sending = this.allowed(job);
    if (!sending) return false;
    const prepared = await prepareSend(this.exec, sending);
    if (this.stopped || (auto && (!this.armed || this.store.auto()?.target !== target)))
      return false;
    const line: RolloutSend = {
      repo,
      target,
      verb,
      at: this.options.now().toISOString(),
      ...(on?.head ? { head: on.head } : {}),
      ...(on?.run ? { run: on.run } : {}),
      ...("head" in sending ? { head: sending.head } : {}),
    };
    if ("unready" in prepared) {
      if (!auto) this.store.put({ ...line, refused: prepared.unready });
      return false;
    }
    this.store.put(line);
    this.jobs = this.jobs.filter((queued) => queued !== job);
    this.refresh();
    const sent = await prepared().catch((): Sent => "unknown");
    if (typeof sent === "object") this.store.refuse(line, sent.refused);
    this.refresh();
    await this.reads([repo]);
    return true;
  }

  /** What core allows on the read just made, bound to what the press was drawn from. */
  private allowed({ repo, target, verb, on, auto }: Job): Sending | undefined {
    const at = this.evidence();
    if (!at || this.stopped || this.page?.target.sha !== target) return;
    if (auto && !this.autoMoves().some((move) => move.repo === repo && move.verb === verb)) return;
    const press = { repo, verb, ...(on ? { on } : {}) };
    const may = this.rules.mayPress(at.facts, at.reads, this.held(), at.now, at.context, press);
    if (!may.ok) return;
    if (verb === "send") return { verb, repo };
    if (verb === "rerun")
      return on?.run && may.run === on.run.id ? { verb, repo, run: may.run } : undefined;
    return may.number && may.head ? { verb, repo, number: may.number, head: may.head } : undefined;
  }

  private approve({ target, pulls }: Approve): void {
    this.approving = { done: 0, total: pulls.length };
    const skipped: string[] = [];
    this.enqueue(
      async () => {
        let posted: string[] = [];
        for (const [index, pull] of pulls.entries()) {
          const read = await this.fresh(pull.repo, posted);
          posted = [];
          this.approving = { done: index, total: pulls.length };
          this.refresh();
          if (this.stopped) return false;
          const why = read ? await this.approveOne(target, pull) : "not read";
          if (this.stopped) return false;
          posted = [pull.repo];
          if (why) skipped.push(`${this.service(pull.repo)}: ${why.replace(/\.+$/u, "")}.`);
        }
        await this.reads(posted);
        return true;
      },
      () => {
        this.approving = undefined;
        if (skipped.length && !this.stopped)
          this.options.notice({
            type: "rollout-notice",
            id: `approve:${this.options.now().toISOString()}`,
            title: `Not approved: ${skipped.length} of ${pulls.length}`,
            body: skipped.join(" "),
          });
      },
    );
  }

  /** Why this pull request was not approved, or nothing once GitHub took the review. */
  private async approveOne(
    target: string,
    { repo, number, head }: Approve["pulls"][number],
  ): Promise<string | undefined> {
    const at = this.evidence();
    if (!at || this.page?.target.sha !== target) return "the rollout moved to another commit";
    const press = { repo, verb: "approve" as const, on: { head } };
    const may = this.rules.mayPress(at.facts, at.reads, this.held(), at.now, at.context, press);
    if (!may.ok) return may.why;
    if (may.head !== head || may.number !== number) return "its pull request changed";
    const prepared = await prepareSend(this.exec, { verb: "approve", repo, number, head });
    if ("unready" in prepared) return prepared.unready;
    if (this.stopped) return;
    const sent = await prepared().catch((): Sent => "unknown");
    if (sent === "unknown") return "GitHub did not confirm the review";
    return sent === "sent" ? undefined : sent.refused;
  }

  private service(repo: string): string {
    return this.page?.bars.find((bar) => bar.repo === repo)?.service ?? repo;
  }

  private async reads(repos?: readonly string[]): Promise<void> {
    await this.options.read(repos).catch(this.options.onError);
  }

  /** Reads this fork and osdu-spi main now, and every fork when the places are over a minute old. */
  private async fresh(repo: string, also: readonly string[] = []): Promise<boolean> {
    const began = +this.options.now();
    const repos = [...new Set([repo, ...also])];
    const at = this.evidence();
    const old = at?.context.fleet.forks.some((fork) => {
      const read = Date.parse(at.facts.rolloutPage?.forks[fork.repo]?.readAt ?? "");
      return !repos.includes(fork.repo) && !(began - read <= PLACES_MS);
    });
    await this.reads(old ? undefined : repos);
    const read = this.evidence()?.facts.rolloutPage;
    return !!read?.templateMain && Date.parse(read.forks[repo]?.readAt ?? "") >= began;
  }
}
