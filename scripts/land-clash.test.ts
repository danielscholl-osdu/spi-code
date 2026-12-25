// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  behindMain,
  type Fixture,
  hashFile,
  ignore,
  type Rider,
  testTimeout,
  useLandFixtures,
} from "./land-fixture.js";

useLandFixtures();

const beadIn = (repo: Fixture) => join(repo.directory, "bead");
const landRuns = (repo: Fixture) =>
  repo.pushed().filter((line) => line.includes("/land/") && !line.endsWith("0".repeat(40)));
const stacks = (repo: Fixture) =>
  repo.git("worktree", "list", "--porcelain").match(/\.worktrees\/land-.*/g) ?? [];

/** What the fixture's scripts/regenerate writes for a commit, and what the commit holds. */
const fresh = (repo: Fixture, commit: string) =>
  execFileSync(
    "sh",
    [
      "-c",
      'for f in $(git ls-tree --name-only "$1" | grep "[.]md$"); do git show "$1:$f"; done | cksum',
      "sh",
      commit,
    ],
    { cwd: repo.root, encoding: "utf8" },
  ).trim();
const held = (repo: Fixture, commit: string) => repo.git("show", `${commit}:${hashFile}`);
const messages = (repo: Fixture, range: string) => repo.git("log", "--format=%an%n%B", range);

/** Records that CI passed the bead and a review passed it, as it stands. */
function ready(repo: Fixture) {
  const head = repo.git("rev-parse", repo.branch);
  repo.passed(head);
  repo.review({ "review.head": head });
  return head;
}

/** The builder's own rebase, which keeps the bead's side of every conflict. */
const settle = (repo: Fixture) =>
  repo.git("-C", beadIn(repo), "rebase", "--quiet", "-X", "theirs", "main");

type Edit = string | null | undefined;

/** Writes the generated file on one side, deletes it for null, or leaves it for undefined. */
function edit(repo: Fixture, side: "bead" | "main", contents: Edit) {
  const cwd = side === "bead" ? beadIn(repo) : repo.root;
  if (contents === null) {
    repo.git("-C", cwd, "rm", "--quiet", hashFile);
    repo.git("-C", cwd, "commit", "--quiet", "-m", "test: drop the hash");
  } else if (contents !== undefined) repo.write(side, hashFile, contents);
}

/** A reviewed bead CI passed, which changed the generated file as main has since. */
function clashing(
  edits: { bead?: Edit; main?: Edit } = {},
  also: (repo: Fixture) => void = () => {},
  first: (repo: Fixture) => void = () => {},
) {
  const { repo } = behindMain();
  const { bead, main } = { bead: "1 bead\n", main: "2 main\n", ...edits };
  first(repo);
  edit(repo, "main", main);
  edit(repo, "bead", bead);
  also(repo);
  repo.git("push", "--quiet", "origin", "main");
  return { repo, head: ready(repo) };
}

/** Has a queued bead change the generated file too, reviewed and passed by CI. */
function clashes(repo: Fixture, rider: Rider) {
  const head = rider.commit(hashFile, "3 rider\n", "test: pin the hash");
  repo.passed(head, `bead/${rider.id}`);
  rider.update({ metadata: { ...rider.bead().metadata, "review.head": head } });
  return head;
}

// Landing runs on the Mac only.
describe.skipIf(process.platform === "win32")("landing past a clash in a generated file", () => {
  it.each<[string, (repo: Fixture) => void]>([
    ["", () => {}],
    [" before other work", (repo) => repo.write("bead", "later.md", "later\n")],
    [" and changed it back", (repo) => repo.write("bead", hashFile, "0 0\n")],
    [
      " and main's is right for both",
      (repo) => {
        const both = repo.git("merge-tree", "--write-tree", "-X", "ours", "main", repo.branch);
        repo.write("main", hashFile, `${fresh(repo, both)}\n`);
      },
    ],
  ])(
    "writes it afresh in the bead's last commit when main and the bead both changed it%s",
    (_shape, also) => {
      const { repo } = clashing({}, also);
      const from = repo.main();
      const written = messages(repo, `main..${repo.branch}`);

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("both changed a generated file");
      expect(held(repo, "main")).toBe(fresh(repo, "main"));
      expect(messages(repo, `${from}..main`)).toBe(written);
      expect(repo.originMain()).toBe(repo.main());
      expect(landRuns(repo)).toEqual([expect.stringContaining(repo.main())]);
      expect(repo.checks()).toEqual(["regenerated", "ran --static"]);
      expect(repo.bead().status).toBe("closed");
      expect(stacks(repo)).toEqual([]);
    },
    testTimeout,
  );

  it(
    "writes it afresh for a bead taken along, on top of the one ahead",
    () => {
      const { repo } = clashing();
      const rider = repo.queue("rider");
      const own = clashes(repo, rider);

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(repo.checks()).toEqual(["regenerated", "ran --static", "regenerated", "ran --static"]);
      for (const bead of [repo.bead(), rider.bead()]) {
        expect(bead.status).toBe("closed");
        const landed = bead.metadata["land.sha"] ?? "";
        expect(held(repo, landed)).toBe(fresh(repo, landed));
      }
      expect(repo.main()).toBe(rider.bead().metadata["land.sha"]);
      expect(rider.branch()).toBe(own);
      expect(landRuns(repo)).toHaveLength(1);
    },
    testTimeout,
  );

  it.each<[string, { bead?: Edit; main?: Edit }, string]>([
    ["main", { bead: undefined }, "2 main"],
    ["the bead", { main: undefined }, "1 bead"],
  ])(
    "leaves it alone when only %s changed it",
    (_side, edits, value) => {
      const { repo } = clashing(edits);

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(held(repo, "main")).toBe(value);
      expect(repo.checks()).toEqual(["ran --static"]);
    },
    testTimeout,
  );

  it(
    "leaves the bead where it was when killed before the fresh value is in it, and a rerun lands it",
    () => {
      const { repo, head } = clashing();
      const before = repo.main();
      repo.beforeGit("--amend", "kill -9 $(ps -o ppid= -p $PPID)");

      expect(repo.land().signal).toBe("SIGKILL");
      expect(repo.main()).toBe(before);
      expect(repo.git("rev-parse", repo.branch)).toBe(head);
      expect(repo.git("-C", beadIn(repo), "status", "--porcelain")).toBe("");

      // As bd merge-slot release does.
      rmdirSync(repo.state("slot"));
      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(held(repo, "main")).toBe(fresh(repo, "main"));
    },
    testTimeout,
  );

  it(
    "keeps the review when the builder settled the clash in a rebase",
    () => {
      const { repo } = clashing();
      settle(repo);
      const settled = repo.amend(hashFile, "4 by hand\n");
      repo.passed(settled);

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(repo.main()).toBe(settled);
      expect(repo.checks()).toEqual(["ran --static"]);
    },
    testTimeout,
  );

  const alsoConflicts = (repo: Fixture) => {
    repo.write("main", "change.md", "main\n");
    repo.write("bead", "change.md", "bead\n");
  };

  it.each<[string, { bead?: Edit; main?: Edit }, (repo: Fixture) => void, string]>([
    ["another file conflicts too", {}, alsoConflicts, "does not rebase cleanly onto main"],
    ["main deleted it", { main: null }, () => {}, "does not rebase cleanly onto main"],
    ["the bead deleted it", { bead: null }, () => {}, "does not rebase cleanly onto main"],
    [
      "the bead changed it, then deleted it",
      {},
      (repo) => edit(repo, "bead", null),
      "does not rebase cleanly onto main",
    ],
    [
      "writing it afresh fails",
      {},
      (repo) => repo.write("bead", "fails-regenerate", "\n"),
      "scripts/regenerate failed",
    ],
    [
      "writing it afresh writes other files",
      {},
      (repo) => repo.write("bead", "writes-more", "change.md stray.md\n"),
      "changed more than the generated files on the rebased bead/spicode-fixture: change.md, stray.md",
    ],
    [
      "a commit hook writes other files",
      {},
      (repo) => repo.beforeCommit("echo hooked | tee change.md > stray.md; git add change.md"),
      "changed more than the generated files on the rebased bead/spicode-fixture: change.md, stray.md",
    ],
    [
      "a commit hook refuses it",
      {},
      (repo) => repo.beforeCommit("exit 1"),
      "could not join the last commit",
    ],
  ])(
    "refuses, and moves no branch, when %s",
    (_case, edits, also, reason) => {
      const { repo } = clashing(edits, also);
      repo.git("config", "rebase.updateRefs", "true");
      repo.git("config", "status.showUntrackedFiles", "no");
      repo.git("branch", "backup", `${repo.branch}~1`);
      const branches = () =>
        repo.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
      const before = branches();

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain(reason);
      expect(branches()).toBe(before);
      expect(repo.git("-C", beadIn(repo), "status", "--porcelain", "-uall")).toBe("");
      expect(repo.bead().status).toBe("in_progress");
      expect(landRuns(repo)).toEqual([]);
      expect(stacks(repo)).toEqual([]);
    },
    testTimeout,
  );

  it.each<[string, Parameters<typeof clashing>, (repo: Fixture) => void, string]>([
    [
      "settled a conflict in another file with it",
      [{}, alsoConflicts],
      settle,
      "no longer merges cleanly with main",
    ],
    [
      "kept it where main deleted it",
      [{ main: null }],
      (repo) => {
        repo.git("-C", beadIn(repo), "reset", "--quiet", "--hard", "main");
        repo.write("bead", "self.md", "self\n");
        repo.write("bead", hashFile, "4 by hand\n");
      },
      "no longer merges cleanly with main",
    ],
    [
      "changed another file",
      [],
      (repo) => repo.write("bead", "late.md", "late\n"),
      "differs from the reviewed commit",
    ],
  ])(
    "refuses the review when the builder has since %s",
    (_what, clash, since, reason) => {
      const { repo } = clashing(...clash);
      since(repo);
      repo.passed(repo.git("rev-parse", repo.branch));
      const before = repo.main();

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain(reason);
      expect(repo.main()).toBe(before);
      expect(landRuns(repo)).toEqual([]);
    },
    testTimeout,
  );

  it(
    "takes the next bead along when writing it afresh for the one before went wrong",
    () => {
      const { repo } = clashing();
      const bad = repo.queue("bad", { path: "writes-more", contents: "change.md stray.md\n" });
      bad.commit("fails-regenerate", "\n", "test: fail after writing");
      clashes(repo, bad);
      const good = repo.queue("good");

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(
        `${bad.id} stays in the queue: scripts/regenerate failed on the rebased bead/${bad.id}`,
      );
      expect(bad.waits()).toBe(true);
      expect(good.bead().status).toBe("closed");
      expect(repo.checks()).toEqual(["regenerated", "ran --static", "regenerated", "ran --static"]);
      expect(repo.git("ls-tree", "--name-only", "main").split("\n")).not.toContain("stray.md");
      expect(repo.git("show", "main:change.md")).toBe("Initial content");
    },
    testTimeout,
  );

  it(
    "refuses a bead whose one change main already has, and leaves main's commit alone",
    () => {
      const { repo } = clashing({ bead: "2 main\n" }, (repo) =>
        repo.git("-C", beadIn(repo), "rebase", "--quiet", "--onto", "HEAD~2", "HEAD~1"),
      );
      const before = repo.main();

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain("has no changes against main");
      expect(repo.main()).toBe(before);
      expect(repo.checks()).toEqual([]);
    },
    testTimeout,
  );

  const lines = (changed: Record<number, string> = {}) =>
    Array.from({ length: 9 }, (_, i) => `${changed[i + 1] ?? `line ${i + 1}`}\n`).join("");
  const added = { main: `${lines()}a neighbour's\n`, bead: `${lines()}the bead's\n` };
  const apart = { main: lines({ 1: "a neighbour's" }), bead: lines({ 9: "the bead's" }) };
  const union = "notes.md merge=union";

  /** A clash beside edits that main and the bead both made to another file. */
  const beside = (path: string, edits: typeof added, attributes: (repo: Fixture) => void) =>
    clashing(
      {},
      (repo) => {
        repo.write("main", path, edits.main);
        repo.write("bead", path, edits.bead);
      },
      (repo) => {
        attributes(repo);
        repo.write("main", path, lines());
        repo.rebase();
      },
    );

  it.each<[string, string, typeof added, (repo: Fixture) => void, string]>([
    [
      "lines the repository's attributes merge by union",
      "notes.md",
      added,
      (repo) => repo.write("main", ".gitattributes", `${union}\n`),
      `${added.main}the bead's\n`,
    ],
    [
      "lines the user's own attributes merge by union",
      "notes.md",
      added,
      (repo) => repo.ownAttributes(union),
      `${added.main}the bead's\n`,
    ],
    [
      "edits apart in a file named as a generated one is but for case",
      "fixtures/watch/SNAPSHOT-1106.json",
      apart,
      (repo) => repo.git("config", "core.ignoreCase", "true"),
      lines({ 1: "a neighbour's", 9: "the bead's" }),
    ],
  ])(
    "keeps both sides' %s",
    (_what, path, edits, attributes, both) => {
      const { repo } = beside(path, edits, attributes);

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(`${repo.git("show", `main:${path}`)}\n`).toBe(both);
      expect(held(repo, "main")).toBe(fresh(repo, "main"));
    },
    testTimeout,
  );

  it.each<[string, typeof added, (repo: Fixture) => void]>([
    [
      "edits the user's own attributes do not merge",
      apart,
      (repo) => repo.ownAttributes("notes.md merge=binary"),
    ],
    [
      "added lines when only the main checkout sees attributes that merge them",
      added,
      (repo) => {
        repo.git("config", "core.attributesFile", "own-attributes");
        writeFileSync(join(repo.root, "own-attributes"), `${union}\n`);
        ignore(repo, "own-attributes");
      },
    ],
  ])(
    "refuses both sides' %s",
    (_what, edits, attributes) => {
      const { repo } = beside("notes.md", edits, attributes);
      const before = repo.main();

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain("does not rebase cleanly onto main");
      expect(repo.main()).toBe(before);
    },
    testTimeout,
  );
});
