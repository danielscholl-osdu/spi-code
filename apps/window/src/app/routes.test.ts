// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import {
  DEFAULT_REGISTRY,
  type EvidenceRoute,
  leaveEvidence,
  openSelection,
  parseRoute,
  type Route,
  resolveRoute,
  routeHash,
  routeLabel,
  setOpenSelection,
} from "./routes.js";

it.each<[string, Route, string]>([
  ["#today", { kind: "today" }, "Today"],
  ["#today/yours/sync", { kind: "today", station: "sync" }, "Today"],
  ["#upstream", { kind: "upstream" }, "Upstream"],
  ["#today/template", { kind: "today", tab: "template" }, "Today"],
  ["#today/stack", { kind: "today", tab: "stack" }, "Today"],
  ["#today/stack/7-days", { kind: "today", tab: "stack", range: "7-days" }, "Today"],
  ["#today/stack/2026-11-05", { kind: "today", tab: "stack", range: "2026-11-05" }, "Today"],
  ["#today/releases", { kind: "today", tab: "releases" }, "Today"],
  [
    "#today/releases/shared-components",
    { kind: "today", tab: "releases", section: "shared-components" },
    "Today",
  ],
  ["#today/releases/2026-10", { kind: "today", tab: "releases", month: "2026-10" }, "Today"],
  ["#today/security", { kind: "today", tab: "security" }, "Today"],
  ["#service/legal", { kind: "service", id: "legal" }, "legal"],
  ["#service/crs-catalog", { kind: "service", id: "crs-catalog" }, "crs-catalog"],
  ["#service/legal/overview", { kind: "service", id: "legal", tab: "overview" }, "legal"],
  [
    "#service/search/overview/can%3Areleases%3Ahttps%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F29",
    {
      kind: "service",
      id: "search",
      tab: "overview",
      row: "can:releases:https://github.com/o/r/pull/29",
    },
    "search",
  ],
  ["#evidence", { kind: "evidence" }, "Evidence"],
  [
    "#evidence?from=service%2Flegal&sel=item%7Egate2%3Astorage",
    {
      kind: "evidence",
      from: { kind: "service", id: "legal" },
      selection: { kind: "item", id: "gate2:storage" },
    },
    "Evidence",
  ],
  [
    "#evidence?from=today&sel=line%7Ewaiting%3Aupgrade%3Aos-core-common",
    {
      kind: "evidence",
      from: { kind: "today" },
      selection: { kind: "line", id: "waiting:upgrade:os-core-common" },
    },
    "Evidence",
  ],
  ["#today/forks", { kind: "today", tab: "forks" }, "Today"],
  ["#today/forks/sync", { kind: "today", tab: "forks", station: "sync" }, "Today"],
])("parses %s and writes it back", (hash, route, label) => {
  expect(parseRoute(hash)).toEqual(route);
  expect(parseRoute(hash.slice(1))).toEqual(route);
  expect(routeHash(route)).toBe(hash);
  expect(routeLabel(route)).toBe(label);
});

it("reads an Evidence hash that names no page or selection as the whole sweep", () => {
  expect(parseRoute("#evidence?from=evidence&sel=cell~legal")).toEqual({ kind: "evidence" });
  expect(parseRoute("#evidence?from=nowhere")).toEqual({ kind: "evidence" });
  expect(parseRoute("#evidence?sheet=pins&open=~x")).toEqual({ kind: "evidence" });
  expect(parseRoute("#evidence?about=item~gate2:storage")).toEqual({ kind: "evidence" });
  expect(parseRoute("#evidence?open=line~w&about=item~gate2:storage")).toEqual({
    kind: "evidence",
    open: { kind: "line", id: "w" },
  });
  expect(parseRoute("#evidence?open=cell~storage:sync&about=cell~x")).toEqual({
    kind: "evidence",
    open: { kind: "cell", id: "storage:sync" },
  });
  expect(parseRoute("#evidence/extra")).toBeUndefined();
});

it("opens Yours for the retired Activity tab, and names no tab Activity", () => {
  expect(parseRoute("#today/activity")).toEqual({ kind: "today" });
  expect(parseRoute("#today/yours")).toEqual({ kind: "today" });
  expect(routeHash({ kind: "today" })).toBe("#today");
});

it("decodes an encoded service id", () => {
  expect(parseRoute("#service/crs%2Dcatalog")).toEqual({ kind: "service", id: "crs-catalog" });
});

it.each<[string, Route, Route]>([
  ["#environment", { kind: "environment" }, { kind: "today", tab: "stack" }],
  [
    "#environment/7-days",
    { kind: "environment", range: "7-days" },
    { kind: "today", tab: "stack", range: "7-days" },
  ],
  [
    "#environment/2026-11-05",
    { kind: "environment", range: "2026-11-05" },
    { kind: "today", tab: "stack", range: "2026-11-05" },
  ],
  ["#template", { kind: "engineering-system" }, { kind: "today", tab: "template" }],
  ["#engineering-system", { kind: "engineering-system" }, { kind: "today", tab: "template" }],
  ["#releases", { kind: "releases" }, { kind: "today", tab: "releases" }],
  [
    "#releases/forming-releases",
    { kind: "releases", section: "forming-releases" },
    { kind: "today", tab: "releases", section: "forming-releases" },
  ],
  [
    "#release/2026-10",
    { kind: "release", month: "2026-10" },
    { kind: "today", tab: "releases", month: "2026-10" },
  ],
  ["#security", { kind: "security" }, { kind: "today", tab: "security" }],
])("opens the old link %s on its Today tab at the same target", (hash, place, tab) => {
  expect(parseRoute(hash)).toEqual(tab);
  expect(resolveRoute(hash, DEFAULT_REGISTRY)).toEqual(tab);
  expect(routeHash(place)).toBe(routeHash(tab));
  expect(parseRoute(`#evidence?from=${encodeURIComponent(hash.slice(1))}`)).toEqual({
    kind: "evidence",
    from: tab,
  });
});

it.each<[string, Route]>([
  ["environment/7-days", { kind: "today", tab: "stack", range: "7-days" }],
  ["engineering-system", { kind: "today", tab: "template" }],
  ["releases/shared-components", { kind: "today", tab: "releases", section: "shared-components" }],
  ["release/2026-10", { kind: "today", tab: "releases", month: "2026-10" }],
  ["security", { kind: "today", tab: "security" }],
])(
  "returns from an old Evidence link from %s to its tab, with what was open there",
  (from, tab) => {
    const route = parseRoute(
      `#evidence?from=${encodeURIComponent(from)}&sel=item~gate2:storage&open=cell~storage:sync`,
    ) as EvidenceRoute;
    expect(route).toEqual({
      kind: "evidence",
      from: tab,
      selection: { kind: "item", id: "gate2:storage" },
      open: { kind: "cell", id: "storage:sync" },
    });
    expect(routeHash(route)).toContain(`from=${encodeURIComponent(routeHash(tab).slice(1))}`);
    leaveEvidence(route);
    expect(window.location.hash).toBe(routeHash(tab));
    expect(openSelection()).toEqual({ kind: "cell", id: "storage:sync" });
    setOpenSelection(null);
  },
);

it("retires Inbox and falls back to Today for a fresh launch or an old saved Inbox", () => {
  expect(Object.keys(DEFAULT_REGISTRY.views)).not.toContain("inbox");
  expect(DEFAULT_REGISTRY.fallback).toEqual({ kind: "today" });
  for (const hash of ["", "#inbox", "#unknown"]) {
    expect(resolveRoute(hash, DEFAULT_REGISTRY)).toEqual({ kind: "today" });
  }
});

it.each(["flow", "repositories", "horizon"])("retires the %s lens hash", (lens) => {
  expect(Object.keys(DEFAULT_REGISTRY.views)).not.toContain("lens");
  expect(parseRoute(`#lens/${lens}`)).toBeUndefined();
  expect(resolveRoute(`#lens/${lens}`, DEFAULT_REGISTRY)).toEqual({ kind: "today" });
});

it.each([
  "",
  "#",
  "#inbox",
  "#flow",
  "#service",
  "#service/",
  "#service/Legal",
  "#service/a/B",
  "#service/a//row",
  "#service/a/overview/",
  "#service/a/overview/row/extra",
  "#service/%E0%A4%A",
  "#release/2026-13",
  "#release/2026-1",
  "#release/latest",
  "#lens/today",
  "#lens",
  "#setup",
  "#setup/extra",
  "#today/extra",
  "#today/activity/sync",
  "#today/yours/lane",
  "#today/yours/sync/extra",
  "#today/overview",
  "#today/template/extra",
  "#today/security/sync",
  "#today/stack/yesterday",
  "#today/stack/7-days/extra",
  "#today/releases/2026-13",
  "#today/releases/latest",
  "#today/forks/7-days",
  "#line",
  "#constructor",
])("names no route for %j", (hash) => {
  expect(parseRoute(hash)).toBeUndefined();
});

it("redirects the back link of saved Line evidence to Forks", () => {
  expect(
    parseRoute(
      "#evidence?from=environment&sel=item~gate2:storage&open=cell~storage:sync&sheet=line~sync",
    ),
  ).toEqual({
    kind: "evidence",
    from: { kind: "today", tab: "forks" },
    selection: { kind: "item", id: "gate2:storage" },
  });
});
