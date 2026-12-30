// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { NextReleaseSchema } from "@spi-code/contracts";
import { describe, expect, it } from "vitest";
import { type NextReleaseInput, nextRelease } from "../src/brief/next-release.js";
import { type ReleaseBody, releaseBodyKey } from "../src/collect/releases.js";
import { fleetOf, STACK_REPO, TEMPLATE_REPO } from "../src/config.js";
import { createContext } from "../src/context.js";
import type { PrFact, RepoFact } from "../src/facts.js";
import {
  billVersions,
  changelogLines,
  plainLine,
  titleVersion,
  upkeepKind,
} from "../src/model/changelog.js";

import recorded from "./fixtures/release-bodies-1229.json";
import { fixtureFacts, withWholeLists } from "./harness.js";

const context = createContext({
  fleet: fleetOf(
    ["partition", "entitlements", "legal", "storage", "search"].map((id) => ({
      id,
      repo: `Azure/osdu-spi-${id}`,
      upstream: `osdu/platform/${id}`,
    })),
  ),
});
const FORKS = context.fleet.forks;
const NOW = new Date("2026-12-29T22:00:00Z");
const READ = "2026-12-29T21:58:00Z";
const HEAD = "a".repeat(40);
const repoOf = (id: string) =>
  id === "stack"
    ? STACK_REPO
    : id === "osdu-spi"
      ? TEMPLATE_REPO
      : (FORKS.find((fork) => fork.id === id)?.repo ?? id);

const changelog = (heading: string, ...lines: string[]) =>
  `## [2.0.1](https://example.test/compare) (2026-12-29)\n\n\n### ${heading}\n\n${lines.map((line) => `* ${line}`).join("\n")}\n`;

const released = (tag: string, at: string) => ({
  tag,
  at,
  url: `https://github.com/example/repo/releases/tag/${tag}`,
});

/** The fleet with every repository read whole, on 2.0.0, with no release PR open. */
function world() {
  const facts = fixtureFacts();
  facts.github.at = READ;
  delete facts.github.error;
  const github = facts.github.data;
  if (!github) throw new Error("The fixture has GitHub");
  github.repos = Object.fromEntries(
    [...FORKS.map(({ repo }) => repo), TEMPLATE_REPO, STACK_REPO].map((repo) => {
      const fact: RepoFact = {
        ...(github.repos[repo] ?? structuredClone(github.repos[TEMPLATE_REPO] as RepoFact)),
        repo,
        prs: [],
        openPrs: 0,
        release: released("v2.0.0", "2026-12-01T18:00:00Z"),
        releases: [],
      };
      delete fact.prsUnread;
      return [repo, fact];
    }),
  );
  const bodies: Record<string, ReleaseBody> = {};
  const releases: NextReleaseInput["releases"] = {
    at: READ,
    releases: {
      [TEMPLATE_REPO]: [
        { tag: "fleet-2026.12.01", at: "2026-12-01T19:00:00Z", body: recorded.bill },
        { tag: "v2.0.0", at: "2026-12-01T18:00:00Z", body: "" },
      ],
    },
    created: {},
    pins: {},
    errors: {},
    bodies,
  };
  const fact = (id: string) => {
    const own = github.repos[repoOf(id)];
    if (!own) throw new Error(`No ${id}`);
    return own;
  };
  return {
    releases,
    facts,
    fact,
    open(id: string, body?: string, more: Partial<PrFact> = {}) {
      const repo = repoOf(id);
      const own = fact(id);
      const number = 100 + own.prs.length;
      own.prs.push({
        repo,
        number,
        title: "chore(main): release 2.0.1",
        url: `https://github.com/${repo}/pull/${number}`,
        createdAt: "2026-12-18T14:00:00Z",
        updatedAt: READ,
        draft: false,
        head: "release-please--branches--main",
        base: "main",
        headSha: HEAD,
        labels: ["autorelease: pending"],
        checks: [
          {
            id: 1,
            runId: 1,
            name: "build",
            workflow: "Validate",
            status: "COMPLETED",
            conclusion: "SUCCESS",
          },
        ],
        mergeState: "BLOCKED",
        reviewDecision: "REVIEW_REQUIRED",
        ...more,
      } as PrFact);
      own.openPrs = own.prs.length;
      if (body !== undefined)
        bodies[releaseBodyKey(repo, number, HEAD)] = {
          state: "read",
          repo,
          number,
          sha: HEAD,
          at: READ,
          body,
        };
    },
    read(off = false) {
      const next = nextRelease({
        facts: withWholeLists(facts, READ),
        releases,
        now: NOW,
        off,
        context,
      });
      return NextReleaseSchema.parse(next);
    },
    /** The projection without the harness marking every list read. */
    readAsIs() {
      return nextRelease({ facts, releases, now: NOW, context });
    },
  };
}

const groupsOf = ({ groups }: ReturnType<ReturnType<typeof world>["read"]>) =>
  Object.fromEntries(groups.map(({ id, rows }) => [id, rows.map(({ name }) => name)]));
const rowOf = (next: ReturnType<ReturnType<typeof world>["read"]>, name: string) => {
  const row = next.groups.flatMap(({ rows }) => rows).find((own) => own.name === name);
  if (!row) throw new Error(`No ${name}`);
  return row;
};

describe("a release-please changelog", () => {
  it("reads a recorded one's lines under their headings, with scope and commit", () => {
    expect(changelogLines(recorded.stack)).toEqual([
      {
        heading: "Bug Fixes",
        scope: "test",
        text: "Say the client's Swagger calls send no token",
        sha: "a7ba588a62c095f0b3888c19ec965a8c9e15f8fc",
      },
      {
        heading: "Bug Fixes",
        scope: "test",
        text: "Settle two reads that disagree with a third",
        sha: "e59a12b8d3bc0bd4566d5c4748c1cb3931ccc53e",
      },
    ]);
  });

  it.each([
    ["Add role:&lt;ROLE&gt; binding sources", "Add role:<ROLE> binding sources"],
    ["Say the client&#39;s &quot;name&quot; &amp; age", `Say the client's "name" & age`],
    ["Print &amp;lt; as written", "Print &lt; as written"],
  ])("draws %s as written", (text, plain) => {
    expect(plainLine(text)).toBe(plain);
  });

  it.each([
    ["🔧 Miscellaneous", "Tidy the logs", "chores"],
    ["🧪 Tests", "Raise coverage", "tests"],
    ["⚙️ Continuous Integration", "Enforce the gate", "CI"],
    ["📚 Documentation", "Explain the flag", "docs"],
    ["💎 Styles", "Format", "style"],
    ["🔧 Miscellaneous", "Sync template updates (updated 2026-12-21)", "syncs"],
    ["✨ Features", "Sync template updates 2026-12-28", "syncs"],
    ["🐛 Bug Fixes", "**notice:** Refresh NOTICE from Component Governance", "notices"],
    ["🔧 Miscellaneous", "**deps:** Update security dependency updates", undefined],
    ["🔧 Miscellaneous", "Bump netty to 4.2", undefined],
    ["✨ Features", "Add an endpoint", undefined],
    ["🐛 Bug Fixes", "**ci:** Allow versioned paths", undefined],
    ["⚡ Performance Improvements", "Cache keys", undefined],
    ["⏪ Reverts", "Undo the cache", undefined],
    ["♻️ Code Refactoring", "Split the client", undefined],
    ["📦 Build System", "Move to Java 25", undefined],
    ["⚠ BREAKING CHANGES", "Refresh NOTICE and drop v1", undefined],
    ["Something new", "Do a thing", undefined],
  ])("under %s, files %s as %s", (heading, line, kind) => {
    const lines = changelogLines(changelog(heading, line));
    expect(lines).toHaveLength(1);
    expect(lines.map((own) => upkeepKind(own, lines))).toEqual([kind]);
  });

  it("calls an upstream sync upkeep only when the commit it names is another line", () => {
    const commit = (sha: string) => `([${sha.slice(0, 7)}](https://github.com/o/r/commit/${sha}))`;
    const named = `e6a322d4${"0".repeat(32)}`;
    const own = "1".repeat(40);
    const kinds = (...lines: string[]) => {
      const all = changelogLines(changelog("✨ Features", ...lines));
      return all.map((line) => upkeepKind(line, all));
    };
    const sync = `Sync upstream changes from e6a322d4 ${commit(own)}`;
    expect(kinds(sync, `Add a thing ${commit(named)}`)).toEqual(["syncs", undefined]);
    expect(kinds(sync)).toEqual([undefined]);
    expect(kinds(sync, `Add a thing ${commit("2".repeat(40))}`)).toEqual([undefined, undefined]);
    expect(kinds(`Sync upstream changes from e6a322d4 ${commit(named)}`)).toEqual([undefined]);
  });

  it.each([
    ["chore(main): release 2.0.1", "2.0.1"],
    ["chore: release storage v3.0.0-rc.1", "3.0.0-rc.1"],
    ["chore(main): release main", undefined],
  ])("reads the version of %s", (title, version) => {
    expect(titleVersion(title)).toBe(version);
  });

  it("reads the recorded bill's thirteen services, and no bill from prose", () => {
    const bill = billVersions(recorded.bill);
    expect(bill?.size).toBe(13);
    expect(bill?.get("indexer-queue")).toBe("2.0.0");
    expect(billVersions("Nothing here")).toBeUndefined();
    expect(billVersions("| dataset | excluded | |\n| legal | 2.0.0 | abc |")).toEqual(
      new Map([["legal", "2.0.0"]]),
    );
  });
});

describe("the next release", () => {
  it("sorts recorded changelogs into code, upkeep and shared, each line once", () => {
    const own = world();
    own.open("storage", recorded.storage);
    own.open("legal", recorded.legal);
    own.open("entitlements", recorded.entitlements);
    own.open("stack", recorded.stack, { reviewDecision: undefined });
    const next = own.read();
    expect(groupsOf(next)).toEqual({
      code: ["Legal", "Storage"],
      upkeep: ["Entitlements"],
      shared: ["SPI Stack"],
    });
    expect(rowOf(next, "Storage").changes.map(({ text }) => text)).toEqual([
      "Match collaboration exclusions as whole paths",
      "Reject x-collaboration unless the partition opts in",
      "Correct Storage record response documentation",
    ]);
    expect(rowOf(next, "Legal").changes.map(({ text }) => text)).toEqual([
      "Update security dependency updates",
      "Resolve High SonarCloud maintainability issues on new code",
    ]);
    expect(rowOf(next, "SPI Stack")).toMatchObject({
      changes: [
        { text: "test: Say the client's Swagger calls send no token" },
        { text: "test: Settle two reads that disagree with a third" },
      ],
      gate: { text: "GitHub blocks the merge", tone: "quiet" },
    });
    expect(next.groups.find(({ id }) => id === "upkeep")?.sentence).toBe(
      "Syncs, notices, tests and CI only.",
    );
    expect(next.count).toBe("4 release PRs open, 3 services and 1 shared");
    expect(next).toMatchObject({ unread: [] });
    expect(next.last).toMatchObject({
      title: "Last release 2.0.0",
      detail: "1 December · 13 services",
    });
    expect(next.last.bill).toMatch(/\/releases\/tag\/fleet-2026\.12\.01$/);
  });

  it("puts a breaking change first and marks it, and marks a new major", () => {
    const own = world();
    own.open(
      "legal",
      `${changelog("✨ Features", "Add v3")}\n\n### ⚠ BREAKING CHANGES\n\n* Drop v1\n`,
      { title: "chore(main): release 3.0.0" },
    );
    expect(rowOf(own.read(), "Legal")).toMatchObject({
      changes: [{ text: "Drop v1", breaking: true }, { text: "Add v3" }],
      next: "3.0.0",
      major: true,
    });
  });

  it("calls a repository read with no release a first release, whatever its changelog holds", () => {
    const own = world();
    delete own.fact("legal").release;
    own.open("legal", recorded.legal);
    const next = own.read();
    expect(groupsOf(next)).toEqual({ first: ["Legal"] });
    expect(rowOf(next, "Legal")).toMatchObject({ note: "First release", changes: [] });
    expect(next.release).toEqual([
      expect.objectContaining({ name: "Legal", now: "none", next: "2.0.1" }),
    ]);
  });

  it.each([
    ["was never read", undefined],
    ["was too large for GitHub", "This release is too large to preview in the pull request body."],
  ])("never calls a PR whose changelog %s upkeep", (_name, body) => {
    const own = world();
    own.open("legal", body);
    const next = own.read();
    expect(groupsOf(next)).toEqual({ unread: ["Legal"] });
    expect(rowOf(next, "Legal")).toMatchObject({ note: "Changelog not read", unread: true });
  });

  it("flags an unread changelog on a first release and on a shared repository too", () => {
    const own = world();
    delete own.fact("legal").release;
    own.open("legal");
    own.open("osdu-spi");
    const next = own.read();
    expect(groupsOf(next)).toEqual({ first: ["Legal"], shared: ["osdu-spi"] });
    expect(next.groups.flatMap(({ rows }) => rows.map(({ unread }) => unread))).toEqual([
      true,
      true,
    ]);
  });

  it("reads a body only at the head its PR is open at", () => {
    const own = world();
    own.open("legal", recorded.legal, { headSha: "b".repeat(40) });
    expect(groupsOf(own.read())).toEqual({ unread: ["Legal"] });
  });

  it("says a changelog that lists nothing does, not that it is upkeep", () => {
    const own = world();
    own.open("legal", "");
    own.open("storage", changelog("🧪 Tests", "Cover it"));
    expect(own.read().groups[0]).toMatchObject({
      id: "upkeep",
      sentence: "Tests only. Legal lists no changes.",
    });
  });

  it("draws two release PRs on one repository as two rows with no single next version", () => {
    const own = world();
    own.open("legal", recorded.legal);
    own.open("legal", recorded.legal, { title: "chore(main): release 2.1.0" });
    const next = own.read();
    expect(next.groups[0]?.rows.map(({ several }) => several)).toEqual([
      "2 release PRs",
      "2 release PRs",
    ]);
    expect(next.release).toEqual([
      expect.objectContaining({ name: "Legal", next: "2 release PRs" }),
    ]);
  });

  it("says what a PR waits on, but not the maintainer's review", () => {
    const own = world();
    const lines = changelog("🧪 Tests", "Cover it");
    own.open("legal", lines);
    own.open("storage", lines, { mergeState: "DIRTY" });
    own.open("search", lines, { draft: true });
    const next = own.read();
    expect(rowOf(next, "Legal").gate).toBeUndefined();
    expect(rowOf(next, "Storage").gate).toEqual({ text: "Merge conflicts", tone: "warn" });
    expect(next.groups[0]?.waits).toBe("1 merge conflicts · 1 draft");
    expect(next.release.filter(({ gate }) => gate).map(({ name }) => name)).toEqual([
      "Storage",
      "Search",
    ]);
  });

  it("leaves a GitHub block out of the cut's list", () => {
    const own = world();
    own.open("stack", recorded.stack, { reviewDecision: undefined });
    expect(own.read().release[0]?.gate).toBeUndefined();
  });

  it("says none are open only when every list was read whole", () => {
    expect(world().read()).toMatchObject({ empty: "No release PRs open.", unread: [], groups: [] });
    expect(world().read(true).empty).toBe("No release PRs found.");
    const missing = world();
    delete missing.facts.github.data?.repos[repoOf("legal")];
    expect(missing.read()).toMatchObject({
      empty: "No release PRs found.",
      unread: ["Release PRs not read: Legal."],
    });
    const none = world();
    delete none.facts.github.data;
    const next = none.readAsIs();
    expect(next.empty).toBeUndefined();
    expect(next.unread).toEqual(["Release PRs not read."]);
  });

  it("names a list read short and one kept from an earlier read, and counts at least", () => {
    const own = world();
    own.open("legal", recorded.legal);
    own.fact("legal").openPrs = 120;
    withWholeLists(own.facts, READ);
    const lists = own.facts.github.data?.lists?.[repoOf("storage")];
    if (!lists) throw new Error("No storage lists");
    lists.pullRequests = {
      ...lists.pullRequests,
      read: {
        ...lists.pullRequests.read,
        failure: "offline",
        retainedFrom: "2026-12-29T20:00:00Z",
      },
    };
    const next = own.readAsIs();
    expect(next.unread).toEqual([
      "Release PRs not all read: Legal.",
      "Release PRs from an earlier read: Storage.",
    ]);
    expect(next.count).toBe("1+ release PRs open, 1 service");
  });
});

describe("a repository whose pull requests are kept from an earlier read", () => {
  const kept = (id: string, body: string) => {
    const own = world();
    own.open(id, body);
    withWholeLists(own.facts, READ);
    const github = own.facts.github.data;
    const lists = github?.lists?.[repoOf(id)];
    const read = lists?.pullRequests.read ?? github?.programReads?.[repoOf(id)]?.pullRequests;
    if (!read) throw new Error(`No ${id} read`);
    Object.assign(read, { failure: "offline", retainedFrom: "2026-12-29T20:00:00Z" });
    return own;
  };

  it("is never upkeep", () => {
    const next = kept("entitlements", recorded.entitlements).readAsIs();
    expect(groupsOf(next)).toEqual({ unread: ["Entitlements"] });
    expect(rowOf(next, "Entitlements")).toMatchObject({ note: "From an earlier read" });
    expect(rowOf(next, "Entitlements").unread).toBeUndefined();
  });

  it("is never a first release", () => {
    const own = kept("legal", recorded.legal);
    delete own.fact("legal").release;
    expect(groupsOf(own.readAsIs())).toEqual({ unread: ["Legal"] });
    expect(rowOf(own.readAsIs(), "Legal")).toMatchObject({
      note: "From an earlier read",
      changes: [],
    });
  });

  it("keeps the code changes it was read with, and claims no upkeep for the stack", () => {
    expect(groupsOf(kept("legal", recorded.legal).readAsIs())).toEqual({ code: ["Legal"] });
    const stack = kept("stack", changelog("🧪 Tests", "Cover it")).readAsIs();
    expect(rowOf(stack, "SPI Stack").note).toBe("From an earlier read");
  });
});

describe("a milestone", () => {
  it("takes every repository to one major above the highest released", () => {
    const own = world();
    own.fact("stack").release = released("v2.6.1", "2026-12-20T00:00:00Z");
    const { milestone } = own.read();
    expect(milestone.title).toBe("Milestone 3.0.0");
    expect(milestone.rows).toHaveLength(FORKS.length + 2);
    expect(new Set(milestone.rows.map(({ next }) => next))).toEqual(new Set(["3.0.0"]));
    expect(milestone.rows.at(-1)).toMatchObject({ name: "SPI Stack", now: "2.6.1" });
  });

  it("has no version while any repository's releases are not read", () => {
    const own = world();
    delete own.facts.github.data?.repos[repoOf("legal")];
    const { milestone } = own.read();
    expect(milestone.title).toBe("Milestone");
    expect(milestone.rows.find(({ name }) => name === "Legal")).toMatchObject({
      now: "not read",
      next: "not known",
    });
  });

  it("never reads a fleet release's tag as osdu-spi's version", () => {
    const own = world();
    own.fact("osdu-spi").release = released("fleet-2026.12.01", "2026-12-01T19:00:00Z");
    const { milestone } = own.read();
    expect(milestone.title).toBe("Milestone 3.0.0");
    expect(milestone.rows.find(({ name }) => name === "osdu-spi")?.now).toBe("2.0.0");
  });

  it("takes osdu-spi's version from GitHub's list when the releases were not read", () => {
    const own = world();
    const fleet = released("fleet-2026.12.01", "2026-12-01T19:00:00Z");
    own.fact("osdu-spi").release = fleet;
    own.fact("osdu-spi").releases = [fleet, released("v2.0.0", "2026-12-01T18:00:00Z")];
    delete own.releases.releases[TEMPLATE_REPO];
    const { milestone } = own.read();
    expect(milestone.rows.find(({ name }) => name === "osdu-spi")?.now).toBe("2.0.0");
  });
});

describe("the last release", () => {
  it("names each service released since its bill, and never the stack", () => {
    const own = world();
    own.fact("legal").release = released("v2.1.0", "2026-12-20T00:00:00Z");
    own.fact("stack").release = released("v2.6.1", "2026-12-20T00:00:00Z");
    expect(own.read().last.since).toBe("Released since: Legal 2.1.0.");
  });

  it("goes by its date when the services' versions differ", () => {
    const own = world();
    const [fleet] = own.releases.releases[TEMPLATE_REPO] ?? [];
    if (!fleet) throw new Error("No fleet release");
    fleet.body = recorded.bill.replace("| legal | 2.0.0", "| legal | 2.1.0");
    expect(own.read().last).toMatchObject({
      title: "Last release 1 December",
      detail: "13 services",
    });
    fleet.body = "";
    expect(own.read().last).toMatchObject({
      title: "Last release 1 December",
      detail: "bill not read",
    });
  });

  it("tells none yet from not read", () => {
    const own = world();
    own.releases.releases[TEMPLATE_REPO] = [];
    expect(own.read().last).toEqual({ title: "No fleet release yet" });
    own.releases.errors[TEMPLATE_REPO] = "offline";
    expect(own.read().last).toEqual({ title: "Last release not read" });
  });
});
