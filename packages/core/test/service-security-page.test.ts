// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow } from "@spi-code/contracts";
import { ViewSnapshotSchema } from "@spi-code/contracts";
import { expect, test } from "vitest";
import type { TodayLine } from "../src/brief/lines";
import { closedFix } from "../src/brief/service-security";
import type { ReadRecord } from "../src/evidence/index";
import type {
  AlertSource,
  CodeAlertFact,
  DependencyAlertFact,
  Facts,
  ForkRuns,
  IssueFact,
  JobDetail,
  PastPrFact,
  PrFact,
  RadarFacts,
  RepoFact,
} from "../src/facts";
import { factsSchema } from "../src/facts-schema";
import type { SweepReads } from "../src/sweep/index";
import { withAlertSources } from "./harness";
import { servicePages } from "./service-page";
import { SWEEP_1116_NOW, sweep1116Context, sweep1116Facts } from "./sweep-1116";

const viewSchema = ViewSnapshotSchema.shape.services.unwrap().element.shape.view.unwrap();
const repoOf = (fork: string) => `Azure/osdu-spi-${fork}`;
const NOW = SWEEP_1116_NOW.toISOString();
const KEPT = "2026-11-16T22:14:00.000Z";
const ago = (days: number) => new Date(SWEEP_1116_NOW.getTime() - days * 86_400_000).toISOString();

function dep(
  number: number,
  pkg: string,
  manifest: string,
  overrides: Partial<DependencyAlertFact> = {},
): DependencyAlertFact {
  return {
    number,
    severity: "high",
    package: pkg,
    ecosystem: "maven",
    manifest,
    fixed: "2.0.0",
    advisory: `GHSA-${number}`,
    summary: `Advisory ${number}`,
    url: `https://github.com/${repoOf("search")}/security/dependabot/${number}`,
    createdAt: ago(10),
    ...overrides,
  };
}

function code(
  number: number,
  rule: string,
  path: string,
  overrides: Partial<CodeAlertFact> = {},
): CodeAlertFact {
  return {
    number,
    severity: "high",
    rule,
    description: `Rule ${rule}`,
    tool: "CodeQL",
    path,
    url: `https://github.com/${repoOf("search")}/security/code-scanning/${number}`,
    createdAt: ago(10),
    ...overrides,
  };
}

function closed(number: number, head: string): PastPrFact {
  return {
    number,
    title: `Bump ${number}`,
    url: `https://github.com/${repoOf("search")}/pull/${number}`,
    head,
    base: "main",
    createdAt: ago(9),
    closedAt: ago(8),
  };
}

type Alerts = { dependabot?: DependencyAlertFact[]; code?: CodeAlertFact[] };
function withAlerts(alerts: Alerts, pastPrs?: PastPrFact[]): Facts {
  const facts = sweep1116Facts();
  const github = facts.github.data?.repos[repoOf("search")];
  if (!facts.security.data || !github) throw new Error("Search facts missing");
  facts.security.data[repoOf("search")] = alerts;
  if (pastPrs) github.pastPrs = pastPrs;
  return withAlertSources(facts);
}

function viewOf(facts: Facts, fork = "search", reads: SweepReads = {}) {
  const context = { ...sweep1116Context, words: "app" as const };
  const view = servicePages(facts, reads, SWEEP_1116_NOW, context).views.get(fork);
  if (!view) throw new Error(`No page for ${fork}`);
  return view;
}
function page(facts: Facts, fork?: string, reads?: SweepReads) {
  const { security } = viewOf(facts, fork, reads);
  if (!security) throw new Error("No Security page");
  return security;
}
type Page = ReturnType<typeof page>;
const line = ({ part, what, notes = [], closed: shut = [], status, link, held }: ServiceRow) =>
  [
    `${held ? "~" : ""}${part || "-"}`,
    what,
    [...notes, ...shut.map(({ label }) => ({ text: `(${label})` }))]
      .map(({ text }) => text)
      .join(" · "),
    `${status[0]?.count.n}${status[0]?.count.atLeast ? "+" : ""} ${status[0]?.word}`,
    link?.label,
  ]
    .filter(Boolean)
    .join(" | ");
const lines = ({ sections }: Page) =>
  sections.flatMap(({ label, gap, rows, held = [] }) => {
    let drawn = 0;
    const upTo = (end = rows.length) => {
      const next = rows.slice(drawn, end).map((row) => `  ${line(row)}`);
      drawn = Math.max(drawn, end);
      return next;
    };
    return [
      `${label}${gap ? ` △ ${gap}` : ""}`,
      ...held.flatMap((band) => [
        ...upTo(band.after),
        `  ${band.text}${band.at ? ` ${band.at.slice(11, 16)}` : ""}`,
        ...band.rows.map((row) => `  ${line(row)}`),
      ]),
      ...upTo(),
    ];
  });
const rowOf = ({ sections }: Page, id: string) =>
  sections
    .flatMap(({ rows, held = [] }) => [...rows, ...held.flatMap((band) => band.rows)])
    .find((row) => row.id === id || row.ids?.includes(id));
const items = (row: ServiceRow | undefined) =>
  row?.groups?.flatMap((group) =>
    group.items.map(({ lead, link, title, at }) =>
      [lead ?? link?.label, title, at?.slice(0, 10)].filter(Boolean).join(" | "),
    ),
  );

test("16 Nov: legal's mixed Guava group opens to each, and partition's #77 opens to its rule and path beside PR #115", () => {
  const legal = page(withAlertSources(sweep1116Facts()), "legal");
  expect(legal.chip).toEqual({ open: { n: 3, atLeast: false } });
  expect(lines(legal)).toEqual([
    "Shipped SPI code",
    "  High | Disabled Spring CSRF protection | provider/legal-azure · AzureIstioSecurityConfig.java, AADSecurityConfig.java | 2 open",
    "Shipped upstream code",
    "  Medium | json → 20260719 | JSON-java: JSONTokener Has Unbounded Numeric String Resource-Exhaustion DoS · legal-core/pom.xml | 1 open | Dependabot #5",
    "Tests",
    "  High | guava → 33.7.2 | 1 high, 1 medium, 1 low · testing/legal-test-core/pom.xml · (PR #55 closed) | 3 open",
    "  High | TrustManager that accepts all certificates | testing/legal-test-core · TestUtils.java | 1 open | CodeQL #4",
    "  Medium | commons-lang3 → 3.18.0 | Apache Commons Lang is vulnerable to Uncontrolled Recursion when processing long inputs · testing/legal-test-core/pom.xml · (PR #28 closed) | 1 open | Dependabot #3",
  ]);
  const manifest = "testing/legal-test-core/pom.xml";
  expect(items(rowOf(legal, "tests:dep:com.google.guava:guava"))).toEqual([
    `Dependabot #4 | High · ${manifest} | 2026-10-27`,
    `Dependabot #1 | Medium · ${manifest} | 2026-09-17`,
    `Dependabot #2 | Low · ${manifest} | 2026-09-17`,
  ]);
  const bump = rowOf(
    page(withAlertSources(sweep1116Facts()), "partition"),
    "tests:dep:org.apache.httpcomponents.client5:httpclient5",
  );
  expect(bump?.closed?.map(({ url }) => url)).toEqual([
    "https://github.com/Azure/osdu-spi-partition/pull/115",
  ]);
  expect(bump?.link?.label).toBe("Dependabot #77");
  expect(items(bump)?.slice(1)).toEqual(["Path | testing/partition-test-core/pom.xml"]);
});

test("shipped alerts are counted and tests and tooling are not, whatever a dependency's scope", () => {
  const security = page(
    withAlerts({
      dependabot: [
        dep(1, "com.google.guava:guava", "provider/search-azure/pom.xml"),
        dep(2, "com.google.guava:guava", "provider/search-azure/pom.xml", { severity: "medium" }),
        dep(3, "org.apache.commons:commons-lang3", "pom.xml", { severity: "critical" }),
        dep(4, "org.apache.commons:commons-lang3", "testing/pom.xml"),
        dep(5, "io.netty:netty-all", "search-core/pom.xml", { scope: "development" }),
        dep(6, "actions/checkout", ".github/workflows/pom.xml", {
          scope: "development",
          severity: "critical",
        }),
      ],
      code: [
        code(10, "java/csrf", "provider/search-azure/src/main/java/AADSecurityConfig.java"),
        code(12, "java/xss", "search-core/src/main/java/Search Page.java", { severity: "medium" }),
        code(13, "java/csrf", "search-core/src/test/java/SecurityConfiguration.java"),
        code(14, "actions/permissions", "no file associated with this alert"),
        code(15, "js/xss", "docs/Build Notes/page.js"),
      ],
    }),
  );
  expect(security.chip).toEqual({ open: { n: 5, atLeast: false } });
  expect(
    security.sections.map(({ label, rows }) => [
      label,
      ...rows.map((row) => [row.part, row.status[0]?.count.n].join(" ")),
    ]),
  ).toEqual([
    ["Shipped SPI code", "High 2", "High 1"],
    ["Shipped upstream code", "Critical 1", "Medium 1"],
    ["Tests and tooling", "Critical 1", "High 1", "High 1", "High 1", "High 1", "High 1"],
  ]);
});

test.each([
  ["severity", { severity: undefined }, ["", undefined, "Rule severity | Warning"]],
  ["severity of either kind", { severity: undefined, ruleSeverity: undefined }, ["", undefined]],
  ["path", { path: undefined }, ["High", undefined, "Rule severity | Warning"]],
  ["date", { createdAt: "" }, ["High", "blank", "Rule severity | Warning"]],
])("an alert with no %s is a row with that field blank", (_, absent, [part, when, severity]) => {
  const path = "search-core/src/main/java/Replay.java";
  const alert = { ...code(1, "java/xss", path, { ruleSeverity: "warning" }), ...absent };
  const row =
    rowOf(page(withAlerts({ code: [alert], dependabot: [] })), "upstream:code:CodeQL:java/xss") ??
    rowOf(page(withAlerts({ code: [alert], dependabot: [] })), "tests:code:CodeQL:java/xss");
  expect(row?.part).toBe(part);
  expect(row?.at === undefined).toBe(when === "blank");
  expect(items(row)).toEqual([
    "Rule | java/xss",
    ...(severity ? [severity] : []),
    ...(alert.path ? [`Path | ${path}`] : []),
  ]);
});

test("a group says its split with what has no severity, never a rule's, and no age when one has no date", () => {
  const path = "search-core/src/main/java/Replay.java";
  const row = rowOf(
    page(
      withAlerts({
        dependabot: [],
        code: [
          code(3, "java/xss", path, { severity: undefined, ruleSeverity: "error" }),
          code(2, "java/xss", path, { severity: "medium", ruleSeverity: "error", createdAt: "" }),
        ],
      }),
    ),
    "upstream:code:CodeQL:java/xss",
  );
  expect(row?.part).toBe("Medium");
  expect(row?.notes?.[0]?.text).toBe("1 medium, 1 no severity");
  expect(row?.at).toBeUndefined();
  expect(items(row)).toEqual([
    "Rule | java/xss",
    "Rule severity | Error",
    `CodeQL #2 | Medium · ${path}`,
    `CodeQL #3 | ${path} | ${ago(10).slice(0, 10)}`,
  ]);
});

test.each(["unknown", "", "2026-11", "2026-11-31"])(
  "an alert opened at %j stands with When blank, alone, in a group and as its oldest, and the page decodes",
  (createdAt) => {
    const manifest = "provider/search-azure/pom.xml";
    const critical = { severity: "critical" as const };
    const view = viewOf(
      withAlerts({
        dependabot: [
          dep(1, "alone", manifest, { createdAt, ...critical }),
          dep(2, "mixed", manifest, { createdAt }),
          dep(3, "mixed", manifest),
          dep(4, "dated", manifest),
          dep(5, "dated", manifest, { createdAt: ago(20) }),
        ],
        code: [code(6, "java/xss", "search-core/src/main/java/A.java", { createdAt })],
      }),
    );
    const decoded = viewSchema.parse(view).security as Page;
    const when = (id: string) => rowOf(decoded, id)?.at;
    expect(when("spi:dep:alone")).toBeUndefined();
    expect(when("spi:dep:mixed")).toBeUndefined();
    expect(when("upstream:code:CodeQL:java/xss")).toBeUndefined();
    expect(when("spi:dep:dated")).toBe(ago(20));
    expect(
      rowOf(decoded, "spi:dep:mixed")?.groups?.flatMap((group) => group.items.map(({ at }) => at)),
    ).toEqual([ago(10), undefined]);
  },
);

test("alerts share an Advisory heading only under one GHSA, and each of several says its own", () => {
  const same = { summary: "Vulnerable OpenSSL included" };
  const manifest = "pom.xml";
  const said = (row: ServiceRow | undefined) => [
    row?.notes?.[0]?.text,
    ...(row?.groups ?? []).flatMap((group) =>
      group.items.map(({ lead, link, title, detail }) =>
        [lead ?? link?.label, title, detail].filter(Boolean).join(" | "),
      ),
    ),
  ];
  const group = (...advisories: string[]) =>
    said(
      rowOf(
        page(
          withAlerts({
            dependabot: advisories.map((advisory, at) =>
              dep(9 - at, "openssl", manifest, { ...same, advisory }),
            ),
            code: [],
          }),
        ),
        "upstream:dep:openssl",
      ),
    );
  expect(group("GHSA-a", "GHSA-a")).toEqual([
    same.summary,
    `Advisory | ${same.summary} | GHSA-a`,
    "Dependabot #9 | High · pom.xml",
    "Dependabot #8 | High · pom.xml",
  ]);
  expect(group("GHSA-a", "GHSA-b")).toEqual([
    manifest,
    `Dependabot #9 | High · pom.xml | ${same.summary} · GHSA-a`,
    `Dependabot #8 | High · pom.xml | ${same.summary} · GHSA-b`,
  ]);
  expect(group("", "")).toEqual([
    manifest,
    `Dependabot #9 | High · pom.xml | ${same.summary}`,
    `Dependabot #8 | High · pom.xml | ${same.summary}`,
  ]);
  expect(group("")).toEqual([same.summary, `Advisory | ${same.summary}`, "Path | pom.xml"]);

  const cryptography = rowOf(
    page(withAlertSources(sweep1116Facts()), "crs-catalog"),
    "tests:dep:cryptography",
  );
  const own = said(cryptography).filter((text) => text?.includes("Vulnerable OpenSSL included in"));
  expect(own.map((text) => text?.split(" | ").at(-1)?.split(" · ").at(-1)).sort()).toEqual([
    "GHSA-537c-gmf6-5ccf",
    "GHSA-5cpq-8wj7-hf2v",
    "GHSA-v8gr-m533-ghj9",
    "GHSA-x4qr-2fvf-3mr5",
  ]);
});

test("one package in two manifest directories is one row with the closed bump of either, never a merged one", () => {
  const name = "org.apache.commons:commons-lang3";
  const match = closed(54, "dependabot/maven/search-core/org.apache.commons-commons-lang3-3.18.0");
  const merged = { ...closed(55, match.head), mergedAt: ago(8) };
  const alerts = {
    dependabot: [dep(22, name, "search-core/pom.xml"), dep(23, name, "pom.xml")],
    code: [],
  };
  const row = rowOf(page(withAlerts(alerts, [match, merged])), `upstream:dep:${name}`);
  expect(row && line(row)).toBe(
    "High | commons-lang3 → 2.0.0 | pom.xml, search-core/pom.xml · (PR #54 closed) | 2 open",
  );
  const fixed = rowOf(page(withAlerts(alerts, [merged])), `upstream:dep:${name}`);
  expect(fixed?.closed).toBeUndefined();
});

test("a closed Dependabot PR fits an alert only when its branch names the package and manifest directory", () => {
  const alert = {
    package: "org.apache.commons:commons-lang3",
    manifest: "testing/storage-test-core/pom.xml",
  };
  const match = closed(
    54,
    "dependabot/maven/testing/storage-test-core/org.apache.commons-commons-lang3-3.18.0",
  );
  const elsewhere = closed(55, "dependabot/maven/testing/org.apache.commons-commons-lang3-3.18.0");
  const root = closed(56, "dependabot/maven/org.apache.commons-commons-lang3-3.18.0");
  const longer = closed(
    57,
    "dependabot/maven/testing/storage-test-core/org.apache.commons-commons-lang3-extra-1.0",
  );
  const deeper = closed(
    59,
    "dependabot/maven/extra/testing/storage-test-core/org.apache.commons-commons-lang3-3.18.0",
  );
  const merged = { ...match, number: 58, mergedAt: ago(8) };
  expect(closedFix(alert, [match, elsewhere, root, longer, deeper, merged])?.number).toBe(54);
  expect(closedFix(alert, [elsewhere, root, longer, deeper, merged])).toBeUndefined();
  expect(closedFix({ ...alert, manifest: "pom.xml" }, [match, elsewhere, root])?.number).toBe(56);
  expect(
    closedFix({ ...alert, manifest: "testing/Storage-Test-Core/pom.xml" }, [match]),
  ).toBeUndefined();
  const example = { package: "example", manifest: "pom.xml" };
  expect(
    closedFix(example, [closed(60, "dependabot/npm_and_yarn/example-3d-1.2.0")]),
  ).toBeUndefined();
  expect(
    closedFix(example, [closed(61, "dependabot/npm_and_yarn/example-1.2.0-rc.1")])?.number,
  ).toBe(61);
});

test("a critical shipped SPI package is Overview's one action, and the tab counts its alerts first in its tone", () => {
  const name = "io.netty:netty-all";
  const critical = { severity: "critical" as const };
  const facts = withAlerts({
    dependabot: [
      dep(1, name, "provider/search-azure/pom.xml", critical),
      dep(2, name, "provider/search-azure/pom.xml", critical),
      dep(3, name, "provider/search-azure/pom.xml"),
      dep(4, "org.example:core", "search-core/pom.xml", critical),
    ],
    code: [code(5, "java/csrf", "provider/search-azure/src/main/java/A.java")],
  });
  const view = viewOf(facts);
  const id = `security:dependabot:${name}`;
  const own = view.overview.sections.find(({ rows }) => rows.some((row) => row.id === id));
  const overview = own?.rows.find((row) => row.id === id);
  expect(overview?.status[0]?.count.n).toBe(1);
  const tone = own?.id === "blocked" ? "bad" : "warn";
  expect(view.security?.chip).toEqual({ open: { n: 5, atLeast: false }, tone });
  const [spi, upstream] = view.security?.sections ?? [];
  expect(spi?.rows[0]).toMatchObject({
    id,
    item: id,
    tone,
    tabs: ["overview"],
    status: [{ count: { n: 3, atLeast: false }, word: "open" }],
  });
  expect(upstream?.rows[0]).toMatchObject({ part: "Critical" });
  expect(upstream?.rows[0]?.tone).toBeUndefined();
});

test("one alert is Open and more a number, and a link says Alert with its scanner in its label", () => {
  const one = [code(3, "java/csrf", "search-core/src/main/java/A.java")];
  const words = (facts: Facts) =>
    page(facts)
      .sections.flatMap(({ rows, held = [] }) => [...rows, ...held.flatMap((band) => band.rows)])
      .map(({ states, link }) => [states, link?.short, link?.label]);
  const open = [{ text: "Open", tone: "quiet" }];
  const whole = { read, rows: [] };
  expect(words(apart(whole, { read, rows: one }))).toEqual([[open, "Alert #3", "CodeQL #3"]]);
  expect(words(apart(whole, { ...failed, rows: one }))).toEqual([[open, "Alert #3", "CodeQL #3"]]);
  expect(words(apart(whole, { read: cut, rows: one }))).toEqual([
    [undefined, "Alert #3", "CodeQL #3"],
  ]);
  const two = [...one, code(4, "java/csrf", "search-core/src/main/java/B.java")];
  const facts = apart(whole, { read, rows: two });
  expect(words(facts)).toEqual([[undefined, undefined, undefined]]);
  const items = page(facts).sections[0]?.rows[0]?.groups?.flatMap((group) => group.items) ?? [];
  expect(items.flatMap(({ link }) => link ?? []).map(({ short, label }) => [short, label])).toEqual(
    [
      ["Alert #4", "CodeQL #4"],
      ["Alert #3", "CodeQL #3"],
    ],
  );
});

test("Overview's To do row for a critical in SPI code links its alert by number, the scanner in its label", () => {
  const spi = "provider/search-azure";
  const links = (alerts: Alerts) =>
    viewOf(withAlerts({ dependabot: [], code: [], ...alerts }))
      .overview.sections.flatMap(({ rows }) => rows)
      .filter(({ id }) => id.startsWith("security:"))
      .map(({ link }) => [link?.short, link?.label]);
  const severity = "critical" as const;
  expect(links({ dependabot: [dep(24, "x:a", `${spi}/pom.xml`, { severity })] })).toEqual([
    ["Alert #24", "Dependabot #24"],
  ]);
  expect(
    links({ code: [code(5, "java/sqli", `${spi}/src/main/java/A.java`, { severity })] }),
  ).toEqual([["Alert #5", "CodeQL #5"]]);
});

test("both lists read with no open alert is no section and an exact 0", () => {
  expect(page(withAlerts({ dependabot: [], code: [] }))).toEqual({
    chip: { open: { n: 0, atLeast: false } },
    sections: [],
  });
});

const read = {
  source: repoOf("search"),
  object: "alerts",
  observedAt: NOW,
  completeness: { kind: "complete" as const },
};
const failed = { read: { ...read, failure: "HTTP 502", retainedFrom: KEPT } };
const DEP = [
  dep(1, "guava", "search-core/pom.xml"),
  dep(2, "guava", "provider/search-azure/pom.xml"),
];
const CODE = [code(3, "java/csrf", "search-core/src/main/java/A.java")];
type Source<T> = AlertSource<T>;
function apart(dependabot: Source<DependencyAlertFact>, scanning: Source<CodeAlertFact>): Facts {
  const facts = withAlerts({ dependabot: DEP, code: CODE });
  facts.security.error = "HTTP 502";
  facts.securitySources = { [repoOf("search")]: { dependabot, code: scanning } };
  return facts;
}
const DEP_SPI =
  "High | guava → 2.0.0 | Advisory 2 · provider/search-azure/pom.xml | 1 open | Dependabot #2";
const DEP_UP = "High | guava → 2.0.0 | Advisory 1 · search-core/pom.xml | 1 open | Dependabot #1";
const CODE_UP = "High | Rule java/csrf | search-core · A.java | 1 open | CodeQL #3";
const DEP_HELD = "  Dependabot alerts not read 22:14";
const cut = {
  ...read,
  completeness: { kind: "cut" as const, reason: "malformed alerts", read: 2, total: 3 },
};
test.each([
  [
    "Dependabot read now with a malformed row",
    apart({ read: cut, rows: DEP }, { read, rows: [] }),
    { n: 2, atLeast: true },
    [
      "Shipped SPI code",
      `  ${DEP_SPI.replace("1 open", "1+ open")}`,
      "Shipped upstream code",
      `  ${DEP_UP.replace("1 open", "1+ open")}`,
    ],
  ],
  [
    "Dependabot older than two reads",
    apart({ read: { ...read, observedAt: KEPT }, rows: DEP }, { read, rows: [] }),
    { n: 0, atLeast: true },
    [
      "Shipped SPI code",
      DEP_HELD,
      `  ~${DEP_SPI}`,
      "Shipped upstream code",
      DEP_HELD,
      `  ~${DEP_UP}`,
    ],
  ],
  [
    "no alert of a partial list could be read",
    apart({ read: cut, rows: [] }, { read, rows: [] }),
    { n: 0, atLeast: true },
    ["Dependabot alerts △ search's Dependabot alerts"],
  ],
  [
    "Dependabot failed with rows kept",
    apart({ ...failed, rows: DEP }, { read, rows: CODE }),
    { n: 1, atLeast: true },
    [
      "Shipped SPI code",
      DEP_HELD,
      `  ~${DEP_SPI}`,
      "Shipped upstream code",
      `  ${CODE_UP}`,
      DEP_HELD,
      `  ~${DEP_UP}`,
    ],
  ],
  [
    "code scanning failed with none kept",
    apart({ read, rows: DEP }, { read: { ...read, failure: "HTTP 502" } }),
    { n: 2, atLeast: true },
    [
      "Shipped SPI code",
      `  ${DEP_SPI}`,
      "Shipped upstream code",
      `  ${DEP_UP}`,
      "Code scanning alerts △ search's Code scanning alerts",
    ],
  ],
  [
    "Dependabot hidden",
    apart({ read, hidden: true }, { read, rows: CODE }),
    { n: 1, atLeast: true },
    ["Shipped upstream code", `  ${CODE_UP}`, "Dependabot alerts △ search's Dependabot alerts"],
  ],
  [
    "one failed with an empty list kept",
    apart({ ...failed, rows: [] }, { read, rows: [] }),
    { n: 0, atLeast: true },
    ["Dependabot alerts △ search's Dependabot alerts"],
  ],
])("%s: its own line stands, and the other list's read with it", (_, facts, open, expected) => {
  const security = page(facts);
  expect(security.chip).toEqual({ open });
  expect(lines(security)).toEqual(expected);
});

const pom = (fork: string) => `provider/${fork}-azure/pom.xml`;
const java = (fork: string) => `provider/${fork}-azure/src/main/java/A.java`;
const critical = (fork: string) => ({
  dependabot: [
    dep(1, "io.netty:netty-all", pom(fork), {
      severity: "critical",
      url: `https://github.com/${repoOf(fork)}/security/dependabot/1`,
    }),
  ],
  code: [
    code(2, "java/sqli", java(fork), {
      severity: "critical",
      url: `https://github.com/${repoOf(fork)}/security/code-scanning/2`,
    }),
  ],
});
const LEADS = {
  dependabot: ["Rule | GHSA-1", `Path | ${pom("file")}`],
  code: ["Rule | java/sqli", `Path | ${java("file")}`],
};
const WORDS = { dependabot: "Dependabot alerts", code: "Code scanning alerts" };
type Edit = (own: { repo: RepoFact; runs: ForkRuns; facts: Facts }) => void;
/** The sweep's quiet fork with these reads of its lists, a critical in each named list, partition sharing it or not, and other work. */
function quiet(
  reads: Record<"dependabot" | "code", ReadRecord>,
  rows: Partial<ReturnType<typeof critical>>,
  shared = false,
  edit: Edit = () => undefined,
  unread: SweepReads = {},
  amend?: Parameters<typeof servicePages>[5],
) {
  const facts = withAlerts({});
  const { data } = facts.security;
  const repo = facts.github.data?.repos[repoOf("file")];
  const runs = facts.runs.data?.[repoOf("file")];
  if (!data || !repo || !runs) throw new Error("File facts missing");
  edit({ repo, runs, facts });
  data[repoOf("partition")] = { dependabot: [], code: [], ...(shared && critical("partition")) };
  // The combined record says the opposite of the lists, so a surface that reads it is wrong.
  data[repoOf("file")] =
    rows.dependabot || rows.code ? { dependabot: [], code: [] } : critical("file");
  withAlertSources(facts);
  facts.securitySources = {
    ...facts.securitySources,
    [repoOf("file")]: {
      dependabot: { read: reads.dependabot, rows: rows.dependabot ?? [] },
      code: { read: reads.code, rows: rows.code ?? [] },
    },
  };
  const context = { ...sweep1116Context, words: "app" as const };
  const failure = [{ ...failed.read, source: repoOf("file"), object: "security" }];
  const { homes, views, fleet } = servicePages(
    facts,
    { security: failure, ...unread },
    SWEEP_1116_NOW,
    context,
    undefined,
    amend,
  );
  const [home, view] = [homes.get("file"), views.get("file")];
  const sections = view?.overview.sections.filter(({ id }) => id !== "moving") ?? [];
  const drawn = sections.flatMap((own) => own.rows);
  const place = fleet.forks.yours.includes("file") ? "yours" : (home?.forks ?? home?.mark.kind);
  const acts = drawn.some(({ id, held }) => !(held && id.startsWith("security:")));
  // One rule for every state and kind: work the sidebar or Overview shows puts the fork in Yours, and has no check.
  expect(place).toBe(acts || home?.mark.kind === "count" ? "yours" : home?.mark.kind);
  if (acts) expect(home?.mark.kind).not.toBe("check");
  return {
    mark: home?.mark,
    ids: [...(home?.overview ?? []), ...drawn].map(({ id }) => id),
    todo: view?.chips.todo.n,
    tone: view?.security?.chip.tone,
    rows: drawn.map((row) => [row.held ?? false, items(row)]),
    band: sections.map(({ held }) => held)[0],
    place,
  };
}

const old = { ...read, observedAt: KEPT };
const none = { ...read, failure: "HTTP 502" };
test.each(
  (
    [
      ["read whole", read, read, "current"],
      ["read in part", cut, read, "current"],
      ["read whole, the other held", read, failed.read, "current"],
      ["read whole and shared, the other held", read, failed.read, "current", true],
      ["read whole, the other lost", read, none, "current"],
      ["read in part, the other held", cut, failed.read, "current"],
      ["held", failed.read, read, "held"],
      ["held and shared", failed.read, read, "held", true],
      ["older than two reads", old, read, "held"],
      ["held, and the other", failed.read, failed.read, "held"],
      ["read whole, the alert closed", read, read, "check"],
      ["read whole, the alert closed, the other held", read, failed.read, "unread"],
    ] as const
  ).flatMap(([said, own, other, state, shared]) =>
    (["dependabot", "code"] as const).map((scanner) => ({
      said,
      own,
      other,
      state,
      scanner,
      shared,
    })),
  ),
)(
  "the sidebar, Overview and Forks agree on a critical $scanner alert: $said",
  ({ own, other, state, scanner, shared }) => {
    const reads =
      scanner === "code" ? { dependabot: other, code: own } : { dependabot: own, code: other };
    const open = state === "current" || state === "held";
    const rows = open ? { [scanner]: critical("file")[scanner] } : {};
    const current = state === "current";
    const { ids: _, ...found } = quiet(reads, rows, shared);
    expect(found).toEqual({
      mark: current
        ? { kind: "count", count: 1, tone: "warning" }
        : { kind: state === "held" ? "unread" : state },
      todo: current ? 1 : 0,
      tone: current ? "warn" : undefined,
      rows: open ? [[!current, LEADS[scanner]]] : [],
      band: state === "held" ? { text: `${WORDS[scanner]} not read`, at: KEPT } : undefined,
      place: current ? "yours" : state === "held" ? "unread" : state,
    });
  },
);

const AT = "2026-11-17T00:30:00Z";
const opened = { number: 910, title: "Work", createdAt: AT, updatedAt: AT, labels: [] };
const pull =
  (head: string, edit: Partial<PrFact> = {}): Edit =>
  ({ repo }) => {
    const refs = { head, base: "main", headSha: "abc", draft: false, checks: [] };
    repo.prs.push({
      ...{ ...opened, ...refs, repo: repo.repo, url: `${repo.url}/pull/910` },
      ...edit,
    });
    repo.openPrs = repo.prs.length;
  };
/** A PR whose one check failed, at the step its job names when it was read. */
const red =
  (head: string, name = "Java Build", job?: Partial<JobDetail>): Edit =>
  (own) => {
    const check = { id: 1, name, workflow: "Validation" };
    pull(head, { checks: [{ ...check, status: "COMPLETED", conclusion: "FAILURE" }] })(own);
    const read = { id: 1, name, status: "completed", conclusion: "failure", url: "", steps: [] };
    if (job && own.facts.details.data)
      own.facts.details.data[`${own.repo.repo}#1`] = { ...read, environment: [], ...job };
  };
const issue =
  (title: string, labels: string[], edit: Partial<IssueFact> = {}): Edit =>
  ({ repo }) => {
    const url = `${repo.url}/issues/910`;
    repo.issues.push({ ...opened, repo: repo.repo, url, comments: 0, title, labels, ...edit });
    repo.openIssues = repo.issues.length;
  };
const failLast =
  (workflow: "sync" | "template" | "main"): Edit =>
  ({ runs }) => {
    const [run] = runs[workflow];
    if (!run) throw new Error(`No ${workflow} run`);
    run.conclusion = "failure";
  };
/** The environment is ready, and the fork is on search's older template. */
const dispatch: Edit = ({ repo, facts }) => {
  const marker = facts.github.data?.repos[repoOf("search")]?.marker;
  if (!marker || !facts.lifecycle.data) throw new Error("Template facts missing");
  repo.marker = marker;
  facts.lifecycle.data.reset = [];
};
const onlyLane: Edit = (own) => {
  for (const other of Object.values(own.facts.github.data?.repos ?? {})) other.prs = [];
  if (own.facts.lifecycle.data) own.facts.lifecycle.data.reset = [];
  red("dependabot/a", "Deploy and Test", { failedStep: "Borrow" })(own);
};
const missedCascade: Edit = (own) => {
  const at = { createdAt: "2026-11-16T22:00:00Z", mergedAt: "2026-11-16T22:10:00Z" };
  const merge = { number: 901, title: "Sync", url: `${own.repo.url}/pull/901`, ...at };
  own.repo.pastPrs = [{ ...merge, head: "sync/upstream-1", base: "fork_upstream" }];
  Object.assign(own.runs, { sync: [], cascade: [], cascadeReadAt: NOW });
  issue("Upstream Sync Ready", ["upstream-sync"], { createdAt: "2026-11-16T22:00:01Z" })(own);
};
const radar =
  (edit: Partial<RadarFacts["services"][string]>): Edit =>
  ({ facts }) =>
    void Object.assign(facts.radar.data?.services.file ?? {}, edit);
const change = {
  title: "Change",
  url: "https://community.opengroup.org/x",
  at: AT,
  headSha: "abc",
};
const runsFailed = { runs: [{ ...failed.read, source: repoOf("file"), object: "fork-runs" }] };
const SQLI = "security:code:rule java/sqli";

const uncounted = (lines: TodayLine[]): TodayLine[] =>
  lines.map((line) =>
    line.rollout && line.forks?.includes("file")
      ? { ...line, status: [{ n: 0, word: "not read", atLeast: true }] }
      : line,
  );
const checking = pull("sync/upstream-1", {
  base: "fork_upstream",
  checks: [{ id: 1, name: "Java Build", workflow: "Validation", status: "IN_PROGRESS" }],
} as Partial<PrFact>);

interface Kind {
  held?: "code";
  alert?: true;
  shared?: true;
  unread?: SweepReads;
  place?: "unread";
  amend?: Parameters<typeof servicePages>[5];
}
test.each<[kind: string, id: string, edit?: Edit, more?: Kind]>([
  ["a sync PR", "gate1:file", pull("sync/upstream-1", { base: "fork_upstream" })],
  ["an Integration PR", "gate2:file", pull("release/upstream-1")],
  ["a template PR to review", "rollout:file", pull("template-sync/1")],
  ["a failing template PR", "template-red:file", red("template-sync/1")],
  ["a failing release PR", `release-red:${repoOf("file")}#910`, red("release-please--main")],
  [
    "an image that cannot be pulled",
    `access:${repoOf("file")}#910`,
    red("dependabot/a", "Deploy and Test", {
      failedStep: "Verify",
      reason: "pull ghcr.io/azure/osdu-spi-file:1: manifest unknown",
    }),
  ],
  ["a lane to re-run", "stack:lanes", onlyLane],
  [
    "a failed lane deploy",
    "lane-deploy:file",
    ({ repo }) => {
      repo.deployments = (repo.deployments ?? []).map((own) => ({ ...own, state: "FAILURE" }));
    },
  ],
  ["a failed main", "main:file", failLast("main")],
  ["a failed sync", "sync-run:file", failLast("sync")],
  ["a failed template sync", "template-run:file", failLast("template")],
  ["a halted sync", "halt:file", issue("Halt", ["sync-failed"], { halt: "UNCLASSIFIED: x" })],
  ["a merge conflict", "conflict:file:910", issue("Conflict", ["conflict"])],
  [
    "a stopped cascade",
    "cascade:file",
    issue("Upstream Sync", ["upstream-sync", "cascade-failed"]),
  ],
  ["a cascade that did not start", "cascade-missed:file", missedCascade],
  ["labels to apply", "labels:file", issue("Label Configuration Update Required", [])],
  [
    "an entry to rule",
    "radar:file",
    radar({ queued: [{ ...change, sha: "abc", paths: ["new/a"] }] }),
  ],
  ["a dispatch", "rollout:file", dispatch],
  ["a dispatch, code scanning held", "rollout:file", dispatch, { held: "code" }],
  ["a dispatch, the runs not read", "rollout:file", dispatch, { unread: runsFailed }],
  [
    "a dispatch, code scanning held and the runs not read",
    "rollout:file",
    dispatch,
    { held: "code", unread: runsFailed },
  ],
  ["a current alert", SQLI, undefined, { alert: true }],
  ["a current alert it shares", SQLI, undefined, { alert: true, shared: true }],
  [
    "a dispatch counted as 0 while another fork's review is not read",
    "rollout:file",
    dispatch,
    { amend: uncounted },
  ],
  ["only a sync PR whose checks still run", "gate1:file", checking, { place: "unread" }],
  [
    "only a provider change to port",
    "port:file",
    radar({
      forkPrs: [],
      merged: [{ ...change, iid: 5, mergedAt: AT, paths: ["provider/file-azure/pom.xml"] }],
    }),
    { place: "unread" },
  ],
])("a fork with a held critical alert and %s is placed by that work", (_, id, edit, more = {}) => {
  const { held = "dependabot", alert, shared, unread, place = "yours", amend } = more;
  const all = critical("file");
  const reads = { dependabot: read, code: read, [held]: failed.read };
  const found = quiet(reads, alert ? all : { [held]: all[held] }, shared, edit, unread, amend);
  expect(found.ids).toContain(id);
  expect(found.rows).toContainEqual([true, LEADS[held]]);
  expect(found.place).toBe(place);
});

test("a dispatch counted as 0 puts a fork with nothing unread in Yours, marked not read", () => {
  const whole = { dependabot: read, code: read };
  const counted = quiet(whole, {}, false, dispatch);
  expect([counted.mark, counted.place]).toEqual([
    { kind: "count", count: 1, tone: "warning" },
    "yours",
  ]);
  const unknown = quiet(whole, {}, false, dispatch, {}, uncounted);
  expect([unknown.mark, unknown.place, unknown.todo]).toEqual([{ kind: "unread" }, "yours", 0]);
});

test("a fork's own template PR says what it waits for, beside three to dispatch", () => {
  const facts = withAlertSources(sweep1116Facts());
  const repo = facts.github.data?.repos[repoOf("file")];
  const runs = facts.runs.data?.[repoOf("file")];
  if (!repo || !runs || !facts.lifecycle.data) throw new Error("File facts missing");
  facts.lifecycle.data.reset = [];
  pull("template-sync/1", { reviewDecision: "REVIEW_REQUIRED" })({ repo, runs, facts });
  const context = { ...sweep1116Context, words: "app" as const };
  const { homes, views, lines } = servicePages(facts, {}, SWEEP_1116_NOW, context);
  const line = lines.find(({ members }) => members.some(({ id }) => id === "rollout:file"));
  expect(line?.members).toHaveLength(1);
  expect([line?.status, line?.forks]).toEqual([
    [{ n: 1, word: "to review", atLeast: true }],
    ["file"],
  ]);
  const dispatch = lines.find(({ id }) => id === `${line?.id}:template`);
  expect(dispatch?.status).toEqual([{ n: 3, word: "to dispatch", atLeast: true }]);
  expect(dispatch?.forks).not.toContain("file");
  expect(homes.get("file")?.mark).toEqual({ kind: "count", count: 1, tone: "warning" });
  const view = views.get("file");
  expect(view?.chips.todo).toEqual({ n: 1, atLeast: false });
  const [row] = view?.overview.sections.flatMap(({ rows }) => rows) ?? [];
  expect(row).toMatchObject({
    id: "rollout:file",
    status: [{ count: { n: 1, atLeast: false }, word: "to review" }],
  });
});

test("two held critical lists give their time only when they share it", () => {
  const text = "Code scanning alerts and Dependabot alerts not read";
  const band = (at: string) =>
    quiet({ dependabot: failed.read, code: { ...failed.read, retainedFrom: at } }, critical("file"))
      .band;
  expect(band(KEPT)).toEqual({ text, at: KEPT });
  expect(band("2026-11-16T23:15:00.000Z")).toEqual({ text });
});

test("a held critical shipped SPI row follows the current critical ones and leads the current rest", () => {
  const spi = "provider/search-azure/pom.xml";
  const java = "provider/search-azure/src/main/java";
  const critical = { severity: "critical" as const };
  const rows = [
    dep(1, "netty", spi, critical),
    dep(2, "guava", spi),
    dep(3, "core", "pom.xml", critical),
  ];
  const scanning = [
    code(4, "java/sqli", `${java}/A.java`, critical),
    code(5, "java/csrf", `${java}/B.java`),
    code(6, "java/xss", "search-core/src/main/java/C.java"),
  ];
  const held = (current: CodeAlertFact[]) =>
    page(apart({ ...failed, rows }, { read, rows: current }));
  const band = [
    DEP_HELD,
    `  ~Critical | netty → 2.0.0 | Advisory 1 · ${spi} | 1 open | Dependabot #1`,
  ];
  const csrf = "  High | Rule java/csrf | provider/search-azure · B.java | 1 open | CodeQL #5";
  const rest = [DEP_HELD, `  ~High | guava → 2.0.0 | Advisory 2 · ${spi} | 1 open | Dependabot #2`];
  const upstream = [
    "Shipped upstream code",
    "  High | Rule java/xss | search-core · C.java | 1 open | CodeQL #6",
    DEP_HELD,
    "  ~Critical | core → 2.0.0 | Advisory 3 · pom.xml | 1 open | Dependabot #3",
  ];
  const both = held(scanning);
  expect(lines(both)).toEqual([
    "Shipped SPI code",
    "  Critical | Rule java/sqli | provider/search-azure · A.java | 1 open | CodeQL #4",
    ...band,
    csrf,
    ...rest,
    ...upstream,
  ]);
  expect(both.chip).toEqual({ open: { n: 3, atLeast: true }, tone: "warn" });
  const alone = held(scanning.slice(1));
  expect(lines(alone)).toEqual(["Shipped SPI code", ...band, csrf, ...rest, ...upstream]);
  expect(alone.chip).toEqual({ open: { n: 2, atLeast: true } });
  expect(lines(held([])).slice(0, 4)).toEqual(["Shipped SPI code", ...band, rest[1]]);
});

test("a store from before the lists were kept apart still reads: one repository read for both", () => {
  const facts = withAlerts({ dependabot: DEP, code: CODE });
  delete facts.securitySources;
  const shipped = facts;
  expect(factsSchema.parse(shipped)).toEqual(shipped);
  const record = { ...failed.read, object: "security" };
  const security = page(facts, "search", { security: [record] });
  expect(security.chip).toEqual({ open: { n: 0, atLeast: true } });
  expect(lines(security).filter((text) => text.includes("not read"))).toEqual([
    DEP_HELD,
    DEP_HELD,
    "  Code scanning alerts not read 22:14",
  ]);
});
