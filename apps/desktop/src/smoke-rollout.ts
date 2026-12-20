// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type TemplateProjection,
  type ViewSnapshot,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import type { BrowserWindow } from "electron";

type State = Pick<TemplateProjection, "status" | "head" | "nextSync" | "timeline" | "todo">;
type States = { anchor: string; states: Record<string, State> };

/** Each capture, and the state of the Rethink board it compares with. */
const STATES = [
  ["today", "Today (live)"],
  ["after", "After #114 merges"],
  ["released", "After 2.1.0 is released"],
  ["later", "1 commit after 2.1.0"],
  ["broke", "Something broke"],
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
function inState(snapshot: ViewSnapshot, state: State, cursor: number) {
  const body = structuredClone(snapshot);
  body.cursor = cursor;
  const visual = body.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  assert(visual?.kind === "rollout" && visual.projection, "6 Nov has a projection");
  visual.projection = { ...visual.projection, ...structuredClone(state) };
  return ViewSnapshotSchema.parse(body);
}

function asOldSnapshot(snapshot: ViewSnapshot, cursor: number): ViewSnapshot {
  const body = structuredClone(snapshot);
  body.cursor = cursor;
  const visual = body.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  assert(visual?.kind === "rollout" && visual.projection, "6 Nov has a projection");
  delete visual.projection.timeline;
  delete visual.projection.todo;
  delete visual.projection.status;
  delete visual.projection.head;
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
 * The Template tab in each of the Rethink board's five states and from a snapshot older than the
 * timeline, on the packaged smoke's schema-valid base: the top of the tab, then for Today its lower
 * part and a fork group's hover, for 1 commit after 2.1.0 its group row opened, and for Something
 * broke the forks not read.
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
    readFileSync(join(root, "apps/window/src/views/template/states-1215.json"), "utf8"),
  );
  const js = <T>(source: string): Promise<T> => window.webContents.executeJavaScript(source);
  const capture = async (file: string) =>
    writeFileSync(join(output, file), (await window.webContents.capturePage()).toPNG());
  const shots: string[] = [];
  const shot = async (file: string, alt: string, lead = "") => {
    await capture(file);
    shots.push(`${lead}<img src="${file}" alt="${html(alt)}">`);
  };
  let cursor = snapshot.cursor;
  const by = Date.parse(snapshot.sweptAt) - Date.parse(states.anchor);
  await js(
    `void ((globalThis.smokeRolloutNow = Date.now), (Date.now = () => ${Date.parse(snapshot.sweptAt)}))`,
  );
  try {
    await js('location.hash = "#today/template"');
    for (const [name, mock] of STATES) {
      const state = shifted(states.states[name], by);
      assert(state?.timeline && state.todo && state.head && state.status, `${name} is whole`);
      const { timeline, todo, head, status } = state;
      fixture(inState(snapshot, state, ++cursor));
      const next = todo.rows.length
        ? `document.querySelectorAll(".template-next tr.todo-row").length === ${todo.rows.length}`
        : `document.querySelector(".todo-idle h3")?.textContent === ${JSON.stringify(todo.idle?.title ?? "")}`;
      await rendered(
        `document.querySelector(".template-version")?.textContent === ${JSON.stringify(head.label)} && document.querySelectorAll(".template-timeline .tl-node").length === ${timeline.nodes.length} && ${next} && document.querySelector(".template-own [data-section]")`,
      );
      await js(scrollTo(".template-timeline", null));
      await rendered(
        'document.querySelector(".template-timeline").getBoundingClientRect().top >= 0',
      );
      assert.equal(
        await js<string>('document.querySelector(".template-state-word").textContent'),
        status.state === "current" ? "Current" : "Rolling out",
        `${name}: the name line says Rolling out or Current, never Stopped or Held`,
      );
      assert(
        await js<boolean>(
          '[...document.querySelectorAll(".template-cards button")].every((button) => button.matches(".template-thread-link, .todo-rollout, .todo-group, .tl-dot, .tl-group, .template-card-acts .ask-about"))',
        ),
        `${name}: the cards draw no button but Next move's Ask, the rollout thread links, a group row's toggle and the hovers`,
      );
      assert(
        await js<boolean>(
          '[...document.querySelectorAll(".template-cards a")].every((link) => link.matches(".kit-link, .today-gap"))',
        ),
        `${name}: every link out is the app's link pill`,
      );
      assert.deepEqual(
        await js<string[][]>(
          '[...document.querySelectorAll(".tl-node")].map((node) => [...node.querySelectorAll("button.tl-group")].map((pill) => pill.dataset.tone + ":" + pill.textContent))',
        ),
        timeline.nodes.map(({ groups }) => groups.map(({ tone, label }) => `${tone}:${label}`)),
        `${name}: each node holds core's fork groups in their tone`,
      );
      assert.deepEqual(
        await js<string[]>(
          '[...document.querySelectorAll(".template-next tr.todo-row")].map((row) => row.dataset.tone)',
        ),
        todo.rows.map(({ tone }) => tone),
        `${name}: Next move keeps core's urgent order`,
      );
      assert(
        await js<boolean>(
          '[".template-timeline", ".template-next", ".template-own"].every((part) => { const element = document.querySelector(part); return !element || element.scrollWidth <= element.clientWidth + 1; })',
        ),
        `${name}: nothing on the tab scrolls sideways`,
      );
      await shot(
        `template-${name}-1440-${appearance}.png`,
        `Template, ${mock}`,
        `<h2>${html(mock)}</h2><p>Compare with the Rethink board's state ${html(mock)}.</p>`,
      );
      if (name === "today") {
        await rendered(reachEnd(".template-own"));
        await shot(`template-today-lower-1440-${appearance}.png`, "Template, osdu-spi's own table");
        await js(scrollTo(".template-timeline", null));
        await js('document.querySelector(".tl-groups button.tl-group").focus()');
        await rendered(
          'getComputedStyle(document.querySelector(".tl-groups .tl-card")).display !== "none" && document.querySelector(".tl-groups .tl-card .tl-fork a.kit-link")',
        );
        await shot(
          `template-today-group-1440-${appearance}.png`,
          "Template, a fork group's hover",
          "<p>The behind group's forks on keyboard focus, one a line with its commit and PR.</p>",
        );
        await js("document.activeElement.blur()");
      }
      if (name === "later") {
        const members = todo.rows[0]?.members?.length ?? 0;
        assert(members > 1, "1 commit after 2.1.0 holds a group row");
        await js('document.querySelector(".template-next button.todo-group").click()');
        await rendered(
          `document.querySelectorAll(".template-next .todo-row--member").length === ${members}`,
        );
        await shot(
          `template-later-group-1440-${appearance}.png`,
          "Template, the group row opened",
          "<p>The 17 forks row opened to each fork, its commit and its PR.</p>",
        );
        await js('document.querySelector(".template-next button.todo-group").click()');
        await rendered('!document.querySelector(".template-next .todo-row--member")');
      }
      if (name === "broke") {
        assert.equal(
          await js<string>('document.querySelector(".tl-notread button.tl-group").textContent'),
          timeline.unread,
          "a fork not read is counted off the line",
        );
        assert(
          await js<boolean>(
            '!!document.querySelector(".template-next .todo-row[data-tone=not-read] a.today-gap")',
          ),
          "a row not read carries the Evidence link",
        );
      }
    }
    cursor += 1;
    fixture(asOldSnapshot(snapshot, cursor));
    await rendered(
      'document.querySelector(".template-not-read") && !document.querySelector(".template-timeline") && document.querySelector(".template-next .template-thread-link") && document.querySelector(".template-own [data-section]")',
    );
    assert(await js<boolean>('!document.querySelector(".template-version, .template-state")'));
    assert(
      await js<boolean>('!document.querySelector(".template-next .todo-row")'),
      "Next move holds no todo rows without core's todo",
    );
    assert.match(
      await js<string>(
        'document.querySelector(".template-next .template-thread-link").textContent',
      ),
      /^Rollout [0-9a-f]{7} ›$/u,
      "the rollout's target keeps its link",
    );
    await js(scrollTo(".template-not-read", null));
    await shot(
      `template-old-1440-${appearance}.png`,
      "Template from a snapshot older than the timeline",
      "<h2>A snapshot older than the timeline</h2><p>No timeline, todo, status or head: the name line, Not read in place of the timeline, Next move holding only the rollout's link, and osdu-spi's own table.</p>",
    );
    writeFileSync(
      join(output, `template-${appearance}.html`),
      `<!doctype html><meta charset="utf-8"><title>Template, ${appearance}</title><style>img{max-width:100%;display:block;margin:8px 0 24px}</style><p>Each capture beside the Rethink board state it compares with (design/spi-code-template.md T19 to T24).</p>${shots.join("")}`,
    );
  } finally {
    fixture({ ...snapshot, cursor: cursor + 1 });
    await js("void (Date.now = globalThis.smokeRolloutNow)");
    await js('location.hash = "#today"');
    await rendered('document.querySelector(".today")');
  }
}
