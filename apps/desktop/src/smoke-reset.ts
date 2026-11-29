// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { captureTodayFrame, showToday, type TodayCaptureContext } from "./smoke-today.js";

const FLOW = ".today .fleet-cell[data-station=environment]";
const ROW = '.today [data-section=blocked] .yours-line[data-line="blocked:stack:maintenance"]';
const RAW_TIME = "/\\d{4}-\\d{2}-\\d{2}T\\d{2}:/";

/** What Today must draw for each state, as a script that is true once it has. */
const TODAY = [
  {
    name: "running",
    drawn: `/Reset/.test(document.querySelector('.today [data-section=moving] .yours-row[data-row="environment"]')?.textContent ?? "") &&
      /Maintenance/.test(document.querySelector("${FLOW}")?.textContent ?? "") &&
      !document.querySelector('${ROW}')`,
  },
  {
    name: "stuck",
    drawn: `(() => {
      const row = document.querySelector('${ROW}')?.textContent ?? "";
      return row.includes("Maintenance") && row.includes("nothing is running to clear it");
    })()`,
  },
  {
    name: "unread",
    drawn: `document.querySelector("${FLOW} .today-gap")?.dataset.tip === "Not read: the environment's resets" &&
      !document.querySelector(".today").textContent.includes("nothing is running")`,
  },
  {
    name: "unread-settled",
    drawn: `document.querySelector("${FLOW} .today-gap")?.dataset.tip === "Not read: the environment's resets" &&
      /Not read/.test(document.querySelector("${FLOW}")?.textContent ?? "") &&
      !/Ready/.test(document.querySelector("${FLOW}")?.textContent ?? "") &&
      !document.querySelector('.today [data-section=blocked] .yours-line[data-line^="blocked:stack:"]')`,
  },
] as const;

/** Today with a reset running, maintenance stuck and resets not read, and Environment in a reset. */
export async function captureResets(context: TodayCaptureContext, fixturePath: string) {
  const { window, output, rendered } = context;
  const read = (name: string): ViewSnapshot =>
    ViewSnapshotSchema.parse(
      JSON.parse(
        readFileSync(join(dirname(fixturePath), "generated", "reset", `${name}.json`), "utf8"),
      ),
    );
  window.setContentSize(1440, 800);
  for (const { name, drawn } of TODAY) {
    await showToday(context, read(name), "#today", "light", 1440);
    await rendered(drawn);
    const raw = `${RAW_TIME}.test(document.querySelector(".today").textContent)`;
    assert.equal(
      await window.webContents.executeJavaScript(raw),
      false,
      `Today ${name} draws no raw time`,
    );
    if (name === "stuck") {
      await window.webContents.executeJavaScript(
        `document.querySelector('${ROW} button[aria-expanded]')?.click()`,
      );
      await rendered(
        `document.querySelector(".today .opened-body")?.textContent.includes("Re-dispatch the Refresh, Upgrade or Reset that left it in maintenance.") &&
          !document.querySelector(".today .opened-body").textContent.includes("with nothing running")`,
      );
      assert.equal(
        await window.webContents.executeJavaScript(raw),
        false,
        "Today's opened Maintenance row draws no raw time",
      );
    }
    await captureTodayFrame(context, join(output, `today-reset-${name}-1440-light.png`));
  }
  await showToday(context, read("running"), "#today", "light", 1440);
  await window.webContents.executeJavaScript('location.hash = "#environment"');
  const place = `/Reset running since .*, at teardown/.test(document.querySelector(".environment .env-status")?.textContent ?? "")`;
  await rendered(place);
  await rendered(place);
  const frame = (await window.webContents.capturePage()).toPNG();
  assert.equal(
    await window.webContents.executeJavaScript(
      `${RAW_TIME}.test(document.querySelector(".environment").textContent)`,
    ),
    false,
    "Environment draws no raw time",
  );
  writeFileSync(join(output, "environment-reset-1440-light.png"), frame);
}
