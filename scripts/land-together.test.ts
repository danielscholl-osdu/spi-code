// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  backdate,
  behindMain,
  type Fixture,
  id,
  ignore,
  type Rider,
  testTimeout,
  useLandFixtures,
} from "./land-fixture.js";

useLandFixtures();

const link = "https://ci.example.test/runs/7";

type Bead = ReturnType<Fixture["bead"]>;

/** The shell line that records a change to a bead, as an agent would make it during a run. */
const saves = (file: string, bead: Bead, change: Partial<Bead>) =>
  `echo '${JSON.stringify({ ...bead, ...change })}' > '${file}'`;
const failsReview = (bead: Bead) => ({ metadata: { ...bead.metadata, "review.verdict": "fail" } });
const breaksMain = (repo: Fixture, bead: string) =>
  `echo '[{"id":"${bead}"}]' > '${repo.state("list.json")}'`;

const onMain = (repo: Fixture) => repo.main();
/** A commit origin's main has and the main checkout does not. */
function onOrigin(repo: Fixture) {
  const commit = repo.git("commit-tree", "main^{tree}", "-p", "main", "-m", "docs: landed");
  repo.git("push", "--quiet", "origin", `${commit}:refs/heads/main`);
  return commit;
}
const landRuns = (repo: Fixture) =>
  repo.pushed().filter((line) => line.includes("/land/") && !line.endsWith("0".repeat(40)));
const stacks = (repo: Fixture) =>
  repo.git("worktree", "list", "--porcelain").match(/\.worktrees\/land-.*/g) ?? [];

function expectStillQueued(rider: Rider, head = rider.head) {
  expect(rider.bead().status).toBe("in_progress");
  expect(rider.branch()).toBe(head);
  expect(existsSync(rider.cwd)).toBe(true);
}

// Landing runs on the Mac only.
describe.skipIf(process.platform === "win32")("landing queued beads together", () => {
  it(
    "lands the beads waiting behind it on its CI run, in the order they queued",
    () => {
      const { repo } = behindMain();
      const riders = [
        repo.queue("second", { polledAgo: 60_000 }),
        repo.queue("first", { under: join(repo.root, ".worktrees") }),
      ];
      const [kept, removed] = riders;
      ignore(repo, "node_modules/", "dist/", "*.tsbuildinfo", "fixtures/watch/generated/");
      for (const path of ["node_modules/a", "packages/core/dist/a", "fixtures/watch/generated/a"]) {
        mkdirSync(join(removed?.cwd ?? "", path), { recursive: true });
        writeFileSync(join(removed?.cwd ?? "", path, "tsconfig.tsbuildinfo"), "");
      }

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(repo.history()).toEqual(["neighbour.md", "self.md", "second.md", "first.md"]);
      expect(repo.originMain()).toBe(repo.main());
      expect(landRuns(repo)).toEqual([
        expect.stringMatching(new RegExp(`^refs/heads/land/${id}--\\S+ ${repo.main()}$`)),
      ]);
      expect(repo.originRefs()).not.toContain("/land/");
      expect(repo.bead()).toMatchObject({
        status: "closed",
        metadata: {
          "land.sha": repo.git("rev-parse", "main~2"),
          "land.from": repo.git("rev-parse", "main~2"),
        },
      });
      for (const [index, rider] of riders.entries()) {
        const sha = repo.git("rev-parse", `main~${1 - index}`);
        expect(rider.bead()).toMatchObject({
          status: "closed",
          metadata: { "land.sha": sha, "land.from": rider.head },
        });
        expect(rider.waits()).toBe(false);
        expect(result.stdout).toContain(`taking ${rider.id} along`);
        expect(result.stdout).toContain(`${rider.id} landed as`);
      }
      expect(kept?.branch()).toBe(kept?.head);
      expect(existsSync(kept?.cwd ?? "")).toBe(true);
      expect(existsSync(removed?.cwd ?? "")).toBe(false);
      expect(repo.refs(`refs/heads/bead/${removed?.id}`)).toBe("");
      expect(readdirSync(join(repo.root, ".worktrees"))).toEqual([]);
      expect(repo.calls("close").map((call) => call.split(" ")[1])).toEqual([
        id,
        ...riders.map((rider) => rider.id),
      ]);
      expect(repo.checks()).toEqual(["ran --static", "ran --static", "ran --static"]);
      expect(stacks(repo)).toEqual([]);
      expect(repo.git("status", "--porcelain")).toBe("");
    },
    testTimeout,
  );

  it(
    "leaves a bead that fails a gate in the queue, says which gate, and lands the others",
    () => {
      const { repo } = behindMain();
      const reviewedOnly = repo.queue("reviewed", { ci: false });
      const refused: [Rider, string][] = [
        [reviewedOnly, `CI has not passed on ${reviewedOnly.head}`],
        [repo.queue("unread", { review: { "review.verdict": "fail" } }), "has no passing review"],
        [
          repo.queue("own", { review: { "review.provider": "anthropic" } }),
          "the reviewer's provider (anthropic) is the author's",
        ],
        [repo.queue("clash", { path: "self.md" }), "does not rebase cleanly onto the beads ahead"],
        [
          repo.queue("same", { path: "self.md", contents: "self\n" }),
          "has no changes against the beads ahead of it",
        ],
        [
          repo.queue("credit", {
            message: "docs: credit\n\nCo-authored-by: Copilot <copilot@example.test>",
          }),
          "has AI attribution",
        ],
        [
          repo.queue("broken", { path: "fails-check" }),
          "scripts/check --static failed on bead/spicode-broken",
        ],
      ];
      const dirty = repo.queue("dirty");
      writeFileSync(join(dirty.cwd, "dirty.md"), "edited\n");
      refused.push([dirty, "has uncommitted changes"]);
      const shut = repo.queue("shut");
      shut.update({ status: "blocked" });
      const gone = repo.queue("gone");
      repo.git("worktree", "remove", gone.cwd);
      const late = repo.queue("late");
      const lateHead = late.commit("late.md", "after the review\n", "docs: change it again");
      repo.passed(lateHead);
      const good = repo.queue("good");

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(repo.history()).toEqual(["neighbour.md", "self.md", "good.md"]);
      expect(good.bead().status).toBe("closed");
      const line = (rider: { id: string }) =>
        result.stdout
          .split("\n")
          .find((text) => text.startsWith(`land: ${rider.id} stays in the queue: `));
      for (const [rider, reason] of refused) {
        expect(line(rider)).toContain(reason);
        expectStillQueued(rider);
        expect(rider.waits()).toBe(true);
      }
      expect(line(shut)).toContain("is blocked, not in_progress");
      expect(shut.branch()).toBe(shut.head);
      expect(line(gone)).toContain("no worktree has bead/spicode-gone checked out");
      expect(gone.bead().status).toBe("in_progress");
      expect(line(late)).toContain("differs from the reviewed commit");
      expectStillQueued(late, lateHead);
      expect(landRuns(repo)).toHaveLength(1);
      expect(stacks(repo)).toEqual([]);
    },
    testTimeout,
  );

  it(
    "lands each alone once the run they share has failed",
    () => {
      const { repo } = behindMain({ red: ["self.md", "rider.md"] });
      const rider = repo.queue("rider");

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toMatch(new RegExp(`CI failed twice on \\w{40}: ${link}; each`));
      expect(repo.history()).toEqual(["neighbour.md", "self.md"]);
      expect(landRuns(repo)).toHaveLength(2);
      expectStillQueued(rider);
      expect(rider.waits()).toBe(true);
      expect(stacks(repo)).toEqual([]);

      rmSync(repo.state("ci/red-with"));
      const next = repo.landBead(repo.queue("next").id);

      expect(next.status, next.stdout + next.stderr).toBe(0);
      expect(next.stdout).toContain(`${rider.id} stays in the queue: a run it shared failed`);
      expect(repo.history()).toEqual(["neighbour.md", "self.md", "next.md"]);
      expectStillQueued(rider);

      const last = repo.queue("last");
      const alone = repo.landBead(rider.id);

      expect(alone.status, alone.stdout + alone.stderr).toBe(0);
      expect(repo.history()).toEqual(["neighbour.md", "self.md", "next.md", "rider.md"]);
      expectStillQueued(last);
      expect(landRuns(repo)).toHaveLength(4);
    },
    testTimeout,
  );

  it.each<[string, (repo: Fixture, rider: Rider) => string, string, string?]>([
    ["leaves the queue", (_repo, rider) => `rm '${rider.ticket}'`, "left the queue"],
    [
      "gains a commit",
      (_repo, rider) => `git -C '${rider.cwd}' commit --quiet --allow-empty -m "docs: more"`,
      "moved during the landing",
    ],
    [
      "loses its review",
      (_repo, rider) => saves(rider.file, rider.bead(), failsReview(rider.bead())),
      "has no passing review",
    ],
    [
      "loses its review as the landing is written down",
      (_repo, rider) => saves(rider.file, rider.bead(), failsReview(rider.bead())),
      "has no passing review",
      "during-update",
    ],
    [
      "is blocked",
      (_repo, rider) => saves(rider.file, rider.bead(), { status: "blocked" }),
      "is blocked, not in_progress",
    ],
    [
      "is held up by the break the first one fixes",
      (repo) => breaksMain(repo, id),
      `main is broken (${id}`,
    ],
  ])(
    "lands alone when a bead it took along %s",
    (_change, script, reason, moment = "ci/during") => {
      const { repo } = behindMain();
      const rider = repo.queue("rider");
      writeFileSync(repo.state(moment), script(repo, rider));

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      const lines = result.stdout.split("\n");
      const said = lines.find((line) => line.endsWith(`${id} lands alone`)) ?? result.stdout;
      expect(said).toContain(`land: ${rider.id} changed during the run: `);
      expect(said).toContain(reason);
      expect(repo.history()).toEqual(["neighbour.md", "self.md"]);
      expect(rider.bead().status).not.toBe("closed");
      expect(existsSync(rider.cwd)).toBe(true);
      expect(landRuns(repo)).toHaveLength(2);
    },
    testTimeout,
  );

  it.each<[string, (repo: Fixture) => string, string, string?]>([
    ["main breaks", (repo) => breaksMain(repo, "spicode-broken"), "main is broken (spicode-broken"],
    [
      "main breaks as the landing is written down",
      (repo) => breaksMain(repo, "spicode-broken"),
      "main is broken (spicode-broken",
      "during-update",
    ],
    [
      "the first one loses its review",
      (repo) => saves(repo.state("bead.json"), repo.bead(), failsReview(repo.bead())),
      `${id} has no passing review`,
    ],
    [
      "the first one gains a commit",
      (repo) => `git -C '${repo.directory}/bead' commit --quiet --allow-empty -m "docs: more"`,
      `bead/${id} moved during the landing`,
    ],
  ])(
    "lands none of them when %s",
    (_change, script, reason, moment = "ci/during") => {
      const { repo } = behindMain();
      const rider = repo.queue("rider");
      writeFileSync(repo.state(moment), script(repo));

      const result = repo.land();

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(reason);
      expect(repo.history()).toEqual(["neighbour.md"]);
      expect(repo.originMain()).toBe(repo.main());
      expect(repo.bead().status).toBe("in_progress");
      expect(landRuns(repo)).toHaveLength(1);
      expectStillQueued(rider);
      expect(rider.waits()).toBe(true);
      expect(stacks(repo)).toEqual([]);
    },
    testTimeout,
  );

  it(
    "takes nobody along when it is the fix for a broken main",
    () => {
      const { repo } = behindMain();
      const rider = repo.queue("rider");
      repo.openMainBroken([id]);

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(`${rider.id} stays in the queue: main is broken (${id}`);
      expect(repo.history()).toEqual(["neighbour.md", "self.md"]);
      expectStillQueued(rider);
    },
    testTimeout,
  );

  it.each<[string, (repo: Fixture, head: string) => number]>([
    [
      "its own commit already passed",
      (repo) => {
        repo.rebase();
        repo.passed(repo.git("rev-parse", repo.branch));
        return 0;
      },
    ],
    [
      "CI never passed its branch",
      (repo, head) => {
        rmSync(repo.state(`ci/${head}.json`));
        return 1;
      },
    ],
  ])(
    "takes nobody along when %s",
    (_state, given) => {
      const { repo, head } = behindMain();
      const runs = given(repo, head);
      const rider = repo.queue("rider");

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(repo.history()).toEqual(["neighbour.md", "self.md"]);
      expect(landRuns(repo)).toHaveLength(runs);
      expectStillQueued(rider);
    },
    testTimeout,
  );

  it(
    "ignores the ticket a killed landing left behind",
    () => {
      const { repo } = behindMain();
      const rider = repo.queue("rider", { polledAgo: 600_000 });

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(repo.history()).toEqual(["neighbour.md", "self.md"]);
      expect(result.stdout).not.toContain(rider.id);
      expectStillQueued(rider);
    },
    testTimeout,
  );

  it(
    "lands nothing when the push fails, and leaves every bead ready to land again",
    () => {
      const { repo } = behindMain();
      const riders = [repo.queue("first"), repo.queue("second")];
      const before = repo.main();
      repo.rejectPushes(true);

      const failed = repo.land();

      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain(`nothing landed; fix the remote, then rerun scripts/land`);
      expect(repo.main()).toBe(before);
      expect(repo.originMain()).toBe(before);
      expect(repo.calls("close")).toEqual([]);
      expect(stacks(repo)).toEqual([]);

      repo.rejectPushes(false);
      for (const bead of [id, riders[0]?.id ?? ""]) {
        const result = repo.landBead(bead);
        expect(result.status, result.stdout + result.stderr).toBe(0);
      }

      expect(repo.history()).toEqual(["neighbour.md", "self.md", "first.md", "second.md"]);
      expect(repo.originMain()).toBe(repo.main());
      for (const bead of [repo.bead(), ...riders.map((rider) => rider.bead())]) {
        expect(bead.status).toBe("closed");
      }
    },
    testTimeout,
  );

  it(
    "finishes the beads of a landing cut off after its push, when each is rerun",
    () => {
      const { repo } = behindMain();
      const riders = [
        repo.queue("first"),
        repo.queue("second", { under: join(repo.root, ".worktrees") }),
      ];
      writeFileSync(repo.state("during-close"), "exit 1\n");

      const cut = repo.land();

      expect(cut.status).toBe(1);
      expect(repo.history()).toEqual(["neighbour.md", "self.md", "first.md", "second.md"]);
      const landed = repo.main();
      expect(repo.originMain()).toBe(landed);
      for (const bead of [repo.bead(), ...riders.map((rider) => rider.bead())]) {
        expect(bead.status).toBe("in_progress");
      }
      const checks = repo.checks().length;
      const caughtUp = repo.git("rev-parse", "main~1");
      repo.git("-C", riders[0]?.cwd ?? "", "reset", "--quiet", "--hard", caughtUp);

      rmSync(repo.state("during-close"));
      repo.openMainBroken(["spicode-broken"]);
      for (const bead of [...riders.map((rider) => rider.id), id]) {
        const result = repo.landBead(bead);
        expect(result.status, result.stdout + result.stderr).toBe(0);
      }

      expect(repo.originMain()).toBe(landed);
      expect(repo.main()).toBe(landed);
      for (const bead of [repo.bead(), ...riders.map((rider) => rider.bead())]) {
        expect(bead.status).toBe("closed");
      }
      expect(riders[0]?.branch()).toBe(caughtUp);
      expect(existsSync(riders[1]?.cwd ?? "")).toBe(false);
      expect(landRuns(repo)).toHaveLength(1);
      expect(repo.checks()).toHaveLength(checks);
    },
    testTimeout,
  );

  it.each([
    ["is on another branch", "switch --quiet -c elsewhere", "is not on main"],
    [
      "has a commit of its own",
      "commit --quiet --allow-empty -m 'docs: not landed'",
      "local main has commits origin/main lacks",
    ],
  ])(
    "lands on origin when the main checkout %s by the end of the run",
    (_state, command, refusal) => {
      const { repo } = behindMain();
      const rider = repo.queue("rider");
      repo.ciByCommit({ during: `git -C '${repo.root}' ${command}` });

      const result = repo.land();

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stderr).toContain("could not follow origin/main");
      expect(repo.bead()).toMatchObject({ status: "closed" });
      expect(rider.bead()).toMatchObject({
        status: "closed",
        metadata: { "land.sha": repo.originMain() },
      });
      expect(repo.git("log", "--format=%s", "-1", repo.originMain())).toBe("docs: write rider.md");
      expect(repo.git("log", "--format=", "--name-only", "HEAD")).not.toContain("self.md");

      const next = repo.landBead(repo.queue("next").id);

      expect(next.status).toBe(1);
      expect(next.stderr).toContain(refusal);
    },
    testTimeout,
  );

  it.each<[string, { held: boolean; landed: (repo: Fixture, rider: Rider) => string }, number]>([
    ["landed, while another landing holds the slot", { held: true, landed: onMain }, 0],
    ["landed, once it gets the slot", { held: false, landed: onMain }, 0],
    ["landed where the main checkout could not follow", { held: false, landed: onOrigin }, 0],
    ["been closed without landing", { held: false, landed: (_repo, rider) => rider.head }, 1],
  ])(
    "ends a waiting landing whose bead has %s",
    async (_state, { held, landed }, status) => {
      const { repo } = behindMain();
      const rider = repo.queue("rider", { polledAgo: 600_000 });
      const queue = join(repo.root, ".git/land-queue");
      repo.holdSlot("land:somebody");

      const waiting = repo.startLanding(rider.id);
      await vi.waitFor(() => expect(rider.waits()).toBe(false), { timeout: 20_000 });
      const [ticket = ""] = await vi.waitFor(() => {
        const tickets = readdirSync(queue);
        expect(tickets).toHaveLength(1);
        return tickets;
      });
      rider.update({ status: "closed", metadata: { "land.sha": landed(repo, rider) } });
      // Removed between its look at the ticket and its next touch, which must not put it back.
      if (held) writeFileSync(repo.state("during-merge-slot"), `rm '${join(queue, ticket)}'`);
      else rmSync(repo.state("slot-held"));
      const result = await waiting;

      expect(result.status, result.output).toBe(status);
      expect(result.output).toContain(
        status ? `${rider.id} is closed, not in_progress` : `${rider.id} landed as`,
      );
      expect(repo.checks()).toEqual([]);
      expect(existsSync(repo.state("slot-held"))).toBe(held);
      expect(existsSync(repo.state("slot"))).toBe(false);
      expect(readdirSync(queue)).toEqual([]);
    },
    testTimeout,
  );

  it(
    "queues beads in the order they asked, however close together",
    async () => {
      const { repo } = behindMain();
      const riders = [repo.queue("zulu"), repo.queue("alpha")];
      for (const { ticket } of riders) rmSync(ticket);
      const queue = join(repo.root, ".git/land-queue");
      repo.holdSlot("land:somebody");

      const landings = [];
      for (const [index, rider] of riders.entries()) {
        landings.push(repo.startLanding(rider.id));
        await vi.waitFor(() => expect(readdirSync(queue)).toHaveLength(index + 1), {
          timeout: 20_000,
          interval: 10,
        });
      }
      const order = readdirSync(queue).sort();
      for (const rider of riders) {
        rider.update({ status: "closed", metadata: { "land.sha": repo.main() } });
      }
      for (const ticket of order) rmSync(join(queue, ticket));
      const results = await Promise.all(landings);

      expect(order.map((ticket) => ticket.replace(/^\d+-/, ""))).toEqual(
        riders.map(({ id }) => id),
      );
      expect(results.map(({ status }) => status)).toEqual([0, 0]);
    },
    testTimeout,
  );

  it(
    "ends a waiting landing with success once the one ahead has landed its bead",
    async () => {
      const { repo } = behindMain();
      const rider = repo.queue("rider", {
        under: join(repo.root, ".worktrees"),
        polledAgo: 600_000,
      });
      const queue = join(repo.root, ".git/land-queue");
      const waiting = () => readdirSync(queue);
      const patience = { timeout: 20_000 };
      mkdirSync(repo.state("hold-checks"));

      const ahead = repo.startLanding(id);
      await vi.waitFor(() => expect(repo.checks()).toHaveLength(1), patience);
      const behind = repo.startLanding(rider.id, rider.cwd);
      // Its ticket replaces the one an earlier, killed landing of the bead left.
      await vi.waitFor(() => {
        expect(rider.waits()).toBe(false);
        expect(waiting()).toEqual([expect.stringMatching(new RegExp(`^\\d+-${rider.id}$`))]);
      }, patience);
      const ticket = join(queue, waiting()[0] ?? "");
      const longAgo = backdate(ticket, 600_000);
      await vi.waitFor(
        () => expect(statSync(ticket).mtimeMs).toBeGreaterThan(longAgo + 300_000),
        patience,
      );
      rmSync(repo.state("hold-checks"), { recursive: true });

      const [first, second] = await Promise.all([ahead, behind]);

      expect(first.status, first.output).toBe(0);
      expect(second.status, second.output).toBe(0);
      expect(second.output).toBe(
        `land: ${rider.id} landed as ${repo.git("rev-parse", "--short", "main")} on the run of a bead ahead of it\n`,
      );
      expect(repo.history()).toEqual(["neighbour.md", "self.md", "rider.md"]);
      expect(repo.calls("close")).toHaveLength(2);
      expect(waiting()).toEqual([]);
      expect(existsSync(repo.state("slot"))).toBe(false);
    },
    testTimeout,
  );
});
