// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  blocksWatch,
  type ModelCatalogResult,
  PROTOCOL_VERSION,
  type SetupState,
} from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import briefing from "../../../../fixtures/rib-59d6895/oracle/briefing.json?raw";
import releases from "../../../../fixtures/rib-59d6895/oracle/releases.json?raw";
import { navigate, relaunch } from "../app/routes.js";
import { Shell } from "../app/Shell.js";
import { testSnapshot } from "../store/test-snapshot.js";
import { watchStore } from "../store/watch.js";
import { hostMessage, installSpi } from "../test-utils/harness.js";
import { MODELS_STORAGE_KEY } from "../threads/model-prefs.js";
import { threadStore } from "../threads/store.js";
import { clockTime } from "../time.js";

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
const tabs = () => dialog()?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [];
const tab = (label: string) => [...tabs()].find((button) => button.textContent === label);
const chip = () =>
  dialog()?.querySelector<HTMLElement>(".settings-header .settings-chip:not(.settings-ready)") ??
  null;
const ready = () =>
  dialog()?.querySelector<HTMLElement>(".settings-header .settings-ready") ?? null;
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

it("opens once on the first not-ready state over the gate, counts what needs the operator and reopens from the gate", async () => {
  watchStore.setState({ setup: null });
  window.location.hash = "#today/security";
  const shell = await mountShell();
  try {
    expect(dialog()).toBeNull();
    await act(async () =>
      watchStore.setState({ setup: tools(["signed-out", "ready", "signed-out", "missing"]) }),
    );
    expect(section()?.dataset.settingsSection).toBe("general");
    expect(chip()?.textContent).toBe("3 tools need you");
    expect(chip()?.dataset.tone).toBe("attention");
    expect(dialog()?.textContent).not.toContain("Watch needs");
    expect(ready()).toBeNull();
    expect(shell.container.querySelector("main [role='status']")?.textContent).toContain(
      "Watch unavailable",
    );
    expect(shell.container.querySelector("main h1")?.textContent).toBe("Today");
    await act(async () =>
      watchStore.setState({ setup: tools(["no-seat", "missing", "needs-update", "missing"]) }),
    );
    expect(chip()?.textContent).toBe("4 tools need you");
    await act(async () => tab("Models")?.click());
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
    expect(section()?.dataset.settingsSection).toBe("general");
    expect(chip()?.textContent).toBe("3 tools need you");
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
  { git: "missing", gh: "signed-out", reason: "No git." },
  { git: "needs-update", gh: "signed-out", reason: "No gh" },
  { git: "missing", gh: "needs-update", reason: "No git.." },
] as const)(
  "gates Watch with the host's reason when git is $git and gh $gh, and Settings names no one tool",
  async ({ git, gh, reason }) => {
    watchStore.setState({
      setup: { ...tools(["signed-out", git, gh, "missing"]), disabledReason: reason },
    });
    const shell = await mountShell();
    try {
      expect(chip()?.textContent).toBe("4 tools need you");
      expect(dialog()?.textContent).not.toContain("Watch needs");
      expect(shell.container.querySelector("main [role='status']")?.textContent).toBe(
        `Watch unavailable: No ${reason.includes("gh") ? "gh" : "git"}. Open Settings to continue.`,
      );
      await close();
    } finally {
      await shell.cleanup();
    }
  },
);

it("opens nothing when only Copilot and glab need attention, and counts them when opened", async () => {
  watchStore.setState({ setup: tools(["no-seat", "needs-update", "needs-update", "missing"]) });
  const shell = await mountShell();
  try {
    expect(dialog()).toBeNull();
    expect(shell.container.querySelector("main")?.textContent).not.toContain("Watch unavailable");
    await press(",");
    expect(section()?.dataset.settingsSection).toBe("general");
    expect(chip()?.textContent).toBe("4 tools need you");
    expect(ready()).toBeNull();
    expect(dialog()?.textContent).not.toContain("Watch needs");
    await close();
  } finally {
    await shell.cleanup();
  }
});

it.each(["Go to Today", "close", "Escape", "close from Models"])(
  "keeps Settings open when Watch becomes ready, then lands on Today with %s",
  async (action) => {
    watchStore.setState({ setup: tools(["ready", "ready", "signed-out", "missing"]) });
    window.location.hash = "#today/stack";
    const shell = await mountShell();
    try {
      expect(dialog()).not.toBeNull();
      expect(ready()).toBeNull();
      const mounted = dialog();
      await act(async () =>
        watchStore.setState({ setup: tools(["signed-out", "ready", "ready", "missing"]) }),
      );
      expect(dialog()).toBe(mounted);
      expect(ready()?.querySelector("[role='status']")?.textContent).toBe("Watch is ready");
      expect(ready()?.querySelector("button")?.textContent).toBe("Go to Today");
      expect(chip()?.textContent).toBe("2 tools still need you");
      expect(chip()?.dataset.tone).toBe("attention");
      expect(shell.container.querySelector("main")?.textContent).not.toContain("Watch unavailable");
      expect(window.location.hash).toBe("#today/stack");
      if (action === "Go to Today") {
        await act(async () => ready()?.querySelector<HTMLButtonElement>("button")?.click());
      } else if (action === "Escape") {
        await press("Escape", {});
      } else {
        if (action === "close from Models") {
          await act(async () => tab("Models")?.click());
          expect(ready()).not.toBeNull();
        }
        await close();
      }
      expect(dialog()).toBeNull();
      expect(window.location.hash).toBe("#today");
      expect(shell.container.querySelector("header [data-place]")?.textContent).toBe("Today");
      await act(async () => navigate({ kind: "today", tab: "security" }));
      await press(",");
      expect(ready()).toBeNull();
      expect(chip()?.textContent).toBe("2 tools need you");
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

it("shows the green Watch chip alone once every tool is ready on first launch, red beside it once one failed", async () => {
  watchStore.setState({ setup: tools(["ready", "ready", "signed-out", "ready"]) });
  const shell = await mountShell();
  try {
    await act(async () =>
      watchStore.setState({ setup: tools(["ready", "ready", "ready", "ready"]) }),
    );
    expect(ready()?.querySelector("[role='status']")?.textContent).toBe("Watch is ready");
    expect(chip()).toBeNull();
    await act(async () =>
      watchStore.setState({ setup: tools(["ready", "ready", "ready", "failed"]) }),
    );
    expect(ready()).not.toBeNull();
    expect(chip()?.textContent).toBe("1 tool still needs you");
    expect(chip()?.dataset.tone).toBe("failure");
    await close();
  } finally {
    await shell.cleanup();
  }
});

it("opens on Cmd-comma over the current place, on the last tab viewed, and closes on Escape", async () => {
  const shell = await mountShell();
  try {
    expect(dialog()).toBeNull();
    await press(",");
    expect(dialog()?.getAttribute("aria-labelledby")).toBeTruthy();
    expect(
      document.getElementById(dialog()?.getAttribute("aria-labelledby") ?? "")?.textContent,
    ).toBe("Settings");
    expect([...tabs()].map((item) => item.textContent)).toEqual(["General", "Models"]);
    expect(section()?.dataset.settingsSection).toBe("general");
    expect(section()?.querySelector("h1")).toBeNull();
    expect(section()?.querySelector(".readiness-group")).not.toBeNull();
    expect(section()?.querySelector(".settings-appearance")).not.toBeNull();
    expect(section()?.querySelector(".about-card")).not.toBeNull();
    expect(
      dialog()?.querySelector(".settings-nav, select[aria-label='Settings section']"),
    ).toBeNull();
    expect(tab("General")?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("General"));
    await act(async () => tab("Models")?.click());
    expect(section()?.dataset.settingsSection).toBe("models");
    expect(tab("Models")?.getAttribute("aria-selected")).toBe("true");
    expect(tab("General")?.getAttribute("aria-selected")).toBe("false");
    await press("Escape", {});
    expect(dialog()).toBeNull();
    expect(shell.container.querySelector("header [data-place]")?.textContent).toBe("Today");
    await press(",");
    expect(section()?.dataset.settingsSection).toBe("models");
    await act(async () => tab("General")?.click());
    await close();
    await press(",");
    expect(section()?.dataset.settingsSection).toBe("general");
    await close();
  } finally {
    await shell.cleanup();
  }
});

it("opens on General from the footer row and from Find, even after Models was the last tab", async () => {
  const shell = await mountShell();
  const footer = () =>
    shell.container.querySelector<HTMLButtonElement>(
      '[data-slot="sidebar-footer"] [data-sidebar-row="settings"]',
    );
  try {
    await press(",");
    await act(async () => tab("Models")?.click());
    await close();
    await act(async () => footer()?.click());
    expect(section()?.dataset.settingsSection).toBe("general");
    expect(shell.container.querySelector("header [data-place]")?.textContent).toBe("Today");
    await act(async () => tab("Models")?.click());
    await close();
    await press("k");
    const settings = [...document.querySelectorAll<HTMLElement>(".palette-row")].find(
      (row) => row.querySelector(".palette-label")?.textContent === "Settings",
    );
    expect(settings?.querySelector(".palette-kind")?.textContent).toBe("Readiness");
    await act(async () => settings?.click());
    expect(document.querySelector('[aria-label="Find or ask"]')).toBeNull();
    expect(section()?.dataset.settingsSection).toBe("general");
    await close();
  } finally {
    await shell.cleanup();
  }
});

it("dots the footer gear only when a tool needs the operator, keeps its dot separate from the footer sweep, and reaches no Setup place", async () => {
  const shell = await mountShell();
  const footer = () => shell.container.querySelector('[data-slot="sidebar-footer"]');
  const dot = () => footer()?.querySelector<HTMLElement>(".sidebar-readiness-dot");
  try {
    expect(dot()).toBeNull();
    await act(async () =>
      watchStore.setState({ setup: tools(["signed-out", "ready", "installing", "ready"]) }),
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
    await act(async () => tab("Models")?.click());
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

it("leaves the route and scroll behind it unchanged when it closes", async () => {
  const body = testSnapshot(briefing, releases);
  watchStore.setState({ snapshot: { cursor: body.cursor, body } });
  const flow = body.briefing.flow.rows[0];
  if (!flow) throw new Error("Missing recorded Flow row");
  const shell = await mountShell();
  try {
    await act(async () => navigate({ kind: "service", id: flow.fork }));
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
      expect(middle.scrollTop).toBe(240);
    }
  } finally {
    await shell.cleanup();
  }
});

it("keeps the two tabs in the header at 740 px, with no section picker", async () => {
  viewport(740);
  const shell = await mountShell();
  try {
    await press(",");
    expect([...tabs()].map((item) => item.textContent)).toEqual(["General", "Models"]);
    expect(dialog()?.querySelector("select[aria-label='Settings section']")).toBeNull();
    expect(dialog()?.contains(document.activeElement)).toBe(true);
    await act(async () => tab("Models")?.click());
    expect(section()?.dataset.settingsSection).toBe("models");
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
  [["signed-out", "ready", "missing", "ready"], { tone: "attention", count: 1 }],
  [["signed-out", "ready", "failed", "missing"], { tone: "failure", count: 2 }],
  [["signed-out", "ready", "installing", "ready"], null],
] as const)(
  "counts only amber and red rows in the header chip, on both tabs: %j",
  async (states, expected) => {
    const shell = await mountShell();
    const read = () => {
      const found = chip();
      return (
        found && { tone: found.dataset.tone, count: Number.parseInt(found.textContent ?? "", 10) }
      );
    };
    const needing = () =>
      dialog()?.querySelectorAll(
        '.readiness-row[data-tone="attention"], .readiness-row[data-tone="failure"]',
      ).length ?? 0;
    try {
      await press(",");
      await act(async () => watchStore.setState({ setup: tools([...states]) }));
      expect(read()).toEqual(expected);
      expect(needing()).toBe(expected?.count ?? 0);
      if (expected) {
        expect(chip()?.textContent).toBe(
          `${expected.count} ${expected.count === 1 ? "tool needs" : "tools need"} you`,
        );
        expect(chip()?.tagName).toBe("SPAN");
        expect(chip()?.getAttribute("role")).toBe("status");
      }
      await act(async () => tab("Models")?.click());
      expect(read()).toEqual(expected);
      if (expected) {
        expect(chip()?.tagName).toBe("BUTTON");
        await act(async () => chip()?.click());
        expect(section()?.dataset.settingsSection).toBe("general");
      }
      await act(async () => watchStore.setState({ setup: null }));
      expect(chip()).toBeNull();
      await close();
    } finally {
      await shell.cleanup();
    }
  },
);

it("leaves a row that waits on another row's sign-in out of the count, as the row itself shows", async () => {
  watchStore.setState({ setup: tools(["signed-out", "ready", "signed-out", "ready"]) });
  const shell = await mountShell();
  const row = (name: string) =>
    dialog()?.querySelector<HTMLElement>(`.readiness-row[aria-label="${name}"]`);
  try {
    await press(",");
    expect(chip()?.textContent).toBe("2 tools need you");
    await act(async () =>
      watchStore.setState({
        signinRequest: { gh: "req-gh" },
        signin: { gh: { tool: "gh", state: "waiting", requestId: "req-gh" } },
      }),
    );
    expect(row("Copilot")?.dataset.tone).toBe("waiting");
    expect(row("Copilot")?.querySelector(".readiness-line")?.textContent).toBe(
      "Waits for the gh sign-in below",
    );
    expect(row("gh")?.dataset.tone).toBe("attention");
    expect(chip()?.textContent).toBe("1 tool needs you");
    await close();
  } finally {
    await shell.cleanup();
  }
});

it("changes the theme from Appearance in the dialog, and the title bar has no Appearance control", async () => {
  localStorage.setItem("spi-code.appearance", "dark");
  const shell = await mountShell();
  try {
    expect(shell.container.querySelector("header")?.textContent).not.toContain("Appearance");
    expect(shell.container.querySelector("header select")).toBeNull();
    expect(shell.spi.setAppearance).toHaveBeenLastCalledWith("dark");
    await press(",");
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

describe("the Models tab", () => {
  const catalog = (): ModelCatalogResult => ({
    models: [
      { id: "auto", name: "Auto" },
      { id: "opus", name: "Claude Opus 5.6" },
      { id: "sonnet", name: "Claude Sonnet 5.6" },
      { id: "astra", name: "GPT-6.3 Astra" },
      { id: "neon", name: "Gemini 4 Neon", policy: { state: "disabled", reason: "not known" } },
      { id: "grok", name: "Grok 5", policy: { state: "unconfigured", reason: "not known" } },
    ],
  });
  const groups = () =>
    [...(section()?.querySelectorAll(".models-maker") ?? [])].map((maker) => [
      maker.querySelector("h3")?.textContent,
      [...maker.querySelectorAll(".models-row")].map((row) => [
        row.querySelector(".models-name")?.textContent,
        row.hasAttribute("data-off") ? "off" : "on",
      ]),
    ]);
  const control = (label: string) =>
    section()?.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  const select = () => section()?.querySelector<HTMLSelectElement>("#models-start");
  const starts = () => [...(select()?.options ?? [])].map(({ textContent }) => textContent);
  const showHidden = () =>
    section()?.querySelector<HTMLInputElement>(".models-show-hidden input") ?? null;
  const openModels = async () => {
    await press(",");
    await act(async () => tab("Models")?.click());
  };

  afterEach(() => {
    threadStore.setState({ catalog: null, catalogFailure: null, catalogAt: null });
    localStorage.removeItem(MODELS_STORAGE_KEY);
  });

  it("groups Copilot's models by maker with a star and a switch each, and names the ones the account can't use", async () => {
    const shell = await mountShell();
    try {
      await openModels();
      expect(section()?.querySelector("[role='status']")?.textContent).toBe(
        "Copilot's models are not read yet",
      );
      expect(select()?.disabled).toBe(true);
      expect(dialog()?.querySelector(".models-counts")).toBeNull();
      await act(async () => threadStore.setState({ catalog: catalog() }));
      expect(groups()).toEqual([
        [
          "Anthropic",
          [
            ["Claude Opus 5.6", "on"],
            ["Claude Sonnet 5.6", "on"],
          ],
        ],
        ["OpenAI", [["GPT-6.3 Astra", "on"]]],
      ]);
      expect(section()?.querySelector(".models-head-text p")?.textContent).toBe(
        "Switched-off models stay out of the model picker. Starred ones go first.",
      );
      expect(section()?.querySelector(".models-foot")?.textContent).toBe(
        "Gemini 4 Neon and Grok 5 aren't enabled for this account · GitHub settings ↗",
      );
      expect(section()?.textContent).not.toMatch(/Hidden|shown ·/);
      expect(showHidden()).toBeNull();
      expect(select()?.disabled).toBe(false);
      expect(starts()).toEqual([
        "Copilot Fusion",
        "Claude Opus 5.6",
        "Claude Sonnet 5.6",
        "GPT-6.3 Astra",
      ]);
      expect(control("Show Claude Opus 5.6 in the picker")?.getAttribute("role")).toBe("switch");
      await act(async () => control("Star Claude Opus 5.6")?.click());
      expect(control("Unstar Claude Opus 5.6")).toBeTruthy();
      await close();
    } finally {
      await shell.cleanup();
    }
  });

  it("dims a model switched off in place and keeps it until Settings opens again, giving its star back if switched on", async () => {
    localStorage.setItem(
      MODELS_STORAGE_KEY,
      JSON.stringify({ starred: ["opus"], hidden: [], start: "auto" }),
    );
    threadStore.setState({ catalog: catalog() });
    const shell = await mountShell();
    try {
      await openModels();
      const hide = control("Show Claude Opus 5.6 in the picker");
      hide?.focus();
      await act(async () => hide?.click());
      expect(groups()[0]).toEqual([
        "Anthropic",
        [
          ["Claude Opus 5.6", "off"],
          ["Claude Sonnet 5.6", "on"],
        ],
      ]);
      const show = control("Show Claude Opus 5.6 in the picker");
      expect(show?.getAttribute("aria-checked")).toBe("false");
      expect(document.activeElement).toBe(show);
      expect(control("Star and show Claude Opus 5.6")).toBeTruthy();
      expect(starts()).toEqual(["Copilot Fusion", "Claude Sonnet 5.6", "GPT-6.3 Astra"]);
      expect(showHidden()).toBeNull();
      await act(async () => show?.click());
      expect(control("Unstar Claude Opus 5.6")).toBeTruthy();
      await act(async () => control("Show Claude Opus 5.6 in the picker")?.click());
      await close();
      await press(",");
      expect(section()?.dataset.settingsSection).toBe("models");
      expect(groups()[0]).toEqual(["Anthropic", [["Claude Sonnet 5.6", "on"]]]);
      expect(showHidden()?.checked).toBe(false);
      await act(async () => showHidden()?.click());
      expect(groups()[0]).toEqual([
        "Anthropic",
        [
          ["Claude Opus 5.6", "off"],
          ["Claude Sonnet 5.6", "on"],
        ],
      ]);
      await close();
      await press(",");
      expect(showHidden()?.checked).toBe(false);
      expect(groups()[0]).toEqual(["Anthropic", [["Claude Sonnet 5.6", "on"]]]);
      await act(async () => showHidden()?.click());
      await act(async () => control("Star and show Claude Opus 5.6")?.click());
      expect(groups()[0]).toEqual([
        "Anthropic",
        [
          ["Claude Opus 5.6", "on"],
          ["Claude Sonnet 5.6", "on"],
        ],
      ]);
      expect(control("Unstar Claude Opus 5.6")).toBeTruthy();
      await close();
    } finally {
      await shell.cleanup();
    }
  });

  it("keeps the earlier list when a refresh fails, with the reason in its hover and Try again", async () => {
    const at = Date.now();
    threadStore.setState({
      catalog: catalog(),
      catalogAt: at,
      catalogFailure: "Copilot did not answer within 30 seconds.",
    });
    const shell = await mountShell();
    try {
      await openModels();
      const stale = section()?.querySelector<HTMLElement>(".models-stale");
      expect(stale?.querySelector("[role='status']")?.textContent).toBe(
        `Couldn't refresh Copilot's models. Showing the list from today, ${clockTime(at, { hint: false })}.`,
      );
      expect(stale?.title).toBe("Copilot did not answer within 30 seconds.");
      expect(groups()).toHaveLength(2);
      vi.mocked(shell.spi.postMessage).mockClear();
      await act(async () =>
        [...(stale?.querySelectorAll("button") ?? [])]
          .find((button) => button.textContent === "Try again")
          ?.click(),
      );
      expect(shell.spi.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: "models.list" }),
      );
      await close();
    } finally {
      await shell.cleanup();
    }
  });

  it("keeps the saved start-on model when no list could be read", async () => {
    localStorage.setItem(
      MODELS_STORAGE_KEY,
      JSON.stringify({ starred: [], hidden: [], start: "opus" }),
    );
    threadStore.setState({ catalogFailure: "Copilot did not answer." });
    const shell = await mountShell();
    try {
      await openModels();
      const empty = section()?.querySelector<HTMLElement>(".models-empty");
      expect(empty?.querySelector("strong")?.textContent).toBe("Couldn't read Copilot's models");
      expect(empty?.textContent).toContain(
        "Copilot didn't answer. Your favourites, hidden models and start-on model are kept.",
      );
      expect(empty?.title).toBe("Copilot did not answer.");
      expect(empty?.querySelector("button")?.textContent).toBe("Try again");
      expect(select()?.disabled).toBe(true);
      expect(select()?.value).toBe("opus");
      expect(section()?.querySelector(".models-maker")).toBeNull();
      await close();
    } finally {
      await shell.cleanup();
    }
  });

  it("waits for Copilot's set-up, with the chip and the card both leading to General", async () => {
    watchStore.setState({ setup: tools(["signed-out", "ready", "ready", "ready"]) });
    const shell = await mountShell();
    try {
      await openModels();
      expect(select()?.disabled).toBe(true);
      expect(starts()).toEqual(["Set up Copilot first"]);
      const empty = section()?.querySelector<HTMLElement>(".models-empty");
      expect(empty?.querySelector("strong")?.textContent).toBe("Copilot isn't set up yet");
      expect(chip()?.textContent).toBe("1 tool needs you");
      expect(chip()?.tagName).toBe("BUTTON");
      await act(async () =>
        [...(empty?.querySelectorAll("button") ?? [])]
          .find((button) => button.textContent === "Set up Copilot in General")
          ?.click(),
      );
      expect(section()?.dataset.settingsSection).toBe("general");
      await close();
    } finally {
      await shell.cleanup();
    }
  });
});
