// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installSpi } from "../../test-utils/harness.js";
import { RepositoryMenu } from "./RepositoryMenu.js";

let container: HTMLElement;
let root: Root;
let spi: ReturnType<typeof installSpi>;

beforeEach(() => {
  spi = installSpi();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  spi.restore();
});

const render = (node: ReactNode) => act(async () => root.render(node));
const trigger = () => container.querySelector<HTMLButtonElement>("button");
const menu = () => document.querySelector<HTMLElement>("[data-repository-menu]");
const items = () => [...(menu()?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
const key = (target: Element | null, key: string) =>
  act(async () => {
    target?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });

it("is plain text with no menu while the repository is not known", async () => {
  await render(<RepositoryMenu name="osdu-spi-stack" repo={undefined} />);
  expect(container.textContent).toBe("osdu-spi-stack");
  expect(trigger()).toBeNull();
  expect(container.querySelector("[aria-haspopup]")).toBeNull();
  expect(container.innerHTML).not.toContain("github.com");
});

it("opens a menu the keyboard can walk, open, and close back to the name", async () => {
  const upstream = "https://community.opengroup.org/osdu/platform/system/search-service";
  await render(<RepositoryMenu name="search" repo="Azure/osdu-spi-search" upstream={upstream} />);
  const name = trigger();
  expect(name?.textContent).toBe("search");
  expect(name?.getAttribute("aria-haspopup")).toBe("menu");
  expect(name?.getAttribute("aria-expanded")).toBe("false");

  await act(async () => name?.click());
  expect(name?.getAttribute("aria-expanded")).toBe("true");
  expect(menu()?.getAttribute("role")).toBe("menu");
  expect(menu()?.querySelector(".repo-menu-head")?.textContent).toBe("Azure/osdu-spi-search");
  expect(items().map((item) => item.textContent)).toEqual([
    "CodeCtrl+Shift+G",
    "Pull requests",
    "Issues",
    "Actions",
    "Security",
    "search-service on GitLab",
    "Copy clone URL",
  ]);
  expect(items()[0]?.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+G");

  await key(menu(), "ArrowDown");
  const from = items().indexOf(document.activeElement as HTMLElement);
  expect(from).toBeGreaterThanOrEqual(0);
  expect(from).toBeLessThan(4);
  await key(document.activeElement, "ArrowDown");
  expect(document.activeElement).toBe(items()[from + 1]);
  const page = ["", "/pulls", "/issues", "/actions", "/security"][from + 1];
  await key(document.activeElement, "Enter");
  expect(spi.spi.openExternal).toHaveBeenCalledWith(
    `https://github.com/Azure/osdu-spi-search${page}`,
  );
  expect(menu()).toBeNull();
  expect(document.activeElement).toBe(name);

  await act(async () => name?.click());
  await key(menu(), "ArrowDown");
  await key(document.activeElement, "Escape");
  expect(menu()).toBeNull();
  expect(name?.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(name);
});

it("copies the clone URL through the host, not the renderer's clipboard", async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const writeClipboard = vi.fn(async (_text: string) => true);
  window.spi.writeClipboard = writeClipboard;
  try {
    await render(<RepositoryMenu name="osdu-spi" repo="Azure/osdu-spi" />);
    await act(async () => trigger()?.click());
    expect(items().map((item) => item.textContent)).not.toContain("on GitLab");
    await act(async () => items().at(-1)?.click());
    expect(writeClipboard).toHaveBeenCalledExactlyOnceWith("https://github.com/Azure/osdu-spi.git");
    expect(writeText).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
