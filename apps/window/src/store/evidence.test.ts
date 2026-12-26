// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { ViewSnapshotSchema } from "@spi-code/contracts";
import { describe, expect, it } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import { watchFixtureText } from "../test-utils/watch-fixtures.test-helper.js";
import { type Evidence, envelopesFor, envelopesForAll } from "./evidence.js";

const mixed = ViewSnapshotSchema.parse(
  JSON.parse(watchFixtureText("snapshot-mixed-59d6895.json", readFixture)),
);

const deployability = "/briefing/environment/facts/1/figure";

describe("evidence helpers on the mixed-source fixture", () => {
  it("returns the envelopes of the areas feeding values under a prefix", () => {
    const names = (prefix: string) => envelopesFor(mixed, prefix).map(({ area }) => area);
    expect(names(deployability)).toEqual(["lifecycle"]);
    expect(names("/briefing/environment/lanes")).toEqual(["lifecycle"]);
    expect(names("/briefing/flow/rows/0/next")).toEqual([
      "github",
      "runs",
      "lifecycle",
      "upstream",
      "radar",
    ]);
    expect(names("/briefing/environment")).toEqual(["github", "lifecycle"]);
    expect(names("/briefing/repositories/template")).toEqual(["github", "template"]);
    expect(names("/briefing/repositories/rows/0/cells/issues")).toEqual([
      "github",
      "radar",
      "template",
      "security",
    ]);
    expect(names("/briefing/flow/row")).toEqual([]);
    expect(names("/briefing/head")).toEqual([]);
  });
});

it("unions the envelopes under several prefixes in area order, without repeats", () => {
  const names = (prefixes: string[]) => envelopesForAll(mixed, prefixes).map(({ area }) => area);
  expect(names(["/briefing/environment/lanes", "/briefing/flow/tiles/0"])).toEqual([
    "lifecycle",
    "upstream",
  ]);
  expect(
    names(["/briefing/flow/tiles/0", "/briefing/flow/tiles/3", "/stations/0/stations/0"]),
  ).toEqual(["github", "runs", "upstream"]);
  expect(names([])).toEqual([]);
  expect(names(["/releases/lines"])).toEqual(["fleet"]);
  const beside: Evidence = {
    ...mixed,
    provenance: [
      ...mixed.provenance,
      { path: "/releases/today/readyLine", areas: ["github", "details"] },
      { path: "/releases/forming", areas: ["github"] },
    ],
  };
  expect(envelopesForAll(beside, ["/releases/lines"]).map(({ area }) => area)).toEqual(["fleet"]);
  expect(envelopesFor(beside, "/releases/lines/0").map(({ area }) => area)).toEqual(["fleet"]);
  expect(envelopesFor(beside, "/releases/today/readyLine").map(({ area }) => area)).toEqual([
    "github",
    "details",
  ]);
});
