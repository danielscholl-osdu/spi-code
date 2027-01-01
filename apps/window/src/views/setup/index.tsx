// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type SetupSigninProgress, SetupSigninSchema } from "@spi-code/contracts";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { Icon } from "../../components/icons/Icon.js";
import { Octicon } from "../../components/icons/Octicon.js";
import {
  isRunning,
  type RowStatus,
  type RowTone,
  readinessRows,
  signinFailure,
  TOOL_NAMES,
  type Tool,
  type ToolId,
} from "../../settings/readiness.js";
import { watchStore } from "../../store/watch.js";
import { clockTime } from "../../time.js";
import "./setup.css";

const icons: Record<ToolId, ReactNode> = {
  copilot: <Octicon name="copilot" size={18} />,
  git: <Icon name="branch" size={18} />,
  gh: <Icon name="github" size={18} />,
  glab: <Icon name="gitlab" size={18} />,
};
const TOKEN_PAGE = "https://community.opengroup.org/-/user_settings/personal_access_tokens";
const GLAB_REFUSED: Record<string, string> = {
  "GitLab did not accept that token.": "GitLab didn't accept that token",
};
type Progress = SetupSigninProgress | undefined;
const GLAB_UNSENT = "Could not send the sign-in to SPI Code. Try again.";
const SETUP_UNSENT = "Could not send the request to SPI Code.";

/** The dot, or a spinner while the host is busy, and the row's one line of words. */
function Line({ tone, text, alert }: { tone: RowTone; text: string; alert?: boolean | undefined }) {
  return (
    <p className="readiness-line" data-tone={tone} role={alert ? "alert" : undefined}>
      {tone === "busy" ? (
        <span className="readiness-spinner" aria-hidden />
      ) : (
        <span className="readiness-dot" aria-hidden />
      )}
      <span className="readiness-words" title={text}>
        {text}
      </span>
    </p>
  );
}

function DeviceCode({ code, url, cancel }: { code: string; url: string; cancel: ReactNode }) {
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  return (
    <div className="readiness-device">
      <input
        className="readiness-code"
        aria-label="Device code"
        readOnly
        value={code}
        style={{ width: `calc(${code.length}ch + ${code.length * 0.08}em)` }}
        onFocus={(event) => event.target.select()}
      />
      <button
        type="button"
        className="readiness-button"
        onClick={async () => {
          try {
            const copied = await window.spi.writeClipboard?.(code);
            setStatus(copied ? "Copied" : "Could not copy. Select and copy the text manually.");
          } catch {
            setStatus("Could not copy. Select and copy the text manually.");
          }
        }}
      >
        Copy code
      </button>
      <button
        type="button"
        className="readiness-button readiness-primary"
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
      <p role="status" className={status === "Copied" ? "visually-hidden" : undefined}>
        {status}
      </p>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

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
    if (isRunning(progress)) return;
    // The sent token waits in the field alone, never in state, and stays when nothing judged it.
    if (progress?.state === "failed" && progress.unchecked) {
      setFilled(!!field.current?.value.trim());
      return;
    }
    if (field.current) field.current.value = "";
    setFilled(false);
  }, [progress]);
  const failed = progress?.state === "failed" ? signinFailure(progress) : "";
  const refused = !!error || (progress?.state === "failed" && !progress.unchecked);
  const shown = error || (failed && (GLAB_REFUSED[failed] ?? failed));
  return (
    <form
      className="readiness-token"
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
      <span className="readiness-token-fields">
        <input
          ref={field}
          type="password"
          name="glab-token"
          aria-label="GitLab token"
          aria-describedby="readiness-token-note"
          placeholder={refused ? "Paste a new token" : "Paste a token"}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          aria-invalid={refused ? true : undefined}
          onInput={(event) => setFilled(event.currentTarget.value.trim() !== "")}
        />
        <button
          type="submit"
          className="readiness-button readiness-primary"
          disabled={disabled || !filled}
        >
          Sign in
        </button>
      </span>
      {shown ? (
        <span id="readiness-token-note" className="readiness-token-error" role="alert">
          {shown}
        </span>
      ) : (
        <span id="readiness-token-note" className="readiness-token-hint">
          Needs api or read_api ·{" "}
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
        </span>
      )}
      {linkError && (
        <span className="readiness-token-error" role="alert">
          {linkError}
        </span>
      )}
    </form>
  );
}

/** The way in when GitHub's authorization link fails: an SSO session, then a new gh sign-in. */
function SsoHint({ sso, busy }: { sso: NonNullable<Tool["sso"]>; busy: boolean }) {
  const [error, setError] = useState("");
  async function attempt(run: () => Promise<boolean>, failed: string) {
    setError("");
    try {
      if (!(await run())) setError(failed);
    } catch {
      setError(failed);
    }
  }
  return (
    <>
      <p className="readiness-hint">
        Link didn't work?{" "}
        <button
          type="button"
          className="readiness-link"
          disabled={busy}
          onClick={() =>
            attempt(
              () => window.spi.openExternal(sso.url),
              "Could not open github.com in your browser.",
            )
          }
        >
          Open {sso.owner} SSO ↗
        </button>
        , then{" "}
        <button
          type="button"
          className="readiness-link"
          disabled={busy}
          onClick={() =>
            attempt(async () => {
              await watchStore.getState().requestSetup("setup.signin", "gh");
              return true;
            }, SETUP_UNSENT)
          }
        >
          sign in again
        </button>
        . Use gh's GitHub account.
      </p>
      {error && (
        <p className="readiness-hint readiness-hint-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function ToolRow({ tool, status }: { tool: Tool; status: RowStatus }) {
  const epoch = useStore(watchStore, (state) => state.epoch);
  const requestId = useStore(watchStore, (state) =>
    tool.tool === "git" ? undefined : state.signinRequest[tool.tool],
  );
  const [failure, setFailure] = useState<{ epoch: number; action: Tool["action"] } | null>(null);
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
  const unsent = failure?.epoch === epoch && failure.action === tool.action;
  const { progress, running } = status;
  const busy = tool.state === "installing" || sending || requestId !== undefined || running;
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
      if (tool.action === "authorize" && tool.authorizeUrl) {
        return window.spi.openExternal(tool.authorizeUrl).then((opened) => {
          if (!opened) throw new Error("Could not open GitHub");
        });
      }
      if (tool.action === "attention") return watchStore.getState().requestSetup("setup.check");
      if (tool.action === "install")
        return watchStore.getState().requestSetup("setup.install", tool.tool);
      if (tool.action === "signin" && tool.tool !== "git" && tool.tool !== "glab")
        return watchStore.getState().requestSetup("setup.signin", tool.tool);
      throw new Error(`Unsupported setup action for ${tool.tool}`);
    });
  };
  const cancel =
    running && progress?.state !== "starting" && tool.tool !== "glab" && requestId ? (
      <button
        type="button"
        className="readiness-button readiness-ghost"
        disabled={sending}
        onClick={() =>
          sendRequest(() => watchStore.getState().requestSetup("setup.signin.cancel", requestId))
        }
      >
        {unsent ? "Try again" : "Cancel"}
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

  let line: { tone: RowTone; text: string; alert?: boolean } = status;
  let action = status.action;
  if (unsent) {
    line = {
      tone: "failure",
      text:
        tool.action === "authorize" ? "Could not open github.com in your browser." : SETUP_UNSENT,
      alert: true,
    };
    if (action || cancel) action = { label: "Try again", primary: true };
  }
  const end =
    cancel && !deviceCode ? (
      cancel
    ) : action && (!running || progress?.state === "starting") ? (
      <button
        type="button"
        className={`readiness-button readiness-action${action.primary ? " readiness-primary" : ""}`}
        disabled={!!busy}
        onClick={act}
      >
        {action.label}
      </button>
    ) : null;
  return (
    <fieldset
      className="readiness-row"
      data-tone={line.tone}
      aria-label={TOOL_NAMES[tool.tool]}
      title={tool.reason}
    >
      <span className="readiness-icon" aria-hidden>
        {icons[tool.tool]}
      </span>
      <div className="readiness-main">
        <div className="readiness-title">
          <h3 className="readiness-name">{TOOL_NAMES[tool.tool]}</h3>
          {tool.version && <span className="readiness-version">{tool.version}</span>}
        </div>
        <Line tone={line.tone} text={line.text} alert={line.alert} />
        {tool.sso && status.action && !running && (
          <SsoHint sso={tool.sso} busy={requestId !== undefined} />
        )}
        {deviceCode && (
          <DeviceCode
            key={deviceCode.requestId}
            code={deviceCode.deviceCode}
            url={deviceCode.url}
            cancel={cancel}
          />
        )}
      </div>
      {tokenForm ? (
        <GlabSignin key={epoch} busy={!!busy} progress={progress} />
      ) : (
        end && <span className="readiness-end">{end}</span>
      )}
    </fieldset>
  );
}

/** The Tools card: Check all, then a row per Watch tool in a fixed order. */
export default function Setup() {
  const setup = useStore(watchStore, (state) => state.setup);
  const signin = useStore(watchStore, (state) => state.signin);
  const signinOutcome = useStore(watchStore, (state) => state.signinOutcome);
  const signinRequest = useStore(watchStore, (state) => state.signinRequest);
  const rows = readinessRows({ setup, signin, signinOutcome, signinRequest });
  return (
    <section className="readiness-tools" aria-labelledby="readiness-tools-title">
      <div className="readiness-heading">
        <h2 id="readiness-tools-title">Tools</h2>
        <span className="readiness-spacer" />
        <ReadinessCheck />
      </div>
      <div className="readiness-group">
        {rows.map(({ id, tool, status }) =>
          tool && status ? (
            <ToolRow key={id} tool={tool} status={status} />
          ) : (
            <fieldset
              key={id}
              className="readiness-row"
              data-tone="busy"
              aria-label={TOOL_NAMES[id]}
            >
              <span className="readiness-icon" aria-hidden>
                {icons[id]}
              </span>
              <div className="readiness-main">
                <div className="readiness-title">
                  <h3 className="readiness-name">{TOOL_NAMES[id]}</h3>
                </div>
                <p className="readiness-line readiness-checking" data-tone="busy" role="status">
                  <span className="readiness-spinner" aria-hidden />
                  <span className="readiness-words">Checking</span>
                </p>
              </div>
            </fieldset>
          ),
        )}
      </div>
    </section>
  );
}
