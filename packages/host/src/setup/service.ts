// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  blocksWatch,
  type Message,
  PROTOCOL_VERSION,
  type SetupInstallSchema,
  type SetupSigninProgress,
  type SetupSigninSchema,
  type SetupSigninStep,
  type SetupState,
  SetupStateSchema,
  type SetupToolSchema,
  type SweepProgress,
  type SweepStatus,
  SweepStatusSchema,
  signinRunningReason,
} from "@spi-code/contracts";
import {
  type Clock,
  type DoctorView,
  type Exec,
  GH_NOT_STARTED,
  STACK_REPO,
  systemClock,
} from "@spi-code/core";
import type { Readiness } from "@spi-code/tools";
import type { z } from "zod";
import { liveText } from "../exec/live-redactor.js";
import type { HostRoutes, HostSend } from "../process/port.js";
import { emptySweepStatus } from "../sweep/status.js";
import { type ProgramAccess, programAccess } from "./program.js";
import type { SeatResult } from "./seat.js";
import { signinGh, signinGlab } from "./signin.js";
import { GH_HOST, ghAccountStatus, glabStatus } from "./status.js";

type ToolRow = z.infer<typeof SetupToolSchema>;
type InstallTool = z.infer<typeof SetupInstallSchema>["tool"];
type SigninRequest = z.infer<typeof SetupSigninSchema>;
type SigninFlow = {
  readonly requestId: string;
  readonly abort: AbortController;
  retired: boolean;
  finished: boolean;
};

/** The managed tool installer: gh and glab. */
export interface SetupTools {
  readiness(tool: string): Promise<Readiness>;
  install(tool: string, signal?: AbortSignal): Promise<void>;
}

/** The platform's git installer. */
export interface SetupGit {
  readiness(): Promise<Readiness>;
  install(signal?: AbortSignal): Promise<void>;
}

/** The SweepService surface Setup drives. */
export interface SetupSweep {
  readonly progress?: SweepProgress | undefined;
  start(): Promise<boolean>;
  sweep(force?: boolean, requested?: boolean): Promise<boolean>;
  scopedRead?(requested?: boolean): Promise<boolean>;
  stop(): Promise<void>;
}

export interface SetupServiceOptions {
  readonly exec: Exec;
  readonly hasSnapshot: () => boolean;
  readonly stackRepo?: string;
  readonly tools: () => Promise<SetupTools>;
  readonly git: () => Promise<SetupGit>;
  /** Reads the login-shell PATH again when the last read failed. */
  readonly retryPath?: () => Promise<void>;
  readonly probeSeat: () => Promise<SeatResult>;
  readonly refreshBudget: (
    signal: AbortSignal,
  ) => Promise<Pick<SweepStatus, "remaining" | "resetAt">>;
  readonly sweepStatus: () => SweepStatus;
  readonly clock?: Clock;
  /** Builds the fleet's SweepService once git and gh are ready. */
  readonly createSweep: () => SetupSweep;
  readonly onError: (error: unknown) => void;
  /** How often a connected Setup re-reads every tool, so changes outside the app show. */
  readonly intervalMs?: number;
}

export const GITLAB_AREAS_REASON =
  "The GitLab areas (upstream, radar) are disabled until glab is ready.";
export const GLAB_UNREAD_REASON =
  "glab has not been read yet, so the GitLab areas (upstream, radar) may be incomplete.";
const GLAB_TOKEN_NEEDED = "Paste a GitLab token to sign in glab.";
const SEAT_FAILED = "The Copilot seat check did not complete.";
const BUDGET_FAILED = "The GitHub API budget check did not complete.";
const COPILOT_NEEDS_GH = "Copilot signs in through gh. Install gh and sign in first.";
const COPILOT_GH_UNCHECKED =
  "Copilot signs in through gh, and the gh sign-in could not be checked.";
const WATCH_OFF = "Watch is off:";
const REFRESH_MS = 60_000;
const PROBE_TIMEOUT_MS = 10_000;
const BUDGET_TIMEOUT_MS = 5_000;
const SETTLE_TIMEOUT_MS = 10_000;
/** Half of what the desktop gives the host to stop, so its store still closes in time. */
const SIGNIN_STOP_MS = 1_000;
const GH_USABLE = new Set(["ready", "needs-update", "scope-missing", "classic-token"]);

type Source = "managed" | "path";
type Found =
  | { source: Source; version: string | undefined; outdated: boolean }
  | { pending: ToolRow };

function sourceText(tool: string, source: Source, version: string | undefined): string {
  const named = version ? `${tool} ${version}` : tool;
  return source === "managed"
    ? `Using ${named} installed by SPI Code.`
    : `Using ${named} from the login-shell PATH.`;
}

function installRow(tool: InstallTool, readiness: Readiness): ToolRow | undefined {
  switch (readiness.state) {
    case "missing":
      return { tool, state: "missing", action: "install", reason: `${tool} is not installed.` };
    case "installing":
      return { tool, state: "installing", action: null, reason: `${tool} is installing.` };
    case "failed":
      return {
        tool,
        state: "failed",
        action: "install",
        reason: liveText(`${tool} could not be installed: ${readiness.error}`).slice(0, 300),
      };
    default:
      return undefined;
  }
}

function seatRow(result: SeatResult): ToolRow {
  switch (result.kind) {
    case "seat-ok":
      return { tool: "copilot", state: "ready", action: null };
    case "no-seat":
      return { tool: "copilot", state: "no-seat", action: "attention", reason: result.reason };
    case "sign-in":
      return result.classicToken
        ? { tool: "copilot", state: "classic-token", action: "attention", reason: result.reason }
        : { tool: "copilot", state: "signed-out", action: "signin", reason: result.reason };
    case "error":
      return { tool: "copilot", state: "failed", action: "attention", reason: result.reason };
  }
}

/** The sign-in check could not be made, which says nothing about the account. */
function signinUnchecked(row: ToolRow): boolean {
  return row.state === "failed" && row.action === "attention";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Setup end to end: tool rows for the window, install and sign-in routes, and the Watch gate.
 * Watch needs git and gh. Only a fleet with a snapshot may start before setup finishes.
 */
export class SetupService {
  private sender: HostSend | undefined;
  private state: SetupState | undefined;
  private refreshing: Promise<SetupState | undefined> | undefined;
  private queued: { force: boolean; promise: Promise<SetupState> } | undefined;
  private checking: Promise<SetupState> | undefined;
  private seat: { key: string; row: ToolRow } | undefined;
  private glab: ToolRow | undefined;
  private program: { key: string; access: ProgramAccess } | undefined;
  /**
   * gh's last proven answer: the account it was for, and whether it let Watch run. A check that
   * could not be made leaves it as it was, unless that check names another account.
   */
  private ghProof: { account: string | undefined; watch: boolean } | undefined;
  /** Counts finished gh sign-ins, so a read begun before one is dropped after it. */
  private ghSignins = 0;
  /** A sweep took its doctor before glab was read, so glab's first answer owes it a correction. */
  private glabOwed = false;
  private doctorReads = 0;
  /** Only a host run's first readiness read may start the sweep before glab and the seat answer. */
  private firstRead = true;
  private sweep: { instance: SetupSweep; failed: boolean } | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  // copilot and gh share one gh auth login flow.
  private readonly flows = new Map<"gh" | "glab", SigninFlow>();
  /** Sign-ins still running, also those a reconnect retired. */
  private readonly signins = new Set<Promise<void>>();
  private stopped = false;
  private sequence = 0;

  readonly routes: HostRoutes = {
    "setup.check": async (message, send) => {
      if (message.type !== "setup.check") return;
      const state = await this.check();
      send({
        version: PROTOCOL_VERSION,
        id: message.id,
        kind: "event",
        type: "setup.state",
        payload: this.state ?? state,
      });
    },
    "setup.install": async (message) => {
      if (message.type !== "setup.install") return;
      await this.install(message.payload.tool);
    },
    "setup.signin": async (message) => {
      if (message.type !== "setup.signin") return;
      await this.signin(message.payload, message.id);
    },
    "setup.signin.cancel": (message) => {
      if (message.type !== "setup.signin.cancel") return;
      const flow = this.flows.get("gh");
      if (flow?.requestId === message.payload.requestId && !flow.finished) {
        flow.abort.abort();
      }
    },
  };

  constructor(private readonly options: SetupServiceOptions) {}

  /** The latest Setup state, or undefined before the first refresh completes. */
  get current(): SetupState | undefined {
    return this.state;
  }

  get progress(): SweepProgress | undefined {
    return this.sweep?.instance.progress;
  }

  /** Sweep now: `now` forces a full read past cadence; the gate and the budget floor still hold. */
  requestSweep({
    now,
    scope,
  }: {
    now?: boolean | undefined;
    scope?: "rollout" | undefined;
  } = {}): Promise<boolean> {
    if (this.stopped || !this.sweep || this.state?.tools.some((row) => this.blocks(row))) {
      return Promise.reject(new Error("Watch is blocked by Readiness"));
    }
    return scope === "rollout"
      ? (this.sweep.instance.scopedRead?.() ?? Promise.resolve(false))
      : this.sweep.instance.sweep(now === true, true);
  }

  /**
   * Replaces the window sender, sends it the last state at once, and re-reads every tool so a
   * change made outside the app (a sign-out, an account switch) reaches the window and the gate.
   * Sign-in flows started for the previous connection are cancelled and retired: none of their
   * progress reaches the new one, and its next sign-in request starts a fresh flow.
   */
  connect(send: HostSend): void {
    this.endSignins();
    this.sender = send;
    if (this.state) this.post(this.state);
    void this.refresh().catch(this.options.onError);
    if (!this.timer && !this.stopped) {
      this.timer = setInterval(
        () => void this.refresh().catch(this.options.onError),
        this.options.intervalMs ?? REFRESH_MS,
      );
      this.timer.unref?.();
    }
  }

  private endSignins(): void {
    for (const flow of this.flows.values()) {
      flow.retired = true;
      flow.abort.abort();
    }
    this.flows.clear();
  }

  /** Doctor for the sweep: partial while glab cannot read GitLab, or has not been read itself. */
  doctor(): DoctorView {
    this.doctorReads++;
    if (!this.glab) {
      this.glabOwed = true;
      return { state: "partial", problems: [GLAB_UNREAD_REASON] };
    }
    if (this.glab.state === "ready") return { state: "clear", problems: [] };
    return { state: "partial", problems: [this.glab.reason ?? GITLAB_AREAS_REASON] };
  }

  /** Re-reads every tool, broadcasts a change, and starts or stops the sweep to match. */
  refresh(force = false): Promise<SetupState> {
    if (this.queued) {
      this.queued.force ||= force;
      return this.queued.promise;
    }
    if (this.refreshing) {
      // Requests made during a read coalesce into one read after it.
      const queued: { force: boolean; promise: Promise<SetupState> } = {
        force,
        promise: this.refreshing
          .catch(() => {})
          .then(() => {
            this.queued = undefined;
            return this.refresh(queued.force);
          }),
      };
      this.queued = queued;
      return queued.promise;
    }
    const early = this.firstRead ? { gated: false } : undefined;
    this.firstRead = false;
    const run = (async () => {
      try {
        const signins = this.ghSignins;
        const computed = await this.compute(force, early);
        if (signins !== this.ghSignins) {
          this.seat = undefined;
          return undefined;
        }
        const next = this.publish(computed, force);
        // The first read already started its sweep; one that failed waits for the next read.
        if (!(early?.gated && next.watchReady)) await this.gate(next.watchReady);
        return next;
      } finally {
        this.refreshing = undefined;
      }
    })();
    this.refreshing = run;
    return run.then((state) => state ?? this.refresh(force));
  }

  private publish(computed: SetupState, force = false): SetupState {
    const { checkedAt: _checkedAt, ...previous } = this.state ?? {};
    const changed = JSON.stringify(computed) !== JSON.stringify(previous);
    const checkedAt = force
      ? (this.options.clock ?? systemClock).now().toISOString()
      : this.state?.checkedAt;
    const next = {
      ...computed,
      ...(checkedAt === undefined ? {} : { checkedAt }),
    };
    this.state = next;
    if (changed || force) this.post(next);
    return next;
  }

  private check(): Promise<SetupState> {
    this.checking ??= Promise.resolve(this.options.retryPath?.())
      .catch(this.options.onError)
      .then(() => {
        if (this.stopped) throw new Error("Setup is stopped.");
        return this.refresh(true);
      })
      .then(async (next) => {
        const gh = next.tools.find((row) => row.tool === "gh");
        if (gh && GH_USABLE.has(gh.state)) await this.refreshBudget();
        return next;
      })
      .finally(() => {
        this.checking = undefined;
      });
    return this.checking;
  }

  private async refreshBudget(): Promise<void> {
    let rate: Pick<SweepStatus, "remaining" | "resetAt">;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(new Error(BUDGET_FAILED));
        }, BUDGET_TIMEOUT_MS);
      });
      const result = await Promise.race([this.options.refreshBudget(abort.signal), timeout]);
      rate = SweepStatusSchema.pick({ remaining: true, resetAt: true }).parse({
        remaining: result.remaining,
        resetAt: result.resetAt,
      });
    } catch {
      this.options.onError(new Error(BUDGET_FAILED));
      rate = { remaining: null, resetAt: null };
    } finally {
      clearTimeout(timer);
    }
    let base: SweepStatus;
    try {
      base = SweepStatusSchema.parse(this.options.sweepStatus());
    } catch (error) {
      this.options.onError(error);
      base = emptySweepStatus();
    }
    const status = SweepStatusSchema.parse({ ...base, ...rate });
    this.send({
      version: PROTOCOL_VERSION,
      id: `setup-budget-${++this.sequence}`,
      kind: "event",
      type: "sweep.status",
      payload: status,
    });
  }

  /** Ends the sign-ins and stops the sweep; await before closing its store. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    const sweep = this.sweep;
    this.sweep = undefined;
    this.endSignins();
    await Promise.all([
      sweep?.instance.stop(),
      Promise.race([
        Promise.allSettled(this.signins),
        delay(SIGNIN_STOP_MS, undefined, { ref: false }),
      ]),
    ]);
  }

  /**
   * Resolves once no read is in flight or queued, including one a reconnect started unawaited.
   * A read's own failure stays with its caller; this only waits for it to end, and rejects
   * naming what still runs once `timeoutMs` passes.
   */
  async settled(timeoutMs = SETTLE_TIMEOUT_MS): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const running = [
          this.checking && "a check",
          this.queued && "a queued refresh",
          this.refreshing && "a refresh",
        ].filter(Boolean);
        reject(
          new Error(
            `Setup did not settle within ${timeoutMs} ms: ${running.join(", ")} still running.`,
          ),
        );
      }, timeoutMs);
    });
    try {
      for (;;) {
        const pending = this.checking ?? this.queued?.promise ?? this.refreshing;
        if (!pending) return;
        await Promise.race([pending.catch(() => {}), expired]);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async install(tool: InstallTool): Promise<void> {
    if (tool === "copilot") throw new Error("Copilot is not installed through Setup");
    const job = (
      tool === "git"
        ? (await this.options.git()).install()
        : (await this.options.tools()).install(tool)
    ).catch(() => {
      // The installer keeps the failure in its readiness, which the next refresh reports.
    });
    // Installers mark the tool installing before their first await, so this read shows it.
    await this.refresh();
    await job;
    if (tool === "gh") this.seat = undefined;
    await this.refresh();
  }

  private async signin(request: SigninRequest, requestId: string): Promise<void> {
    if (this.stopped) return;
    const tool = request.tool;
    const key = tool === "glab" ? "glab" : "gh";
    if (this.flows.has(key)) {
      this.emit({ requestId, tool, state: "failed", reason: signinRunningReason(key) });
      return;
    }
    const flow: SigninFlow = {
      requestId,
      abort: new AbortController(),
      retired: false,
      finished: false,
    };
    this.flows.set(key, flow);
    const signal = flow.abort.signal;
    const report = (step: SetupSigninStep) => {
      if (flow.retired || flow.finished) return;
      if (signal.aborted && step.state !== "failed" && step.state !== "completed") return;
      flow.finished = step.state === "failed" || step.state === "completed";
      this.emit({ ...step, tool, requestId });
    };
    const run = (async () => {
      if (request.tool === "glab") {
        if (request.token !== undefined) {
          await signinGlab(this.options.exec, request.token, { report, signal });
        } else {
          report({ tool: "glab", state: "failed", reason: GLAB_TOKEN_NEEDED });
        }
      } else {
        const outcome = await signinGh(this.options.exec, { report, signal });
        this.seat = undefined;
        if (outcome.state === "completed") {
          this.ghSignins++;
          this.program = undefined;
          this.ghProof = undefined;
        }
      }
    })();
    this.signins.add(run);
    try {
      await run;
    } finally {
      this.signins.delete(run);
      if (this.flows.get(key) === flow) this.flows.delete(key);
    }
    if (!this.stopped) await this.refresh();
  }

  private async compute(force: boolean, early?: { gated: boolean }): Promise<SetupState> {
    const signins = this.ghSignins;
    let account: string | undefined;
    const blockers = Promise.all([
      this.gitRow(),
      this.toolRow("gh", async (exec) => {
        const read = await ghAccountStatus(exec);
        account = read.account;
        return read.status;
      }),
    ]);
    const glabRead = this.toolRow("glab", glabStatus);
    // Awaited below; a git or gh failure must not leave this one unhandled.
    glabRead.catch(() => {});
    const [git, gh] = await blockers;
    const current = signins === this.ghSignins;
    if (signinUnchecked(gh) && account !== undefined && account !== this.ghProof?.account) {
      this.ghProof = undefined;
      this.program = undefined;
      this.seat = undefined;
    }
    if (
      early &&
      current &&
      !this.stopped &&
      !this.blocks(git) &&
      !this.blocks(gh) &&
      this.options.hasSnapshot()
    ) {
      early.gated = true;
      await this.gate(true).catch(this.options.onError);
    }
    const credential = GH_USABLE.has(gh.state) ? await this.credential() : undefined;
    const key =
      !blocksWatch(gh) &&
      account &&
      credential &&
      credential !== "none" &&
      !credential.startsWith(GH_NOT_STARTED)
        ? `${account}:${credential}`
        : undefined;
    const cached = key && this.program?.key === key ? this.program.access : undefined;
    let access = force ? undefined : cached;
    const proof =
      !blocksWatch(gh) && !access
        ? programAccess(this.options.exec, this.options.stackRepo ?? STACK_REPO).then((answer) => {
            access = answer;
          })
        : undefined;
    const glab = await glabRead;
    if (glab.state !== "ready") {
      glab.reason = glab.reason ? `${glab.reason} ${GITLAB_AREAS_REASON}` : GITLAB_AREAS_REASON;
    }
    this.glab = glab;
    this.correctUnread();
    const copilot = await this.copilotRow(gh, force, credential);
    if (proof && !access && !cached && !this.stopped && signins === this.ghSignins) {
      // With a saved fleet, the window and Watch need not wait for a new credential's proof.
      if (early?.gated || this.options.hasSnapshot()) {
        const interim = this.setupState([copilot, git, gh, glab]);
        this.publish(interim);
        if (!early?.gated && interim.watchReady && !this.sweep) await this.gate(true);
      } else if (this.state && !this.state.watchReady) {
        // An absent row reads Checking. Never open Settings just for a pending first read.
        this.publish({
          tools: [copilot, git, glab],
          watchReady: false,
          disabledReason: "Checking gh.",
        });
      }
    }
    await proof;
    const checked = access && "action" in access ? { ...gh, ...access } : gh;
    if (signins === this.ghSignins && !signinUnchecked(gh)) {
      this.ghProof = { account, watch: !blocksWatch(checked) };
      this.program = key && access && access.state !== "unchecked" ? { key, access } : undefined;
    }
    const seat = access?.state === "signed-out" ? this.signedOutSeat() : copilot;
    return this.setupState([seat, git, checked, glab]);
  }

  private setupState(tools: ToolRow[]): SetupState {
    const blocking = tools.find((row) => this.blocks(row));
    const disabledReason = blocking
      ? `${WATCH_OFF} ${blocking.reason ?? `${blocking.tool} is not ready.`}`
      : null;
    return SetupStateSchema.parse({
      tools,
      watchReady: disabledReason === null,
      disabledReason,
    });
  }

  private blocks(row: ToolRow): boolean {
    return blocksWatch(row) && !(row.tool === "gh" && this.ghProof?.watch && signinUnchecked(row));
  }

  /**
   * Finds a tool the way HostExec runs it: the managed copy first, then the captured login-shell
   * PATH. A tool already on PATH serves Watch without a managed install.
   */
  private async find(tool: "git" | "gh" | "glab"): Promise<Found> {
    let readiness: Readiness;
    try {
      readiness =
        tool === "git"
          ? await (await this.options.git()).readiness()
          : await (await this.options.tools()).readiness(tool);
    } catch (error) {
      readiness = { state: "failed", error: errorText(error) };
    }
    if (readiness.state === "ready" || readiness.state === "needs-update") {
      return {
        source: "managed",
        version: readiness.version,
        outdated: readiness.state === "needs-update",
      };
    }
    const pending = installRow(tool, readiness);
    if (readiness.state === "installing" && pending) return { pending };
    const probe = await this.options.exec.runText(tool, ["--version"], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (probe.ok) {
      const version = /(\d+\.\d+\.\d+)/.exec(probe.data)?.[1];
      return { source: "path", version, outdated: false };
    }
    if (/timed out/i.test(probe.error)) {
      return {
        pending: { tool, state: "failed", action: "attention", reason: `${tool} timed out.` },
      };
    }
    return { pending: pending ?? { tool, state: "missing", action: "install" } };
  }

  private async gitRow(): Promise<ToolRow> {
    const found = await this.find("git");
    if ("pending" in found) return found.pending;
    const { source, version, outdated } = found;
    const reason = sourceText("git", source, version);
    return outdated
      ? {
          tool: "git",
          state: "needs-update",
          action: "install",
          reason,
          ...(version ? { version } : {}),
        }
      : { tool: "git", state: "ready", action: null, reason, ...(version ? { version } : {}) };
  }

  private async toolRow(tool: "gh" | "glab", read: typeof glabStatus): Promise<ToolRow> {
    const found = await this.find(tool);
    if ("pending" in found) return found.pending;
    const { source, version, outdated } = found;
    const status = await read(this.options.exec);
    const where = sourceText(tool, source, version);
    const row: ToolRow = {
      tool,
      ...status,
      reason: status.reason ? `${status.reason} ${where}` : where,
      ...(version ? { version } : {}),
    };
    // An outdated gh still serves Watch, so needs-update shows only once it is signed in.
    if (outdated && status.state === "ready") {
      return { ...row, state: "needs-update", action: "install" };
    }
    return row;
  }

  private signedOutSeat(): ToolRow {
    this.seat = undefined;
    return { tool: "copilot", state: "signed-out", action: "signin", reason: COPILOT_NEEDS_GH };
  }

  /** Probes a usable gh credential on change or an explicit check; otherwise uses the cached seat. */
  private async copilotRow(
    gh: ToolRow,
    force: boolean,
    credential: string | undefined,
  ): Promise<ToolRow> {
    const known = (reason: string): ToolRow =>
      this.seat?.row ?? { tool: "copilot", state: "failed", action: "attention", reason };
    if (signinUnchecked(gh)) return known(COPILOT_GH_UNCHECKED);
    if (credential === undefined) return this.signedOutSeat();
    if (credential.startsWith(GH_NOT_STARTED)) return known(credential);
    const key = `${gh.state}:${credential}`;
    if (!force && this.seat?.key === key) return this.seat.row;
    let row: ToolRow;
    try {
      const seat = await this.options.probeSeat();
      if (seat.kind === "error" && seat.reason.startsWith(GH_NOT_STARTED)) {
        return known(seat.reason);
      }
      row = seatRow(seat);
    } catch {
      row = { tool: "copilot", state: "failed", action: "attention", reason: SEAT_FAILED };
    }
    this.seat = { key, row };
    return row;
  }

  /** A fingerprint of gh's active credential, so an account switch re-probes the seat, or why gh did not start. */
  private async credential(): Promise<string> {
    const result = await this.options.exec.runText("gh", ["auth", "token", "--hostname", GH_HOST], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (!result.ok && result.error.startsWith(GH_NOT_STARTED)) return result.error;
    const token = result.ok ? result.data.trim() : "";
    return token ? createHash("sha256").update(token).digest("hex") : "none";
  }

  private async gate(ready: boolean): Promise<void> {
    if (this.stopped) return;
    if (ready) {
      if (!this.sweep) {
        this.sweep = { instance: this.options.createSweep(), failed: false };
        this.start(this.sweep);
      } else if (this.sweep.failed) {
        // A start that rejected may never have armed its timers, so try it again.
        this.sweep.failed = false;
        this.start(this.sweep);
      }
    } else if (this.sweep) {
      const sweep = this.sweep;
      this.sweep = undefined;
      await sweep.instance.stop();
    }
  }

  private correctUnread(): void {
    if (!this.glabOwed) return;
    this.glabOwed = false;
    // A failed start runs again at the next read, which saves with the glab now known.
    const sweep = this.sweep;
    if (!sweep || sweep.failed) return;
    const reads = this.doctorReads;
    sweep.instance
      .sweep()
      .catch(this.options.onError)
      .then(() => {
        // No doctor was read since glab answered, so this joined the partial sweep: run one more.
        if (this.doctorReads !== reads || this.stopped || this.sweep !== sweep || sweep.failed) {
          return;
        }
        sweep.instance.sweep().catch(this.options.onError);
      });
  }

  private start(sweep: { instance: SetupSweep; failed: boolean }): void {
    try {
      sweep.instance.start().catch((error: unknown) => {
        sweep.failed = true;
        this.options.onError(error);
      });
    } catch (error) {
      // The read that started it rejects with the error; the next read tries again.
      sweep.failed = true;
      throw error;
    }
  }

  private post(state: SetupState): void {
    this.send({
      version: PROTOCOL_VERSION,
      id: `setup-state-${++this.sequence}`,
      kind: "event",
      type: "setup.state",
      payload: state,
    });
  }

  private emit(progress: SetupSigninProgress): void {
    this.send({
      version: PROTOCOL_VERSION,
      id: `setup-signin-${++this.sequence}`,
      kind: "event",
      type: "setup.signin.progress",
      payload: progress,
    });
  }

  private send(message: Message): void {
    try {
      this.sender?.(message);
    } catch (error) {
      this.options.onError(error);
    }
  }
}
