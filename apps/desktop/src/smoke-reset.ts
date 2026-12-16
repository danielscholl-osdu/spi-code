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
      return row.includes("Reset failed and holds the environment in maintenance") &&
        row.includes("Fix the cause in teardown");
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
      /Not.read/.test(document.querySelector("${FLOW}")?.textContent ?? "") &&
      !/Ready/.test(document.querySelector("${FLOW}")?.textContent ?? "") &&
      !document.querySelector('.today [data-section=blocked] .yours-line[data-line^="blocked:stack:"]')`,
  },
] as const;

const TABLE = ".environment .today-table--own";
const ROW_ID = '[data-item-id^="stack:"]';
const ITEM = `${TABLE} .yours-row${ROW_ID}`;

/** The Environment place while a reset runs, then with a refresh that failed before it. */
const PLACE = [
  { name: "running", shot: "environment-reset", drawn: "true" },
  {
    name: "failed-running",
    shot: "environment-reset-failed-running",
    drawn: `(() => {
      const item = document.querySelector('${ITEM}')?.textContent ?? "";
      return item.includes("Wait for the run in flight") && !/re-dispatch/i.test(item);
    })()`,
  },
] as const;

/** Stack while a failed Refresh holds the environment: the status, then its Blocked row. */
const HELD = `(() => {
  const why = document.querySelector(".environment .env-status .env-why")?.textContent ?? "";
  const row = document.querySelector('${TABLE} [data-section=blocked] .yours-row${ROW_ID}');
  return document.querySelector(".environment .env-status h2")?.textContent.startsWith("In maintenance") &&
    /^Refresh v\\S+ failed \\d\\d:\\d\\d, at Wait for Flux/.test(why) &&
    document.querySelector(".place-tab-actions .env-version")?.textContent === "v0.35.3" &&
    !document.querySelector(".environment :is(.repository-facts-line, .place-item, .scope-threads)") &&
    (row?.querySelector(".yours-what > .row-card > .row-card-trigger") ?? row?.querySelector(".yours-what > :not(small)"))?.textContent === "Refresh v0.35.3 failed and holds the environment in maintenance" &&
    /^Fix the cause in Wait for Flux/.test(row.querySelector(".yours-what small")?.textContent ?? "");
})()`;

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
        `document.querySelector('${ROW} .yours-what .row-card-trigger')?.click()`,
      );
      const card = `document.querySelector('${ROW} .row-card[data-pinned][data-shown] .row-card-body')`;
      await rendered(
        `${card}?.textContent.includes("Fix the cause in teardown, step spi down, then re-dispatch Reset.") &&
          !${card}.textContent.includes("with nothing running")`,
      );
      assert.equal(
        await window.webContents.executeJavaScript(raw),
        false,
        "Today's held row and its card draw no raw time",
      );
    }
    await captureTodayFrame(context, join(output, `today-reset-${name}-1440-light.png`));
  }
  for (const { name, shot, drawn } of PLACE) {
    await showToday(context, read(name), "#today", "light", 1440);
    await window.webContents.executeJavaScript('location.hash = "#today/stack"');
    const place = `/Reset running since .*, at teardown/.test(document.querySelector(".environment .env-status")?.textContent ?? "") && ${drawn}`;
    await rendered(place);
    await window.webContents.executeJavaScript(
      `document.querySelector('${ITEM}')?.scrollIntoView({ block: "end" })`,
    );
    await rendered(place);
    const frame = (await window.webContents.capturePage()).toPNG();
    assert.equal(
      await window.webContents.executeJavaScript(
        `${RAW_TIME}.test(document.querySelector(".environment").textContent)`,
      ),
      false,
      `Environment ${name} draws no raw time`,
    );
    writeFileSync(join(output, `${shot}-1440-light.png`), frame);
  }
  for (const width of [1440, 752])
    for (const appearance of ["light", "dark"] as const) {
      window.setContentSize(width, 800);
      await showToday(context, read("unread"), "#today/stack", appearance, width);
      await rendered(HELD);
      assert.equal(
        await window.webContents.executeJavaScript(
          `${RAW_TIME}.test(document.querySelector(".environment").textContent)`,
        ),
        false,
        `Stack in maintenance at ${width} draws no raw time`,
      );
      await captureTodayFrame(
        context,
        join(output, `stack-maintenance-${width}-${appearance}.png`),
      );
    }
  window.setContentSize(1440, 800);
}
