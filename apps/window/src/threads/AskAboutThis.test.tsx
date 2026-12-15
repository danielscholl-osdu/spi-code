// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { AskAboutThis } from "./AskAboutThis.js";
import type { ThreadSummary } from "./store.js";

const cleanups: (() => Promise<void>)[] = [];

async function mount(content: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(content));
  cleanups.push(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  return container;
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const target = { subject: "row", label: "Row", scope: "partition" };
const owner: ThreadSummary = {
  id: "owner",
  thread: { scope: "partition", title: "Owner" },
  status: "Open",
  sequence: 1,
  updatedAt: 1,
  activeAt: 1,
  settledAt: null,
  unread: false,
};

it("draws the Copilot mark when Ask about this starts a draft", async () => {
  const draft = await mount(<AskAboutThis ask={{ target }} />);
  expect(draft.textContent).toBe("Ask");
  expect(draft.querySelector("button")?.title).toBe("Ask Copilot about this");
  expect(draft.querySelector('.ask-about-mark [data-octicon="copilot"]')).not.toBeNull();
});

it("keeps the owner thread's mark when Ask about this opens it", async () => {
  const owned = await mount(<AskAboutThis ask={{ target, owner }} />);
  expect(owned.querySelector(".ask-about--owned")).not.toBeNull();
  expect(owned.querySelector("[data-octicon]")).toBeNull();
  expect(owned.querySelector(".ask-about-mark")?.textContent).toBe("✦");
});
