// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import { watchStore } from "../store/watch.js";
import { fixtureLoader } from "../test-utils/harness.js";
import { WATCH_SNAPSHOTS } from "../test-utils/watch-fixtures.test-helper.js";
import { plainTitle } from "../text.js";
import { clockTime } from "../time.js";
import snapshot1116 from "../views/today/snapshot-1116.json?raw";
import {
  assertRules,
  container,
  emoji,
  open,
  shellHooks,
  todayLabelled,
  violations,
} from "./text-rules.test-helper.js";

const sweepSchedule = {
  sweepMs: 300_000,
  gitlabMs: 1_800_000,
  securityMs: 1_800_000,
  releasesMs: 3_600_000,
};

const loadFixture = fixtureLoader(readFixture);
const snapshots = WATCH_SNAPSHOTS.map((name) => ({ name, body: loadFixture(name) }));
const templateProjection = (body: ViewSnapshot | undefined) => {
  const visual = body?.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  return visual?.kind === "rollout" ? visual.projection : undefined;
};

shellHooks();

it("starts Today headlines in sentence case, except written Backlog prefixes", () => {
  const lowercase = /^\p{P}*\p{Ll}/u;
  const identifier = /^\p{P}*(?:[a-f0-9]{7,40}\b|[`@]|[\p{Ll}\d]+(?:[./_:-][\p{L}\d]|\p{Lu}))/u;
  const conventional = /^[\p{L}][\p{L}\d_-]*(?:\([^()\r\n]+\))?!?:/u;
  const recorded = {
    name: "snapshot-1116.json",
    body: ViewSnapshotSchema.parse(JSON.parse(snapshot1116)),
  };
  for (const { name, body } of [...snapshots, recorded]) {
    const rows = [
      ...(body.briefing.lines ?? []).map(({ headline }) => ({ headline, backlog: false })),
      ...(body.briefing.today?.causes?.rows ?? []).map(({ headline }) => ({
        headline,
        backlog: true,
      })),
    ];
    expect(
      rows
        .map(({ headline, backlog }) => ({ text: headline, backlog }))
        .filter(
          ({ text, backlog }) =>
            lowercase.test(text) && !identifier.test(text) && !(backlog && conventional.test(text)),
        )
        .map(({ text }) => text),
      name,
    ).toEqual([]);
  }
});

it("never joins a member's job and step with › on any fixture", () => {
  for (const { name, body } of snapshots) {
    const words = (body.briefing.lines ?? []).flatMap((line) => [
      line.headline,
      line.cause ?? "",
      line.effect ?? "",
      ...line.steps,
      ...line.members.flatMap((member) => [
        member.cause ?? "",
        member.effect ?? "",
        ...member.steps,
      ]),
    ]);
    expect(
      words.filter((text) => /\S › \S/.test(text)),
      name,
    ).toEqual([]);
  }
});

it("labels an incomplete sweep without exposing its internal state name", async () => {
  const body = structuredClone(snapshots[0]?.body);
  if (!body) throw new Error("Missing snapshot");
  const area = body.areas[0];
  if (!area) throw new Error("Missing source");
  area.envelope = {
    source: area.area,
    state: "incomplete",
    observedAt: body.sweptAt,
    completeness: { kind: "cut", read: 1, total: 3, reason: "page_limit" },
  };
  await open(body);
  expect(container.querySelector("[data-sweep-line]")?.textContent).toContain("1 incomplete");
  assertRules("Incomplete sweep");
});

it("renders the whole sweep on the Evidence page", async () => {
  const body = snapshots[0]?.body;
  if (!body) throw new Error("Missing snapshot");
  await open(body, { kind: "evidence" });
  const page = container.querySelector(".evidence-page");
  expect(page).not.toBeNull();
  if (page) assertRules("Recorded Evidence", page);
});

it("reads the Sweep budget reset and the sweep line as local clock times with ISO attributes", async () => {
  const body = snapshots[0]?.body;
  if (!body) throw new Error("Missing snapshot");
  // 23:50 in Chicago, so the reset falls on the next local day there.
  const now = Date.parse("2026-11-08T05:50:00Z");
  const resetAt = new Date(now + 32 * 60_000).toISOString();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  try {
    await open(body);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-sidebar-row="settings"]')?.click(),
    );
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] .settings-nav button')]
        .find((button) => button.textContent === "Sweep")
        ?.click(),
    );
    await act(async () =>
      watchStore.setState({
        sweep: {
          remaining: 5,
          floor: 10,
          resetAt,
          deferredAreas: [],
          nextSweepAt: null,
          schedule: sweepSchedule,
          lastSweep: null,
        },
      }),
    );
    const reset = [...document.querySelectorAll('[role="dialog"] time')].find(
      (time) => time instanceof HTMLTimeElement && time.dateTime === resetAt,
    );
    expect(reset?.textContent).toBe(clockTime(resetAt, { now, hint: false }));
    expect(reset?.textContent).toMatch(/^(\d\d-\d\d )?\d\d:\d\d$/);
    expect(clockTime(resetAt, { now, timeZone: "America/Chicago" })).toBe(
      "11-08 00:22 (in 32\u00a0min)",
    );
    await act(async () => container.querySelector<HTMLElement>("[data-sweep-line]")?.click());
    expect(
      document
        .querySelector("[data-sweep-popover] .capsule-pop-title time")
        ?.getAttribute("datetime"),
    ).toBe(body.sweptAt);
    assertRules("Sweep with a budget reset");
  } finally {
    vi.useRealTimers();
  }
});

it("cleans a Today line's headline of its job emoji", async () => {
  const body = structuredClone(snapshots.find(({ name }) => name === "snapshot-1106.json")?.body);
  const line = body?.briefing.lines?.find(({ headline }) => headline.includes("Release PR #89"));
  if (!body || !line) throw new Error("Missing recorded release line");
  await open(body);
  const headline = container.querySelector(
    `.yours-row[data-line-id="${line.id}"]:not(.yours-row--sub) .yours-what button`,
  );
  expect(line.headline).toContain("📊");
  expect(headline?.textContent).toBe("Release PR #89 fails Code Coverage");
  assertRules("Today line with recorded job emoji");
});

const GLYPHS = "› ⇣ ✕ ! ◐ ○ ⌀ ⏸ ⇡";
const PROSE = new Set([
  ...["headline", "summary", "title", "sub", "cause", "effect", "next", "text", "line", "lines"],
  ...["caveat", "note", "detail", "reason", "readyLine", "stateText", "followUp", "token"],
]);

/** Every prose string under `value` wrapped in job emoji, with the navigation glyphs after it. */
function withEmoji<T>(value: T, key = ""): T {
  if (typeof value === "string" && PROSE.has(key)) return `🚨 ${value} 📊 ${GLYPHS}` as T;
  if (Array.isArray(value)) return value.map((entry) => withEmoji(entry, key)) as T;
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, entry]) => [name, withEmoji(entry, name)]),
  ) as T;
}

it.each(snapshots.filter(({ name }) => name.startsWith("snapshot-1106")))(
  "cleans job emoji from Today's titles and aria-labels on $name, keeping the navigation glyphs",
  async ({ body }) => {
    const dressed = structuredClone(body);
    dressed.briefing = withEmoji(dressed.briefing);
    dressed.releases = withEmoji(dressed.releases);
    await open(dressed);
    const labels = [...container.querySelectorAll(todayLabelled)].flatMap((element) =>
      ["title", "aria-label"].map((name) => element.getAttribute(name) ?? ""),
    );
    expect(labels.filter((label) => emoji.test(label))).toEqual([]);
    const marked = labels.filter((label) => label.includes("⇡"));
    expect(marked.length).toBeGreaterThan(0);
    expect(marked.filter((label) => !label.includes(GLYPHS))).toEqual([]);
  },
);

it("strips injected emoji from Template's Next move and Timeline", async () => {
  const body = structuredClone(snapshots[0]?.body);
  const projection = templateProjection(body);
  if (!body || !projection) throw new Error("Missing the rollout's projection");
  projection.todo = {
    rows: [{ kind: "fork", name: "storage", tone: "behind", status: "🚨 review required" }],
  };
  projection.timeline = {
    nodes: [
      { kind: "latest", label: "latest", items: [{ title: "🐛 Fix the issue" }], groups: [] },
    ],
    notRead: [],
  };
  await open(body, { kind: "engineering-system" });
  expect(container.querySelector(".todo-status")?.textContent).toBe("review required");
  expect(container.querySelector(".tl-item-title")?.textContent).toBe("Fix the issue");
  projection.todo = {
    rows: [],
    idle: { title: "🐛 Refresh the template", note: "🚨 Review queued changes" },
  };
  await open(body, { kind: "engineering-system" });
  expect(container.querySelector(".todo-idle h3")?.textContent).toBe("Refresh the template");
  expect(container.querySelector(".todo-idle p")?.textContent).toBe("Review queued changes");
  assertRules("Template Next move with emoji");
});

it("strips injected emoji from an environment repository line", async () => {
  const body = structuredClone(snapshots[0]?.body);
  const repository = body?.briefing.repositories.rows.find(({ name }) => name === "osdu-spi-stack");
  const line = repository?.sections.flatMap(({ lines }) => lines)[0];
  if (!body || !line) throw new Error("Missing stack repository line");
  line.text = "🐛 Fix the stack";
  line.sub = "🚨 Check the build";
  await open(body, { kind: "environment" });
  await act(async () =>
    container.querySelector<HTMLButtonElement>(".env-repository-name")?.click(),
  );
  const menu = document.querySelector("[data-repository-menu]");
  expect(menu?.querySelector(".env-repo-line-text")?.textContent).toBe("Fix the stack");
  expect(menu?.querySelector(".env-repo-line small")?.textContent).toBe("Check the build");
  assertRules("Environment repository line with emoji");
});

it.each([
  ["internal", "fork_upstream stopped"],
  ["internal", "Reading the shared clone, then the clone URL"],
  ["headline", "One two three four five six seven eight nine ten eleven twelve thirteen"],
  ["placeholder", "Run logs are not available yet."],
  ["unstated", "Not stated"],
])("rejects a rendered %s source mutation", async (kind, text) => {
  const body = structuredClone(snapshots[0]?.body);
  if (!body) throw new Error("Missing snapshot");
  const projection = templateProjection(body);
  if (!projection) throw new Error("Missing the rollout's projection");
  projection.todo = { rows: [], idle: { title: text } };
  await open(body, { kind: "engineering-system" });
  expect(violations(container).some((failure) => failure.startsWith(`${kind}:`))).toBe(true);
});

it.each([
  ["empty", "<section><h3></h3><dl></dl></section>"],
  ["emoji", '<span class="tl-item-title">🐛 Fix the issue</span>'],
  ["emoji", '<dd data-field="cause">📊 Code Coverage failed</dd>'],
  ["emoji", '<p class="place-item-sub">🚨 Check the build</p>'],
  ["emoji", '<span class="yours-what"><button>📊 Code Coverage failed</button></span>'],
  ["emoji", '<span class="yours-where"><button>🔧 storage</button></span>'],
  ["emoji", '<div class="yours-head"><h2>🚨 Blocked</h2></div>'],
  [
    "headline",
    '<button data-pointer="/briefing/lines/0/headline">One two three four five six seven eight nine ten eleven twelve thirteen</button>',
  ],
  ["action", "<button>Open in inspector · Investigate, then Dispatch cascade</button>"],
  ["time", "<p>swept 2026-11-06T14:02:00Z</p>"],
  ["time", "<p>at 2026-10-12 21:58 UTC</p>"],
  ["time", "<p>swept <time>14:02</time></p>"],
  ["time", '<p>swept <time datetime="soon">14:02</time></p>'],
  [
    "strip",
    '<footer data-slot="sidebar-footer"><button data-sweep-line><span data-sweep-display>3 of 12</span></button></footer>',
  ],
  ["strip", '<span class="sidebar-mark" data-mark="count">2/5</span>'],
])("rejects a %s rule mutation", (kind, html) => {
  container.innerHTML = html;
  expect(violations(container).some((failure) => failure.startsWith(`${kind}:`))).toBe(true);
});

it("allows internal names only in Evidence, never placeholders", () => {
  container.innerHTML = "<section data-evidence><p>fork_upstream gate 3 presses cut</p></section>";
  expect(violations(container)).toEqual([]);
  container.querySelector("section")?.append("Not stated");
  expect(violations(container)).toEqual([expect.stringContaining("unstated:")]);
});

it("keeps bound time units while collapsing ordinary title whitespace", () => {
  expect(plainTitle("  Held\t 9\u00a0d 16\u00a0h \n")).toBe("Held 9\u00a0d 16\u00a0h");
});

it("strips joined emoji, modifiers, flags and keycaps without losing issue numbers", () => {
  expect(plainTitle("👩🏽‍💻 🇺🇸 1️⃣ 🔧 Fix #42 build · PR #7")).toBe("Fix #42 build · PR #7");
  expect(plainTitle("Open (📊 Code Coverage) [🔧 build 🔧]")).toBe("Open (Code Coverage) [build]");
  expect(plainTitle("🏳️‍🌈 ⚙️ Fix #42")).toBe("Fix #42");
});

it("removes subdivision flags whole, with their tag characters", () => {
  const england = "🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
  const scotland = "🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}";
  const wales = "🏴\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}";
  for (const flag of [england, scotland, wales]) {
    expect(plainTitle(`${flag} Fix #42`)).toBe("Fix #42");
    expect(plainTitle(`Fix ${flag} #42 ${flag}`)).toBe("Fix #42");
  }
  expect(plainTitle(`${england}${scotland}${wales}`)).toBe("");
  expect(plainTitle(`${england} Fix`)).not.toMatch(/[\u{E0000}-\u{E007F}]/u);
});

it("keeps text-style pictographs without U+FE0F and strips them as emoji with it", () => {
  const text = "\u26A0 \u2764 \u2600 \u2714 Check the build";
  expect(plainTitle(text)).toBe(text);
  container.innerHTML = `<dd data-field="cause">${text}</dd>`;
  expect(violations(container)).toEqual([]);
  expect(plainTitle("\u26A0\uFE0F \u2764\uFE0F \u2600\uFE0F \u2714\uFE0F Check the build")).toBe(
    "Check the build",
  );
});

it("preserves ordinary symbols and the strip and command glyphs", () => {
  const text = "© ™ ✔ › ⇣ ✕ ! ◐ ○ ⌀ ⌘";
  expect(plainTitle(text)).toBe(text);
  container.innerHTML = `<dd data-field="cause">${text}</dd>`;
  expect(violations(container)).toEqual([]);
});
