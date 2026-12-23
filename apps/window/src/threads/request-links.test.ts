// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ThreadWireEvent } from "@spi-code/contracts";
import { expect, it } from "vitest";
import { requestLinks, resolveRequest } from "./request-links.js";

const pull = (fork: string, number: number) =>
  `https://github.com/Azure/osdu-spi-${fork}/pull/${number}`;
const read = (result: unknown) =>
  ({ type: "tool.finished", result: JSON.stringify(result) }) as unknown as ThreadWireEvent;

it("links a number only to a request the thread read, in its own repository", () => {
  const mr = "https://community.opengroup.org/osdu/platform/system/storage/-/merge_requests/412";
  const links = requestLinks([
    read({ pulls: [{ url: pull("storage", 126) }, { url: pull("legal", 7) }] }),
    read({ mr }),
  ]);
  const home = ["Azure/osdu-spi-storage", "osdu/platform/system/storage"];
  expect(resolveRequest(links, "#", "126", "", home)).toBe(pull("storage", 126));
  expect(resolveRequest(links, "!", "412", "", home)).toBe(mr);
  expect(resolveRequest(links, "#", "7", "", home)).toBeUndefined();
  expect(resolveRequest(links, "#", "999", "", home)).toBeUndefined();
});

it("tells two forks' same number apart by the fork named nearest before it, and never guesses", () => {
  const links = requestLinks([read([pull("legal", 7), pull("partition", 7), pull("search", 9)])]);
  const at = (before: string, number = "7") => resolveRequest(links, "#", number, before);
  expect(at("legal is done. Merge partition ")).toBe(pull("partition", 7));
  expect(at("Merge ")).toBeUndefined();
  expect(at("Merge ", "9")).toBe(pull("search", 9));
});

it("matches a fork by its whole name, and leaves a number another fork is named for as text", () => {
  const links = requestLinks([
    read([
      pull("indexer", 61),
      pull("indexer-queue", 61),
      pull("search", 61),
      pull("partition", 271),
      pull("indexer", 88),
    ]),
  ]);
  const at = (before: string, number = "61") =>
    resolveRequest(links, "#", number, before, undefined, ["storage", "crs-catalog"]);
  expect(at("indexer-queue ")).toBe(pull("indexer-queue", 61));
  expect(at("the Indexer Queue ")).toBe(pull("indexer-queue", 61));
  expect(at("Azure/osdu-spi-indexer-queue")).toBe(pull("indexer-queue", 61));
  expect(at("indexer's ")).toBe(pull("indexer", 61));
  expect(at("Research ")).toBeUndefined();
  expect(at("search is done, then storage ")).toBeUndefined();
  expect(at("storage ", "271")).toBeUndefined();
  expect(at("indexer-queue ", "88")).toBeUndefined();
  expect(at("partition ", "271")).toBe(pull("partition", 271));
  expect(at(`research ${"x".repeat(72)} `)).toBeUndefined();
});
