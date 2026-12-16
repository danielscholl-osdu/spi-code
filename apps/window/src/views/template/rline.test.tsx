// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import {
  type EvidenceRoute,
  leaveEvidence,
  openSelection,
  parseRoute,
  setOpenSelection,
} from "../../app/navigation.js";
import { createSelectionStore } from "../../panels/selection.js";
import { createWatchStore } from "../../store/watch.js";
import { fixtureLoader, installSpi } from "../../test-utils/harness.js";
import { Forks } from "../today/Forks.js";
import Today from "../today/index.js";

const loadFixture = fixtureLoader(readFixture);
let harness: ReturnType<typeof installSpi>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.location.hash = "#today/template";
  setOpenSelection(null);
  harness = installSpi();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  harness.restore();
  setOpenSelection(null);
});

/** Storage's issue #67, which only the service page lists. */
const ISSUE = "storage|issue:Azure/osdu-spi-storage:67";
/** Storage's PR #58, its os-core-common upgrade, which its row on Yours names. */
const DRAWN = "storage|pr:Azure/osdu-spi-storage:58";

async function mountTemplate(body: ViewSnapshot) {
  const store = createWatchStore(vi.fn(), createSelectionStore({ postMessage: vi.fn() }));
  store.setState({ snapshot: { cursor: body.cursor, body } });
  await act(async () => root.render(<Today store={store} tab="template" />));
}

/** Shows Forks as Today would after the selection moved there. */
async function mountForks(body: ViewSnapshot) {
  await act(async () =>
    root.render(<Forks snapshot={body} fleet={body.briefing.today?.fleet} station={undefined} />),
  );
}

const PULL_58 = "https://github.com/Azure/osdu-spi-storage/pull/58";

async function expectForksRowAtDrawnPull(body: ViewSnapshot) {
  expect(window.location.hash).toBe("#today/forks");
  expect(openSelection()).toEqual({ kind: "fork", id: "storage" });
  const revealed: Element[] = [];
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (
    this: Element,
  ) {
    revealed.push(this);
  });
  await mountForks(body);
  scroll.mockRestore();
  const row = container.querySelector('tr[data-fork="storage"]');
  expect(row?.getAttribute("data-open")).toBe("true");
  const card = [...(row?.querySelectorAll(".row-card") ?? [])].find(
    (held) => held.querySelector(`.row-card-line [href="${PULL_58}"]`) !== null,
  );
  const trigger = card?.querySelector(".row-card-trigger");
  expect(trigger).not.toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(trigger?.getAttribute("aria-expanded")).toBe("true");
  expect(revealed).toEqual([trigger]);
}

it("opens a held selection for a storage issue at that issue on storage's PRs and issues tab", async () => {
  setOpenSelection({ kind: "rline", id: ISSUE });
  await mountTemplate(loadFixture("snapshot-1106.json"));
  expect(window.location.hash).toBe("#service/storage/issues/67");
  expect(openSelection()).toBeNull();
});

it("opens a held selection for a PR Forks draws at the Forks row, its card open", async () => {
  const body = loadFixture("snapshot-1106.json");
  setOpenSelection({ kind: "rline", id: DRAWN });
  await mountTemplate(body);
  await expectForksRowAtDrawnPull(body);
});

it("keeps focus on the routed PR's link when a sweep refreshes Forks", async () => {
  const body = loadFixture("snapshot-1106.json");
  setOpenSelection({ kind: "rline", id: DRAWN });
  await mountTemplate(body);
  await expectForksRowAtDrawnPull(body);
  const link = container.querySelector<HTMLElement>(
    `tr[data-fork="storage"] .row-card-line [href="${PULL_58}"]`,
  );
  link?.focus();
  expect(document.activeElement).toBe(link);
  await mountForks(loadFixture("snapshot-1106.json"));
  expect(document.activeElement).toBe(link);
  expect(link?.closest(".row-card")?.hasAttribute("data-shown")).toBe(true);
});

it.each([
  ["a PR Forks does not draw", "storage|pr:Azure/osdu-spi-storage:71", "#service/storage/pulls/71"],
  [
    "a line with no source",
    "storage|/briefing/repositories/rows/6/lines/2",
    "#service/storage/pulls",
  ],
  ["a repository the sweep does not list", "gone|issue:Azure/osdu-spi-gone:1", "#today/template"],
])("opens a held selection for %s without an error", async (_case, id, hash) => {
  setOpenSelection({ kind: "rline", id });
  await mountTemplate(loadFixture("snapshot-1106.json"));
  expect(window.location.hash).toBe(hash);
  expect(openSelection()).toBeNull();
});

it("keeps a held selection for osdu-spi-stack's issue on its Today tab with its id", async () => {
  const id = "osdu-spi-stack|issue:Azure/osdu-spi-stack:409";
  setOpenSelection({ kind: "rline", id });
  await mountTemplate(loadFixture("snapshot-1106.json"));
  expect(window.location.hash).toBe("#today/stack");
  expect(openSelection()).toEqual({ kind: "rline", id });
});

it.each([
  ["engineering-system", "osdu-spi-stack|issue:Azure/osdu-spi-stack:409", "#today/stack"],
  ["environment", "osdu-spi-stack|issue:Azure/osdu-spi-stack:409", "#today/stack"],
])(
  "keeps an old Evidence link from %s for %s on its Today tab with its id",
  async (from, id, hash) => {
    const route = parseRoute(`#evidence?from=${from}&open=${encodeURIComponent(`rline~${id}`)}`);
    leaveEvidence(route as EvidenceRoute);
    await mountTemplate(loadFixture("snapshot-1106.json"));
    expect(window.location.hash).toBe(hash);
    expect(openSelection()).toEqual({ kind: "rline", id });
  },
);

/** osdu-spi's release PR #263, which its own To do row holds on the 6 Nov sweep. */
const RELEASE = "osdu-spi|pr:Azure/osdu-spi:263";

it("opens an osdu-spi line on the Template tab at the row that holds it, focused", async () => {
  setOpenSelection({ kind: "rline", id: RELEASE });
  await mountTemplate(loadFixture("snapshot-1106.json"));
  expect(window.location.hash).toBe("#today/template");
  expect(openSelection()).toEqual({ kind: "item", id: "template-pr:263" });
  const row = container.querySelector(
    '.template-own .yours-row[data-line-id="waiting:template-pr:263"]',
  );
  expect(row?.hasAttribute("data-open")).toBe(true);
  expect(document.activeElement).toBe(row?.querySelector(".yours-what .row-card-trigger"));
});

it("opens an osdu-spi line a To do row holds at that row, focused", async () => {
  const body = loadFixture("snapshot-1106.json");
  const lines = body.briefing.lines ?? [];
  const template = lines.find(({ rollout }) => rollout);
  const [member] = template?.members ?? [];
  if (!template || !member) throw new Error("6 Nov has the rollout line");
  const url = "https://github.com/Azure/osdu-spi/pull/271";
  lines.push({
    ...structuredClone(template),
    id: "waiting:template-pr",
    rollout: undefined,
    members: [
      {
        ...structuredClone(member),
        id: "template-pr:271",
        ids: ["template-pr:271"],
        fork: "osdu-spi",
        home: "engineering",
        primary: { kind: "pr", label: "PR #271", url },
      },
    ],
  });
  delete lines.at(-1)?.rollout;
  setOpenSelection({ kind: "rline", id: "osdu-spi|pr:Azure/osdu-spi:271" });
  await mountTemplate(body);
  expect(openSelection()).toEqual({ kind: "item", id: "template-pr:271" });
  const row = container.querySelector('.template-own .yours-row[data-item-id="template-pr:271"]');
  expect(row?.closest("[data-section]")?.getAttribute("data-section")).toBe("waiting");
  expect(row?.hasAttribute("data-open")).toBe(true);
  expect(document.activeElement).toBe(row?.querySelector(".yours-what .row-card-trigger"));
  expect(container.querySelectorAll(".popover")).toHaveLength(0);
});

const viaEvidence = (id: string) =>
  leaveEvidence(
    parseRoute(
      `#evidence?from=engineering-system&open=${encodeURIComponent(`rline~${id}`)}`,
    ) as EvidenceRoute,
  );

it.each([
  ["a held selection", false, "osdu-spi|issue:Azure/osdu-spi:265"],
  ["an old Evidence link", true, "osdu-spi|issue:Azure/osdu-spi:265"],
  ["a held selection", false, "osdu-spi|issue:Azure/osdu-spi:9999"],
  ["an old Evidence link", true, "osdu-spi|issue:Azure/osdu-spi:9999"],
])(
  "opens %s for an osdu-spi object no row draws (%s) at the Template tab's top",
  async (_case, evidence, id) => {
    if (evidence) viaEvidence(id);
    else setOpenSelection({ kind: "rline", id });
    await mountTemplate(loadFixture("snapshot-1106.json"));
    expect(window.location.hash).toBe("#today/template");
    expect(openSelection()).toBeNull();
    expect(container.querySelector(".template-details")).toBeNull();
    expect(document.activeElement).toBe(document.body);
  },
);

/** Back from Evidence, by the URL a Repositories popover's Evidence link wrote. */
function leave(id: string) {
  const route = parseRoute(
    `#evidence?from=engineering-system&open=${encodeURIComponent(`rline~${id}`)}`,
  );
  expect(route).toMatchObject({ kind: "evidence", open: { kind: "rline", id } });
  leaveEvidence(route as EvidenceRoute);
}

it("opens the Evidence URL for a storage issue at that issue", async () => {
  leave(ISSUE);
  await mountTemplate(loadFixture("snapshot-1106.json"));
  expect(window.location.hash).toBe("#service/storage/issues/67");
});

it("opens the Evidence URL for a PR Forks draws at the Forks row, its card open", async () => {
  const body = loadFixture("snapshot-1106.json");
  leave(DRAWN);
  await mountTemplate(body);
  await expectForksRowAtDrawnPull(body);
});

it("focuses the routed row when it no longer draws the PR", async () => {
  const body = loadFixture("snapshot-1106.json");
  setOpenSelection({ kind: "rline", id: DRAWN });
  await mountTemplate(body);
  const moved = structuredClone(body);
  for (const line of moved.briefing.lines ?? [])
    for (const member of line.members)
      if (member.primary?.url === PULL_58)
        member.primary = { ...member.primary, url: `${PULL_58}0` };
  await mountForks(moved);
  expect(container.querySelector(`[href="${PULL_58}"]`)).toBeNull();
  expect(document.activeElement).toBe(
    container.querySelector('tr[data-fork="storage"] .today-fork-name'),
  );
  expect(container.querySelector('tr[data-fork="storage"]')?.getAttribute("data-open")).toBe(
    "true",
  );
});

it("keeps focus on a card's link when a sweep moves its fork to another group", async () => {
  const fork = "indexer-queue";
  const group = () =>
    container.querySelector(`tr[data-fork="${fork}"]`)?.closest("tbody")?.dataset.forkGroup;
  await mountForks(loadFixture("snapshot-1106.json"));
  const before = group();
  const link = container.querySelector<HTMLElement>(
    `tr[data-fork="${fork}"] [data-column="release"] .row-card-line a[href]`,
  );
  const href = link?.getAttribute("href");
  expect(href).toBeTruthy();
  container
    .querySelector<HTMLElement>(`tr[data-fork="${fork}"] [data-column="release"] .row-card-trigger`)
    ?.focus();
  link?.focus();
  expect(document.activeElement).toBe(link);
  const next = loadFixture("snapshot-1106.json");
  const forks = next.briefing.today?.fleet?.forks;
  if (!forks?.yours.includes(fork)) throw new Error("6 Nov has indexer-queue on Yours");
  forks.yours = forks.yours.filter((name) => name !== fork);
  forks.rest.forks = [...forks.rest.forks, fork];
  await mountForks(next);
  expect(group()).not.toBe(before);
  const moved = container.querySelector(
    `tr[data-fork="${fork}"] [data-column="release"] .row-card-line a[href="${href}"]`,
  );
  expect(moved).not.toBeNull();
  expect(document.activeElement).toBe(moved);
  expect(moved?.closest(".row-card")?.hasAttribute("data-shown")).toBe(true);
});
