// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { ViewSnapshotSchema } from "@spi-code/contracts";
import { describe, expect, test } from "vitest";
import { watchFixtures } from "../../../scripts/watch-generated.mjs";
import { canWaitCauses } from "../src/brief/can-wait-causes";
import { todayLines } from "../src/brief/lines";
import { releasesToday } from "../src/brief/releases-today";
import { serviceHome } from "../src/brief/service-home";
import { sinceOf } from "../src/brief/since";
import { todayHistory, todaySummary } from "../src/brief/today-summary";
import { STACK_REPO, TEMPLATE_REPO } from "../src/config";
import type { ReadRecord } from "../src/evidence";
import type { AlertSources, PrFact, RepoAlerts, RunFact } from "../src/facts";
import { workflowEvidence } from "../src/inspect/item-evidence";
import { groupUrl } from "../src/inspect/repo";
import { withAlertSources } from "./harness";
import {
  sweep1116Context as context,
  SWEEP_1116_NOW as now,
  sweep1116Facts,
  sweep1116Items,
  sweep1116Model,
} from "./sweep-1116";

const facts = withAlertSources(sweep1116Facts());
const model = sweep1116Model(facts);
const items = sweep1116Items(model);
const lines = todayLines(model, items, now, context);
const since = sinceOf(model, facts, now, 300_000);
const pull = (
  repo: string,
  number: number,
  head: string,
  change: Partial<PrFact> = {},
): PrFact => ({
  repo,
  number,
  head,
  base: "main",
  labels: [],
  checks: [],
  draft: false,
  headSha: "abc",
  title: `PR ${number}`,
  createdAt: now.toISOString(),
  updatedAt: now.toISOString(),
  url: `https://github.com/${repo}/pull/${number}`,
  ...change,
});
const summary = () => todaySummary({ model, facts, items, lines, since, now, context });
const objectsIn = (row: ReturnType<typeof summary>["causes"]["rows"][number]) =>
  row.forks.flatMap(({ objects }) => objects);

test.each([
  [
    "ci(spi): run the collaboration acceptance test",
    "ci(spi): run the collaboration acceptance test",
  ],
  [
    "fix(azure): reject x-collaboration unless the partition opts in",
    "fix(azure): reject x-collaboration unless the partition opts in",
  ],
  [
    "chore(notice): refresh NOTICE from Component Governance",
    "chore(notice): refresh NOTICE from Component Governance",
  ],
  ["feat!: drop the v1 route", "feat!: drop the v1 route"],
  ["build(deps): bump log4j", "build(deps): bump log4j"],
  [
    "fix(core): one two three four five six seven eight nine ten eleven twelve",
    "fix(core): one two three four five six seven eight nine ten…",
  ],
  ["run the collaboration test", "Run the collaboration test"],
])("a Backlog PR title keeps its written conventional prefix: %s", (title, headline) => {
  const { rows } = canWaitCauses(
    {
      release: [],
      dependabot: [],
      other: [
        {
          id: "https://github.com/Azure/osdu-spi-test/pull/111",
          repo: "Azure/osdu-spi-test",
          fork: "test",
          group: "fork",
          label: "PR #111",
          url: "https://github.com/Azure/osdu-spi-test/pull/111",
          title,
        },
      ],
      issue: [],
      alert: [],
    },
    { release: [], dependabot: [], other: [], issue: [], alert: [] },
    {
      release: { blocked: 0, waiting: 0 },
      dependabot: { blocked: 0, waiting: 0 },
    },
    now,
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]?.headline).toBe("Other PRs");
  expect(rows[0]?.groups).toEqual([
    { label: headline, objects: ["https://github.com/Azure/osdu-spi-test/pull/111"] },
  ]);
});

test("Dependabot groups by package family and target, and names each PR's artifact", () => {
  const bump = (fork: string, number: number, title: string) => ({
    id: `https://github.com/Azure/osdu-spi-${fork}/pull/${number}`,
    repo: `Azure/osdu-spi-${fork}`,
    fork,
    group: "fork" as const,
    label: `PR #${number}`,
    url: `https://github.com/Azure/osdu-spi-${fork}/pull/${number}`,
    title,
  });
  const netty =
    "build(deps): bump io.netty:netty-all from 4.1.141.Final to 4.1.142.Final in /testing/indexer-test-azure";
  const log4j =
    "build(deps): bump log4j.version from 2.25.5 to 2.25.6 in /testing/indexer-queue-azure-enqueue";
  const gremlin =
    "chore(deps): bump gremlin.version from 3.8.2 to 3.8.3 in /provider/entitlements-v2-azure";
  const dependabot = [
    bump("indexer", 1, netty),
    bump("search", 2, netty),
    bump("indexer", 3, log4j),
    bump("indexer-queue", 4, log4j),
    bump("search", 5, log4j),
    bump("entitlements", 6, gremlin),
    bump("entitlements", 7, "Bump the java group across 1 directory with 3 updates"),
  ];
  const { rows } = canWaitCauses(
    { release: [], dependabot, other: [], issue: [], alert: [] },
    { release: [], dependabot: [], other: [], issue: [], alert: [] },
    { release: { blocked: 0, waiting: 0 }, dependabot: { blocked: 0, waiting: 0 } },
    now,
  );
  const row = rows.find(({ id }) => id === "dependabot");
  const url = (fork: string, number: number) =>
    `https://github.com/Azure/osdu-spi-${fork}/pull/${number}`;
  expect(row?.groups).toEqual([
    {
      label: "log4j → 2.25.6",
      objects: [url("indexer", 3), url("indexer-queue", 4), url("search", 5)],
    },
    { label: "netty → 4.1.142.Final", objects: [url("indexer", 1), url("search", 2)] },
    { label: "Others", objects: [url("entitlements", 6), url("entitlements", 7)] },
  ]);
  const what = new Map(
    row?.forks.flatMap(({ objects }) => objects).map(({ id, what }) => [id, what]),
  );
  expect(what.get(url("indexer", 1))).toBe("netty-all");
  expect(what.get(url("search", 5))).toBe("log4j");
  expect(what.get(url("entitlements", 6))).toBe("gremlin → 3.8.3");
  expect(what.get(url("entitlements", 7))).toBe(
    "Bump the java group across 1 directory with 3 updates",
  );
});

test("a Dependabot family on one fork alone leaves the row ungrouped by label", () => {
  const only = {
    id: "https://github.com/Azure/osdu-spi-unit/pull/9",
    repo: "Azure/osdu-spi-unit",
    fork: "unit",
    group: "fork" as const,
    label: "PR #9",
    url: "https://github.com/Azure/osdu-spi-unit/pull/9",
    title:
      "chore(deps): bump gremlin.version from 3.8.2 to 3.8.3 in /provider/entitlements-v2-azure",
  };
  const { rows } = canWaitCauses(
    { release: [], dependabot: [only], other: [], issue: [], alert: [] },
    { release: [], dependabot: [], other: [], issue: [], alert: [] },
    { release: { blocked: 0, waiting: 0 }, dependabot: { blocked: 0, waiting: 0 } },
    now,
  );
  expect(rows[0]?.groups).toEqual([{ objects: [only.id] }]);
});

test("Release, Dependabot and Other reconcile by PR URL on every complete fork in the watch mornings", () => {
  const recorded = new URL(
    "../../../apps/window/src/views/today/snapshot-1116.json",
    import.meta.url,
  );
  const fixtures = [
    ...watchFixtures().filter(({ name }) => name.startsWith("snapshot-")),
    { name: "16 Nov", path: recorded },
  ];
  for (const { name, path } of fixtures) {
    const { briefing, services } = ViewSnapshotSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    const causes = name === "16 Nov" ? summary().causes : briefing.today?.causes;
    if (!causes || !services) throw new Error(`${name} has no causes or services`);
    const sources = new Map<string, "blocked" | "waiting">();
    const evidence = new Map(
      [...briefing.focus, ...briefing.rest].map((item) => [item.id, item.evidence]),
    );
    for (const section of ["waiting", "blocked"] as const) {
      for (const line of briefing.lines ?? []) {
        if (line.section !== section) continue;
        for (const member of line.members) {
          const urls = [
            member.subject,
            member.primary?.url,
            ...member.ids.flatMap((id) => (evidence.get(id) ?? []).map(({ url }) => url)),
          ];
          for (const url of urls) if (url) sources.set(url, section);
        }
      }
    }
    for (const kind of ["release", "dependabot"] as const) {
      const cause = causes.rows.find((row) => row.kind === kind && !row.repository);
      const chips = cause?.forks.filter(({ group, notRead }) => group === "fork" && !notRead) ?? [];
      const held = { blocked: 0, waiting: 0 };
      let counted = 0;
      for (const { service, home } of services) {
        const door = home?.doors.find(({ id }) => id === kind);
        if (!door || door.count === null) continue;
        const remaining =
          chips.find(({ fork }) => fork === service)?.objects.map(({ url }) => url) ?? [];
        const inYours = door.prs.filter(({ url }) => sources.has(url));
        for (const { url } of inYours) {
          const section = sources.get(url);
          if (section) held[section]++;
        }
        const partition = [...remaining, ...inYours.map(({ url }) => url)];
        const at = `${name} ${service} ${kind}`;
        expect(partition.sort(), at).toEqual(door.prs.map(({ url }) => url).sort());
        expect(new Set(partition).size, at).toBe(door.count);
        counted += remaining.length;
      }
      expect(cause?.forkCount ?? 0, name).toBe(chips.length);
      expect(
        chips.reduce((sum, { count }) => sum + count, 0),
        name,
      ).toBe(counted);
      expect(cause?.forks.some(({ group }) => group === "program") ?? false, name).toBe(false);
      if (cause) expect(cause.count, name).toBe(counted);
      expect(cause?.remainder ?? { blocked: 0, waiting: 0 }, name).toEqual(held);
    }
    for (const { service, home } of services) {
      const door = home?.doors.find(({ id }) => id === "other");
      if (!door || door.count === null) continue;
      const remaining = causes.rows
        .filter(({ kind }) => kind === "other")
        .flatMap(({ forks }) =>
          forks.filter(({ fork, group }) => fork === service && group === "fork"),
        )
        .flatMap(({ objects }) => objects.map(({ url }) => url));
      const expected = door.prs.map(({ url }) => url).filter((url) => !sources.has(url));
      expect(remaining.sort(), `${name} ${service} Other`).toEqual(expected.sort());
    }
  }
});

test("classifies a second release and a labeled station PR, and exposes pulls held by a failed read", () => {
  const input = sweep1116Facts();
  const repo = "Azure/osdu-spi-search";
  const github = input.github.data?.repos[repo];
  if (!github || !input.github.data) throw new Error("Missing recorded search repository");
  const [release, second, station, dependabot] = [
    pull(repo, 501, "release-please--branches--main"),
    pull(repo, 502, "release-please--second"),
    pull(repo, 503, "sync/upstream-new", {
      base: "fork_upstream",
      labels: ["autorelease: pending"],
    }),
    pull(repo, 504, "dependabot/maven/sample"),
  ] as const;
  github.prs = [release, second, station, dependabot];
  github.openPrs = 4;
  const unknown = {
    ...release,
    repo: "Elsewhere/search",
    url: "https://github.com/Elsewhere/search/pull/501",
  };
  input.github.data.repos[unknown.repo] = {
    ...github,
    repo: unknown.repo,
    prs: [unknown],
    openPrs: 1,
  };
  const model = sweep1116Model(input);
  const seed = lines[0];
  const member = seed?.members[0];
  if (!seed || !member) throw new Error("16 Nov has a Today member");
  const held = (pr: PrFact, section: "blocked" | "waiting") => ({
    ...seed,
    id: `${section}:${pr.number}`,
    section,
    members: [{ ...member, id: pr.url, ids: [], subject: pr.url }],
  });
  const complete = todaySummary({
    model,
    facts: input,
    items: [],
    lines: [held(release, "waiting"), held(dependabot, "blocked")],
    since,
    now,
    context,
  });
  expect(complete.causes.rows.find(({ kind }) => kind === "release")?.remainder).toEqual({
    blocked: 0,
    waiting: 1,
  });
  expect(complete.causes.rows.find(({ kind }) => kind === "dependabot")?.remainder).toEqual({
    blocked: 1,
    waiting: 0,
  });
  const reads = {
    github: [
      {
        source: "github",
        object: repo,
        observedAt: now.toISOString(),
        completeness: { kind: "complete" } as const,
        failure: "GitHub unavailable",
      },
    ],
  };
  const projected = todaySummary({
    model,
    facts: input,
    items: [],
    lines: [],
    since,
    now,
    context,
    reads,
  });
  const home = serviceHome({
    model,
    facts: input,
    items: [],
    lines: [],
    canWait: projected.canWait,
    versions: [],
    now,
    context,
    reads,
  }).get("search");
  const leaves = (kind: string) => projected.causes.rows.filter((row) => row.kind === kind);
  for (const [kind, pr] of [
    ["release", release],
    ["dependabot", dependabot],
  ] as const) {
    expect(home?.doors.find(({ id }) => id === kind)).toMatchObject({
      count: null,
      prs: [{ url: pr.url }],
    });
    expect(projected.causes.notRead[kind].join(", ")).toContain("search");
    const [row] = leaves(kind);
    expect(row?.forks).toContainEqual(
      expect.objectContaining({
        fork: "search",
        group: "fork",
        notRead: true,
        objects: [expect.objectContaining({ url: pr.url })],
      }),
    );
    expect(row?.count).toBe(
      row?.forks
        .filter(({ group, notRead }) => group === "fork" && !notRead)
        .reduce((n, { count }) => n + count, 0),
    );
  }
  expect(leaves("release")[0]?.forks).toContainEqual(
    expect.objectContaining({
      group: "unknown",
      objects: [expect.objectContaining({ url: unknown.url })],
    }),
  );
  expect(
    leaves("other")
      .flatMap(objectsIn)
      .map(({ url }) => url),
  ).toContain(second.url);
  expect(projected.causes.rows.flatMap(objectsIn).map(({ url }) => url)).not.toContain(station.url);
});

test("program-only Can wait causes count their PRs without adding forks or door work", () => {
  const input = sweep1116Facts();
  const repos = input.github.data?.repos;
  if (!repos) throw new Error("Recorded repository facts are missing");
  const template = repos[TEMPLATE_REPO];
  const stack = repos[STACK_REPO];
  if (!template || !stack) throw new Error("Recorded program repositories are missing");
  for (const repo of Object.values(repos)) Object.assign(repo, { prs: [], openPrs: 0 });
  const release = pull(TEMPLATE_REPO, 501, "release-please--branches--main", {
    title: "Release 2.0.0",
  });
  const chore = { title: "Chore: audit manifests" };
  const templateChore = pull(TEMPLATE_REPO, 502, "human/template", chore);
  const stackChore = pull(STACK_REPO, 501, "human/stack", chore);
  Object.assign(template, { prs: [release, templateChore], openPrs: 2 });
  Object.assign(stack, { prs: [stackChore], openPrs: 1 });
  const model = sweep1116Model(input);
  const projection = { model, facts: input, items: [], lines: [], now };
  const { causes, canWait } = todaySummary({ ...projection, since, context });
  expect(causes.rows.filter(({ kind }) => kind !== "alert" && kind !== "issue")).toMatchObject([
    {
      id: `release:${TEMPLATE_REPO}`,
      repository: TEMPLATE_REPO,
      home: "engineering",
      count: 1,
      forkCount: 0,
      detail: "Release 2.0.0",
      forks: [{ fork: "osdu-spi", group: "program", count: 1, objects: [{ url: release.url }] }],
    },
    {
      id: `other:${TEMPLATE_REPO}`,
      home: "engineering",
      count: 1,
      forks: [
        { fork: "osdu-spi", group: "program", count: 1, objects: [{ url: templateChore.url }] },
      ],
    },
    {
      id: `other:${STACK_REPO}`,
      repository: STACK_REPO,
      home: "environment",
      count: 1,
      forks: [
        { fork: "osdu-spi-stack", group: "program", count: 1, objects: [{ url: stackChore.url }] },
      ],
    },
  ]);
  expect(causes.rows.some(({ kind, repository }) => kind === "release" && !repository)).toBe(false);
  const homes = serviceHome({ ...projection, context, canWait, reads: {}, versions: [] });
  expect(homes.size).toBeGreaterThan(0);
  expect([...homes.values()].flatMap(({ doors }) => doors.flatMap(({ prs }) => prs))).toEqual([]);
});

test("a Dependabot or Other object carries when its PR opened, and a program one when its pulls were not read", () => {
  const input = sweep1116Facts();
  const stack = input.github.data?.repos[STACK_REPO];
  if (!stack) throw new Error("Recorded stack facts are missing");
  const [sample] = stack.prs;
  if (!sample) throw new Error("The recorded stack holds a PR");
  const bump = {
    ...sample,
    number: 9001,
    url: `https://github.com/${STACK_REPO}/pull/9001`,
    title: "ci(deps): bump x from 1 to 2",
    head: "dependabot/github_actions/x-2",
    base: "main",
    createdAt: now.toISOString(),
    labels: ["dependencies"],
  };
  stack.prs = [...stack.prs, bump];
  stack.openPrs = stack.prs.length;
  const read = () => {
    const model = sweep1116Model(input);
    return todaySummary({ model, facts: input, items: [], lines: [], now, since, context }).causes
      .rows;
  };
  for (const { kind, forks, repository } of read())
    for (const { since: opened } of forks.flatMap(({ objects }) => objects))
      expect(opened !== undefined).toBe(
        kind === "dependabot" || kind === "other" || (!!repository && kind === "release"),
      );
  const program = () =>
    read()
      .filter(({ kind }) => kind === "dependabot" || kind === "other")
      .flatMap(({ forks }) => forks.filter(({ fork }) => fork === "osdu-spi-stack"));
  expect(program().length).toBeGreaterThan(0);
  expect(program().every(({ notRead }) => notRead === undefined)).toBe(true);
  for (const createdAt of ["2026-10-12", "not a time"]) {
    bump.createdAt = createdAt;
    const held = program()
      .flatMap(({ objects }) => objects)
      .find(({ url }) => url === bump.url);
    expect(held).toBeDefined();
    expect(held).not.toHaveProperty("since");
  }
  stack.openPrs = stack.prs.length + 1;
  expect(program().every(({ notRead }) => notRead)).toBe(true);
});

describe("Today's lower sections on the unchanged 16 Nov sweep", () => {
  test("one pile per place with the release, repository and security counts", () => {
    const piles = summary().canWait;
    const release = releasesToday({ services: [], documents: [], facts, provenance: [], context });
    expect(release.readyLine).toBe(
      "14 release PRs open: osdu-spi-stack #474 ready to merge, 13 wait for review, none failing",
    );
    expect(release.ready).toEqual([
      {
        name: "osdu-spi-stack",
        number: 474,
        url: "https://github.com/Azure/osdu-spi-stack/pull/474",
      },
    ]);
    expect(piles.map((p) => [p.label, p.place])).toEqual([
      ["Release PRs", "releases"],
      ["Repositories", "engineering"],
      ["Security", "security"],
    ]);
    expect(piles.map((p) => p.counts.map((c) => [c.kind, c.count]))).toEqual([
      [
        ["open", 12],
        ["ready", 0],
        ["review", 12],
        ["failed", 0],
      ],
      [
        ["issues", 8],
        ["changes", 7],
        ["dependabot", 26],
      ],
      [
        ["vulnerabilities", 6],
        ["code-scanning", 24],
      ],
    ]);
    const issues = Object.values(facts.github.data?.repos ?? {}).flatMap((r) => r.issues);
    const human = piles[1]?.counts.find((c) => c.kind === "issues")?.urls ?? [];
    expect(human.map((url) => issues.find((i) => i.url === url)?.title)).toEqual(
      Array(8).fill(expect.stringContaining("CODEOWNERS")),
    );
    // The stack's open release PR is a To do line, so the pile holds none of it.
    expect(piles[0]?.counts.find((c) => c.kind === "ready")?.names ?? []).toEqual([]);
    expect(
      lines.some((line) =>
        line.members.some(({ primary }) => primary?.url === release.ready[0]?.url),
      ),
    ).toBe(true);
  });

  test.each(["all repositories", "one repository"])(
    "Can wait names GitHub not read for %s",
    (scope) => {
      const unread = sweep1116Facts();
      const missing = model.repositories.rows.filter(
        (r) => scope === "all repositories" || r.name === "indexer",
      );
      expect(missing.length).toBeGreaterThan(0);
      if (scope === "all repositories") unread.github = {};
      else for (const r of missing) delete unread.github.data?.repos[r.repo];
      const unreadModel = sweep1116Model(unread);
      const unreadItems = sweep1116Items(unreadModel);
      const { canWait: piles, causes } = todaySummary({
        model: unreadModel,
        facts: unread,
        items: unreadItems,
        lines: todayLines(unreadModel, unreadItems, now, context),
        since,
        now,
        context,
      });
      expect(piles.find((p) => p.id === "repositories")?.notRead).toEqual(
        missing.map((r) => `${r.name}: issues and PRs`),
      );
      expect(piles.find((p) => p.id === "releases")?.notRead).toEqual(
        missing.map((r) => `${r.name}: release PRs`),
      );
      const forksOnly = (names: readonly string[] = []) =>
        names.filter(
          (name) => !name.startsWith("osdu-spi:") && !name.startsWith("osdu-spi-stack:"),
        );
      expect(causes.notRead).toMatchObject({
        release: forksOnly(piles[0]?.notRead),
        other: missing.filter(({ group }) => group === "fork").map(({ name }) => name),
        issue: forksOnly(piles[1]?.notRead),
        dependabot: missing.filter(({ group }) => group === "fork").map(({ name }) => name),
        alert: piles[2]?.notRead,
      });
      expect(causes.rows.find(({ kind }) => kind === "release")?.age).toBeUndefined();
    },
  );

  test("no member or source of a Today line is in Can wait; exclusion uses the supplied lines", () => {
    const urls = new Set(
      lines.flatMap((l) =>
        l.members.flatMap((m) => [
          m.subject,
          m.primary?.url,
          ...items.filter((i) => m.ids.includes(i.id)).flatMap((i) => i.evidence.map((e) => e.url)),
        ]),
      ),
    );
    expect(
      summary()
        .canWait.flatMap((p) => p.counts.flatMap((c) => c.urls))
        .some((u) => urls.has(u)),
    ).toBe(false);
    const withoutLines = todaySummary({ model, facts, items, lines: [], since, now, context });
    expect(withoutLines.canWait[1]?.counts.find((c) => c.kind === "issues")?.count).toBe(15);
  });

  test("cause object IDs reconcile with Can wait and add only shipped upstream alerts", () => {
    const { canWait, causes } = summary();
    const byKind = (kind: string) =>
      causes.rows.filter((row) => row.kind === kind).flatMap(objectsIn);
    // osdu-spi-stack's ordinary issues have a row, and the pile counts only human-required ones.
    const ordinary = new Set(
      model.repositories.rows
        .filter(({ repo }) => repo.endsWith("/osdu-spi-stack"))
        .flatMap(({ issues }) => Object.values(issues).flat())
        .filter(({ labels }) => !labels.includes("human-required"))
        .map(({ url }) => url),
    );
    expect(ordinary.size).toBeGreaterThan(0);
    for (const [kind, pile, count] of [
      ["release", "releases", "open"],
      ["dependabot", "repositories", "dependabot"],
      ["other", "repositories", "changes"],
      ["issue", "repositories", "issues"],
    ] as const) {
      const urls = canWait
        .find(({ id }) => id === pile)
        ?.counts.find(({ kind }) => kind === count)?.urls;
      expect(
        byKind(kind)
          .map(({ id }) => id)
          .filter((id) => !ordinary.has(id))
          .sort(),
      ).toEqual([...(urls ?? [])].sort());
    }
    const alertCounts = canWait.find(({ id }) => id === "security")?.counts ?? [];
    const upstream = model.repositories.rows.flatMap((repo) =>
      repo.alerts
        .filter(
          (alert) =>
            alert.owner === "upstream" &&
            alert.reach === "shipped" &&
            (alert.counts.high ?? 0) + (alert.counts.critical ?? 0) > 0,
        )
        .map((alert) => ({
          url: groupUrl(repo, alert),
          count: (alert.counts.high ?? 0) + (alert.counts.critical ?? 0),
        })),
    );
    expect(upstream.length).toBeGreaterThan(0);
    expect(
      byKind("alert")
        .map(({ url }) => url)
        .sort(),
    ).toEqual(
      [...alertCounts.flatMap(({ urls }) => urls), ...upstream.map(({ url }) => url)].sort(),
    );
    expect(byKind("alert").reduce((sum, { count }) => sum + count, 0)).toBe(
      [...alertCounts, ...upstream].reduce((sum, { count }) => sum + count, 0),
    );
    const ids = causes.rows.flatMap(objectsIn).map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("groups normalized titles and shared packages without losing objects on the same fork", () => {
    const input = sweep1116Facts();
    const repos = input.github.data?.repos;
    if (!repos) throw new Error("Recorded repository facts are missing");
    for (const repo of Object.values(repos))
      Object.assign(repo, { prs: [], issues: [], openPrs: 0, openIssues: 0 });
    const security: Record<string, RepoAlerts> = {};
    input.security.data = security;
    const ids: string[] = [];
    const forks = model.lines.map(({ fork }) => fork);
    const earlier = "2026-11-15T01:00:00Z";
    const later = "2026-11-16T01:00:00Z";
    forks.slice(0, 8).forEach(({ repo, id }, index) => {
      const found = repos[repo];
      if (!found) throw new Error(`Missing ${id}`);
      const add = (number: number, title: string, head = "human/work", createdAt = later) => {
        const made = pull(repo, number, head, { title, createdAt, updatedAt: later });
        ids.push(made.url);
        found.prs.push(made);
      };
      if (index < 7)
        add(1, index % 2 ? "  chore:   Rotate\tcertificates  " : "Chore: rotate certificates");
      if (index < 4)
        add(2, `Bump library from 1 to ${index + 2}`, `dependabot/maven/library-${index + 2}`);
      if (index === 0) {
        add(3, "chore: audit manifests", "human/audit", earlier);
        add(4, "chore: clean tests");
        add(5, " chore: rotate CERTIFICATES ");
        add(6, "release 2.0.0", "release-please--branches--main", earlier);
        add(7, "Bump library from 1 to 4", "dependabot/npm/library-4");
      }
      const issue = `https://github.com/${repo}/issues/8`;
      ids.push(issue);
      found.issues.push({
        repo,
        number: 8,
        url: issue,
        title: index % 2 ? " Review   settings" : "review settings",
        labels: ["human-required"],
        createdAt: earlier,
        updatedAt: later,
        comments: 0,
      });
      found.openPrs = found.prs.length;
      found.openIssues = found.issues.length;
      const alert = (number: number, rule: string, description: string) => ({
        number,
        rule,
        description,
        severity: "high" as const,
        tool: "CodeQL",
        createdAt: earlier,
        path: "src/main/java/Sample.java",
        url: `https://github.com/${repo}/security/code-scanning/${number}`,
      });
      security[repo] = {
        dependabot: [],
        code: [
          ...(index < 3 ? [alert(1, "b", "B rule"), alert(2, "c", "C rule")] : []),
          ...(index === 0 ? Array.from({ length: 5 }, (_, i) => alert(i + 3, "a", "A rule")) : []),
        ],
      };
    });
    const program = repos["Azure/osdu-spi-stack"];
    const sample = repos[forks[0]?.repo ?? ""]?.prs[0];
    if (!program || !sample) throw new Error("Recorded program and fork PR facts are missing");
    const programPr = `https://github.com/${program.repo}/pull/1`;
    program.prs = [{ ...sample, repo: program.repo, url: programPr }];
    program.openPrs = 1;
    ids.push(programPr);
    const built = sweep1116Model(withAlertSources(input));
    const { causes } = todaySummary({
      model: built,
      facts: input,
      items: [],
      lines: [],
      since,
      now,
      context,
    });
    const { rows } = causes;
    expect(rows.map(({ id, count, forkCount }) => [id, count, forkCount])).toEqual([
      ["release", 1, 1],
      ["dependabot", 5, 4],
      ["other", 10, 7],
      ["issue", 8, 8],
      ["other:Azure/osdu-spi-stack", 1, 0],
      ["alert", 11, 3],
    ]);
    expect(rows[0]).toMatchObject({ place: "releases", forks: [{ objects: [{ age: "2d" }] }] });
    const first = forks[0]?.id;
    expect(rows[1]?.packages).toEqual([
      { ecosystem: "maven", name: "library", forks: forks.slice(0, 4).map(({ id }) => id) },
    ]);
    const other = rows[2];
    const firstRepo = forks[0]?.repo;
    const at = (number: number) => `https://github.com/${firstRepo}/pull/${number}`;
    expect(other).toMatchObject({ id: "other", headline: "Other PRs" });
    expect(
      other?.forks.find(({ fork }) => fork === first)?.objects.map(({ label }) => label),
    ).toEqual(["PR #1", "PR #3", "PR #4", "PR #5"]);
    expect(other?.forks.every(({ group }) => group === "fork")).toBe(true);
    expect(other?.groups?.map(({ label, objects }) => [label, objects.length])).toEqual([
      ["Chore: rotate certificates", 8],
      ["chore: audit manifests", 1],
      ["chore: clean tests", 1],
    ]);
    expect(other?.groups?.[0]?.objects).toContain(at(5));
    expect(other?.groups?.slice(1).map(({ objects }) => objects)).toEqual([[at(3)], [at(4)]]);
    expect(
      (other?.forks.flatMap(({ objects }) => objects) ?? []).find(({ id }) => id === at(3))?.what,
    ).toBe("chore: audit manifests");
    expect(rows[3]).toMatchObject({
      id: "issue",
      headline: "Issues",
      groups: [{ objects: expect.any(Array) }],
    });
    expect(rows[3]?.groups).toHaveLength(1);
    expect(rows[4]).toMatchObject({
      id: "other:Azure/osdu-spi-stack",
      forks: [{ fork: "osdu-spi-stack", group: "program", objects: [{ url: programPr }] }],
    });
    expect(rows.at(-1)).toMatchObject({
      place: "security",
      rules: { mostAlerts: { name: "A rule", count: 5 }, mostForks: { name: "B rule", count: 3 } },
    });
    expect(
      rows
        .filter(({ kind }) => kind !== "alert")
        .flatMap(objectsIn)
        .map(({ id }) => id)
        .sort(),
    ).toEqual(ids.sort());
  });

  test("in-flight rows are never cut, followed by at most three scheduled rows", () => {
    const moving = summary().moving;
    expect(moving.length).toBeGreaterThan(0);
    expect(moving.find((r) => r.id === "lanes")?.names).toEqual(["partition"]);
    expect(moving.every((r) => r.time && r.place)).toBe(true);
    const flight = moving.find((r) => r.id === "gate2:partition");
    expect(flight).toMatchObject({
      time: "Now",
      fork: "partition",
      what: "Integration PR waits for approval",
      count: 1,
      names: ["partition"],
    });
    expect(flight?.link).toBeDefined();
    expect(moving.findIndex((r) => r.id === "gate2:partition")).toBeLessThan(
      moving.findIndex((r) => r.at !== undefined),
    );
    const crowded = structuredClone(model);
    crowded.stack.inflight = { run: { kind: "upgrade" } } as typeof crowded.stack.inflight;
    const rows = todaySummary({ model: crowded, facts, items, lines, since, now, context }).moving;
    expect(rows.filter((row) => row.at !== undefined)).toHaveLength(2);
    expect(rows.findIndex((row) => row.at !== undefined)).toBeGreaterThanOrEqual(
      rows.filter((row) => row.at === undefined).length,
    );
  });

  test.each([
    ["scheduled, no rollout", true, true],
    ["scheduled, template main not read", false, true],
    ["no schedule read", true, false],
  ])(
    "Automation's Template sync needs its schedule, not a rollout: %s",
    (_case, head, scheduled) => {
      const steady = sweep1116Facts();
      const { files } = steady.template.data ?? {};
      const repos = steady.github.data?.repos;
      const template = repos?.[TEMPLATE_REPO];
      if (!files || !repos || !template) throw new Error("the recorded template read");
      for (const sha of Object.keys(files)) files[sha] = ["docs/index.md"];
      if (!head) delete template.head;
      if (!scheduled) for (const repo of Object.values(repos)) delete repo.syncCrons;
      const current = sweep1116Model(steady);
      expect(current.rollout).toBeUndefined();
      const row = todaySummary({
        model: current,
        facts: steady,
        items: [],
        lines: [],
        flights: [],
        since: undefined,
        now,
        context,
      }).moving.find(({ id }) => id === "template");
      if (!scheduled) expect(row).toBeUndefined();
      else
        expect(row).toMatchObject({
          noun: "Template sync",
          place: "engineering",
          at: "2026-11-17T08:00:00.000Z",
          count: 0,
          names: [],
        });
    },
  );

  test("moving carries one noun, station and detail per in-flight row and names every running fleet station", () => {
    const integration = {
      stations: [{ id: "integration", inProgress: ["partition"] }],
    } as const;
    const flight = todaySummary({
      model,
      facts,
      items,
      lines,
      since,
      now,
      context,
      fleet: integration,
    }).moving.find((row) => row.id === "gate2:partition");
    expect(flight).toMatchObject({
      noun: "Integration PR",
      station: "integration",
      fork: "partition",
    });
    const source = lines.find(({ members }) =>
      members.some(({ station }) => station === "integration"),
    );
    const member = source?.members.find(({ station }) => station === "integration");
    if (!source || !member) throw new Error("recorded in-flight member");
    const detailed = todaySummary({
      model,
      facts,
      items,
      lines,
      flights: [
        {
          line: { ...source, detail: "deploy lane re-run" },
          member: { ...member, id: "gate2:partition", fork: "partition" },
        },
      ],
      since,
      now,
      context,
      fleet: integration,
    }).moving[0];
    expect(detailed?.detail).toBe("deploy lane re-run");
    const running = structuredClone(model);
    const fork = running.lines[0];
    if (!fork) throw new Error("a fleet fork");
    fork.syncPr = undefined;
    fork.cascadePr = undefined;
    fork.stations = fork.stations.map((station) => ({
      ...station,
      state: ["upstream", "sync", "cascade", "main"].includes(station.id)
        ? "moving"
        : station.state,
    }));
    const read = structuredClone(facts);
    for (const runs of Object.values(read.runs.data ?? {}))
      Object.assign(runs, { sync: [], cascade: [], main: [] });
    const rows = todaySummary({
      model: running,
      facts: read,
      items: [],
      lines: [],
      flights: [],
      since: undefined,
      now,
      context,
      fleet: {
        stations: [
          { id: "upstream", inProgress: [fork.fork.id] },
          { id: "sync", inProgress: [fork.fork.id] },
          { id: "integration", inProgress: [fork.fork.id] },
          { id: "main", inProgress: [fork.fork.id] },
        ],
      },
    }).moving;
    expect(rows.filter(({ station }) => station === "main")).toContainEqual(
      expect.objectContaining({ noun: "Main", names: [fork.fork.id] }),
    );
    for (const [station, noun] of [
      ["upstream", "Upstream sync"],
      ["sync", "Sync PR"],
      ["integration", "Integration PR"],
      ["main", "Main"],
    ] as const)
      expect(rows).toContainEqual(
        expect.objectContaining({ station, noun, names: [fork.fork.id] }),
      );
  });

  test("one history row per workflow with failed and unknown effects counted apart", () => {
    const history = summary().history;
    expect(history.basis).toBe("fallback");
    expect(history.rows.map((r) => r.workflow)).toEqual(["sync", "template"]);
    expect(history.rows[0]?.counts.find((c) => c.kind === "failed")?.names).toEqual([
      "indexer",
      "search",
      "crs-conversion",
    ]);
    expect(history.rows[0]?.counts.find((c) => c.kind === "unknown")?.count).toBeGreaterThan(0);
    for (const row of history.rows)
      expect(row.counts.reduce((n, c) => n + c.count, 0)).toBe(model.lines.length);
    expect(history.rows.map(({ workflow, at }) => [workflow, at])).toEqual([
      ["sync", "2026-11-17T00:32:40Z"],
      ["template", "2026-11-16T22:34:17Z"],
    ]);
  });

  test("a workflow whose runs were not read never claims zero failures", () => {
    const unread = sweep1116Facts();
    unread.runs = {};
    const unreadModel = sweep1116Model(unread);
    for (const workflow of ["sync", "template"] as const) {
      const evidence = workflowEvidence(
        unreadModel,
        unread,
        "indexer",
        workflow,
        since?.from ?? new Date(now.getTime() - 86_400_000).toISOString(),
        now.toISOString(),
      );
      expect(evidence.runsRead).toBe(false);
      expect(evidence.notRead).toContain(
        `${workflow === "sync" ? "Sync Upstream" : "Sync Template"} runs on indexer`,
      );
    }
    const history = todayHistory(unreadModel, unread, since, now);
    expect(history.rows).toEqual([]);
  });

  function maintainerHistory() {
    const input = sweep1116Facts();
    const projection = sweep1116Model(input);
    const completedAt = "2026-11-17T00:10:00Z";
    const successful = (id: number, name: string): RunFact => ({
      id,
      name,
      path: `.github/workflows/${name === "Sync Upstream" ? "sync.yml" : "sync-template.yml"}`,
      event: "schedule",
      status: "completed",
      conclusion: "success",
      createdAt: "2026-11-17T00:05:00Z",
      updatedAt: completedAt,
      sha: `sha-${id}`,
      title: name,
      url: `https://example.com/run/${id}`,
      attempt: 1,
    });
    const due = ["partition", "entitlements", "legal", "file"];
    projection.queue.items = [];
    const github: ReadRecord[] = [];
    const upstream: ReadRecord[] = [];
    const runs: ReadRecord[] = [];
    for (const [index, line] of projection.lines.entries()) {
      const repo = input.github.data?.repos[line.fork.repo];
      const history = input.runs.data?.[line.fork.repo];
      if (!repo || !history) throw new Error(`Missing history for ${line.fork.id}`);
      Object.assign(repo, { prs: [], openPrs: 0 });
      line.syncPr = undefined;
      line.templatePr = undefined;
      line.past = [];
      line.upstream = {
        ...line.upstream,
        lag: due.includes(line.fork.id) ? 1 : 0,
      } as typeof line.upstream;
      history.sync = [successful(index + 1, "Sync Upstream")];
      history.template = [successful(index + 101, "Sync Template")];
      history.history = {
        sync: { from: "2026-11-16T00:00:00Z", complete: true },
        template: { from: "2026-11-16T00:00:00Z", complete: true },
      };
      runs.push({
        source: line.fork.repo,
        object: "fork-runs",
        observedAt: now.toISOString(),
        completeness: { kind: "complete" as const },
      });
      github.push({
        source: "github",
        object: line.fork.repo,
        observedAt: now.toISOString(),
        completeness: { kind: "complete" as const },
      });
      upstream.push({
        source: line.fork.upstream,
        object: "repository/branches/master",
        observedAt: now.toISOString(),
        completeness: { kind: "complete" as const },
      });
    }
    projection.upstream.schedule = {
      upstream: "2026-11-17T18:00:00Z",
      opens: due,
      updates: [],
      halts: [],
    };
    const reads = { runs, github, upstream };
    const recorded = sinceOf(projection, input, now, 300_000, undefined, reads);
    if (!recorded) throw new Error("maintainer history");
    return { facts: input, model: projection, reads, recorded, due };
  }

  test("a complete read separates nothing new from four forks still due to sync", () => {
    const complete = maintainerHistory();
    const sync = complete.recorded.rows.find(({ workflow }) => workflow === "sync");
    expect(sync?.slots.filter(({ state }) => state === "empty")).toHaveLength(9);
    expect(sync?.slots.filter(({ state }) => state === "due")).toHaveLength(4);
    const history = todayHistory(complete.model, complete.facts, complete.recorded, now);
    expect(history.rows[0]?.counts).toEqual([
      expect.objectContaining({
        kind: "empty",
        label: "nothing new",
        count: 9,
      }),
      expect.objectContaining({
        kind: "due",
        label: "sync due",
        count: 4,
      }),
    ]);
    expect(history.rows[0]?.counts.some(({ kind }) => kind === "not-read")).toBe(false);
    expect(history.rows.map(({ at }) => at)).toEqual([
      "2026-11-17T00:10:00Z",
      "2026-11-17T00:10:00Z",
    ]);
    for (const service of complete.due) {
      const evidence = workflowEvidence(
        complete.model,
        complete.facts,
        service,
        "sync",
        complete.recorded.from,
        now.toISOString(),
      );
      expect(evidence.runsRead).toBe(true);
      expect(evidence.notRead).toEqual([]);
    }
    expect(history.rows[0]?.notRead).toEqual([]);
  });

  test.each(["sync", "template"] as const)(
    "a completed %s run with an unprovable effect and no due run is effect unknown",
    (workflow) => {
      const complete = maintainerHistory();
      const service = "partition";
      if (workflow === "template" && complete.model.rollout) {
        complete.model.rollout.schedule.template = "2026-11-17T18:00:00Z";
        const fork = complete.model.rollout.forks.find((entry) => entry.service === service);
        if (fork) Object.assign(fork, { onTarget: false, carries: false, pr: undefined });
      }
      const due = sinceOf(complete.model, complete.facts, now, 300_000, undefined, complete.reads);
      expect(
        due?.rows
          .find((row) => row.workflow === workflow)
          ?.slots.find((entry) => entry.service === service)?.state,
      ).toBe(workflow === "sync" ? "due" : "unknown");
      expect(
        todayHistory(complete.model, complete.facts, due, now)
          .rows.find((row) => row.workflow === workflow)
          ?.counts.find(({ kind }) => kind === "due")?.label,
      ).toBe("sync due");
      complete.model.upstream.schedule.opens = [];
      if (workflow === "template" && complete.model.rollout)
        complete.model.rollout.schedule.template = "2026-11-16T00:00:00Z";
      const recorded = sinceOf(
        complete.model,
        complete.facts,
        now,
        300_000,
        undefined,
        complete.reads,
      );
      if (!recorded) throw new Error("completed history");
      const slot = recorded.rows
        .find((row) => row.workflow === workflow)
        ?.slots.find((entry) => entry.service === service);
      expect(slot?.state).toBe("unknown");
      const history = todayHistory(complete.model, complete.facts, recorded, now);
      const row = history.rows.find((entry) => entry.workflow === workflow);
      expect(row?.counts.find(({ kind }) => kind === "unknown")?.names).toContain(service);
      expect(row?.notRead).not.toContain(
        `${workflow === "sync" ? "Sync Upstream" : "Sync Template"} outcome on ${service}`,
      );
    },
  );

  test.each(["sync", "template"] as const)(
    "a %s run in progress wins over a run that is due",
    (workflow) => {
      const complete = maintainerHistory();
      const service = "partition";
      const line = complete.model.lines.find(({ fork }) => fork.id === service);
      const runs = line && complete.facts.runs.data?.[line.fork.repo];
      if (!line || !runs) throw new Error("partition runs");
      const active = runs[workflow][0];
      if (!active) throw new Error(`${workflow} run`);
      const schedule = complete.model.rollout?.schedule;
      const openers = schedule?.templateOpeners ?? [];
      expect(openers).not.toContain(service);
      if (workflow === "template" && complete.model.rollout) {
        complete.model.rollout.schedule.template = "2026-11-17T18:00:00Z";
        complete.model.rollout.schedule.templateOpeners = [service];
        const fork = complete.model.rollout.forks.find((entry) => entry.service === service);
        if (fork) Object.assign(fork, { onTarget: false, carries: false, pr: undefined });
      }
      const stateOf = () =>
        sinceOf(complete.model, complete.facts, now, 300_000, undefined, complete.reads)
          ?.rows.find((row) => row.workflow === workflow)
          ?.slots.find((entry) => entry.service === service)?.state;
      expect(stateOf()).toBe("due");
      runs[workflow] = [
        { ...active, id: active.id + 1000, status: "in_progress", conclusion: undefined },
      ];
      expect(stateOf()).toBe("running");
      if (schedule) schedule.templateOpeners = openers;
      expect(stateOf(), "with no opener").toBe("running");
    },
  );

  test.each([
    ["failed", { completeness: { kind: "complete" as const }, failure: "offline" }],
    ["cut", { completeness: { kind: "cut" as const, reason: "page limit", read: 1, total: 2 } }],
  ])("a %s runs read is not read", (_label, readResult) => {
    const complete = maintainerHistory();
    const service = "partition";
    const line = complete.model.lines.find(({ fork }) => fork.id === service);
    if (!line) throw new Error("partition");
    complete.reads.runs = complete.reads.runs.map((read) =>
      read.source === line.fork.repo ? { ...read, ...readResult } : read,
    );
    const recorded = sinceOf(
      complete.model,
      complete.facts,
      now,
      300_000,
      undefined,
      complete.reads,
    );
    const slot = recorded?.rows[0]?.slots.find((entry) => entry.service === service);
    expect(slot?.state).toBe("not-read");
    const history = todayHistory(complete.model, complete.facts, recorded, now);
    expect(history.rows[0]?.counts.find(({ kind }) => kind === "not-read")?.names).toContain(
      service,
    );
    expect(history.rows[0]?.notRead).toContain(`Sync Upstream runs on ${service}`);
  });

  test.each([
    ["on target", { onTarget: true }],
    ["carrying an open template PR", { onTarget: false, carries: true, pr: { number: 7 } }],
  ])("only a fork whose own run finished counts as an outcome, not one %s", (_case, state) => {
    const { model: projection, facts: input, reads } = maintainerHistory();
    for (const line of projection.lines) {
      const runs = input.runs.data?.[line.fork.repo];
      const fork = projection.rollout?.forks.find(({ service }) => service === line.fork.id);
      if (!runs || !fork) throw new Error(`Missing history for ${line.fork.id}`);
      Object.assign(fork, state);
      const [run] = runs.template;
      runs.template =
        run && line.fork.id === "partition" ? [{ ...run, conclusion: "failure" }] : [];
    }
    const recorded = sinceOf(projection, input, now, 300_000, undefined, reads);
    const row = todayHistory(projection, input, recorded, now).rows.find(
      ({ workflow }) => workflow === "template",
    );
    expect(row?.counts.map(({ kind, count }) => [kind, count])).toEqual([
      ["failed", 1],
      ["no-run", 12],
    ]);
    expect(row?.counts[0]?.names).toEqual(["partition"]);
  });

  test("seen history keeps its window and names effects that cannot be proven", () => {
    const seen = sinceOf(model, facts, now, 300_000, "2026-11-16T20:00:00Z");
    const history = todayHistory(model, facts, seen, now);
    expect(history.basis).toBe("seen");
    expect(history.from).toBe("2026-11-16T20:00:00.000Z");
    expect(history.rows[0]?.counts.some((c) => c.kind === "unknown")).toBe(true);
  });

  test("history preserves short and stale coverage instead of claiming a newer finish", () => {
    if (!since) throw new Error("recorded history");
    for (const basis of ["history-short", "stale"] as const) {
      const recorded = {
        ...since,
        basis,
        from: "2026-11-16T23:00:00.000Z",
        asOf: "2026-11-17T00:00:00.000Z",
      };
      const history = todayHistory(model, facts, recorded, now);
      expect(history).toMatchObject({
        basis,
        from: recorded.from,
        asOf: recorded.asOf,
      });
      for (const row of history.rows)
        expect(Date.parse(row.at ?? "")).toBeLessThanOrEqual(Date.parse(recorded.asOf));
    }
  });

  test("Backlog causes carry their oldest known age, but no age when one object lacks one", () => {
    const positive = summary().causes.rows.find(({ kind }) => kind === "release");
    expect(positive?.age).toBe("31d");
    const input = sweep1116Facts();
    const repository = input.github.data?.repos["Azure/osdu-spi-indexer"];
    const issue = repository?.issues[0];
    if (!repository || !issue) throw new Error("recorded issue");
    (issue as { createdAt?: string }).createdAt = undefined;
    const built = sweep1116Model(input);
    const projected = todaySummary({
      model: built,
      facts: input,
      items: [],
      lines: [],
      since,
      now,
      context,
    });
    const row = projected.causes.rows.find(({ forks }) =>
      forks.some(({ objects }) => objects.some(({ id }) => id === issue.url)),
    );
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty("age");
  });

  test("High alerts count only the lists read now, and hold a scanner's kept alerts apart", () => {
    const repo = "Azure/osdu-spi-partition";
    const at = "2026-11-16T20:00:00.000Z";
    const alertsOf = (edit: (own: AlertSources) => void = () => undefined) => {
      const input = structuredClone(facts);
      const own = input.securitySources?.[repo];
      if (!own) throw new Error("Partition's lists are missing");
      own.dependabot.rows = [];
      own.code.rows = own.code.rows?.slice(0, 1).map((alert) => ({
        ...alert,
        severity: "high" as const,
        description: "Code rule",
      }));
      own.dependabot.rows = [
        {
          ...{
            number: 901,
            severity: "high" as const,
            package: "org.example:a",
            ecosystem: "maven",
          },
          ...{ manifest: "pom.xml", scope: "runtime", advisory: "GHSA-1", summary: "Package rule" },
          ...{ url: `https://github.com/${repo}/security/dependabot/901`, createdAt: at },
        },
      ];
      edit(own);
      const { causes, canWait } = todaySummary({
        model: sweep1116Model(input),
        facts: input,
        items: [],
        lines: [],
        since,
        now,
        context,
      });
      const row = causes.rows.find(({ kind }) => kind === "alert");
      const pile = canWait.find(({ id }) => id === "security")?.counts ?? [];
      return {
        count: row?.count ?? 0,
        pile: pile.reduce((sum, { count }) => sum + count, 0),
        forks: row?.forks
          .filter(({ fork }) => fork === "partition")
          .map(({ count, notRead }) => [count, notRead])
          .sort(([, held]) => (held ? 1 : -1)),
        notRead: causes.notRead.alert,
        split: row?.split,
      };
    };
    const whole = alertsOf();
    expect(whole).toMatchObject({ forks: [[2, undefined]], notRead: [] });
    const held = { failure: "HTTP 502", retainedFrom: at };
    const cut = { completeness: { kind: "cut", reason: "malformed alerts", read: 1, total: 2 } };
    for (const [list, words] of [
      ["dependabot", "vulnerabilities"],
      ["code", "code scanning"],
    ] as const) {
      const notRead = [`partition: ${words}`];
      const kept = alertsOf((own) => void Object.assign(own[list].read, held));
      expect(kept).toEqual({
        count: whole.count - 1,
        pile: expect.any(Number),
        forks: [
          [1, undefined],
          [1, true],
        ],
        notRead,
        split: undefined,
      });
      expect(kept.pile).toBeLessThanOrEqual(whole.pile);
      expect(
        alertsOf((own) => void Object.assign(own[list], { read: { ...own[list].read, ...cut } })),
      ).toMatchObject({ count: whole.count, forks: [[2, undefined]], notRead, split: undefined });
      const empty = alertsOf((own) => {
        Object.assign(own[list].read, held);
        own[list].rows = [];
      });
      expect(empty).toMatchObject({ forks: [[1, undefined]], notRead });
    }
  });

  test("High alerts carry only an exact split of two fully read lanes", () => {
    const whole = structuredClone(facts);
    const exact = todaySummary({
      model,
      facts: whole,
      items,
      lines,
      since,
      now,
      context,
    }).causes.rows.find(({ kind }) => kind === "alert");
    expect(exact).toMatchObject({
      headline: "High alerts",
      split: { spi: 30, upstream: 109 },
    });
    const raised = structuredClone(facts);
    const upstream = Object.values(raised.securitySources ?? {}).flatMap(({ code }) =>
      (code.rows ?? []).filter(({ path }) => /^[a-z-]+-core\/src\/main\//.test(path ?? "")),
    );
    const first = upstream.find(({ severity }) => severity === "high");
    if (!first) throw new Error("an upstream high");
    first.severity = "critical";
    const alerts = todaySummary({
      model: sweep1116Model(raised),
      facts: raised,
      items,
      lines,
      since,
      now,
      context,
    }).causes.rows.filter(({ kind }) => kind === "alert");
    expect(alerts.map(({ id, headline, count, split }) => [id, headline, count, split])).toEqual([
      ["critical", "Critical alerts", 1, undefined],
      ["alert", "High alerts", 138, { spi: 30, upstream: 108 }],
    ]);
    const own = structuredClone(facts);
    const spi = Object.values(own.securitySources ?? {})
      .flatMap(({ code }) => code.rows ?? [])
      .find(
        ({ path, severity }) =>
          severity === "high" && /^provider\/[a-z-]+-azure\/src\/main\//.test(path ?? ""),
      );
    if (!spi) throw new Error("an SPI high");
    spi.severity = "critical";
    const held = todaySummary({
      model: sweep1116Model(own),
      facts: own,
      items,
      lines,
      since,
      now,
      context,
    }).causes.rows.filter(({ kind }) => kind === "alert");
    expect(held.map(({ id, count, split }) => [id, count, split])).toEqual([
      ["alert", 139, { spi: 30, upstream: 109 }],
    ]);
    const failed = structuredClone(whole);
    const [lists] = Object.values(failed.securitySources ?? {});
    if (!lists) throw new Error("security read");
    lists.code.read = { ...lists.code.read, failure: "offline" };
    const partial = todaySummary({
      model,
      facts: failed,
      items,
      lines,
      since,
      now,
      context,
    }).causes.rows.find(({ kind }) => kind === "alert");
    expect(partial).not.toHaveProperty("split");
    const mismatchModel = structuredClone(model);
    const shipped = mismatchModel.repositories.rows
      .flatMap(({ alerts }) => alerts)
      .find(
        ({ reach, counts }) =>
          reach === "shipped" && (counts.high ?? 0) + (counts.critical ?? 0) > 0,
      );
    if (!shipped) throw new Error("recorded shipped alert");
    shipped.reach = "tests";
    const mismatch = todaySummary({
      model: mismatchModel,
      facts: whole,
      items,
      lines,
      since,
      now,
      context,
    }).causes.rows.find(({ kind }) => kind === "alert");
    expect(mismatch).not.toHaveProperty("split");
  });
});
