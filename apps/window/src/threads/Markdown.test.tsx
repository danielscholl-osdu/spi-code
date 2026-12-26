// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stubActEnvironment } from "../test-utils/harness.js";
import { Markdown } from "./Markdown.js";
import { GROUPED_ANSWER, STATUS_ANSWER } from "./template-answers.test-helper.js";

let root: Root;
let host: HTMLDivElement;
let restoreAct: () => void;

beforeEach(() => {
  restoreAct = stubActEnvironment();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreAct();
});

function render(text: string, onOpenLink?: (url: string) => void) {
  act(() => root.render(<Markdown text={text} {...(onOpenLink ? { onOpenLink } : {})} />));
}

const tables = () =>
  [...host.querySelectorAll("table")].map((table) =>
    [...table.querySelectorAll("tr")].map((tr) =>
      [...tr.querySelectorAll("th, td")].map((cell) => cell.textContent),
    ),
  );
const paragraphs = () => [...host.querySelectorAll(".thread-md > p")].map((p) => p.textContent);

it("renders the Template thread's status answer as one 17-row table", () => {
  const onOpenLink = vi.fn();
  render(STATUS_ANSWER, onOpenLink);
  const [table] = tables();
  expect(table?.[0]).toEqual(["Service", "PR", "Status"]);
  expect(table?.slice(1).map((row) => row.slice(0, 2))).toEqual([
    ["Partition", "#273 ↗"],
    ["Entitlements", "#191 ↗"],
    ["Legal", "#115 ↗"],
    ["Schema", "#130 ↗"],
    ["File", "#142 ↗"],
    ["Storage", "#117 ↗"],
    ["Indexer", "#123 ↗"],
    ["Search", "#131 ↗"],
    ["Workflow", "#108 ↗"],
    ["Indexer Queue", "#121 ↗"],
    ["Unit", "#103 ↗"],
    ["CRS Catalog", "#94 ↗"],
    ["CRS Conversion", "#85 ↗"],
    ["Dataset", "#43 ↗"],
    ["Secret", "#43 ↗"],
    ["Register", "#41 ↗"],
    ["Notification", "#41 ↗"],
  ]);
  expect([...host.querySelectorAll("th")].map((th) => th.dataset.align)).toEqual([
    undefined,
    "right",
    undefined,
  ]);
  expect(host.textContent).not.toContain("|");

  const link = host.querySelector<HTMLAnchorElement>("td a");
  expect(link?.getAttribute("href")).toBe("https://github.com/Azure/osdu-spi-partition/pull/273");
  act(() => link?.click());
  expect(onOpenLink).toHaveBeenCalledWith("https://github.com/Azure/osdu-spi-partition/pull/273");
});

it("renders the grouped answer's three tables under their bold lines", () => {
  render(GROUPED_ANSWER);
  expect(tables().map((table) => [table[0], table.length - 1])).toEqual([
    [["Service", "PR", "Checks"], 2],
    [["Service", "PR"], 9],
    [["Service", "PR"], 6],
  ]);
  expect(paragraphs()).toEqual([
    expect.stringMatching(/^Template 77e1a05 is rolling out/),
    "Approved, checks still running (2)",
    "Review required; Validation Summary green, CodeQL has conflicting sources (9)",
    "Review required, checks still running (6)",
    expect.stringMatching(/^These PRs change only actions/),
  ]);
});

it.each([
  ["bold, code and a link", "| **a** | `b` | [c](https://x.test/c) |", ["STRONG", "CODE", "A"]],
  ["a link that is not http", "| [c](file:///etc) | x | y |", [] as string[]],
])("renders inline marks in cells as a paragraph does: %s", (_, row, marks) => {
  render(`| A | B | C |\n|---|---|---|\n${row}`);
  expect([...host.querySelectorAll("td > *")].map((el) => el.tagName)).toEqual(marks);
});

it.each([
  ["pads a short row", "| a |", ["a", "", ""]],
  ["drops extra cells", "| a | b | c | d | e |", ["a", "b", "c"]],
  ["keeps an escaped pipe in its cell", "| a \\| b | c | d |", ["a | b", "c", "d"]],
  ["keeps an escaped pipe in a padded row", "north \\| south", ["north | south", "", ""]],
  ["keeps a pipe inside code in its cell", "| `x|y` | ``p`|`q`` | d |", ["x|y", "`p|q`", "d"]],
  ["splits at a pipe after an unclosed backtick", "| `a | b | c |", ["`a", "b", "c"]],
  ["reads a row without outer pipes", "a | b | c", ["a", "b", "c"]],
  ["keeps an empty middle cell", "| a | | c |", ["a", "", "c"]],
])("%s", (_, row, cells) => {
  render(`| A | B | C |\n|:--|:-:|--:|\n${row}`);
  expect(tables()[0]?.[1]).toEqual(cells);
  expect([...host.querySelectorAll("td")].map((td) => td.dataset.align)).toEqual([
    "left",
    "center",
    "right",
  ]);
});

it.each([
  ["a delimiter with fewer cells", "| A | B | C |\n|---|---|\n| a | b | c |"],
  ["a delimiter with more cells", "| A | B |\n|---|---|---|\n| a | b |"],
  ["a delimiter cell without a dash", "| A | B |\n|---|:|\n| a | b |"],
  ["a header without a pipe", "Title\n---|---"],
  ["an empty header", "|\n|"],
  ["a bare delimiter under two columns", "| A | B |\n:---:\n| a | b |"],
])("leaves the lines a paragraph for %s", (_, text) => {
  render(text);
  expect(host.querySelector("table")).toBeNull();
  expect(paragraphs()).toEqual([text]);
});

it.each([
  ["a bare delimiter", "| Name |\n:---:\n| value |", [["Name"], ["value"]], ["center"]],
  [
    "an escaped pipe",
    "| Name |\n|:---:|\nnorth \\| south",
    [["Name"], ["north | south"]],
    ["center"],
  ],
  [
    "no outer pipes",
    "A | B\n:--|--:\na | b",
    [
      ["A", "B"],
      ["a", "b"],
    ],
    ["left", "right"],
  ],
])("renders a table whose delimiter matches its header: %s", (_, text, rows, align) => {
  render(text);
  expect(tables()).toEqual([rows]);
  expect([...host.querySelectorAll("td")].map((td) => td.dataset.align)).toEqual(align);
});

it("ends a table at a blank line or a new block, and starts one inside a paragraph", () => {
  render(
    "Lead line\n| A | B |\n|---|---|\n| a | b |\nloose\n- item\n\n| C |\n|---|\n| c |\n\nAfter",
  );
  expect(paragraphs()).toEqual(["Lead line", "After"]);
  expect(tables()).toEqual([
    [
      ["A", "B"],
      ["a", "b"],
      ["loose", ""],
    ],
    [["C"], ["c"]],
  ]);
  expect([...host.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["item"]);
});

it.each<[string, string, [string, number, string[]][]]>([
  [
    "a blank line",
    "1. Fetch\n\n2. Rebase\n\n3. Push",
    [
      ["OL", 1, ["Fetch"]],
      ["OL", 2, ["Rebase"]],
      ["OL", 3, ["Push"]],
    ],
  ],
  [
    "a nested bullet",
    "1. Fetch\n   - origin\n2. Rebase",
    [
      ["OL", 1, ["Fetch"]],
      ["UL", 1, ["origin"]],
      ["OL", 2, ["Rebase"]],
    ],
  ],
  [
    "a continuation line",
    "1. Fetch\n   from origin\n2. Rebase\n3. Push",
    [
      ["OL", 1, ["Fetch"]],
      ["OL", 2, ["Rebase", "Push"]],
    ],
  ],
  [
    "nested steps",
    "1. Fetch\n   1. origin\n   2. upstream\n2. Rebase",
    [
      ["OL", 1, ["Fetch"]],
      ["OL", 1, ["origin", "upstream"]],
      ["OL", 2, ["Rebase"]],
    ],
  ],
  ["a list that starts at 3", "3. Push\n4. Merge", [["OL", 3, ["Push", "Merge"]]]],
])("keeps the step numbers across %s", (_, text, lists) => {
  render(text);
  expect(
    [...host.querySelectorAll<HTMLOListElement>("ol, ul")].map((list) => [
      list.tagName,
      Number(list.getAttribute("start") ?? 1),
      [...list.querySelectorAll("li")].map((li) => li.textContent),
    ]),
  ).toEqual(lists);
});

it("keeps a streaming table a table from its delimiter row on", () => {
  const seen: string[] = [];
  let delimiterEnd = 0;
  for (let n = 1; n <= STATUS_ANSWER.length; n++) {
    const prefix = STATUS_ANSWER.slice(0, n);
    render(prefix);
    const table = host.querySelector("table");
    seen.push(table ? "table" : "text");
    if (!delimiterEnd && /\|---\|---:\|-/.test(prefix)) delimiterEnd = n;
  }
  expect(delimiterEnd).toBeGreaterThan(0);
  expect(seen.indexOf("table")).toBe(delimiterEnd - 1);
  expect(seen.slice(delimiterEnd - 1).every((kind) => kind === "table")).toBe(true);

  render(STATUS_ANSWER.slice(0, STATUS_ANSWER.indexOf("| Entitlements") + "| Entitl".length));
  expect(tables()[0]?.at(-1)).toEqual(["Entitl", "", ""]);
});

it("keeps every grouped table once its delimiter row arrives", () => {
  let most = 0;
  for (let n = 1; n <= GROUPED_ANSWER.length; n++) {
    render(GROUPED_ANSWER.slice(0, n));
    const count = host.querySelectorAll("table").length;
    expect(count).toBeGreaterThanOrEqual(most);
    most = count;
  }
  expect(most).toBe(3);
});
