// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { notarize } from "@electron/notarize";
import { MacTargetHelper } from "app-builder-lib/out/mac/MacTargetHelper.js";
import { buildBlockMap } from "app-builder-lib/out/targets/blockmap/blockmap.js";

/** @param {Pick<import("app-builder-lib/out/packagerApi.js").ArtifactCreated, "file" | "updateInfo">} event */
export default async function notarizeDmg(event) {
  if (!event.file?.endsWith(".dmg")) return;
  const options = MacTargetHelper.getNotarizeOptions(event.file);
  assert(
    options && "appleApiKey" in options,
    "DMG notarization requires an App Store Connect API key",
  );
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", event.file], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  await notarize(options);
  // The ticket changes the DMG bytes after electron-builder computed the original blockmap.
  event.updateInfo = await buildBlockMap(event.file, "gzip", `${event.file}.blockmap`);
}
