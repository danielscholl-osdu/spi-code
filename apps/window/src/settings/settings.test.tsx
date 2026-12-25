// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import {
  blocksWatch,
  type Envelope,
  PROTOCOL_VERSION,
  type SetupState,
  type SweepSourceProgress,
  type SweepStatus,
  type ViewSnapshot,
} from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import briefing from "../../../../fixtures/rib-59d6895/oracle/briefing.json?raw";
import releases from "../../../../fixtures/rib-59d6895/oracle/releases.json?raw";
import { navigate, relaunch } from "../app/routes.js";
import { Shell } from "../app/Shell.js";
import { midSweep, savedSweep, sweepStatus } from "../components/sweep/test-helper.js";
import { selectionStore } from "../panels/selection.js";
import { testSnapshot } from "../store/test-snapshot.js";
import { watchStore } from "../store/watch.js";
import { fixtureLoader, hostMessage, installSpi } from "../test-utils/harness.js";
import { MODELS_STORAGE_KEY } from "../threads/model-prefs.js";
import { threadStore } from "../threads/store.js";
import { clockTime, timeUnit } from "../time.js";
import { type SourceStanding, sourceStanding } from "./SweepSection.js";

const loadFixture = fixtureLoader((path) => readFileSync(path, "utf8"));

type HappyWindow = { happyDOM: { setViewport(viewport: { width: number; height: number }): void } };
const viewport = (width: number, height = 900) =>
  (window as unknown as HappyWindow).happyDOM.setViewport({ width, height });

const previousStore = watchStore.getState();

async function mountShell() {
  const harness = installSpi({
    setAppearance: vi.fn(async () => true),
  });
  const spi = window.spi;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Shell />));
  return {
    container,
    spi,
    async cleanup() {
      await act(async () => root.unmount());
      container.remove();
      harness.restore();
    },
  };
}

const press = (key: string, init: KeyboardEventInit = { ctrlKey: true }) =>
  act(async () => {
    (document.activeElement ?? window).dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, ...init }),
    );
  });
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const section = () => dialog()?.querySelector<HTMLElement>("[data-settings-section]");
const navItem = (label: string) =>
  [...(dialog()?.querySelectorAll<HTMLButtonElement>(".settings-nav button") ?? [])].find(
    (button) => button.querySelector(".settings-nav-label")?.textContent === label,
  );
const close = () =>
  act(async () =>
    dialog()?.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')?.click(),
  );
const tools = (states: SetupState["tools"][number]["state"][]): SetupState => {
  const rows = (["copilot", "git", "gh", "glab"] as const).map((tool, index) => ({
    tool,
    state: states[index] ?? "ready",
    action: null,
  }));
  const blocking = rows.find(blocksWatch);
  return {
    watchReady: blocking === undefined,
    disabledReason: blocking ? `${blocking.tool} is not ready` : null,
    tools: rows,
  };
};

beforeEach(() => {
  window.location.hash = "";
  localStorage.removeItem("spi-code.last-place");
  relaunch();
  viewport(1280);
  watchStore.setState({
    setup: tools(["ready", "ready", "ready", "ready"]),
    setupCheckRequest: null,
    setupCheckError: null,
    signin: {},
    signinOutcome: {},
    signinRequest: {},
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  watchStore.setState(previousStore);
  localStorage.removeItem("spi-code.appearance");
  localStorage.removeItem("spi-code.last-place");
  relaunch();
});

it("opens once on the first not-ready state over the gate, names only Watch blockers and reopens from the gate", async () => {
  watchStore.setState({ setup: null });
  window.location.hash = "#today/security";
  const shell = await mountShell();
  const banner = () => dialog()?.querySelector<HTMLElement>(".settings-readiness-banner");
  try {
    expect(dialog()).toBeNull();
    await act(async () =>
      watchStore.setState({ setup: tools(["signed-out", "ready", "signed-out", "missing"]) }),
    );
    expect(section()?.dataset.settingsSection).toBe("readiness");
    expect(banner()?.textContent).toBe("Watch needs gh");
    expect(banner()?.dataset.readiness).toBe("attention");
    expect(shell.container.querySelector("main [role='status']")?.textContent).toContain(
      "Watch unavailable",
    );
    expect(shell.container.querySelector("main h1")?.textContent).toBe("Today");
    await act(async () =>
      watchStore.setState({ setup: tools(["no-seat", "missing", "needs-update", "missing"]) }),
    );
    expect(banner()?.textContent).toBe("Watch needs git");
    await act(async () => navItem("Appearance")?.click());
    await close();
    expect(dialog()).toBeNull();
    expect(window.location.hash).toBe("#today/security");
    await act(async () =>
      watchStore.setState({ setup: tools(["signed-out", "ready", "signed-out", "missing"]) }),
    );
    expect(dialog()).toBeNull();
    const opener = [...shell.container.querySelectorAll<HTMLButtonElement>("main button")].find(
      (button) => button.textContent === "Open Settings",
    );
    expect(opener).toBeDefined();
    opener?.focus();
    await act(async () => opener?.click());
    expect(section()?.dataset.settingsSection).toBe("readiness");
    expect(banner()?.textContent).toBe("Watch needs gh");
    await close();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(shell.container.querySelector("main [role='status']")?.textContent).toContain(
      "Watch unavailable",
    );
  } finally {
    await shell.cleanup();
  }
});

it.each([
  { git: "missing", gh: "signed-out", message: "Watch needs git and gh", reason: "No git." },
  { git: "needs-update", gh: "signed-out", message: "Watch needs gh", reason: "No gh" },
  { git: "missing", gh: "needs-update", message: "Watch needs git", reason: "No git.." },
] as const)(
  "names the Watch blockers with git $git and gh $gh",
  async ({ git, gh, message, reason }) => {
    watchStore.setState({
      setup: { ...tools(["signed-out", git, gh, "missing"]), disabledReason: reason },
    });
    const shell = await mountShell();
    try {
      expect(dialog()?.querySelector(".settings-readiness-banner")?.textContent).toBe(message);
      expect(shell.container.querySelector("main [role='status']")?.textContent).toBe(
        `Watch unavailable: No ${reason.includes("gh") ? "gh" : "git"}. Open Settings to continue.`,
      );
      await close();
    } finally {
      await shell.cleanup();
    }
  },
);

it("opens nothing and shows no needs banner when only Copilot and glab need attention", async () => {
  watchStore.setState({ setup: tools(["no-seat", "needs-update", "needs-update", "missing"]) });
  const shell = await mountShell();
  try {
    expect(dialog()).toBeNull();
    expect(shell.container.querySelector("main")?.textContent).not.toContain("Watch unavailable");
    await press(",");
    expect(section()?.dataset.settingsSection).toBe("readiness");
    expect(dialog()?.querySelector(".settings-readiness-banner")).toBeNull();
    expect(section()?.textContent).not.toContain("Watch needs");
    await close();
  } finally {
    await shell.cleanup();
  }
});

it.each(["Go to Today", "close", "Escape", "close from Appearance"])(
  "keeps Settings open when Watch becomes ready, then lands on Today with %s",
  async (action) => {
    watchStore.setState({ setup: tools(["ready", "ready", "signed-out", "missing"]) });
    window.location.hash = "#today/stack";
    const shell = await mountShell();
    try {
      expect(dialog()).not.toBeNull();
      const mounted = dialog();
      await act(async () =>
        watchStore.setState({ setup: tools(["signed-out", "ready", "ready", "missing"]) }),
      );
      expect(dialog()).toBe(mounted);
      const banner = dialog()?.querySelector<HTMLElement>(".settings-readiness-banner");
      expect(banner?.dataset.readiness).toBe("ready");
      expect(banner?.querySelector("[role='status']")?.textContent).toBe("Watch is ready");
      expect(banner?.querySelector("button")?.textContent).toBe("Go to Today");
      expect(shell.container.querySelector("main")?.textContent).not.toContain("Watch unavailable");
      expect(window.location.hash).toBe("#today/stack");
      if (action === "Go to Today") {
        await act(async () => banner?.querySelector<HTMLButtonElement>("button")?.click());
      } else if (action === "Escape") {
        await press("Escape", {});
      } else {
        if (action === "close from Appearance")
          await act(async () => navItem("Appearance")?.click());
        await close();
      }
      expect(dialog()).toBeNull();
      expect(window.location.hash).toBe("#today");
      expect(shell.container.querySelector("header [data-place]")?.textContent).toBe("Today");
      await act(async () => navigate({ kind: "today", tab: "security" }));
      await press(",");
      expect(dialog()?.querySelector(".settings-readiness-banner")).toBeNull();
      await close();
      expect(window.location.hash).toBe("#today/security");
      await act(async () =>
        watchStore.setState({ setup: tools(["ready", "ready", "failed", "ready"]) }),
      );
      expect(dialog()).toBeNull();
      expect(window.location.hash).toBe("#today/security");
    } finally {
      await shell.cleanup();
    }
  },
);

it("opens on Cmd-comma over the current place, on the last section viewed, and closes on Escape", async () => {
  const shell = await mountShell();
  try {
    expect(dialog()).toBeNull();
    await press(",");
    expect(dialog()?.getAttribute("aria-labelledby")).toBeTruthy();
    expect(
      document.getElementById(dialog()?.getAttribute("aria-labelledby") ?? "")?.textContent,
    ).toBe("Settings");
    expect(section()?.dataset.settingsSection).toBe("readiness");
    expect(section()?.querySelector("h1")).toBeNull();
    expect(section()?.querySelector(".readiness-group")).not.toBeNull();
    expect(navItem("Readiness")?.getAttribute("aria-current")).toBe("page");
    await act(async () => navItem("Appearance")?.click());
    expect(section()?.dataset.settingsSection).toBe("appearance");
    expect(dialog()?.querySelector(".settings-header h2")?.textContent).toBe("Appearance");
    await press("Escape", {});
    expect(dialog()).toBeNull();
    expect(shell.container.querySelector("header [data-place]")?.textContent).toBe("Today");
    await press(",");
    expect(section()?.dataset.settingsSection).toBe("appearance");
    await act(async () => navItem("Readiness")?.click());
    await close();
    await press(",");
    expect(section()?.dataset.settingsSection).toBe("readiness");
    await close();
  } finally {
    await shell.cleanup();
  }
});

it("opens on Readiness from the footer row and from Find, even after Appearance was the last section", async () => {
  const shell = await mountShell();
  const footer = () =>
    shell.container.querySelector<HTMLButtonElement>(
      '[data-slot="sidebar-footer"] [data-sidebar-row="settings"]',
    );
  try {
    await press(",");
    await act(async () => navItem("Appearance")?.click());
    await close();
    await act(async () => footer()?.click());
    expect(section()?.dataset.settingsSection).toBe("readiness");
    expect(shell.container.querySelector("header [data-place]")?.textContent).toBe("Today");
    await act(async () => navItem("Appearance")?.click());
    await close();
    await press("k");
    const settings = [...document.querySelectorAll<HTMLElement>(".palette-row")].find(
      (row) => row.querySelector(".palette-label")?.textContent === "Settings",
    );
    expect(settings?.querySelector(".palette-kind")?.textContent).toBe("Readiness");
    await act(async () => settings?.click());
    expect(document.querySelector('[aria-label="Find or ask"]')).toBeNull();
    expect(section()?.dataset.settingsSection).toBe("readiness");
    await close();
  } finally {
    await shell.cleanup();
  }
});

it("dots the footer gear only when Readiness needs the operator, keeps its dot separate from the footer sweep, and reaches no Setup place", async () => {
  const shell = await mountShell();
  const footer = () => shell.container.querySelector('[data-slot="sidebar-footer"]');
  const dot = () => footer()?.querySelector<HTMLElement>(".sidebar-readiness-dot");
  try {
    expect(dot()).toBeNull();
    await act(async () =>
      watchStore.setState({ setup: tools(["ready", "ready", "ready", "ready"]) }),
    );
    expect(dot()).toBeNull();
    await act(async () => watchStore.setState({ setup: tools(["ready", "ready", "signed-out"]) }));
    expect(dot()?.dataset.readiness).toBe("attention");
    await act(async () =>
      watchStore.setState({ setup: tools(["ready", "failed", "signed-out", "ready"]) }),
    );
    expect(dot()?.dataset.readiness).toBe("failure");
    expect(dialog()).toBeNull();
    expect(footer()?.querySelector(".sidebar-settings time")).toBeNull();
    expect(footer()?.querySelector("[data-sweep-line]")).not.toBeNull();
    expect(shell.container.querySelector('[data-sidebar-row="setup"]')).toBeNull();
    await act(async () => {
      window.location.hash = "#setup";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(shell.container.querySelector("header [data-place]")?.textContent).toBe("Today");
    expect(dialog()).toBeNull();
    await press("k");
    const labels = [...document.querySelectorAll(".palette-row .palette-label")].map(
      (label) => label.textContent,
    );
    expect(labels).toContain("Settings");
    expect(labels).not.toContain("Setup");
    await press("k");
  } finally {
    await shell.cleanup();
  }
});

it("checks all from the Tools heading, reads Checking through the host check and keeps the last manual check in its hover", async () => {
  const now = new Date("2026-11-08T15:05:00.000Z").getTime();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const initial = "2026-11-08T15:04:00.000Z";
  watchStore.setState({ setup: { ...tools(["ready"]), checkedAt: initial } });
  const shell = await mountShell();
  const check = () =>
    section()?.querySelector<HTMLButtonElement>(".readiness-heading .readiness-check");
  try {
    await press(",");
    expect(dialog()?.querySelector("header .readiness-check")).toBeNull();
    expect(check()?.title).toBe(`Last manual check: ${clockTime(initial, { now, hint: false })}`);
    expect(check()?.textContent).toBe("Check all");
    await act(async () => {
      check()?.click();
      check()?.click();
    });
    expect(shell.spi.postMessage).toHaveBeenCalledTimes(1);
    expect(shell.spi.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "setup.check", payload: {} }),
    );
    expect(check()?.disabled).toBe(true);
    expect(check()?.textContent).toBe("Checking");
    const requestId = watchStore.getState().setupCheckRequest;
    const updated = "2026-11-08T15:05:00.000Z";
    await act(async () =>
      watchStore.getState().receive(
        hostMessage({
          version: PROTOCOL_VERSION,
          id: "host",
          kind: "event",
          type: "setup.state",
          payload: { ...tools(["ready"]), checkedAt: updated },
        }),
      ),
    );
    expect(check()?.disabled).toBe(true);
    await act(async () =>
      watchStore.getState().receive(
        hostMessage({
          version: PROTOCOL_VERSION,
          id: requestId,
          kind: "event",
          type: "setup.state",
          payload: { ...tools(["ready"]), checkedAt: updated },
        }),
      ),
    );
    expect(check()?.disabled).toBe(false);
    expect(check()?.textContent).toBe("Check all");
    expect(check()?.title).toBe(`Last manual check: ${clockTime(updated, { now, hint: false })}`);
    await act(async () => navItem("Appearance")?.click());
    expect(dialog()?.querySelector(".readiness-check")).toBeNull();
    await close();
  } finally {
    await shell.cleanup();
    vi.useRealTimers();
  }
});

it("moves focus into the dialog on open and back to where it was on close", async () => {
  const shell = await mountShell();
  try {
    const opener = shell.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle sidebar"]',
    );
    opener?.focus();
    expect(document.activeElement).toBe(opener);
    await press(",");
    expect(dialog()?.contains(document.activeElement)).toBe(true);
    await press("Escape", {});
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);
    await press(",");
    expect(dialog()?.contains(document.activeElement)).toBe(true);
    await close();
    expect(document.activeElement).toBe(opener);
  } finally {
    await shell.cleanup();
  }
});

it("leaves the route, selection and scroll behind it unchanged when it closes", async () => {
  const body = testSnapshot(briefing, releases);
  watchStore.setState({ snapshot: { cursor: body.cursor, body } });
  const flow = body.briefing.flow.rows[0];
  if (!flow) throw new Error("Missing recorded Flow row");
  const shell = await mountShell();
  try {
    await act(async () => navigate({ kind: "service", id: flow.fork }));
    await act(async () => selectionStore.getState().select(flow.inspect));
    const middle = shell.container.querySelector("main");
    if (!middle) throw new Error("Missing middle frame");
    middle.scrollTop = 240;
    await act(async () => middle.dispatchEvent(new Event("scroll")));
    const hash = window.location.hash;
    for (const shut of [() => press("Escape", {}), close]) {
      await press(",");
      expect(dialog()).not.toBeNull();
      await shut();
      expect(dialog()).toBeNull();
      expect(window.location.hash).toBe(hash);
      expect(shell.container.querySelector("header [data-place]")?.textContent).toBe(flow.fork);
      expect(selectionStore.getState().selected).toBe(flow.inspect);
      expect(selectionStore.getState().open).toBe(true);
      expect(middle.scrollTop).toBe(240);
    }
  } finally {
    await shell.cleanup();
    selectionStore.getState().clear();
  }
});

it.each([740, 759])("folds the section nav into a header picker at %i px", async (width) => {
  viewport(width);
  const shell = await mountShell();
  try {
    await press(",");
    const picker = dialog()?.querySelector<HTMLSelectElement>(
      'header select[aria-label="Settings section"]',
    );
    expect(dialog()?.dataset.layout).toBe("picker");
    expect(dialog()?.querySelector(".settings-nav")).toBeNull();
    expect(dialog()?.contains(document.activeElement)).toBe(true);
    expect(picker?.value).toBe("readiness");
    expect([...(picker?.options ?? [])].map((option) => option.textContent)).toEqual([
      "Readiness",
      "Models",
      "Sweep",
      "Appearance",
      "About",
    ]);
    await act(async () => {
      if (!picker) return;
      picker.value = "appearance";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(section()?.dataset.settingsSection).toBe("appearance");
    await close();
    viewport(760);
    await press(",");
    expect(dialog()?.dataset.layout).toBe("nav");
    expect(dialog()?.querySelector('select[aria-label="Settings section"]')).toBeNull();
    expect(navItem("Appearance")?.getAttribute("aria-current")).toBe("page");
    await close();
  } finally {
    await shell.cleanup();
  }
});

it.each([
  [["ready", "ready", "ready", "ready"], null],
  [["ready", "ready", "installing", "ready"], null],
  [["ready", "ready", "signed-out", "ready"], { tone: "attention", count: 1 }],
  [["no-seat", "ready", "needs-update", "missing"], { tone: "attention", count: 3 }],
  [["ready", "installing", "signed-out", "failed"], { tone: "failure", count: 2 }],
  [["failed", "ready", "ready", "ready"], { tone: "failure", count: 1 }],
] as const)(
  "counts the Readiness rows that need the operator on every section and at 740 px: %j",
  async (states, expected) => {
    const shell = await mountShell();
    const pill = (root: Element | null | undefined) =>
      root?.querySelector<HTMLElement>(".settings-count") ?? null;
    const read = (root: Element | null | undefined) => {
      const found = pill(root);
      return found && { tone: found.dataset.tone, count: Number(found.textContent) };
    };
    try {
      await press(",");
      await act(async () => watchStore.setState({ setup: tools([...states]) }));
      expect(read(navItem("Readiness"))).toEqual(expected);
      if (expected)
        expect(pill(navItem("Readiness"))?.getAttribute("aria-label")).toBe(
          `${expected.count} ${expected.count === 1 ? "tool needs" : "tools need"} you`,
        );
      await act(async () => navItem("Appearance")?.click());
      expect(read(navItem("Readiness"))).toEqual(expected);
      expect(pill(navItem("Appearance"))).toBeNull();
      await close();
      viewport(740);
      await press(",");
      const open = () => dialog()?.querySelector<HTMLButtonElement>(".settings-count-open");
      expect(section()?.dataset.settingsSection).toBe("appearance");
      expect(read(open())).toEqual(expected);
      if (expected) {
        expect(open()?.textContent).toBe(`Readiness${expected.count}`);
        await act(async () => open()?.click());
        expect(section()?.dataset.settingsSection).toBe("readiness");
        expect(open()).toBeNull();
        expect(read(dialog()?.querySelector(".settings-picker"))).toEqual(expected);
      }
      await act(async () => watchStore.setState({ setup: null }));
      expect(pill(dialog())).toBeNull();
      await close();
    } finally {
      await shell.cleanup();
    }
  },
);

it("changes the theme from Appearance in the dialog, and the title bar has no Appearance control", async () => {
  localStorage.setItem("spi-code.appearance", "dark");
  const shell = await mountShell();
  try {
    expect(shell.container.querySelector("header")?.textContent).not.toContain("Appearance");
    expect(shell.container.querySelector("header select")).toBeNull();
    expect(shell.spi.setAppearance).toHaveBeenLastCalledWith("dark");
    await press(",");
    await act(async () => navItem("Appearance")?.click());
    const radio = (label: string) =>
      [...(section()?.querySelectorAll<HTMLLabelElement>(".settings-choice") ?? [])]
        .find((item) => item.querySelector(".settings-choice-label")?.textContent === label)
        ?.querySelector("input");
    expect(section()?.querySelector('[role="radiogroup"]')?.getAttribute("aria-labelledby")).toBe(
      "settings-theme",
    );
    expect(radio("Dark")?.checked).toBe(true);
    await act(async () => radio("Light")?.click());
    expect(radio("Light")?.checked).toBe(true);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem("spi-code.appearance")).toBe("light");
    expect(shell.spi.setAppearance).toHaveBeenLastCalledWith("light");
    await act(async () => radio("System")?.click());
    expect(radio("System")?.checked).toBe(true);
    expect(localStorage.getItem("spi-code.appearance")).toBeNull();
    expect(shell.spi.setAppearance).toHaveBeenLastCalledWith(
      matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    );
    await close();
  } finally {
    await shell.cleanup();
  }
});

describe.each([
  { platform: "macOS", userAgent: "Mozilla/5.0 (Macintosh; Mac OS X)", mod: { metaKey: true } },
  { platform: "Windows", userAgent: "Mozilla/5.0 (Windows NT 10.0)", mod: { ctrlKey: true } },
])("the Settings shortcut on $platform", ({ userAgent, mod }) => {
  const comma = (
    target: EventTarget,
    init: KeyboardEventInit = {},
    keyCode?: number,
  ): Promise<KeyboardEvent> =>
    act(async () => {
      const event = new KeyboardEvent("keydown", {
        key: ",",
        bubbles: true,
        cancelable: true,
        ...mod,
        ...init,
      });
      if (keyCode !== undefined) Object.defineProperty(event, "keyCode", { value: keyCode });
      target.dispatchEvent(event);
      return event;
    });

  beforeEach(() => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("opens from the page", async () => {
    const shell = await mountShell();
    try {
      const event = await comma(document.body);
      expect(event.defaultPrevented).toBe(true);
      expect(dialog()).not.toBeNull();
      await close();
    } finally {
      await shell.cleanup();
    }
  });

  it("does not fire from Find's query input, and Find stays open", async () => {
    const shell = await mountShell();
    try {
      await act(async () => {
        document.body.dispatchEvent(
          new KeyboardEvent("keydown", { key: "k", bubbles: true, cancelable: true, ...mod }),
        );
      });
      const query = document.querySelector<HTMLInputElement>('input[aria-label="Find"]');
      expect(query).not.toBeNull();
      query?.focus();
      const event = await comma(query as HTMLInputElement);
      expect(event.defaultPrevented).toBe(false);
      expect(document.querySelector("[data-settings-section]")).toBeNull();
      expect(document.querySelector('input[aria-label="Find"]')).not.toBeNull();
    } finally {
      await shell.cleanup();
    }
  });

  it.each([
    ["an input", () => document.createElement("input")],
    ["a textarea", () => document.createElement("textarea")],
    ["a select", () => document.createElement("select")],
    [
      "a contenteditable",
      () => {
        const editor = document.createElement("div");
        editor.setAttribute("contenteditable", "true");
        editor.append(document.createElement("span"));
        return editor;
      },
    ],
  ])("does not fire from %s", async (_name, make) => {
    const shell = await mountShell();
    const field = make();
    shell.container.append(field);
    try {
      const event = await comma(field.firstElementChild ?? field);
      expect(event.defaultPrevented).toBe(false);
      expect(dialog()).toBeNull();
    } finally {
      field.remove();
      await shell.cleanup();
    }
  });

  it.each([
    ["isComposing", { isComposing: true }, undefined],
    ["keyCode 229", {}, 229],
  ])("does not fire while composing (%s)", async (_name, init, keyCode) => {
    const shell = await mountShell();
    try {
      const event = await comma(document.body, init, keyCode);
      expect(event.defaultPrevented).toBe(false);
      expect(dialog()).toBeNull();
    } finally {
      await shell.cleanup();
    }
  });
});

it("shows, hides and stars Copilot's models, with those the account can't use apart", async () => {
  const shell = await mountShell();
  const lists = () =>
    [...(section()?.querySelectorAll("ul") ?? [])].map((list) =>
      [...list.querySelectorAll("li > span")].map((name) => name.textContent),
    );
  const control = (label: string) =>
    section()?.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  const starts = () =>
    [...(section()?.querySelectorAll("option") ?? [])].map(({ textContent }) => textContent);
  const counts = () => dialog()?.querySelector(".models-counts")?.textContent;
  try {
    await press(",");
    await act(async () => navItem("Models")?.click());
    expect(section()?.querySelector("[role='status']")?.textContent).toBe(
      "Copilot's models are not read yet",
    );
    expect(counts()).toBeUndefined();
    await act(async () =>
      threadStore.setState({
        catalog: {
          models: [
            { id: "auto", name: "Auto" },
            { id: "opus", name: "Opus" },
            { id: "sol", name: "Sol" },
            { id: "pro", name: "Pro", policy: { state: "disabled", reason: "not known" } },
          ],
        },
      }),
    );
    expect(lists()).toEqual([["Opus", "Sol"], ["Pro"]]);
    expect(starts()).toEqual(["Auto", "Opus", "Sol"]);
    expect(counts()).toBe("2 shown · 0 hidden");

    await act(async () => control("Star Opus")?.click());
    const hide = control("Show Opus in the picker");
    hide?.focus();
    await act(async () => hide?.click());
    expect(lists()).toEqual([["Sol"], ["Opus"], ["Pro"]]);
    expect(starts()).toEqual(["Auto", "Sol"]);
    expect(counts()).toBe("1 shown · 1 hidden");
    const show = control("Show Opus in the picker");
    expect(show?.getAttribute("aria-checked")).toBe("false");
    expect(document.activeElement).toBe(show);

    await act(async () => show?.click());
    expect(control("Star Opus")?.getAttribute("aria-pressed")).toBe("false");
  } finally {
    threadStore.setState({ catalog: null });
    localStorage.removeItem(MODELS_STORAGE_KEY);
    await shell.cleanup();
  }
});

describe("the Sweep section", () => {
  const NOW = Date.parse("2026-11-06T14:05:00.000Z");
  const at = (time: string) => `2026-11-06T${time}.000Z`;
  const clock = (iso: string) => clockTime(iso, { now: NOW, hint: false });
  const lastSweep = {
    sweep: "sweep-1",
    startedAt: at("14:00:50"),
    endedAt: at("14:02:02"),
    outcome: "committed" as const,
    requested: false,
  };
  const status = (overrides: Partial<SweepStatus> = {}) =>
    sweepStatus({
      floor: 100,
      resetAt: at("14:37:00"),
      nextSweepAt: at("14:08:00"),
      lastSweep,
      ...overrides,
    });
  /** The recorded 11-06 snapshot, its release reads taken at 13:32. */
  const snapshot = (): { cursor: number; body: ViewSnapshot } => {
    const body = loadFixture("snapshot-1106.json");
    return {
      cursor: 1,
      body: {
        ...body,
        provenance: body.provenance.map((entry) =>
          entry.envelope?.source === "releases"
            ? {
                ...entry,
                envelope: {
                  source: "releases",
                  state: "fresh",
                  observedAt: at("13:32:00"),
                  completeness: { kind: "complete" },
                },
              }
            : entry,
        ),
      },
    };
  };
  const oneFailed = () =>
    midSweep({
      first: false,
      outcome: "committed",
      sources: savedSweep().sources.map((source) =>
        source.source === "upstream"
          ? {
              source: "upstream",
              state: "failed",
              startedAt: at("14:01:00"),
              endedAt: at("14:01:01"),
              code: "signin",
              reason: "glab is not signed in to community.opengroup.org.",
            }
          : source,
      ),
    });
  const previousSelection = selectionStore.getState();
  const body = () => dialog()?.querySelector<HTMLElement>("[data-settings-section=sweep]");
  const tile = (name: string) => {
    const item = body()?.querySelector<HTMLElement>(`.sweep-tile[data-tile=${name}]`);
    return (
      item && {
        value: item.querySelector(".sweep-tile-value")?.textContent,
        sub: item.querySelector(".sweep-tile-sub")?.textContent ?? null,
        tone: item.querySelector("[data-tone]")?.getAttribute("data-tone") ?? null,
        title: item.title,
      }
    );
  };
  const tiles = () =>
    [...(body()?.querySelectorAll(".sweep-tile .sweep-tile-label") ?? [])].map(
      (label) => label.textContent,
    );
  const sources = () =>
    [...(body()?.querySelectorAll(".sweep-cadence") ?? [])].map((row) => [
      row.querySelector(".sweep-cadence-label")?.textContent,
      [...row.querySelectorAll(".sweep-source")].map((source) => source.getAttribute("aria-label")),
    ]);
  const action = () => body()?.querySelector<HTMLButtonElement>(".sweep-action-button");
  const links = () => [
    ...(body()?.querySelectorAll<HTMLButtonElement>(".sweep-action-link") ?? []),
  ];
  const openSweep = async () => {
    await press(",");
    await act(async () => navItem("Sweep")?.click());
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    watchStore.setState({ snapshot: snapshot(), sweep: status(), progress: oneFailed() });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    selectionStore.setState(previousSelection);
  });

  it("sits between Models and Appearance with its action under Schedule, three tiles and the sources by interval", async () => {
    const shell = await mountShell();
    try {
      await openSweep();
      expect(
        [...(dialog()?.querySelectorAll(".settings-nav .settings-nav-label") ?? [])].map(
          (label) => label.textContent,
        ),
      ).toEqual(["Readiness", "Models", "Sweep", "Appearance", "About"]);
      expect(navItem("Sweep")?.getAttribute("aria-current")).toBe("page");
      expect(dialog()?.querySelector(".settings-header h2")?.textContent).toBe("Sweep");
      expect(dialog()?.querySelector("header .sweep-now, header .sweep-action")).toBeNull();
      expect(dialog()?.querySelector("header .readiness-check")).toBeNull();
      expect(
        [...(body()?.querySelectorAll(".sweep-section-head h2") ?? [])].map((h) => h.textContent),
      ).toEqual(["Schedule", "Sources"]);
      expect(action()?.textContent).toBe("Sweep now");
      expect(links().map((link) => link.textContent)).toEqual(["Open Readiness →"]);
      expect(tiles()).toEqual(["Last sweep", "Next sweep", "GitHub budget"]);
      expect(tile("last")).toEqual({
        value: clock(at("14:02:02")),
        sub: "1 source failed",
        tone: "bad",
        title: `Took ${timeUnit(1, "min")} ${timeUnit(12, "s")}`,
      });
      expect(tile("next")).toEqual({
        value: clock(at("14:08:00")),
        sub: null,
        tone: null,
        title: "Also after wake if due",
      });
      expect(tile("budget")).toMatchObject({
        value: "4,865",
        sub: `points · resets ${clock(at("14:37:00"))}`,
        tone: null,
      });
      const read = `Read ${clock("2026-11-06T14:02:01.332Z")}`;
      expect(sources()).toEqual([
        [
          `Every ${timeUnit(5, "min")}`,
          [
            `Sign-in. ${read}`,
            `Fleet membership. ${read}`,
            `GitHub issues and PRs. ${read}`,
            `Workflow runs. ${read}`,
            "Run approvals · not read yet",
            `Stack lifecycle runs. ${read}`,
            `Template. ${read}`,
            `Run details. ${read}`,
          ],
        ],
        [
          `Every ${timeUnit(30, "min")}`,
          [
            "Upstream GitLab · glab signed out. glab is not signed in to community.opengroup.org.",
            `Upstream radar · failed · showing ${clock("2026-11-06T13:31:37.502Z")}`,
            "Security alerts · not read yet",
          ],
        ],
        ["Every hour", [`Release lines. Read ${clock(at("13:32:00"))}`]],
      ]);
      expect(body()?.textContent).not.toMatch(/Notifications|wakes|minutes while/);
      await act(async () => links()[0]?.click());
      expect(section()?.dataset.settingsSection).toBe("readiness");
    } finally {
      await shell.cleanup();
    }
  });

  it.each([
    ["has passed", { sweep: { nextSweepAt: at("14:04:59") } }],
    ["is now", { sweep: { nextSweepAt: at("14:05:00") } }],
    ["is not armed", { sweep: { nextSweepAt: null } }],
    ["is due while a sweep runs", { progress: midSweep({ sweep: "sweep-2", first: false }) }],
    ["is due while Watch is not ready", { setup: tools(["ready", "ready", "signed-out"]) }],
  ] as const)("draws no Next sweep tile when the next sweep %s", async (_, change) => {
    const { sweep, ...rest } = change as { sweep?: Partial<SweepStatus> };
    watchStore.setState({ ...(sweep ? { sweep: status(sweep) } : {}), ...rest });
    const shell = await mountShell();
    try {
      await openSweep();
      expect(tiles()).toEqual(["Last sweep", "GitHub budget"]);
      expect(body()?.textContent).not.toContain("Next sweep");
    } finally {
      await shell.cleanup();
    }
  });

  it("draws Next sweep after a failed first save, with no snapshot yet", async () => {
    watchStore.setState({
      snapshot: null,
      progress: null,
      sweep: status({ lastSweep: { ...lastSweep, outcome: "failed", code: "save" } }),
    });
    const shell = await mountShell();
    try {
      await openSweep();
      expect(tiles()).toEqual(["Last sweep", "Next sweep", "GitHub budget"]);
      expect(tile("next")?.value).toBe(clock(at("14:08:00")));
      expect(tile("last")?.sub).toBe("Not saved");
    } finally {
      await shell.cleanup();
    }
  });

  it("takes both times down when the clock jumps past them and the host repeats its status", async () => {
    const shell = await mountShell();
    try {
      await openSweep();
      expect(tiles()).toEqual(["Last sweep", "Next sweep", "GitHub budget"]);
      vi.setSystemTime(Date.parse(at("14:40:00")));
      await act(async () => watchStore.setState({ sweep: status() }));
      expect(tiles()).toEqual(["Last sweep", "GitHub budget"]);
      expect(tile("budget")).toMatchObject({ value: "—", sub: null });
    } finally {
      await shell.cleanup();
    }
  });

  it.each([
    ["the next sweep comes first", { nextSweepAt: 1_000, resetAt: 2_000 }],
    ["the reset comes first", { nextSweepAt: 2_000, resetAt: 1_000 }],
  ])("takes each shown time down at its exact deadline when %s", async (_, after) => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      now: NOW,
    });
    const iso = (ms: number) => new Date(NOW + ms).toISOString();
    watchStore.setState({
      sweep: status({ nextSweepAt: iso(after.nextSweepAt), resetAt: iso(after.resetAt) }),
    });
    const shown = () => ({
      next: tile("next") !== null && tile("next") !== undefined,
      reset: body()?.textContent?.includes("resets"),
    });
    const advance = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
    const shell = await mountShell();
    try {
      await openSweep();
      expect(shown()).toEqual({ next: true, reset: true });
      await advance(999);
      expect(shown()).toEqual({ next: true, reset: true });
      await advance(1);
      expect(shown()).toEqual({ next: after.nextSweepAt > 1_000, reset: after.resetAt > 1_000 });
      await advance(999);
      expect(shown()).toEqual({ next: after.nextSweepAt > 1_000, reset: after.resetAt > 1_000 });
      await advance(1);
      expect(shown()).toEqual({ next: false, reset: false });
      expect(tile("budget")?.value).toBe("—");
    } finally {
      await shell.cleanup();
    }
  });

  it("keeps the last sweep's failures once the next sweep starts", async () => {
    watchStore.setState({ progress: null, completed: null });
    const shell = await mountShell();
    try {
      await act(async () =>
        watchStore.getState().receive(
          hostMessage({
            version: PROTOCOL_VERSION,
            id: "progress-1",
            kind: "event",
            type: "sweep.progress",
            payload: oneFailed(),
          }),
        ),
      );
      await openSweep();
      expect(tile("last")?.sub).toBe("1 source failed");
      await act(async () =>
        watchStore.getState().receive(
          hostMessage({
            version: PROTOCOL_VERSION,
            id: "progress-2",
            kind: "event",
            type: "sweep.progress",
            payload: midSweep({ sweep: "sweep-2", first: false }),
          }),
        ),
      );
      expect(watchStore.getState().progress?.sweep).toBe("sweep-2");
      expect(tile("last")?.sub).toBe("1 source failed");
    } finally {
      await shell.cleanup();
    }
  });

  it.each([
    ["none yet", null, { value: "—", sub: null, title: "None yet" }],
    ["a cancelled sweep", { ...lastSweep, outcome: "cancelled" }, { sub: "Stopped" }],
    ["a failed save", { ...lastSweep, outcome: "failed", code: "save" }, { sub: "Not saved" }],
    ["another failure", { ...lastSweep, outcome: "failed", code: "other" }, { sub: "Stopped" }],
    ["a whole sweep", lastSweep, { value: clock(at("14:02:02")), sub: null }],
  ] as const)("names the last sweep after %s", async (_, last, expected) => {
    watchStore.setState({
      sweep: status({ lastSweep: last as SweepStatus["lastSweep"] }),
      progress: last === lastSweep ? savedSweep() : null,
    });
    const shell = await mountShell();
    try {
      await openSweep();
      expect(tile("last")).toMatchObject(expected);
    } finally {
      await shell.cleanup();
    }
  });

  it.each([
    ["is not reported", { remaining: null }, { value: "—", sub: null, tone: null }],
    ["outlived its reset", { resetAt: at("14:00:00") }, { value: "—", sub: null, tone: null }],
    ["has a reset that is now", { resetAt: at("14:05:00") }, { value: "—", sub: null }],
    ["has no reset", { resetAt: null }, { value: "4,865", sub: "points", tone: null }],
    [
      "is below the floor",
      { remaining: 42 },
      { value: "42", sub: `below 100 · reads wait until ${clock(at("14:37:00"))}`, tone: "warn" },
    ],
    [
      "is below the floor with no reset",
      { remaining: 42, resetAt: null },
      { value: "42", sub: "below 100 · reads wait", tone: "warn" },
    ],
  ] as const)("reads the budget when it %s, never an expired reset", async (_, change, shown) => {
    watchStore.setState({ sweep: status(change) });
    const shell = await mountShell();
    try {
      await openSweep();
      expect(tile("budget")).toMatchObject(shown);
    } finally {
      await shell.cleanup();
    }
  });

  it.each([0, 9, 10, 11])("flags points only below the reported floor: %s", async (remaining) => {
    watchStore.setState({ sweep: status({ remaining, floor: 10, resetAt: null }) });
    const shell = await mountShell();
    try {
      await openSweep();
      expect(tile("budget")).toMatchObject({
        value: String(remaining),
        sub: remaining < 10 ? "below 10 · reads wait" : "points",
        tone: remaining < 10 ? "warn" : null,
      });
    } finally {
      await shell.cleanup();
    }
  });

  it("tells an unreported floor from a zero floor and never flags against it", async () => {
    watchStore.setState({ sweep: status({ remaining: 0, floor: undefined, resetAt: null }) });
    const shell = await mountShell();
    try {
      await openSweep();
      expect(tile("budget")).toMatchObject({ value: "0", sub: "points", tone: null });
      await act(async () => watchStore.setState({ sweep: status({ remaining: 0, floor: 0 }) }));
      expect(tile("budget")?.tone).toBeNull();
    } finally {
      await shell.cleanup();
    }
  });

  it("folds into the Sweep picker at 740 px with the action still under Schedule", async () => {
    const shell = await mountShell();
    try {
      viewport(740);
      await press(",");
      await act(async () => navItem("Sweep")?.click());
      const picker = dialog()?.querySelector<HTMLSelectElement>(
        'header select[aria-label="Settings section"]',
      );
      if (picker?.value !== "sweep")
        await act(async () => {
          if (!picker) return;
          picker.value = "sweep";
          picker.dispatchEvent(new Event("change", { bubbles: true }));
        });
      expect(picker?.selectedOptions[0]?.textContent).toBe("Sweep");
      expect(dialog()?.dataset.layout).toBe("picker");
      expect(action()?.textContent).toBe("Sweep now");
      expect(tiles()).toEqual(["Last sweep", "Next sweep", "GitHub budget"]);
    } finally {
      await shell.cleanup();
    }
  });

  it("leaves Readiness without the budget row or a budget link, and Open Readiness returns to it", async () => {
    const shell = await mountShell();
    try {
      await press(",");
      expect(section()?.dataset.settingsSection).toBe("readiness");
      expect(section()?.querySelector(".readiness-row[aria-label='GitHub API budget']")).toBeNull();
      expect(section()?.textContent).not.toContain("points left");
      expect(section()?.textContent).not.toContain("budget");
      await act(async () => navItem("Sweep")?.click());
      expect(section()?.dataset.settingsSection).toBe("sweep");
      await act(async () =>
        watchStore.setState({ setup: tools(["ready", "ready", "signed-out", "ready"]) }),
      );
      const readiness = links().find((button) => button.textContent === "Open Readiness →");
      await act(async () => readiness?.click());
      expect(section()?.dataset.settingsSection).toBe("readiness");
    } finally {
      await shell.cleanup();
    }
  });

  it("closes the dialog and opens the sweep's Evidence from View live sweep", async () => {
    watchStore.setState({ progress: midSweep({ first: false }) });
    const shell = await mountShell();
    try {
      await openSweep();
      expect(action()?.textContent).toBe("Sweeping");
      const view = links()[0];
      expect(view?.textContent).toBe("View live sweep →");
      await act(async () => view?.click());
      expect(dialog()).toBeNull();
      expect(window.location.hash).toMatch(/^#evidence(?:\?|$)/);
      expect(
        shell.container.querySelector('.evidence-page [data-evidence="sweep"]'),
      ).not.toBeNull();
      expect(shell.container.querySelector("#app-right-panel")).toBeNull();
    } finally {
      await shell.cleanup();
    }
  });
});

describe("a source in the Sweep section", () => {
  const NOW = Date.parse("2026-11-06T14:05:00.000Z");
  const at = (time: string) => `2026-11-06T${time}.000Z`;
  const clock = (iso: string) => clockTime(iso, { now: NOW, hint: false });
  const envelope = (
    state: "fresh" | "stale" | "incomplete" | "failed",
    observedAt?: string,
  ): Envelope =>
    ({
      source: "radar",
      state,
      ...(observedAt ? { observedAt } : {}),
      completeness:
        state === "incomplete"
          ? { kind: "cut", reason: "limit", read: 1, total: 2 }
          : { kind: "complete" },
    }) as Envelope;
  const failed = (code: "signin" | "other"): SweepSourceProgress => ({
    source: "radar",
    state: "failed",
    code,
    reason: code === "signin" ? "glab is not signed in." : "GitLab did not answer in time.",
  });

  it.each<[string, Partial<Parameters<typeof sourceStanding>[0]>, SourceStanding]>([
    ["no envelope", {}, { tone: "warn", text: "not read yet" }],
    [
      "an unread envelope",
      { envelope: { source: "radar", state: "unread" } },
      { tone: "warn", text: "not read yet" },
    ],
    [
      "a fresh read",
      { envelope: envelope("fresh", at("14:02:00")) },
      { tone: "ok", title: `Read ${clock(at("14:02:00"))}` },
    ],
    [
      "a stale read within twice its interval",
      { envelope: envelope("stale", at("13:10:00")) },
      { tone: "ok", title: `Read ${clock(at("13:10:00"))}` },
    ],
    [
      "a read older than twice its interval",
      { envelope: envelope("fresh", at("13:04:59")) },
      { tone: "warn", text: `last read ${clock(at("13:04:59"))}` },
    ],
    [
      "an old read with no known interval",
      { envelope: envelope("fresh", at("09:00:00")), intervalMs: undefined },
      { tone: "ok", title: `Read ${clock(at("09:00:00"))}` },
    ],
    [
      "a read in part",
      {
        envelope: envelope("incomplete", at("14:02:00")),
        progress: {
          source: "radar",
          state: "cut",
          incomplete: { count: 0, total: 2, failed: 1 },
          failure: "One read failed.",
        },
      },
      { tone: "warn", text: "read in part", title: "One read failed." },
    ],
    [
      "a retained read in part with no progress for it",
      { envelope: envelope("incomplete", at("14:02:00")) },
      { tone: "warn", text: "read in part", title: "limit" },
    ],
    [
      "a failed read with one kept",
      { envelope: envelope("failed", at("13:31:00")), progress: failed("other") },
      {
        tone: "bad",
        text: `failed · showing ${clock(at("13:31:00"))}`,
        title: "GitLab did not answer in time.",
      },
    ],
    [
      "a failed read with nothing kept",
      { envelope: envelope("failed") },
      { tone: "bad", text: "failed · nothing kept" },
    ],
    [
      "a GitLab sign-in",
      { envelope: envelope("failed", at("13:31:00")), progress: failed("signin") },
      { tone: "bad", text: "glab signed out", title: "glab is not signed in." },
    ],
    [
      "a GitHub sign-in",
      {
        source: "github",
        progress: {
          source: "github",
          state: "failed",
          code: "signin",
          reason: "gh is not signed in.",
        },
      },
      { tone: "bad", text: "gh signed out", title: "gh is not signed in." },
    ],
    [
      "a budget deferral",
      { envelope: envelope("fresh", at("14:02:00")), deferral: "insufficient budget" },
      { tone: "warn", text: "waits for budget", title: "insufficient budget" },
    ],
    [
      "another deferral",
      { deferral: "paused_by_host" },
      { tone: "warn", text: "waits for next sweep", title: "paused by host" },
    ],
  ])("says %s", (_, input, expected) => {
    expect(
      sourceStanding({
        source: "radar",
        envelope: undefined,
        progress: undefined,
        deferral: undefined,
        intervalMs: 1_800_000,
        now: NOW,
        ...input,
      }),
    ).toEqual(expected);
  });
});
