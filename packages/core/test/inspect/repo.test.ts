// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { DependencyAlertFact, Facts } from "../../src/facts";
import { inspectRepo, type RepoInspection } from "../../src/inspect/repo";
import { buildModel } from "../../src/model/index";
import { openListRead } from "../../src/model/read-freshness";
import { fixtureContext } from "../briefing-setup";
import { FIXTURE_NOW, fixtureFacts, withWholeLists } from "../harness";

// The rib's test/repositories.test.ts fixture edits at the pinned revision.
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
const variants: Record<string, (f: Facts) => void> = {
  fixture: () => {},
  critical: (f) => {
    f.security.data?.["Azure/osdu-spi-partition"]?.dependabot?.push(CRITICAL);
  },
  "code-hidden": (f) => {
    const a = f.security.data?.["Azure/osdu-spi-legal"];
    if (a) delete a.code;
  },
};

function model(variant = "fixture") {
  const f = fixtureFacts();
  const edit = variants[variant];
  if (!edit) throw new Error(`Unknown variant ${variant}`);
  edit(f);
  return buildModel(withWholeLists(f), FIXTURE_NOW, {}, fixtureContext);
}

// The rib draws the same data as a Canvas board; rebuild that shape to compare.
function board(r: RepoInspection) {
  return {
    view: "board",
    title: r.title,
    header: { status: r.status, chip: r.chip },
    sections: [
      { kind: "rows", items: [{ glyph: "info", text: r.summary }] },
      {
        kind: "tabs",
        tabs: r.tabs.map((tab) => ({
          ...tab,
          sections: tab.sections.map((section) => ({ kind: "rows", ...section })),
        })),
      },
      {
        kind: "rows",
        title: "On GitHub",
        items: r.links.map((link) => ({ icon: "↗", ...link })),
      },
    ],
  };
}

interface Oracle {
  revision: string;
  now: string;
  cases: {
    variant: string;
    id: string;
    title?: string;
    board: { header: { status: { label: string } } };
  }[];
}
const oracle: Oracle = JSON.parse(
  readFileSync(
    new URL("../../../../fixtures/rib-59d6895/oracle/repo-board.json", import.meta.url),
    "utf8",
  ),
);

// The rib reaches a finding that names no file as shipped code; SPI Code reaches it as
// repository settings. The rib counts 0 in a list GitHub hides and gives it a read time; SPI Code does neither.
function diverged(c: Oracle["cases"][number]): Oracle["cases"][number]["board"] {
  if (c.variant === "code-hidden" && c.id === "repo:legal")
    return JSON.parse(
      JSON.stringify(c.board)
        .replace(/"label":"Code scanning","badge":"0"/, '"label":"Code scanning","badge":"?"')
        .replace("alerts read 21:58", "vulnerabilities read 21:58 · code scanning not readable"),
    );
  if (c.variant !== "fixture" || c.id !== "repo:osdu-spi") return c.board;
  const text = JSON.stringify(c.board)
    .replace(
      "1 alert in SPI-owned shipped code at repository settings, found by Scorecard.",
      "1 alert in SPI-owned repository settings, found by Scorecard.",
    )
    .replaceAll("SPI · shipped · repository settings", "SPI · repository settings");
  return JSON.parse(text);
}

describe("repository inspector parity", () => {
  test("the oracle covers every fixture repository and an unwatched id at the fixture time", () => {
    expect(oracle.now).toBe(FIXTURE_NOW.toISOString());
    const ids = oracle.cases.filter((c) => c.variant === "fixture").map((c) => c.id);
    expect(ids).toEqual([
      ...model().repositories.rows.map((r) => `repo:${r.name}`),
      "repo:not-watched",
    ]);
  });

  test.each(oracle.cases.map((c) => [`${c.variant} ${c.id}`, c] as const))(
    "%s matches the frozen rib board",
    (_, c) => {
      const m = model(c.variant);
      const result = inspectRepo(m, c.id, FIXTURE_NOW);
      if (c.board.header.status.label === "UNKNOWN") expect(result).toBeUndefined();
      else expect(result && board(result)).toEqual(diverged(c));
    },
  );
});

describe("the repository inspector", () => {
  test("human-required issues come first in the Issues tab", () => {
    const issues = inspectRepo(model(), "repo:entitlements", FIXTURE_NOW)?.tabs[0];
    expect(issues?.label).toBe("Issues");
    expect(issues?.sections[0]?.items[0]?.chip).toEqual({
      label: "human-required",
      tone: "error",
    });
  });

  test("draws vulnerabilities and code scanning apart from PRs and issues", () => {
    const result = inspectRepo(model("critical"), "repo:partition", FIXTURE_NOW);
    expect(result?.title).toBe("Critical vulnerability in async-http-client");
    expect(result?.tabs.map((t) => t.label)).toEqual([
      "Issues",
      "PRs",
      "Vulnerabilities",
      "Code scanning",
    ]);
  });

  test("a list GitHub hides says so instead of drawing nothing", () => {
    const result = inspectRepo(model("code-hidden"), "repo:legal", FIXTURE_NOW);
    expect(JSON.stringify(result)).toContain("Code-scanning alerts are not readable");
  });

  const REPO = "Azure/osdu-spi-partition";
  const AT = FIXTURE_NOW.toISOString();
  type Lists = Record<"pullRequests" | "issues", "whole" | "capped" | "unread" | "kept">;
  /** The repository with nothing open, and each list read as the case says: a fork's lists or a program repository's. */
  function emptied(repo: string, lists: Lists) {
    const f = fixtureFacts();
    const github = f.github.data;
    const fact = github?.repos[repo];
    if (!github || !fact) throw new Error(`fixture lacks ${repo}`);
    Object.assign(fact, { prs: [], issues: [], openPrs: 0, openIssues: 0 });
    const read = (list: keyof Lists) => ({
      source: "github-list",
      object: `${repo}@${list}`,
      observedAt: AT,
      completeness: { kind: "complete" as const },
      ...(["unread", "kept"].includes(lists[list]) ? { failure: "GitHub sent null" } : {}),
      ...(lists[list] === "kept" ? { retainedFrom: AT } : {}),
    });
    const total = (list: keyof Lists) => (lists[list] === "capped" ? 3 : 0);
    if (repo === REPO) {
      const held = <T>(list: keyof Lists, rows: T[]) => ({
        read: read(list),
        ...(lists[list] === "unread" ? {} : { data: { rows, total: total(list) } }),
      });
      github.lists = {
        [repo]: {
          pullRequests: held("pullRequests", []),
          issues: held("issues", []),
          pastPrs: held("pullRequests", []),
          closedIssues: held("issues", []),
        },
      };
    } else {
      github.programReads = {
        [repo]: { pullRequests: read("pullRequests"), issues: read("issues") },
      };
    }
    Object.assign(fact, { openPrs: total("pullRequests"), openIssues: total("issues") });
    const result = inspectRepo(
      buildModel(f, FIXTURE_NOW, {}, fixtureContext),
      `repo:${repo.replace("Azure/osdu-spi-", "").replace("stack", "osdu-spi-stack")}`,
      FIXTURE_NOW,
    );
    return (result?.tabs ?? []).slice(0, 2).map(({ badge, sections }) => {
      const [first] = sections.flatMap(({ items }) => items);
      return [badge, first?.glyph, first?.text];
    });
  }
  const NO_ISSUES = ["0", "ok", "No issues open."];
  const NO_PRS = ["0", "ok", "No pull requests or Dependabot bumps open."];

  test.each([REPO, "Azure/osdu-spi-stack"])(
    "%s says none open only of a list read whole and empty, each list apart",
    (repo) => {
      const read = (issues: Lists["issues"], pullRequests: Lists["issues"]) =>
        emptied(repo, { issues, pullRequests });
      expect(read("whole", "whole")).toEqual([NO_ISSUES, NO_PRS]);
      expect(read("unread", "whole")).toEqual([["?", "neutral", "Issues were not read."], NO_PRS]);
      expect(read("whole", "unread")).toEqual([
        NO_ISSUES,
        ["?", "neutral", "Pull requests were not read."],
      ]);
      expect(read("capped", "kept")).toEqual([
        ["?", "neutral", "Issues were not read whole."],
        ["?", "neutral", "Pull requests were not read this sweep."],
      ]);
    },
  );

  test("a fork's list read now says nothing of older rows it did not return", () => {
    const f = fixtureFacts();
    const github = f.github.data;
    const fact = github?.repos[REPO];
    if (!github || !fact) throw new Error("fixture lacks partition");
    const read = {
      source: "github-list",
      object: REPO,
      observedAt: AT,
      completeness: { kind: "complete" as const },
    };
    const pr = Object.values(github.repos).flatMap(({ prs }) => prs)[0];
    if (!pr) throw new Error("fixture lacks a pull request");
    Object.assign(fact, { prs: [], openPrs: 0 });
    github.lists = {
      [REPO]: {
        pullRequests: { read, data: { rows: [pr], total: 1 } },
        issues: { read, data: { rows: fact.issues, total: fact.issues.length } },
        pastPrs: { read },
        closedIssues: { read },
      },
    };
    const result = inspectRepo(
      buildModel(f, FIXTURE_NOW, {}, fixtureContext),
      "repo:partition",
      FIXTURE_NOW,
    );
    expect(result?.tabs[1]?.badge).toBe("?");
    expect(JSON.stringify(result?.tabs[1])).not.toContain("No pull requests");

    Object.assign(fact, { prs: [pr], openPrs: 1 });
    Object.assign(github.lists[REPO]?.pullRequests ?? {}, { data: { rows: [], total: 0 } });
    expect(openListRead(REPO, "pulls", f, FIXTURE_NOW)).toMatchObject({ kind: "retained" });
  });
});
