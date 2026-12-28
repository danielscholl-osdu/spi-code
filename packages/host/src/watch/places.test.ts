// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PlaceId, ViewSnapshot } from "@spi-code/contracts";
import { buildModel, placesOf, programReading } from "@spi-code/core";
import { describe, expect, it } from "vitest";
import {
  badInput,
  busyInput,
  calmInput,
  fixtureInput,
  recordedInput,
  unreadForksInput,
} from "../../test/watch/snapshot-fixture.js";
import { projectWatch, type WatchInput } from "./project.js";
import { securityPlaceReading } from "./readings.js";

const sourceOf = (input: WatchInput) => ({
  model: buildModel(input.facts, input.context.clock.now(), {}, input.context),
  facts: input.facts,
  reads: input.reads,
});
const readingOf = (snapshot: ViewSnapshot, place: PlaceId) =>
  snapshot.readings.find(({ anchor }) => anchor.kind === (place === "line" ? "program" : place))
    ?.content;
/** What the projection hands placesOf: the snapshot's readings and Today's Security row. */
const placed = (input: WatchInput, snapshot: ViewSnapshot) => [
  ...snapshot.readings,
  securityPlaceReading(sourceOf(input).model, input, snapshot.briefing, snapshot.campaigns),
];
const placeReadingOf = (input: WatchInput, snapshot: ViewSnapshot, place: PlaceId) =>
  placed(input, snapshot).find(
    ({ anchor }) => anchor.kind === (place === "line" ? "program" : place),
  )?.content;

describe("Today place rows (PS-03, PS-19)", () => {
  for (const [name, fixture] of [
    ["snapshot-1106", recordedInput],
    ["bad", badInput],
  ] as const) {
    it(`${name}: each place holds only its reading's items`, () => {
      const input = fixture();
      const snapshot = projectWatch(input);
      expect(snapshot.briefing.places?.map(({ place }) => place)).toEqual([
        "line",
        "environment",
        "engineering",
        "security",
      ]);
      for (const row of snapshot.briefing.places ?? []) {
        const reading = placeReadingOf(input, snapshot, row.place);
        expect(reading).toBeTruthy();
        expect(row.fresh).toEqual({ itemIds: [] });
        expect(row.visual !== undefined).toBe(row.place === "engineering");
        const refs = new Set(reading?.itemIds);
        for (const id of row.itemIds) {
          const source = [...snapshot.briefing.focus, ...snapshot.briefing.rest].find(
            (item) => item.id === id,
          );
          expect(source && (refs.has(source.id) || source.ids.some((ref) => refs.has(ref)))).toBe(
            true,
          );
        }
      }
    });
  }

  it("names the same stopped stations and failed lanes as the Line sheet", () => {
    const snapshot = projectWatch(recordedInput());
    const reading = readingOf(snapshot, "line");
    const stopped = snapshot.stations.filter((line) =>
      line.stations.some((station) => station.substate === "stopped"),
    );
    expect(reading?.tiles[0].value).toMatch(
      new RegExp(`^(?:At least )?${stopped.length} of ${snapshot.stations.length}$`),
    );
    for (const line of snapshot.stations) {
      const stations = line.stations.filter(
        (station) => station.id !== "lane" && station.substate === "stopped",
      );
      if (stations.length)
        expect(reading?.headline).toContain(
          `${line.service} (${stations.map(({ id }) => id).join(", ")})`,
        );
      if (
        line.stations.some((station) => station.id === "lane" && station.substate === "stopped")
      ) {
        expect(reading?.headline.split("Failed lanes: ")[1]).toContain(line.service);
      }
    }
  });

  it("names failed fork lanes on Line and keeps them off Environment", () => {
    const input = busyInput();
    const repo = input.context.fleet.forks.find(({ id }) => id === "storage")?.repo;
    const facts = repo ? input.facts.github.data?.repos[repo] : undefined;
    if (!facts) throw new Error("Fixture lacks storage");
    facts.deployments = [{ createdAt: "2026-11-06T13:00:00Z", state: "FAILURE" }];
    const snapshot = projectWatch(input);
    const line = snapshot.briefing.places?.find(({ place }) => place === "line");
    const headline = readingOf(snapshot, "line")?.headline;
    expect(headline).toContain("Failed lanes: storage.");
    expect(headline?.split("Failed lanes:")[0]).not.toMatch(/\blane\b/);
    expect(
      snapshot.stations
        .find(({ service }) => service === "storage")
        ?.stations.find(({ id }) => id === "lane")?.substate,
    ).toBe("stopped");
    const environment = snapshot.briefing.places?.find(({ place }) => place === "environment");
    expect(readingOf(snapshot, "environment")?.headline).not.toContain("lane");
    expect(environment?.itemIds).not.toContain("lane-deploy:storage");
    expect(line?.itemIds).toContain("lane-deploy:storage");
  });

  it("counts Line's failed lanes", () => {
    const quiet = projectWatch(busyInput());
    expect(readingOf(quiet, "line")?.tiles[1]).toMatchObject({ label: "Lanes", value: "0" });
    const input = busyInput();
    for (const id of ["indexer", "storage"]) {
      const repo = input.context.fleet.forks.find((fork) => fork.id === id)?.repo;
      const facts = repo ? input.facts.github.data?.repos[repo] : undefined;
      if (!facts) throw new Error(`Fixture lacks ${id}`);
      facts.deployments = [{ createdAt: "2026-11-06T13:00:00Z", state: "FAILURE" }];
    }
    const snapshot = projectWatch(input);
    expect(readingOf(snapshot, "line")?.tiles[1]).toMatchObject({ label: "Lanes", value: "2" });
  });

  it("keeps Lanes at 0 when the stack blocks every lane", () => {
    const input = fixtureInput();
    expect(sourceOf(input).model.stack.deployable.state).toBe("no");
    const snapshot = projectWatch(input);
    const lanes = snapshot.stations.map(
      ({ stations }) => stations.find(({ id }) => id === "lane") ?? {},
    );
    expect(lanes.length).toBeGreaterThan(0);
    for (const lane of lanes)
      expect(lane).toMatchObject({ text: "blocked by the stack", substate: "stopped" });
    expect(readingOf(snapshot, "line")?.tiles[1]).toMatchObject({ label: "Lanes", value: "0" });
  });

  it("leads with the fork work owed when a calm Line has a Surface item", () => {
    const input = calmInput();
    const repoName = input.context.fleet.forks.find(({ id }) => id === "schema")?.repo;
    const repo = repoName ? input.facts.github.data?.repos[repoName] : undefined;
    if (!repo) throw new Error("Fixture lacks schema");
    repo.issues.push({
      repo: repo.repo,
      number: 700,
      title: "Label Configuration Update Required",
      url: `${repo.url}/issues/700`,
      createdAt: "2026-11-06T14:00:00Z",
      updatedAt: "2026-11-06T14:00:00Z",
      labels: [],
      comments: 0,
    });
    const snapshot = projectWatch(input);
    expect(readingOf(snapshot, "line")?.headline).toBe("Waiting on you: schema.");
  });

  it("names an owed lane re-run even after its stations have recovered", () => {
    const input = calmInput();
    const snapshot = projectWatch(input);
    const source = [...snapshot.briefing.focus, ...snapshot.briefing.rest][0];
    if (!source) throw new Error("Fixture lacks items");
    const item = {
      ...source,
      id: "stack:lanes",
      ids: ["stack:lanes"],
      attention: "surface" as const,
    };
    const reading = programReading({
      model: buildModel(input.facts, input.context.clock.now(), {}, input.context),
      facts: input.facts,
      items: [item],
      reads: input.reads,
    });
    expect(reading.headline).toBe("A fork lane re-run is owed.");
  });

  for (const area of [
    "github",
    "runs",
    "approvals",
    "lifecycle",
    "details",
    "upstream",
    "radar",
    "template",
  ] as const) {
    it(`qualifies the Line count when ${area} is unread`, () => {
      const input = busyInput();
      input.facts[area] = {};
      const snapshot = projectWatch({ ...input, reads: { ...input.reads, [area]: [] } });
      const [line, lanes] = readingOf(snapshot, "line")?.tiles ?? [];
      if (area === "github") {
        expect(line?.value).toBe("not read yet");
        expect(lanes).toMatchObject({ label: "Lanes", value: "not read yet" });
      } else expect(line?.value).toMatch(/^At least \d+ of 13$/);
    });
  }

  for (const state of ["unread", "failed", "incomplete", "deferred"] as const) {
    it(`qualifies retained Line facts when runs provenance is ${state}`, () => {
      const input = busyInput();
      const record = input.reads.runs?.[0];
      if (!record) throw new Error("Fixture lacks runs provenance");
      const runs =
        state === "unread"
          ? []
          : [
              ...(state === "deferred" ? (input.reads.runs ?? []) : []),
              {
                ...record,
                ...(state === "deferred"
                  ? {
                      source: "runs",
                      object: "runs",
                      failure: "Read deferred: insufficient budget",
                      retainedFrom: record.observedAt,
                    }
                  : state === "failed"
                    ? { failure: "Read failed" }
                    : {
                        completeness: {
                          kind: "cut" as const,
                          reason: "Read limit",
                          read: 1,
                          total: 2,
                        },
                      }),
              },
            ];
      const snapshot = projectWatch({ ...input, envelopeReads: { ...input.reads, runs } });
      expect(snapshot.areas.find(({ area }) => area === "runs")?.envelope.state).toBe(state);
      expect(readingOf(snapshot, "line")?.tiles[0].value).toMatch(/^At least \d+ of 13$/);
    });
  }

  it("counts the failed lanes of the forks that were read, and names how many were not", () => {
    const five = readingOf(projectWatch(unreadForksInput()), "line");
    expect(five?.tiles[1]).toMatchObject({ label: "Lanes", value: "At least 0" });
    expect(five?.qualifier).toBe("5 forks' repository stations not read yet.");
    const input = busyInput();
    const repo = input.context.fleet.forks.find(({ id }) => id === "storage")?.repo;
    if (!repo || !input.facts.github.data?.repos[repo]) throw new Error("Fixture lacks storage");
    delete input.facts.github.data.repos[repo];
    const one = readingOf(projectWatch(input), "line");
    expect(one?.tiles[1]).toMatchObject({ label: "Lanes", value: "At least 0" });
    expect(one?.qualifier).toBe("1 fork's repository stations not read yet.");
  });

  it("counts Engineering over the whole fleet, including unread forks", () => {
    const snapshot = projectWatch(unreadForksInput());
    expect(readingOf(snapshot, "line")?.tiles[0].value).toMatch(/^At least \d+ of 13$/);
    const tile = readingOf(snapshot, "engineering")?.tiles[0];
    expect(tile?.value).toBe("0 of 13");
    expect(tile?.counts).toContain("5 not read yet");
    expect(readingOf(snapshot, "engineering")?.verifiedTemplate).toMatchObject({
      total: 13,
      unread: 5,
    });
  });

  it("reports unread GitHub only on the three rows that read it", () => {
    const snapshot = projectWatch(badInput());
    for (const row of snapshot.briefing.places ?? []) {
      if (row.place === "security") expect(row.unread).toBeUndefined();
      else expect(row.unread).toEqual({ areas: ["github"] });
    }
  });

  it("names every area of every row unread when nothing was read", () => {
    const input = calmInput();
    const snapshot = projectWatch({ ...input, reads: {} });
    for (const row of snapshot.briefing.places ?? []) {
      expect(row.unread?.areas).toEqual(row.areas);
    }
  });

  it.each(["failed", "deferred"] as const)("counts a %s area as unread", (state) => {
    const input = badInput();
    const snapshot = projectWatch(input);
    const areas = snapshot.areas.map((entry) =>
      entry.area === "template"
        ? {
            area: entry.area,
            envelope: {
              source: "template",
              state,
              completeness: { kind: "complete" as const },
              observedAt: "2026-11-06T12:00:00Z",
            },
          }
        : entry,
    );
    const rows = placesOf({
      readings: snapshot.readings,
      items: [...snapshot.briefing.focus, ...snapshot.briefing.rest],
      areas,
      source: sourceOf(input),
    });
    expect(rows.find(({ place }) => place === "engineering")?.unread).toEqual({
      areas: ["github", "template"],
    });
  });

  it("holds an item folded past the reading's five-item cap", () => {
    const input = busyInput();
    const snapshot = projectWatch(input);
    const reading = readingOf(snapshot, "line");
    const refs = new Set(reading?.itemIds);
    const visible = new Set(reading?.items.map(({ id }) => id));
    const items = [...snapshot.briefing.focus, ...snapshot.briefing.rest];
    const folded = items.find((item) => !visible.has(item.id) && refs.has(item.id));
    expect(folded).toBeDefined();
    const rows = placesOf({
      readings: snapshot.readings,
      areas: snapshot.areas,
      items,
      source: sourceOf(input),
    });
    expect(rows[0]?.itemIds).toContain(folded?.id);
  });

  it("keeps full membership on overlapping places without changing tiers", () => {
    const input = recordedInput();
    const snapshot = projectWatch(input);
    const items = [...snapshot.briefing.focus, ...snapshot.briefing.rest];
    for (const row of snapshot.briefing.places ?? []) {
      const reading = placeReadingOf(input, snapshot, row.place);
      const refs = new Set(reading?.itemIds);
      const expected = items.filter(
        (item) =>
          (refs.has(item.id) || item.ids.some((id) => refs.has(id))) &&
          !(
            row.place === "environment" &&
            (item.id === "stack:lanes" || item.id.startsWith("lane-deploy:"))
          ),
      );
      expect(row.itemIds).toEqual(expected.map((item) => item.id));
      for (const item of reading && "items" in reading ? reading.items : []) {
        const source = items.find(({ id }) => id === item.id);
        if (source) expect(item.attention).toBe(source.attention);
      }
    }
    const shared = snapshot.briefing.places?.find(({ place }) => place === "engineering")
      ?.itemIds[0];
    if (!shared) throw new Error("Recorded fixture lacks Engineering work");
    const rows = placesOf({
      readings: snapshot.readings.map((entry) =>
        entry.anchor.kind === "program" && entry.content
          ? {
              ...entry,
              content: { ...entry.content, itemIds: [...(entry.content.itemIds ?? []), shared] },
            }
          : entry,
      ),
      areas: snapshot.areas,
      items,
      source: sourceOf(input),
    });
    expect(rows.find(({ place }) => place === "line")?.itemIds).toContain(shared);
    expect(rows.find(({ place }) => place === "engineering")?.itemIds).toContain(shared);
  });
});
