// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type SetupSigninProgress,
  SetupSigninSchema,
  type SetupState,
  signinRunningReason,
} from "@spi-code/contracts";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { Icon } from "../../components/icons/Icon.js";
import { Octicon } from "../../components/icons/Octicon.js";
import { watchStore } from "../../store/watch.js";
import { clockTime } from "../../time.js";
import "./setup.css";

type Tool = SetupState["tools"][number];
type ToolId = Tool["tool"];
const names = { copilot: "Copilot", git: "git", gh: "gh", glab: "glab" };
const ORDER = Object.keys(names) as ToolId[];
const icons: Record<ToolId, ReactNode> = {
  copilot: <Octicon name="copilot" size={17} />,
  git: <Icon name="merge" size={17} />,
  gh: <Icon name="github" size={17} />,
  glab: <Icon name="gitlab" size={17} />,
};
const SIGNED_OUT: Record<ToolId, string> = {
  copilot: "Signed out · threads can't start",
  git: "Signed out",
  gh: "Signed out · GitHub not read",
  glab: "Signed out · Upstream GitLab and radar not read",
};
const CLASSIC = "Classic ghp_ token · remove it, then sign in to gh in your browser";
const TOKEN_PAGE = "https://community.opengroup.org/-/user_settings/personal_access_tokens";
const RUNNING = ["starting", "device-code", "waiting"];
type Tone = "warning" | "error" | "muted";

/** The row's one line when it is not ready, from the host's state and scopes. */
function toolLine(tool: Tool): { text: string; tone: Tone } | null {
  switch (tool.state) {
    case "ready":
    case "installing":
      return null;
    case "missing":
      return { text: "Not installed", tone: "warning" };
    case "needs-update":
      return { text: "Needs update", tone: "warning" };
    case "failed":
      return { text: tool.reason ? `Failed · ${tool.reason}` : "Failed", tone: "error" };
    case "signed-out":
      return { text: SIGNED_OUT[tool.tool], tone: "warning" };
    case "scope-missing": {
      if (tool.tool === "glab") return { text: "Needs api or read_api scope", tone: "warning" };
      const missing = tool.missingScopes ?? [];
      if (!missing.length) return { text: "Needs scopes", tone: "warning" };
      const list = new Intl.ListFormat("en", { type: "conjunction" }).format(missing);
      return {
        text: `Needs ${list} ${missing.length === 1 ? "scope" : "scopes"}`,
        tone: "warning",
      };
    }
    case "no-seat":
      return { text: "No Copilot seat on this account", tone: "warning" };
    case "classic-token":
      return { text: CLASSIC, tone: "warning" };
  }
}

/** The row's one action, or null when it offers none. */
function toolAction(tool: Tool): { label: string; primary: boolean } | null {
  if (tool.state === "ready" || tool.state === "installing" || !tool.action) return null;
  if (tool.action === "signin" && (tool.tool === "git" || tool.tool === "glab")) return null;
  if (tool.state === "failed") return { label: "Try again", primary: true };
  if (tool.action === "attention") return { label: "Check again", primary: false };
  if (tool.action === "install")
    return { label: tool.state === "needs-update" ? "Update" : "Install", primary: true };
  return { label: tool.state === "scope-missing" ? "Sign in again" : "Sign in", primary: true };
}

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
const GH_BLOCKS_COPILOT = new Set<Tool["state"]>([
  "classic-token",
  "missing",
  "installing",
  "failed",
]);
const SIGNIN_FAILED = "Sign-in did not finish.";

function signinFailure(progress: SetupSigninProgress): string {
  if (progress.state !== "failed") return "";
  if (progress.unchecked || SIGNIN_REASONS.has(progress.reason)) return progress.reason;
  return progress.tool === "glab" ? GLAB_FAILED : SIGNIN_FAILED;
}

function DeviceCode({ code, url, cancel }: { code: string; url: string; cancel: ReactNode }) {
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  return (
    <div className="readiness-more">
      <input
        className="readiness-code"
        aria-label="Device code"
        readOnly
        value={code}
        size={code.length}
        onFocus={(event) => event.target.select()}
      />
      <button
        type="button"
        onClick={async () => {
          try {
            const copied = await window.spi.writeClipboard?.(code);
            setStatus(copied ? "Copied" : "Could not copy. Select and copy the text manually.");
          } catch {
            setStatus("Could not copy. Select and copy the text manually.");
          }
        }}
      >
        <Icon name="copy" size={14} />
        Copy code
      </button>
      <button
        type="button"
        className="readiness-primary"
        onClick={async () => {
          setError("");
          try {
            if (url !== "https://github.com/login/device" || !(await window.spi.openExternal(url)))
              setError("Could not open github.com in your browser.");
          } catch {
            setError("Could not open github.com in your browser.");
          }
        }}
      >
        Open github.com ↗
      </button>
      <span className="readiness-spacer" />
      {cancel}
      {status && <p role="status">{status}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

type Progress = SetupSigninProgress | undefined;
const GLAB_UNSENT = "Could not send the sign-in to SPI Code. Try again.";
const SETUP_UNSENT = "Could not send the request to SPI Code.";

/** Check all, with the last forced check in its hover and a send failure beside it. */
function ReadinessCheck() {
  const checkedAt = useStore(watchStore, (state) => state.setup?.checkedAt);
  const checking = useStore(watchStore, (state) => state.setupCheckRequest !== null);
  const epoch = useStore(watchStore, (state) => state.epoch);
  const hostError = useStore(watchStore, (state) => state.setupCheckError);
  const [failure, setFailure] = useState<number | null>(null);
  const unsent = failure === epoch || hostError === SETUP_UNSENT;
  return (
    <>
      {(hostError || failure === epoch) && (
        <span className="readiness-check-error" role="alert">
          {unsent ? "Check didn't send" : hostError}
        </span>
      )}
      <button
        type="button"
        className="readiness-check"
        title={
          checkedAt ? `Last manual check: ${clockTime(checkedAt, { hint: false })}` : undefined
        }
        disabled={checking}
        onClick={async () => {
          if (watchStore.getState().setupCheckRequest !== null) return;
          setFailure(null);
          try {
            await watchStore.getState().requestSetup("setup.check");
          } catch {
            if (watchStore.getState().epoch === epoch) setFailure(epoch);
          }
        }}
      >
        <Icon name="refresh" size={14} />
        {checking ? "Checking" : "Check all"}
      </button>
    </>
  );
}

function GlabSignin({ busy, progress }: { busy: boolean; progress: Progress }) {
  const field = useRef<HTMLInputElement>(null);
  const [filled, setFilled] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState<{ progress: Progress } | null>(null);
  const [linkError, setLinkError] = useState("");
  const disabled = busy || (sent !== null && sent.progress === progress);
  useEffect(() => {
    if (progress && RUNNING.includes(progress.state)) return;
    // The sent token waits in the field alone, never in state, and stays when nothing judged it.
    if (progress?.state === "failed" && progress.unchecked) {
      setFilled(!!field.current?.value.trim());
      return;
    }
    if (field.current) field.current.value = "";
    setFilled(false);
  }, [progress]);
  const failed = progress?.state === "failed" ? signinFailure(progress) : "";
  const refused = error || (progress?.state === "failed" && !progress.unchecked);
  const shown = error || failed;
  return (
    <form
      className="readiness-more readiness-token"
      aria-label="glab sign-in"
      onSubmit={async (event) => {
        event.preventDefault();
        const input = field.current;
        if (!input || disabled) return;
        const token = input.value.trim();
        const clear = () => {
          input.value = "";
          setFilled(false);
        };
        if (!token) return clear();
        const parsed = SetupSigninSchema.safeParse({ tool: "glab", token });
        if (!parsed.success) {
          clear();
          setError(parsed.error.issues[0]?.message ?? "Enter a valid GitLab token.");
          return;
        }
        try {
          await watchStore.getState().requestSetup("setup.signin", "glab", token);
        } catch {
          clear();
          setError(GLAB_UNSENT);
          return;
        }
        setError("");
        setSent({ progress });
      }}
    >
      <label>
        GitLab token
        <input
          ref={field}
          type="password"
          name="glab-token"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          aria-invalid={refused ? true : undefined}
          onInput={(event) => setFilled(event.currentTarget.value.trim() !== "")}
        />
      </label>
      <button type="submit" className="readiness-primary" disabled={disabled || !filled}>
        Sign in
      </button>
      {shown && (
        <p className="readiness-token-error" role="alert">
          {shown}
        </p>
      )}
      <p className="readiness-token-hint">
        <span>Needs api or read_api</span>
        <button
          type="button"
          className="readiness-link"
          onClick={async () => {
            setLinkError("");
            try {
              if (!(await window.spi.openExternal(TOKEN_PAGE)))
                setLinkError("Could not open community.opengroup.org in your browser.");
            } catch {
              setLinkError("Could not open community.opengroup.org in your browser.");
            }
          }}
        >
          Create token ↗
        </button>
      </p>
      {linkError && <p role="alert">{linkError}</p>}
    </form>
  );
}

function ToolRow({ tool, order }: { tool: Tool; order: readonly ToolId[] }) {
  const progress = useStore(watchStore, (state) =>
    tool.tool === "git" ? undefined : (state.signin[tool.tool] ?? state.signinOutcome[tool.tool]),
  );
  const epoch = useStore(watchStore, (state) => state.epoch);
  const requestId = useStore(watchStore, (state) =>
    tool.tool === "git" ? undefined : state.signinRequest[tool.tool],
  );
  // Copilot and gh share one gh sign-in flow, so one waits while the other's runs.
  const sibling = tool.tool === "copilot" ? "gh" : tool.tool === "gh" ? "copilot" : undefined;
  const siblingRunning = useStore(watchStore, (state) => {
    if (!sibling) return false;
    const step = state.signin[sibling];
    return state.signinRequest[sibling] !== undefined || !!(step && RUNNING.includes(step.state));
  });
  const gh = useStore(watchStore, (state) => state.setup?.tools.find((row) => row.tool === "gh"));
  const [failure, setFailure] = useState<{
    epoch: number;
    action: Tool["action"];
  } | null>(null);
  const sends = useRef({ sequence: 0, pending: false });
  const [sending, setSending] = useState(false);
  useLayoutEffect(() => {
    sends.current.sequence++;
    sends.current.pending = false;
    setSending(false);
    setFailure((current) =>
      current?.epoch === epoch && current.action === tool.action ? current : null,
    );
    return () => {
      sends.current.sequence++;
    };
  }, [epoch, tool.action]);
  const error =
    failure?.epoch === epoch && failure.action === tool.action ? SETUP_UNSENT : undefined;
  const running = progress !== undefined && RUNNING.includes(progress.state);
  const busy = tool.state === "installing" || sending || requestId !== undefined || running;
  const signinError =
    progress?.state === "failed" && tool.tool !== "glab" && !siblingRunning
      ? signinFailure(progress)
      : undefined;
  // Copilot signs in through gh, so it waits while gh cannot run that sign-in.
  const waitsOnGh =
    tool.tool === "copilot" &&
    (tool.state === "signed-out" || tool.state === "classic-token") &&
    !!gh &&
    GH_BLOCKS_COPILOT.has(gh.state);
  const waitsForSibling =
    !!sibling && siblingRunning && !running && requestId === undefined && tool.state !== "ready";
  async function sendRequest(request: () => void | Promise<void>) {
    if (sends.current.pending) return;
    const sequence = ++sends.current.sequence;
    sends.current.pending = true;
    setSending(true);
    setFailure(null);
    try {
      await request();
    } catch {
      if (sends.current.sequence === sequence) setFailure({ epoch, action: tool.action });
    } finally {
      if (sends.current.sequence === sequence) {
        sends.current.pending = false;
        setSending(false);
      }
    }
  }
  const act = () => {
    if (busy) return;
    return sendRequest(() => {
      if (tool.action === "attention") return watchStore.getState().requestSetup("setup.check");
      if (tool.action === "install")
        return watchStore.getState().requestSetup("setup.install", tool.tool);
      if (tool.action === "signin" && tool.tool !== "git" && tool.tool !== "glab")
        return watchStore.getState().requestSetup("setup.signin", tool.tool);
      throw new Error(`Unsupported setup action for ${tool.tool}`);
    });
  };
  const cancel =
    running && progress.state !== "starting" && tool.tool !== "glab" && requestId ? (
      <button
        type="button"
        className="readiness-action readiness-link"
        disabled={sending}
        onClick={() =>
          sendRequest(() => watchStore.getState().requestSetup("setup.signin.cancel", requestId))
        }
      >
        {error ? "Try again" : "Cancel"}
      </button>
    ) : null;
  const deviceCode = progress?.state === "device-code" ? progress : undefined;
  // A read that lands during or after the sign-in must not take the form, its token or its answer away.
  const tokenForm =
    tool.tool === "glab" &&
    tool.state !== "ready" &&
    (tool.action === "signin" ||
      requestId !== undefined ||
      running ||
      progress?.state === "failed");

  let line: { text: string; tone: Tone; alert?: boolean } | null;
  let action: { label: string; primary: boolean } | null = toolAction(tool);
  if (error) {
    line = { text: error, tone: "error", alert: true };
    if (action || cancel) action = { label: "Try again", primary: true };
  } else if (running) {
    line =
      progress.state === "starting"
        ? { text: "Starting sign-in", tone: "muted" }
        : progress.state === "device-code"
          ? { text: "Enter this code at github.com", tone: "warning" }
          : tool.tool === "glab"
            ? { text: "Checking the token", tone: "muted" }
            : { text: "Waiting for you to finish in the browser", tone: "muted" };
  } else if (signinError) {
    line = { text: signinError, tone: "error", alert: true };
    action = action && { label: "Try again", primary: true };
  } else if (waitsForSibling) {
    const above = order.indexOf(sibling) < order.indexOf(tool.tool);
    line = {
      text: `Waits for the ${names[sibling]} sign-in ${above ? "above" : "below"}`,
      tone: "muted",
    };
    action = null;
  } else if (waitsOnGh) {
    line = { text: "Waits on gh", tone: "warning" };
    action = null;
  } else {
    // The host adds to the reason it sends for the row; the hover still has it whole.
    const said =
      tokenForm && progress?.state === "failed" && tool.reason?.startsWith(progress.reason);
    line = toolLine(said ? { ...tool, reason: undefined } : tool);
  }

  const end =
    tool.state === "ready" && !running && !error && !signinError ? (
      <span className="readiness-ready" role="img" aria-label="Ready">
        <Icon name="check" size={18} />
      </span>
    ) : cancel && !deviceCode ? (
      cancel
    ) : action && (!running || progress.state === "starting") ? (
      <button
        type="button"
        className={action.primary ? "readiness-action readiness-primary" : "readiness-action"}
        disabled={!!busy}
        onClick={act}
      >
        {action.label}
      </button>
    ) : null;
  return (
    <fieldset className="readiness-row" aria-label={names[tool.tool]} title={tool.reason}>
      <div className="readiness-head">
        <span className="readiness-tile" aria-hidden>
          {icons[tool.tool]}
        </span>
        <div className="readiness-main">
          <div className="readiness-title">
            <h3 className="readiness-name">{names[tool.tool]}</h3>
            {tool.version && <span className="readiness-version">{tool.version}</span>}
          </div>
          {line && (
            <p
              className="readiness-line"
              data-tone={line.tone}
              role={line.alert ? "alert" : undefined}
            >
              {line.text}
            </p>
          )}
        </div>
        {end}
      </div>
      {tokenForm && <GlabSignin key={epoch} busy={!!busy} progress={progress} />}
      {tool.state === "installing" && (
        <div className="readiness-more" role="status">
          <span className="readiness-more-label">Installing</span>
          <progress aria-label={`Installing ${names[tool.tool]}`} />
        </div>
      )}
      {deviceCode && (
        <DeviceCode
          key={deviceCode.requestId}
          code={deviceCode.deviceCode}
          url={deviceCode.url}
          cancel={cancel}
        />
      )}
    </fieldset>
  );
}

/** Readiness: one Tools card with Check all, a row per Watch tool in a fixed order. */
export default function Setup() {
  const setup = useStore(watchStore, (state) => state.setup);
  return (
    <section className="readiness-tools" aria-labelledby="readiness-tools-title">
      <div className="readiness-heading">
        <h2 id="readiness-tools-title">Tools</h2>
        <span className="readiness-spacer" />
        <ReadinessCheck />
      </div>
      <div className="readiness-group">
        {ORDER.map((id) => {
          const tool = setup?.tools.find((item) => item.tool === id);
          return tool ? (
            <ToolRow key={id} tool={tool} order={ORDER} />
          ) : (
            <fieldset key={id} className="readiness-row" aria-label={names[id]}>
              <div className="readiness-head">
                <span className="readiness-tile" aria-hidden>
                  {icons[id]}
                </span>
                <div className="readiness-main">
                  <div className="readiness-title">
                    <h3 className="readiness-name">{names[id]}</h3>
                  </div>
                </div>
                <span className="readiness-checking" role="status">
                  Checking
                </span>
              </div>
            </fieldset>
          );
        })}
      </div>
    </section>
  );
}
