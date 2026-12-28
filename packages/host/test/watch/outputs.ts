// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { projectWatch } from "../../src/watch/project.js";
import { detailFeed, recordedDetailAnswers } from "./detail-feed.js";
import { RESET_FIXTURES, resetFixturePath, resetSnapshot } from "./reset-fixture.js";
import { SECURITY_FIXTURES, securityFixture, securityFixturePath } from "./security-fixture.js";
import {
  servicePath,
  serviceStates,
  serviceStatesPath,
  sweep1116Input,
} from "./service-fixture.js";
import {
  acknowledgedSnapshot,
  acknowledgedSnapshotPath,
  appStyle,
  badInput,
  badSnapshotPath,
  beforeListReadsInput,
  beforeListReadsSnapshotPath,
  busyInput,
  busySnapshotPath,
  calmInput,
  calmSnapshotPath,
  chicagoSnapshotPath,
  detailFeedPath,
  fixtureInput,
  mixedFixtureInput,
  mixedSnapshotPath,
  recordedInput,
  recordedSnapshotPath,
  snapshotPath,
  unreadForksInput,
  unreadSnapshotPath,
  unverifiedForkInput,
  unverifiedSnapshotPath,
  withWholeLists,
} from "./snapshot-fixture.js";

export interface WatchOutput {
  /** Repository-relative, with forward slashes. */
  readonly path: string;
  readonly value: () => unknown;
}

const repository = fileURLToPath(new URL("../../../../", import.meta.url));

const output = (path: string, value: () => unknown): WatchOutput => ({
  path: relative(repository, path).split(sep).join("/"),
  value,
});

/** Every file scripts/watch-snapshot.mjs writes; scripts/land lets exactly these land unreviewed. */
export const watchOutputs: readonly WatchOutput[] = [
  output(calmSnapshotPath, () => projectWatch(appStyle(calmInput()))),
  output(busySnapshotPath, () => projectWatch(appStyle(busyInput()))),
  output(beforeListReadsSnapshotPath, () => projectWatch(appStyle(beforeListReadsInput()))),
  output(badSnapshotPath, () => projectWatch(appStyle(badInput()))),
  output(snapshotPath, () => projectWatch(appStyle(fixtureInput()))),
  output(mixedSnapshotPath, () => projectWatch(appStyle(mixedFixtureInput()))),
  output(recordedSnapshotPath, () => projectWatch(appStyle(recordedInput()))),
  output(chicagoSnapshotPath, () => projectWatch(appStyle(recordedInput(), "America/Chicago"))),
  output(acknowledgedSnapshotPath, () => acknowledgedSnapshot()),
  output(unreadSnapshotPath, () => projectWatch(appStyle(unreadForksInput()))),
  output(unverifiedSnapshotPath, () => projectWatch(appStyle(unverifiedForkInput()))),
  output(detailFeedPath, async () =>
    detailFeed(projectWatch(appStyle(recordedInput())).briefing, await recordedDetailAnswers()),
  ),
  output(servicePath, () => {
    const input = sweep1116Input();
    withWholeLists(input.facts);
    return projectWatch(input);
  }),
  output(serviceStatesPath, serviceStates),
  ...RESET_FIXTURES.map((name) => output(resetFixturePath(name), () => resetSnapshot(name))),
  ...SECURITY_FIXTURES.map((name) =>
    output(securityFixturePath(name), () => securityFixture(name)),
  ),
];
