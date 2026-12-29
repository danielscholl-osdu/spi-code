// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type RolloutBar, RolloutPageSchema } from "@spi-code/contracts";
import { describe, expect, test } from "vitest";
import { mainRunsPath } from "../src/collect/runs.js";
import { createContext } from "../src/context.js";
import type { RolloutPull, RolloutRun } from "../src/facts.js";
import { type RolloutSend, unsettledSends } from "../src/model/rollout-page/index.js";
import { repoOf, type Service, T, World } from "./rollout-page-world.js";

type Setup = (w: World) => void;
const HEAD = "a".repeat(40);
const ALL: Service[] = [
  "partition",
  "entitlements",
  "legal",
  "schema",
  "file",
  "storage",
  "indexer",
  "search",
];
const but = (...out: Service[]) => ALL.filter((service) => !out.includes(service));

describe("the bar table, each line on file, and the press it offers", () => {
  const rows: [string, Setup, RolloutBar["state"], string | undefined, string?][] = [
    [
      "Not read: never read",
      (w) => {
        delete w.facts.rolloutPage?.forks[repoOf("file")];
      },
      "not-read",
      undefined,
    ],
    [
      "Not read: older than 12 minutes",
      (w) => {
        w.row("file").readAt = w.ago(13);
      },
      "not-read",
      undefined,
    ],
    [
      "still read at 11 minutes",
      (w) => {
        w.row("file").readAt = w.ago(11);
      },
      "unsent",
      "Send file",
    ],
    [
      "Not read: a pull request whose template was not read",
      (w) => {
        w.pull("file", { marker: undefined });
      },
      "not-read",
      undefined,
    ],
    [
      "Not read: a head that moved between reads",
      (w) => {
        w.pull("file");
        const pr = w.fact("file").prs[0];
        if (pr) pr.headSha = HEAD;
      },
      "not-read",
      undefined,
    ],
    [
      "Not read: its changed files were not read",
      (w) => {
        w.pull("file", { exact: undefined });
      },
      "not-read",
      undefined,
    ],
    [
      "Not read: its changed files were read for an older main",
      (w) => {
        w.pull("file", { exact: { base: HEAD, differs: [] } });
      },
      "not-read",
      undefined,
    ],

    [
      "Checking: an unseen sync",
      (w) => {
        w.sent("file", "send", 5);
      },
      "checking",
      undefined,
    ],
    [
      "Merging: an unseen merge",
      (w) => {
        const { headSha } = w.pull("file", { approved: true });
        w.sent("file", "merge", 5, { head: headSha });
      },
      "merging",
      undefined,
    ],
    [
      "Merging: an unseen re-run of main",
      (w) => {
        const run = w.merge("file", 60, { conclusion: "failure" });
        w.sent("file", "rerun", 5, { run: { id: run?.id ?? 0, attempt: 1 } });
      },
      "merging",
      undefined,
    ],
    [
      "Checking: an unseen re-run of a pull request",
      (w) => {
        const { headSha } = w.pull("file", { checks: "failed" });
        w.sent("file", "rerun", 5, {
          head: headSha,
          run: { id: w.row("file").validation[0]?.id ?? 0, attempt: 1 },
        });
      },
      "checking",
      undefined,
    ],
    [
      "Stuck: a sync not shown after 10 minutes",
      (w) => {
        w.sent("file", "send", 11);
      },
      "stuck",
      "Send again",
    ],
    [
      "Stuck: a merge GitHub refused",
      (w) => {
        const { headSha } = w.pull("file", { approved: true });
        w.sent("file", "merge", 1, { head: headSha, refused: "Base branch was modified" });
      },
      "stuck",
      "Merge again",
    ],

    [
      "Taken out: reverted on main",
      (w) => {
        w.merge("file", 200, {});
        w.fact("file").marker = w.fact("legal").marker;
      },
      "taken-out",
      undefined,
    ],
    [
      "Taken out: reverted, though the nightly sync opened another",
      (w) => {
        w.merge("file", 200, {});
        w.fact("file").marker = w.fact("legal").marker;
        w.pull("file", { number: 990 });
      },
      "taken-out",
      "Open PR ↗",
    ],
    [
      "Taken out: a pull request closed unmerged",
      (w) => {
        w.pull("file", { state: "CLOSED", closedAt: w.ago(30) });
      },
      "taken-out",
      undefined,
    ],
    [
      "back in: approved since it was closed",
      (w) => {
        w.pull("file", { state: "CLOSED", closedAt: w.ago(30), headSha: HEAD });
        w.pull("file", { number: 990, approved: true });
      },
      "approved",
      "Merge file",
    ],
    [
      "still out: approved before it was closed",
      (w) => {
        w.pull("file", { state: "CLOSED", closedAt: w.ago(3), headSha: HEAD });
        w.pull("file", { number: 990, approved: true });
      },
      "taken-out",
      "Open PR ↗",
    ],

    [
      "Done: main CI passed",
      (w) => {
        w.merge("file", 60, {});
      },
      "done",
      undefined,
    ],
    [
      "Merging: main CI running",
      (w) => {
        w.merge("file", 9, { status: "in_progress" });
      },
      "merging",
      undefined,
    ],
    [
      "Merging: no main CI yet",
      (w) => {
        w.merge("file", 9);
      },
      "merging",
      undefined,
    ],
    [
      "Merging: a newer run on main",
      (w) => {
        w.merge("file", 60, { conclusion: "failure" });
        w.row("file").validation.unshift(w.run({ sha: HEAD, status: "in_progress" }, 5));
      },
      "merging",
      undefined,
    ],
    [
      "Failed: main CI red for main's head",
      (w) => {
        w.merge("file", 60, { conclusion: "failure" });
      },
      "failed",
      "Re-run",
    ],
    [
      "Failed: main CI red, main moved on",
      (w) => {
        w.merge("file", 60, { conclusion: "failure" });
        w.fact("file").head = { sha: HEAD, at: w.ago(5) };
      },
      "failed",
      "Open run ↗",
    ],
    [
      "Stuck: no main CI 10 minutes after the merge",
      (w) => {
        w.merge("file", 11);
      },
      "stuck",
      "Open Actions ↗",
    ],

    [
      "Checking: a sync rebuilding it",
      (w) => {
        w.pull("file");
        w.sync("file", 2, { status: "in_progress" });
      },
      "checking",
      undefined,
    ],
    [
      "Checking: its checks running",
      (w) => {
        w.pull("file", { checks: "running" });
      },
      "checking",
      undefined,
    ],
    [
      "Checking: no checks, pushed 9 minutes ago",
      (w) => {
        w.pull("file", { checks: "none", headAt: w.ago(9) });
      },
      "checking",
      undefined,
    ],
    [
      "Stuck: no checks 10 minutes after the push",
      (w) => {
        w.pull("file", { checks: "none", headAt: w.ago(11) });
      },
      "stuck",
      "Send again",
    ],
    [
      "Failed: its Validation failed",
      (w) => {
        w.pull("file", { checks: "failed" });
      },
      "failed",
      "Re-run",
    ],
    [
      "Blocked: behind main",
      (w) => {
        w.pull("file", { mergeState: "BEHIND" });
      },
      "blocked",
      "Send again",
      "Behind main",
    ],
    [
      "Blocked: behind main, which GitHub has not said",
      (w) => {
        w.pull("file", { proof: { baseSha: HEAD } });
      },
      "blocked",
      "Send again",
      "Behind main",
    ],
    [
      "Blocked: conflict",
      (w) => {
        w.pull("file", { mergeState: "DIRTY" });
      },
      "blocked",
      "Send again",
      "Conflict",
    ],
    [
      "Blocked: draft",
      (w) => {
        w.pull("file", { draft: true });
      },
      "blocked",
      "Open PR ↗",
      "Draft",
    ],
    [
      "Blocked: changes requested",
      (w) => {
        w.pull("file", { decision: "CHANGES_REQUESTED" });
      },
      "blocked",
      "Open PR ↗",
      "Changes requested",
    ],
    [
      "Blocked: an open conversation",
      (w) => {
        w.pull("file", { openThreads: 1 });
      },
      "blocked",
      "Open PR ↗",
      "Open conversation",
    ],
    [
      "Blocked: auto-merge on",
      (w) => {
        w.pull("file", { autoMerge: true });
      },
      "blocked",
      "Open PR ↗",
      "Auto-merge is on",
    ],
    [
      "Blocked: another check failed",
      (w) => {
        w.pull("file", { other: { conclusion: "FAILURE" } });
      },
      "blocked",
      "Open PR ↗",
      "Lint",
    ],
    [
      "Blocked: the branch rules are not strict",
      (w) => {
        w.pull("file", {
          proof: {
            rules: {
              codeOwnerReview: true,
              dismissStaleReviews: true,
              lastPushApproval: true,
              strict: false,
              requiredChecks: [{ context: "Deploy and Test" }],
            },
          },
        });
      },
      "blocked",
      "Open PR ↗",
      "Required checks are not strict",
    ],
    [
      "Blocked: not the automation's pull request",
      (w) => {
        w.pull("file");
        const pr = w.fact("file").prs[0];
        if (pr) pr.author = "octocat";
      },
      "blocked",
      "Open PR ↗",
      "Not from osdu-spi-automation on template-sync",
    ],
    [
      "Blocked: a review that did not count",
      (w) => {
        w.pull("file", { approved: true, decision: "REVIEW_REQUIRED" });
      },
      "blocked",
      "Open PR ↗",
      "Needs a code owner",
    ],
    [
      "Blocked: approved and GitHub still blocks it",
      (w) => {
        w.pull("file", { approved: true, mergeState: "BLOCKED" });
      },
      "blocked",
      "Open PR ↗",
      "GitHub still blocks it",
    ],
    [
      "Blocked: mergeability unknown for 10 minutes",
      (w) => {
        w.pull("file", { approved: true, mergeState: "UNKNOWN", unknownSince: w.ago(11) });
      },
      "blocked",
      "Open PR ↗",
      "GitHub cannot say if it merges",
    ],
    [
      "To approve: GitHub says BLOCKED only for the missing review",
      (w) => {
        w.pull("file", { mergeState: "BLOCKED" });
      },
      "to-approve",
      "Approve file",
    ],
    [
      "Approved",
      (w) => {
        w.pull("file", { approved: true });
      },
      "approved",
      "Merge file",
    ],
    [
      "Approved: also when it is Different",
      (w) => {
        w.pull("file", {
          approved: true,
          exact: { base: w.row("file").main, differs: ["Dockerfile"] },
        });
      },
      "approved",
      "Merge file",
    ],
    [
      "Different",
      (w) => {
        w.pull("file", { exact: { base: w.row("file").main, differs: ["Dockerfile", "x"] } });
      },
      "different",
      "Open PR ↗",
      "Dockerfile and 1 more",
    ],
    [
      "an approval at an older head is none",
      (w) => {
        w.pull("file", { reviews: [{ headSha: HEAD, state: "APPROVED", at: w.ago(9) }] });
      },
      "to-approve",
      "Approve file",
    ],

    [
      "Checking: a sync running",
      (w) => {
        w.sync("file", 1, { status: "queued" });
      },
      "checking",
      undefined,
    ],
    [
      "Checking: a sync green under 10 minutes ago",
      (w) => {
        w.sync("file", 9);
      },
      "checking",
      undefined,
    ],
    [
      "Failed: the newest sync failed",
      (w) => {
        w.sync("file", 60);
        w.sync("file", 30, { conclusion: "failure" });
      },
      "failed",
      "Send again",
    ],
    [
      "Failed: the newest sync was cancelled",
      (w) => {
        w.sync("file", 30, { conclusion: "cancelled" });
      },
      "failed",
      "Send again",
    ],
    [
      "Stuck: green over 10 minutes ago and no pull request",
      (w) => {
        w.sync("file", 12);
      },
      "stuck",
      "Send again",
    ],
    ["Unsent", () => {}, "unsent", "Send file"],
  ];
  test.each(rows)("%s", (_name, setup, state, press, says) => {
    const w = new World();
    setup(w);
    const page = w.page();
    expect(RolloutPageSchema.safeParse(page).error).toBeUndefined();
    const bar = w.bar("file");
    expect([
      bar.state,
      bar.press?.label.replace(/^(Send|Merge|Re-run) file( again)?$/, (all, verb, again) =>
        press?.includes("file") ? all : `${verb}${again ?? ""}`,
      ),
    ]).toEqual([state, press]);
    expect(bar.press?.off).toBeUndefined();
    if (says) expect(bar.facts.map(({ text }) => text)).toContain(says);
  });

  test("Done: main CI proved not to run, 10 minutes after the merge", () => {
    const at = (minutes: number, path: string) => {
      const w = new World();
      w.merge("file", minutes);
      const template = w.facts.template.data;
      if (!template) throw new Error("template");
      const rules = {
        pushIgnore: ["docs/**"],
        configRegex: "^docs/",
        never: [".github/"],
        legal: ["LICENSE"],
        pushBorrowsConfigOnly: false,
      };
      const reads = { rules: "merge rules", delta: "merge delta" };
      template.borrow = {
        ...template.borrow,
        [repoOf("file")]: {
          forkHead: w.row("file").main,
          merge: { number: 904, sha: w.row("file").main, files: [{ path }], rules, reads },
        },
      };
      w.reads.template.push(
        ...Object.values(reads).map((object) => ({
          source: "Azure/osdu-spi",
          object,
          observedAt: w.ago(1),
          completeness: { kind: "complete" as const },
        })),
      );
      return w.bar("file").state;
    };
    expect(at(9, "docs/a.md")).toBe("merging");
    expect(at(11, "docs/a.md")).toBe("done");
    expect(at(11, "pom.xml")).toBe("stuck");
  });
  test("Done: a later run is core's proven repair", () => {
    const w = new World();
    const red = w.merge("file", 200, { conclusion: "failure" });
    const green = w.run({ sha: HEAD }, 60);
    w.row("file").validation.unshift(green);
    const runs = w.facts.runs.data?.[repoOf("file")];
    if (!runs || !red) throw new Error("runs");
    expect(w.bar("file").state).toBe("failed");
    runs.mainRepair = {
      head: w.row("file").main,
      marker: T,
      mergeSha: red.sha,
      mergeRun: red.id,
      mergeAttempt: 1,
      run: green.id,
      attempt: 1,
      sha: green.sha,
    };
    const repo = `repos/${repoOf("file")}`;
    w.reads.runs.push(
      ...[mainRunsPath(repoOf("file")), `${repo}/commits/main?per_page=1`].map((path) => ({
        source: "github",
        object: `main-repair:${path}`,
        observedAt: w.ago(1),
        completeness: { kind: "complete" as const },
      })),
    );
    expect(w.bar("file").state).toBe("done");
  });

  test("one failed read does not hide a fork read 5 minutes ago", () => {
    const w = new World();
    w.pull("file");
    w.reads.github = w.reads.github.map((read) =>
      read.object === repoOf("file")
        ? { ...read, failure: "HTTP 502", retainedFrom: w.ago(5) }
        : read,
    );
    expect(w.bar("file").state).toBe("to-approve");
    w.reads.github = w.reads.github.map((read) =>
      read.failure ? { ...read, retainedFrom: w.ago(13) } : read,
    );
    expect(w.bar("file").state).toBe("not-read");
  });
});

describe("Slow and Waiting", () => {
  test.each([
    ["past twice its usual and 60 minutes", 70, 20, true],
    ["under 60 minutes", 59, 20, undefined],
    ["under twice its usual", 70, 40, undefined],
    ["no usual time", 70, undefined, undefined],
  ])("Slow: %s", (_name, ran, usual, slow) => {
    const w = new World();
    w.merge("storage", ran, { status: "in_progress" });
    const times = w.facts.rolloutPage?.usual?.[repoOf("storage")];
    if (times) {
      if (usual === undefined) delete times.main;
      else times.main = usual * 60_000;
    }
    const bar = w.bar("storage");
    expect([bar.state, bar.slow, bar.press?.label]).toEqual([
      "merging",
      slow,
      slow && "Open run ↗",
    ]);
  });

  test.each<[string, Setup, string]>([
    ["Failed", (w) => w.pull("storage", { checks: "failed" }), "waiting"],
    ["Stuck", (w) => w.sync("storage", 30), "waiting"],
    ["Blocked", (w) => w.pull("storage", { draft: true, checks: "running" }), "unsent"],
    ["Checking", (w) => w.pull("storage", { checks: "running" }), "unsent"],
    [
      "Failed on main, its checks passed",
      (w) => w.merge("storage", 60, { conclusion: "failure" }),
      "unsent",
    ],
  ])("search, unsent, after storage %s", (_name, setup, state) => {
    const w = new World();
    w.pull("indexer");
    setup(w);
    expect(w.bar("search").state).toBe(state);
  });

  test("Waiting: approved after one that failed on main, and says which", () => {
    const w = new World().done("indexer").approved("search");
    w.merge("storage", 60, { conclusion: "failure" });
    const bar = w.bar("search");
    expect([bar.state, bar.press?.label, bar.press?.off]).toEqual([
      "waiting",
      "Merge search after storage",
      true,
    ]);
    expect(bar.facts).toContainEqual({ label: "Waits for", text: "storage" });
  });
});

describe("the headline, first that holds", () => {
  const rows: [string, Setup, string, string[]?][] = [
    ["1 Done", (w) => w.done(...ALL), "Done"],
    [
      "1 Done with one taken out",
      (w) => {
        w.done(...but("file"));
        w.pull("file", { state: "CLOSED", closedAt: w.ago(9) });
      },
      "7 of 8 done",
    ],
    [
      "2 Not read: osdu-spi",
      (w) => {
        delete w.facts.rolloutPage;
      },
      "Not read",
    ],
    [
      "2 Not read: every fork that is not Done",
      (w) => {
        w.done(...but("file"));
        w.row("file").readAt = w.ago(20);
      },
      "Not read",
    ],
    [
      "3 one failed",
      (w) => {
        w.toApprove("legal");
        w.pull("storage", { checks: "failed" });
      },
      "storage failed",
      ["storage"],
    ],
    [
      "3 three failed",
      (w) => {
        for (const s of ["file", "legal", "schema"] as const) w.pull(s, { checks: "failed" });
      },
      "3 failed",
      ["legal"],
    ],
    [
      "4 Nightly sync",
      (w) => {
        w.toApprove("legal");
        w.now = new Date("2026-12-11T07:45:00Z");
        for (const s of ALL) w.row(s).readAt = w.ago(1);
        w.readAgo(1);
      },
      "Nightly sync",
    ],
    [
      "5 Approve, whatever else runs",
      (w) => {
        w.toApprove("legal", "file");
        w.merge("partition", 5);
        w.sync("schema", 30);
      },
      "Approve",
      ["legal", "file"],
    ],
    ["6 stuck", (w) => w.sync("file", 30), "file stuck", ["file"]],
    ["6 blocked", (w) => w.pull("file", { draft: true }), "file blocked", ["file"]],
    [
      "6 different",
      (w) => w.pull("file", { exact: { base: w.row("file").main, differs: ["x"] } }),
      "file different",
      ["file"],
    ],
    [
      "6 not read for 10 minutes",
      (w) => {
        w.row("file").readAt = w.ago(14);
      },
      "file not read",
      ["file"],
    ],
    [
      "6 not read for 2 minutes is not said",
      (w) => {
        delete w.facts.rolloutPage?.forks[repoOf("file")];
        if (w.facts.rolloutPage) w.facts.rolloutPage.failing = { [repoOf("file")]: w.ago(2) };
        w.sync("legal", 1);
      },
      "Checking",
    ],
    [
      "6 three need you",
      (w) => {
        w.sync("file", 30);
        w.sync("legal", 30);
        w.pull("schema", { draft: true });
      },
      "3 need you",
      ["legal"],
    ],
    [
      "7 slow",
      (w) => w.merge("storage", 90, { status: "in_progress" }),
      "storage slow",
      ["storage"],
    ],
    [
      "8 Merging before Checking",
      (w) => {
        w.merge("partition", 5);
        w.sync("file", 1);
      },
      "Merging",
    ],
    ["8 Checking", (w) => w.sync("file", 1), "Checking"],
    ["8 Checking: Auto has a move", (w) => w.auto(), "Checking"],
    ["8 Merging: Auto has a merge", (w) => w.auto().done("legal").approved("file"), "Merging"],
    ["9 Ready", () => {}, "Ready"],
    ["10 Merge", (w) => w.done("legal").approved("file"), "Merge"],
    ["10 Send", (w) => w.done("legal"), "Send"],
    [
      "11 Waiting: other work holds the places",
      (w) => {
        const busy = ["partition", "entitlements", "schema", "file", "storage"] as const;
        w.done(...busy);
        for (const s of busy) {
          const runs = w.facts.runs.data?.[repoOf(s)];
          if (runs) runs.cascade = [w.run({ status: "in_progress", name: "Cascade" }, 3)];
        }
      },
      "Waiting",
    ],
  ];
  test.each(rows)("%s", (_name, setup, text, selected = []) => {
    const w = new World();
    setup(w);
    const page = w.page();
    expect([page.headline.text, page.selected]).toEqual([text, selected]);
  });

  test("7 Environment held", () => {
    const w = new World().done("legal").approved("file");
    const stack = w.facts.lifecycle.data;
    if (!stack) throw new Error("lifecycle");
    const run = stack.refresh?.[0];
    if (!run) throw new Error("refresh");
    Object.assign(run, { status: "in_progress", createdAt: w.ago(5), updatedAt: w.ago(1) });
    delete run.conclusion;
    expect(w.page().headline.text).toBe("Environment held");
    expect(w.may("merge", "file")).toEqual({
      ok: false,
      why: "Merge when the environment is free",
    });
    expect(w.auto().moves()).toEqual([]);
  });
});

describe("the next move", () => {
  test("1 five places for Auto, and a press may take a sixth", () => {
    const w = new World().done("legal").auto();
    expect(w.moves()).toEqual([
      "send storage",
      "send partition",
      "send entitlements",
      "send schema",
      "send file",
    ]);
    for (const s of ["partition", "entitlements", "schema", "file"] as const) w.sync(s, 1);
    w.sync("storage", 1);
    w.pull("search", { checks: "none", headAt: w.ago(60) });
    expect(w.moves()).toEqual([]);
    const other = new World().done("legal");
    for (const s of ["partition", "entitlements", "schema", "storage", "indexer"] as const)
      other.sync(s, 1);
    expect(other.may("send", "file")).toEqual({ ok: true });
    other.sync("search", 1);
    expect(other.may("send", "file")).toEqual({ ok: false, why: "Send when a place is free" });
    expect(other.bar("file").press).toMatchObject({
      label: "Send file when a place is free",
      off: true,
    });
  });

  test("1 a merge holds its place for 10 minutes before main CI shows, a fork not read too", () => {
    const w = new World(3).done("legal").auto();
    w.merge("partition", 9);
    w.row("entitlements").readAt = w.ago(20);
    expect(w.moves()).toEqual(["send storage"]);
    const later = new World(3).done("legal").auto();
    later.merge("partition", 11);
    expect(later.moves()).toEqual(["send storage", "send entitlements", "send schema"]);
  });

  test("2 one of storage, indexer and search at a time, for a press too", () => {
    const w = new World().done("legal");
    w.sync("storage", 1);
    expect(w.may("send", "indexer")).toEqual({ ok: false, why: "Send after storage" });
    expect(w.auto().moves()).not.toContain("send indexer");
    const older = new World().done("legal");
    const runs = older.facts.runs.data?.[repoOf("storage")];
    if (runs) runs.main = [older.run({ status: "in_progress" }, 20)];
    expect(older.may("send", "indexer")).toEqual({ ok: false, why: "Send after storage" });
  });

  test("2 a merge whose main CI never started keeps the turn, Stuck or not", () => {
    const w = new World().done("legal");
    w.merge("storage", 40);
    expect(w.bar("storage").state).toBe("stuck");
    expect(w.may("send", "indexer")).toEqual({ ok: false, why: "Send after storage" });
  });

  test("3 search syncs once their checks passed, merges once they are Done, and does not wait for one taken out", () => {
    const w = new World().done("legal").toApprove("storage");
    expect(w.may("send", "search")).toEqual({ ok: false, why: "Send after indexer" });
    w.pull("indexer");
    expect(w.may("send", "search")).toEqual({ ok: true });
    const m = new World().done("storage").approved("search").toApprove("indexer");
    expect(m.may("merge", "search")).toEqual({ ok: false, why: "Merge after indexer" });
    const out = new World().done("storage").approved("search");
    out.pull("indexer", { state: "CLOSED", closedAt: out.ago(9) });
    expect(out.may("merge", "search")).toMatchObject({ ok: true });
  });

  test("4 nothing goes from 30 minutes before the nightly sync until every scheduled run ended, or 60 minutes after", () => {
    const at = (time: string, runs?: "ended" | "running") => {
      const w = new World().toApprove("legal").auto();
      w.now = new Date(time);
      w.readAgo(1);
      for (const s of ALL) {
        w.row(s).readAt = w.ago(1);
        if (runs)
          w.sync(s, 10, {
            event: "schedule",
            ...(runs === "running" && s === "file" ? { status: "in_progress" } : {}),
          });
      }
      return w.may("approve", "legal", { head: w.row("legal").pulls[0]?.headSha }).ok;
    };
    expect([
      at("2026-12-11T07:29:00Z"),
      at("2026-12-11T07:31:00Z"),
      at("2026-12-11T08:15:00Z"),
      at("2026-12-11T08:15:00Z", "running"),
      at("2026-12-11T08:15:00Z", "ended"),
      at("2026-12-11T09:01:00Z"),
    ]).toEqual([true, false, false, false, true, true]);
  });

  test("5 and 1: a merge proved not to deploy skips the places and a held environment", () => {
    const w = new World().done("legal").approved("file");
    for (const s of [
      "partition",
      "entitlements",
      "schema",
      "storage",
      "indexer",
      "search",
    ] as const)
      w.sync(s, 1);
    expect(w.may("merge", "file")).toEqual({ ok: false, why: "Merge when a place is free" });
    const template = w.facts.template.data;
    const proof = template?.proofs?.[`${repoOf("file")}#904`];
    if (!template || !proof) throw new Error("proof");
    proof.delta = [{ path: "docs/a.md", status: "modified", before: "a", after: "b" }];
    const rules = {
      pushIgnore: ["docs/**"],
      configRegex: "^docs/",
      never: [".github/"],
      legal: ["LICENSE"],
      pushBorrowsConfigOnly: false,
    };
    template.borrow = {
      ...template.borrow,
      [repoOf("file")]: { forkHead: w.row("file").main, main: { rules, read: "rules" } },
    } as never;
    w.reads.template.push({
      source: "Azure/osdu-spi",
      object: "rules",
      observedAt: w.ago(1),
      completeness: { kind: "complete" },
    });
    expect(w.may("merge", "file")).toMatchObject({ ok: true });
  });

  test("6 nothing goes while osdu-spi has moved, or rollout.json is not read", () => {
    const w = new World().done("legal").auto();
    if (w.facts.rolloutPage) w.facts.rolloutPage.templateMain = HEAD;
    expect([w.moves(), w.may("send", "file").ok]).toEqual([[], false]);
    const order = new World().done("legal").auto();
    order.reads.fleet = [];
    expect([order.moves(), order.may("send", "file").ok]).toEqual([[], false]);
  });

  test("7 the first alone, the slow ones last, until one has passed", () => {
    const w = new World().auto();
    expect(w.moves()).toEqual(["send partition"]);
    w.sync("partition", 1);
    expect(w.moves()).toEqual([]);
    const m = new World().auto().approved("storage", "file", "legal");
    expect(m.moves().filter((move) => move.startsWith("merge"))).toEqual(["merge legal"]);
    m.merge("legal", 5);
    expect(m.moves().filter((move) => move.startsWith("merge"))).toEqual([]);
  });

  test("8 two reds in a row stop Auto until it is pressed or a later run passes", () => {
    const w = new World().done("legal").auto();
    w.pull("file", { checks: "failed" });
    expect(w.page().auto).toEqual({ on: true });
    w.pull("schema", { checks: "failed" });
    expect([w.page().auto, w.moves()]).toEqual([{ on: true, stopped: true }, []]);
    expect(w.bar("partition").press).toMatchObject({ label: "Send partition" });
    w.auto(1);
    expect(w.page().auto).toEqual({ on: true });
    w.auto();
    w.merge("partition", 30, {}, 10);
    expect(w.page().auto).toEqual({ on: true });
  });

  test("8 a re-run still going counts as the red it replaces", () => {
    const w = new World().done("legal").auto();
    w.pull("file", { checks: "failed" });
    w.pull("schema", { checks: "failed" });
    const run = w.row("schema").validation[0];
    Object.assign(run ?? {}, {
      status: "in_progress",
      conclusion: undefined,
      attempt: 2,
      startedAt: w.ago(2),
    });
    expect(w.page().auto.stopped).toBe(true);
  });

  test("merges go before syncs, a slow one first when its turn is free, then rollout order", () => {
    const w = new World().done("legal").approved("file", "storage", "partition").auto();
    expect(w.moves()).toEqual([
      "merge storage",
      "merge partition",
      "merge file",
      "send entitlements",
      "send schema",
    ]);
  });

  test("Auto never sends a fork that failed, is stuck, blocked, different or taken out, and is off for another commit", () => {
    const w = new World().done("legal").auto();
    w.pull("partition", { checks: "failed" });
    w.sync("entitlements", 30);
    w.pull("schema", { draft: true });
    w.pull("file", { exact: { base: w.row("file").main, differs: ["x"] } });
    w.pull("storage", { state: "CLOSED", closedAt: w.ago(9) });
    expect(w.moves()).toEqual(["send indexer"]);
    w.held = { ...w.held, auto: { target: HEAD, since: w.ago(60) } };
    expect([w.moves(), w.page().auto.on]).toEqual([[], false]);
  });

  test("Auto merges an approved Different pull request, and offers no press on what it will merge", () => {
    const w = new World().done("legal").auto();
    w.pull("file", { approved: true, exact: { base: w.row("file").main, differs: ["x"] } });
    expect(w.moves()[0]).toBe("merge file");
    expect(w.bar("file").press).toBeUndefined();
  });

  test("no merge goes while GitHub is working out whether it can", () => {
    const w = new World().done("legal").auto();
    w.pull("file", { approved: true, mergeState: "UNKNOWN", unknownSince: w.ago(1) });
    expect(w.bar("file").state).toBe("approved");
    expect(w.moves()).not.toContain("merge file");
    expect(w.may("merge", "file").ok).toBe(false);
  });
});

describe("a press is held to what it was drawn from", () => {
  test("a sync drawn from no run is refused once one has shown", () => {
    const w = new World().done("legal");
    const on = w.bar("file").press?.on;
    expect(w.may("send", "file", on)).toEqual({ ok: true });
    w.sync("file", 2, { conclusion: "failure" });
    expect(w.may("send", "file", on)).toMatchObject({ ok: false });
    expect(w.may("send", "file", w.bar("file").press?.on)).toEqual({ ok: true });
  });

  test("a sync sent again on a pull request is held to its newest run too", () => {
    const w = new World().done("legal");
    w.sync("file", 90);
    w.pull("file", { mergeState: "DIRTY" });
    const on = w.bar("file").press?.on;
    expect(w.may("send", "file", on)).toEqual({ ok: true, head: on?.head, number: 904 });
    w.sync("file", 2);
    expect(w.may("send", "file", on)).toMatchObject({ ok: false });
  });

  test("a pull request press answers with its number and head, and refuses another head", () => {
    const w = new World().done("legal").toApprove("file");
    const on = w.bar("file").press?.on;
    const head = w.row("file").pulls[0]?.headSha;
    expect(w.may("approve", "file", on)).toEqual({ ok: true, head, number: 904 });
    expect(w.may("approve", "file", { head: HEAD })).toEqual({
      ok: false,
      why: "file changed since the button was drawn",
    });
    expect(w.may("merge", "file", on)).toEqual({ ok: false, why: "file is to approve now" });
  });

  test("a re-run answers with its run, and refuses another attempt", () => {
    const w = new World();
    const run = w.merge("file", 60, { conclusion: "failure" });
    expect(w.may("rerun", "file", w.bar("file").press?.on)).toEqual({ ok: true, run: run?.id });
    expect(w.may("rerun", "file", { run: { id: run?.id ?? 0, attempt: 2 } }).ok).toBe(false);
  });
});

describe("a send on disk", () => {
  const left = (w: World) => w.kept().length;
  const rows: [string, (w: World) => void, number][] = [
    [
      "a sync stays until a read begun after it",
      (w) => {
        w.sent("file", "send", 5);
        w.sync("file", 4);
      },
      1,
    ],
    [
      "a sync goes when its run shows",
      (w) => {
        w.sent("file", "send", 5);
        w.sync("file", 4);
        w.row("file").readAt = w.ago(1);
      },
      0,
    ],
    [
      "a sync stays when a read shows only an older run",
      (w) => {
        w.sync("file", 60);
        w.sent("file", "send", 5);
        w.row("file").readAt = w.ago(1);
      },
      1,
    ],
    [
      "a merge goes when it shows",
      (w) => {
        w.merge("file", 4);
        w.sent("file", "merge", 5, { head: w.row("file").pulls[0]?.headSha });
        w.row("file").readAt = w.ago(1);
      },
      0,
    ],
    [
      "a merge goes when the head moved",
      (w) => {
        w.pull("file");
        w.sent("file", "merge", 5, { head: HEAD });
        w.row("file").readAt = w.ago(1);
      },
      0,
    ],
    [
      "a merge stays while its pull request is open at that head",
      (w) => {
        const p = w.pull("file");
        w.sent("file", "merge", 5, { head: p.headSha });
        w.row("file").readAt = w.ago(1);
      },
      1,
    ],
    [
      "a re-run goes at a higher attempt",
      (w) => {
        const r = w.merge("file", 60, { attempt: 2, status: "in_progress" });
        w.sent("file", "rerun", 5, { run: { id: r?.id ?? 0, attempt: 1 } });
        w.row("file").readAt = w.ago(1);
      },
      0,
    ],
    [
      "a re-run stays at the same attempt",
      (w) => {
        const r = w.merge("file", 60, { conclusion: "failure" });
        w.sent("file", "rerun", 5, { run: { id: r?.id ?? 0, attempt: 1 } });
        w.row("file").readAt = w.ago(1);
      },
      1,
    ],
    [
      "one for an older commit stays while it could still show",
      (w) => {
        w.sent("file", "send", 9, { target: HEAD });
        w.row("file").readAt = w.ago(1);
      },
      1,
    ],
    [
      "one for an older commit goes when its run shows, begun before this commit landed",
      (w) => {
        w.sent("file", "send", 5, { target: HEAD });
        w.row("file").readAt = w.ago(1);
        w.swept("file", "template", w.syncRun({}, 4));
      },
      0,
    ],
    [
      "one for an older commit goes after 10 minutes",
      (w) => {
        w.sent("file", "send", 11, { target: HEAD });
        w.row("file").readAt = w.ago(1);
      },
      0,
    ],
    [
      "a refused one for an older commit goes",
      (w) => {
        w.sent("file", "send", 5, { target: HEAD, refused: "No" });
        w.row("file").readAt = w.ago(1);
      },
      0,
    ],
    [
      "a sync sent again stays while only the failure it was drawn from shows",
      (w) => {
        const run = w.sync("file", 5, { conclusion: "failure" }, 0);
        w.sent("file", "send", 4.5, { run: { id: run.id, attempt: 1 } });
        w.row("file").readAt = w.ago(1);
      },
      1,
    ],
    [
      "a sync sent again goes when another run shows",
      (w) => {
        const run = w.sync("file", 5, { conclusion: "failure" }, 0);
        w.sent("file", "send", 4.5, { run: { id: run.id, attempt: 1 } });
        w.sync("file", 4, { status: "in_progress" });
        w.row("file").readAt = w.ago(1);
      },
      0,
    ],
  ];
  test.each(rows)("%s", (_name, setup, count) => {
    const w = new World();
    setup(w);
    expect(left(w)).toBe(count);
  });
});

describe("the time bar and Activity", () => {
  test("Finish waits for a person, is exact with only machine work left, and is the real time when Done", () => {
    const w = new World()
      .auto()
      .done(...but("file", "storage"))
      .approved("file", "storage");
    w.sync("file", 90);
    expect(w.page().time).toEqual({ start: w.ago(90), finish: w.ago(-20), kind: "exact" });
    w.row("storage").pulls = [];
    w.pull("storage");
    expect(w.page().time.kind).toBe("after");
    const done = new World().done(...ALL);
    expect(done.page().time).toEqual({ finish: done.ago(180), kind: "done" });
  });

  test("Finish counts the slow ones one after another", () => {
    const w = new World()
      .auto()
      .done(...but("storage", "indexer", "search"))
      .approved("storage", "indexer", "search");
    expect(w.page().time.finish).toBe(w.ago(-60));
  });

  test.each<[string, Setup]>([
    [
      "Auto off and nothing running",
      (w) => {
        w.held = { sends: [] };
      },
    ],
    [
      "something Slow",
      (w) => {
        w.merge("partition", 90, { status: "in_progress" });
      },
    ],
    [
      "a usual time missing",
      (w) => {
        delete w.facts.rolloutPage?.usual;
      },
    ],
  ])("no Finish: %s", (_name, setup) => {
    const w = new World().auto().done("legal").approved("file");
    setup(w);
    expect(w.page().time.finish).toBeUndefined();
  });

  test("Activity is newest first, one line for one person within 2 minutes, and CI has no name", () => {
    const w = new World();
    w.sync("file", 62);
    w.sync("legal", 61);
    w.sync("schema", 40, { event: "schedule" });
    w.pull("file");
    w.pull("legal", { checks: "failed" });
    expect(w.page().activity).toEqual(
      [
        { at: w.ago(40), kind: "Failed", services: ["legal"] },
        { at: w.ago(40), kind: "Sent", services: ["schema"], by: "nightly" },
        { at: w.ago(40), kind: "Ready", services: ["file"] },
        { at: w.ago(61), kind: "Sent", services: ["legal", "file"], by: "octocat" },
      ]
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
        .map((line) => expect.objectContaining(line)),
    );
  });

  test("a fork whose commit it already has takes no part, and search is drawn after what it waits for", () => {
    const w = new World();
    const fact = w.fact("schema");
    fact.marker = T;
    const page = w.page();
    expect(page.bars.map((bar) => bar.service)).toEqual([
      "partition",
      "entitlements",
      "legal",
      "file",
      "storage",
      "indexer",
      "search",
    ]);
    expect([page.total, page.done, page.ready]).toEqual([7, 0, true]);
    expect(page.next).toMatchObject({
      service: "partition",
      press: { verb: "send", label: "Send partition" },
    });
  });
});

describe("what is not proved holds", () => {
  const approve = (w: World) =>
    w.may("approve", "legal", { head: w.row("legal").pulls[0]?.headSha });

  test("no approval or merge once osdu-spi has moved, though an approval waits for no lane", () => {
    const w = new World().toApprove("legal").approved("file").done("schema");
    delete w.facts.runs.data;
    expect(approve(w).ok).toBe(true);
    const moved = new World().toApprove("legal").approved("file").done("schema");
    expect([approve(moved).ok, moved.may("merge", "file").ok]).toEqual([true, true]);
    if (moved.facts.rolloutPage) moved.facts.rolloutPage.templateMain = HEAD;
    expect([approve(moved).ok, moved.may("merge", "file").ok]).toEqual([false, false]);
    expect(moved.page()).toMatchObject({ headline: { text: "Not read" } });
    expect(moved.page().approve).toBeUndefined();
    delete moved.facts.rolloutPage?.templateMain;
    expect(approve(moved).ok).toBe(false);
  });

  test.each<[string, (w: World) => void]>([
    [
      "the page's main",
      (w) => {
        for (const s of ["legal", "file"] as const) Object.assign(w.row(s), { main: HEAD });
      },
    ],
    [
      "the sweep's main",
      (w) => {
        for (const s of ["legal", "file"] as const) w.fact(s).head = { sha: HEAD, at: w.ago(1) };
      },
    ],
  ])("no approval or merge when %s moved between the reads", (_name, move) => {
    const w = new World().toApprove("legal").approved("file").done("schema");
    move(w);
    expect([approve(w).ok, w.may("merge", "file").ok]).toEqual([false, false]);
    expect(w.moves()).not.toContain("merge file");
  });

  test("a pull request from another repository is Blocked", () => {
    const w = new World().toApprove("legal");
    const pr = w.fact("legal").prs[0];
    if (pr) pr.headRepo = "someone/osdu-spi-legal";
    expect(w.bar("legal").state).toBe("blocked");
  });

  test("a fork whose last read failed keeps its bar, takes no press, and holds its place and its slow turn", () => {
    const w = new World().done("legal").toApprove("storage").approved("indexer").auto();
    expect(w.moves()).toContain("merge indexer");
    if (w.facts.rolloutPage) w.facts.rolloutPage.failing = { [repoOf("storage")]: w.ago(1) };
    expect(w.bar("storage")).toMatchObject({ state: "to-approve", press: { off: true } });
    expect(w.may("approve", "storage").ok).toBe(false);
    expect(w.moves()).not.toContain("merge indexer");
    expect(w.may("merge", "indexer")).toEqual({ ok: false, why: "Merge after storage" });
  });

  test.each(["pathRead", "treeRead", "absent"] as const)(
    "a fork with no run is Not read when what it would take is not: %s",
    (part) => {
      const w = new World().done("legal").auto();
      const syncs = w.facts.template.data?.syncs;
      const sync = syncs?.[repoOf("file")];
      if (!syncs || !sync) throw new Error("sync");
      if (part === "absent") delete syncs[repoOf("file")];
      else sync[part] = "cut";
      expect(w.bar("file").state).toBe("not-read");
      expect(w.moves()).not.toContain("send file");
      w.sync("file", 2, { status: "in_progress" });
      expect(w.bar("file").state).toBe("checking");
    },
  );

  test("Validation still running on a closed pull request, or on an unrelated one, holds the place and the turn", () => {
    for (const run of [{}, { branch: "feature", sha: HEAD }]) {
      const w = new World().done("legal").approved("indexer").auto();
      const pull = w.pull("storage", { state: "CLOSED", closedAt: w.ago(3) });
      expect(w.moves()).toContain("merge indexer");
      w.row("storage").validation.unshift(
        w.run(
          {
            event: "pull_request",
            status: "in_progress",
            branch: pull.branch,
            sha: pull.headSha,
            ...run,
          },
          5,
        ),
      );
      expect(w.bar("storage").state).toBe("taken-out");
      expect(w.moves()).not.toContain("merge indexer");
    }
  });

  test("after the commit moved on: an unseen send keeps the turn", () => {
    const w = new World().done("legal").approved("indexer").auto();
    w.sent("storage", "send", 2, { target: HEAD });
    w.row("storage").readAt = w.ago(1);
    expect(w.bar("storage").state).toBe("checking");
    expect(w.moves()).not.toContain("merge indexer");
    expect(w.moves()).not.toContain("send storage");
  });

  test("after the commit moved on: a merge whose main CI has not shown keeps the turn until a later run ends", () => {
    const w = new World().done("legal").approved("indexer").auto();
    w.fact("storage").pastPrs = [
      {
        ...w.fact("legal").pastPrs?.[0],
        mergedAt: w.ago(600),
        updatedAt: w.ago(600),
        mergeSha: HEAD,
        templateCommit: "b".repeat(40),
      } as never,
    ];
    w.swept("storage", "main", w.run({ sha: "c".repeat(40) }, 700));
    expect(w.moves()).not.toContain("merge indexer");
    w.swept("storage", "main", w.run({ sha: "d".repeat(40), status: "in_progress" }, 60));
    expect(w.moves()).not.toContain("merge indexer");
    w.swept("storage", "main", w.run({ sha: "d".repeat(40) }, 60));
    const main = w.facts.runs.data?.[repoOf("storage")]?.main;
    main?.splice(0, main.length, ...main.filter((run) => run.status === "completed"));
    expect(w.moves()).toContain("merge indexer");
  });

  test("after the commit moved on: an older sync still running stops another", () => {
    const w = new World().done("legal").auto();
    w.swept("storage", "template", w.syncRun({ status: "in_progress" }, 500));
    expect(w.bar("storage").state).toBe("checking");
    expect(w.moves()).not.toContain("send storage");
    expect(w.may("send", "storage").ok).toBe(false);
    w.sync("file", 2, { status: "in_progress" });
    delete w.facts.runs.data;
    expect(w.bar("file").state).toBe("checking");
  });

  test.each([
    ["running", { status: "in_progress", conclusion: undefined }, "merging"],
    ["red", { conclusion: "failure" }, "failed"],
  ] as const)(
    "the newest attempt of a run wins, whichever read brought it: %s",
    (_name, over, state) => {
      const w = new World().done("legal", "storage").approved("indexer").auto();
      const run = w.row("storage").validation[0];
      if (!run) throw new Error("run");
      expect([w.bar("storage").state, w.moves()[0]]).toEqual(["done", "merge indexer"]);
      w.swept("storage", "main", { ...run, attempt: 2, ...over } as never);
      expect(w.bar("storage").state).toBe(state);
      run.attempt = 3;
      expect(w.bar("storage").state).toBe("done");
    },
  );

  test("two reds: an older commit's results do not count", () => {
    const w = new World().done("legal").auto();
    w.pull("file", { checks: "failed" });
    w.pull("schema", { checks: "failed" });
    w.pull("partition", {
      marker: w.fact("entitlements").marker,
      branch: "template-sync/20261201",
      headSha: HEAD,
      checks: "none",
    });
    w.row("partition").validation.unshift(
      w.run({ event: "pull_request", branch: "template-sync/20261201", sha: HEAD }, 20),
    );
    expect(w.page().auto.stopped).toBe(true);
  });

  test("two reds: a run going when Auto was turned on, red, then run again, still counts", () => {
    const w = new World().done("legal");
    for (const s of ["file", "schema"] as const) w.pull(s, { checks: "failed" });
    w.auto(50);
    expect(w.page().auto.stopped).toBe(true);
    Object.assign(w.row("schema").validation[0] ?? {}, {
      status: "in_progress",
      conclusion: undefined,
      attempt: 2,
      startedAt: w.ago(2),
    });
    expect(w.page().auto.stopped).toBe(true);
  });

  test("two reds: a failed sync run again still counts", () => {
    const w = new World().done("legal").auto();
    w.sync("file", 30, { conclusion: "failure" });
    const run = w.sync("schema", 20, { conclusion: "failure" });
    expect(w.page().auto.stopped).toBe(true);
    Object.assign(run, {
      status: "in_progress",
      conclusion: undefined,
      attempt: 2,
      startedAt: w.ago(2),
    });
    expect(w.page().auto.stopped).toBe(true);
  });

  test.each<[string, Setup, boolean]>([
    ["an open conversation", (w) => w.pull("storage", { openThreads: 1 }), true],
    ["a conflict", (w) => w.pull("storage", { mergeState: "DIRTY" }), true],
    ["another red check", (w) => w.pull("storage", { other: { conclusion: "FAILURE" } }), false],
    [
      "a conversation and a required check that never ran",
      (w) => {
        w.pull("storage", { openThreads: 1 });
        const proof = w.facts.template.data?.proofs?.[`${repoOf("storage")}#905`];
        if (proof?.checks) proof.checks.runs = [];
      },
      false,
    ],
  ])(
    "search syncs after storage is Blocked for %s: only when its checks passed",
    (_name, setup, sent) => {
      const w = new World().done("legal", "indexer").auto();
      setup(w);
      expect(w.bar("storage").state).toBe("blocked");
      expect(w.moves().includes("send search")).toBe(sent);
    },
  );

  test.each<[string, Setup]>([
    [
      "nobody is Done, so the first merge goes alone",
      (w) => {
        w.approved("partition", "schema", "file");
        for (const s of ["entitlements", "legal", "storage", "indexer", "search"] as const)
          w.pull(s, { state: "CLOSED", closedAt: w.ago(90) });
      },
    ],
    [
      "another change holds a place",
      (w) => {
        w.done(...ALL.filter((s) => s !== "file")).approved("file");
        w.row("legal").validation.unshift(
          w.run({ event: "pull_request", status: "in_progress", branch: "feature", sha: HEAD }, 5),
        );
      },
    ],
  ])("Finish is a time after which, when %s", (_name, setup) => {
    const w = new World().auto();
    setup(w);
    expect(w.page().time.kind).toBe("after");
  });

  test("Activity shows only pull requests for the commit", () => {
    const w = new World();
    w.pull("file", { marker: w.fact("legal").marker });
    expect(w.page().activity).toEqual([]);
  });
});

describe("what settles a send, and what it holds until then", () => {
  type Line = Partial<RolloutSend> & Pick<RolloutSend, "verb">;
  const id = (run: RolloutRun | undefined) => ({ run: { id: run?.id ?? 0, attempt: 1 } });
  const lines: Record<string, (w: World) => Line> = {
    Send: () => ({ verb: "send" }),
    "Send again, a failed sync": (w) => ({
      verb: "send",
      ...id(w.sync("storage", 30, { conclusion: "failure" })),
    }),
    "Send again, a pull request": (w) => {
      const run = w.sync("storage", 90);
      return { verb: "send", head: w.pull("storage", { mergeState: "DIRTY" }).headSha, ...id(run) };
    },
    Merge: (w) => ({ verb: "merge", head: w.pull("storage", { approved: true }).headSha }),
    "Re-run, a sync": (w) => ({
      verb: "rerun",
      ...id(w.sync("storage", 30, { conclusion: "failure" })),
    }),
    "Re-run, checks": (w) => {
      const { headSha: head } = w.pull("storage", { checks: "failed" });
      return { verb: "rerun", head, ...id(w.row("storage").validation[0]) };
    },
    "Re-run, main CI": (w) => ({
      verb: "rerun",
      ...id(w.merge("storage", 60, { conclusion: "failure" })),
    }),
  };
  const drop = (w: World) => {
    w.row("storage").pulls = [];
    Object.assign(w.fact("storage"), { prs: [], openPrs: 0 });
  };
  const land = (w: World, run: Partial<RolloutRun>, took?: number) => {
    drop(w);
    w.merge("storage", 4, run, took);
  };
  const mainMoves = (w: World) => {
    w.row("storage").main = HEAD;
    w.fact("storage").head = { sha: HEAD, at: w.ago(4) };
  };
  const outcomes: Record<string, (w: World, line: Line) => void> = {
    shown: (w, line) => {
      if (line.verb === "send") w.sync("storage", 4, { status: "in_progress" });
      else if (line.verb === "merge") land(w, { status: "in_progress" });
      else {
        const { sync, validation } = w.row("storage");
        const run = [...sync, ...validation].find((one) => one.id === line.run?.id);
        Object.assign(run ?? {}, {
          status: "in_progress",
          conclusion: undefined,
          attempt: 2,
          startedAt: w.ago(4),
        });
      }
    },
    "never shown": () => {},
    "pull request closed": (w) => {
      drop(w);
      w.pull("storage", { state: "CLOSED", closedAt: w.ago(4) });
    },
    "merged by hand": (w) => {
      if (w.row("storage").pulls.some((pull) => pull.mergedAt)) {
        mainMoves(w);
        w.row("storage").validation.unshift(w.run({ sha: HEAD }, 4, 2));
      } else land(w, {}, 2);
    },
    "new head": (w) => {
      if (w.row("storage").pulls.some((pull) => pull.mergedAt)) return mainMoves(w);
      drop(w);
      w.pull("storage", { headSha: HEAD });
    },
    "newer template commit": (_w, line) => {
      line.target = HEAD;
    },
  };
  // Lines left, storage's bar, and whether indexer may take the slow turn: 5 minutes on, 11 minutes on, refused.
  const table: Record<string, Record<string, [string, string, string]>> = {
    Send: {
      "never shown": ["1 checking held", "1 stuck free", "1 stuck free"],
      "pull request closed": ["1 checking held", "0 taken-out free", "0 taken-out free"],
      "merged by hand": ["1 checking held", "0 done free", "0 done free"],
      "new head": ["1 checking held", "0 to-approve free", "0 to-approve free"],
      "newer template commit": ["1 checking held", "0 unsent free", "0 unsent free"],
    },
    "Send again, a failed sync": {
      "never shown": ["1 checking held", "1 stuck free", "1 stuck free"],
      "pull request closed": ["1 checking held", "0 taken-out free", "0 taken-out free"],
      "merged by hand": ["1 checking held", "0 done free", "0 done free"],
      "new head": ["1 checking held", "0 to-approve free", "0 to-approve free"],
      "newer template commit": ["1 checking held", "0 failed free", "0 failed free"],
    },
    "Send again, a pull request": {
      "never shown": ["1 checking held", "1 stuck free", "1 stuck free"],
      "pull request closed": ["0 taken-out free", "0 taken-out free", "0 taken-out free"],
      "merged by hand": ["0 done free", "0 done free", "0 done free"],
      "new head": ["0 to-approve free", "0 to-approve free", "0 to-approve free"],
      "newer template commit": ["1 checking held", "0 blocked free", "0 blocked free"],
    },
    Merge: {
      "never shown": ["1 merging held", "1 stuck free", "1 stuck free"],
      "pull request closed": ["0 taken-out free", "0 taken-out free", "0 taken-out free"],
      "merged by hand": ["0 done free", "0 done free", "0 done free"],
      "new head": ["0 to-approve free", "0 to-approve free", "0 to-approve free"],
      "newer template commit": ["1 merging held", "0 approved free", "0 approved free"],
    },
    // No press re-runs a sync, so a spent one leaves the bar its own Send again.
    "Re-run, a sync": {
      "never shown": ["1 checking held", "0 failed free", "0 failed free"],
      "pull request closed": ["1 checking held", "0 taken-out free", "0 taken-out free"],
      "merged by hand": ["1 checking held", "0 done free", "0 done free"],
      "new head": ["1 checking held", "0 to-approve free", "0 to-approve free"],
      "newer template commit": ["1 checking held", "0 failed free", "0 failed free"],
    },
    "Re-run, checks": {
      "never shown": ["1 checking held", "1 stuck free", "1 stuck free"],
      "pull request closed": ["0 taken-out free", "0 taken-out free", "0 taken-out free"],
      "merged by hand": ["0 done free", "0 done free", "0 done free"],
      "new head": ["0 to-approve free", "0 to-approve free", "0 to-approve free"],
      "newer template commit": ["1 checking held", "0 failed free", "0 failed free"],
    },
    // Its pull request has merged: by hand means a later change on main, a new head one that starts no run.
    "Re-run, main CI": {
      "never shown": ["1 merging held", "1 stuck free", "1 stuck free"],
      "merged by hand": ["0 failed free", "0 failed free", "0 failed free"],
      "new head": ["1 merging held", "0 failed free", "0 failed free"],
      "newer template commit": ["1 merging held", "0 failed free", "0 failed free"],
    },
  };
  const cell = (kind: string, outcome: string, minutes: number, refused?: string) => {
    const w = new World().done("legal").approved("indexer");
    const line = lines[kind]?.(w) ?? { verb: "send" };
    outcomes[outcome]?.(w, line);
    w.sent("storage", line.verb, minutes, { ...line, ...(refused ? { refused } : {}) });
    w.row("storage").readAt = w.ago(0.5);
    const left = w.kept().length;
    const bar = w.bar("storage");
    if (bar.state === "stuck") expect(bar.press).toMatchObject({ verb: line.verb });
    return `${left} ${bar.state} ${w.may("merge", "indexer").ok ? "free" : "held"}`;
  };
  test.each(
    Object.entries(table).flatMap(([kind, row]) =>
      Object.entries(row).map(([outcome, says]) => [kind, outcome, says] as const),
    ),
  )("%s: %s", (kind, outcome, says) => {
    expect([cell(kind, outcome, 5), cell(kind, outcome, 11), cell(kind, outcome, 5, "No")]).toEqual(
      says,
    );
  });
  test.each(Object.keys(lines))("%s: shown", (kind) => {
    const state = kind === "Merge" || kind === "Re-run, main CI" ? "merging" : "checking";
    expect(cell(kind, "shown", 5)).toBe(`0 ${state} held`);
  });

  test("a failure older than the one sent again does not settle it", () => {
    const w = new World().done("legal").approved("indexer").auto();
    w.sync("storage", 57 / 60, { conclusion: "failure" }, 0.1);
    const run = w.sync("storage", 33 / 60, { conclusion: "failure" }, 0.1);
    w.sent("storage", "send", 12 / 60, id(run));
    w.row("storage").readAt = w.ago(0.1);
    expect(w.kept()).toHaveLength(1);
    expect(w.bar("storage").state).toBe("checking");
    expect(w.moves()).not.toContain("merge indexer");
    w.sync("storage", 11 / 60, { status: "in_progress" });
    expect(w.kept()).toEqual([]);
  });

  test("GitHub's clock may run a minute behind, and no more", () => {
    const left = (minutes: number, bound: boolean) => {
      const w = new World();
      const run = bound ? w.sync("storage", 30, { conclusion: "failure" }) : undefined;
      w.sync("storage", minutes);
      w.sent("storage", "send", 5, run ? id(run) : {});
      w.row("storage").readAt = w.ago(1);
      return w.kept().length;
    };
    expect([left(5.5, false), left(5.5, true)]).toEqual([0, 0]);
    expect([left(7, false), left(7, true)]).toEqual([1, 1]);
  });

  test("a sync from before the commit does not settle a first send", () => {
    const w = new World();
    w.sent("storage", "send", 0.2);
    w.swept("storage", "template", w.syncRun({}, 0.8, 0.5));
    w.row("storage").readAt = w.ago(0.1);
    expect(w.kept()).toHaveLength(1);
  });

  test("another event's run at the same head does not settle a re-run", () => {
    const w = new World();
    const { headSha: head, branch } = w.pull("storage", { checks: "none" });
    const red = w.run(
      { event: "pull_request", sha: head, branch, conclusion: "failure" },
      0.9,
      0.1,
    );
    const other = w.run({ event: "workflow_dispatch", sha: head, branch }, 0.7, 0.1);
    w.row("storage").validation.unshift(other, red);
    w.sent("storage", "rerun", 0.2, { head, ...id(red) });
    w.row("storage").readAt = w.ago(0.1);
    expect(w.kept()).toHaveLength(1);
  });

  test.each([
    ["refused", 5, "No"],
    ["not shown after 10 minutes", 11, undefined],
  ])(
    "Send again %s goes once the checks it was for have passed, and Auto merges",
    (_how, minutes, refused) => {
      const w = new World().done("legal").approved("indexer").auto();
      const run = w.sync("storage", 90);
      const { headSha: head } = w.pull("storage", { checks: "none" });
      w.sent("storage", "send", minutes, { head, ...id(run), ...(refused ? { refused } : {}) });
      w.row("storage").readAt = w.ago(0.5);
      expect([w.kept().length, w.bar("storage").state]).toEqual([1, "stuck"]);
      expect(w.moves()).toContain("merge indexer");
      w.row("storage").pulls = [];
      w.pull("storage", { approved: true });
      expect([w.kept(), w.bar("storage").state]).toEqual([[], "approved"]);
      expect(w.moves()).toContain("merge storage");
    },
  );

  test("a refused press is kept while its fork is Not read, and Auto does not repeat it after", () => {
    const w = new World().done("legal").auto();
    const { headSha: head } = w.pull("storage", { approved: true });
    w.sent("storage", "merge", 5, { head, refused: "No" });
    const read = w.row("storage");
    read.readAt = w.ago(13);
    expect([w.kept().length, w.bar("storage").state]).toEqual([1, "not-read"]);
    read.readAt = w.ago(0.5);
    expect([w.kept().length, w.bar("storage").state]).toEqual([1, "stuck"]);
    expect(w.moves()).not.toContain("merge storage");
  });

  test("a refused first send goes once the bar offers to send another run again", () => {
    const w = new World();
    w.sync("storage", 8, { conclusion: "failure" });
    w.sent("storage", "send", 5, { refused: "No" });
    w.row("storage").readAt = w.ago(0.5);
    expect([w.kept(), w.bar("storage").state]).toEqual([[], "failed"]);
  });

  test("a send not shown yet is kept under Not read, and on a fork with no bar", () => {
    const w = new World();
    w.sent("storage", "send", 5);
    w.row("storage").readAt = w.ago(13);
    expect([w.kept().length, w.bar("storage").state]).toEqual([1, "not-read"]);
    w.fact("schema").marker = T;
    w.sent("schema", "send", 5);
    expect(w.kept()).toHaveLength(1);
    w.sent("schema", "send", 11);
    expect(w.kept()).toHaveLength(1);
    w.sent("schema", "send", 11, { target: HEAD });
    expect(w.kept()).toEqual([]);
  });

  // What stands in the merge's way for a time, at the same head.
  const pauses: Record<string, [Partial<RolloutPull>, RolloutBar["state"]]> = {
    "an open conversation": [{ openThreads: 1 }, "blocked"],
    "a block": [{ mergeState: "BLOCKED" }, "blocked"],
    "a draft": [{ draft: true }, "blocked"],
  };
  const spentBy: Record<string, [number, string | undefined]> = {
    refused: [5, "No"],
    unseen: [11, undefined],
  };
  test.each(
    Object.keys(pauses).flatMap((pause) =>
      Object.keys(spentBy).map((how) => [how, pause] as const),
    ),
  )("a merge %s stays through %s, and only a person repeats it", (how, pause) => {
    const [over, state] = pauses[pause] ?? [{}, "blocked"];
    const [minutes, refused] = spentBy[how] ?? [5, undefined];
    const w = new World().done("legal").approved("storage", "indexer").auto();
    const pull = w.row("storage").pulls[0];
    const head = pull?.headSha;
    w.sent("storage", "merge", minutes, { head, ...(refused ? { refused } : {}) });
    const read = (at: number, change: Partial<RolloutPull>) => {
      w.row("storage").readAt = w.ago(at);
      w.row("storage").pulls = pull ? [{ ...pull, ...change }] : [];
      // The host writes back only what is kept.
      w.held = { ...w.held, sends: w.kept() };
      const merges = w.moves().filter((move) => move.startsWith("merge"));
      return [w.held.sends.length, w.bar("storage").state, merges];
    };
    expect(read(3, {})).toEqual([1, "stuck", ["merge indexer"]]);
    expect(read(2, over)).toEqual([1, state, ["merge indexer"]]);
    expect(read(1, {})).toEqual([1, "stuck", ["merge indexer"]]);
    expect(w.bar("storage").press).toMatchObject({ verb: "merge", label: "Merge again" });
    expect(w.may("merge", "storage", { head: head ?? "" }).ok).toBe(true);
    expect(read(0.5, { headSha: HEAD })[0]).toBe(0);
  });

  test("a refused merge goes once another pull request for the commit takes its place", () => {
    const w = new World().done("legal").auto();
    const { headSha: head } = w.pull("storage", { approved: true });
    w.sent("storage", "merge", 5, { head, refused: "No" });
    w.pull("storage", { number: 990, headSha: HEAD, approved: true });
    w.row("storage").readAt = w.ago(0.5);
    expect([w.kept(), w.bar("storage").state]).toEqual([[], "approved"]);
    expect(w.moves()).toContain("merge storage");
  });

  test("a refused first send stays while an older sync runs, and Auto does not repeat it after", () => {
    const w = new World().done("legal").auto();
    w.sent("file", "send", 5, { refused: "No" });
    const older = w.syncRun({ status: "in_progress" }, 900);
    w.swept("file", "template", older);
    const read = () => {
      w.row("file").readAt = w.ago(0.5);
      w.held = { ...w.held, sends: w.kept() };
      return [w.held.sends.length, w.bar("file").state, w.moves().includes("send file")];
    };
    expect(read()).toEqual([1, "checking", false]);
    Object.assign(older, { status: "completed", conclusion: "success" });
    expect(read()).toEqual([1, "stuck", false]);
    w.sync("file", 6);
    expect(read()[0]).toBe(0);
  });

  test("a line whose fork the context does not know is kept", () => {
    const w = new World();
    w.pull("storage", { approved: true });
    w.sent("storage", "send", 5, { refused: "No" });
    expect(w.kept()).toEqual([]);
    const { fleet } = w.context;
    const services = fleet.services.filter((one) => one.id !== "storage");
    const context = createContext({ ...w.context, fleet: { ...fleet, services } });
    const [facts, reads, held, now] = w.args;
    expect(unsettledSends(facts, reads, held, now, context)).toHaveLength(1);
  });

  test.each(["closed", "merged by hand"])(
    "a refused Send again does not hold search once storage's pull request is %s",
    (how) => {
      const w = new World().done("legal", "indexer").approved("search");
      const run = w.sync("storage", 90);
      const { headSha: head } = w.pull("storage", { mergeState: "BEHIND" });
      w.sent("storage", "send", 10, { head, ...id(run), refused: "No" });
      w.row("storage").readAt = w.ago(0.5);
      expect([w.bar("storage").state, w.may("merge", "search").ok]).toEqual(["stuck", false]);
      outcomes[how === "closed" ? "pull request closed" : how]?.(w, { verb: "send" });
      expect([w.bar("storage").state, w.may("merge", "search").ok]).toEqual([
        how === "closed" ? "taken-out" : "done",
        true,
      ]);
    },
  );
});
