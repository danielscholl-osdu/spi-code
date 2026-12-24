// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  behindMain,
  type Fixture,
  id,
  ignore,
  type Rider,
  testTimeout,
  useLandFixtures,
} from "./land-fixture.js";

useLandFixtures();

const kept = (file: string) => readFileSync(file, "utf8") === "kept\n";
const inWorktrees = (repo: Fixture) => ({ under: join(repo.root, ".worktrees") });

// Landing runs on the Mac only.
describe.skipIf(process.platform === "win32")("what a landing leaves alone", () => {
  it.each<{
    what: string;
    harness?: boolean;
    before?: string;
    script: (rider: Rider) => string;
    reason: string;
    stays: (rider: Rider, repo: Fixture) => boolean;
  }>([
    {
      what: "a commit",
      script: (rider) => `git -C '${rider.cwd}' commit --quiet --allow-empty -m "docs: more"`,
      reason: "has commits that did not land",
      stays: (rider) => rider.branch() !== rider.head,
    },
    {
      what: "a new file",
      script: (rider) => `echo kept > '${rider.cwd}/note.md'`,
      reason: "holds files no commit has",
      stays: (rider) => kept(join(rider.cwd, "note.md")),
    },
    {
      what: "a file git ignores",
      script: (rider) => `mkdir '${rider.cwd}/local'; echo kept > '${rider.cwd}/local/data'`,
      reason: "holds files no commit has",
      stays: (rider) => kept(join(rider.cwd, "local/data")),
    },
    {
      what: "a file git ignores, just before the end,",
      before: "worktree move",
      script: (rider) => `mkdir '${rider.cwd}/local'; echo kept > '${rider.cwd}/local/data'`,
      reason: "holds files no commit has",
      stays: (rider) => kept(join(rider.cwd, "local/data")),
    },
    {
      what: "a staged version",
      harness: true,
      script: (rider) =>
        `cd '${rider.cwd}'; echo kept > rider.md; git add rider.md; echo later > rider.md`,
      reason: "the harness that made it removes it",
      stays: (rider, repo) => repo.git("-C", rider.cwd, "show", ":rider.md") === "kept",
    },
  ])(
    "keeps $what that reaches a worktree while the landing clears up",
    ({ harness, before, script, reason, stays }) => {
      const { repo } = behindMain();
      ignore(repo, "local/");
      const rider = repo.queue("rider", harness ? {} : inWorktrees(repo));
      if (before) repo.beforeGit(before, script(rider));
      else writeFileSync(repo.state("during-close"), script(rider));

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(rider.bead().status).toBe("closed");
      const lines = result.stdout.split("\n");
      const said = lines.find((line) => line.includes(rider.cwd)) ?? result.stdout;
      expect(said).toContain(reason);
      expect(stays(rider, repo)).toBe(true);
    },
    testTimeout,
  );

  it(
    "keeps the branch when a commit reaches it just before the end",
    () => {
      const { repo } = behindMain();
      const rider = repo.queue("rider", inWorktrees(repo));
      const later = repo.git("commit-tree", `${rider.head}^{tree}`, "-p", rider.head, "-m", "more");
      repo.beforeGit(
        "update-ref -d refs/heads/",
        `git -C '${repo.root}' update-ref refs/heads/bead/${rider.id} ${later}`,
      );

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(`left the branch bead/${rider.id} in place`);
      expect(rider.branch()).toBe(later);
      expect(existsSync(rider.cwd)).toBe(false);
    },
    testTimeout,
  );

  it(
    "says where it left a worktree git would not remove, when a folder has taken its place",
    () => {
      const { repo } = behindMain();
      const rider = repo.queue("rider", inWorktrees(repo));
      repo.beforeGit(
        "worktree remove",
        `mkdir '${rider.cwd}'; cd '${rider.cwd}'/../landed-*/${rider.id}; echo kept > note.md`,
      );

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      const [, place = ""] =
        /left (.*) in place: git could not remove it/.exec(result.stdout) ?? [];
      expect(kept(join(place, "note.md"))).toBe(true);
      expect(repo.git("worktree", "list", "--porcelain")).toContain(`worktree ${place}\n`);
      expect(rider.branch()).toBe(rider.head);
    },
    testTimeout,
  );

  it(
    "keeps a worktree back at the work an earlier, failed landing took along",
    () => {
      const { repo } = behindMain();
      const rider = repo.queue("rider", inWorktrees(repo));
      repo.rejectPushes(true);
      expect(repo.land().status).toBe(1);
      expect(rider.bead().metadata["land.from"]).toBe(rider.head);
      repo.rejectPushes(false);
      repo.git("-C", rider.cwd, "reset", "--quiet", "--hard", repo.base);
      const instead = rider.commit("instead.md", "instead\n", "docs: another way");
      rider.update({ metadata: { ...rider.bead().metadata, "review.head": instead } });
      writeFileSync(
        repo.state("during-close"),
        `git -C '${rider.cwd}' reset --quiet --hard ${rider.head}`,
      );

      const result = repo.landBead(rider.id);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(repo.history()).toEqual(["neighbour.md", "instead.md"]);
      expect(result.stdout).toContain("has commits that did not land");
      expect(rider.branch()).toBe(rider.head);
      expect(existsSync(join(rider.cwd, "rider.md"))).toBe(true);
    },
    testTimeout,
  );

  it(
    "keeps a file git ignores in the main checkout, where what lands has one of that name",
    () => {
      const { repo } = behindMain();
      const file = join(repo.root, "self.md");
      ignore(repo, "self.md");
      writeFileSync(file, "kept\n");

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(repo.bead()).toMatchObject({
        status: "closed",
        metadata: { "land.sha": repo.originMain() },
      });
      expect(result.stderr).toContain("could not follow origin/main");
      expect(kept(file)).toBe(true);

      const next = repo.landBead(repo.queue("next").id);

      expect(next.status).toBe(1);
      expect(next.stderr).toContain("could not follow origin/main; bring it up to date");
      expect(kept(file)).toBe(true);
    },
    testTimeout,
  );

  it.each<{ what: string; incoming: string; ignored: string }>([
    { what: "at the path of a new file", incoming: "notes/new.md", ignored: "notes/new.md" },
    { what: "at that path in another case", incoming: "notes/new.md", ignored: "notes/NEW.md" },
    { what: "where main has a folder", incoming: "notes/new.md", ignored: "notes" },
    { what: "in a folder where main has a file", incoming: "notes", ignored: "notes/new.md" },
  ])(
    "refuses to move a worktree over a file git ignores $what",
    ({ incoming, ignored }) => {
      const { repo, head } = behindMain();
      repo.write("main", incoming, "incoming\n");
      repo.git("push", "--quiet", "origin", "main");
      ignore(repo, "notes");
      const file = join(repo.directory, "bead", ignored);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "kept\n");

      const result = repo.land();

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`cannot move to the rebased ${repo.branch}: error:`);
      expect(result.stderr).toContain("\tnotes");
      expect(kept(file)).toBe(true);
      expect(repo.git("rev-parse", repo.branch)).toBe(head);
      expect(repo.history()).toEqual(["neighbour.md", incoming]);
      expect(existsSync(repo.state("slot"))).toBe(false);
      expect(readdirSync(join(repo.root, ".worktrees"))).toEqual([]);
    },
    testTimeout,
  );

  it(
    "keeps a commit that reaches the branch while it is being rebased",
    () => {
      const { repo, head } = behindMain();
      const cwd = join(repo.directory, "bead");
      repo.beforeGit(
        "rebase --quiet",
        `git -C '${cwd}' commit --quiet --allow-empty -m "docs: more"`,
      );

      const result = repo.land();

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("moved during the landing");
      expect(repo.git("rev-parse", `${repo.branch}~1`)).toBe(head);
      expect(repo.history()).toEqual(["neighbour.md"]);
    },
    testTimeout,
  );

  it(
    "lands beside a file git ignores that a commit of the branch once had",
    () => {
      const { repo } = behindMain();
      const cwd = join(repo.directory, "bead");
      const file = join(cwd, "notes.md");
      repo.write("bead", "notes.md", "committed by mistake\n");
      repo.git("-C", cwd, "rm", "--quiet", "--cached", "notes.md");
      repo.git("-C", cwd, "commit", "--quiet", "-m", "docs: drop notes.md");
      ignore(repo, "notes.md");
      writeFileSync(file, "kept\n");
      repo.review({ "review.head": repo.git("-C", cwd, "rev-parse", "HEAD") });

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(repo.history()).toEqual(["neighbour.md", "self.md", "notes.md", "notes.md"]);
      expect(kept(file)).toBe(true);
    },
    testTimeout,
  );

  it(
    "leaves another branch alone when the main checkout switches to it before the slot is free",
    async () => {
      const { repo } = behindMain();
      const commit = repo.git("commit-tree", "main^{tree}", "-p", "main", "-m", "docs: landed");
      repo.git("push", "--quiet", "origin", `${commit}:refs/heads/main`);
      repo.holdSlot("land:somebody");

      const waiting = repo.startLanding(id);
      await vi.waitFor(() => expect(repo.calls("merge-slot check")).not.toEqual([]), {
        timeout: 20_000,
      });
      repo.git("switch", "--quiet", "-c", "elsewhere");
      repo.slotFreesOnCheck();
      const result = await waiting;

      expect(result.status).toBe(1);
      expect(result.output).toContain("is not on main");
      expect(repo.git("rev-parse", "elsewhere")).toBe(repo.main());
      expect(existsSync(repo.state("slot"))).toBe(false);
    },
    testTimeout,
  );
});
