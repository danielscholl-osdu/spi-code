// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type SetupSigninProgress,
  type SetupState,
  signinRunningReason,
} from "@spi-code/contracts";

export const OPEN_READINESS_EVENT = "spi-code:open-readiness";

export function openReadiness() {
  window.dispatchEvent(new Event(OPEN_READINESS_EVENT));
}

export const OPEN_MODEL_SETTINGS_EVENT = "spi-code:open-model-settings";

export function openModelSettings() {
  window.dispatchEvent(new Event(OPEN_MODEL_SETTINGS_EVENT));
}

export type Tool = SetupState["tools"][number];
export type ToolId = Tool["tool"];
export const TOOL_NAMES: Record<ToolId, string> = {
  copilot: "Copilot",
  git: "git",
  gh: "gh",
  glab: "glab",
};
export const TOOL_ORDER = Object.keys(TOOL_NAMES) as ToolId[];

/**
 * A row's dot: ready is green, attention amber and failure red; waiting is grey and busy a spinner.
 * Only attention and failure need the operator, so only they are counted.
 */
export type RowTone = "ready" | "attention" | "failure" | "waiting" | "busy";

export const needsOperator = (tone: RowTone) => tone === "attention" || tone === "failure";

/** What the readiness rows and their count read from the watch store. */
export interface ReadinessInput {
  setup: SetupState | null | undefined;
  signin: Partial<Record<SetupSigninProgress["tool"], SetupSigninProgress>>;
  signinOutcome: Partial<Record<SetupSigninProgress["tool"], SetupSigninProgress>>;
  signinRequest: Partial<Record<SetupSigninProgress["tool"], string>>;
}

export interface RowStatus {
  tone: RowTone;
  text: string;
  /** The row's one button, or null when it offers none. */
  action: { label: string; primary: boolean } | null;
  /** A sign-in answer the operator should hear when it arrives. */
  alert?: boolean;
  progress: SetupSigninProgress | undefined;
  /** The tool's sign-in is starting, showing a code, or waiting on the browser or a token check. */
  running: boolean;
  requested: boolean;
}

const SIGNED_OUT: Record<ToolId, string> = {
  copilot: "Signed out · threads can't start",
  git: "Signed out",
  gh: "Signed out · GitHub not read",
  glab: "Signed out · Sign in to check where you can push",
};
const CLASSIC = "Classic ghp_ token · remove it, then sign in to gh in your browser";
const RUNNING: readonly string[] = ["starting", "device-code", "waiting"];
/** gh states in which Copilot, which signs in through gh, cannot do anything yet. */
const GH_BLOCKS_COPILOT = new Set<Tool["state"]>([
  "classic-token",
  "missing",
  "installing",
  "failed",
]);

/** Host sign-in reasons that are fixed words, shown as sent; anything else gets fixed words. */
const SIGNIN_REASONS = new Set([
  "Sign-in was cancelled.",
  "gh sign-in did not complete.",
  "gh did not show a one-time code.",
  "That token is not in the expected form.",
  "GitLab did not accept that token.",
  "The GitLab token needs the api or read_api scope.",
  "glab could not store the token.",
  "Paste a GitLab token to sign in glab.",
  signinRunningReason("gh"),
  signinRunningReason("glab"),
]);
const GLAB_FAILED = "glab sign-in failed. Check the GitLab token and try again.";
const SIGNIN_FAILED = "Sign-in did not finish.";

export function signinFailure(progress: SetupSigninProgress): string {
  if (progress.state !== "failed") return "";
  if (progress.unchecked || SIGNIN_REASONS.has(progress.reason)) return progress.reason;
  return progress.tool === "glab" ? GLAB_FAILED : SIGNIN_FAILED;
}

export const isRunning = (progress: SetupSigninProgress | undefined) =>
  progress !== undefined && RUNNING.includes(progress.state);

/** The row's words when nothing else is happening, from the host's state and scopes. */
function stateLine(tool: Tool): { text: string; tone: RowTone } {
  switch (tool.state) {
    case "ready":
      return { text: "Ready", tone: "ready" };
    case "installing":
      return { text: "Installing", tone: "busy" };
    case "missing":
      return { text: "Not installed", tone: "attention" };
    case "needs-update":
      return { text: "Needs update", tone: "attention" };
    case "failed":
      return { text: tool.reason ? `Failed · ${tool.reason}` : "Failed", tone: "failure" };
    case "signed-out":
      return { text: SIGNED_OUT[tool.tool], tone: "attention" };
    case "access-unchecked":
    case "sso-required":
    case "no-access":
      return { text: tool.reason ?? "Cannot read GitHub", tone: "attention" };
    case "scope-missing": {
      if (tool.tool === "glab") return { text: "Needs api or read_api scope", tone: "attention" };
      const missing = tool.missingScopes ?? [];
      if (!missing.length) return { text: "Needs scopes", tone: "attention" };
      const list = new Intl.ListFormat("en", { type: "conjunction" }).format(missing);
      return {
        text: `Needs ${list} ${missing.length === 1 ? "scope" : "scopes"}`,
        tone: "attention",
      };
    }
    case "no-seat":
      return { text: "No Copilot seat on this account", tone: "attention" };
    case "classic-token":
      return { text: CLASSIC, tone: "attention" };
  }
}

/** The row's one action from the host's state. Copilot is never installed from Settings. */
function stateAction(tool: Tool): RowStatus["action"] {
  if (tool.state === "ready" || tool.state === "installing" || !tool.action) return null;
  if (tool.action === "signin" && (tool.tool === "git" || tool.tool === "glab")) return null;
  if (tool.action === "install" && tool.tool === "copilot") return null;
  if (tool.state === "failed") return { label: "Try again", primary: true };
  if (tool.action === "authorize") return { label: "Authorize", primary: true };
  if (tool.action === "attention") return { label: "Check again", primary: false };
  if (tool.action === "install")
    return { label: tool.state === "needs-update" ? "Update" : "Install", primary: true };
  return {
    label:
      tool.state === "scope-missing" || tool.state === "no-access" ? "Sign in again" : "Sign in",
    primary: true,
  };
}

const sibling = (id: ToolId): "copilot" | "gh" | undefined =>
  id === "copilot" ? "gh" : id === "gh" ? "copilot" : undefined;

/**
 * One row's dot, words and action from the host's state and the sign-in flows. The rows, the
 * header's count and the sidebar's dot all read it, so a row counts exactly when its dot is amber
 * or red.
 */
export function rowStatus(tool: Tool, input: ReadinessInput): RowStatus {
  const id = tool.tool;
  const progress = id === "git" ? undefined : (input.signin[id] ?? input.signinOutcome[id]);
  const requested = id !== "git" && input.signinRequest[id] !== undefined;
  const running = isRunning(progress);
  // Copilot and gh share one gh sign-in flow, so one waits while the other's runs.
  const other = sibling(id);
  const otherRunning =
    !!other && (input.signinRequest[other] !== undefined || isRunning(input.signin[other]));
  const gh = input.setup?.tools.find((row) => row.tool === "gh");
  const base = { progress, running, requested };
  let action = stateAction(tool);

  if (running && progress) {
    if (progress.state === "starting")
      return { ...base, tone: "busy", text: "Starting sign-in", action };
    if (progress.state === "device-code")
      return { ...base, tone: "attention", text: "Enter this code at github.com", action: null };
    if (id === "glab") return { ...base, tone: "busy", text: "Checking the token", action: null };
    return {
      ...base,
      tone: "attention",
      text: "Waiting for you to finish in the browser",
      action: null,
    };
  }
  if (progress?.state === "failed" && id !== "glab" && !otherRunning) {
    // Authorize opens a link rather than signing in, so it keeps its own name.
    if (action && tool.action !== "authorize") action = { label: "Try again", primary: true };
    return { ...base, tone: "failure", text: signinFailure(progress), action, alert: true };
  }
  if (otherRunning && other && !requested && tool.state !== "ready") {
    const above = TOOL_ORDER.indexOf(other) < TOOL_ORDER.indexOf(id);
    return {
      ...base,
      tone: "waiting",
      text: `Waits for the ${TOOL_NAMES[other]} sign-in ${above ? "above" : "below"}`,
      action: null,
    };
  }
  if (id === "copilot" && gh && GH_BLOCKS_COPILOT.has(gh.state))
    return { ...base, tone: "waiting", text: "Waits on gh", action: null };
  // The host adds to the reason it sends for a refused glab token; the hover still has it whole.
  const said =
    id === "glab" && progress?.state === "failed" && tool.reason?.startsWith(progress.reason);
  const line = stateLine(said ? { ...tool, reason: undefined } : tool);
  return { ...base, ...line, action };
}

/** Each row in the fixed order, or null for a tool the host has not reported yet. */
export function readinessRows(input: ReadinessInput) {
  return TOOL_ORDER.map((id) => {
    const tool = input.setup?.tools.find((row) => row.tool === id);
    return { id, tool, status: tool ? rowStatus(tool, input) : null };
  });
}

export type ReadinessDot = "attention" | "failure";

/** The rows that need the operator: red once one has failed, otherwise amber. */
export function readinessCount(
  input: ReadinessInput,
): { tone: ReadinessDot; count: number } | null {
  const tones = readinessRows(input).flatMap(({ status }) =>
    status && needsOperator(status.tone) ? [status.tone] : [],
  );
  if (!tones.length) return null;
  return { tone: tones.includes("failure") ? "failure" : "attention", count: tones.length };
}

/** The sidebar's dot over Settings: the same rows the header's count holds. */
export function readinessDot(input: ReadinessInput): ReadinessDot | null {
  return readinessCount(input)?.tone ?? null;
}

export function readinessCountLabel(count: number, still = false): string {
  return `${count} ${count === 1 ? "tool" : "tools"} ${still ? "still " : ""}${count === 1 ? "needs" : "need"} you`;
}

export const READINESS_DOT_LABEL: Record<ReadinessDot, string> = {
  attention: "A tool needs attention",
  failure: "A tool failed",
};
