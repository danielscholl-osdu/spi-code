// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type TodayLine, type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { expect, it } from "vitest";
import recorded from "../../../../../fixtures/watch/snapshot-1106.json?raw";
import { countWords, tabCounts } from "./counts.js";

const SOURCE = ViewSnapshotSchema.parse(JSON.parse(recorded));

function complete(): ViewSnapshot {
  const snapshot = structuredClone(SOURCE);
  for (const area of snapshot.areas) area.envelope.state = "fresh";
  const fleet = snapshot.briefing.today?.fleet;
  if (!fleet) throw new Error("The tab fixture has its fleet");
  for (const figure of [...fleet.stations, ...fleet.doors]) figure.notRead = [];
  const template = fleet.doors.find(({ id }) => id === "template");
  if (template?.coverage) {
    template.coverage.read = true;
    template.coverage.complete = true;
  }
  fleet.environment = {
    state: "ready",
    version: "v1.0.0",
    lanes: 0,
    notRead: [],
  };
  if (snapshot.security) {
    snapshot.security.read = true;
    snapshot.security.unread = [];
  }
  if (snapshot.releases.next) snapshot.releases.next.groups = [];
  delete snapshot.releases.today;
  snapshot.briefing.lines = [];
  return snapshot;
}

function line(
  section: TodayLine["section"],
  homes: readonly TodayLine["members"][number]["home"][],
  status: TodayLine["status"],
  notRead = false,
): TodayLine {
  const [base] = SOURCE.briefing.lines ?? [];
  const member = base?.members[0];
  if (!base || !member) throw new Error("The fixture has a Today line");
  return {
    ...base,
    id: `${section}:tab-count`,
    section,
    subject: "Tab work",
    headline: "Tab work",
    what: "Tab work",
    status,
    forks: undefined,
    rollout: undefined,
    members: homes.map((home, index) => ({
      ...member,
      fork: `tab-fork-${index}`,
      id: `tab-member-${index}`,
      ids: [`tab-member-${index}`],
      home,
      evidence: { areas: [], attributed: "item", notRead: notRead ? ["list"] : [] },
    })),
  };
}

const homeOf = {
  template: "engineering",
  stack: "environment",
  security: "security",
} as const;

it.each(["template", "stack"] as const)("sums a %s tab's Blocked Status pairs once", (tab) => {
  const snapshot = complete();
  snapshot.briefing.lines = [
    line(
      "blocked",
      [homeOf[tab], homeOf[tab]],
      [
        { n: 1, word: "stopped" },
        { n: 2, word: "failing" },
      ],
    ),
  ];
  expect(countWords(tabCounts(snapshot, tab))).toEqual([{ tone: "bad", text: "3 blocked" }]);
});

it.each(["template", "stack", "security"] as const)(
  "sums a %s tab's differently worded To do Status pairs once",
  (tab) => {
    const snapshot = complete();
    snapshot.briefing.lines = [
      line(
        "waiting",
        [homeOf[tab], homeOf[tab]],
        [
          { n: 1, word: "to review" },
          { n: 2, word: "to dispatch" },
        ],
      ),
    ];
    expect(countWords(tabCounts(snapshot, tab))).toEqual([{ tone: "warn", text: "3 to do" }]);
  },
);

it.each(["template", "stack", "security"] as const)("marks a partial %s count with +", (tab) => {
  const snapshot = complete();
  snapshot.briefing.lines = [line("waiting", [homeOf[tab]], [{ n: 1, word: "to do" }], true)];
  expect(countWords(tabCounts(snapshot, tab))).toEqual([{ tone: "warn", text: "1+ to do" }]);
});

it.each(["template", "stack", "releases", "security"] as const)(
  "uses the not-read state on %s when no current count is proved",
  (tab) => {
    const snapshot = complete();
    if (tab === "template") {
      const door = snapshot.briefing.today?.fleet?.doors.find(({ id }) => id === "template");
      if (door) door.notRead = ["osdu-spi"];
    } else if (tab === "stack") {
      const fleet = snapshot.briefing.today?.fleet;
      if (fleet) fleet.environment = { state: "unread" };
    } else if (tab === "releases") {
      snapshot.releases.next?.unread.push("Release PRs not read: Legal.");
    } else if (snapshot.security) {
      snapshot.security.read = false;
    }
    expect(countWords(tabCounts(snapshot, tab))).toEqual([]);
    expect(tabCounts(snapshot, tab).unknown).toBe(true);
  },
);

it.each(["first", "shared"] as const)(
  "uses the not-read state on Releases for an unread changelog under %s",
  (id) => {
    const snapshot = complete();
    const next = snapshot.releases.next;
    const rows = SOURCE.releases.next?.groups[0]?.rows.slice(0, 1);
    if (!next || !rows?.[0]) throw new Error("6 Nov has a release PR");
    next.groups = [{ id, title: "Any", rows: [{ ...rows[0], unread: true }] }];
    expect(tabCounts(snapshot, "releases").unknown).toBe(true);
    next.groups = [{ id, title: "Any", rows: rows.map(({ unread: _unread, ...row }) => row) }];
    expect(tabCounts(snapshot, "releases").unknown).toBe(false);
  },
);

it("uses the not-read state on Stack for a deployment Today's flow already names", () => {
  const snapshot = complete();
  const fleet = snapshot.briefing.today?.fleet;
  if (!fleet) throw new Error("6 Nov has its fleet");
  fleet.environment = { state: "ready", lanes: 0, notRead: ["legal"] };
  fleet.gaps = [{ id: "legal", fork: "legal", parts: ["deployment"], text: "legal's deployment" }];
  expect(tabCounts(snapshot, "stack").unknown).toBe(true);
});

it.each(["template", "stack", "releases", "security"] as const)(
  "draws no chip on a complete %s tab with no members",
  (tab) => {
    expect(tabCounts(complete(), tab)).toMatchObject({
      blocked: { n: 0, atLeast: false },
      todo: { n: 0, atLeast: false },
      unknown: false,
    });
  },
);

it("counts no retained Security line when no current Security list was read", () => {
  const snapshot = complete();
  if (!snapshot.security) throw new Error("The fixture has Security");
  snapshot.security.read = false;
  snapshot.security.unread = [{ repository: "partition", retained: true }];
  const retained = line("waiting", ["security"], [{ n: 1, word: "to fix" }]);
  const [member] = retained.members;
  if (!member) throw new Error("The Security line has a member");
  member.fork = "partition";
  snapshot.briefing.lines = [retained];
  expect(countWords(tabCounts(snapshot, "security"))).toEqual([]);
  expect(tabCounts(snapshot, "security").unknown).toBe(true);
});

it("counts no Security line before its list is present in the snapshot", () => {
  const snapshot = complete();
  const current = line("waiting", ["security"], [{ n: 1, word: "to fix" }]);
  delete snapshot.security;
  snapshot.briefing.lines = [current];
  expect(countWords(tabCounts(snapshot, "security"))).toEqual([]);
  expect(tabCounts(snapshot, "security").unknown).toBe(true);
});

it("keeps the current Security count partial when another list is retained", () => {
  const snapshot = complete();
  if (!snapshot.security) throw new Error("The fixture has Security");
  snapshot.security.unread = [{ repository: "partition", retained: true }];
  const current = line("waiting", ["security"], [{ n: 1, word: "to fix" }]);
  const retained = line("waiting", ["security"], [{ n: 1, word: "to fix" }]);
  const [currentMember] = current.members;
  const [retainedMember] = retained.members;
  if (!currentMember || !retainedMember) throw new Error("The Security lines have members");
  current.id = "security:current";
  currentMember.id = "security:current:member";
  currentMember.ids = ["security:current:member"];
  currentMember.fork = "legal";
  retained.id = "security:retained";
  retainedMember.id = "security:retained:member";
  retainedMember.ids = ["security:retained:member"];
  retainedMember.fork = "partition";
  snapshot.briefing.lines = [current, retained];
  expect(countWords(tabCounts(snapshot, "security"))).toEqual([{ tone: "warn", text: "1+ to do" }]);
});

/** A critical alert Today draws, open in these forks, with these lists not read. */
function alert(
  scanner: "dependabot" | "code",
  forks: string[],
  unread: NonNullable<ViewSnapshot["security"]>["unread"],
) {
  const snapshot = complete();
  if (!snapshot.security) throw new Error("The fixture has Security");
  snapshot.security.unread = unread;
  const own = line("waiting", ["security"], [{ n: 1, word: "critical" }]);
  const [member] = own.members;
  const [fork = ""] = forks;
  if (!member) throw new Error("The Security line has a member");
  member.id = `security:${scanner}:sample`;
  member.fork = forks.length > 1 ? `${forks.length} forks` : fork;
  snapshot.briefing.lines = [{ ...own, what: "Alert", forks }];
  return countWords(tabCounts(snapshot, "security")).map(({ text }) => text);
}

const kept = (repository: string, list?: "dependabot" | "code") => ({
  repository,
  retained: true,
  ...(list ? { list } : {}),
});

it.each([
  [
    "beside a held code list",
    "dependabot",
    ["partition"],
    [kept("partition", "code")],
    ["1+ to do"],
  ],
  [
    "beside a held Dependabot list",
    "code",
    ["partition"],
    [kept("partition", "dependabot")],
    ["1+ to do"],
  ],
  ["of its own held list", "dependabot", ["partition"], [kept("partition", "dependabot")], []],
  ["of a repository not read", "code", ["partition"], [kept("partition")], []],
  [
    "of a list read in part beside a held one",
    "dependabot",
    ["partition"],
    [{ repository: "partition", list: "dependabot", retained: false }, kept("partition", "code")],
    ["1+ to do"],
  ],
  [
    "over two forks, both lists held",
    "dependabot",
    ["partition", "legal"],
    [kept("partition", "dependabot"), kept("legal")],
    [],
  ],
  [
    "over two forks, one list held",
    "dependabot",
    ["partition", "legal"],
    [kept("partition", "dependabot")],
    ["1+ to do"],
  ],
] as const)(
  "counts an alert by its own scanner's read: %s",
  (_, scanner, forks, unread, expected) => {
    expect(alert(scanner, [...forks], [...unread])).toEqual(expected);
  },
);

it("gives a multi-home line no number and marks each tab it touches unknown", () => {
  const snapshot = complete();
  snapshot.briefing.lines = [
    line("waiting", ["engineering", "environment"], [{ n: 2, word: "to do" }]),
  ];
  for (const tab of ["template", "stack"] as const) {
    expect(countWords(tabCounts(snapshot, tab))).toEqual([]);
    expect(tabCounts(snapshot, tab).unknown).toBe(true);
  }
});

it("keeps a member without a home on Overview and not on a tab", () => {
  const snapshot = complete();
  snapshot.briefing.lines = [line("waiting", [undefined], [{ n: 1, word: "to do" }])];
  expect(tabCounts(snapshot, "template").unknown).toBe(false);
  expect(countWords(tabCounts(snapshot, "template"))).toEqual([]);
});
