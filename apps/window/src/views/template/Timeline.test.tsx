// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { installSpi } from "../../test-utils/harness.js";
import { STATE_NAMES, type StateName, stateProjection } from "./states.test-helper.js";
import { Timeline } from "./Timeline.js";

let harness: ReturnType<typeof installSpi>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  harness = installSpi({ openExternal: async () => true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  harness.restore();
});

type Data = ReturnType<typeof stateProjection>["timeline"];

async function draw(name: StateName, change?: (timeline: Data) => void) {
  const { timeline } = stateProjection(name);
  change?.(timeline);
  await act(async () => root.render(<Timeline timeline={timeline} />));
  return timeline;
}

const all = <T extends Element = HTMLElement>(selector: string, scope: ParentNode = container) => [
  ...scope.querySelectorAll<T>(selector),
];
const text = (selector: string, scope: ParentNode = container) =>
  all(selector, scope).map(({ textContent }) => textContent);
const groups = () =>
  all(".tl-node").map((node) =>
    all("button.tl-group", node).map((pill) => `${pill.dataset.tone}:${pill.textContent}`),
  );

it.each(STATE_NAMES)("draws %s oldest first, a node for each of core's", async (name) => {
  const { nodes } = await draw(name);
  expect(all(".tl-node").map(({ dataset }) => dataset.kind)).toEqual(nodes.map(({ kind }) => kind));
  expect(all(".tl-node").map((node) => all("button.tl-group", node).length)).toEqual(
    nodes.map(({ groups }) => groups.length),
  );
  expect(all(".tl-item")).toHaveLength(nodes.reduce((n, { items }) => n + items.length, 0));
});

it("labels a commit by its SHA, a release by its tag and latest by its word", async () => {
  await draw("today");
  expect(text(".tl-label")).toEqual(["58ac171", "v2.0.0", "6c968fc", "latest"]);
  expect(all(".tl-dot").map((dot) => dot.getAttribute("aria-label")?.split(":")[0])).toEqual([
    "Commit 58ac171",
    "Release v2.0.0",
    "Commit 6c968fc",
    "Latest",
  ]);
  expect(container.querySelector('[data-kind="release"] .tl-dot svg')).not.toBeNull();
  expect(container.querySelector('[data-kind="latest"] .tl-dot-tag')).toBeNull();
});

it("badges latest with its tag once latest is a release", async () => {
  await draw("released");
  expect(text('[data-kind="latest"] .tl-label')).toEqual(["latest · v2.1.0"]);
  expect(container.querySelector('[data-kind="latest"] .tl-dot-tag svg')).not.toBeNull();
  expect(
    container.querySelector('[data-kind="latest"] .tl-dot')?.getAttribute("aria-label"),
  ).toMatch(/^Latest, release v2\.1\.0: /);
});

it("stacks each node's groups in their tone, with core's words", async () => {
  await draw("today");
  expect(groups()).toEqual([["behind:1 fork"], [], [], ["current:16 forks"]]);
  await draw("later");
  expect(groups()).toEqual([["behind:17 forks"], []]);
  await draw("broke");
  expect(groups()).toEqual([
    ["failed:1 sync failed", "behind:1 behind"],
    ["current:12 forks", "verifying:1 verifying", "failed:1 CI failed"],
  ]);
});

it("lists a group's forks one a line, each with its commit and its link pill", async () => {
  const { nodes } = await draw("today");
  const [behind] = all("button.tl-group");
  const card = behind?.nextElementSibling;
  expect(card?.matches(".tl-card")).toBe(true);
  expect(behind?.getAttribute("aria-label")).toBe("1 fork, behind: indexer-queue 58ac171");
  const lines = all(".tl-fork", card ?? container);
  expect(lines).toHaveLength(1);
  expect(lines[0]?.querySelector(".tl-fork-name")?.textContent).toBe("indexer-queue");
  expect(lines[0]?.querySelector("code")?.textContent).toBe("58ac171");
  expect(lines[0]?.querySelector("i")?.getAttribute("data-tone")).toBe("behind");
  const pill = lines[0]?.querySelector("a.kit-link");
  expect(pill?.getAttribute("data-kind")).toBe("pr");
  expect(pill?.textContent).toContain("PR #114");
  const current = nodes.at(-1)?.groups[0]?.forks ?? [];
  const latest = all("button.tl-group").at(-1)?.nextElementSibling;
  expect(text(".tl-fork-name", latest ?? container)).toEqual(current.map(({ service }) => service));
  expect(all(".tl-fork a", latest ?? container)).toHaveLength(0);
});

it("lists a node's changes on its marker, each PR as the app's link pill", async () => {
  const { nodes } = await draw("today");
  const release = container.querySelector('[data-kind="release"] .tl-card');
  const items = nodes[1]?.items ?? [];
  expect(text(".tl-item-title", release ?? container)).toEqual(items.map(({ title }) => title));
  expect(
    all<HTMLAnchorElement>("a.kit-link", release ?? container).map((link) => link.href),
  ).toEqual(items.flatMap(({ pr }) => (pr ? [pr.url] : [])));
  expect(all("a.kit-link", release ?? container).every((link) => link.dataset.kind === "pr")).toBe(
    true,
  );
  expect(text(".tl-item-tag", release ?? container)).toEqual(
    items.flatMap(({ tag }) => (tag ? [tag] : [])),
  );
});

it("shows a change with no PR by its short SHA", async () => {
  await draw("today", ({ nodes }) => {
    const item = nodes[0]?.items[0];
    if (!item) throw new Error("today's oldest node holds a change");
    delete item.pr;
    item.sha = "58ac1710000000000000000000000000000000aa";
  });
  const first = container.querySelector(".tl-node .tl-item");
  expect(first?.querySelector("code")?.textContent).toBe("58ac171");
  expect(first?.querySelector("a")).toBeNull();
});

it("draws a fold as its pill, its label a hover title", async () => {
  await draw("today", ({ nodes }) => {
    nodes.unshift({ kind: "fold", label: "6 older commits", items: [], groups: [] });
  });
  const fold = container.querySelector('[data-kind="fold"]');
  expect(fold?.querySelector(".tl-label")?.textContent).toBe("");
  const dot = fold?.querySelector(".tl-dot");
  expect(dot?.textContent).toBe("···");
  expect(dot?.getAttribute("title")).toBe("6 older commits");
  expect(dot?.getAttribute("aria-label")).toBe("6 older commits");
  expect(fold?.querySelector(".tl-card")).toBeNull();
});

it("counts forks not read off the line, with each one's reason", async () => {
  await draw("today");
  expect(container.querySelector(".tl-notread")).toBeNull();
  await draw("broke");
  const pill = container.querySelector(".tl-notread button.tl-group");
  expect(pill?.textContent).toBe("1 not read");
  expect(pill?.getAttribute("data-tone")).toBe("not-read");
  expect(pill?.getAttribute("aria-label")).toBe("1 not read: register, marker not read");
  expect(pill?.closest(".tl-line")).toBeNull();
  expect(text(".tl-notread .tl-fork-name")).toEqual(["register"]);
  expect(text(".tl-notread .tl-fork-reason")).toEqual(["marker not read"]);
});

it("keys the legend to what the line holds", async () => {
  await draw("today");
  expect(text(".tl-legend li")).toEqual(["commit", "release", "behind"]);
  await draw("released");
  expect(text(".tl-legend li")).toEqual(["commit", "release"]);
  await draw("broke");
  expect(text(".tl-legend li")).toEqual([
    "commit",
    "release",
    "behind",
    "verifying",
    "failed",
    "not read",
  ]);
});

it("opens every hover from a button a key can reach, named for a screen reader", async () => {
  await draw("broke");
  const triggers = all(".tl-hover > :first-child");
  expect(triggers.length).toBeGreaterThan(0);
  for (const trigger of triggers) {
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.getAttribute("aria-label")).toBeTruthy();
    const card = trigger.nextElementSibling;
    if (card) expect(trigger.parentElement?.contains(card)).toBe(true);
  }
});
