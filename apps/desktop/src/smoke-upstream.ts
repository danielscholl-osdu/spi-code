// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UpstreamPlace, ViewSnapshot } from "@spi-code/contracts";
import { widthNotUnder } from "./smoke-geometry.js";
import { assertSmokeImage } from "./smoke-report.js";
import { pageOverflow, type SmokePageContext } from "./smoke-security.js";

/** Each width of the flow, in a window that holds the 232 px sidebar and the pane's margins. */
const WIDTHS = [
  { flow: 840, viewport: 1120 },
  { flow: 520, viewport: 800 },
] as const;

/** The place with every source read: no count is at least, nothing is marked. */
function read(place: UpstreamPlace): UpstreamPlace {
  return JSON.parse(JSON.stringify(place), (key, value) =>
    key === "atLeast" ? false : key === "gaps" ? [] : key === "calm" ? "clear" : value,
  );
}

type Stage = UpstreamPlace["stages"]["queued"];
type Row = Stage["fork"]["sections"][number]["rows"][number];
type Weight = NonNullable<Row["status"][number]["chip"]>;

const FLEET = [
  "crs-catalog",
  "crs-conversion",
  "dataset",
  "entitlements",
  "file",
  "indexer",
  "indexer-queue",
  "legal",
  "notification",
  "partition",
  "register",
  "schema",
  "search",
  "secret",
  "storage",
  "unit",
  "workflow",
];
const figure = (n: number, word: string, atLeast = false) => ({ count: { n, atLeast }, word });
const forks = (n: number) => figure(n, n === 1 ? "fork" : "forks");
const page = (kind: "pr" | "issue" | "run" | "commit", label: string) => ({
  kind,
  label,
  url: `https://example.com/${kind}/${label.replace(/\W/g, "")}`,
});
const RUN = page("run", "Sync Upstream");

/** Every state of design/spi-code-upstream-queued.html, from the same rows core draws. */
function queuedStates(stage: Stage, now: number): Record<string, Stage> {
  const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  const row = (
    fork: string,
    commits: number,
    word: string,
    chip: Weight,
    detail = "",
    more: Partial<Row> = {},
  ): Row => ({
    id: `upstream:queued:${fork}`,
    icon: "upstream",
    where: { fork },
    what: figure(commits, commits === 1 ? "commit" : "commits"),
    status: [{ ...figure(1, word), chip }],
    ...(detail ? { detail } : {}),
    groups: [
      { id: `${fork}:arrives`, label: "Arrives", count: { n: 1, atLeast: false }, items: [] },
    ],
    ...more,
  });
  const pr = (fork: string, commits: number, n: number, hours: number, ...own: string[]) => {
    const [word = "Review", chip = "line", detail] = own as [string?, Weight?, string?];
    return row(fork, commits, word, chip, detail, {
      icon: "syncPr",
      ...(chip === "quiet"
        ? {}
        : { tone: chip === "work" ? ("work" as const) : ("warn" as const) }),
      link: page("pr", `PR #${n}`),
      at: at(-hours),
    });
  };
  const due = (hours: number) => ({ deadline: { at: at(hours), reason: "Before the next sync." } });
  const schema = pr("schema", 13, 123, 504, "Review", "line", "brings os-core-common 10.1.0");
  const search = pr("search", 6, 121, 504);
  const legal = row(
    "legal",
    2,
    "Arriving",
    "quiet",
    "fix(deps): update security dependency updates",
  );
  const gap = (fork: string, what: string) => ({
    id: `upstream:${fork}:${what.replaceAll(" ", "-")}`,
    text: `${fork}'s ${what}`,
  });
  const pill = (
    what: string,
    names: readonly string[],
    tone: "ok" | "warn" | "work",
    notRead?: string,
  ): Row => ({
    id: `upstream:queued:${what}`,
    icon: tone === "ok" ? "tick" : tone === "warn" ? "alert" : "upstream",
    tone,
    where: { figure: forks(names.length) },
    card: {
      tone,
      lines: names.map((fork, n) => ({
        fork,
        ...(notRead
          ? { notRead }
          : {
              run: RUN,
              at: at(tone === "work" ? -0.02 : -9),
              ...(tone === "ok" ? { syncedAt: at(-24 * (n % 5) * 7) } : {}),
            }),
      })),
    },
    what,
    status: [],
    ...(notRead ? { gaps: names.map((fork) => gap(fork, notRead)) } : {}),
  });
  const state = (
    value: [number, string, Stage["cell"]["tone"], boolean?],
    sub: Stage["cell"]["sub"],
    rows: { blocked?: Row[]; todo?: Row[]; progress?: Row[]; next?: Row[] },
    hours?: number,
    unread: string[] = [],
  ): Stage => {
    const named = Object.values(rows).flatMap((list) =>
      list.flatMap(({ where, card }) =>
        "fork" in where ? [where.fork] : (card?.lines.map(({ fork }) => fork) ?? []),
      ),
    );
    const current = FLEET.filter((fork) => ![...named, ...unread].includes(fork));
    const next = [
      ...(rows.next ?? []),
      ...(unread.length ? [pill("Not read", unread, "warn", "upstream queue")] : []),
      ...(current.length ? [pill("Up to date", current, "ok")] : []),
    ];
    const [n, word, tone, atLeast = false] = value;
    const gaps = [...(rows.next ?? []), ...next].flatMap((each) => each.gaps ?? []);
    const { blocked = [], todo = [], progress = [] } = rows;
    return {
      ...stage,
      chips: {
        blocked: { n: blocked.length, atLeast: false },
        todo: { n: todo.length, atLeast },
      },
      cell: { ...(tone ? { tone } : {}), value: figure(n, word, atLeast), sub, gaps },
      fork: {
        ...(blocked.length || todo.length ? {} : { calm: "clear" as const }),
        sections: [
          { id: "blocked" as const, label: "Blocked", rows: blocked },
          { id: "waiting" as const, label: "To do", rows: todo },
          { id: "progress" as const, label: "In progress", rows: progress },
          {
            id: "next" as const,
            label: "Next sync",
            ...(hours === undefined ? {} : { at: at(hours) }),
            rows: next,
          },
        ].filter((section) => section.rows.length > 0),
      },
    };
  };
  const todo = [schema, search];
  const running = FLEET.filter((fork) => fork !== "schema" && fork !== "search");
  return {
    now: state(
      [2, "to review", "warn"],
      [figure(1, "arriving"), figure(14, "up to date")],
      {
        todo,
        next: [legal],
      },
      0.35,
    ),
    tonight: state(
      [1, "failing", "warn"],
      [figure(2, "more to do"), figure(14, "up to date")],
      { todo: [...todo, pr("legal", 2, 126, 0.05, "Failing", "warn", "fails Sync Build")] },
      24,
    ),
    due: state(
      [2, "to review", "warn"],
      [figure(1, "arriving"), figure(14, "up to date")],
      {
        todo,
        next: [legal],
      },
      -0.2,
    ),
    early: state(
      [1, "to rule", "warn"],
      [figure(1, "more to do"), figure(1, "arriving"), figure(14, "up to date")],
      {
        todo: [
          row("search", 8, "Rule", "line", "no filter rule for renovate.json · PR #121 to review", {
            tone: "warn",
            link: page("commit", "b9a16f2"),
            ...due(0.35),
          }),
          row("schema", 13, "Upgrade", "line", "os-core-common 10.1.0", {
            tone: "warn",
            link: page("commit", "9876c7b"),
            ...due(0.35),
          }),
        ],
        next: [legal],
      },
      0.35,
    ),
    busy: state(
      [2, "stopped", "bad"],
      [
        figure(3, "to do"),
        figure(1, "in progress"),
        figure(1, "arriving"),
        figure(2, "queued"),
        figure(8, "up to date"),
      ],
      {
        blocked: [
          row(
            "file",
            4,
            "Halted",
            "bad",
            "no filter rule for schemathesis-tests · PR #119 to review",
            { tone: "bad", link: page("issue", "issue #131"), ...due(14) },
          ),
          row("unit", 3, "Failed", "bad", "", { tone: "bad", link: RUN, at: at(-9) }),
        ],
        todo: [
          pr(
            "schema",
            16,
            123,
            504,
            "Review",
            "line",
            "brings os-core-common 10.1.0 · 3 more queued",
          ),
          search,
          pr("storage", 5, 131, 26, "Failing", "warn", "os-core-common 10.1.0 does not resolve"),
        ],
        progress: [pr("dataset", 2, 52, 0.07, "Checking", "work")],
        next: [
          legal,
          row("crs-catalog", 3, "Queued", "quiet", "a cascade is active on the fork"),
          row("register", 1, "Queued", "quiet", "all dropped by the filter"),
        ],
      },
      14,
    ),
    nightly: state([2, "to review", "warn"], [figure(15, "in progress")], {
      todo,
      progress: [pill("Running", running, "work")],
    }),
    clear: state([17, "up to date", "ok"], [{ text: "no commits waiting" }], {}, 4),
    partial: state(
      [2, "to review", "warn", true],
      [
        figure(1, "arriving", true),
        figure(1, "queued"),
        figure(2, "not read"),
        figure(11, "up to date"),
      ],
      {
        todo,
        next: [
          legal,
          row("storage", 2, "Queued", "quiet", "Bump jackson to 2.21.3", {
            gaps: [gap("storage", "commit diffs")],
          }),
        ],
      },
      0.35,
      ["file", "unit"],
    ),
  };
}

/** The recorded sweep's place whole and as it was read, and Queued in each state its mock draws. */
function scenes(recorded: UpstreamPlace, now: number): Readonly<Record<string, UpstreamPlace>> {
  const clean = read(recorded);
  const queued = Object.entries(queuedStates(clean.stages.queued, now)).map(
    ([name, stage]): [string, UpstreamPlace] => {
      const place = structuredClone(clean);
      place.stages.queued = stage;
      place.opens = "queued";
      place.gaps = stage.cell.gaps;
      return [`queued ${name}`, place];
    },
  );
  return { clean, ...Object.fromEntries(queued), "as recorded": recorded };
}

/** Each cell holds its parts apart, and each arrowhead stops short of the next cell. */
export const UPSTREAM_FLOW = `(() => {
  const found = [];
  const box = (item) => item.getBoundingClientRect();
  const cells = [...document.querySelectorAll(".upstream-flow .fleet-cell")];
  const arrows = [...document.querySelectorAll(".upstream-flow .fleet-arrow")];
  if (cells.length !== 3 || arrows.length !== 2) return [cells.length + " cells, " + arrows.length + " arrows"];
  for (const cell of cells) {
    const name = cell.dataset.station;
    const parts = [".today-tile", ".fleet-label > span", ".today-gap", ".fleet-value", ".fleet-sub"]
      .map((part) => [part, cell.querySelector(part)]).filter(([, item]) => item);
    for (const [part, item] of parts) {
      const a = box(item), b = box(cell);
      if (a.left < b.left - 1 || a.right > b.right + 1 || a.top < b.top - 1 || a.bottom > b.bottom + 1)
        found.push(name + " " + part + " leaves its cell");
    }
    for (const [at, [part, item]] of parts.entries())
      for (const [other, next] of parts.slice(at + 1)) {
        const a = box(item), b = box(next);
        if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1)
          found.push(name + " " + part + " overlaps " + other);
      }
  }
  for (const [at, arrow] of arrows.entries()) {
    const a = box(arrow), from = box(cells[at]), to = box(cells[at + 1]);
    if (a.left < from.right - 1 || a.right > to.left - 1)
      found.push("arrow " + at + " at " + a.left + ".." + a.right + " is not between " + from.right + " and " + to.left);
  }
  return found;
})()`;

const PANE = ".upstream-pane";

/** The open card stays inside its pane, and every fork it counts is a line in it. */
const CARD_FITS = `(() => {
  const card = document.querySelector("${PANE} .row-card[data-shown]");
  const body = card.querySelector(".row-card-body").getBoundingClientRect();
  const found = [];
  if (body.left < 0 || body.right > innerWidth || body.top < 0 || body.bottom > innerHeight)
    found.push("the card is at " + [body.left, body.top, body.right, body.bottom].map(Math.round).join(", "));
  const count = Number.parseInt(card.querySelector(".row-card-pill").textContent, 10);
  const lines = card.querySelectorAll(".row-card-line[data-fork]").length;
  if (lines !== count) found.push(lines + " lines for " + count + " forks");
  return found;
})()`;

/** Upstream clean, in each of Queued's states, as recorded and on a first read, at 840 and 520 px in both themes. */
export async function captureUpstream(
  context: SmokePageContext,
  snapshot: ViewSnapshot,
  progress: unknown,
): Promise<string[]> {
  const { window, output, rendered, fixture, setupState } = context;
  assert(snapshot.upstreamPlace, "The recorded sweep has an Upstream place");
  const js = <T>(source: string): Promise<T> => window.webContents.executeJavaScript(source);
  const place = snapshot.upstreamPlace;
  const tree = [
    ...snapshot.tree,
    ...FLEET.map((fork) => ({ id: `service:${fork}`, status: "fresh" as const })).filter(
      ({ id }) => !snapshot.tree.some((node) => node.id === id),
    ),
  ];
  const files: string[] = [];
  let cursor: number = snapshot.cursor;
  const capture = async (name: string, where: string) => {
    assert.deepEqual(await js(pageOverflow(PANE)), [], `Upstream ${where}`);
    const image = await window.webContents.capturePage();
    const png = image.toPNG();
    const file = `upstream-${name.replaceAll(" ", "-")}.png`;
    assertSmokeImage(file, { ...image.getSize(), bitmap: image.toBitmap(), bytes: png.length });
    writeFileSync(join(output, file), png);
    files.push(file);
  };
  for (const theme of ["light", "dark"] as const) {
    for (const { flow, viewport } of WIDTHS) {
      window.setContentSize(viewport, 800);
      await js(`{
        localStorage.removeItem("spi-code.panes");
        localStorage.setItem("spi-code.appearance", ${JSON.stringify(theme)});
        location.hash = "#upstream";
      }`);
      const loaded = once(window.webContents, "did-finish-load");
      window.webContents.reload();
      await loaded;
      await rendered('document.querySelector(".shell [data-sidebar-row=settings]")');
      fixture("setup.state", setupState);
      fixture("sweep.progress", progress);
      await rendered(
        `document.querySelector("${PANE} .today-calm")?.textContent === "Reading the fleet."`,
      );
      assert.equal(await js(`document.querySelector("${PANE} .fleet") === null`), true);
      const at = `${flow}-${theme}`;
      await capture(`first-read-${at}`, `first read ${at}`);
      const states = Object.entries(scenes(place, await js<number>("Date.now()")));
      for (const [name, place] of states) {
        fixture("view.snapshot", { ...snapshot, tree, upstreamPlace: place, cursor: ++cursor });
        await js('location.hash = "#today"');
        await rendered('document.querySelector(".today .place-reading")');
        await js(`location.hash = "#upstream/${place.opens}"`);
        await rendered(
          `location.hash === "#upstream" && document.querySelector('${PANE} [data-station="${place.opens}"] .fleet-hit[aria-pressed=true]')`,
        );
        const where = `${name} ${at}`;
        const fleet = `document.querySelector("${PANE} .fleet").getBoundingClientRect().width`;
        const scale = await js<number>("devicePixelRatio");
        let drawn = await js<number>(fleet);
        // At a fractional ratio the flow moves in device pixels and may never measure the flow
        // exactly, so it takes the first width not under it.
        for (let attempt = 0; attempt < 3 && !widthNotUnder(drawn, flow, scale); attempt++) {
          const width = window.getContentSize()[0] ?? viewport;
          window.setContentSize(
            drawn < flow
              ? width + Math.ceil(flow - drawn)
              : width - Math.max(1, Math.floor(drawn - flow)),
            800,
          );
          await rendered(`${fleet} !== ${drawn}`);
          drawn = await js<number>(fleet);
        }
        assert(
          widthNotUnder(drawn, flow, scale),
          `Upstream flow ${where} is ${drawn} at ${scale}x`,
        );
        assert.deepEqual(await js(UPSTREAM_FLOW), [], `Upstream flow ${where}`);
        await capture(`${name}-${at}`, where);
        if (name.startsWith("queued ")) {
          const pill = `document.querySelector("${PANE} .row-card-pill")`;
          if (!(await js(`${pill} !== null`))) continue;
          await js(`${pill}.scrollIntoView({ block: "nearest" }); ${pill}.click()`);
          await rendered(`document.querySelector("${PANE} .row-card[data-shown]")`);
          assert.deepEqual(await js(CARD_FITS), [], `Upstream card ${where}`);
          await capture(`${name}-card-${at}`, `card ${where}`);
          continue;
        }
        for (const stage of ["open", "queued", "synced"] as const)
          for (const tab of ["By change", "By fork"]) {
            await js(
              `document.querySelector('${PANE} [data-station="${stage}"] .fleet-hit').click()`,
            );
            await js(
              `[...document.querySelectorAll("${PANE} [role=tab]")].find(({ textContent }) => textContent.startsWith(${JSON.stringify(tab)})).click()`,
            );
            await rendered(
              `document.querySelector("${PANE} [role=tab][aria-selected=true]")?.textContent.startsWith(${JSON.stringify(tab)})`,
            );
            await js(`document.querySelector("${PANE} .yours-head-button")?.click()`);
            await rendered("true");
            assert.deepEqual(await js(pageOverflow(PANE)), [], `Upstream ${stage} ${tab} ${where}`);
          }
      }
    }
  }
  window.setContentSize(740, 800);
  writeFileSync(
    join(output, "upstream.html"),
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>Upstream</title>
<style>body{font:14px system-ui;margin:24px}figure{margin:24px 0}img{max-width:100%}</style>
<h1>Upstream</h1><p>Compare with design/spi-code-upstream.html; design/spi-code-upstream.md wins where they differ.</p>
${files.map((file) => `<figure><figcaption>${file}</figcaption><img src="${file}" alt="${file}"></figure>`).join("\n")}`,
  );
  return files;
}
