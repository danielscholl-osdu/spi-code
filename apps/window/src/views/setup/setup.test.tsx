// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  PROTOCOL_VERSION,
  SetupSigninSchema,
  type SetupState,
  signinRunningReason,
  WatchMessageSchema,
} from "@spi-code/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Shell } from "../../app/Shell.js";
import { watchStore } from "../../store/watch.js";
import { hostMessage, installSpi } from "../../test-utils/harness.js";
import Setup from "./index.js";

const sweepSchedule = {
  sweepMs: 300_000,
  gitlabMs: 1_800_000,
  securityMs: 1_800_000,
  releasesMs: 3_600_000,
};

type Tool = SetupState["tools"][number];
const tools: Tool["tool"][] = ["copilot", "git", "gh", "glab"];
let container: HTMLDivElement;
let root: Root;
let harness: ReturnType<typeof installSpi>;
const send = vi.fn();
const unhandled = vi.fn();

beforeEach(() => {
  unhandled.mockClear();
  window.addEventListener("error", unhandled);
  window.addEventListener("unhandledrejection", unhandled);
  process.on("unhandledRejection", unhandled);
  window.location.hash = "";
  harness = installSpi({ postMessage: send });
  send.mockReset();
  watchStore.setState({
    setup: null,
    sweep: null,
    snapshot: null,
    signin: {},
    signinOutcome: {},
    signinRequest: {},
    setupCheckRequest: null,
    setupCheckError: null,
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  window.removeEventListener("error", unhandled);
  window.removeEventListener("unhandledrejection", unhandled);
  process.off("unhandledRejection", unhandled);
  await act(async () => root.unmount());
  container.remove();
  watchStore.setState({
    setup: null,
    sweep: null,
    snapshot: null,
    signin: {},
    signinOutcome: {},
    signinRequest: {},
    setupCheckRequest: null,
    setupCheckError: null,
  });
  vi.restoreAllMocks();
  harness.restore();
});
const render = (node: ReactNode = <Setup />) => act(async () => root.render(node));
const receive = (type: string, payload: unknown, id = "host") =>
  act(async () => {
    watchStore
      .getState()
      .receive(hostMessage({ version: PROTOCOL_VERSION, kind: "event", id, type, payload }));
  });
type SigninTool = "copilot" | "gh" | "glab";
/** Host progress for the tool's pending request, or for `requestId` when given. */
const progress = (
  payload: { tool: SigninTool; state: string; [key: string]: unknown },
  requestId = watchStore.getState().signinRequest[payload.tool],
) => receive("setup.signin.progress", { requestId, ...payload });
/** Marks sign-ins pending for tests that start from host progress rather than a click. */
const pending = (requests: Partial<Record<SigninTool, string>>) =>
  act(async () => {
    watchStore.setState({ signinRequest: { ...watchStore.getState().signinRequest, ...requests } });
  });
const state = (overrides: Partial<Tool> = {}): SetupState => ({
  watchReady: false,
  disabledReason: "Sign in to gh with repo and workflow scopes",
  tools: tools.map((tool) => ({ tool, state: "ready", action: null, ...overrides })),
});
const deferredSend = () => {
  let resolve: () => void;
  let reject: (error: Error) => void;
  const promise = new Promise<void>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve: () => resolve(), reject: (error: Error) => reject(error) };
};

const CLASSIC = "Classic ghp_ token · remove it, then sign in to gh in your browser";
/** One tool in a state with the others ready: its line, its one action and what the action sends. */
const cases: [
  Tool["tool"],
  Tool["state"],
  Tool["action"],
  Partial<Tool>,
  string | null,
  string | null,
  unknown,
][] = [
  [
    "git",
    "missing",
    "install",
    {},
    "Not installed",
    "Install",
    { type: "setup.install", payload: { tool: "git" } },
  ],
  ["git", "installing", null, {}, "Installing", null, null],
  ["gh", "ready", null, { version: "2.107.0" }, "Ready", null, null],
  [
    "gh",
    "needs-update",
    "install",
    { version: "2.31.0" },
    "Needs update",
    "Update",
    { type: "setup.install", payload: { tool: "gh" } },
  ],
  [
    "git",
    "failed",
    "install",
    { reason: "git could not be installed: offline" },
    "Failed · git could not be installed: offline",
    "Try again",
    { type: "setup.install", payload: { tool: "git" } },
  ],
  [
    "glab",
    "failed",
    "attention",
    { reason: "glab did not report its sign-in state." },
    "Failed · glab did not report its sign-in state.",
    "Try again",
    { type: "setup.check", payload: {} },
  ],
  [
    "copilot",
    "failed",
    "attention",
    {},
    "Failed",
    "Try again",
    { type: "setup.check", payload: {} },
  ],
  [
    "gh",
    "signed-out",
    "signin",
    {},
    "Signed out · GitHub not read",
    "Sign in",
    { type: "setup.signin", payload: { tool: "gh" } },
  ],
  [
    "copilot",
    "signed-out",
    "signin",
    {},
    "Signed out · threads can't start",
    "Sign in",
    { type: "setup.signin", payload: { tool: "copilot" } },
  ],
  [
    "glab",
    "signed-out",
    "signin",
    {},
    "Signed out · Sign in to check where you can push",
    null,
    null,
  ],
  [
    "gh",
    "scope-missing",
    "signin",
    { missingScopes: ["workflow"] },
    "Needs workflow scope",
    "Sign in again",
    { type: "setup.signin", payload: { tool: "gh" } },
  ],
  [
    "gh",
    "scope-missing",
    "signin",
    { missingScopes: ["repo", "workflow"] },
    "Needs repo and workflow scopes",
    "Sign in again",
    { type: "setup.signin", payload: { tool: "gh" } },
  ],
  [
    "glab",
    "scope-missing",
    "signin",
    { missingScopes: ["api"] },
    "Needs api or read_api scope",
    null,
    null,
  ],
  [
    "copilot",
    "no-seat",
    "attention",
    {},
    "No Copilot seat on this account",
    "Check again",
    { type: "setup.check", payload: {} },
  ],
  [
    "gh",
    "classic-token",
    "attention",
    {},
    CLASSIC,
    "Check again",
    { type: "setup.check", payload: {} },
  ],
];
const label = (tool: Tool["tool"]) => (tool === "copilot" ? "Copilot" : tool);
const withTool = (tool: Tool["tool"], row: Omit<Tool, "tool">): SetupState => {
  const setup = state();
  setup.tools = setup.tools.map((item) => (item.tool === tool ? { tool, ...row } : item));
  return setup;
};
const row = (name: string) => container.querySelector(`.readiness-row[aria-label="${name}"]`);
const line = (name: string) => row(name)?.querySelector(".readiness-words")?.textContent ?? null;
const tone = (name: string) => row(name)?.getAttribute("data-tone") ?? null;
const endButtons = (name: string) =>
  container.querySelectorAll<HTMLButtonElement>(
    `.readiness-row[aria-label="${name}"] .readiness-end button`,
  );

it("keeps the tool grid in fixed order with the host's reason in each row's hover, a version and no budget row", async () => {
  const setup = state();
  setup.tools = [
    { tool: "glab", state: "installing", action: "install" },
    {
      tool: "gh",
      state: "signed-out",
      action: "signin",
      reason: "Finish signing in with repo and workflow scopes.",
    },
    { tool: "git", state: "ready", action: "install", version: "2.56.0" },
    { tool: "copilot", state: "ready", action: null, reason: "octocat - Business seat" },
  ];
  await receive("setup.state", setup);
  await receive("sweep.status", {
    remaining: 4865,
    floor: 10,
    resetAt: "2026-11-08T15:36:00.000Z",
    deferredAreas: [],
    nextSweepAt: null,
    schedule: sweepSchedule,
    lastSweep: null,
  });
  await render();
  expect(
    [...container.querySelectorAll(".readiness-row")].map((row) => row.getAttribute("aria-label")),
  ).toEqual(["Copilot", "git", "gh", "glab"]);
  expect(container.textContent).not.toContain("points left");
  expect(container.textContent).not.toContain("budget");
  for (const name of ["Copilot", "git"]) {
    expect(row(name)?.querySelector("button")).toBeNull();
    expect(line(name)).toBe("Ready");
    expect(tone(name)).toBe("ready");
    expect(
      row(name)?.querySelector(".readiness-line[data-tone=ready] .readiness-dot"),
    ).not.toBeNull();
  }
  expect(row("Copilot")?.getAttribute("title")).toBe("octocat - Business seat");
  expect(row("Copilot")?.textContent).not.toContain("octocat");
  expect(row("git")?.querySelector(".readiness-version")?.textContent).toBe("2.56.0");
  expect(row("gh")?.getAttribute("title")).toBe(setup.tools[1]?.reason);
  expect(line("glab")).toBe("Installing");
  expect(tone("glab")).toBe("busy");
  expect(row("glab")?.querySelector(".readiness-spinner")).not.toBeNull();
  expect(row("glab")?.querySelector(".readiness-dot")).toBeNull();
  expect(row("glab")?.querySelector("progress")).toBeNull();
  expect(row("glab")?.querySelector("button")).toBeNull();
});

it.each(["copilot", "gh"] as const)(
  "cancels a waiting %s sign-in by its request id and reports an unsent cancel safely",
  async (tool) => {
    await receive("setup.state", state({ state: "signed-out", action: "signin" }));
    await pending({ [tool]: `waiting-${tool}` });
    await progress({ tool, state: "waiting" });
    await render();
    const name = tool === "copilot" ? "Copilot" : tool;
    const row = container.querySelector(`.readiness-row[aria-label="${name}"]`);
    const cancel = () => row?.querySelector<HTMLButtonElement>(".readiness-end button");
    expect(cancel()?.textContent).toBe("Cancel");
    expect(line(name)).toBe("Waiting for you to finish in the browser");
    expect(tone(name)).toBe("attention");
    const failure = deferredSend();
    send.mockReturnValueOnce(failure.promise);
    await act(async () => {
      cancel()?.click();
      cancel()?.click();
    });
    expect(sent()).toEqual([
      { type: "setup.signin.cancel", payload: { requestId: `waiting-${tool}` } },
    ]);
    expect(cancel()?.disabled).toBe(true);
    await act(async () => failure.reject(new Error(`Denied ${token} ABCD-1234`)));
    expect(row?.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not send the request to SPI Code.",
    );
    expect(cancel()?.textContent).toBe("Try again");
    expect(container.innerHTML).not.toContain(token);
    expect(container.innerHTML).not.toContain("ABCD-1234");
    await act(async () => cancel()?.click());
    expect(sent()).toHaveLength(2);
    expect(watchStore.getState().signinRequest[tool]).toBe(`waiting-${tool}`);
    await progress({ tool, state: "failed", reason: "Sign-in cancelled." });
    expect(row?.querySelector('[role="alert"]')?.textContent).toBe("Sign-in did not finish.");
  },
);

it("keeps a device code in its own field, copies it through the host and opens only the GitHub device page", async () => {
  const rendererCopy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const copy = vi.fn(async (_text: string) => true);
  window.spi.writeClipboard = copy;
  const open = vi.mocked(window.spi.openExternal).mockResolvedValue(true);
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await pending({ gh: "req-gh" });
  await progress({
    tool: "gh",
    state: "device-code",
    deviceCode: "ABCD-1234",
    url: "https://github.com/login/device",
  });
  await render();
  const row = container.querySelector('.readiness-row[aria-label="gh"]');
  const button = (label: string) =>
    [...(row?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
      (item) => item.textContent === label,
    );
  const field = row?.querySelector<HTMLInputElement>(".readiness-code");
  expect(field?.value).toBe("ABCD-1234");
  expect(row?.textContent).not.toContain("ABCD-1234");
  expect(
    [...container.querySelectorAll("[value]")].filter((item) =>
      item.getAttribute("value")?.includes("ABCD-1234"),
    ),
  ).toEqual([field]);
  await act(async () => button("Copy code")?.click());
  await act(async () => button("Open github.com ↗")?.click());
  expect(copy).toHaveBeenCalledExactlyOnceWith("ABCD-1234");
  expect(rendererCopy).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledWith("https://github.com/login/device");
  open.mockResolvedValueOnce(false);
  await act(async () => button("Open github.com ↗")?.click());
  expect(row?.querySelector('[role="alert"]')?.textContent).toBe(
    "Could not open github.com in your browser.",
  );
  open.mockClear();
  await progress({
    tool: "gh",
    state: "device-code",
    deviceCode: "ABCD-1234",
    url: "https://example.com/login/device",
  });
  await act(async () => button("Open github.com ↗")?.click());
  expect(open).not.toHaveBeenCalled();
  await progress({ tool: "gh", state: "failed", reason: `Expired ${token} ABCD-1234` });
  expect(row?.querySelector(".readiness-code")).toBeNull();
  expect(row?.querySelector('[role="alert"]')?.textContent).toBe("Sign-in did not finish.");
  expect(row?.querySelector(".readiness-action")?.textContent).toBe("Try again");
  expect(container.innerHTML).not.toContain(token);
  expect(container.innerHTML).not.toContain("ABCD-1234");
});

const AUTHORIZE_URL = "https://github.com/enterprises/fixture/sso?authorization_request=1";
const ssoRefused = withTool("gh", {
  state: "sso-required",
  action: "authorize",
  reason: "Azure's SSO has not authorized this gh sign-in",
  authorizeUrl: AUTHORIZE_URL,
  sso: { owner: "Azure", url: "https://github.com/orgs/Azure/sso" },
});
const ssoLink = (text: string) =>
  [...(row("gh")?.querySelectorAll<HTMLButtonElement>(".readiness-link") ?? [])].find(
    (item) => item.textContent === text,
  );
const click = (button: HTMLButtonElement | undefined) => act(async () => button?.click());
const ghButtons = () => Array.from(endButtons("gh"), (item) => item.textContent);

it("gives an SSO refusal a second way in that outlasts a failed sign-in", async () => {
  const open = vi.mocked(window.spi.openExternal).mockResolvedValue(true);
  await receive("setup.state", ssoRefused);
  await render();
  await click(endButtons("gh")[0]);
  await click(ssoLink("Open Azure SSO ↗"));
  expect(open.mock.calls).toEqual([[AUTHORIZE_URL], ["https://github.com/orgs/Azure/sso"]]);
  open.mockResolvedValueOnce(false);
  await click(ssoLink("Open Azure SSO ↗"));
  expect(row("gh")?.querySelector('[role="alert"]')?.textContent).toBe(
    "Could not open github.com in your browser.",
  );
  send.mockRejectedValueOnce(new Error("Host port is not connected"));
  await click(ssoLink("sign in again"));
  expect(row("gh")?.querySelector('[role="alert"]')?.textContent).toBe(
    "Could not send the request to SPI Code.",
  );
  send.mockClear();
  await click(ssoLink("sign in again"));
  expect(sent()).toEqual([{ type: "setup.signin", payload: { tool: "gh" } }]);
  expect(ssoLink("sign in again")?.disabled).toBe(true);
  await progress({ tool: "gh", state: "waiting" });
  expect(ssoLink("sign in again")).toBeUndefined();
  await progress({ tool: "gh", state: "failed", reason: "gh sign-in did not complete." });
  await receive("setup.state", ssoRefused);
  expect(line("gh")).toBe("gh sign-in did not complete.");
  expect(ghButtons()).toEqual(["Authorize"]);
  open.mockClear();
  await click(endButtons("gh")[0]);
  expect(open.mock.calls).toEqual([[AUTHORIZE_URL]]);
  expect(ssoLink("sign in again")).toBeDefined();
  expect(unhandled).not.toHaveBeenCalled();
});

it.each(["authorize", "cancel"])(
  "drops a failed %s from the SSO row once its sign-in moves on",
  async (failed) => {
    const open = vi.mocked(window.spi.openExternal).mockResolvedValue(true);
    await receive("setup.state", ssoRefused);
    await render();
    if (failed === "authorize") {
      open.mockResolvedValueOnce(false);
      await click(endButtons("gh")[0]);
      expect(line("gh")).toBe("Could not open github.com in your browser.");
      expect(ghButtons()).toEqual(["Authorize"]);
    }
    await click(ssoLink("sign in again"));
    await progress({ tool: "gh", state: "waiting" });
    expect(line("gh")).toBe("Waiting for you to finish in the browser");
    expect(ghButtons()).toEqual(["Cancel"]);
    if (failed === "cancel") {
      send.mockRejectedValueOnce(new Error("Host port is not connected"));
      await click(endButtons("gh")[0]);
      expect(line("gh")).toBe("Could not send the request to SPI Code.");
      expect(ghButtons()).toEqual(["Try again"]);
    }
    await progress({ tool: "gh", state: "failed", reason: "gh sign-in did not complete." });
    expect(line("gh")).toBe("gh sign-in did not complete.");
    expect(ghButtons()).toEqual(["Authorize"]);
    expect(ssoLink("sign in again")?.disabled).toBe(false);
  },
);

it("shows a fixed Check all error and permits retry after a failed transport", async () => {
  await receive("setup.state", state());
  await render();
  const check = () => container.querySelector<HTMLButtonElement>(".readiness-check");
  send.mockRejectedValueOnce(new Error(`Disconnected ${token} ABCD-1234`));
  await act(async () => check()?.click());
  expect(container.querySelector(".readiness-check-error")?.textContent).toBe("Check didn't send");
  expect(check()?.disabled).toBe(false);
  expect(container.innerHTML).not.toContain(token);
  expect(container.innerHTML).not.toContain("ABCD-1234");
  await act(async () => {
    check()?.click();
    check()?.click();
  });
  expect(sent()).toEqual([
    { type: "setup.check", payload: {} },
    { type: "setup.check", payload: {} },
  ]);
  expect(check()?.disabled).toBe(true);
  await receive(
    "setup.state",
    { ...state(), checkedAt: "2026-11-08T15:04:00.000Z" },
    watchStore.getState().setupCheckRequest ?? "host",
  );
  expect(check()?.disabled).toBe(false);
  expect(container.querySelector(".readiness-check-error")).toBeNull();
});

it.each(cases)(
  "gives %s %s one line and at most one action",
  async (tool, status, action, extra, words, button, request) => {
    await receive("setup.state", withTool(tool, { state: status, action, ...extra }));
    await render();
    const name = label(tool);
    expect(line(name)).toBe(words);
    expect(Array.from(endButtons(name), (item) => item.textContent)).toEqual(
      button ? [button] : [],
    );
    expect(tone(name)).toBe(
      status === "ready"
        ? "ready"
        : status === "installing"
          ? "busy"
          : status === "failed"
            ? "failure"
            : "attention",
    );
    const blocksCopilot =
      tool === "gh" && ["classic-token", "missing", "installing", "failed"].includes(status);
    for (const other of tools.filter((item) => item !== tool))
      expect(line(label(other))).toBe(
        blocksCopilot && other === "copilot" ? "Waits on gh" : "Ready",
      );
    if (!button) return;
    await act(async () => endButtons(name)[0]?.click());
    expect(sent()).toEqual([request]);
  },
);

it.each([
  ["gh holds a classic token", "classic-token", "attention", "classic-token", "Waits on gh"],
  ["gh is missing", "missing", "install", "signed-out", "Waits on gh"],
  ["gh is installing", "installing", null, "signed-out", "Waits on gh"],
  ["gh failed", "failed", "install", "signed-out", "Waits on gh"],
  ["gh failed and Copilot failed too", "failed", "install", "failed", "Waits on gh"],
  ["gh is missing and Copilot has no seat", "missing", "install", "no-seat", "Waits on gh"],
  [
    "gh is only signed out",
    "signed-out",
    "signin",
    "signed-out",
    "Signed out · threads can't start",
  ],
] as const)(
  "reads Copilot from gh when %s",
  async (_case, ghState, ghAction, copilotState, words) => {
    const setup = withTool("gh", { state: ghState, action: ghAction });
    setup.tools[0] = {
      tool: "copilot",
      state: copilotState,
      action: copilotState === "signed-out" ? "signin" : "attention",
    };
    await receive("setup.state", setup);
    await render();
    expect(line("Copilot")).toBe(words);
    expect(tone("Copilot")).toBe(words === "Waits on gh" ? "waiting" : "attention");
    expect(endButtons("Copilot")).toHaveLength(words === "Waits on gh" ? 0 : 1);
  },
);

it("never offers Copilot an install", async () => {
  await receive("setup.state", withTool("copilot", { state: "missing", action: "install" }));
  await render();
  expect(line("Copilot")).toBe("Not installed");
  expect(endButtons("Copilot")).toHaveLength(0);
  expect(row("Copilot")?.querySelector("button")).toBeNull();
});

it.each([
  ["gh", "Copilot", "Waits for the gh sign-in below"],
  ["copilot", "gh", "Waits for the Copilot sign-in above"],
] as const)(
  "drops the other row's action while the %s sign-in runs",
  async (tool, other, words) => {
    await receive("setup.state", state({ state: "signed-out", action: "signin" }));
    await render();
    await act(async () => endButtons(label(tool))[0]?.click());
    expect(line(other)).toBe(words);
    expect(endButtons(other)).toHaveLength(0);
    await progress({ tool, state: "starting" });
    expect(line(label(tool))).toBe("Starting sign-in");
    expect(endButtons(label(tool))[0]?.disabled).toBe(true);
    expect(line(other)).toBe(words);
    await progress({ tool, state: "failed", reason: "gh sign-in did not complete." });
    expect(line(label(tool))).toBe("gh sign-in did not complete.");
    expect(endButtons(label(tool))[0]?.textContent).toBe("Try again");
    expect(line(other)).not.toBe(words);
    expect(endButtons(other)).toHaveLength(1);
  },
);

it.each([
  ["gh", "Copilot", "Waits for the Copilot sign-in above", "Signed out · GitHub not read"],
  ["copilot", "gh", "Waits for the gh sign-in below", "Signed out · threads can't start"],
] as const)(
  "hides a cancelled %s sign-in while the %s sign-in runs and drops it once the host reports it ready",
  async (tool, other, waits, signedOut) => {
    const name = label(tool);
    await receive("setup.state", state({ state: "signed-out", action: "signin" }));
    await render();
    await act(async () => endButtons(name)[0]?.click());
    await progress({ tool, state: "failed", reason: "Sign-in was cancelled." });
    expect(line(name)).toBe("Sign-in was cancelled.");
    expect(endButtons(name)[0]?.textContent).toBe("Try again");
    const sibling = other === "Copilot" ? "copilot" : "gh";
    await act(async () => endButtons(other)[0]?.click());
    await progress({ tool: sibling, state: "waiting" });
    expect(line(name)).toBe(waits);
    expect(endButtons(name)).toHaveLength(0);
    await progress({ tool: sibling, state: "completed" });
    await receive("setup.state", state());
    expect(tone(name)).toBe("ready");
    expect(row(name)?.querySelector('[role="alert"]')).toBeNull();
    expect(line(name)).toBe("Ready");
    expect(watchStore.getState().signinOutcome[tool]).toBeUndefined();
    await receive("setup.state", state({ state: "signed-out", action: "signin" }));
    expect(line(name)).toBe(signedOut);
  },
);

it.each([
  ["git", "setup.install", "install", "missing", "throws"],
  ["git", "setup.install", "install", "missing", "rejects"],
  ["gh", "setup.signin", "signin", "signed-out", "throws"],
  ["gh", "setup.signin", "signin", "signed-out", "rejects"],
  ["copilot", "setup.signin", "signin", "signed-out", "throws"],
  ["copilot", "setup.signin", "signin", "signed-out", "rejects"],
] as const)(
  "shows an inline error and resends when %s %s (%s, %s) send %s",
  async (tool, type, action, status, failure) => {
    send.mockImplementationOnce(() => {
      const error = new Error("Host port is not connected");
      if (failure === "throws") throw error;
      return Promise.reject(error);
    });
    const setup = state();
    setup.tools = setup.tools.map((row) =>
      row.tool === tool ? { tool, state: status, action } : row,
    );
    await receive("setup.state", setup);
    await render();
    const row = container.querySelector(
      `.readiness-row[aria-label="${tool === "copilot" ? "Copilot" : tool}"]`,
    );
    const button = () => row?.querySelector<HTMLButtonElement>("button");
    await act(async () => {
      button()?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(row?.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not send the request to SPI Code.",
    );
    expect(button()?.textContent).toBe("Try again");
    expect(button()?.disabled).toBe(false);
    expect(watchStore.getState().signinRequest).toEqual({});
    await act(async () => button()?.click());
    expect(sent()).toEqual([
      { type, payload: { tool } },
      { type, payload: { tool } },
    ]);
    expect(row?.querySelector('[role="alert"]')).toBeNull();
    expect(button()?.textContent).toBe(action === "install" ? "Install" : "Sign in");
    expect(button()?.disabled).toBe(action === "signin");
    expect(unhandled).not.toHaveBeenCalled();
  },
);

it.each([
  ["install", "missing", "setup.install"],
  ["attention", "failed", "setup.check"],
] as const)(
  "sends once for double-clicked %s and Try again while pending",
  async (action, status, type) => {
    const request = deferredSend();
    send.mockReturnValueOnce(request.promise);
    const setup = state();
    setup.tools[1] = { tool: "git", state: status, action };
    await receive("setup.state", setup);
    await render();
    const row = container.querySelector('.readiness-row[aria-label="git"]');
    const button = () => row?.querySelector<HTMLButtonElement>("button");
    await act(async () => {
      button()?.click();
      button()?.click();
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(sent()[0]?.type).toBe(type);
    expect(button()?.disabled).toBe(true);
    await act(async () => request.reject(new Error("Send failed")));
    expect(button()?.disabled).toBe(false);
    expect(button()?.textContent).toBe("Try again");
    const retry = deferredSend();
    send.mockReturnValueOnce(retry.promise);
    await act(async () => {
      button()?.click();
      button()?.click();
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(button()?.disabled).toBe(true);
    await act(async () => retry.resolve());
    expect(button()?.disabled).toBe(false);
    expect(row?.querySelector('[role="alert"]')).toBeNull();
    expect(unhandled).not.toHaveBeenCalled();
  },
);

it("ignores an older click's late rejection after a newer send succeeds in the same connection", async () => {
  const request = deferredSend();
  send.mockReturnValueOnce(request.promise);
  const setup = state();
  setup.tools[1] = { tool: "git", state: "missing", action: "install" };
  await receive("setup.state", setup);
  await render();
  const row = container.querySelector('.readiness-row[aria-label="git"]');
  const button = () => row?.querySelector<HTMLButtonElement>("button");
  const epoch = watchStore.getState().epoch;
  await act(async () => button()?.click());
  setup.tools[1] = { tool: "git", state: "failed", action: "attention" };
  await receive("setup.state", setup);
  await act(async () => button()?.click());
  expect(send).toHaveBeenCalledTimes(2);
  expect(button()?.disabled).toBe(false);
  setup.tools[1] = { tool: "git", state: "missing", action: "install" };
  await receive("setup.state", setup);
  await act(async () => request.reject(new Error("Old send failed")));
  expect(watchStore.getState().epoch).toBe(epoch);
  expect(row?.querySelector('[role="alert"]')).toBeNull();
  expect(button()?.disabled).toBe(false);
  expect(unhandled).not.toHaveBeenCalled();
});

it("does not clear a newer click's pending flag when an older send rejects", async () => {
  const older = deferredSend();
  const newer = deferredSend();
  send.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const setup = state();
  setup.tools[1] = { tool: "git", state: "missing", action: "install" };
  await receive("setup.state", setup);
  await render();
  const row = container.querySelector('.readiness-row[aria-label="git"]');
  const button = () => row?.querySelector<HTMLButtonElement>("button");
  await act(async () => button()?.click());
  setup.tools[1] = { tool: "git", state: "failed", action: "attention" };
  await receive("setup.state", setup);
  await act(async () => button()?.click());
  expect(send).toHaveBeenCalledTimes(2);
  await act(async () => older.reject(new Error("Old send failed")));
  expect(button()?.disabled).toBe(true);
  expect(row?.querySelector('[role="alert"]')).toBeNull();
  await act(async () => button()?.click());
  expect(send).toHaveBeenCalledTimes(2);
  await act(async () => newer.resolve());
  expect(button()?.disabled).toBe(false);
});

it.each([
  ["git", "install", "missing"],
  ["gh", "signin", "signed-out"],
  ["copilot", "signin", "signed-out"],
  ["git", "attention", "failed"],
] as const)(
  "uses fixed error copy for %s %s without showing transport secrets",
  async (tool, action, status) => {
    const token = "ghp_FixtureSecret0123456789";
    const deviceCode = "ABCD-1234";
    send.mockImplementationOnce(() => {
      throw new Error(`Send failed with ${token} and ${deviceCode}`);
    });
    const setup = state();
    setup.tools = setup.tools.map((row) =>
      row.tool === tool ? { tool, state: status, action } : row,
    );
    await receive("setup.state", setup);
    await render();
    const row = container.querySelector(
      `.readiness-row[aria-label="${tool === "copilot" ? "Copilot" : tool}"]`,
    );
    await act(async () => row?.querySelector<HTMLButtonElement>("button")?.click());
    expect(row?.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not send the request to SPI Code.",
    );
    expect(row?.querySelector("button")?.textContent).toBe("Try again");
    for (const secret of [token, deviceCode]) {
      expect(container.innerHTML).not.toContain(secret);
      expect(reactStrings()).not.toContain(secret);
    }
    expect(unhandled).not.toHaveBeenCalled();
  },
);

const token = "glpat-Secret0123456789";
const glab = () => {
  const row = container.querySelector('.readiness-row[aria-label="glab"]');
  const field = row?.querySelector<HTMLInputElement>("input");
  const button = row?.querySelector<HTMLButtonElement>("button");
  if (!row || !field || !button) throw new Error("glab row needs a token field and Save");
  return { row, field, button };
};
const paste = (value: string) =>
  act(async () => {
    const { field } = glab();
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
const submit = () =>
  act(async () => {
    glab()
      .row.querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
type Fiber = {
  memoizedState: unknown;
  memoizedProps: unknown;
  child: Fiber | null;
  sibling: Fiber | null;
};
/** Every string held in React hook state and props under the test root. */
const reactStrings = () => {
  const key = Object.keys(container).find((name) => name.startsWith("__reactContainer$"));
  const strings: string[] = [];
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth: number) => {
    if (typeof value === "string") strings.push(value);
    if (depth > 8 || !value || typeof value !== "object" || value instanceof Node) return;
    if (seen.has(value)) return;
    seen.add(value);
    for (const item of Object.values(value)) visit(item, depth + 1);
  };
  const fibers = [(container as unknown as Record<string, Fiber>)[key ?? ""]];
  for (let fiber = fibers.pop(); fiber; fiber = fibers.pop()) {
    visit(fiber.memoizedState, 0);
    visit(fiber.memoizedProps, 0);
    if (fiber.child) fibers.push(fiber.child);
    if (fiber.sibling) fibers.push(fiber.sibling);
  }
  return strings.join("\n");
};
const sent = () =>
  send.mock.calls.map(([message]) => {
    const parsed = WatchMessageSchema.parse(message);
    return { type: parsed.type, payload: parsed.payload };
  });

it("sends the pasted glab token with Sign in as a schema-valid setup.signin", async () => {
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await render();
  expect(glab().button.textContent).toBe("Sign in");
  expect(glab().field.placeholder).toBe("Paste a token");
  expect(glab().field.getAttribute("aria-label")).toBe("GitLab token");
  expect(glab().field.closest(".readiness-row > .readiness-token")).not.toBeNull();
  expect(glab().row.querySelector(".readiness-token-hint")?.textContent).toBe(
    "Needs api or read_api · Create token ↗",
  );
  await paste(` ${token} `);
  await act(async () => glab().button.click());
  expect(sent()).toEqual([{ type: "setup.signin", payload: { tool: "glab", token } }]);
  expect(SetupSigninSchema.parse(sent()[0]?.payload)).toEqual({ tool: "glab", token });
});

it("offers no Cancel on the glab row while its sign-in waits", async () => {
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await pending({ glab: "waiting-glab" });
  await progress({ tool: "glab", state: "waiting" });
  await render();
  expect(glab().button.textContent).toBe("Sign in");
  expect(glab().button.disabled).toBe(true);
  expect(glab().field.disabled).toBe(true);
  expect(glab().row.querySelector(".readiness-action")).toBeNull();
  expect(glab().row.textContent).not.toContain("Cancel");
});

it.each(["", "   "])("keeps Sign in disabled and sends nothing for token %j", async (value) => {
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await render();
  expect(glab().button.disabled).toBe(true);
  await paste(value);
  expect(glab().button.disabled).toBe(true);
  await act(async () => glab().button.click());
  expect(send).not.toHaveBeenCalled();
});

it.each(["", "   "])("ignores a direct form submit of token %j silently", async (value) => {
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await render();
  await paste(value);
  await submit();
  expect(send).not.toHaveBeenCalled();
  expect(glab().row.querySelector('[role="alert"]')).toBeNull();
});

it.each([
  ["short", "Too small"],
  ["glpat-abc def12345", "Credential must not contain whitespace"],
])("shows the schema error for %j without sending and clears the field", async (value, error) => {
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await render();
  await paste(value);
  await act(async () => glab().button.click());
  expect(send).not.toHaveBeenCalled();
  expect(glab().row.querySelector('[role="alert"]')?.textContent).toContain(error);
  expect(glab().row.textContent).not.toContain(value);
  expect(glab().field.value).toBe("");
  expect(glab().button.disabled).toBe(true);
});

it("never echoes, logs, stores or persists the glab token, and clears it on success and failure", async () => {
  const logs = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
    vi.spyOn(console, method),
  );
  const persist = vi.spyOn(Storage.prototype, "setItem");
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await render();
  const { field } = glab();
  expect(field.type).toBe("password");
  expect(field.autocomplete).toBe("off");
  expect(field.getAttribute("autocomplete")).toBe("off");
  for (const outcome of [
    { tool: "glab", state: "failed", reason: "GitLab rejected the token" } as const,
    { tool: "glab", state: "completed" } as const,
  ]) {
    send.mockClear();
    await paste(token);
    expect(reactStrings()).not.toContain(token);
    expect(container.innerHTML).not.toContain(token);
    expect(JSON.stringify(watchStore.getState())).not.toContain(token);
    await act(async () => glab().button.click());
    expect(reactStrings()).not.toContain(token);
    expect(JSON.stringify(watchStore.getState())).not.toContain(token);
    expect(sent()).toEqual([{ type: "setup.signin", payload: { tool: "glab", token } }]);
    expect(container.innerHTML).not.toContain(token);
    expect(glab().button.disabled).toBe(true);
    await progress({ tool: "glab", state: "starting" });
    expect(glab().field.disabled).toBe(true);
    await progress(outcome);
    if (outcome.state === "failed") {
      expect(glab().row.querySelector('[role="alert"]')?.textContent).toBe(
        "glab sign-in failed. Check the GitLab token and try again.",
      );
      expect(container.textContent).not.toContain(outcome.reason);
    }
    expect(glab().field.disabled).toBe(false);
    expect(glab().field.value).toBe("");
    expect(container.innerHTML).not.toContain(token);
    expect(JSON.stringify(watchStore.getState())).not.toContain(token);
  }
  expect(glab().row.querySelector('[role="alert"]')).toBeNull();
  expect(persist).not.toHaveBeenCalled();
  for (const storage of [localStorage, sessionStorage]) {
    const stored = Array.from({ length: storage.length }, (_, index) => {
      const key = storage.key(index) ?? "";
      return `${key}=${storage.getItem(key)}`;
    });
    expect(stored.join("\n")).not.toContain(token);
  }
  for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(token);
});

it("keeps the token in its field, and nowhere else, when GitLab gave no answer", async () => {
  const reason = "glab sign-in could not be checked: community.opengroup.org timed out.";
  const full = `${reason} Using glab 1.139.0 installed by SPI Code.`;
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await render();
  const line = () => glab().row.querySelector(".readiness-line")?.textContent;
  const alert = () => glab().row.querySelector('[role="alert"]')?.textContent;
  await paste(token);
  await act(async () => glab().button.click());
  await progress({ tool: "glab", state: "waiting" });
  // Readiness reads every minute, and the same outage makes the row one with no form of its own.
  await receive("setup.state", state({ state: "failed", action: "attention", reason: full }));
  await progress({ tool: "glab", state: "failed", reason, unchecked: true });
  expect(alert()).toBe(reason);
  expect(line()).toBe("Failed");
  expect(glab().row.getAttribute("title")).toBe(full);
  const { field } = glab();
  expect(field.value).toBe(token);
  expect(field.disabled).toBe(false);
  expect(field.getAttribute("aria-invalid")).toBeNull();
  for (const text of [container.innerHTML, reactStrings(), JSON.stringify(watchStore.getState())])
    expect(text).not.toContain(token);

  const signIn = () =>
    act(async () =>
      glab().row.querySelector<HTMLButtonElement>(".readiness-token [type=submit]")?.click(),
    );
  await signIn();
  expect(sent()).toHaveLength(2);
  expect(sent()[1]).toEqual({ type: "setup.signin", payload: { tool: "glab", token } });
  await progress({ tool: "glab", state: "failed", reason: "GitLab did not accept that token." });
  // The row is still the one no read could judge.
  expect(line()).toBe(`Failed · ${full}`);
  expect(alert()).toBe("GitLab didn't accept that token");
  expect(glab().row.querySelector(".readiness-token-error")?.textContent).toBe(
    "GitLab didn't accept that token",
  );
  expect(glab().row.querySelector(".readiness-token-hint")).toBeNull();
  expect(glab().field.value).toBe("");
  expect(glab().field.disabled).toBe(false);
  expect(glab().field.getAttribute("aria-invalid")).toBe("true");
  expect(glab().field.placeholder).toBe("Paste a new token");
});

it.each(["failed", "completed"])(
  "locks the field once a token is sent and clears a token pasted before %s",
  async (end) => {
    const late = "glpat-LateToken0123456789";
    await receive("setup.state", state({ state: "signed-out", action: "signin" }));
    await render();
    await paste(token);
    await act(async () => glab().button.click());
    expect(glab().field.disabled).toBe(true);
    await paste(late);
    expect(glab().button.disabled).toBe(true);
    await act(async () => glab().button.click());
    expect(sent()).toHaveLength(1);
    await progress({ tool: "glab", state: "starting" });
    await progress(
      end === "failed"
        ? { tool: "glab", state: end, reason: "Rejected" }
        : { tool: "glab", state: end },
    );
    expect(glab().field.value).toBe("");
    expect(glab().field.disabled).toBe(false);
    expect(glab().button.disabled).toBe(true);
  },
);

it("stays locked across an identical setup refresh before any sign-in progress", async () => {
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await render();
  await paste(token);
  await act(async () => glab().button.click());
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  expect(glab().field.disabled).toBe(true);
  expect(glab().button.disabled).toBe(true);
  await paste("glpat-LateToken0123456789");
  await submit();
  expect(sent()).toHaveLength(1);
});

it("unlocks and empties the field on host.hello alone before any sign-in progress", async () => {
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await render();
  await paste(token);
  await act(async () => glab().button.click());
  expect(glab().field.disabled).toBe(true);
  await paste("glpat-LateToken0123456789");
  await receive("host.hello", { pid: 456 });
  expect(glab().field.disabled).toBe(false);
  expect(glab().field.value).toBe("");
  expect(glab().button.disabled).toBe(true);
});

it("unlocks Check all and a sent glab field when the supervisor gives up before sign-in progress", async () => {
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await render();
  await paste(token);
  await act(async () => glab().button.click());
  const check = () => container.querySelector<HTMLButtonElement>(".readiness-check");
  await act(async () => check()?.click());
  expect(glab().field.disabled).toBe(true);
  expect(check()?.disabled).toBe(true);
  const message = "Host stopped after repeated crashes. Restart SPI Code to reconnect.";
  await act(async () => {
    expect(() =>
      watchStore.getState().receive(
        hostMessage({
          version: PROTOCOL_VERSION,
          id: "host-supervisor",
          kind: "response",
          type: "error",
          payload: { code: "host_unavailable", message },
        }),
      ),
    ).toThrow(message);
  });
  expect(check()?.disabled).toBe(false);
  expect(container.querySelector(".readiness-check-error")?.textContent).toBe(message);
  expect(glab().field.disabled).toBe(false);
  expect(glab().field.value).toBe("");
  expect(watchStore.getState().signinRequest).toEqual({});
});

const OLD = "req-before-reconnect";
const stale: [string, { tool: SigninTool; state: string; [key: string]: unknown }][] = [
  ["starting", { tool: "glab", state: "starting" }],
  ["waiting", { tool: "glab", state: "waiting" }],
  ["completed", { tool: "glab", state: "completed" }],
  ["failed", { tool: "glab", state: "failed", reason: "Old flow failed" }],
];
it.each(stale)(
  "ignores an old glab flow's %s after host.hello before any new sign-in",
  async (_state, payload) => {
    const typed = "glpat-Typed0123456789";
    await receive("setup.state", state({ state: "signed-out", action: "signin" }));
    await render();
    await pending({ glab: OLD });
    await receive("host.hello", { pid: 456 });
    await paste(typed);
    await progress(payload, OLD);
    expect(glab().field.disabled).toBe(false);
    expect(glab().field.value).toBe(typed);
    expect(glab().button.disabled).toBe(false);
    expect(glab().row.querySelector('[role="status"], [role="alert"]')).toBeNull();
    expect(watchStore.getState().signin.glab).toBeUndefined();
    expect(watchStore.getState().signinOutcome.glab).toBeUndefined();
  },
);

it.each(stale)(
  "ignores an old glab flow's %s that arrives after a new glab sign-in, then applies the new one",
  async (_state, payload) => {
    await receive("setup.state", state({ state: "signed-out", action: "signin" }));
    await render();
    await pending({ glab: OLD });
    await receive("host.hello", { pid: 456 });
    await paste(token);
    await act(async () => glab().button.click());
    expect(glab().field.disabled).toBe(true);
    await progress(payload, OLD);
    expect(glab().field.disabled).toBe(true);
    expect(glab().button.disabled).toBe(true);
    expect(glab().row.querySelector('[role="status"], [role="alert"]')).toBeNull();
    expect(watchStore.getState().signin.glab).toBeUndefined();
    expect(watchStore.getState().signinOutcome.glab).toBeUndefined();
    await progress({ tool: "glab", state: "starting" });
    expect(watchStore.getState().signin.glab?.state).toBe("starting");
    await progress({ tool: "glab", state: "failed", reason: "Rejected" });
    expect(glab().row.querySelector('[role="alert"]')?.textContent).toBe(
      "glab sign-in failed. Check the GitLab token and try again.",
    );
    expect(glab().field.disabled).toBe(false);
  },
);

const ghStale = (["copilot", "gh"] as const).flatMap((tool) =>
  [
    { state: "starting" },
    { state: "device-code", deviceCode: "OLD-CODE", url: "https://github.com/login/device" },
    { state: "waiting" },
    { state: "completed" },
    { state: "failed", reason: "Old flow failed" },
  ].map((step) => [tool, step.state, { tool, ...step }] as const),
);
it.each(ghStale)(
  "ignores an old %s flow's %s after host.hello and after a new sign-in",
  async (tool, _state, payload) => {
    const name = tool === "copilot" ? "Copilot" : "gh";
    const button = () =>
      container.querySelector<HTMLButtonElement>(`.readiness-row[aria-label="${name}"] button`);
    await receive("setup.state", state({ state: "signed-out", action: "signin" }));
    await render();
    await pending({ [tool]: OLD });
    await receive("host.hello", { pid: 456 });
    await progress(payload, OLD);
    expect(watchStore.getState().signin[tool]).toBeUndefined();
    expect(watchStore.getState().signinOutcome[tool]).toBeUndefined();
    expect(button()?.disabled).toBe(false);
    await act(async () => button()?.click());
    await progress(payload, OLD);
    expect(watchStore.getState().signin[tool]).toBeUndefined();
    expect(watchStore.getState().signinOutcome[tool]).toBeUndefined();
    expect(container.textContent).not.toContain("OLD-CODE");
    expect(container.textContent).not.toContain("Old flow failed");
    await progress({ tool, state: "starting" });
    expect(watchStore.getState().signin[tool]?.state).toBe("starting");
    expect(button()?.disabled).toBe(true);
  },
);

it("keeps Copilot and gh sign-in tokenless with no token field", async () => {
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await render();
  for (const name of ["Copilot", "gh", "git"])
    expect(container.querySelector(`.readiness-row[aria-label="${name}"] input`)).toBeNull();
  await act(async () => endButtons("gh")[0]?.click());
  expect(sent()).toEqual([{ type: "setup.signin", payload: { tool: "gh" } }]);
});

it.each(["throws", "rejects"])(
  "keeps the glab form usable and its token private when the sign-in send %s",
  async (failure) => {
    send.mockImplementationOnce(() => {
      const error = new Error(`Host port is not connected: ${token}`);
      if (failure === "throws") throw error;
      return Promise.reject(error);
    });
    await receive("setup.state", state({ state: "signed-out", action: "signin" }));
    await render();
    await paste(token);
    await act(async () => glab().button.click());
    expect(glab().row.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not send the sign-in to SPI Code. Try again.",
    );
    expect(glab().field.disabled).toBe(false);
    expect(glab().field.value).toBe("");
    expect(watchStore.getState().signinRequest).toEqual({});
    expect(JSON.stringify(watchStore.getState())).not.toContain(token);
    expect(container.innerHTML).not.toContain(token);
    await paste(token);
    expect(glab().button.disabled).toBe(false);
    await act(async () => glab().button.click());
    expect(send).toHaveBeenCalledTimes(2);
    expect(glab().field.disabled).toBe(true);
    expect(glab().row.querySelector('[role="alert"]')).toBeNull();
    expect(unhandled).not.toHaveBeenCalled();
  },
);

it("shows the host's reason when a glab sign-in is already running", async () => {
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await render();
  await paste(token);
  await act(async () => glab().button.click());
  await progress({ tool: "glab", state: "failed", reason: signinRunningReason("glab") });
  expect(glab().row.querySelector('[role="alert"]')?.textContent).toBe(
    "A glab sign-in is already running.",
  );
  expect(glab().field.disabled).toBe(false);
});

it("always shows a supplied attention reason only once", async () => {
  await receive(
    "setup.state",
    state({ state: "failed", action: "attention", reason: "Install failed" }),
  );
  await render();
  const row = container.querySelector('.readiness-row[aria-label="git"]');
  expect(row?.textContent?.split("Install failed")).toHaveLength(2);
  await act(async () => row?.querySelector<HTMLButtonElement>("button")?.click());
  expect(row?.textContent?.split("Install failed")).toHaveLength(2);
});

it("drops a send error on reconnect and keeps a late rejection tied to the old connection", async () => {
  let rejectSend: (error: Error) => void = () => {};
  send.mockImplementationOnce(
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectSend = reject;
      }),
  );
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await render();
  const row = container.querySelector('.readiness-row[aria-label="gh"]');
  const button = () => row?.querySelector<HTMLButtonElement>("button");
  await act(async () => button()?.click());
  expect(button()?.disabled).toBe(true);
  await receive("host.hello", { pid: 456 });
  send.mockImplementationOnce(() => {
    throw new Error("New connection is not ready");
  });
  await act(async () => button()?.click());
  expect(row?.querySelector('[role="alert"]')?.textContent).toBe(
    "Could not send the request to SPI Code.",
  );
  await act(async () => rejectSend(new Error("Old connection failed")));
  expect(row?.querySelector('[role="alert"]')?.textContent).toBe(
    "Could not send the request to SPI Code.",
  );
  await receive("host.hello", { pid: 789 });
  expect(row?.querySelector('[role="alert"]')).toBeNull();
  expect(button()?.disabled).toBe(false);
});

it("shows live device codes independently for each tool, then fixed errors and completion", async () => {
  const copy = vi.fn(async (_text: string) => true);
  window.spi.writeClipboard = copy;
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await render();
  await pending({ gh: "req-gh", glab: "req-glab" });
  await progress({
    tool: "gh",
    state: "device-code",
    deviceCode: "ABCD-1234",
    url: "https://github.com/login/device",
  });
  await progress({ tool: "glab", state: "starting" });
  const fields = container.querySelectorAll<HTMLInputElement>("input[readonly]");
  expect(Array.from(fields, (field) => field.value)).toEqual(["ABCD-1234"]);
  expect(container.querySelector('a[target="_blank"]')).toBeNull();
  for (const button of container.querySelectorAll<HTMLButtonElement>("button")) {
    if (button.textContent?.startsWith("Copy ")) await act(async () => button.click());
  }
  expect(copy.mock.calls).toEqual([["ABCD-1234"]]);
  expect(
    container.querySelector('.readiness-row[aria-label="gh"] .readiness-device .readiness-ghost')
      ?.textContent,
  ).toBe("Cancel");
  expect(line("gh")).toBe("Enter this code at github.com");
  expect(tone("gh")).toBe("attention");
  expect(row("gh")?.querySelector(".readiness-device .readiness-code")).not.toBeNull();
  expect(line("Copilot")).toBe("Waits for the gh sign-in below");
  expect(tone("Copilot")).toBe("waiting");
  expect(line("glab")).toBe("Starting sign-in");
  expect(tone("glab")).toBe("busy");
  expect(row("glab")?.querySelector(".readiness-spinner")).not.toBeNull();
  await progress({ tool: "gh", state: "waiting" });
  expect(container.querySelector<HTMLInputElement>("input")?.value).toBe("ABCD-1234");
  await progress({
    tool: "gh",
    state: "failed",
    reason: "Device code expired",
  });
  expect(
    container.querySelector('.readiness-row[aria-label="gh"] [role="alert"]')?.textContent,
  ).toBe("Sign-in did not finish.");
  expect(container.querySelector("input[readonly]")).toBeNull();
  expect(watchStore.getState().signin.gh).toBeUndefined();
  expect(
    container.querySelector<HTMLButtonElement>('.readiness-row[aria-label="gh"] button')?.disabled,
  ).toBe(false);
  await progress({ tool: "glab", state: "completed" });
  expect(watchStore.getState().signin.glab).toBeUndefined();
});

it("clears interrupted sign-in on reconnect so Sign in is enabled again", async () => {
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  await pending({ gh: "req-gh" });
  await progress({
    tool: "gh",
    state: "device-code",
    deviceCode: "OLD-CODE",
    url: "https://github.com/login/device",
  });
  await render();
  const cancel = container.querySelector<HTMLButtonElement>(
    '.readiness-row[aria-label="gh"] .readiness-device .readiness-ghost',
  );
  expect(cancel?.disabled).toBe(false);
  expect(cancel?.textContent).toBe("Cancel");
  await receive("host.hello", { pid: 456 });
  expect(watchStore.getState().signin).toEqual({});
  expect(watchStore.getState().signinOutcome).toEqual({});
  expect(container.querySelector("input[readonly]")).toBeNull();
  expect(
    container.querySelector<HTMLButtonElement>('.readiness-row[aria-label="gh"] button')?.disabled,
  ).toBe(false);
});

it.each([
  ["returns false", () => vi.fn(async (_text: string) => false)],
  [
    "rejects",
    () =>
      vi.fn(async (_text: string) => {
        throw new Error("Clipboard unavailable");
      }),
  ],
])("reports a manual copy fallback when the host clipboard %s", async (_, clipboard) => {
  window.spi.writeClipboard = clipboard();
  await receive("setup.state", state());
  await pending({ gh: "req-gh" });
  await progress({
    tool: "gh",
    state: "device-code",
    deviceCode: "CODE",
    url: "https://github.com/login/device",
  });
  await render();
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (item) => item.textContent === "Copy code",
  );
  await act(async () => button?.click());
  expect(container.textContent).toContain("Could not copy. Select and copy the text manually.");
});
it("opens Settings on General when the first host state is not ready and gates every Watch route with its reason", async () => {
  await render(<Shell />);
  await receive("setup.state", state());
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
  expect(
    dialog()?.querySelector("[data-settings-section]")?.getAttribute("data-settings-section"),
  ).toBe("general");
  expect(dialog()?.querySelector(".readiness-group")).not.toBeNull();
  expect(container.querySelector("main h1")?.textContent).toBe("Today");
  await act(async () =>
    dialog()?.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')?.click(),
  );
  expect(dialog()).toBeNull();
  const watchRoutes = [
    ...container.querySelectorAll<HTMLButtonElement>("nav ul button[data-sidebar-row]"),
  ].filter((button) => !["line", "settings"].includes(button.dataset.sidebarRow ?? ""));
  expect(watchRoutes.map((button) => button.textContent)).toEqual(["Today", "Upstream"]);
  for (const button of watchRoutes) {
    await act(async () => button.click());
    expect(container.querySelector("main h1")?.textContent).toBe(
      button.textContent === "Upstream" ? "Upstream" : "Today",
    );
    expect(container.querySelector("main [role='status']")?.textContent).toContain(
      state().disabledReason,
    );
  }
  await receive("setup.state", state());
  expect(dialog()).toBeNull();
  expect(window.location.hash).toBe("#upstream");
  expect(container.querySelector("main h1")?.textContent).toBe("Upstream");
  await receive("setup.state", { ...state(), watchReady: true, disabledReason: null });
  expect(container.textContent).not.toContain("Watch unavailable");
});

it("opens nothing when a tool turns to attention after a ready first state", async () => {
  const ready = (tool: Tool["tool"]): Tool => ({ tool, state: "ready", action: null });
  await render(<Shell />);
  await receive("setup.state", { watchReady: true, disabledReason: null, tools: tools.map(ready) });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await receive("setup.state", state({ state: "signed-out", action: "signin" }));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(
    container
      .querySelector('[data-sidebar-row="settings"] .sidebar-readiness-dot')
      ?.getAttribute("data-readiness"),
  ).toBe("attention");
});
