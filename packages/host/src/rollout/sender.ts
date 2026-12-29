// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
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
/** How often a press past its Undo is tried while a fork it relies on cannot be read, a minute apart. */
const TRIES = 3;
/** GitHub shows a review it confirmed in any read begun this long after. */
const LAG_MS = 60_000;
const MOVED = "The rollout has moved to another commit.";
const core = { rolloutPage, nextMoves, mayPress, unsettledSends };
export type RolloutRules = typeof core;

/** Merging and delivery each have a switch in the environment; either one off makes the page read only. */
export const rolloutSends = (env: NodeJS.ProcessEnv) =>
  env.SPI_CODE_ROLLOUT !== "0" && env.SPI_CODE_SYNC_TEMPLATE !== "0";

type Approve = Extract<RolloutPageCommand, { type: "approve" }>;
interface Write {
  repo: string;
  target: string;
  verb: Sending["verb"];
  /** What it was drawn from; absent, the fork must still have nothing to bind to. */
  on?: RolloutBinding | undefined;
  number?: number;
  auto?: true;
}
interface Job extends Write {
  verb: RolloutSend["verb"];
  at: string;
}
interface Undo {
  label: string;
  until: string;
  timer: ReturnType<typeof setTimeout>;
  /** The switch this turns on, kept on disk only once it has run out. */
  auto?: NonNullable<RolloutHeld["auto"]>;
  back?: () => void;
}
/** Why nothing was sent. `unread` may pass by itself. */
interface Held {
  why: string;
  unread?: true;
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
  private undo: Undo | undefined;
  /** The window is closed, reloading or gone, so an Undo would run where nobody sees it. */
  private away = false;
  /** Reviews GitHub confirmed that no read may show yet, by fork. It covers GitHub's lag and no more. */
  private readonly reviewed = new Map<string, { head: string; at: number; review: number }>();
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
      if (!at) return;
      for (const [repo, { head, at: posted, review }] of this.reviewed) {
        const row = at.facts.rolloutPage?.forks[repo];
        const shown = row?.pulls.some(({ reviews }) =>
          reviews.some((one) => one.headSha === head && Date.parse(one.at) >= review),
        );
        if (shown || Date.parse(row?.readAt ?? "") >= posted + LAG_MS) this.reviewed.delete(repo);
      }
      const { facts, reads, now, context } = at;
      this.store.keep(this.rules.unsettledSends(facts, reads, this.held(), now, context));
    });
    this.refresh(false);
    this.next();
  }

  command(command: RolloutPageCommand): RolloutCommandResult {
    const reason = this.guard(() => this.take(command), "SPI Code could not read its own store.");
    this.refresh();
    return reason ? { ok: false, reason } : { ok: true };
  }

  /** The window closed, reloaded or is quitting: what still waits out Undo never happens. */
  windowGone(): void {
    this.away = true;
    this.dropUndo();
    this.refresh();
  }

  windowBack(): void {
    this.away = false;
    this.next();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.dropUndo();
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
      ...(undo?.auto ? { auto: undo.auto } : {}),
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
      const auto = this.undo?.auto ?? this.store.auto();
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
      this.dropUndo();
      undo.back?.();
      this.next();
      return;
    }
    if (command.type === "auto" && !command.on) {
      const auto = this.undo?.auto ?? this.store.auto();
      if (auto && auto.target !== command.target) return MOVED;
      this.autoOff();
      return;
    }
    // The close can overtake a press, whose Undo nobody would see.
    if (this.away) return "The window is closed.";
    if (this.approving) return "Reviews are being posted.";
    if (!this.options.sends) return "Sending is turned off on this computer.";
    if (this.stopped) return "SPI Code is closing.";
    if (!this.read) return "GitHub has not been read since SPI Code opened.";
    if (this.page?.target.sha !== command.target) return MOVED;
    if (this.undo) return "Another press is waiting out Undo.";
    if (command.type === "auto") {
      this.arm({ target: command.target, since: this.options.now().toISOString() });
    } else if (command.type === "approve") {
      const { on, stopped } = this.page.auto;
      const label = on && !stopped ? "Approve and merge" : "Approve";
      this.wait(`${label} ${command.pulls.length}`, () => this.approve(command));
    } else {
      const { repo, target, on, type: verb } = command;
      const at = this.evidence();
      if (!at) return "GitHub is not read.";
      const press = { repo, verb, on: on ?? {} };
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

  private wait(label: string, go: () => void, more: Pick<Undo, "auto" | "back"> = {}): void {
    const timer = setTimeout(() => {
      this.undo = undefined;
      this.guard(go);
      this.refresh();
      this.next();
    }, UNDO_MS);
    this.undo = {
      label,
      until: new Date(+this.options.now() + UNDO_MS).toISOString(),
      timer,
      ...more,
    };
  }

  private dropUndo(): void {
    clearTimeout(this.undo?.timer);
    this.undo = undefined;
  }

  private arm(auto: NonNullable<RolloutHeld["auto"]>, back?: () => void): void {
    this.wait(
      "Start Auto",
      () => {
        this.store.setAuto(auto);
        this.armed = true;
      },
      { auto, ...(back ? { back } : {}) },
    );
  }

  private autoOff(): void {
    this.store.setAuto(undefined);
    this.armed = false;
    if (this.undo?.auto) this.dropUndo();
  }

  /** Auto: the first allowed move, sent like a press. */
  private next(): void {
    if (this.stopped || !this.options.sends || !this.read || this.working || this.undo) return;
    this.guard(() => {
      const auto = this.store.auto();
      if (!auto) return;
      if (!this.armed) {
        if (this.away) return;
        // Undo of one found on at open turns it off.
        this.arm(auto, () => this.autoOff());
        this.refresh();
        return;
      }
      const [move] = this.autoMoves();
      if (!move) return;
      const { verb, repo } = move;
      const head = this.page?.bars.find((bar) => bar.repo === repo)?.pr?.head;
      const on = verb === "merge" && head ? { head } : undefined;
      this.send({ repo, verb, on, target: auto.target, auto: true });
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

  /** Whether it went to GitHub. A press waits a minute for a fork that could not be read; Auto just looks again. */
  private async sendNow(job: Job): Promise<boolean> {
    for (let tries = 1; ; tries++) {
      const sent = await this.write(job);
      if (typeof sent === "string" || !("why" in sent)) return true;
      if (job.auto || this.stopped) return false;
      if (!sent.unread || tries === TRIES) {
        const { repo, at } = job;
        // One that left a line is told of by its bar.
        if (!this.store.sends().some((line) => line.repo === repo && line.at >= at))
          this.tell("Not sent", [`${this.service(repo)}: ${sent.why}`]);
        return false;
      }
      await this.pause();
      if (this.stopped) return false;
    }
  }

  private pause(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, PLACES_MS);
      const stop = () => {
        clearTimeout(timer);
        resolve();
      };
      this.aborted.signal.addEventListener("abort", stop, { once: true });
    });
  }

  /** The only way to GitHub: reads, gets ready, and passes the gate again in the turn that sends. */
  private async write(write: Write, also: readonly string[] = []): Promise<Sent | Held> {
    const { repo, target, verb, on, auto } = write;
    const began = +this.options.now();
    await this.look(write, also);
    const first = this.gate(write, began);
    if ("why" in first) return first;
    const prepared = await prepareSend(this.exec, first);
    const sending = this.gate(write, began);
    if ("why" in sending) return sending;
    if (!isDeepStrictEqual(sending, first)) return { why: "its pull request changed" };
    const line =
      verb === "approve"
        ? undefined
        : {
            repo,
            target,
            verb,
            at: this.options.now().toISOString(),
            ...(on?.head ? { head: on.head } : {}),
            ...(on?.run ? { run: on.run } : {}),
          };
    if ("unready" in prepared) {
      // A line already there is for a send GitHub may have taken, which this one is not.
      if (line && !auto && !this.store.sends().some((held) => held.repo === repo))
        this.store.put({ ...line, refused: prepared.unready });
      return { why: prepared.unready };
    }
    if (line) {
      this.store.put(line);
      this.jobs = this.jobs.filter((queued) => queued !== write);
      this.refresh();
    }
    const sent = await prepared().catch((): Sent => "unknown");
    if (line) {
      if (typeof sent === "object" && "refused" in sent) this.store.refuse(line, sent.refused);
      this.refresh();
      await this.reads([repo]);
    }
    return sent;
  }

  /** What may go to GitHub at this moment, on everything read until now, or why nothing may. */
  private gate({ repo, target, verb, on, number, auto }: Write, began: number): Sending | Held {
    this.refresh();
    const at = this.evidence();
    if (this.stopped || !this.options.sends || !this.read)
      return { why: "SPI Code is not sending" };
    if (auto && (this.undo || !this.armed || this.store.auto()?.target !== target))
      return { why: "Auto is waiting" };
    if (!at || this.page?.target.sha !== target)
      return { why: "the rollout moved to another commit" };
    const { templateMain, forks = {} } = at.facts.rolloutPage ?? {};
    const readAt = (fork: string) => Date.parse(forks[fork]?.readAt ?? "");
    const lately = (fork: string) => +at.now - readAt(fork) < PLACES_MS;
    // A review takes no place, so it relies on its own fork alone.
    const places = verb === "approve" ? [] : at.context.fleet.forks;
    if (
      !templateMain ||
      !(readAt(repo) >= began) ||
      !lately(repo) ||
      !places.every((fork) => lately(fork.repo))
    )
      return { why: "not read", unread: true };
    if (auto && !this.autoMoves().some((move) => move.repo === repo && move.verb === verb))
      return { why: "it is not Auto's turn" };
    const press = { repo, verb, on: on ?? {} };
    const may = this.rules.mayPress(at.facts, at.reads, this.held(), at.now, at.context, press);
    if (!may.ok) return { why: may.why };
    if (verb === "send") return { verb, repo };
    if (verb === "rerun")
      return may.run ? { verb, repo, run: may.run } : { why: "its run changed" };
    return may.number && may.head && may.number === (number ?? may.number)
      ? { verb, repo, number: may.number, head: may.head }
      : { why: "its pull request changed" };
  }

  private approve({ target, pulls }: Approve): void {
    this.approving = { done: 0, total: pulls.length };
    const skipped: string[] = [];
    this.enqueue(
      async () => {
        let posted: string[] = [];
        for (const [index, pull] of pulls.entries()) {
          this.approving = { done: index, total: pulls.length };
          this.refresh();
          const why = await this.approveOne(target, pull, posted);
          if (this.stopped) return false;
          posted = [pull.repo];
          if (why) skipped.push(`${this.service(pull.repo)}: ${why}`);
        }
        await this.reads(posted);
        return true;
      },
      () => {
        this.approving = undefined;
        if (skipped.length && !this.stopped)
          this.tell(`Not approved: ${skipped.length} of ${pulls.length}`, skipped);
      },
    );
  }

  /** What a press did not do, which the page has no place for. */
  private tell(title: string, reasons: readonly string[]): void {
    this.options.notice({
      type: "rollout-notice",
      id: `${title} ${this.options.now().toISOString()}`,
      title,
      body: reasons.map((reason) => `${reason.replace(/\.+$/u, "")}.`).join(" "),
      always: true,
    });
  }

  /** Why this pull request was not approved, or nothing once GitHub took the review. */
  private async approveOne(
    target: string,
    { repo, number, head }: Approve["pulls"][number],
    posted: readonly string[],
  ): Promise<string | undefined> {
    const write: Write = { repo, target, verb: "approve", on: { head }, number };
    const confirmed = () => this.reviewed.get(repo)?.head === head;
    if (confirmed()) await this.look(write, posted);
    if (confirmed()) return "GitHub does not show its approval from a moment ago yet";
    const sent = await this.write(write, posted);
    if (typeof sent === "string") return "GitHub did not confirm the review";
    if (!("review" in sent)) return "why" in sent ? sent.why : sent.refused;
    const at = +this.options.now();
    this.reviewed.set(repo, { head, at, review: Date.parse(sent.review ?? "") });
  }

  private service(repo: string): string {
    return this.page?.bars.find((bar) => bar.repo === repo)?.service ?? repo;
  }

  private async reads(repos?: readonly string[]): Promise<void> {
    await this.options.read(repos).catch(this.options.onError);
  }

  /** Reads osdu-spi main and this fork now, and every fork before one it relies on is a minute old. */
  private async look({ repo, verb }: Write, also: readonly string[]): Promise<void> {
    const at = this.evidence();
    const old =
      verb !== "approve" &&
      at?.context.fleet.forks.some((fork) => {
        const read = Date.parse(at.facts.rolloutPage?.forks[fork.repo]?.readAt ?? "");
        return !(+at.now - read < PLACES_MS / 2);
      });
    await this.reads(old ? undefined : [...new Set([repo, ...also])]);
  }
}
