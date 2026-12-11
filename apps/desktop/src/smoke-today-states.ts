// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import {
  type FlowBoxes,
  type FlowCellProbes,
  flowBoxFaults,
  flowBoxProbeScript,
  flowContentFaults,
  flowContentProbeScript,
  flowWidthProbeScript,
  mainArrowFaults,
  type RailProbe,
  railFaults,
  railProbeScript,
} from "./smoke-flow-rail.js";
import { flowViewport } from "./smoke-geometry.js";
import {
  captureTodayFrame,
  PENDING_URL,
  pendingThread,
  showToday,
  type TodayCaptureContext,
} from "./smoke-today.js";

type State = {
  id: string;
  hash: string;
  morning: (calm: ViewSnapshot, busy: ViewSnapshot) => ViewSnapshot;
  threads?: (snapshot: ViewSnapshot) => unknown[];
  /** A script the capture waits on, true once the state draws. */
  drawn: string;
  /** What the capture does to the drawn state, and checks, before it is taken. */
  act?: (context: TodayCaptureContext, snapshot: ViewSnapshot) => Promise<void>;
};

/** Quiet: Blocked and To do both empty, one line in their place. */
function quiet(calm: ViewSnapshot, partial = false) {
  const snapshot = structuredClone(calm);
  snapshot.briefing.lines = [];
  const today = snapshot.briefing.today;
  const fleet = today?.fleet;
  assert(fleet, "A quiet Today needs its fleet");
  fleet.forks.stopped = [];
  for (const station of fleet.stations) {
    if (!partial && station.id !== "main") {
      station.count = 0;
      station.forks = [];
      station.inProgress = [];
      station.waitingOnClock = [];
      station.waitingOnPerson = [];
      if (station.id === "upstream") station.behind = [];
    }
    station.stopped = [];
    station.red = [];
    if (!partial) station.notRead = [];
  }
  if (!partial) fleet.environment.notRead = [];
  if (!partial) fleet.environment.lanes = 0;
  if (!partial) today.moving = [];
  const template = fleet.doors.find(({ id }) => id === "template");
  assert(template, "A quiet Today needs its Template door");
  template.count = 0;
  template.forks = [];
  delete template.owed;
  if (!partial) {
    for (const door of fleet.doors) {
      door.count = 0;
      door.forks = [];
      delete door.target;
    }
    template.notRead = [];
    template.coverage = {
      target: "1a4730d",
      merged: fleet.forks.yours.length + fleet.forks.rest.forks.length,
      checking: 0,
      of: fleet.forks.yours.length + fleet.forks.rest.forks.length,
      read: true,
      complete: true,
    };
  }
  if (!partial) {
    const names = [...fleet.forks.yours, ...fleet.forks.rest.forks];
    const syncHistory = today.history.rows.find(({ workflow }) => workflow === "sync");
    if (syncHistory)
      syncHistory.counts = [
        {
          kind: "empty",
          label: "nothing new",
          count: names.length,
          tone: "neutral",
          names,
          urls: [],
        },
      ];
  }
  const templateHistory = today.history.rows.find(({ workflow }) => workflow === "template");
  assert(templateHistory, "A quiet Today needs its Sync Template history");
  const merged = [...new Set(templateHistory.counts.flatMap(({ names }) => [...names]))];
  templateHistory.counts = [
    {
      kind: "done",
      label: "merged",
      count: merged.length,
      tone: "ok",
      names: merged,
      urls: [],
    },
  ];
  const engineering = snapshot.briefing.places?.find(({ place }) => place === "engineering");
  if (engineering?.visual?.kind !== "rollout")
    throw new Error("A quiet Today needs its Template rollout");
  const rollout = engineering.visual;
  rollout.slots = rollout.slots.map((slot) => ({
    ...slot,
    state: "done",
    text: `${slot.service}: verified on ${rollout.target}`,
  }));
  snapshot.provenance = snapshot.provenance.filter(
    ({ path }) => !path.startsWith("/briefing/lines/"),
  );
  return snapshot;
}

function partlyRead(calm: ViewSnapshot) {
  const original = structuredClone(calm.briefing.today);
  const snapshot = quiet(calm);
  const fleet = snapshot.briefing.today?.fleet;
  const history = snapshot.briefing.today?.history;
  assert(fleet && history && original, "A partly-read Today needs its fleet and history");
  const main = fleet.stations.find(({ id }) => id === "main");
  assert(main, "A partly-read Today needs Main");
  main.count = 12;
  main.forks = main.forks.slice(0, 12);
  main.notRead = ["file"];
  const originalTemplate = original.history.rows.find(({ workflow }) => workflow === "template");
  assert(originalTemplate, "A partly-read Today needs its original Template history");
  history.rows = history.rows.map((row) =>
    row.workflow === "template" ? structuredClone(originalTemplate) : row,
  );
  fleet.environment.notRead = ["file"];
  const text = "file's Main and deployment";
  fleet.gaps = [
    {
      id: "file",
      fork: "file",
      parts: ["Main", "deployment"],
      text,
    },
  ];
  fleet.notRead = [text];
  return snapshot;
}

/** Main red on two forks, the rest green. */
function mainRed(_calm: ViewSnapshot, busy: ViewSnapshot) {
  const snapshot = structuredClone(busy);
  const main = snapshot.briefing.today?.fleet?.stations.find(({ id }) => id === "main");
  assert(main && main.forks.length > 2, "Main red needs the busy morning's Main figure");
  main.stopped = main.forks.slice(0, 2);
  main.count = main.forks.length - 2;
  main.forks = main.forks.slice(2);
  const fleet = snapshot.briefing.today?.fleet;
  assert(fleet, "Main red needs its fleet");
  fleet.forks.stopped = [...new Set(fleet.stations.flatMap(({ stopped }) => stopped))];
  fleet.environment = {
    state: "maintenance",
    version: "v0.35.3",
    lanes: 0,
    notRead: [],
  };
  const held = new Set([...fleet.forks.yours, ...main.stopped]);
  fleet.forks.yours = main.forks.concat(main.stopped).filter((fork) => held.has(fork));
  fleet.forks.rest.forks = fleet.forks.rest.forks.filter((fork) => !held.has(fork));
  Object.assign(snapshot.briefing.environment, {
    deployable: "no",
    status: { state: "maintenance", label: "Maintenance" },
  });
  for (const { service, home } of snapshot.services ?? []) {
    const station = home?.stations.find(({ id }) => id === "main");
    if (!home || !station || !main.stopped.includes(service)) continue;
    Object.assign(station, { state: "stopped", word: "Red" });
    home.mark = {
      kind: "count",
      count: (home.mark.kind === "count" ? home.mark.count : 0) + 1,
      tone: "error",
    };
  }
  const line = snapshot.briefing.lines?.find(({ section }) => section === "blocked");
  const fork = main.stopped[0];
  const member = line?.members[0];
  assert(line && fork && member, "Main red needs a Blocked line to become its Main row");
  const { station: _station, ...base } = member;
  const members = [
    ...main.stopped.map((name, at) => ({
      ...base,
      id: `main:${name}`,
      ids: [`main:${name}`],
      fork: name,
      cause: "Main is failing.",
      effect: "",
      steps: [],
      ...(at ? { primary: undefined } : {}),
    })),
  ].map((item) => {
    const { primary, ...rest } = item;
    return primary ? item : rest;
  });
  snapshot.briefing.lines = [
    ...(snapshot.briefing.lines ?? []),
    {
      ...structuredClone(line),
      id: "blocked:main",
      subject: "2 forks",
      headline: "Main build failed",
      what: "Main",
      detail: main.stopped.join(", "),
      status: [{ n: 2, word: "failing" }],
      forks: main.stopped,
      members,
    },
  ];
  return snapshot;
}

/** A real busy rollout with its six waiting forks split into two owed stages. */
function twoPairBusy(busy: ViewSnapshot) {
  const snapshot = structuredClone(busy);
  const line = snapshot.briefing.lines?.find(({ rollout }) => rollout);
  const template = snapshot.briefing.today?.fleet?.doors.find(({ id }) => id === "template");
  const review = line?.rollout?.tally?.find(({ state }) => state === "to-review");
  assert(line && template && review && review.forks.length > 2, "Busy holds a real rollout");
  const dispatch = review.forks.slice(0, 2);
  review.forks = review.forks.slice(2);
  line.rollout?.tally?.push({ state: "to-dispatch", forks: dispatch });
  line.status = [
    { n: dispatch.length, word: "to dispatch" },
    { n: review.forks.length, word: "to review" },
  ];
  template.owed = { dispatch: dispatch.length, review: review.forks.length };
  return snapshot;
}

function rowProbe(busy: ViewSnapshot) {
  const snapshot = twoPairBusy(busy);
  const rollout = snapshot.briefing.lines?.find((line) => line.rollout);
  const [source] = rollout?.members ?? [];
  assert(rollout && source, "The row probe has a rollout with a source");
  rollout.status = [
    { n: 12, word: "to dispatch" },
    { n: 4, word: "to review" },
  ];
  source.evidence.notRead = ["the template read"];
  const line = snapshot.briefing.lines?.find(
    ({ members, rollout }) => members.length === 1 && !rollout,
  );
  const member = line?.members[0];
  assert(line && member, "The row capture has a single-fork row for a long Where name");
  const fork = "storage-with-an-unbroken-long-service-name";
  line.subject = fork;
  line.forks = [fork];
  member.fork = fork;
  return snapshot;
}

/** One integration source is not read on the busy fleet; all other reads stay complete. */
function oneUnreadBusy(busy: ViewSnapshot) {
  const snapshot = twoPairBusy(busy);
  const fleet = snapshot.briefing.today?.fleet;
  const integration = fleet?.stations.find(({ id }) => id === "integration");
  const fork = integration?.forks[0];
  const line = snapshot.briefing.lines?.find(({ members }) =>
    members.some(({ station }) => station === "integration"),
  );
  const member = line?.members.find(({ station }) => station === "integration");
  assert(integration && fleet && fork && member, "Busy has an integration source to leave unread");
  integration.notRead = [fork];
  member.evidence.notRead = ["the integration read"];
  fleet.gaps = [
    { id: "integration-read", fork, parts: ["Integration"], text: `${fork}'s integration PRs` },
  ];
  fleet.notRead = [`${fork}'s integration PRs`];
  return snapshot;
}

function running(calm: ViewSnapshot) {
  const snapshot = quiet(calm);
  const fleet = snapshot.briefing.today?.fleet;
  const main = fleet?.stations.find(({ id }) => id === "main");
  const fork = main?.forks[0];
  assert(fleet && main && fork, "A running capture needs a Main fork");
  main.forks = main.forks.slice(1);
  main.count = main.forks.length;
  main.inProgress = [fork];
  const integration = fleet.stations.find(({ id }) => id === "integration");
  const template = fleet.doors.find(({ id }) => id === "template");
  assert(integration && template, "A running capture needs Integration and Template");
  integration.count = 1;
  integration.forks = ["search"];
  integration.inProgress = ["search"];
  snapshot.briefing.today?.moving.push(
    {
      id: `main:${fork}`,
      label: "Main",
      place: "line",
      time: "Now",
      count: 1,
      names: [fork],
      noun: "Main",
      station: "main",
      fork,
    },
    {
      id: "integration:search",
      label: "Integration",
      place: "line",
      time: "Now",
      count: 1,
      names: ["search"],
      noun: "Integration",
      station: "integration",
      fork: "search",
    },
    {
      id: "template:unit",
      label: "Template sync",
      place: "engineering",
      time: "Now",
      count: 1,
      names: ["unit"],
      noun: "Template sync",
      fork: "unit",
    },
  );
  return snapshot;
}

function busyFlow(busy: ViewSnapshot) {
  const snapshot = structuredClone(busy);
  const fleet = snapshot.briefing.today?.fleet;
  assert(fleet, "A busy flow needs its fleet");
  fleet.environment.version = "v0.35.5";
  fleet.environment.lanes = 1;
  fleet.environment.notRead = ["file"];
  fleet.gaps = [
    {
      id: "file",
      fork: "file",
      parts: ["deployment"],
      text: "file's deployment",
    },
  ];
  fleet.notRead = ["file's deployment"];
  return snapshot;
}

function longFlow(busy: ViewSnapshot) {
  const snapshot = busyFlow(busy);
  const fleet = snapshot.briefing.today?.fleet;
  assert(fleet, "A long flow needs its fleet");
  const names = [...fleet.forks.yours, ...fleet.forks.rest.forks].slice(0, 13);
  assert.equal(names.length, 13, "A long flow needs 13 forks");
  const upstream = fleet.stations.find(({ id }) => id === "upstream");
  const integration = fleet.stations.find(({ id }) => id === "integration");
  const main = fleet.stations.find(({ id }) => id === "main");
  assert(upstream && integration && main, "A long flow needs all stations");
  Object.assign(upstream, {
    count: 13,
    forks: names,
    stopped: [],
    red: [],
    inProgress: [],
    waitingOnClock: [],
    waitingOnPerson: [],
    behind: names,
    notRead: [],
  });
  Object.assign(integration, {
    count: 12,
    forks: names.slice(0, 12),
    stopped: names.slice(0, 12),
    red: names.slice(0, 12),
    inProgress: [],
    waitingOnClock: [],
    waitingOnPerson: [],
    notRead: ["file"],
  });
  Object.assign(main, {
    count: 12,
    forks: names.slice(0, 12),
    stopped: ["unit"],
    red: [],
    inProgress: [],
    waitingOnClock: [],
    waitingOnPerson: [],
    notRead: ["file"],
  });
  fleet.environment = {
    state: "ready",
    version: "v0.35.5",
    lanes: 1,
    notRead: [],
  };
  fleet.gaps = [
    { id: "file-main", fork: "file", parts: ["Main"], text: "file's Main" },
    {
      id: "file-integration",
      fork: "file",
      parts: ["Integration"],
      text: "file's Integration",
    },
  ];
  fleet.notRead = fleet.gaps.map(({ text }) => text);
  return snapshot;
}

/** Busy with a running Automation row carrying its link, a gap and its age. */
function nowRow(_calm: ViewSnapshot, busy: ViewSnapshot) {
  const snapshot = structuredClone(busy);
  const today = snapshot.briefing.today;
  assert(today, "The busy morning carries Today");
  today.moving.unshift({
    id: "smoke-now",
    label: "search",
    place: "line",
    time: "Now",
    count: 1,
    names: ["search"],
    what: "Integration PR checks rerunning",
    fork: "search",
    link: {
      label: "Integration checks run",
      url: "https://github.com/fixture/search/actions/runs/7",
      kind: "run",
    },
    age: "25m",
    notRead: ["search"],
  });
  return snapshot;
}

/** The first Blocked or To do group that is not the rollout. */
function plainGroup(snapshot: ViewSnapshot) {
  const line = snapshot.briefing.lines?.find(
    ({ section, members, rollout }) =>
      (section === "blocked" || section === "waiting") && members.length > 1 && !rollout,
  );
  assert(line, "An opened group needs a non-rollout line with more than one member");
  return line;
}

/** Opens the group in place and checks it draws one subrow per member, in core's order. */
async function openGroup(context: TodayCaptureContext, snapshot: ViewSnapshot) {
  const { window, rendered } = context;
  const line = plainGroup(snapshot);
  const group = `document.querySelector('.today .yours-line[data-line="${line.id}"]')`;
  await window.webContents.executeJavaScript(
    `${group}.querySelector(".yours-row:not(.yours-row--sub) .yours-what button").click()`,
  );
  await rendered(
    `${group}?.matches("[data-expanded]") && ${group}.querySelector(".yours-row--sub")`,
  );
  const subrows: { id: string; fork: string }[] = await window.webContents.executeJavaScript(
    `[...${group}.querySelectorAll(".yours-row--sub")].map(row => ({
      id: row.dataset.itemId ?? "",
      fork: row.querySelector(".yours-where")?.textContent.trim() ?? "",
    }))`,
  );
  assert.deepEqual(
    subrows,
    line.members.map(({ id, fork }) => ({ id, fork })),
    `Opened group ${line.id} draws one subrow per member`,
  );
}

/** Busy with its Blocked line due before the next upstream sync. */
function blockedDue(_calm: ViewSnapshot, busy: ViewSnapshot) {
  const snapshot = structuredClone(busy);
  const blocked = snapshot.briefing.lines?.find(({ section }) => section === "blocked");
  const due = snapshot.briefing.lines?.find(({ deadline }) => deadline)?.deadline;
  assert(blocked && due, "A Blocked deadline needs a Blocked line and a deadline to borrow");
  blocked.deadline = due;
  return snapshot;
}

const BLOCKED_DUE = `document.querySelector('.today [data-section=blocked] .yours-due[data-tone="bad"]')`;
const BLOCKED_HEAD =
  "document.querySelector('.today [data-section=blocked] .yours-what .yours-head-button')";

/** Tabs to the red chip from its row's headline and checks its reason shows on focus. */
async function focusDue(context: TodayCaptureContext) {
  const { window, rendered } = context;
  window.webContents.focus();
  const atHead = async () =>
    (await window.webContents.executeJavaScript(
      `document.activeElement === ${BLOCKED_HEAD}`,
    )) as boolean;
  const atDue = async () =>
    (await window.webContents.executeJavaScript(
      `document.activeElement === ${BLOCKED_DUE}`,
    )) as boolean;
  // sendInputEvent returns before the page moves focus, so a check made at once reads the last stop.
  const tab = async () => {
    await window.webContents.executeJavaScript("window.smokeFocus = document.activeElement; 0");
    window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Tab" });
    window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Tab" });
    const moved = await window.webContents.executeJavaScript(`new Promise((resolve) => {
      const end = performance.now() + 5000;
      const look = () => {
        const moved = document.activeElement !== window.smokeFocus;
        if (moved || performance.now() > end) resolve(moved);
        else setTimeout(look, 5);
      };
      look();
    })`);
    assert.equal(moved, true, "Tab moves the focus");
  };
  for (let key = 0; key < 100 && !(await atHead()); key++) await tab();
  assert.equal(await atHead(), true, "Tab reaches the Blocked row's headline");
  for (let key = 0; key < 20 && !(await atDue()); key++) await tab();
  assert.equal(await atDue(), true, "Tab reaches the Blocked row's deadline from its headline");
  await rendered(
    `document.activeElement === ${BLOCKED_DUE} && ${BLOCKED_DUE}.matches(":focus-visible")`,
  );
  const [tip, shown]: [string, string] = await window.webContents.executeJavaScript(
    `[${BLOCKED_DUE}.dataset.tip, getComputedStyle(${BLOCKED_DUE}, "::after").content]`,
  );
  assert.match(tip, /\p{L}/u, "The Blocked deadline chip carries its reason");
  assert.equal(shown, JSON.stringify(tip), "The Blocked deadline chip shows its reason on focus");
}

const STATES: readonly State[] = [
  {
    id: "today-quiet",
    hash: "#today",
    morning: (calm) => quiet(calm),
    drawn:
      'document.querySelector(".today .today-calm")?.textContent.trim() === "No action needed"',
  },
  {
    id: "today-main-red",
    hash: "#today",
    morning: mainRed,
    drawn:
      'document.querySelector(".today .fleet-cell[data-station=main]")?.dataset.tone === "bad" && document.querySelector(".today .fleet-cell[data-station=main] .fleet-value")?.textContent.replace(/\\u00a0/g, " ").trim() === "2 failing"',
  },
  {
    id: "today-integration-filter",
    hash: "#today/yours/integration",
    morning: (_calm, busy) => busy,
    drawn:
      'document.querySelector(".today .fleet-cell[data-station=integration] .fleet-hit[aria-pressed=true]") && /^Integration · /.test(document.querySelector(".today .today-filter-scope")?.textContent ?? "")',
  },
  {
    id: "today-pending-now",
    hash: "#today",
    morning: nowRow,
    threads: pendingThread,
    drawn: `(() => {
      const row = document.querySelector('.today [data-section=moving] .yours-row[data-row="smoke-now"]');
      return document.querySelector('.today .yours-row[data-state=pending][data-request="${PENDING_URL}"]') &&
        row?.querySelector(".yours-n1")?.textContent === "1+running" &&
        row.querySelector(".yours-open a") && row.querySelector(".yours-status .today-gap") &&
        row.querySelector(".yours-when")?.textContent === "25m ago";
    })()`,
  },
  {
    id: "today-group-open",
    hash: "#today",
    morning: (_calm, busy) => busy,
    drawn: 'document.querySelector(".today [data-section=waiting] .yours-line[data-line]")',
    act: openGroup,
  },
  {
    id: "today-blocked-due",
    hash: "#today",
    morning: blockedDue,
    drawn: BLOCKED_DUE,
    act: focusDue,
  },
];

/** Today's header and flow states the mornings don't show, each at 1440 in light. */
export async function captureTodayStates(
  context: TodayCaptureContext,
  calm: ViewSnapshot,
  busy: ViewSnapshot,
): Promise<string[]> {
  const { window, output, rendered, fixture } = context;
  const files: string[] = [];
  window.setContentSize(1440, 800);
  for (const state of STATES) {
    const snapshot = state.morning(calm, busy);
    await showToday(context, snapshot, state.hash, "light", 1440);
    if (state.threads) fixture("threads.result", { threads: state.threads(snapshot) });
    await rendered(state.drawn);
    await state.act?.(context, snapshot);
    const file = `${state.id}-1440-light.png`;
    await captureTodayFrame(context, join(output, file));
    console.log(`Packaged Today ${state.id}/1440/light`);
    files.push(file);
  }
  if (STATES.some(({ threads }) => threads)) fixture("threads.result", { threads: [] });
  return files;
}

const SHARED_CENTRES = [
  { name: "full", viewport: 1440 },
  { name: "840", viewport: 1072 },
  { name: "520", viewport: 752 },
] as const;

/** The three surfaces this bead changes, in both shipped palettes, themes and centre widths. */
export async function captureTodayShared(
  context: TodayCaptureContext,
  snapshots: { calm: ViewSnapshot; busy: ViewSnapshot; bad: ViewSnapshot },
) {
  const surfaces = [
    { id: "header", snapshot: snapshots.busy },
    { id: "calm-line", snapshot: quiet(snapshots.calm) },
    { id: "partly-read", snapshot: snapshots.bad },
    { id: "partly-read-empty", snapshot: quiet(snapshots.bad) },
  ] as const;
  const files: string[] = [];
  for (const centre of SHARED_CENTRES) {
    context.window.setContentSize(centre.viewport, 800);
    for (const appearance of ["light", "dark"] as const) {
      for (const palette of ["warm", "neutral"] as const) {
        for (const surface of surfaces) {
          await showToday(
            context,
            surface.snapshot,
            "#today",
            appearance,
            centre.viewport,
            palette,
          );
          const file = `today-shared-${surface.id}-${centre.name}-${appearance}-${palette}.png`;
          await captureTodayFrame(context, join(context.output, file));
          console.log(
            `Packaged Today shared ${surface.id}/${centre.name}/${appearance}/${palette}`,
          );
          files.push(file);
        }
      }
    }
  }
  const window = context.window;
  window.setContentSize(1440, 800);
  for (const appearance of ["light", "dark"] as const) {
    for (const from of ["pill", "triangle"] as const) {
      await showToday(context, snapshots.bad, "#today", appearance, 1440);
      if (from === "pill") {
        await window.webContents.executeJavaScript(
          'document.querySelector(".today-read-gap").click()',
        );
        await context.rendered(
          'location.hash === "#evidence?from=today" && document.querySelectorAll(".evidence-not-read li").length === 16',
        );
      } else {
        window.webContents.focus();
        await window.webContents.executeJavaScript(
          'document.querySelector(".fleet-slot .today-gap").click()',
        );
        await context.rendered("document.querySelector('[data-evidence-page]')");
        const opened = await window.webContents.executeJavaScript(`({
          hash: location.hash,
          selection: document.querySelector(".evidence-not-read [aria-current=true]")?.id ?? "",
          focused: (() => {
            const row = document.querySelector(".evidence-not-read [aria-current=true]");
            const rect = row?.getBoundingClientRect();
            return document.activeElement === row && !!rect &&
              rect.top >= 0 && rect.bottom <= innerHeight &&
              rect.left >= 0 && rect.right <= innerWidth;
          })()
        })`);
        assert(
          opened.hash.includes("sel=gap%7E") && opened.selection,
          `Triangle did not open a selected Evidence row: ${JSON.stringify(opened)}`,
        );
        assert.equal(
          opened.focused,
          true,
          `Triangle did not focus and reveal its Evidence row: ${JSON.stringify(opened)}`,
        );
      }
      const file = `today-evidence-${from}-full-${appearance}.png`;
      writeFileSync(join(context.output, file), (await window.webContents.capturePage()).toPNG());
      console.log(`Packaged Today Evidence ${from}/full/${appearance}`);
      files.push(file);
    }
  }
  return files;
}

/** Busy with legal's Main building and one lane busy on partition, wherever the snapshot says so. */
function busyNow(busy: ViewSnapshot): ViewSnapshot {
  const snapshot = structuredClone(busy);
  const today = snapshot.briefing.today;
  const main = today?.fleet?.stations.find(({ id }) => id === "main");
  const station = snapshot.services
    ?.find(({ service }) => service === "legal")
    ?.home?.stations.find(({ id }) => id === "main");
  assert(today?.fleet && main && station, "Busy reads legal's Main");
  assert(main.forks.includes("legal"), "Legal's Main passes on busy");
  main.forks = main.forks.filter((fork) => fork !== "legal");
  main.count = main.forks.length;
  main.inProgress = ["legal"];
  Object.assign(station, { state: "in-progress", word: "Building" });
  today.fleet.environment.lanes = 1;
  snapshot.briefing.environment.status = {
    state: "in-use",
    label: "In use",
    live: [{ fork: "partition", id: "smoke-lane" }],
  };
  const row = { place: "line", time: "Now", count: 1 } as const;
  today.moving.unshift(
    {
      ...row,
      id: "lanes",
      label: "Lanes",
      names: ["partition"],
      noun: "Environment lane",
      station: "environment",
    },
    {
      ...row,
      id: "main:legal",
      label: "Main",
      names: ["legal"],
      noun: "Main",
      station: "main",
      fork: "legal",
    },
  );
  return ViewSnapshotSchema.parse(snapshot);
}

/** Calm with both template PRs merged and file's pull requests and deployment not read. */
function emptyPartlyRead(calm: ViewSnapshot): ViewSnapshot {
  const snapshot = structuredClone(calm);
  const { today, environment } = snapshot.briefing;
  const fleet = today?.fleet;
  assert(fleet && today.causes, "An empty partial read needs its fleet and causes");
  const fork = "file";
  const forks = [...fleet.forks.yours, ...fleet.forks.rest.forks];
  snapshot.briefing.lines = [];
  snapshot.provenance = snapshot.provenance.filter(
    ({ path }) => !path.startsWith("/briefing/lines/"),
  );
  fleet.forks.yours = [];
  fleet.forks.rest = {
    ...fleet.forks.rest,
    forks,
    stations: [],
    doors: [],
  };
  for (const station of fleet.stations) if (station.id !== "main") station.notRead = [fork];
  for (const door of fleet.doors) {
    Object.assign(door, { count: 0, forks: [], notRead: [fork] });
    delete door.target;
    if (door.id !== "template") continue;
    door.owed = { dispatch: 0, review: 0 };
    door.coverage = {
      target: door.coverage?.target ?? "",
      merged: forks.length - 1,
      checking: 0,
      of: forks.length,
      read: false,
      complete: false,
    };
  }
  fleet.environment = { state: "ready", version: "v0.35.3", notRead: [fork] };
  environment.status = { state: "unknown", label: "Usage unknown", reason: "1 fork not read" };
  const text = `${fork}'s pull requests and deployment`;
  fleet.gaps = [{ id: fork, fork, parts: ["pulls", "deployment"], text }];
  fleet.notRead = [text];
  Object.assign(today.causes.notRead, {
    release: [`${fork}: release PRs`],
    dependabot: [fork],
    other: [fork],
    issue: [`${fork}: issues and PRs`],
  });
  const template = today.history.rows.find(({ workflow }) => workflow === "template");
  assert(template, "An empty partial read needs its Sync Template history");
  const outcome = (kind: "done" | "not-read", names: string[]) => ({
    kind,
    label: kind === "done" ? "merged" : "not read",
    count: names.length,
    tone: kind === "done" ? ("ok" as const) : ("neutral" as const),
    names,
    urls: [],
  });
  template.counts = [
    outcome(
      "done",
      forks.filter((name) => name !== fork),
    ),
    outcome("not-read", [fork]),
  ];
  for (const { service, home } of snapshot.services ?? []) {
    if (!home) continue;
    if (service !== fork) {
      for (const door of home.doors) Object.assign(door, { count: 0, prs: [] });
      Object.assign(home, { mark: { kind: "check" }, openPrTotal: 0, template: "current" });
      continue;
    }
    for (const station of home.stations)
      if (station.id === "sync" || station.id === "integration")
        Object.assign(station, { state: "unread", word: "Not read", notRead: true });
    for (const door of home.doors) Object.assign(door, { count: null, prs: [] });
    home.mark = { kind: "unread" };
    delete home.openPrTotal;
  }
  return ViewSnapshotSchema.parse(snapshot);
}

/** Every row of Automation, Backlog and Activity draws its parts, its numbers on one edge. */
async function assertLowerRows(
  context: TodayCaptureContext,
  centre: string,
  sections: readonly string[],
) {
  const faults: string[] = await context.window.webContents.executeJavaScript(`(() => {
    const faults = [];
    const visible = (part) => !!part && part.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
      part.getBoundingClientRect().width > 0 && part.getBoundingClientRect().height > 0;
    for (const id of ${JSON.stringify(sections)}) {
      const rows = [...document.querySelectorAll(\`.today [data-section="\${id}"] .yours-row\`)];
      if (!rows.length) faults.push(id + " draws no row");
      for (const row of rows) {
        const name = id + " " + (row.querySelector(".yours-what")?.textContent ?? "");
        for (const part of [".today-tile svg", ".yours-where", ".yours-what", ".yours-n1 b", ".yours-n1 > span", ".yours-open > *"])
          if (!visible(row.querySelector(part))) faults.push(name + " does not draw " + part);
        const mark = row.querySelector(".yours-status .today-gap");
        const pair = row.querySelector(".yours-n1")?.getBoundingClientRect();
        const box = mark?.getBoundingClientRect();
        if (box && pair && (box.top < pair.top - 1 || box.bottom > pair.bottom + 1))
          faults.push(name + " puts its not-read mark off its Status line");
        const lines = new Set([...row.querySelectorAll(".yours-open > *")].flatMap(part => {
          const range = document.createRange();
          range.selectNodeContents(part);
          return [...range.getClientRects()].filter(({ width }) => width > 0).map(({ top }) => Math.round(top / 8));
        }));
        if (lines.size > 1) faults.push(name + " draws its Open on two lines");
      }
    }
    const edges = new Set([...document.querySelectorAll(".today .yours-n1 b")].map(number => Math.round(number.getBoundingClientRect().right)));
    if (edges.size !== 1 && ${JSON.stringify(!centre.includes("520"))}) faults.push("Status numbers end at " + [...edges].join(", "));
    return [...new Set(faults)];
  })()`);
  assert.deepEqual(faults, [], `Today's lower rows at ${centre}`);
}

/** Today's lower sections, Forks and sidebar marks, every figure on an image from one state. */
export async function captureTodayLower(
  context: TodayCaptureContext,
  snapshots: { calm: ViewSnapshot; busy: ViewSnapshot; unread: ViewSnapshot },
) {
  const LOWER = ["moving", "can-wait", "history"];
  const busy = busyNow(snapshots.busy);
  const { unread } = snapshots;
  const red = ViewSnapshotSchema.parse(mainRed(snapshots.calm, snapshots.busy));
  const empty = emptyPartlyRead(snapshots.calm);
  const captures = [
    { id: "busy-full", snapshot: busy, viewport: 1440 },
    { id: "busy-840", snapshot: busy, viewport: 1072 },
    { id: "busy-520", snapshot: busy, viewport: 752 },
    {
      id: "busy-full-dark-neutral",
      snapshot: busy,
      viewport: 1440,
      appearance: "dark",
      palette: "neutral",
    },
    { id: "forks-full", snapshot: busy, viewport: 1440, forks: true },
    { id: "forks-520", snapshot: busy, viewport: 752, forks: true },
    { id: "red-full", snapshot: red, viewport: 1440 },
    { id: "partly-read-full", snapshot: unread, viewport: 1440 },
    { id: "empty-partly-read-full", snapshot: empty, viewport: 1440 },
  ] as const;
  for (const capture of captures) {
    const forks = "forks" in capture;
    context.window.setContentSize(capture.viewport, 800);
    await showToday(
      context,
      capture.snapshot,
      forks ? "#today/forks" : "#today",
      "appearance" in capture ? capture.appearance : "light",
      capture.viewport,
      "palette" in capture ? capture.palette : "warm",
    );
    if (forks) await context.rendered('document.querySelector(".forks-scroll tr[data-fork]")');
    else {
      const centre = capture.id.split("-")[1] ?? "";
      await context.rendered('document.querySelector(".today .yours-row .yours-status")');
      await assertTodayRowBounds(
        context,
        capture.viewport === 1440 ? "full" : centre,
        capture.snapshot,
      );
      await assertLowerRows(context, capture.id, LOWER);
    }
    const rail: RailProbe = await context.window.webContents.executeJavaScript(railProbeScript);
    assert.deepEqual(mainArrowFaults(rail), [], `Arrowheads in ${capture.id}`);
    if (capture.id === "red-full")
      assert.equal(
        await context.window.webContents.executeJavaScript(
          'document.querySelector(".today [data-today-tab=forks] .today-tab-count")?.innerText',
        ),
        "4 stopped",
      );
    if (capture.id === "empty-partly-read-full")
      assert.equal(
        await context.window.webContents.executeJavaScript(
          'document.querySelector(".today .today-calm")?.textContent.trim()',
        ),
        "No action found partial read",
      );
    if (capture.id === "empty-partly-read-full")
      assert.deepEqual(
        await context.window.webContents.executeJavaScript(`(() => {
          const row = document.querySelector('.today [data-row="history:template"]');
          const mark = row?.querySelector(".yours-status .today-gap");
          return [row?.querySelector(".yours-n1")?.innerText.replace(/\\s+/g, " "), !!mark?.checkVisibility({ visibilityProperty: true, opacityProperty: true })];
        })()`),
        ["12+ merged", true],
      );
    const file = `today-lower-${capture.id}.png`;
    await captureTodayFrame(context, join(context.output, file));
    console.log(`Packaged Today lower ${capture.id}`);
  }
}

/** Every visible row mark stays inside the row and its box at the requested centre widths. */
async function assertTodayRowBounds(
  context: TodayCaptureContext,
  centre: string,
  snapshot: ViewSnapshot,
) {
  const expected = (snapshot.briefing.lines ?? []).map((line) => {
    const single = line.members.length === 1 && !line.rollout ? line.members[0] : undefined;
    const dispatch = line.rollout?.tally?.find(({ state }) => state === "to-dispatch")?.forks;
    const forks = single
      ? []
      : dispatch?.length
        ? dispatch
        : [...new Set(line.members.map(({ fork }) => fork))].filter((fork) => fork !== "fleet");
    const source = line.detail ?? line.proved;
    const detail = [
      ...(source && source !== forks.join(", ") ? [source] : []),
      ...(forks.length ? [forks.join(", ")] : []),
      ...(single?.ids.some((id) => id.startsWith("port:")) ? ["counted on Upstream"] : []),
    ].join(" · ");
    return {
      id: line.id,
      what: (line.what ?? line.headline)
        .replace(/\p{Emoji_Presentation}\s*/gu, "")
        .replace(/[.!?]$/, ""),
      detail,
      pairs: line.status?.length ?? 1,
      open: !!single?.primary || !!line.rollout,
      packageTitle:
        single?.id.startsWith("security:dependabot:") && single.primary?.kind === "other"
          ? `${single.primary.label}\n${single.primary.url}`
          : undefined,
      gap: line.members.some(({ evidence }) => evidence.notRead.length > 0),
      when: !!line.deadline || !!line.age,
    };
  });
  const faults: string[] = await context.window.webContents.executeJavaScript(`(() => {
    const expected = ${JSON.stringify(expected)};
    const faults = [];
    const rows = [...document.querySelectorAll(".today .yours-row:not(.yours-row--sub)")];
    const visible = (part) => {
      if (!part) return false;
      const style = getComputedStyle(part);
      return !!part.getClientRects().length && part.getBoundingClientRect().width > 0 &&
        part.getBoundingClientRect().height > 0 && style.visibility === "visible" &&
        style.display !== "none" && !part.closest("[hidden]");
    };
    const textRanges = (part) => {
      const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
      const ranges = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        ranges.push(...range.getClientRects());
      }
      return ranges.filter(({ width, height }) => width > 0 && height > 0);
    };
    for (const row of expected) {
      const drawn = rows.find((candidate) => candidate.dataset.lineId === row.id);
      if (!drawn) {
        faults.push(row.id + " row is missing");
        continue;
      }
      const required = {
        icon: drawn.querySelector(":scope > .today-tile svg"),
        where: drawn.querySelector(":scope > .yours-where"),
        what: drawn.querySelector(":scope > .yours-what"),
        status: drawn.querySelector(":scope > .yours-status"),
      };
      for (const [name, part] of Object.entries(required)) {
        if (!visible(part)) faults.push(row.id + " " + name + " is not visible");
      }
      const whereName = required.where?.querySelector(".today-fork-name");
      const whereText = whereName?.textContent?.trim() ?? "";
      if (${JSON.stringify(centre)} === "520" && whereText.length > 24) {
        const nameStyle = getComputedStyle(whereName);
        if (nameStyle.overflow !== "hidden" || nameStyle.textOverflow !== "ellipsis")
          faults.push(row.id + " long Where is not ellipsized");
        if (whereName.title !== whereText)
          faults.push(row.id + " long Where does not expose its full name on hover");
        if (whereName.scrollWidth <= whereName.clientWidth)
          faults.push(row.id + " long Where fixture does not overflow");
      }
      const head = required.what?.querySelector(".yours-head-button")?.textContent?.trim() ?? "";
      if (head !== row.what) faults.push(row.id + " What changed from " + row.what + " to " + head);
      const detail = required.what?.querySelector("small")?.textContent?.trim() ?? "";
      if (detail !== row.detail)
        faults.push(row.id + " detail changed from " + row.detail + " to " + detail);
      if (row.pairs > 1 && !drawn.querySelector(".yours-status .yours-n2"))
        faults.push(row.id + " second Status pair is missing");
      const open = drawn.querySelector(":scope > .yours-open")?.querySelector("a,button");
      const mark = drawn.querySelector(".yours-status .today-gap");
      const firstPair = drawn.querySelector(".yours-status .yours-n1");
      if (row.gap !== !!mark) faults.push(row.id + " not-read mark is " + (mark ? "unexpected" : "missing"));
      if (mark && firstPair) {
        const markBox = mark.getBoundingClientRect();
        const line = firstPair.getBoundingClientRect();
        const word = textRanges(firstPair.querySelector(":scope > span")).at(-1);
        if (markBox.top < line.top - .5 || markBox.bottom > line.bottom + .5)
          faults.push(row.id + " not-read mark is not on the first pair's line");
        if (!word || markBox.left < word.right || markBox.left > word.right + 10)
          faults.push(row.id + " not-read mark is not right after the first pair's word");
      }
      const pill = drawn.querySelector(":scope > .yours-open > .kit-link");
      if (pill) {
        const label = pill.textContent.replace("↗", "").trim();
        const [firstText, ...restText] = textRanges(pill);
        if (restText.some(({ top }) => top >= firstText.bottom - 1))
          faults.push(row.id + " Open pill is not one line");
        const pillStyle = getComputedStyle(pill);
        const inside = pill.getBoundingClientRect().right -
          parseFloat(pillStyle.paddingRight) - parseFloat(pillStyle.borderRightWidth);
        const cut = Math.max(...textRanges(pill).map(({ right }) => right)) > inside + .1;
        if (cut && ${JSON.stringify(centre)} === "full")
          faults.push(row.id + " Open label does not read whole");
        if (cut && pillStyle.textOverflow !== "ellipsis")
          faults.push(row.id + " Open label is cut without an ellipsis");
        if (row.packageTitle) {
          if (pill.title !== row.packageTitle)
            faults.push(row.id + " Open does not say its whole package on hover");
        } else if (!pill.title.startsWith(label + "\\n"))
          faults.push(row.id + " Open does not say its whole label on hover");
      }
      if (row.open && !visible(open)) faults.push(row.id + " Open is missing");
      if (!row.open && open) faults.push(row.id + " Open should be absent");
      if (
        ${JSON.stringify(centre)} === "full" &&
        open?.matches(".kit-link") &&
        open.scrollWidth > open.clientWidth + 1
      )
        faults.push(row.id + " Open label is clipped");
      const when = drawn.querySelector(":scope > .yours-when");
      if (!when) faults.push(row.id + " When column is missing");
      if (row.when && !visible(when)) faults.push(row.id + " When text is not visible");
      if (!row.when && when?.textContent?.trim())
        faults.push(row.id + " When text is unexpected");
    }
    for (const row of document.querySelectorAll(".today .yours-row")) {
      const rowBox = row.getBoundingClientRect();
      const box = row.closest(".yours-box")?.getBoundingClientRect();
      if (!box) continue;
      const parts = row.querySelectorAll(":scope > *, :scope .today-gap, :scope .yours-due, :scope .yours-name, :scope .yours-chevron, :scope .kit-link, :scope button, :scope a");
      for (const part of parts) {
        for (const rect of part.getClientRects()) {
          if (!rect.width || !rect.height) continue;
          const name = part.className || part.tagName;
          if (rect.left < rowBox.left - .5 || rect.right > rowBox.right + .5 ||
              rect.top < rowBox.top - .5 || rect.bottom > rowBox.bottom + .5)
            faults.push(name + " crosses its row");
          if (rect.left < box.left - .5 || rect.right > box.right + .5 ||
              rect.top < box.top - .5 || rect.bottom > box.bottom + .5)
            faults.push(name + " crosses its box");
        }
      }
      for (const part of row.querySelectorAll(":scope > .yours-what, :scope > .yours-status, :scope > .yours-open, :scope > .yours-when")) {
        for (const rect of textRanges(part)) {
          if (rect.left < rowBox.left - .5 || rect.right > rowBox.right + .5 ||
              rect.top < rowBox.top - .5 || rect.bottom > rowBox.bottom + .5)
            faults.push((part.className || part.tagName) + " text crosses its row");
          if (rect.left < box.left - .5 || rect.right > box.right + .5 ||
              rect.top < box.top - .5 || rect.bottom > box.bottom + .5)
            faults.push((part.className || part.tagName) + " text crosses its box");
        }
      }
      const where = row.querySelector(":scope > .yours-where")?.getBoundingClientRect();
      const status = row.querySelector(":scope > .yours-status > *")?.getBoundingClientRect();
      const what = row.querySelector(":scope > .yours-what")?.getBoundingClientRect();
      const open = row.querySelector(":scope > .yours-open")?.getBoundingClientRect();
      if (${JSON.stringify(centre)} === "520" && where && status) {
        if (status.top < where.bottom - .5 || Math.abs(status.left - where.left) > 1)
          faults.push("Status is not directly under Where");
      }
      if (${JSON.stringify(centre)} === "520" && what && open && open.top < what.bottom - .5)
        faults.push("Open is not under What");
      const n1 = row.querySelector(".yours-n1");
      for (const n2 of row.querySelectorAll(".yours-n2")) {
        const edges = (pair) => ({
          box: pair.getBoundingClientRect(),
          number: textRanges(pair.querySelector("b"))[0],
          word: textRanges(pair.querySelector(":scope > span"))[0],
        });
        const first = edges(n1);
        const second = edges(n2);
        if (second.box.top < first.box.bottom - .5)
          faults.push("Second Status pair is not under the first");
        if (Math.abs(first.number.right - second.number.right) > .5)
          faults.push("Status numbers end at " + first.number.right + " and " + second.number.right);
        if (Math.abs(first.word.left - second.word.left) > .5)
          faults.push("Status words start at " + first.word.left + " and " + second.word.left);
      }
    }
    return [...new Set(faults)];
  })()`);
  assert.deepEqual(faults, [], `Today rows at ${centre}: every part stays inside its row and box`);
}

/** The bead's busy, red and one-unread row captures in every shipped theme, palette and width. */
export async function captureTodayRows(
  context: TodayCaptureContext,
  snapshots: { calm: ViewSnapshot; busy: ViewSnapshot },
) {
  const probe = rowProbe(snapshots.busy);
  const busy = twoPairBusy(snapshots.busy);
  const surfaces = [
    { id: "busy", snapshot: busy },
    { id: "red", snapshot: mainRed(snapshots.calm, busy) },
    { id: "busy-one-unread", snapshot: oneUnreadBusy(snapshots.busy) },
  ] as const;
  const files: string[] = [];
  for (const centre of SHARED_CENTRES) {
    context.window.setContentSize(centre.viewport, 800);
    await showToday(context, probe, "#today", "light", centre.viewport);
    await context.rendered('document.querySelector(".today .yours-row .yours-status")');
    await assertTodayRowBounds(context, centre.name, probe);
    for (const appearance of ["light", "dark"] as const) {
      for (const palette of ["warm", "neutral"] as const) {
        for (const surface of surfaces) {
          await showToday(
            context,
            surface.snapshot,
            "#today",
            appearance,
            centre.viewport,
            palette,
          );
          await context.rendered('document.querySelector(".today .yours-row .yours-status")');
          await assertTodayRowBounds(context, centre.name, surface.snapshot);
          const file = `today-rows-${surface.id}-${centre.name}-${appearance}-${palette}.png`;
          await captureTodayFrame(context, join(context.output, file));
          files.push(file);
          console.log(`Packaged Today rows ${surface.id}/${centre.name}/${appearance}/${palette}`);
        }
      }
    }
  }
  return files;
}

const FLOW_CENTRES = [
  { name: "full", viewport: 1440, flow: undefined },
  { name: "840", viewport: 1120, flow: 840 },
  { name: "520", viewport: 800, flow: 520 },
] as const;

async function showTodayAtFlowWidth(
  context: TodayCaptureContext,
  snapshot: ViewSnapshot,
  appearance: "light" | "dark",
  viewport: number,
  palette: "warm" | "neutral",
  expected: number,
) {
  context.window.setContentSize(viewport, 800);
  await showToday(context, snapshot, "#today", appearance, viewport, palette);
  let flowWidth: number = await context.window.webContents.executeJavaScript(flowWidthProbeScript);
  for (let attempt = 0; attempt < 2 && Math.round(flowWidth) !== expected; attempt++) {
    viewport = flowViewport(viewport, expected, flowWidth);
    context.window.setContentSize(viewport, 800);
    await showToday(context, snapshot, "#today", appearance, viewport, palette);
    flowWidth = await context.window.webContents.executeJavaScript(flowWidthProbeScript);
  }
  assert.equal(Math.round(flowWidth), expected, `The capture must measure a ${expected} px .fleet`);
}

/** The five flow states at each shipped width, theme and palette, with fixed box sizes. */
export async function captureTodayFlow(
  context: TodayCaptureContext,
  calm: ViewSnapshot,
  busy: ViewSnapshot,
  _bad: ViewSnapshot,
) {
  const states = [
    { id: "clean", snapshot: quiet(calm) },
    { id: "partly-read", snapshot: partlyRead(calm) },
    { id: "running", snapshot: running(calm) },
    { id: "red", snapshot: mainRed(calm, busy) },
    { id: "busy", snapshot: busyFlow(busy) },
  ] as const;
  const files: string[] = [];
  for (const centre of FLOW_CENTRES) {
    context.window.setContentSize(centre.viewport, 800);
    for (const appearance of ["light", "dark"] as const) {
      for (const palette of ["warm", "neutral"] as const) {
        let clean: FlowBoxes | null = null;
        for (const state of states) {
          if (centre.flow) {
            await showTodayAtFlowWidth(
              context,
              state.snapshot,
              appearance,
              centre.viewport,
              palette,
              centre.flow,
            );
          } else {
            await showToday(
              context,
              state.snapshot,
              "#today",
              appearance,
              centre.viewport,
              palette,
            );
            const flowWidth: number =
              await context.window.webContents.executeJavaScript(flowWidthProbeScript);
            assert.equal(Math.round(flowWidth), 960, "The full capture must measure its .fleet");
          }
          const boxes: FlowBoxes =
            await context.window.webContents.executeJavaScript(flowBoxProbeScript);
          const content: FlowCellProbes =
            await context.window.webContents.executeJavaScript(flowContentProbeScript);
          assert.deepEqual(
            flowContentFaults(content),
            [],
            `Flow contents in ${state.id}/${centre.name}/${appearance}/${palette}`,
          );
          const rail: RailProbe =
            await context.window.webContents.executeJavaScript(railProbeScript);
          assert.deepEqual(
            mainArrowFaults(rail),
            [],
            `Main arrow in ${state.id}/${centre.name}/${appearance}/${palette}`,
          );
          if (state.id === "clean") clean = boxes;
          else {
            assert(clean, `No clean flow boxes for ${centre.name}/${appearance}/${palette}`);
            assert.deepEqual(
              flowBoxFaults(clean, boxes),
              [],
              `Flow boxes change in ${state.id}/${centre.name}/${appearance}/${palette}`,
            );
          }
          if (centre.name === "520") {
            assert.deepEqual(
              railFaults(rail),
              [],
              `Flow rail in ${state.id}/520/${appearance}/${palette}`,
            );
          }
          const file = `today-flow-${state.id}-${centre.name}-${appearance}-${palette}.png`;
          await captureTodayFrame(context, join(context.output, file));
          files.push(file);
          console.log(`Packaged Today flow ${state.id}/${centre.name}/${appearance}/${palette}`);
        }
      }
    }
  }
  const longest = longFlow(busy);
  await assertFlowAtWidth(context, longest, 800, 520, "520 px", true);
  await assertFlowAtWidth(context, longest, 1177, 897, "fold", true);
  await assertFlowAtWidth(context, longest, 1225, 945, "945 px", true);
  await assertFlowAtWidth(context, longest, 1440, 960, "full", true);
  return files;
}

async function assertFlowAtWidth(
  context: TodayCaptureContext,
  snapshot: ViewSnapshot,
  viewport: number,
  expected: number,
  name: string,
  longest = false,
) {
  await showTodayAtFlowWidth(context, snapshot, "light", viewport, "warm", expected);
  const boxes: FlowBoxes = await context.window.webContents.executeJavaScript(flowBoxProbeScript);
  assert.deepEqual(flowBoxFaults(boxes, boxes), [], `Flow boxes fail at ${name}`);
  const content: FlowCellProbes =
    await context.window.webContents.executeJavaScript(flowContentProbeScript);
  assert.deepEqual(flowContentFaults(content), [], `Flow contents fail at ${name}`);
  if (longest) {
    assert(content.main?.sub, `Long Main sub is missing at ${name}`);
    assert(content.integration?.more, `Long Integration more is missing at ${name}`);
    assert(content.integration?.gap, `Long Integration triangle is missing at ${name}`);
  }
}
