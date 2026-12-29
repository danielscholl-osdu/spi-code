// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { expect, it, vi } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { setOpenSelection } from "../../app/navigation.js";
import { rolloutState } from "../../rollout/states.test-helper.js";
import { threadStore } from "../../threads/store.js";
import { dayClock } from "../../time.js";
import type { Todo } from "./projection.js";
import { stateProjection, withState } from "./states.test-helper.js";
import { templateTab } from "./tab.test-helper.js";

const tab = templateTab(readFixture);
const card = () => tab.container.querySelector<HTMLElement>(".template-next");
const rows = () => tab.all("tr.todo-row:not(.todo-row--member)");
const SHA = "7d269b57e9b114711a7de9d0052b5ae4fd261e97";
const cells = (row: Element) => [...row.children].map(({ textContent }) => textContent);

it("heads the card Next move, with one table of To do, Version, Link and Status", async () => {
  await tab.inState("today");
  expect(card()?.getAttribute("aria-label")).toBe("Next move");
  expect(card()?.querySelector("h2")?.textContent).toBe("Next move");
  expect(tab.text(".template-next thead th")).toEqual(["To do", "Version", "Link", "Status"]);
  expect(rows().map(cells)).toEqual([
    ["Review indexer-queue", "58ac171", "PR #114↗", "review required · checks passed · 6 days"],
    ["osdu-spi", "release 2.1.0", "PR #309↗", "open 15 days"],
  ]);
});

it("keeps core's urgent order: failed, not read, behind, verifying, then the release PR", async () => {
  await tab.inState("broke");
  expect(rows().map(({ dataset }) => dataset.tone)).toEqual([
    "failed",
    "failed",
    "not-read",
    "behind",
    "verifying",
    "release",
  ]);
  expect(tab.text(".todo-status")).toEqual([
    "CI failed on main · 3 hours",
    "sync failed · 1 day",
    "not read",
    `no PR · opens ${dayClock("2026-12-16T08:00:00.000Z")}`,
    "CI running · 20\u00a0min",
    "open 1 day",
  ]);
  expect(tab.all(".todo-status").map(({ dataset }) => dataset.tone)).toEqual([
    "failed",
    "failed",
    "warn",
    "warn",
    "verifying",
    "quiet",
  ]);
});

it("marks a row by its tone, and the release PR by the tag icon", async () => {
  await tab.inState("broke");
  const marks = rows().map((row) => row.querySelector<HTMLElement>(".todo-mark"));
  expect(marks.map((mark) => mark?.dataset.tone)).toEqual([
    "failed",
    "failed",
    "not-read",
    "behind",
    "verifying",
    "release",
  ]);
  expect(marks.map((mark) => !!mark?.querySelector("svg"))).toEqual([
    false,
    false,
    false,
    false,
    false,
    true,
  ]);
});

it("links out with the app's link pill by kind, and nothing else", async () => {
  await tab.inState("broke");
  const links = tab.all<HTMLAnchorElement>(".template-next .todo-link a");
  expect(links.map((link) => [link.dataset.kind ?? "gap", link.textContent])).toEqual([
    ["run", "CI run↗"],
    ["run", "Sync Template run↗"],
    ["gap", ""],
    ["run", "CI run↗"],
    ["pr", "PR #319↗"],
  ]);
  expect(links.every((link) => link.matches(".kit-link") || link.matches(".today-gap"))).toBe(true);
});

it("gives a row not read the Evidence affordance in place of a link", async () => {
  await tab.inState("broke");
  const gap = rows()[2]?.querySelector<HTMLAnchorElement>("a.today-gap");
  expect(gap?.getAttribute("aria-label")).toContain("register's template position");
  expect(gap?.getAttribute("href")).toMatch(/^#evidence/);
});

it("leads each row with its move, merge before review, and approved in green", async () => {
  await tab.inState("later");
  expect(rows().map(cells)).toEqual([
    ["Merge 2 forks ›", "v2.1.0", "2 PRs", "approved · checks passed · 4 hours"],
    ["Review 15 forks ›", "v2.1.0", "15 PRs", "review required · checks passed · 4 hours"],
    ["osdu-spi", "release 2.2.0", "PR #319↗", "open 4 hours"],
  ]);
  expect(tab.text(".todo-verb")).toEqual(["Merge", "Review"]);
  expect(
    tab.all(".todo-lead").map(({ dataset, textContent }) => [dataset.tone, textContent]),
  ).toEqual([
    ["ok", "approved"],
    ["plain", "review required"],
  ]);
});

it("keeps a hold only some forks have off the status, in the hover and on their own lines", async () => {
  await tab.inState("later");
  const [merge] = stateProjection("later").todo.rows;
  const status = rows()[0]?.querySelector<HTMLElement>(".todo-status");
  expect(status?.textContent).not.toContain("mergeability");
  expect(rows()[0]?.title).toBe(merge?.hover);
  expect(rows()[0]?.querySelector(".todo-status time")?.getAttribute("title")).toBeTruthy();
  await act(async () => rows()[0]?.querySelector<HTMLButtonElement>("button.todo-group")?.click());
  expect(
    tab.all(".todo-row--member").map((row) => row.querySelector(".todo-status")?.textContent),
  ).toEqual(merge?.members?.map(({ note }) => note));
});

it("opens a group row to its members, each with its commit and its PR", async () => {
  await tab.inState("later");
  const group = stateProjection("later").todo.rows[1];
  const toggle = rows()[1]?.querySelector<HTMLButtonElement>("button.todo-group");
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  expect(tab.all(".todo-row--member")).toHaveLength(0);
  await act(async () => toggle?.click());
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  const members = tab.all(".todo-row--member");
  expect(members.map(({ dataset }) => dataset.member)).toEqual(
    group?.members?.map(({ service }) => service),
  );
  expect(members.map((row) => row.querySelector("code")?.textContent)).toEqual(
    group?.members?.map(({ version }) => version),
  );
  expect(members.map((row) => row.querySelector<HTMLAnchorElement>("a.kit-link")?.href)).toEqual(
    group?.members?.map(({ link }) => link?.url),
  );
  expect(members[0]?.previousElementSibling).toBe(rows()[1]);
  await act(async () => toggle?.click());
  expect(tab.all(".todo-row--member")).toHaveLength(0);
});

type Rows = Todo["rows"];
const keyed = (rows: Rows): Rows =>
  rows.map((row) => (row.kind === "group" ? { ...row, key: `${row.verb}` } : row));
const running = (row: Rows[number]): Rows[number] => ({
  ...row,
  key: `${row.key}, running`,
  status: "review required · checks running",
});
/** The Review group again above itself, its checks running. */
const withRunning = (rows: Rows) =>
  keyed(rows).flatMap((row, at) => (at === 1 ? [running(row), row] : row));
const unkeyed = (rows: Rows) => withRunning(rows).map(({ key: _, ...row }) => row);
const fewer = ({ members = [], ...row }: Rows[number]): Rows[number] => ({
  ...row,
  name: `${members.length - 1} forks`,
  status: `${row.status} · behind main`,
  members: members.slice(1),
});

it.each<[string, (rows: Rows) => Rows, number, (rows: Rows) => Rows, number | null]>([
  ["closes when its group goes", keyed, 0, (rows) => keyed(rows).slice(1), null],
  ["follows its group when the row above goes", keyed, 1, (rows) => keyed(rows).slice(1), 0],
  ["stays when its move gains a second group", keyed, 1, withRunning, 2],
  [
    "closes when its move has only a group with other words",
    keyed,
    1,
    (rows) => keyed(rows).map((row, at) => (at === 1 ? running(row) : row)),
    null,
  ],
  [
    "stays when its move's other group and its own first fork go",
    withRunning,
    2,
    (rows) => keyed(rows).map((row, at) => (at === 1 ? fewer(row) : row)),
    1,
  ],
  [
    "of a snapshot stored without keys follows its group",
    unkeyed,
    2,
    (rows) => unkeyed(rows).slice(1),
    1,
  ],
])("an opened group %s", async (_, start, opened, next, stays) => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  await tab.inState("later", (projection) => {
    if (projection.todo) projection.todo.rows = start(projection.todo.rows);
  });
  await act(async () =>
    rows()[opened]?.querySelector<HTMLButtonElement>("button.todo-group")?.click(),
  );
  expect(tab.all(".todo-row--member").length).toBeGreaterThan(0);
  await tab.inState("later", (projection) => {
    if (projection.todo) projection.todo.rows = next(projection.todo.rows);
  });
  const first = tab.all(".todo-row--member")[0]?.previousElementSibling;
  expect(first ?? null).toBe(stays === null ? null : rows()[stays]);
  expect(errors).not.toHaveBeenCalled();
  errors.mockRestore();
});

it("says what is left when no row is open, with its one link", async () => {
  await tab.inState("released");
  expect(card()?.querySelector("table")).toBeNull();
  expect(card()?.querySelector(".todo-idle h3")?.textContent).toBe("Release the forks");
  expect(card()?.querySelector(".todo-idle p")?.textContent).toBe(
    "17 of 17 on v2.1.0 · 0 of 17 released",
  );
  const link = card()?.querySelector<HTMLAnchorElement>(".todo-idle a.kit-link");
  expect(link?.textContent).toBe("Fleet Release↗");
  expect(link?.href).toBe("https://github.com/Azure/osdu-spi/actions/workflows/fleet-release.yml");
});

it("keeps the rollout's link when core holds no row, and draws no card with nothing to say", async () => {
  await tab.inState("later", (projection) => {
    projection.todo = { rows: [] };
  });
  expect(tab.text(".template-next .template-thread-link")).toEqual(["Rollout 7d269b5 ›"]);
  expect(card()?.querySelector("table")).toBeNull();
  await tab.inState("later", (projection) => {
    Reflect.deleteProperty(projection, "todo");
  });
  expect(tab.text(".template-next .template-thread-link")).toEqual(["Rollout 7d269b5 ›"]);
  await tab.inState("later", (projection) => {
    projection.todo = { rows: [] };
    delete projection.target;
  });
  expect(card()).toBeNull();
  expect(tab.container.querySelector(".template-timeline")).not.toBeNull();
});

it("drops the rollout's link once every fork is current, and the card with it when nothing is left", async () => {
  await tab.inState("released");
  expect(tab.text(".template-next .template-thread-link")).toEqual([]);
  await tab.inState("released", (projection) => {
    projection.todo = { rows: [] };
  });
  expect(card()).toBeNull();
});

it("draws no Next sync chip, and puts Ask about this last in the header", async () => {
  await tab.inState("today");
  expect(card()?.querySelector(".template-sync")).toBeNull();
  expect(card()?.textContent).not.toContain("Next sync");
  const acts = [...(card()?.querySelector(".template-card-acts")?.children ?? [])];
  expect(acts.map((element) => element.className)).toEqual([
    "template-thread-link",
    expect.stringContaining("ask-about"),
  ]);
});

it.each(["today", "after", "released", "later", "broke"] as const)(
  "holds no button on %s but Ask about this, the rollout's links and a group's own toggle",
  async (name) => {
    await tab.inState(name);
    const buttons = tab.all("button", card() ?? tab.container);
    expect(card()?.querySelectorAll(".template-card-acts .ask-about")).toHaveLength(1);
    const current = name === "after" || name === "released";
    expect(tab.text(".template-next .template-thread-link")).toEqual(
      current ? [] : ["Rollout 7d269b5 ›"],
    );
    expect(
      buttons.every((button) =>
        button.matches(".ask-about, .template-thread-link, .todo-rollout, .todo-group"),
      ),
    ).toBe(true);
  },
);

it("asks about the Template place, an id the host can pack", async () => {
  await tab.inState("today");
  const ask = card()?.querySelector<HTMLButtonElement>(".template-card-acts .ask-about");
  act(() => ask?.click());
  expect(threadStore.getState().draft).toMatchObject({
    scope: "template",
    subject: { id: "place:engineering-system", label: "Next move" },
  });
});

it("opens the rollout's thread from the card's link and from a forks-behind row", async () => {
  const opened = vi.spyOn(threadStore.getState(), "openRollout").mockImplementation(() => {});
  try {
    await tab.inState("later");
    await act(async () =>
      card()?.querySelector<HTMLButtonElement>(".template-thread-link")?.click(),
    );
    await act(async () => rows()[1]?.querySelector<HTMLButtonElement>(".todo-rollout")?.click());
    expect(opened.mock.calls.map(([sha]) => sha)).toEqual([SHA, SHA]);
    expect(tab.all(".todo-row--member")).toHaveLength(0);
  } finally {
    opened.mockRestore();
  }
});

it("opens the Rollout page from both links once the sweep carries one", async () => {
  const opened = vi.spyOn(threadStore.getState(), "openRollout");
  const body = withState(tab.sweep(), "later");
  body.rolloutPage = rolloutState("Failed").page;
  await tab.mount(body);
  expect(tab.text(".template-next .template-thread-link")).toEqual(["Rollout 7a3166a ›"]);
  for (const link of [".template-thread-link", ".todo-rollout"]) {
    window.location.hash = "#today/template";
    await act(async () => card()?.querySelector<HTMLButtonElement>(link)?.click());
    expect(window.location.hash, link).toBe("#rollout");
  }
  expect(opened).not.toHaveBeenCalled();
  opened.mockRestore();
});

it("marks the card for the rollout's selection, and opens no popover", async () => {
  await tab.inState("today");
  expect(card()?.hasAttribute("data-selected")).toBe(false);
  await act(async () => setOpenSelection({ kind: "item", id: "rollout" }));
  expect(card()?.hasAttribute("data-selected")).toBe(true);
  expect(tab.container.querySelectorAll(".popover")).toHaveLength(0);
});

it("offers Plan rollout and says Not rolled out while the host reads no phase sent", async () => {
  const unsent = {
    threads: {},
    commit: { sha: SHA, sent: false, started: false, rolledOut: false },
  };
  try {
    await tab.inState("today");
    await act(async () => threadStore.setState({ phaseRows: unsent }));
    expect(tab.text(".template-next .template-thread-link")).toEqual(["Plan rollout ›"]);
    const state = tab.container.querySelector<HTMLElement>(".template-state");
    expect(state?.dataset.state).toBe("not-rolled-out");
    expect(state?.querySelector(".template-state-word")?.textContent).toBe("Not rolled out");
    expect(state?.querySelector(".template-state-card")).toBeNull();
    const carried = { ...unsent, commit: { ...unsent.commit, rolledOut: true } };
    await act(async () => threadStore.setState({ phaseRows: carried }));
    expect(tab.text(".template-next .template-thread-link")).toEqual(["Plan rollout ›"]);
    expect(tab.container.querySelector(".template-state-word")?.textContent).toBe("Rolling out");
    const sending = {
      ...unsent,
      commit: { sha: SHA, sent: true, started: true, rolledOut: false },
    };
    await act(async () => threadStore.setState({ phaseRows: sending }));
    expect(tab.container.querySelector(".template-state-word")?.textContent).toBe("Rolling out");
    const ended = { ...unsent, commit: { sha: SHA, sent: false, started: true, rolledOut: false } };
    await act(async () => threadStore.setState({ phaseRows: ended }));
    expect(tab.text(".template-next .template-thread-link")).toEqual(["Plan rollout ›"]);
    expect(tab.container.querySelector(".template-state-word")?.textContent).toBe("Rolling out");
    const sent = { ...unsent, commit: { sha: SHA, sent: true, started: true, rolledOut: true } };
    await act(async () => threadStore.setState({ phaseRows: sent }));
    expect(tab.text(".template-next .template-thread-link")).toEqual(["Rollout 7d269b5 ›"]);
  } finally {
    await act(async () => threadStore.setState({ phaseRows: undefined }));
  }
});
