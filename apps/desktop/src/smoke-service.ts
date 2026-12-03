// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ViewSnapshot } from "@spi-code/contracts";
import {
  type FlowCellProbes,
  flowContentFaults,
  flowContentProbeScript,
  flowWidthProbeScript,
} from "./smoke-flow-rail.js";
import { flowViewport, viewportNear } from "./smoke-geometry.js";
import type { TodayCaptureContext } from "./smoke-today.js";

/** A service page with its fork partly unread and one held row, at each narrow centre. */
export async function captureService(
  {
    window,
    output,
    rendered,
    fixture,
    setupState,
  }: Omit<TodayCaptureContext, "measure" | "sweepStatus">,
  recorded: ViewSnapshot,
  fork: string,
) {
  const snapshot = structuredClone(recorded);
  const home = snapshot.services?.find(({ service }) => service === fork)?.home;
  assert(home, `The snapshot lacks ${fork}`);
  home.released = "v1.4.0";
  for (const { name, viewport, width } of [
    { name: "840", viewport: 1120, width: 840 },
    { name: "520", viewport: 800, width: 520 },
  ]) {
    for (const appearance of ["light", "dark"] as const) {
      for (const palette of ["warm", "neutral"] as const) {
        let inner = viewport;
        const show = async () => {
          window.setContentSize(inner, 800);
          await window.webContents.executeJavaScript(`{
            localStorage.removeItem("spi-code.panes");
            localStorage.setItem("spi-code.appearance", ${JSON.stringify(appearance)});
            localStorage.setItem("spi-code.palette", ${JSON.stringify(palette)});
            location.hash = ${JSON.stringify(`#service/${fork}`)};
          }`);
          const loaded = once(window.webContents, "did-finish-load");
          window.webContents.reload();
          await loaded;
          await rendered('document.querySelector(".shell [data-sidebar-row=settings]")');
          fixture("view.snapshot", snapshot);
          fixture("setup.state", setupState);
          await rendered(
            `document.querySelector('.service-page[aria-label=${fork}] .service-flow') && document.documentElement.dataset.theme === ${JSON.stringify(appearance)} && document.documentElement.dataset.palette === ${JSON.stringify(palette)} && ${viewportNear("innerWidth", inner)}`,
          );
          return (await window.webContents.executeJavaScript(flowWidthProbeScript)) as number;
        };
        const drawn = await show();
        if (Math.round(drawn) !== width) {
          inner = flowViewport(inner, width, drawn);
          assert.equal(Math.round(await show()), width, `The service flow is ${width} px`);
        }
        const at = `${name}/${appearance}/${palette}`;
        const content: FlowCellProbes =
          await window.webContents.executeJavaScript(flowContentProbeScript);
        assert.deepEqual(flowContentFaults(content), [], `Service flow contents at ${at}`);
        assert(content.sync?.gap, `The Sync PR triangle is missing at ${at}`);
        const faults: string[] = await window.webContents.executeJavaScript(`(() => {
          const box = (element) => element.getBoundingClientRect();
          const parts = [...document.querySelectorAll(".centre-title > *, .centre-end > *, .service-read > *")]
            .filter((element) => !element.matches(".service-read") && box(element).width > 0);
          const faults = [];
          const apart = (parts) => {
            for (const [i, one] of parts.entries())
              for (const two of parts.slice(i + 1)) {
                const [a, b] = [box(one), box(two)];
                if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1)
                  faults.push(one.className + " overlaps " + two.className);
              }
          };
          apart(parts);
          const rows = document.querySelectorAll(".service-page .yours-row");
          for (const row of rows)
            apart([...row.querySelectorAll(".yours-where, .yours-what, .yours-status > *, .yours-open > *, .yours-when > *")]);
          if (!document.querySelector(".service-version")?.getClientRects().length) faults.push("the version is not drawn");
          if (rows.length === 0) faults.push("no row is drawn");
          if (!document.querySelector(".service-held")) faults.push("the held band is missing");
          const bar = box(document.querySelector(".centre-bar"));
          for (const part of parts)
            if (box(part).right > bar.right || box(part).left < bar.left) faults.push(part.className + " is cut");
          const tab = box(document.querySelector('.service-tab[aria-selected="true"]'));
          const tabs = box(document.querySelector(".service-tabs"));
          if (tab.left < tabs.left - 1 || tab.right > tabs.right + 1) faults.push("the selected tab is out of view");
          const centre = document.querySelector(".service-page");
          if (centre.scrollWidth > centre.clientWidth) faults.push("the page scrolls sideways");
          return faults;
        })()`);
        assert.deepEqual(faults, [], `Service page at ${at}`);
        writeFileSync(
          join(output, `service-unread-${name}-${appearance}-${palette}.png`),
          (await window.webContents.capturePage()).toPNG(),
        );
        console.log(`Packaged service ${at}`);
      }
    }
  }
}
