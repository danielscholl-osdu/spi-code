// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { readGenerated } from "../../../../../scripts/watch-generated.mjs";
import type { ThreadSummary } from "../../threads/store.js";
import { THREADS_TAB } from "./threads.js";

const body = ViewSnapshotSchema.parse(JSON.parse(readGenerated("service/snapshot-1116.json")));
const service = body.services?.find((entry) => entry.service === "search");
const home = service?.home;
if (!home) throw new Error("Fixture needs search");
const REPO = `https://github.com/${home.repo}`;

type Over = Partial<Omit<ThreadSummary, "thread">> & { thread?: Partial<ThreadSummary["thread"]> };
let clock = 0;
function thread(id: string, status: ThreadSummary["status"], over: Over = {}): ThreadSummary {
  clock -= 1;
  return {
    id,
    status,
    sequence: 1,
    updatedAt: Date.parse(body.sweptAt) + clock * 60_000,
    activeAt: Date.parse(body.sweptAt) + clock * 60_000,
    settledAt: null,
    unread: false,
    ...over,
    thread: { id, scope: "search", title: `Thread ${id}`, ...over.thread } as never,
  };
}
const landed = (target: "asking" | "fork-main" | "fork-integration" | "upstream") =>
  ({ landsIn: { target } }) as never;
const request = (number: number) => ({
  request: {
    forge: "github" as const,
    repository: home.repo,
    requestNumber: number,
    url: `${REPO}/pull/${number}`,
  } as never,
});

let container: HTMLElement;
let unmount = async () => {};
afterEach(() => unmount());
async function mount(threads: readonly ThreadSummary[] | null) {
  await unmount();
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <THREADS_TAB.Panel
        id="search"
        home={home as NonNullable<typeof home>}
        snapshot={body}
        row={undefined}
        threads={threads}
      />,
    ),
  );
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
}
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const text = (root: Element, selector: string) => root.querySelector(selector)?.textContent;
const sections = () =>
  all(".yours-section").map((section) => [
    section.querySelector("h2")?.textContent,
    ...[...section.querySelectorAll(".yours-row")].map((row) =>
      [
        text(row, ".yours-where"),
        text(row, ".yours-what"),
        text(row, ".yours-status"),
        row.querySelector("[data-tone]")?.getAttribute("data-tone"),
      ]
        .filter(Boolean)
        .join(" | "),
    ),
  ]);
const figures = (threads: readonly ThreadSummary[] | null) => {
  const { chips = [], partial } =
    THREADS_TAB.figures?.({ id: "search", home, snapshot: body, threads }) ?? {};
  return [...chips, partial];
};
const listButton = () =>
  all("button").find((button) => /New (Program )?thread/.test(button.textContent ?? "")) ?? null;

it("holds each of the fork's threads in one section under where it lands", async () => {
  const threads = [
    thread("a", "Waiting on you", { thread: landed("fork-main") }),
    thread("b", "Working", { thread: landed("asking") }),
    thread("c", "Open", { thread: landed("upstream") }),
    thread("d", "Open", { thread: landed("fork-integration") }),
    thread("e", "Open", {
      thread: { landsIn: { target: "request", forge: "gitlab", requestNumber: 12 } as never },
    }),
    thread("f", "Settled"),
    thread("g", "Settled"),
    thread("x", "Can't be read"),
    thread("y", "Working", { thread: { scope: "legal" } }),
  ];
  await mount(threads);
  expect(sections()).toEqual([
    ["To do", "Fork · main | Thread a | 1Waiting | warn"],
    ["Working", "Asking | Thread b | 1Working | work"],
    ["Open", "Upstream | Thread c", "Fork · fork_integration | Thread d", "MR !12 | Thread e"],
    ["Settled", "2 threads | Thread fand 1 more"],
  ]);
  expect(listButton()).toBeNull();
  await act(async () =>
    container.querySelector<HTMLElement>("[data-thread-fold] .yours-head-button")?.click(),
  );
  expect(all(".upstream-item .upstream-item-title").map((item) => item.textContent)).toEqual([
    "Thread f",
    "Thread g",
  ]);
});

it("moves one thread through its sections, pending only where it is Open and its request is unread", async () => {
  const row = async (status: ThreadSummary["status"], number: number) => {
    await mount([thread("a", status, { lastOutcome: "completed", thread: request(number) })]);
    return sections();
  };
  expect(await row("Waiting on you", 901)).toEqual([
    ["To do", "Asking | Thread a | 1Waiting | warn"],
  ]);
  expect(await row("Working", 901)).toEqual([["Working", "Asking | Thread a | 1Working | work"]]);
  expect(await row("Waiting on a job", 901)).toEqual([
    ["Working", "Asking | Thread a | 1Waiting on a job | work"],
  ]);
  expect(await row("Open", 901)).toEqual([["Open", "Asking | Thread a | 1pending"]]);
  expect(await row("Open", 72)).toEqual([["Open", "Asking | Thread a | 1Done"]]);
  expect(await row("Settled", 901)).toEqual([["Settled", "1 thread | Thread a"]]);
});

it("says a list not read from one with nothing on this fork", async () => {
  await mount(null);
  expect(sections()).toEqual([["Threads not read"]]);
  expect(container.textContent).not.toContain("No threads");
  expect(figures(null)).toEqual([true]);
  await mount([thread("y", "Open", { thread: { scope: "legal" } })]);
  expect(sections()).toEqual([]);
  expect(text(container, ".service-none")).toBe("No threads in search.");
  expect(listButton()).toBeNull();
  expect(figures([])).toEqual([false]);
});
