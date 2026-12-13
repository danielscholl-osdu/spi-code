// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import type { BrowserWindow } from "electron";

type States = { anchor: string; states: Record<string, Record<string, unknown>> };

/** Each capture, the mock state on design/spi-code-template.html it compares with. */
const STATES = [
  ["review", "Live · without it", "no approve tool before M4 (PS-04, ruling 5)"],
  ["waves", "Waves (example)", ""],
  ["stop", "Stopped (example)", ""],
  ["held", "Held (example)", ""],
  ["deliver", "Deliver (example)", ""],
  ["current", "Current (example)", "Current unfolded"],
] as const;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** A state's times moved by the snapshot's distance from the states' anchor. */
function shifted<T>(value: T, by: number): T {
  if (typeof value === "string" && ISO.test(value))
    return new Date(Date.parse(value) + by).toISOString() as T;
  if (Array.isArray(value)) return value.map((entry) => shifted(entry, by)) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, shifted(entry, by)]),
    ) as T;
  return value;
}

/** The 6 Nov snapshot with one of the mock's states as core's projection. */
function inState(snapshot: ViewSnapshot, states: States, name: string, cursor: number) {
  const body = structuredClone(snapshot);
  body.cursor = cursor;
  const visual = body.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  assert(visual?.kind === "rollout" && visual.projection, "6 Nov has a projection");
  const by = Date.parse(snapshot.sweptAt) - Date.parse(states.anchor);
  const { noPr = [], ...state } = shifted(structuredClone(states.states[name] ?? {}), by) as {
    noPr?: string[];
  };
  visual.projection = { ...visual.projection, ...state };
  for (const service of body.services ?? [])
    if (noPr.includes(service.service))
      for (const door of service.home?.doors ?? []) if (door.id === "template") door.prs = [];
  for (const line of body.briefing.lines ?? [])
    for (const member of line.rollout ? line.members : [])
      if (noPr.includes(member.fork)) delete member.primary;
  const own = body.briefing.lines?.find(
    ({ members }) =>
      members.length === 1 &&
      members[0]?.home === "engineering" &&
      members[0].primary?.kind === "pr",
  );
  const member = own?.members[0];
  if (member) member.gate = { state: "review-required", text: "Review required" };
  else {
    const cause = body.briefing.today?.causes?.rows.find(
      ({ home, forks }) =>
        home === "engineering" && forks.flatMap(({ objects }) => objects).length === 1,
    );
    const object = cause?.forks.flatMap(({ objects }) => objects)[0];
    if (object) object.gate = { state: "review-required", text: "Review required" };
  }
  return ViewSnapshotSchema.parse(body);
}

function asOldSnapshot(snapshot: ViewSnapshot, cursor: number): ViewSnapshot {
  const body = structuredClone(snapshot);
  body.cursor = cursor;
  const visual = body.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  assert(visual?.kind === "rollout" && visual.projection, "6 Nov has a projection");
  delete visual.projection.status;
  delete visual.projection.head;
  delete visual.projection.target;
  delete visual.projection.lanes;
  delete visual.projection.changes;
  delete visual.projection.sections;
  delete visual.projection.rows;
  if (visual.projection.move) delete visual.projection.move.links;
  return ViewSnapshotSchema.parse(body);
}

/** Scrolls the pane that holds an element at once: the element's top `below` px under the pane's top, or the pane to its top. */
const scrollTo = (selector: string, below: number | null) =>
  `(() => { const element = document.querySelector(${JSON.stringify(selector)}); let pane = element?.parentElement; while (pane && pane.scrollHeight <= pane.clientHeight) pane = pane.parentElement; if (!element || !pane) return; pane.style.scrollBehavior = "auto"; pane.scrollTop = ${below === null ? "0" : `pane.scrollTop + element.getBoundingClientRect().top - pane.getBoundingClientRect().top - ${below}`}; })()`;

/** Repeats the actual pane scroll while the target settles, proving that its end is in the viewport. */
const reachEnd = (selector: string) =>
  `(() => { const element = document.querySelector(${JSON.stringify(selector)}); let pane = element?.parentElement; while (pane && pane.scrollHeight <= pane.clientHeight) pane = pane.parentElement; if (!element || !pane) return false; pane.style.scrollBehavior = "auto"; pane.scrollTop += element.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom; return element.getBoundingClientRect().bottom <= innerHeight; })()`;

const html = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * The Template tab in each of the mock's states and from the 6 Nov snapshot as recorded, on the
 * packaged smoke's schema-valid base: the top of the tab, then for Live its lower part and the
 * indexer row opened in place.
 */
export async function captureRollout(
  window: BrowserWindow,
  snapshot: ViewSnapshot,
  output: string,
  designPath: string,
  appearance: "light" | "dark",
  rendered: (condition: string) => Promise<void>,
  fixture: (snapshot: ViewSnapshot) => void,
): Promise<void> {
  const root = join(dirname(designPath), "..");
  const states: States = JSON.parse(
    readFileSync(join(root, "apps/window/src/views/template/states-1210.json"), "utf8"),
  );
  const js = <T>(source: string): Promise<T> => window.webContents.executeJavaScript(source);
  const capture = async (file: string) =>
    writeFileSync(join(output, file), (await window.webContents.capturePage()).toPNG());
  const shots: string[] = [];
  let cursor = snapshot.cursor;
  await js(
    `void ((globalThis.smokeRolloutNow = Date.now), (Date.now = () => ${Date.parse(snapshot.sweptAt)}))`,
  );
  try {
    await js('location.hash = "#today/template"');
    for (const [name, mock, note] of STATES) {
      const body = inState(snapshot, states, name, ++cursor);
      const visual = body.briefing.places?.find(({ place }) => place === "engineering")?.visual;
      const move = visual?.kind === "rollout" ? visual.projection?.move : undefined;
      assert(move, `${name} has a move`);
      fixture(body);
      await rendered(
        `document.querySelector(".rollout-move h3")?.textContent === ${JSON.stringify(move.headline)} && document.querySelector(".template-own [data-section]")`,
      );
      await js(scrollTo(".rollout-move", null));
      await rendered('document.querySelector(".rollout-track").getBoundingClientRect().top >= 0');
      const stripped: boolean = await js(
        '[...document.querySelectorAll(".rollout-move button")].every((button) => button.classList.contains("ask-about"))',
      );
      assert(stripped, `${name}: the move card draws no button but Ask about this`);
      assert(await js<boolean>('!!document.querySelector(".rollout-status [data-fact=target]")'));
      if (name === "current") {
        await js('document.querySelector(".rollout-current > summary").click()');
        await rendered('document.querySelector(".rollout-current").open');
        await js(scrollTo(".rollout-track", 160));
      }
      const top = `template-${name}-1440-${appearance}.png`;
      await capture(top);
      shots.push(
        `<h2>${html(mock)}</h2><p>Compare with design/spi-code-template.html, state ${html(mock)}${note ? `: ${html(note)}` : ""}.</p><img src="${top}" alt="Template, ${html(name)}">`,
      );
      if (name !== "review") continue;
      await rendered(reachEnd(".template-own"));
      const lower = `template-review-lower-1440-${appearance}.png`;
      await capture(lower);
      shots.push(`<img src="${lower}" alt="Template, the forks and osdu-spi's own table">`);
      await js('document.querySelector(".rollout").scrollIntoView({ block: "start" })');
      await js('document.querySelector(".rollout-fork[data-rung=indexer]").click()');
      await rendered(
        'document.querySelector(".rollout-row[data-fork=indexer][data-open] + .rollout-body") && !document.querySelector(".popover")',
      );
      await js(scrollTo(".rollout-row[data-fork=indexer]", 220));
      await rendered(
        'document.querySelector(".rollout-row[data-fork=indexer] + .rollout-body").getBoundingClientRect().bottom <= innerHeight',
      );
      const opened = `template-review-indexer-1440-${appearance}.png`;
      await capture(opened);
      shots.push(
        `<p>The indexer row opened in place: compare with the mock's open row in Live.</p><img src="${opened}" alt="Template, indexer opened">`,
      );
      await js('document.querySelector(".rollout-fork[data-rung=indexer]").click()');
      await rendered('!document.querySelector(".rollout-row[data-open]")');
    }
    cursor += 1;
    const oldBody = asOldSnapshot(snapshot, cursor);
    const oldVisual = oldBody.briefing.places?.find(({ place }) => place === "engineering")?.visual;
    const oldMove = oldVisual?.kind === "rollout" ? oldVisual.projection?.move : undefined;
    assert(oldMove?.headline, "6 Nov old snapshot has a move headline");
    fixture(oldBody);
    await rendered(
      `document.querySelector(".rollout-move h3")?.textContent === ${JSON.stringify(oldMove.headline)} && !document.querySelector(".rollout-status") && document.querySelector(".template-own [data-section]")`,
    );
    assert(await js<boolean>('!document.querySelector(".template-version, .rollout-changes")'));
    await js(scrollTo(".rollout-move", null));
    const old = `template-old-1440-${appearance}.png`;
    await capture(old);
    shots.push(
      `<h2>6 Nov snapshot, as recorded</h2><p>No status, target, lanes, changes, tags or waves: the tab draws core's stages, gates and move alone.</p><img src="${old}" alt="Template from the 6 Nov snapshot">`,
    );
    writeFileSync(
      join(output, `template-${appearance}.html`),
      `<!doctype html><meta charset="utf-8"><title>Template, ${appearance}</title><style>img{max-width:100%;display:block;margin:8px 0 24px}</style><p>Each capture beside the mock state it compares with (design/spi-code-template.md T1, T2, T4, T8, T10, T15, T17).</p>${shots.join("")}`,
    );
  } finally {
    fixture({ ...snapshot, cursor: cursor + 1 });
    await js("void (Date.now = globalThis.smokeRolloutNow)");
    await js('location.hash = "#today"');
    await rendered('document.querySelector(".today")');
  }
}
