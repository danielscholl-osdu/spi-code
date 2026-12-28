// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import { repositoriesOf } from "../src/brief/repos";
import type {
  AlertSources,
  CodeAlertFact,
  DependencyAlertFact,
  Facts,
  IssueFact,
  PrFact,
} from "../src/facts";
import { inspectRepo } from "../src/inspect/repo";
import { buildModel } from "../src/model/index";
import { nextText } from "../src/model/next";
import { stamp } from "../src/util";
import { fixtureContext } from "./briefing-setup";
import { FIXTURE_NOW, fixtureFacts, withWholeLists } from "./harness";

const CRITICAL: DependencyAlertFact = {
  number: 900,
  severity: "critical",
  package: "org.asynchttpclient:async-http-client",
  ecosystem: "maven",
  manifest: "provider/partition-azure/pom.xml",
  scope: "runtime",
  advisory: "GHSA-0000-0000-0001",
  summary: "async-http-client leaks credentials on redirect",
  url: "https://github.com/Azure/osdu-spi-partition/security/dependabot/900",
  createdAt: "2026-10-01T00:00:00Z",
};

/** Every list read whole from what the edit leaves, but for the reads given in their place. */
function model(edit?: (f: Facts) => void, reads?: (f: Facts) => void) {
  const f = fixtureFacts();
  edit?.(f);
  withWholeLists(f);
  reads?.(f);
  return buildModel(f, FIXTURE_NOW, {}, fixtureContext);
}

const issue = (number: number, labels: string[] = []): IssueFact => ({
  repo: "Azure/osdu-spi-partition",
  number,
  title: `Issue ${number}`,
  url: `https://github.com/Azure/osdu-spi-partition/issues/${number}`,
  createdAt: "2026-10-10T00:00:00Z",
  updatedAt: "2026-10-10T00:00:00Z",
  labels,
  comments: 0,
});

function nothingOpen(f: Facts) {
  for (const fact of Object.values(f.github.data?.repos ?? {}))
    Object.assign(fact, { prs: [], issues: [], openPrs: 0, openIssues: 0 });
}

function withCritical(f: Facts) {
  f.security.data?.["Azure/osdu-spi-partition"]?.dependabot?.push(CRITICAL);
}

function openPr(number: number, title: string, extra: Partial<PrFact> = {}): PrFact {
  return {
    repo: "Azure/osdu-spi-partition",
    number,
    title,
    url: `https://github.com/Azure/osdu-spi-partition/pull/${number}`,
    createdAt: "2026-10-10T00:00:00Z",
    updatedAt: "2026-10-10T00:00:00Z",
    draft: false,
    head: `feature/${number}`,
    base: "main",
    headSha: "0".repeat(40),
    reviewDecision: "REVIEW_REQUIRED",
    mergeState: "BLOCKED",
    labels: [],
    checks: [],
    ...extra,
  };
}

function withPrs(f: Facts) {
  withCritical(f);
  f.github.data?.repos["Azure/osdu-spi-partition"]?.prs.push(
    openPr(70, "chore(spi): add service descriptor for partition"),
    openPr(
      71,
      "Bump org.asynchttpclient:async-http-client from 2.16.0 to 2.16.1 in /provider/partition-azure",
      { author: "dependabot", head: "dependabot/maven/ahc" },
    ),
  );
}

describe("the Repositories briefing", () => {
  test("leads with the absence of severe alerts in our shipped code when there are none", () => {
    const r = repositoriesOf(model(), FIXTURE_NOW);
    expect(r.facts.map((f) => f.label)).toEqual([
      "Issues",
      "Pull Requests",
      "Dependabot Bumps",
      "Vulnerabilities · ours",
      "Code scanning · ours",
    ]);
    expect(r.rows.map((x) => x.id)).toContain("repo:partition");
    const partition = r.rows.find((x) => x.name === "partition");
    expect(partition?.cells.vulnerabilities).toMatchObject({ text: "0", rest: " · 3", fade: true });
    expect(partition?.sections.map((s) => s.title)).toEqual(["Vulnerabilities", "Code scanning"]);
    expect(partition?.sections[0]).toMatchObject({ count: "0 ours", rest: " · 1 upstream" });
  });

  test("a critical alert on many repositories names the first and counts the rest", () => {
    const r = repositoriesOf(
      model((f) => {
        for (const repo of Object.values(f.security.data ?? {})) repo?.dependabot?.push(CRITICAL);
      }),
      FIXTURE_NOW,
    );
    expect(r.headline).toMatch(
      /^Critical vulnerability in async-http-client on \S+ and \d+ more\.$/,
    );
  });

  test("a critical alert in our shipped code leads the tab and opens first", () => {
    const r = repositoriesOf(model(withCritical), FIXTURE_NOW);
    expect(r.headline).toBe(
      "Critical vulnerability in async-http-client on partition; no fix is published.",
    );
    expect(r.first).toBe("repo:partition");
    const partition = r.rows.find((x) => x.name === "partition");
    expect(partition?.title).toBe("Critical vulnerability in async-http-client");
    expect(partition?.cells.vulnerabilities).toEqual({
      text: "1",
      tone: "bad",
      rest: " · 3",
      fade: true,
    });
    expect(r.facts[3]).toMatchObject({ figure: "4", tone: "bad" });
    expect(r.facts[4]?.label).toBe("Code scanning · ours");
  });

  test("an unread alert area reads as unknown, never as zero", () => {
    const r = repositoriesOf(
      model((f) => {
        f.security = {};
      }),
      FIXTURE_NOW,
    );
    expect(r.facts[3]).toMatchObject({ figure: "?", sub: "not read yet" });
    expect(r.facts[4]).toMatchObject({ figure: "?", sub: "not read yet" });
    expect(r.rows[0]?.cells.vulnerabilities.text).toBe("?");
  });
});

describe("a repository's detail", () => {
  test("open PRs lead and the alerts follow, below the work", () => {
    const partition = repositoriesOf(model(withPrs), FIXTURE_NOW).rows.find(
      (x) => x.name === "partition",
    );
    expect(partition?.title).toBe("1 pull request waiting on review");
    expect(partition?.sub).toContain("1 Dependabot bump open; #71 closes 1 vulnerability.");
    expect(partition?.sections.map((s) => s.title)).toEqual([
      "Pull Requests",
      "Dependabot Bumps",
      "Vulnerabilities",
      "Code scanning",
    ]);
    expect(partition?.sections.find((s) => s.title === "Dependabot Bumps")?.weight).toBe("minor");
    expect(partition?.sections.filter((s) => s.weight === "quiet").map((s) => s.title)).toEqual([
      "Vulnerabilities",
      "Code scanning",
    ]);
  });

  test("a Dependabot PR leads when no change PR is open", () => {
    const partition = repositoriesOf(
      model((f) => {
        withPrs(f);
        const prs = f.github.data?.repos["Azure/osdu-spi-partition"]?.prs;
        if (prs)
          prs.splice(
            prs.findIndex((p) => p.number === 70),
            1,
          );
      }),
      FIXTURE_NOW,
    ).rows.find((x) => x.name === "partition");
    expect(partition?.title).toBe("1 Dependabot bump open");
    expect(partition?.sub).toBe(
      "#71 bumps async-http-client 2.16.0 to 2.16.1 and closes 1 vulnerability; needs review.",
    );
  });
});

describe("human-required issues", () => {
  const r = repositoriesOf(model(), FIXTURE_NOW);
  const entitlements = r.rows.find((x) => x.name === "entitlements");

  test("split out in the Issues cell, the tile, and lead the detail", () => {
    expect(entitlements?.cells.issues).toMatchObject({
      text: "1",
      tone: "bad",
      rest: " · 0",
      fade: true,
    });
    expect(r.facts[0]).toMatchObject({ label: "Issues", tone: "bad" });
    expect(r.facts[0]?.sub).toMatch(/^2 human-required/);
    expect(entitlements?.title).toBe("1 issue needs a person");
    expect(entitlements?.sections[0]).toMatchObject({
      title: "Issues",
      count: "1 human-required",
      rest: " · 0 other",
    });
    expect(entitlements?.sections[0]?.lines[0]).toMatchObject({
      tag: "human-required",
      tone: "bad",
    });
  });
});

describe("a list says none only from its own fresh, whole read", () => {
  const REPO = "Azure/osdu-spi-partition";
  const NOW = FIXTURE_NOW.toISOString();
  const YESTERDAY = new Date(FIXTURE_NOW.getTime() - 24 * 3_600_000).toISOString();
  const CODE: CodeAlertFact = {
    number: 901,
    severity: "critical",
    rule: "java/unsafe-deserialization",
    description: "Deserialization of user-controlled data",
    tool: "CodeQL",
    path: "provider/partition-azure/src/main/java/Config.java",
    url: "https://github.com/Azure/osdu-spi-partition/security/code-scanning/901",
    createdAt: "2026-10-01T00:00:00Z",
  };
  const read = (extra: object = {}) => ({
    source: REPO,
    object: "alerts",
    observedAt: NOW,
    completeness: { kind: "complete" as const },
    ...extra,
  });
  const cut = {
    completeness: { kind: "cut" as const, reason: "malformed alerts", read: 0, total: 1 },
  };
  const failed = { failure: "timeout" };
  const kept = { ...failed, retainedFrom: YESTERDAY };
  const whole = <T>(rows: T[] = []) => ({ read: read(), rows });

  /** One repository with nothing else open and these two lists; every other one read whole and empty. */
  function drawn(own: AlertSources, edit?: (f: Facts) => void, reads?: (f: Facts) => void) {
    const built = model(
      (f) => {
        // The combined record keeps yesterday's empty lists when either list fails.
        f.security.data = Object.fromEntries(
          Object.keys(f.security.data ?? {}).map((repo) => [repo, { dependabot: [], code: [] }]),
        );
        const fact = f.github.data?.repos[REPO];
        if (fact) Object.assign(fact, { prs: [], issues: [], openPrs: 0, openIssues: 0 });
        edit?.(f);
      },
      (f) => {
        if (f.securitySources) f.securitySources[REPO] = own;
        reads?.(f);
      },
    );
    const r = repositoriesOf(built, FIXTURE_NOW);
    const row = r.rows.find((x) => x.name === "partition");
    const detail = inspectRepo(built, "repo:partition", FIXTURE_NOW);
    if (!row || !detail) throw new Error("missing partition");
    const { vulnerabilities, codeScanning } = row.cells;
    return {
      title: row.title,
      sub: row.sub,
      tone: row.tone,
      cells: [vulnerabilities, codeScanning].map(({ text, rest }) => `${text}${rest ?? ""}`),
      facts: r.facts.slice(3).map(({ figure, tone }) => [figure, tone]),
      headline: r.headline,
      detail,
      counts: r.facts.slice(0, 3).map(({ figure, sub }) => [figure, sub]),
      tabs: detail.tabs
        .slice(2)
        .map(({ badge, sections }) => [badge, sections.at(-1)?.items[0]?.text]),
    };
  }

  test("both read whole and empty say none, in the ok tone", () => {
    const d = drawn({ dependabot: whole(), code: whole() });
    expect([d.title, d.tone]).toEqual(["Nothing open that is ours to fix", "ok"]);
    expect(d.sub).toBe(
      "No critical or high vulnerability or code-scanning alert in SPI-owned shipped code, and no pull request waiting.",
    );
    expect(d.cells).toEqual(["0 · 0", "0 · 0"]);
    expect(d.facts).toEqual([
      ["0", "ok"],
      ["0", "ok"],
    ]);
    expect(d.headline).toBe(
      "No critical or high vulnerability or code-scanning alert in SPI-owned shipped code.",
    );
    expect(d.tabs).toEqual([
      ["0", "No open vulnerabilities."],
      ["0", "No open code-scanning alerts."],
    ]);
  });

  const UNREADABLE = "Code-scanning alerts are not readable with this token, or not read yet.";
  test.each([
    ["hidden", { read: read(), hidden: true as const }, "not readable", UNREADABLE],
    ["failed with nothing kept", { read: read(failed) }, "not read", UNREADABLE],
    [
      "failed with an empty list kept",
      { read: read(kept), rows: [] },
      "not read this sweep",
      "Code-scanning alerts were not read this sweep.",
    ],
    [
      "read with every row malformed",
      { read: read(cut), rows: [] },
      "not read whole",
      "Code-scanning alerts were not read whole.",
    ],
    [
      "last read long before this sweep",
      { read: read({ observedAt: YESTERDAY }), rows: [] },
      "not read this sweep",
      "Code-scanning alerts were not read this sweep.",
    ],
  ])("code scanning %s is never none beside a clean Dependabot list", (_name, code, words, tab) => {
    const d = drawn({ dependabot: whole(), code });
    expect([d.title, d.tone]).toEqual([`Code scanning ${words}`, "neutral"]);
    expect(d.sub).toBe(
      `Code scanning was ${words}. No critical or high vulnerability in SPI-owned shipped code, and no pull request waiting.`,
    );
    expect(d.cells).toEqual(["0 · 0", "?"]);
    expect(d.facts).toEqual([
      ["0", "ok"],
      ["?", "neutral"],
    ]);
    expect(d.headline).toBe("Code scanning not read on partition.");
    expect(d.tabs).toEqual([
      ["0", "No open vulnerabilities."],
      ["?", tab],
    ]);
  });

  test("the other way round, code scanning alone says none", () => {
    const d = drawn({ dependabot: { read: read(), hidden: true }, code: whole() });
    expect(d.title).toBe("Vulnerabilities not readable");
    expect(d.sub).toBe(
      "Vulnerabilities were not readable. No critical or high code-scanning alert in SPI-owned shipped code, and no pull request waiting.",
    );
    expect(d.cells).toEqual(["?", "0 · 0"]);
  });

  test("yesterday both empty, today a critical and a code-scanning timeout: the critical shows", () => {
    const d = drawn({ dependabot: whole([CRITICAL]), code: { read: read(kept), rows: [] } });
    expect([d.title, d.tone]).toEqual(["Critical vulnerability in async-http-client", "bad"]);
    expect(d.cells).toEqual(["1 · 0", "?"]);
    expect(d.headline).toContain("Critical vulnerability in async-http-client");
    expect(d.sub).toMatch(/\. Code scanning was not read this sweep\.$/);
    expect(d.tabs[1]).toEqual(["?", "Code-scanning alerts were not read this sweep."]);
    expect(JSON.stringify(d)).not.toMatch(/No (critical|open code)/);
  });

  test("and the other way round, a critical code-scanning alert names the vulnerabilities not read", () => {
    for (const [extra, words] of [
      [kept, "not read this sweep"],
      [cut, "not read whole"],
    ] as const) {
      const d = drawn({ dependabot: { read: read(extra), rows: [] }, code: whole([CODE]) });
      expect([d.title, d.tone]).toEqual([
        "Critical code-scanning alert: Deserialization of user-controlled data",
        "bad",
      ]);
      expect(d.sub.endsWith(`. Vulnerabilities were ${words}.`)).toBe(true);
    }
    const both = drawn({ dependabot: whole([CRITICAL]), code: whole([CODE]) });
    expect(both.sub).not.toMatch(/ not read/);
  });

  test("the chip gives each scanner's own time, and one time where both share it", () => {
    const chip = (own: AlertSources) => drawn(own).detail.chip;
    const time = (at: string) => stamp(at, FIXTURE_NOW);
    expect(chip({ dependabot: whole(), code: whole() })).toBe(`${REPO} · alerts read ${time(NOW)}`);
    const held = { read: read(kept), rows: [CODE] };
    expect(chip({ dependabot: whole(), code: held })).toBe(
      `${REPO} · vulnerabilities read ${time(NOW)} · code scanning read ${time(YESTERDAY)}`,
    );
    expect(chip({ dependabot: { read: read(), hidden: true }, code: whole() })).toBe(
      `${REPO} · vulnerabilities not readable · code scanning read ${time(NOW)}`,
    );
    expect(chip({ dependabot: { read: read(failed) }, code: { read: read(failed) } })).toBe(
      `${REPO} · alerts not read yet`,
    );
  });

  test("alerts kept from an earlier read still show, and a partial list counts at least what it holds", () => {
    const held = drawn({ dependabot: whole(), code: { read: read(kept), rows: [CODE] } });
    expect(held.title).toBe(
      "Critical code-scanning alert: Deserialization of user-controlled data",
    );
    expect(held.cells[1]).toBe("1 · ?");
    expect(held.tabs[1]?.[1]).toBe("Code-scanning alerts were not read this sweep.");
    const part = drawn({ dependabot: whole(), code: { read: read(cut), rows: [CODE] } });
    expect(part.cells[1]).toBe("1+ · ?");
  });

  test("an unread issues or pull request list leaves no ok tone and no none of its own", () => {
    const d = drawn({ dependabot: whole(), code: whole() }, nothingOpen, (f) => {
      const lists = f.github.data?.lists?.[REPO];
      for (const list of [lists?.pullRequests, lists?.issues])
        if (list) Object.assign(list, { read: read(failed), data: undefined });
    });
    expect(d.counts).toEqual([
      ["?", "1 unread"],
      ["?", "1 unread"],
      ["?", "1 unread"],
    ]);
    expect([d.title, d.tone]).toEqual(["Pull requests and issues not read", "neutral"]);
    expect(d.sub).toBe(
      "Pull requests were not read. Issues were not read. No critical or high vulnerability or code-scanning alert in SPI-owned shipped code.",
    );
  });

  test("a list with no read of its own never says none, and the rows held for it still show", () => {
    const bare = (edit?: (f: Facts) => void) =>
      drawn({ dependabot: whole(), code: whole() }, edit, (f) => {
        delete f.securitySources;
        delete f.github.data?.lists;
        delete f.github.data?.programReads;
      });
    const d = bare(nothingOpen);
    expect(d.tone).toBe("neutral");
    expect(d.cells).toEqual(["?", "?"]);
    expect(d.facts.map(([figure]) => figure)).toEqual(["?", "?"]);
    expect(d.counts.map(([figure]) => figure)).toEqual(["?", "?", "?"]);
    expect(d.tabs.map(([badge]) => badge)).toEqual(["?", "?"]);
    expect(JSON.stringify(d)).not.toMatch(/\bno (open|issues|pull requests|critical)\b|none open/i);
    const held = bare((f) => {
      withCritical(f);
      f.github.data?.repos[REPO]?.issues.push(issue(7, ["human-required"]));
    });
    expect(held.cells).toEqual(["1 · ?", "?"]);
    expect(held.title).toBe("1 issue needs a person");
  });
});

describe("issue counts go only as far as the list's read", () => {
  const REPO = "Azure/osdu-spi-partition";
  const only = (issues: IssueFact[], openIssues: number, reads?: (f: Facts) => void) =>
    repositoriesOf(
      model((f) => {
        nothingOpen(f);
        Object.assign(f.github.data?.repos[REPO] ?? {}, { issues, openIssues });
      }, reads),
      FIXTURE_NOW,
    );
  const said = (r: ReturnType<typeof only>) => {
    const row = r.rows.find(({ name }) => name === "partition");
    const { text, rest } = row?.cells.issues ?? {};
    const section = row?.sections.find(({ title }) => title === "Issues");
    return [`${text}${rest}`, `${section?.count}${section?.rest ?? ""}`];
  };
  const kept = (f: Facts) => {
    const read = f.github.data?.lists?.[REPO]?.issues.read;
    if (read) Object.assign(read, { failure: "timeout", retainedFrom: read.observedAt });
  };
  const human = issue(7, ["human-required"]);
  const plain = issue(8);
  const engine = issue(9, ["template-sync"]);

  test.each([
    ["one of two returned", [human], 2, undefined, ["1+ · ?", "1+ human-required · ? other"]],
    ["kept from an earlier read", [human], 1, kept, ["1 · ?", "1 human-required · ? other"]],
    [
      "kept, none known to need a person",
      [plain],
      1,
      kept,
      ["? · 1", "? human-required · 1 other"],
    ],
    ["whole", [human, plain], 2, undefined, ["1 · 1", "1 human-required · 1 other"]],
    ["whole, none human-required", [plain], 1, undefined, ["0 · 1", "1"]],
    [
      "whole, one from the sync engine",
      [human, plain, engine],
      3,
      undefined,
      ["1 · 2", "1 human-required · 2 other"],
    ],
  ])("%s: the cell and the section say the same", (_name, issues, open, reads, expected) => {
    expect(said(only(issues, open, reads))).toEqual(expected);
  });

  test("the fleet's tiles say none open only under 0, and only of lists read whole", () => {
    const tiles = (r: ReturnType<typeof only>) =>
      r.facts.slice(0, 3).map(({ figure, sub }) => [figure, sub]);
    const none = ["0", "none open"];
    expect(tiles(only([plain], 1))).toEqual([["1", "1 other"], none, none]);
    expect(tiles(only([], 0))).toEqual([none, none, none]);
    expect(tiles(only([], 0, kept))).toEqual([["?", "1 unread"], none, none]);
    expect(tiles(only([plain], 1, kept))).toEqual([["1", "1 unread"], none, none]);
    const pulls = repositoriesOf(
      model((f) => {
        nothingOpen(f);
        const fact = f.github.data?.repos[REPO];
        const bump = openPr(71, "Update dependencies", { author: "dependabot" });
        if (fact) Object.assign(fact, { prs: [openPr(70, "No type here"), bump], openPrs: 2 });
      }),
      FIXTURE_NOW,
    );
    expect(tiles(pulls)).toEqual([none, ["1", "1 untyped"], ["1", "1 waiting on review"]]);
  });
});

describe("a critical alert's next step on Today", () => {
  const LEGAL = "Azure/osdu-spi-legal";
  function critical(edit: (f: Facts) => void) {
    const built = model(edit);
    const item = built.queue.items.find(({ kind }) => kind === "security");
    if (!item) throw new Error("no security item");
    const headline = repositoriesOf(built, FIXTURE_NOW).headline;
    const said = [item.text, nextText(item), ...item.cause.map(({ value }) => value), headline];
    return { item, next: nextText(item), said: said.join("\n") };
  }
  const fixedIn = (partition?: string, legal?: string) =>
    critical((f) => {
      const add = (repo: string, dir: string, fixed?: string) =>
        f.security.data?.[repo]?.dependabot?.push({
          ...CRITICAL,
          manifest: `provider/${dir}/pom.xml`,
          ...(fixed ? { fixed } : {}),
        });
      add("Azure/osdu-spi-partition", "partition-azure", partition);
      add(LEGAL, "legal-azure", legal);
    });

  test("a code-scanning alert is reviewed and fixed, never upgraded to its scanner", () => {
    const { next, said } = critical((f) => {
      f.security.data?.["Azure/osdu-spi-partition"]?.code?.push({
        number: 901,
        severity: "critical",
        rule: "java/unsafe-deserialization",
        description: "Deserialization of user-controlled data",
        tool: "CodeQL",
        path: "provider/partition-azure/src/main/java/Config.java",
        url: "https://github.com/Azure/osdu-spi-partition/security/code-scanning/901",
        createdAt: "2026-10-01T00:00:00Z",
      });
    });
    expect(next).toBe("Review the flagged code and fix it");
    expect(said).not.toContain("Upgrade");
  });

  test("one fix version everywhere is named", () => {
    const { item, next, said } = fixedIn("4.1.118", "4.1.118");
    expect(item.text).toMatch(/2 vulnerabilities, fixed in 4\.1\.118$/);
    expect(next).toBe("Upgrade to 4.1.118 in the fork-owned manifest");
    expect(said).not.toMatch(/fixes (it|them)/);
    const alone = model((f) => {
      f.security.data?.["Azure/osdu-spi-partition"]?.dependabot?.push({
        ...CRITICAL,
        fixed: "4.1.118",
      });
    });
    expect(repositoriesOf(alone, FIXTURE_NOW).headline).toBe(
      "Critical vulnerability in async-http-client, in SPI code on partition; first patched 4.1.118.",
    );
  });

  test.each([
    ["4.1.100", "4.1.118"],
    ["32.0.0-android", "32.0.0-jre"],
    ["1.2.3-alpha.1", "1.2.3-alpha1"],
  ])("differing fixes %s and %s are a range, and no one version is the step", (low, high) => {
    const range = `first patched ${low} to ${high}`;
    for (const { item, next, said } of [fixedIn(low, high), fixedIn(high, low)]) {
      expect(item.text.endsWith(`2 vulnerabilities, ${range}`)).toBe(true);
      expect(next).toBe(`Upgrade it in each repository's fork-owned manifest; ${range}`);
      expect(said).not.toMatch(/fixes (it|them)|Upgrade to \d/);
    }
  });

  test("a repository with no fix leaves no version to name", () => {
    const { item, next } = fixedIn("4.1.118");
    expect(item.text).toMatch(/no fix published$/);
    expect(next).toMatch(/^No fixed release is published/);
  });
});
