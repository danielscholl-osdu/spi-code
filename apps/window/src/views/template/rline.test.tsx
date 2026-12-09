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
  const pull = container.querySelector(`[data-open-fork="storage"] [href="${PULL_58}"]`);
  expect(pull).not.toBeNull();
  expect(document.activeElement).toBe(pull);
  expect(revealed).toEqual([pull]);
}

it("opens a held selection for a storage issue at that issue on storage's PRs and issues tab", async () => {
  setOpenSelection({ kind: "rline", id: ISSUE });
  await mountTemplate(loadFixture("snapshot-1106.json"));
  expect(window.location.hash).toBe("#service/storage/issues/67");
  expect(openSelection()).toBeNull();
});

it("opens a held selection for a PR Forks draws at the Forks row, expanded", async () => {
  const body = loadFixture("snapshot-1106.json");
  setOpenSelection({ kind: "rline", id: DRAWN });
  await mountTemplate(body);
  await expectForksRowAtDrawnPull(body);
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

it.each([
  ["osdu-spi's issue", "osdu-spi|issue:Azure/osdu-spi:265", "#today/template"],
  ["osdu-spi-stack's issue", "osdu-spi-stack|issue:Azure/osdu-spi-stack:409", "#today/stack"],
])("keeps a held selection for %s on its Today tab with its id", async (_case, id, hash) => {
  setOpenSelection({ kind: "rline", id });
  await mountTemplate(loadFixture("snapshot-1106.json"));
  expect(window.location.hash).toBe(hash);
  expect(parseRoute(window.location.hash)).toEqual(parseRoute(hash));
  expect(openSelection()).toEqual({ kind: "rline", id });
});

it.each([
  ["engineering-system", "osdu-spi|issue:Azure/osdu-spi:265", "#today/template"],
  ["engineering-system", "osdu-spi-stack|issue:Azure/osdu-spi-stack:409", "#today/stack"],
  ["environment", "osdu-spi-stack|issue:Azure/osdu-spi-stack:409", "#today/stack"],
  ["template", "osdu-spi|pr:Azure/osdu-spi:271", "#today/template"],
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

it("opens the Evidence URL for a PR Forks draws at the Forks row, expanded", async () => {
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
    container.querySelector('tr[data-fork="storage"] .forks-toggle'),
  );
});
