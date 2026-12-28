// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { SecurityPaneSchema } from "@spi-code/contracts";
import { describe, expect, it } from "vitest";
import { alertRows } from "../src/brief/service-security";
import type { AlertSource, AlertSources, Facts } from "../src/facts";
import { alertLists } from "../src/model/read-freshness";
import { forkPaths } from "../src/model/repos";
import { classify } from "../src/security/classify";
import { type SecuritySource, securityPane } from "../src/security/index";
import { securityCase, sweep1116Source } from "./security-cases";

// upstream-1116.json counted by hand from each alert's own path: a fork's fork_owned trees are SPI,
// any testing or test directory, a development scope, tooling tops and no file are tests, the rest
// is upstream; the two program repositories own every shipped path. [alerts, high or critical].
const BY_HAND: Record<string, Record<"spi" | "upstream" | "tests", [number, number]>> = {
  partition: { spi: [3, 2], upstream: [1, 1], tests: [2, 0] },
  entitlements: { spi: [2, 2], upstream: [10, 0], tests: [3, 0] },
  legal: { spi: [2, 2], upstream: [1, 0], tests: [5, 2] },
  schema: { spi: [5, 3], upstream: [1, 0], tests: [7, 4] },
  file: { spi: [6, 2], upstream: [7, 1], tests: [6, 3] },
  storage: { spi: [3, 3], upstream: [1, 0], tests: [4, 1] },
  indexer: { spi: [2, 2], upstream: [1, 1], tests: [7, 2] },
  search: { spi: [2, 2], upstream: [7, 1], tests: [13, 3] },
  workflow: { spi: [12, 3], upstream: [21, 7], tests: [37, 19] },
  "indexer-queue": { spi: [5, 3], upstream: [1, 1], tests: [4, 2] },
  unit: { spi: [4, 2], upstream: [7, 2], tests: [13, 3] },
  "crs-catalog": { spi: [1, 1], upstream: [15, 14], tests: [44, 20] },
  "crs-conversion": { spi: [5, 3], upstream: [82, 81], tests: [46, 20] },
  "osdu-spi": { spi: [1, 0], upstream: [0, 0], tests: [12, 8] },
  "osdu-spi-stack": { spi: [0, 0], upstream: [0, 0], tests: [0, 0] },
};

const LANES = ["spi", "upstream", "tests"] as const;
const exact = (n: number) => ({ n, atLeast: false });
const atLeast = (n: number) => ({ n, atLeast: true });

function laneCounts(source: SecuritySource) {
  const pane = securityPane(source);
  return {
    pane,
    lanes: pane.lanes.map(({ id, total, high }) => [id, total, high]),
  };
}

describe("securityPane over the 16 Nov sweep", () => {
  const source = sweep1116Source();
  const { pane, lanes } = laneCounts(source);
  const { alerts } = classify(source);

  it("parses as the snapshot's security pane", () => {
    expect(SecurityPaneSchema.parse(pane)).toEqual(pane);
  });

  it("classifies every alert of all 15 repositories by its own path, as counted by hand", () => {
    expect(pane.repositories.map(({ name }) => name)).toEqual(Object.keys(BY_HAND));
    const byRepo = Object.fromEntries(
      Object.keys(BY_HAND).map((name) => [
        name,
        Object.fromEntries(
          LANES.map((lane) => {
            const mine = alerts.filter((a) => a.repository === name && a.lane === lane);
            return [lane, [mine.length, mine.filter((a) => a.high).length]];
          }),
        ),
      ]),
    );
    expect(byRepo).toEqual(BY_HAND);
    expect(lanes).toEqual([
      ["spi", exact(53), exact(30)],
      ["upstream", exact(155), exact(109)],
      ["tests", exact(203), exact(87)],
    ]);
    expect(pane.alerts).toEqual({ total: exact(411), dependabot: exact(211), code: exact(200) });
    expect(pane.read).toBe(true);
    expect(pane.unread).toEqual([]);
  });

  it("tallies each repository's open and high alerts across the lanes, exact when every list was read", () => {
    const sum = (name: string, i: 0 | 1) =>
      LANES.reduce((n, lane) => n + (BY_HAND[name]?.[lane][i] ?? 0), 0);
    expect(pane.repositories.map(({ name, open, high }) => [name, open, high])).toEqual(
      Object.keys(BY_HAND).map((name) => [name, exact(sum(name, 0)), exact(sum(name, 1))]),
    );
  });

  it("puts workflow's two src/main CSRF alerts in SPI code and its src/test one in tests", () => {
    const csrf = alerts
      .filter(
        (a) =>
          a.repository === "workflow" && a.code?.rule === "java/spring-disabled-csrf-protection",
      )
      .filter((a) => a.path?.startsWith("provider/workflow-azure/"))
      .map(({ number, lane, key }) => [number, lane, key]);
    expect(csrf.sort()).toEqual([
      [3, "spi", "spi:code:CodeQL:java/spring-disabled-csrf-protection"],
      [4, "spi", "spi:code:CodeQL:java/spring-disabled-csrf-protection"],
      [5, "tests", "tests:code:CodeQL:java/spring-disabled-csrf-protection"],
    ]);
  });

  it("agrees with each fork's service Security tab, which groups the same alerts", () => {
    for (const line of source.model.lines) {
      const { repo, id } = line.fork;
      const rows = alertRows(
        source.facts.security.data?.[repo] ?? {},
        forkPaths(line.fork, source.facts.radar.data?.filters, source.facts.template.data?.synced),
        source.facts.github.data?.repos[repo]?.pastPrs ?? [],
      );
      const tab = Object.fromEntries(
        LANES.map((lane) => [
          lane,
          rows.filter((row) => row.group === lane).reduce((n, row) => n + row.alerts.length, 0),
        ]),
      );
      const keys = new Set(rows.map((row) => row.id));
      const mine = alerts.filter((a) => a.repository === id);
      expect(tab, id).toEqual(
        Object.fromEntries(LANES.map((lane) => [lane, BY_HAND[id]?.[lane][0]])),
      );
      expect(
        mine.every((a) => keys.has(a.key)),
        id,
      ).toBe(true);
    }
  });

  it("finds Dependabot PRs closed unmerged for the fixture's alerts", () => {
    expect(alerts.filter((a) => a.closedPr).length).toBeGreaterThan(0);
  });
});

describe("a list not read", () => {
  it.each(["partial", "retained", "failed", "clean", "single"] as const)(
    "parses as a pane: %s",
    (name) => {
      const pane = securityPane(securityCase(name));
      expect(SecurityPaneSchema.parse(pane)).toEqual(pane);
    },
  );

  it("contributes no alert when absent, is named with its repository, and leaves every total at least", () => {
    const source = securityCase("partial");
    const pane = securityPane(source);
    const { alerts } = classify(source);
    expect(pane.unread).toEqual([
      expect.objectContaining({ repository: "workflow", list: "code", retained: false }),
      expect.objectContaining({
        repository: "crs-conversion",
        list: "dependabot",
        retained: false,
      }),
    ]);
    expect(alerts.some((a) => a.repository === "workflow" && a.list === "code")).toBe(false);
    expect(alerts.some((a) => a.repository === "crs-conversion" && a.list === "dependabot")).toBe(
      false,
    );
    expect(pane.read).toBe(true);
    expect(pane.lanes.map(({ total, high }) => [total, high])).toEqual([
      [atLeast(38), atLeast(25)],
      [atLeast(137), atLeast(104)],
      [atLeast(152), atLeast(62)],
    ]);
    expect(pane.alerts.total.atLeast).toBe(true);
    expect(pane.alerts.dependabot.atLeast).toBe(true);
    expect(pane.alerts.code.atLeast).toBe(true);
  });

  it("makes both of a repository's tallies at least when one of its lists was not read", () => {
    const source = securityCase("partial");
    const pane = securityPane(source);
    const mine = (name: string) => classify(source).alerts.filter((a) => a.repository === name);
    const tallies = (name: string) =>
      pane.repositories.find((repository) => repository.name === name);
    for (const name of ["workflow", "crs-conversion"])
      expect(tallies(name), name).toMatchObject({
        open: atLeast(mine(name).length),
        high: atLeast(mine(name).filter((a) => a.high).length),
      });
    expect(tallies("osdu-spi")).toMatchObject({ open: exact(13), high: exact(8) });
  });

  it("counts a list retained from an earlier read and names its repository alone", () => {
    const source = securityCase("retained");
    const pane = securityPane(source);
    const held = sweep1116Source().facts.security.data?.["Azure/osdu-spi-file"];
    expect(pane.unread).toEqual([
      expect.objectContaining({
        repository: "file",
        retained: true,
        at: "2026-11-17T00:39:13.604Z",
      }),
    ]);
    expect(pane.unread[0]).not.toHaveProperty("list");
    expect(pane.unread[0]?.record?.failure).toBe("HTTP 502: Bad Gateway");
    expect(classify(source).alerts.filter((a) => a.repository === "file")).toHaveLength(
      (held?.dependabot?.length ?? 0) + (held?.code?.length ?? 0),
    );
    expect(pane.lanes.map(({ total }) => total)).toEqual([atLeast(53), atLeast(155), atLeast(203)]);
  });

  it("reads a list read and empty as read and zero", () => {
    const pane = securityPane(securityCase("single"));
    expect(pane.unread).toEqual([]);
    expect(pane.lanes.map(({ total, high }) => [total, high])).toEqual([
      [exact(1), exact(1)],
      [exact(0), exact(0)],
      [exact(0), exact(0)],
    ]);
    expect(pane.alerts).toEqual({ total: exact(1), dependabot: exact(1), code: exact(0) });
  });

  it("reads nothing when every read failed, though the lists retained are still counted", () => {
    const pane = securityPane(securityCase("failed"));
    expect(pane.read).toBe(false);
    expect(pane.unread).toHaveLength(15);
    expect(pane.unread.every((entry) => entry.list === undefined)).toBe(true);
    expect(pane.alerts.total).toEqual(atLeast(411));
    expect(pane.page.headline).toEqual(["Security not read."]);
    expect(pane.page.totals).toEqual([]);
    expect(
      pane.lanes.every(
        ({ byRule, byRepository, figure }) =>
          byRule.rules.length === 0 && byRepository.rows.length === 0 && figure.blocks.length === 0,
      ),
    ).toBe(true);
  });

  it("holds nothing before the first security read", () => {
    const source = sweep1116Source();
    const { security: _security, securitySources: _sources, ...rest } = source.facts;
    const facts = { ...rest, security: {} };
    const pane = securityPane({ ...source, facts });
    expect(pane.read).toBe(false);
    expect(pane.alerts.total).toEqual(atLeast(0));
    expect(pane.unread.map(({ repository, retained }) => [repository, retained])).toEqual(
      Object.keys(BY_HAND).map((name) => [name, false]),
    );
    expect(pane.page.banner.slice(0, 2)).toEqual([
      { n: Object.keys(BY_HAND).length * 2, atLeast: false },
      " lists not read: ",
    ]);
    expect(pane.page.banner.at(-1)).toBe(".");
  });
});

describe("the clean fixture", () => {
  it("holds no SPI alert and leaves the other lanes as they were", () => {
    const { lanes } = laneCounts(securityCase("clean"));
    expect(lanes).toEqual([
      ["spi", exact(0), exact(0)],
      ["upstream", exact(155), exact(109)],
      ["tests", exact(203), exact(87)],
    ]);
  });
});

const REPO = "Azure/osdu-spi-partition";
const OLD = "2026-11-16T22:14:00.000Z";
const NOW = "2026-11-17T01:06:12.682Z";
const words = (parts: readonly (string | { n: number; atLeast: boolean } | { code: string })[]) =>
  parts
    .map((part) =>
      typeof part === "string"
        ? part
        : "code" in part
          ? part.code
          : `${part.atLeast ? "≥" : ""}${part.n}`,
    )
    .join("");

/** Two made-up alerts of one scanner in partition's shipped SPI code: 901 kept from before, 902 new. */
const DEPENDABOT = [901, 902].map((number) => ({
  number,
  severity: "critical" as const,
  package: "org.example:sample",
  ecosystem: "maven",
  manifest: "provider/partition-azure/pom.xml",
  advisory: "GHSA-0000-0000-0901",
  summary: "Sample advisory",
  url: `https://github.com/${REPO}/security/dependabot/${number}`,
  createdAt: "2026-11-01T00:00:00Z",
}));
const CODE = [901, 902].map((number) => ({
  number,
  severity: "critical" as const,
  rule: "java/sample",
  description: "Sample rule",
  tool: "CodeQL",
  path: "provider/partition-azure/src/main/java/Sample.java",
  url: `https://github.com/${REPO}/security/code-scanning/${number}`,
  createdAt: "2026-11-01T00:00:00Z",
}));
const ROWS = { dependabot: DEPENDABOT, code: CODE };
type Scanner = keyof typeof ROWS;

const record = {
  source: REPO,
  object: "alerts",
  observedAt: NOW,
  completeness: { kind: "complete" as const },
};
const FAILED = { ...record, failure: "HTTP 502: Bad Gateway" };
const HELD = { ...FAILED, retainedFrom: OLD };
const CUT = {
  ...record,
  completeness: { kind: "cut" as const, reason: "malformed alerts", read: 1, total: 2 },
};
type State = { read: AlertSource<unknown>["read"]; hidden?: true; numbers?: number[] };
const listOf = <T extends { number: number }>(
  rows: T[],
  { read, hidden, numbers }: State,
): AlertSource<T> => ({
  read,
  ...(hidden ? { hidden } : {}),
  ...(numbers ? { rows: rows.filter(({ number }) => numbers.includes(number)) } : {}),
});
const sourcesOf = (dependabot: State, code: State): AlertSources => ({
  dependabot: listOf(DEPENDABOT, dependabot),
  code: listOf(CODE, code),
});
const pair = (list: Scanner, own: State, sibling: State) =>
  list === "dependabot" ? sourcesOf(own, sibling) : sourcesOf(sibling, own);

/** A sweep whose combined record still holds alert 901 of both scanners, with each list's own read beside it. */
function sweepOf(own: AlertSources, everywhere = false): SecuritySource {
  const source = sweep1116Source();
  const repos = Object.keys(source.facts.security.data ?? {});
  const facts: Facts = {
    ...source.facts,
    security: {
      ...source.facts.security,
      data: Object.fromEntries(
        repos.map((repo) => [repo, { dependabot: DEPENDABOT.slice(0, 1), code: CODE.slice(0, 1) }]),
      ),
    },
    securitySources: Object.fromEntries(
      repos.map((repo) => [
        repo,
        repo === REPO || everywhere
          ? own
          : sourcesOf({ read: record, numbers: [] }, { read: record, numbers: [] }),
      ]),
    ),
  };
  return { ...source, facts };
}
const shown = (source: SecuritySource) =>
  classify(source)
    .alerts.filter(({ repository }) => repository === "partition")
    .map(({ list, number }) => `${list} ${number}`);

describe("each scanner's list by its own read", () => {
  it.each<[string, State, string, string | undefined, number[]]>([
    ["read whole", { read: record, numbers: [902] }, "complete", undefined, [902]],
    ["read whole and empty", { read: record, numbers: [] }, "complete", undefined, []],
    ["read with a malformed row", { read: CUT, numbers: [902] }, "capped", undefined, [902]],
    [
      "a later page failed, nothing kept",
      { read: FAILED, numbers: [902] },
      "capped",
      undefined,
      [902],
    ],
    [
      "a later page failed, an older row kept",
      { read: HELD, numbers: [901, 902] },
      "retained",
      OLD,
      [901, 902],
    ],
    ["failed, rows held", { read: HELD, numbers: [901] }, "retained", OLD, [901]],
    ["failed, an empty list held", { read: HELD, numbers: [] }, "retained", OLD, []],
    ["failed, nothing held", { read: FAILED }, "unread", undefined, []],
    [
      "older than two reads",
      { read: { ...record, observedAt: OLD }, numbers: [901] },
      "retained",
      OLD,
      [901],
    ],
    [
      "read in part, older than two reads",
      { read: { ...FAILED, observedAt: OLD }, numbers: [901] },
      "retained",
      OLD,
      [901],
    ],
    ["hidden", { read: record, hidden: true }, "hidden", undefined, []],
    [
      "hidden, whatever rows it holds",
      { read: record, hidden: true, numbers: [901] },
      "hidden",
      undefined,
      [],
    ],
  ])("%s", (_, state, read, at, numbers) => {
    const { facts, now } = sweepOf(pair("dependabot", state, { read: record, numbers: [] }));
    const { dependabot, code } = alertLists(REPO, facts, now);
    expect([
      dependabot.read,
      dependabot.at,
      (dependabot.rows ?? []).map(({ number }) => number),
    ]).toEqual([read, at, numbers]);
    expect(dependabot.record).toEqual(state.read);
    expect(code.read).toBe("complete");
    const pane = securityPane(sweepOf(pair("dependabot", state, { read: record, numbers: [] })));
    expect(pane.alerts.dependabot).toEqual({ n: numbers.length, atLeast: read !== "complete" });
    expect(pane.alerts.code).toEqual(exact(0));
  });

  it("counts what an area put off found last as at least that, and leaves every other state", () => {
    const deferred = { ...FAILED, source: "security", object: "security", retainedFrom: NOW };
    const putOff = {
      security: [{ ...deferred, failure: "Read deferred: insufficient budget" }],
    };
    const states: [State, string, number][] = [
      [{ read: record, numbers: [902] }, "capped", 1],
      [{ read: record, numbers: [] }, "capped", 0],
      [{ read: CUT, numbers: [902] }, "capped", 1],
      [{ read: HELD, numbers: [901] }, "retained", 1],
      [{ read: { ...record, observedAt: OLD }, numbers: [901] }, "retained", 1],
      [{ read: record, hidden: true }, "hidden", 0],
      [{ read: FAILED }, "unread", 0],
    ];
    for (const [state, read, rows] of states)
      for (const list of ["dependabot", "code"] as const) {
        const { facts, now } = sweepOf(pair(list, state, { read: record, numbers: [902] }));
        const own = alertLists(REPO, facts, now, putOff)[list];
        expect([own.read, own.rows?.length ?? 0], `${list} ${read}`).toEqual([read, rows]);
      }
  });

  it("holds an older store's combined rows as history, with the time their record gives", () => {
    const source = sweepOf(sourcesOf({ read: record }, { read: record }));
    delete source.facts.securitySources;
    expect(alertLists(REPO, source.facts, source.now)).toMatchObject({
      dependabot: { read: "unread", at: source.facts.security.at, rows: [{ number: 901 }] },
      code: { read: "unread", at: source.facts.security.at },
    });
    const reads = { security: [{ ...HELD, object: "security" }] };
    expect(alertLists(REPO, source.facts, source.now, reads).code.at).toBe(OLD);
    expect(securityPane(source).read).toBe(false);
  });

  const LISTS = { dependabot: "Dependabot", code: "Code scanning" } as const;
  it.each([
    ["dependabot", "with rows", { read: HELD, numbers: [901] }],
    ["dependabot", "empty", { read: HELD, numbers: [] }],
    ["code", "with rows", { read: HELD, numbers: [901] }],
    ["code", "empty", { read: HELD, numbers: [] }],
  ] as const)("shows a new critical %s alert while the other list is held %s", (list, _, held) => {
    const sibling = list === "dependabot" ? "code" : "dependabot";
    const kept = held.numbers.map((number) => `${sibling} ${number}`);
    const source = sweepOf(
      pair(list, { read: record, numbers: [902] }, { read: held.read, numbers: [...held.numbers] }),
    );
    const pane = securityPane(source);
    expect(shown(source).sort()).toEqual([`${list} 902`, ...kept].sort());
    const [spi] = pane.lanes;
    const key =
      list === "dependabot" ? "spi:dep:org.example:sample" : "spi:code:CodeQL:java/sample";
    expect(spi?.figure.blocks.flatMap(({ rules }) => rules)).toContain(key);
    expect(spi?.byRule.rules.find((rule) => rule.key === key)?.alerts).toEqual(exact(1));
    expect(spi?.byRepository.rows.map(({ repository, alerts }) => [repository, alerts])).toEqual([
      ["partition", atLeast(1 + kept.length)],
    ]);
    expect(words(pane.page.headline)).toContain(`≥${1 + kept.length} critical`);
    const name = `${sibling === "code" ? "code scanning" : "Dependabot"} alerts in partition`;
    expect(words(pane.page.banner)).toBe(
      `1 list not read: ${name}${kept.length ? " (counted from an earlier read)" : ""}. Counts marked ≥ may be higher.`,
    );
    expect(pane.unread).toEqual([
      {
        repository: "partition",
        list: sibling,
        retained: kept.length > 0,
        at: OLD,
        record: held.read,
      },
    ]);
    expect(words(spi?.byRepository.rows[0]?.unread ?? [])).toMatch(
      `${LISTS[sibling]} alerts not read this sweep`,
    );
  });

  it("drops an alert closed since once its own list is read whole, though the combined record keeps it", () => {
    const own = (state: State) =>
      shown(sweepOf(pair("dependabot", state, { read: HELD, numbers: [] })));
    expect(own({ read: record, numbers: [] })).toEqual([]);
    expect(own({ read: HELD, numbers: [901, 902] })).toEqual(["dependabot 901", "dependabot 902"]);
  });

  it.each([
    ["whole, on a first sweep", { read: record, numbers: [902] }, { read: FAILED }, true],
    [
      "whole, on a later sweep",
      { read: record, numbers: [902] },
      { read: HELD, numbers: [901] },
      true,
    ],
    ["whole and empty", { read: record, numbers: [] }, { read: HELD, numbers: [901] }, true],
    ["in part", { read: CUT, numbers: [902] }, { read: HELD, numbers: [901] }, true],
    [
      "in part, with no alert readable",
      { read: CUT, numbers: [] },
      { read: HELD, numbers: [901] },
      false,
    ],
    ["not at all", { read: HELD, numbers: [901] }, { read: HELD, numbers: [901] }, false],
  ] as [string, State, State, boolean][])(
    "when every repository lost code scanning, reads Dependabot %s",
    (_, dependabot, code, read) => {
      const pane = securityPane(sweepOf(sourcesOf(dependabot, code), true));
      expect(pane.read).toBe(read);
      expect(pane.page.headline.join() === "Security not read.").toBe(!read);
      expect(pane.lanes.some(({ byRule }) => byRule.rules.length > 0)).toBe(read);
      if (read) expect(pane.lanes[0]?.total.atLeast).toBe(true);
    },
  );

  const part = { read: CUT, numbers: [902] };
  it.each([
    [
      "one read in part",
      part,
      { read: record, numbers: [] },
      "1 list not read: Dependabot alerts in partition (read in part)",
      [undefined],
    ],
    ["both read in part", part, part, "2 lists not read: partition (read in part)", [undefined]],
    [
      "one in part beside one held",
      part,
      { read: HELD, numbers: [901] },
      "2 lists not read: Dependabot alerts in partition (read in part), code scanning alerts in partition (counted from an earlier read)",
      [undefined, OLD],
    ],
    [
      "both held since one time",
      { read: HELD, numbers: [901] },
      { read: HELD, numbers: [901] },
      "2 lists not read: partition (counted from an earlier read)",
      [OLD],
    ],
    [
      "both held, since different times",
      { read: HELD, numbers: [901] },
      { read: { ...HELD, retainedFrom: NOW }, numbers: [901] },
      "2 lists not read: partition (counted from an earlier read)",
      [undefined],
    ],
  ] as [string, State, State, string, (string | undefined)[]][])(
    "names %s, with a time only when it is one",
    (_, dependabot, code, said, times) => {
      const pane = securityPane(sweepOf(sourcesOf(dependabot, code)));
      expect(words(pane.page.banner)).toBe(`${said}. Counts marked ≥ may be higher.`);
      expect(pane.unread.map(({ at }) => at)).toEqual(times);
    },
  );

  it("never says rows read now in part are from an earlier read", () => {
    const [spi] = securityPane(sweepOf(sourcesOf(part, { read: HELD, numbers: [901] }))).lanes;
    const row = spi?.byRepository.rows.find(({ repository }) => repository === "partition");
    expect(words(row?.sub ?? [])).toBe(
      "≥2 critical · Dependabot read in part, code scanning not read",
    );
    expect(words(row?.unread ?? [])).toBe(
      "Dependabot alerts read in part this sweep. Code scanning alerts not read this sweep; counted from an earlier read.",
    );
    const where = (scanner: string) =>
      spi?.byRule.rules
        .find(({ key }) => key.startsWith(`spi:${scanner}:`))
        ?.opened.where.filter(({ read }) => !read)
        .map(({ files }) => words(files));
    expect(where("dep")).toEqual(["Dependabot alerts read in part this sweep"]);
    expect(where("code")).toEqual([
      "Code scanning alerts not read this sweep; those shown are from the last read",
    ]);
  });
});
